//! Durable state after write conflicts, rollback and replay.

use kizunasync_protocol::{ColumnValues, Op};
use kizunasync_store::{
    AttachmentEntry, AttachmentFailure, AttachmentState, LocalMutation, LocalStore, StoreError,
    apply_transforms,
};
use proptest::prelude::*;
use serde_json::{Value, json};

fn columns(n: i64) -> ColumnValues {
    ColumnValues::from_iter([("n".into(), json!(n))])
}

fn write(pk: &str, op: Op, n: i64) -> LocalMutation {
    LocalMutation {
        table: "todos".into(),
        pk: pk.into(),
        op,
        columns: columns(n),
        transforms: None,
        precondition: None,
        batch_id: None,
        hlc: None,
        mutation_id: None,
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(32))]

    #[test]
    fn collisions_preserve_the_row_and_outbox(n in any::<i64>(), id in "[a-z]{1,12}") {
        let store = LocalStore::open_in_memory()?;
        store.apply(&write("a", Op::Insert, n), &id, "t0", None)?;
        let original = serde_json::to_value(store.list_outbox(2)?)?;
        for (pk, op, key) in [("a", Op::Insert, "second-id"), ("b", Op::Update, &id)] {
            let result = store.apply(&write(pk, op, !n), key, "t1", None);
            prop_assert!(matches!(result, Err(StoreError::Constraint(_))));
            prop_assert_eq!(store.read("todos", "a")?.map(|r| r.columns), Some(columns(n)));
            prop_assert!(store.read("todos", "b")?.is_none());
            prop_assert_eq!(store.outbox_depth()?, 1);
            prop_assert_eq!(&serde_json::to_value(store.list_outbox(2)?)?, &original);
        }
    }

    #[test]
    fn an_update_on_an_absent_key_is_queued(pk in "[a-z]{1,10}", n in any::<i64>()) {
        let store = LocalStore::open_in_memory()?;
        store.apply(&write(&pk, Op::Update, n), "m", "t0", None)?;
        let entries = store.list_outbox(2)?;
        prop_assert_eq!(entries.len(), 1);
        prop_assert_eq!(&entries[0].pk, &pk);
        prop_assert_eq!(entries[0].op, Op::Update);
        prop_assert_eq!(&entries[0].columns, &columns(n));
        prop_assert!(entries[0].pre_image.is_none());
    }

    #[test]
    fn authoritative_put_clears_only_its_own_shadow(pk in "[a-z]{1,10}", n in any::<i64>()) {
        let store = LocalStore::open_in_memory()?;
        for key in [pk.as_str(), "other-key"] {
            store.apply_tombstone("todos", key, "1", "t0")?;
            prop_assert!(store.has_tombstone("todos", key)?);
        }
        store.put_server_row("todos", &pk, &columns(n), "2")?;
        prop_assert!(!store.has_tombstone("todos", &pk)?);
        prop_assert!(store.has_tombstone("todos", "other-key")?);
        prop_assert_eq!(store.read("todos", &pk)?.map(|r| r.columns), Some(columns(n)));
    }

    #[test]
    fn a_failed_prefix_rolls_back_and_the_next_transaction_commits(
        steps in prop::collection::vec((0u8..3, any::<i64>()), 1..12), cut in 0usize..12
    ) {
        let store = LocalStore::open_in_memory()?;
        let apply = |steps: &[(u8, i64)]| -> Result<(), StoreError> {
            for &(op, n) in steps {
                match op {
                    0 => store.put_server_row("todos", "a", &columns(n), "1")?,
                    1 => store.apply_tombstone("todos", "a", "2", "t0")?,
                    _ => store.set_cursor(&n.unsigned_abs().to_string())?,
                }
            }
            Ok(())
        };
        store.put_server_row("todos", "a", &columns(42), "0")?;
        let initial = store.get_cursor()?;
        let result: Result<(), StoreError> = store.transaction(|| {
            apply(&steps[..cut.min(steps.len())])?;
            Err(StoreError::Constraint("injected".into()))
        });
        prop_assert!(matches!(result, Err(StoreError::Constraint(ref s)) if s == "injected"));
        prop_assert_eq!(store.read("todos", "a")?.map(|r| r.columns), Some(columns(42)));
        prop_assert!(!store.has_tombstone("todos", "a")?);
        prop_assert_eq!(store.get_cursor()?, initial.clone());

        store.transaction(|| apply(&steps))?;
        let mut expected = Some(columns(42));
        let mut cursor = initial;
        for (op, n) in steps {
            match op {
                0 => expected = Some(columns(n)),
                1 => expected = None,
                _ => cursor = n.unsigned_abs().to_string(),
            }
        }
        prop_assert_eq!(store.has_tombstone("todos", "a")?, expected.is_none());
        prop_assert_eq!(store.read("todos", "a")?.map(|r| r.columns), expected);
        prop_assert_eq!(store.get_cursor()?, cursor);
    }

    #[test]
    fn increment_matches_exact_decimal_sum(base in any::<i64>(), delta in any::<i64>()) {
        for (left, right) in [(base, delta), (base, !base), (i64::from(i32::MAX), delta.signum())] {
            let transform = ColumnValues::from_iter([("n".into(), json!({"op":"increment", "by":right}))]);
            let next = apply_transforms(&columns(left), &Some(transform))?;
            let sum = i128::from(left) + i128::from(right);
            let expected = if sum.abs() < 2_147_483_648 { json!(sum) } else { Value::String(sum.to_string()) };
            prop_assert_eq!(next.get("n"), Some(&expected));
        }
    }
}

