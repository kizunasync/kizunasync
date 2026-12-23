//! Random sequences of writes, drives, pushes, pulls and vacuums, held against a
//! model that knows the rows, the queued writes, and which references the
//! server dropped.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::attachment_fixtures::{Setup, engine, page, pull, server_row, sign_in, tombstone};
use crate::support::property::{check_cases, drive};
use async_trait::async_trait;
use kizunasync_engine::{
    EngineError, EnqueueUpload, MapAttachmentBytes, ScriptedRemote, SyncEngine,
};
use kizunasync_protocol::Op;
use kizunasync_store::{AttachmentState, LocalMutation};
use kizunasync_transfer::{
    ConfirmMeta, FakeTransfer, ObjectTarget, Transfer, TransferError, UploadTarget,
};
use proptest::prelude::*;
use proptest::test_runner::{TestCaseError, TestCaseResult};
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

/// Three objects of the signed-in user and one of a peer.
const REFS: [&str; 4] = [
    "u1/p0/r0.png",
    "u1/p1/r1.png",
    "u1/p0/r2.png",
    "u2/p9/peer.png",
];
const OWN_REFS: usize = 3;
const ROWS: [&str; 2] = ["p0", "p1"];

#[derive(Debug, Clone, Copy)]
enum Step {
    /// An upload is queued before any row carries its reference.
    Enqueue(usize),
    Write(usize, usize),
    Clear(usize),
    Delete(usize),
    Drive,
    Push,
    Pull(usize, Option<usize>),
    Tombstone(usize),
    Vacuum,
}

/// The attachment column a queued write sends.
#[derive(Debug, Clone, Copy)]
enum Sent {
    Photo(Option<usize>),
    Deletion,
}

fn home_of(reference: usize) -> &'static str {
    ROWS[reference % ROWS.len()]
}

fn local_path(reference: usize) -> String {
    format!("/sandbox/r{reference}.png")
}

/// A `FakeTransfer` that also records the object of every upload call, whether
/// or not a confirm follows it.
#[derive(Default)]
struct RecordingTransfer {
    inner: FakeTransfer,
    uploads: Mutex<Vec<String>>,
}

impl RecordingTransfer {
    fn record_upload(&self, target: &UploadTarget) {
        self.uploads.lock().expect("lock").push(target.path.clone());
    }
}

#[async_trait]
impl Transfer for RecordingTransfer {
    fn supports_resumable(&self) -> bool {
        self.inner.supports_resumable()
    }

    fn single_shot_max_bytes(&self) -> u64 {
        self.inner.single_shot_max_bytes()
    }

    async fn upload_single_shot(
        &self,
        target: &UploadTarget,
        bytes: &[u8],
    ) -> Result<(), TransferError> {
        self.record_upload(target);
        self.inner.upload_single_shot(target, bytes).await
    }

    async fn create_session(
        &self,
        target: &UploadTarget,
        size: u64,
    ) -> Result<String, TransferError> {
        self.record_upload(target);
        self.inner.create_session(target, size).await
    }

    async fn upload_resumable(
        &self,
        target: &UploadTarget,
        bytes: &[u8],
        url: &str,
        held: Option<u64>,
    ) -> Result<(), TransferError> {
        self.record_upload(target);
        self.inner.upload_resumable(target, bytes, url, held).await
    }

    async fn confirm(
        &self,
        target: &ObjectTarget,
        meta: &ConfirmMeta,
        table: &str,
    ) -> Result<(), TransferError> {
        self.inner.confirm(target, meta, table).await
    }

    async fn download(
        &self,
        target: &ObjectTarget,
        to_local_path: &str,
        sha256: Option<&str>,
    ) -> Result<(), TransferError> {
        self.inner.download(target, to_local_path, sha256).await
    }

    async fn remove(&self, target: &ObjectTarget) -> Result<(), TransferError> {
        self.inner.remove(target).await
    }

    fn set_access_token(&self, token: Option<String>) {
        self.inner.set_access_token(token);
    }
}

