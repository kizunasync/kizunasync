//! What `upload_with_policy` does with the answers of an adapter: which session
//! each attempt continues, when it opens one, and where it stops.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use async_trait::async_trait;
use kizunasync_transfer::{
    ConfirmMeta, DEFAULT_SINGLE_SHOT_MAX_BYTES, FakeTransfer, ObjectTarget, Transfer,
    TransferError, UploadTarget, should_use_resumable, upload_with_policy,
};
use proptest::prelude::*;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

const STORED_SESSION: &str = "stored";

fn target() -> UploadTarget {
    UploadTarget {
        bucket: "media".into(),
        path: "u1/p1/photo.bin".into(),
        content_type: "application/octet-stream".into(),
    }
}

/// What the adapter answers one resumable attempt with; a script that ran out
/// answers success.
#[derive(Debug, Clone, Copy)]
enum Answer {
    Interrupted(u64),
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Event {
    Opened(String),
    Attempted { url: String, held: Option<u64> },
}

#[derive(Default)]
struct Scripted {
    answers: Mutex<VecDeque<Answer>>,
    created: Mutex<u32>,
    log: Arc<Mutex<Vec<Event>>>,
}

#[async_trait]
impl Transfer for Scripted {
    fn supports_resumable(&self) -> bool {
        true
    }

    fn single_shot_max_bytes(&self) -> u64 {
        0
    }

    async fn upload_single_shot(
        &self,
        _target: &UploadTarget,
        _bytes: &[u8],
    ) -> Result<(), TransferError> {
        Err(TransferError::Failed("single shot is not scripted".into()))
    }

    async fn create_session(
        &self,
        _target: &UploadTarget,
        _size: u64,
    ) -> Result<String, TransferError> {
        let mut created = self.created.lock().unwrap();
        *created += 1;
        Ok(format!("session-{created}"))
    }

    async fn upload_resumable(
        &self,
        _target: &UploadTarget,
        _bytes: &[u8],
        url: &str,
        held: Option<u64>,
    ) -> Result<(), TransferError> {
        self.log.lock().unwrap().push(Event::Attempted {
            url: url.to_string(),
            held,
        });
        match self.answers.lock().unwrap().pop_front() {
            Some(Answer::Interrupted(offset)) => Err(TransferError::Interrupted { offset }),
            Some(Answer::Expired) => Err(TransferError::SessionExpired),
            None => Ok(()),
        }
    }

    async fn confirm(
        &self,
        _target: &ObjectTarget,
        _meta: &ConfirmMeta,
        _table: &str,
    ) -> Result<(), TransferError> {
        Err(TransferError::Failed("confirm is not scripted".into()))
    }

    async fn download(
        &self,
        _target: &ObjectTarget,
        _to_local_path: &str,
        _sha256: Option<&str>,
    ) -> Result<(), TransferError> {
        Err(TransferError::Failed("download is not scripted".into()))
    }