// MARK: - Attachment queue

/// The two rows the queue steps run against: one upload and one download.
const JOBS: [(&str, &str, &str); 2] = [
    ("u1/p1/up.bin", "up", "upload"),
    ("u1/p2/down.bin", "down", "download"),
];

const STORED_STATES: [AttachmentState; 7] = [
    AttachmentState::Queued,
    AttachmentState::Uploading,
    AttachmentState::Downloading,
    AttachmentState::Synced,
    AttachmentState::Failed,
    AttachmentState::Orphaned,
    AttachmentState::Evicted,
];

#[derive(Debug, Clone, Copy)]
enum QueueStep {
    Put(AttachmentState),
    Enqueue(AttachmentState),
    Claim(AttachmentState),
    ClaimWithoutAttempt(AttachmentState),
    RepairSynced,
    SettleSynced,
    SettleFailed,
    FailForGood(i64),
    Retry,
    Cancel { refund: bool },
    Orphan,
    Evict,
    Recover,
    PatchMissing,
}

/// What the queue's contract says one row holds.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Job {
    state: AttachmentState,
    in_flight: bool,
    permanent: bool,
    attempts: i64,
    direction: String,
}

/// What a step answered, for the calls that answer something.
#[derive(Debug, PartialEq, Eq)]
enum Answered {
    Claim(Option<i64>),
    Found(bool),
    Refused,
    Nothing,
}

fn entry(job: usize, state: AttachmentState) -> AttachmentEntry {
    let (reference, upload_id, direction) = JOBS[job];
    AttachmentEntry {
        reference: reference.into(),
        upload_id: upload_id.into(),
        table: "todos".into(),
        pk: "p1".into(),
        column: "photo".into(),
        bucket: "media".into(),
        owner: "u1".into(),
        sha256: None,
        content_type: None,
        size: None,
        local_path: None,
        direction: direction.into(),
        state,
        in_flight: false,
        fingerprint: None,
        progress: 0,
        attempts: 0,
        permanent: false,
        chunk_offset: 0,
        tus_url: None,
        error: None,
        created_at: "t0".into(),
        updated_at: "t0".into(),
        error_code: None,
    }
}

fn fresh(job: usize, state: AttachmentState) -> Job {
    Job {
        state,
        in_flight: false,
        permanent: false,
        attempts: 0,
        direction: JOBS[job].2.into(),
    }
}