struct Model {
    engine: SyncEngine,
    remote: Arc<ScriptedRemote>,
    transfer: Arc<RecordingTransfer>,
    queued: Vec<(usize, Sent)>,
    server: [Option<usize>; 2],
    /// Rows a delete, local or pulled, left closed to attachment writes.
    closed: [bool; 2],
    dropped_by_server: BTreeSet<usize>,
    seen: BTreeSet<usize>,
    awaiting_upload: BTreeSet<usize>,
    sequence: u32,
}

impl Model {
    fn new() -> Self {
        let remote = Arc::new(ScriptedRemote::new());
        let transfer = Arc::new(RecordingTransfer::default());
        let engine = engine(Setup {
            remote: remote.clone(),
            transfer: transfer.clone(),
            root: None,
            attachment_attempts: 64,
        });
        sign_in(&engine, "u1");
        Self {
            engine,
            remote,
            transfer,
            queued: Vec::new(),
            server: [None; 2],
            closed: [false; 2],
            dropped_by_server: BTreeSet::new(),
            seen: BTreeSet::new(),
            awaiting_upload: BTreeSet::new(),
            sequence: 0,
        }
    }

    fn on_row(&self, pk: &str) -> Result<Option<String>, EngineError> {
        Ok(self.engine.read_row("todos", pk)?.and_then(|row| {
            row.columns
                .get("photo")
                .and_then(Value::as_str)
                .map(str::to_owned)
        }))
    }

    /// Whether a local row or a queued write names `reference`.
    fn named(&self, reference: usize) -> Result<bool, EngineError> {
        for pk in ROWS {
            if self.on_row(pk)?.as_deref() == Some(REFS[reference]) {
                return Ok(true);
            }
        }
        Ok(self
            .queued
            .iter()
            .any(|(_, sent)| matches!(sent, Sent::Photo(Some(held)) if *held == reference)))
    }

    /// The server row now carries `next`, which drops what it carried before.
    fn server_holds(&mut self, row: usize, next: Option<usize>) {
        if let Some(previous) = self.server[row]
            && next != Some(previous)
        {
            self.dropped_by_server.insert(previous);
        }
        self.server[row] = next;
    }

    fn write(&mut self, row: usize, op: Op, photo: Option<usize>) -> TestCaseResult {
        let mut columns = Map::new();
        if op != Op::Delete {
            columns.insert("owner_id".into(), json!("u1"));
            columns.insert("photo".into(), json!(photo.map(|index| REFS[index])));
        }
        self.sequence += 1;
        let written = self.engine.apply(LocalMutation {
            table: "todos".into(),
            pk: ROWS[row].into(),
            op,
            columns,
            transforms: None,
            precondition: None,
            batch_id: None,
            hlc: None,
            mutation_id: Some(format!("write-{}", self.sequence)),
        });
        self.seen.extend(photo);
        match written {
            Ok(()) => {
                let sent = if op == Op::Delete {
                    Sent::Deletion
                } else {
                    Sent::Photo(photo)
                };
                self.queued.push((row, sent));
                if op == Op::Delete {
                    self.closed[row] = true;
                }
            }
            Err(EngineError::LocalConstraint(_)) => {
                prop_assert!(self.closed[row], "a refused write");
                if let Some(reference) = photo {
                    self.awaiting_upload.remove(&reference);
                }
            }
            Err(other) => return Err(TestCaseError::fail(other.to_string())),
        }
        Ok(())
    }

    async fn drive_uploads(&mut self) -> TestCaseResult {
        let bytes = Arc::new(MapAttachmentBytes::new());
        for reference in 0..OWN_REFS {
            bytes.insert(local_path(reference), vec![7; reference + 1]);
        }
        let mut carried = BTreeSet::new();
        let mut due = BTreeSet::new();
        for (reference, name) in REFS.iter().enumerate().take(OWN_REFS) {
            let row = reference % ROWS.len();
            if self.on_row(ROWS[row])?.as_deref() == Some(name) {
                carried.insert(reference);
                if self.awaiting_upload.contains(&reference) && !self.closed[row] {
                    due.insert(reference);
                }
            }
        }
        let uploads_before = self.transfer.uploads.lock().expect("lock").len();
        let before = self.transfer.inner.confirmed.lock().expect("lock").len();
        self.engine.drive_attachment_queue(bytes, 10).await?;
        let uploads = self.transfer.uploads.lock().expect("lock")[uploads_before..].to_vec();
        let sent: Vec<String> = self.transfer.inner.confirmed.lock().expect("lock")[before..]
            .iter()
            .map(|(target, _, _)| target.path.clone())
            .collect();
        for path in &uploads {
            prop_assert!(
                carried.iter().any(|&reference| REFS[reference] == path),
                "(1) {} was sent, and its row does not carry it",
                path
            );
        }
        for reference in due {
            prop_assert!(
                sent.iter().any(|path| path == REFS[reference]),
                "(5) {} was not sent",
                REFS[reference]
            );
        }
        self.awaiting_upload
            .retain(|&reference| !sent.iter().any(|path| path == REFS[reference]));
        Ok(())
    }