    async fn remove(&self, _target: &ObjectTarget) -> Result<(), TransferError> {
        Err(TransferError::Failed("remove is not scripted".into()))
    }
}

fn refusal() -> TransferError {
    TransferError::LocalIo {
        detail: "the session cannot be stored".into(),
    }
}

/// The documented rules as a fold over the script: 64 resumes at most, each
/// past the offset before it, and one new session for one the host dropped.
/// `refused` is the number of the new session `opened` refuses.
fn model(
    stored: bool,
    answers: &[Answer],
    refused: Option<u32>,
) -> (Vec<Event>, Result<(), TransferError>) {
    let mut answers = answers.iter();
    let mut session = stored.then(|| STORED_SESSION.to_string());
    let (mut events, mut created) = (Vec::new(), 0);
    let (mut replaced, mut furthest, mut resumes) = (false, 0, 0);
    loop {
        let (url, held) = if let Some(url) = session.take() {
            (url, None)
        } else {
            created += 1;
            let url = format!("session-{created}");
            events.push(Event::Opened(url.clone()));
            if refused == Some(created) {
                return (events, Err(refusal()));
            }
            (url, Some(0))
        };
        events.push(Event::Attempted {
            url: url.clone(),
            held,
        });
        match answers.next() {
            None => return (events, Ok(())),
            Some(&Answer::Interrupted(offset)) => {
                if offset <= furthest || resumes == 64 {
                    return (events, Err(TransferError::Interrupted { offset }));
                }
                furthest = offset;
                resumes += 1;
                session = Some(url);
            }
            Some(Answer::Expired) if replaced => {
                return (events, Err(TransferError::SessionExpired));
            }
            Some(Answer::Expired) => {
                replaced = true;
                furthest = 0;
            }
        }
    }
}

/// How the next offset of a script relates to the one before it.
#[derive(Debug, Clone, Copy)]
enum Step {
    Grow(u64),
    Stall,
    Fall(u64),
    Jump(u64),
    Max,
    Expire,
}

fn answers_of(steps: &[Step]) -> Vec<Answer> {
    let mut last = 0_u64;
    steps
        .iter()
        .map(|step| {
            last = match *step {
                Step::Grow(by) => last.saturating_add(by),
                Step::Stall => last,
                Step::Fall(by) => last.saturating_sub(by),
                Step::Jump(to) => to,
                Step::Max => u64::MAX,
                Step::Expire => return Answer::Expired,
            };
            Answer::Interrupted(last)
        })
        .collect()
}

fn script() -> impl Strategy<Value = Vec<Answer>> {
    let step = prop_oneof![
        12 => (1_u64..50).prop_map(Step::Grow),
        1 => Just(Step::Stall),
        1 => (1_u64..50).prop_map(Step::Fall),
        1 => any::<u64>().prop_map(Step::Jump),
        1 => Just(Step::Max),
        2 => Just(Step::Expire),
    ];
    let growing = prop_oneof![Just(63_usize), Just(64), Just(65), Just(66), 0..=80_usize];
    prop_oneof![
        3 => prop::collection::vec(step.clone(), 0..=80).prop_map(|steps| answers_of(&steps)),
        1 => (growing, prop::collection::vec(step, 0..=14)).prop_map(|(run, tail)| {
            let mut steps = vec![Step::Grow(1); run];
            steps.extend(tail);
            steps.truncate(80);
            answers_of(&steps)
        }),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    #[test]
    fn an_upload_resumes_while_it_moves_and_replaces_a_lost_session_once(
        answers in script(),
        stored in any::<bool>(),
        refused in prop::option::weighted(0.2, 1_u32..=2),
    ) {
        let log = Arc::new(Mutex::new(Vec::new()));
        let transfer = Scripted {
            answers: Mutex::new(answers.iter().copied().collect()),
            log: log.clone(),
            ..Scripted::default()
        };
        let (events, expected) = model(stored, &answers, refused);
        let runtime = tokio::runtime::Builder::new_current_thread().build()?;

        let settled = runtime.block_on(upload_with_policy(
            &transfer,
            &target(),
            &[0],
            stored.then(|| STORED_SESSION.to_string()),
            |url| {
                log.lock().unwrap().push(Event::Opened(url.to_string()));
                if refused == Some(*transfer.created.lock().unwrap()) {
                    return Err(refusal());
                }
                Ok(())
            },
        ));

        let log = log.lock().unwrap();
        prop_assert_eq!(&settled, &expected);
        prop_assert_eq!(&*log, &events);
        let attempts = log
            .iter()
            .filter(|event| !matches!(event, Event::Opened(_)))
            .count();
        prop_assert!(attempts <= 66, "{attempts} attempts");
    }
}

/// A file of at most 6 MiB takes one request
/// (`docs/attachments/media-and-attachments.md`).
#[tokio::test]
async fn an_object_goes_in_one_request_up_to_the_threshold() {
    const MIB_6: u64 = DEFAULT_SINGLE_SHOT_MAX_BYTES;
    assert_eq!(MIB_6, 6_291_456);
    let table = [
        (true, MIB_6, 0, false),
        (true, MIB_6, 1, false),
        (true, MIB_6, 6_291_455, false),
        (true, MIB_6, 6_291_456, false),
        (true, MIB_6, 6_291_457, true),
        (false, MIB_6, 6_291_457, false),
        (false, MIB_6, 0, false),
        (false, MIB_6, 1, false),
        (false, MIB_6, 6_291_455, false),
        (false, MIB_6, 6_291_456, false),
        (true, 0, 0, false),
        (true, 0, 1, true),
        (true, 0, 2, true),
        (true, 1, 0, false),
        (true, 1, 1, false),
        (true, 1, 2, true),
        (false, 0, 2, false),
        (false, 1, 2, false),
    ];
    for (supports, threshold, size, resumable) in table {
        let mut fake = FakeTransfer::new();
        fake.support_resumable = supports;
        fake.max_single = threshold;
        let bytes = vec![5_u8; usize::try_from(size).unwrap()];
        let opened = Mutex::new(Vec::new());

        upload_with_policy(&fake, &target(), &bytes, None, |url| {
            opened.lock().unwrap().push(url.to_string());
            Ok(())
        })
        .await
        .expect("upload");

        let row = (supports, threshold, size);
        assert_eq!(!opened.lock().unwrap().is_empty(), resumable, "{row:?}");
        assert_eq!(
            !fake.tus_sessions.lock().unwrap().is_empty(),
            resumable,
            "{row:?}"
        );
        assert_eq!(*fake.uploaded.lock().unwrap(), bytes, "{row:?}");
    }
    assert!(!should_use_resumable(u64::MAX, u64::MAX, true));
    assert!(should_use_resumable(u64::MAX, u64::MAX - 1, true));
}