/// The three claim calls: the answer, and the row each one leaves.
fn expect_claim(row: Option<&mut Job>, step: QueueStep) -> Answered {
    use AttachmentState::{Downloading, Failed, Queued, Synced, Uploading};
    let Some(row) = row.filter(|row| !row.in_flight && !row.permanent) else {
        return Answered::Claim(None);
    };
    let (next, consumed) = match step {
        QueueStep::Claim(next) if matches!(row.state, Queued | Failed | Uploading) => {
            row.attempts += 1;
            (next, row.attempts - 1)
        }
        QueueStep::ClaimWithoutAttempt(next) => (next, row.attempts),
        QueueStep::RepairSynced if row.state == Synced => {
            row.attempts = 0;
            row.direction = "download".into();
            (Downloading, 0)
        }
        _ => return Answered::Claim(None),
    };
    row.state = next;
    row.in_flight = true;
    Answered::Claim(Some(consumed))
}

/// `retry` and `cancel`: they answer for any row, and change only one that
/// still has a transfer ahead of it.
fn expect_request(row: Option<&mut Job>, step: QueueStep) -> Answered {
    use AttachmentState::{Evicted, Failed, Orphaned, Queued, Synced};
    let Some(row) = row else {
        return Answered::Found(false);
    };
    if matches!(row.state, Orphaned | Evicted | Synced) {
        return Answered::Found(true);
    }
    if let QueueStep::Cancel { refund } = step {
        if refund && row.in_flight {
            row.attempts = (row.attempts - 1).max(0);
        }
        row.state = Failed;
    } else {
        row.state = Queued;
        row.permanent = false;
        row.attempts = 0;
    }
    row.in_flight = false;
    Answered::Found(true)
}

/// The writes that settle one row, which answer nothing.
fn expect_write(row: &mut Job, step: QueueStep) {
    use AttachmentState::{Evicted, Failed, Orphaned, Synced};
    row.state = match step {
        QueueStep::SettleSynced => Synced,
        QueueStep::SettleFailed => Failed,
        QueueStep::FailForGood(attempts) => {
            row.permanent = true;
            row.attempts = attempts;
            Failed
        }
        QueueStep::Orphan => Orphaned,
        QueueStep::Evict if row.state != Orphaned => Evicted,
        _ => return,
    };
    row.in_flight = false;
}

/// The contract of each queue call.
fn expect(model: &mut [Option<Job>; 2], job: usize, step: QueueStep) -> Answered {
    use AttachmentState::{Downloading, Queued, Uploading};
    match step {
        QueueStep::Put(state) => model[job] = Some(fresh(job, state)),
        QueueStep::Enqueue(state) => match model[job].as_mut() {
            Some(row) => {
                row.state = state;
                row.in_flight = false;
            }
            None => model[job] = Some(fresh(job, state)),
        },
        QueueStep::Recover => {
            for row in model.iter_mut().flatten() {
                if row.in_flight || matches!(row.state, Uploading | Downloading) {
                    row.in_flight = false;
                    row.state = Queued;
                }
            }
        }
        QueueStep::PatchMissing => return Answered::Refused,
        QueueStep::Claim(_) | QueueStep::ClaimWithoutAttempt(_) | QueueStep::RepairSynced => {
            return expect_claim(model[job].as_mut(), step);
        }
        QueueStep::Retry | QueueStep::Cancel { .. } => {
            return expect_request(model[job].as_mut(), step);
        }
        QueueStep::SettleSynced
        | QueueStep::SettleFailed
        | QueueStep::FailForGood(_)
        | QueueStep::Orphan
        | QueueStep::Evict => {
            if let Some(row) = model[job].as_mut() {
                expect_write(row, step);
            }
        }
    }
    Answered::Nothing
}