    async fn push_everything(&mut self) -> TestCaseResult {
        while self.engine.get_outbox_depth()? > 0 {
            self.engine.push_once().await?;
        }
        for (row, sent) in std::mem::take(&mut self.queued) {
            match sent {
                Sent::Photo(photo) => {
                    self.server_holds(row, photo);
                    self.closed[row] = false;
                }
                Sent::Deletion => {
                    self.server_holds(row, None);
                    self.closed[row] = true;
                }
            }
        }
        Ok(())
    }

    async fn pull_row(&mut self, row: usize, photo: Option<usize>) -> TestCaseResult {
        self.sequence += 1;
        let seq = self.sequence.to_string();
        let mut change = server_row(ROWS[row], "u1", "", &seq);
        change
            .columns
            .insert("photo".into(), json!(photo.map(|index| REFS[index])));
        let nothing_queued = self.queued.is_empty();
        pull(&self.engine, &self.remote, page(&seq, vec![change], vec![])).await;
        self.server_holds(row, photo);
        self.closed[row] = self
            .queued
            .iter()
            .any(|&(queued, sent)| queued == row && matches!(sent, Sent::Deletion));
        self.seen.extend(photo);
        if nothing_queued && let Some(reference) = photo {
            let state = self
                .engine
                .get_attachment(REFS[reference])?
                .map(|held| held.state);
            prop_assert!(
                !matches!(
                    state,
                    None | Some(AttachmentState::Orphaned | AttachmentState::Evicted)
                ),
                "(4) {} is {:?}",
                REFS[reference],
                state
            );
        }
        Ok(())
    }

    async fn pull_tombstone(&mut self, row: usize) {
        self.sequence += 1;
        let seq = self.sequence.to_string();
        pull(
            &self.engine,
            &self.remote,
            page(&seq, vec![], vec![tombstone(ROWS[row], &seq)]),
        )
        .await;
        self.server_holds(row, None);
        self.closed[row] = true;
    }

    async fn vacuum(&mut self) -> TestCaseResult {
        let before = self.transfer.inner.removed.lock().expect("lock").len();
        self.engine.vacuum_attachments().await?;
        let removed: Vec<String> = self.transfer.inner.removed.lock().expect("lock")[before..]
            .iter()
            .map(|target| target.path.clone())
            .collect();
        for path in removed {
            let reference = (0..OWN_REFS).find(|&index| REFS[index] == path);
            let Some(reference) = reference else {
                return Err(TestCaseError::fail(format!("(3) removed {path}")));
            };
            prop_assert!(
                self.dropped_by_server.contains(&reference),
                "(3) {} was removed, and the server never dropped it",
                path
            );
            prop_assert!(!self.named(reference)?, "(3) {} is still named", path);
            prop_assert!(
                !self.server.contains(&Some(reference)),
                "(3) {} is still on a server row",
                path
            );
        }
        Ok(())
    }

    async fn step(&mut self, step: Step) -> TestCaseResult {
        match step {
            Step::Enqueue(reference) => {
                if self.seen.insert(reference) {
                    self.engine.enqueue_upload(EnqueueUpload {
                        reference: REFS[reference].into(),
                        upload_id: format!("r{reference}"),
                        table: "todos".into(),
                        pk: home_of(reference).into(),
                        column: "photo".into(),
                        bucket: "media".into(),
                        owner: "u1".into(),
                        local_path: local_path(reference),
                        size: 1,
                        sha256: None,
                        content_type: None,
                    })?;
                    self.awaiting_upload.insert(reference);
                }
            }
            Step::Write(row, reference) => {
                let op = if self.engine.read_row("todos", ROWS[row])?.is_some() {
                    Op::Update
                } else {
                    Op::Insert
                };
                self.write(row, op, Some(reference))?;
            }
            Step::Clear(row) => {
                if self.engine.read_row("todos", ROWS[row])?.is_some() {
                    self.write(row, Op::Update, None)?;
                }
            }
            Step::Delete(row) => {
                if self.engine.read_row("todos", ROWS[row])?.is_some() {
                    self.write(row, Op::Delete, None)?;
                }
            }
            Step::Drive => self.drive_uploads().await?,
            Step::Push => self.push_everything().await?,
            Step::Pull(row, photo) => self.pull_row(row, photo).await?,
            Step::Tombstone(row) => self.pull_tombstone(row).await,
            Step::Vacuum => self.vacuum().await?,
        }

        for (reference, name) in REFS.iter().enumerate() {
            let dropped = self.dropped_by_server.contains(&reference);
            let orphaned = self
                .engine
                .get_attachment(name)?
                .is_some_and(|held| held.state == AttachmentState::Orphaned);
            prop_assert!(
                dropped || !orphaned,
                "(2) {} is orphaned, and the server never dropped it",
                name
            );
            if dropped && !self.named(reference)? {
                self.awaiting_upload.remove(&reference);
            }
        }
        Ok(())
    }
}

async fn follow(steps: &[Step]) -> TestCaseResult {
    let mut model = Model::new();
    for &step in steps {
        model
            .step(step)
            .await
            .map_err(|error| TestCaseError::fail(format!("at {step:?}: {error}")))?;
    }
    Ok(())
}

#[test]
fn uploads_and_orphans_follow_the_rows_and_the_server() {
    let row = 0..ROWS.len();
    let reference = 0..REFS.len();
    let step = prop_oneof![
        2 => (0..OWN_REFS).prop_map(Step::Enqueue),
        3 => (row.clone(), reference.clone()).prop_map(|(row, to)| Step::Write(row, to)),
        1 => row.clone().prop_map(Step::Clear),
        1 => row.clone().prop_map(Step::Delete),
        3 => Just(Step::Drive),
        2 => Just(Step::Push),
        2 => (row.clone(), prop::option::of(reference)).prop_map(|(row, to)| Step::Pull(row, to)),
        1 => row.prop_map(Step::Tombstone),
        2 => Just(Step::Vacuum),
    ];
    let pinned = vec![
        vec![
            Step::Enqueue(0),
            Step::Drive,
            Step::Write(0, 0),
            Step::Drive,
        ],
        vec![Step::Enqueue(0), Step::Delete(0), Step::Drive],
        vec![
            Step::Enqueue(0),
            Step::Write(0, 0),
            Step::Delete(0),
            Step::Drive,
        ],
        vec![
            Step::Pull(0, Some(0)),
            Step::Pull(0, None),
            Step::Pull(0, Some(0)),
            Step::Vacuum,
        ],
        vec![
            Step::Enqueue(0),
            Step::Write(0, 0),
            Step::Drive,
            Step::Push,
            Step::Tombstone(0),
            Step::Pull(1, Some(0)),
            Step::Vacuum,
        ],
        vec![
            Step::Pull(0, Some(0)),
            Step::Pull(0, None),
            Step::Write(0, 0),
            Step::Tombstone(0),
            Step::Vacuum,
        ],
        vec![
            Step::Pull(0, Some(0)),
            Step::Pull(0, None),
            Step::Write(0, 0),
            Step::Write(0, 1),
            Step::Vacuum,
        ],
        // Only the pre-image of the queued write still names what the server row holds.
        vec![
            Step::Pull(1, Some(0)),
            Step::Pull(0, Some(0)),
            Step::Write(0, 1),
            Step::Pull(1, None),
            Step::Vacuum,
        ],
    ];
    check_cases(96, pinned, &prop::collection::vec(step, 1..=20), |steps| {
        drive(follow(&steps))
    });
}