fn perform(store: &LocalStore, job: usize, step: QueueStep) -> Result<Answered, StoreError> {
    let (reference, upload_id, _) = JOBS[job];
    match step {
        QueueStep::Put(state) => store.put_attachment(&entry(job, state))?,
        QueueStep::Enqueue(state) => store.enqueue_attachment(&entry(job, state))?,
        QueueStep::Claim(next) => {
            return Ok(Answered::Claim(
                store.claim_attachment(reference, next, "t1")?,
            ));
        }
        QueueStep::ClaimWithoutAttempt(next) => {
            return Ok(Answered::Claim(
                store.claim_attachment_without_attempt(reference, next, "t1")?,
            ));
        }
        QueueStep::RepairSynced => {
            return Ok(Answered::Claim(
                store.claim_synced_repair(reference, "t1", upload_id)?,
            ));
        }
        QueueStep::SettleSynced => {
            store.update_attachment_state(reference, AttachmentState::Synced, false, None, "t1")?;
        }
        QueueStep::SettleFailed => {
            let failure = AttachmentFailure {
                message: "refused",
                code: "TRANSFER",
            };
            store.update_attachment_state(
                reference,
                AttachmentState::Failed,
                false,
                Some(failure),
                "t1",
            )?;
        }
        QueueStep::FailForGood(attempts) => {
            store.fail_attachment_permanently(reference, attempts, "t1")?;
        }
        QueueStep::Retry => {
            return Ok(Answered::Found(store.retry_attachment(reference, "t1")?));
        }
        QueueStep::Cancel { refund } => {
            return Ok(Answered::Found(
                store.cancel_attachment(reference, refund, "t1")?,
            ));
        }
        QueueStep::Orphan => store.mark_attachment_orphaned(reference, "t1")?,
        QueueStep::Evict => store.mark_attachment_evicted(reference, "t1")?,
        QueueStep::Recover => store.recover_in_flight_attachments("t1")?,
        QueueStep::PatchMissing => {
            let patch = ColumnValues::from_iter([("state".into(), json!("missing"))]);
            return match store.update_attachment(reference, &patch, "t1") {
                Err(StoreError::Constraint(_)) => Ok(Answered::Refused),
                Err(error) => Err(error),
                Ok(()) => Ok(Answered::Nothing),
            };
        }
    }
    Ok(Answered::Nothing)
}

fn queue_step() -> impl Strategy<Value = QueueStep> {
    let state = || prop::sample::select(STORED_STATES.to_vec());
    prop_oneof![
        state().prop_map(QueueStep::Put),
        state().prop_map(QueueStep::Enqueue),
        state().prop_map(QueueStep::Claim),
        state().prop_map(QueueStep::ClaimWithoutAttempt),
        Just(QueueStep::RepairSynced),
        Just(QueueStep::SettleSynced),
        Just(QueueStep::SettleFailed),
        (0_i64..6).prop_map(QueueStep::FailForGood),
        Just(QueueStep::Retry),
        any::<bool>().prop_map(|refund| QueueStep::Cancel { refund }),
        Just(QueueStep::Orphan),
        Just(QueueStep::Evict),
        Just(QueueStep::Recover),
        Just(QueueStep::PatchMissing),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn attachment_rows_follow_the_queue_state_machine(
        steps in prop::collection::vec((0_usize..2, queue_step()), 1..=40)
    ) {
        prop_assert!(serde_json::from_value::<AttachmentState>(json!("missing")).is_err());
        let store = LocalStore::open_in_memory()?;
        let mut model = [None, None];
        for (job, step) in steps {
            let expected = expect(&mut model, job, step);
            prop_assert_eq!(perform(&store, job, step)?, expected, "{:?}", step);

            for ((reference, _, direction), row) in JOBS.iter().zip(&model) {
                let held = store.get_attachment(reference)?.map(|held| Job {
                    state: held.state,
                    in_flight: held.in_flight,
                    permanent: held.permanent,
                    attempts: held.attempts,
                    direction: held.direction,
                });
                prop_assert_eq!(&held, row, "{:?}", step);

                let listed = [*direction, "upload", "download"]
                    .iter()
                    .any(|direction| {
                        store
                            .list_pending_attachments(direction, 10)
                            .is_ok_and(|rows| rows.iter().any(|r| r.reference == *reference))
                    });
                let pending = row.as_ref().is_some_and(|row| {
                    matches!(row.state, AttachmentState::Queued | AttachmentState::Failed)
                        && !row.in_flight
                        && !row.permanent
                });
                prop_assert_eq!(listed, pending, "{:?}", step);
            }
        }
    }
}
