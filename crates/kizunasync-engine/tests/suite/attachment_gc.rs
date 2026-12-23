//! A Storage object is removed only on server evidence: a pulled tombstone for
//! its row, a pulled server row that carries another reference, or a push
//! verdict for this device's own write. Even then it stays while a local row
//! or a queued write still names it. Everything else this device drops is a
//! local eviction: another user's object, a store that records no user, and a
//! row that only leaves this device (a rehydration drop). An evicted row keeps
//! the object's hash, the vacuum deletes its cached bytes, and Storage is never
//! called for it.
//!
//! The vacuum ends a removal Storage keeps refusing on this device: a 401 or
//! 403 after that one attempt, any other failure once the attachment budget
//! is spent. The object stays where it is and the row ends evicted, its
//! sandbox bytes gone.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::attachment_fixtures::{
    self, Setup, engine, page, pull, server_row, sign_in, signal, state_of, tombstone,
};
use crate::support::property::{check_cases, drive};
use async_trait::async_trait;
use kizunasync_engine::{DEFAULT_ATTACHMENT_ATTEMPTS, EnqueueUpload, ScriptedRemote, SyncEngine};
use kizunasync_protocol::{Op, PushResponse, Verdict};
use kizunasync_store::{AttachmentEntry, AttachmentState, LocalMutation};
use kizunasync_transfer::{
    ConfirmMeta, FakeTransfer, ObjectTarget, Removal, Transfer, TransferError, UploadTarget,
};
use proptest::prelude::*;
use proptest::test_runner::{TestCaseError, TestCaseResult};
use serde_json::{Map, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

const OWN: &str = "u1/p1/own.png";
const OWN_NEXT: &str = "u1/p1/own-next.png";
const PEER: &str = "u2/p9/peer.png";
const OWN_SHA256: &str = "dfac6416cc90bc8050f1f8993250160075205e6c8ef7c441226e206902939572";

/// An engine signed in as `u1` over a recording transfer.
fn signed_in() -> (SyncEngine, Arc<ScriptedRemote>, Arc<FakeTransfer>) {
    let remote = Arc::new(ScriptedRemote::new());
    let transfer = Arc::new(FakeTransfer::new());
    let engine = engine(Setup {
        remote: remote.clone(),
        transfer: transfer.clone(),
        root: None,
        attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
    });
    sign_in(&engine, "u1");
    (engine, remote, transfer)
}

/// The Storage keys the vacuum removed.
async fn vacuumed(engine: &SyncEngine, transfer: &FakeTransfer) -> Vec<String> {
    engine.vacuum_attachments().await.expect("vacuum");
    transfer
        .removed
        .lock()
        .expect("lock")
        .iter()
        .map(|target| target.path.clone())
        .collect()
}

// MARK: - Server evidence

#[tokio::test]
async fn a_pulled_tombstone_hands_the_owners_unreferenced_object_to_the_vacuum() {
    let (engine, remote, transfer) = signed_in();
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p1", "u1", OWN, "1")], vec![]),
    )
    .await;

    pull(
        &engine,
        &remote,
        page("2", vec![], vec![tombstone("p1", "2")]),
    )
    .await;

    assert_eq!(state_of(&engine, OWN), Some(AttachmentState::Orphaned));
    assert_eq!(vacuumed(&engine, &transfer).await, vec![OWN.to_string()]);
    assert_eq!(state_of(&engine, OWN), None);
}

#[tokio::test]
async fn a_pulled_replacement_hands_the_owners_old_object_to_the_vacuum() {
    let (engine, remote, transfer) = signed_in();
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p1", "u1", OWN, "1")], vec![]),
    )
    .await;

    pull(
        &engine,
        &remote,
        page("2", vec![server_row("p1", "u1", OWN_NEXT, "2")], vec![]),
    )
    .await;

    assert_eq!(state_of(&engine, OWN), Some(AttachmentState::Orphaned));
    assert_eq!(state_of(&engine, OWN_NEXT), Some(AttachmentState::Queued));
    assert_eq!(vacuumed(&engine, &transfer).await, vec![OWN.to_string()]);
}

// MARK: - What keeps an object

/// A pull that carries the server's older reference must not orphan the one a
/// queued local write set: the write has not reached the server yet.
#[tokio::test]
async fn a_pending_ref_survives_a_pull_that_carries_another() {
    let (engine, remote, transfer) = signed_in();
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p1", "u1", OWN, "1")], vec![]),
    )
    .await;
    let mut columns = Map::new();
    columns.insert("photo".into(), json!(OWN_NEXT));
    engine
        .apply(LocalMutation {
            table: "todos".into(),
            pk: "p1".into(),
            op: Op::Update,
            columns,
            transforms: None,
            precondition: None,
            batch_id: None,
            hlc: None,
            mutation_id: Some("m1".into()),
        })
        .expect("replace the photo locally");
    engine
        .enqueue_upload(EnqueueUpload {
            reference: OWN_NEXT.into(),
            upload_id: "own-next".into(),
            table: "todos".into(),
            pk: "p1".into(),
            column: "photo".into(),
            bucket: "media".into(),
            owner: "u1".into(),
            local_path: "/sandbox/own-next.png".into(),
            size: 9,
            sha256: None,
            content_type: None,
        })
        .expect("enqueue the new photo");

    // A peer edits the title: the server row still carries the old photo.
    pull(
        &engine,
        &remote,
        page("2", vec![server_row("p1", "u1", OWN, "2")], vec![]),
    )
    .await;

    assert_eq!(state_of(&engine, OWN_NEXT), Some(AttachmentState::Queued));
    let row = engine.read_row("todos", "p1").expect("read").expect("row");
    assert_eq!(row.columns.get("photo"), Some(&json!(OWN_NEXT)));
    assert_eq!(vacuumed(&engine, &transfer).await, Vec::<String>::new());
}

/// A rehydration drops the rows the fresh snapshot omits, which says nothing
/// about the server: the row may only have left this device's scope.
#[tokio::test]
async fn a_rehydration_drop_is_a_local_eviction() {
    let (engine, remote, transfer) = signed_in();
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p1", "u1", OWN, "1")], vec![]),
    )
    .await;

    pull(&engine, &remote, signal("CHECKPOINT_EXPIRED")).await;
    pull(&engine, &remote, page("5", vec![], vec![])).await;

    assert!(engine.read_row("todos", "p1").expect("read").is_none());
    assert_eq!(state_of(&engine, OWN), Some(AttachmentState::Evicted));
    assert_eq!(vacuumed(&engine, &transfer).await, Vec::<String>::new());
}

/// Another user's object is theirs to remove, even after its row is gone:
/// this device only evicts its copy.
#[tokio::test]
async fn a_peer_object_is_evicted_and_never_removed_from_storage() {
    let (engine, remote, transfer) = signed_in();
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p9", "u2", PEER, "1")], vec![]),
    )
    .await;

    pull(
        &engine,
        &remote,
        page("2", vec![], vec![tombstone("p9", "2")]),
    )
    .await;

    assert_eq!(state_of(&engine, PEER), Some(AttachmentState::Evicted));
    assert_eq!(vacuumed(&engine, &transfer).await, Vec::<String>::new());
}

/// Two rows can carry one reference: the object stays while either does.
#[tokio::test]
async fn a_ref_shared_with_a_second_row_survives_the_first_rows_tombstone() {
    let (engine, remote, transfer) = signed_in();
    pull(
        &engine,
        &remote,
        page(
            "1",
            vec![
                server_row("p1", "u1", OWN, "1"),
                server_row("p2", "u1", OWN, "1"),
            ],
            vec![],
        ),
    )
    .await;

    pull(
        &engine,
        &remote,
        page("2", vec![], vec![tombstone("p1", "2")]),
    )
    .await;

    assert_eq!(state_of(&engine, OWN), Some(AttachmentState::Queued));
    assert_eq!(vacuumed(&engine, &transfer).await, Vec::<String>::new());
}

/// The store records no user before a token names one, so nothing it holds is
/// that user's to remove.
#[tokio::test]
async fn a_store_without_a_recorded_user_only_evicts() {
    let remote = Arc::new(ScriptedRemote::new());
    let transfer = Arc::new(FakeTransfer::new());
    let engine = engine(Setup {
        remote: remote.clone(),
        transfer: transfer.clone(),
        root: None,
        attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
    });
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p1", "u1", OWN, "1")], vec![]),
    )
    .await;

    pull(
        &engine,
        &remote,
        page("2", vec![], vec![tombstone("p1", "2")]),
    )
    .await;

    assert_eq!(state_of(&engine, OWN), Some(AttachmentState::Evicted));
}

// MARK: - Evicted rows

/// A peer's object this device downloaded, then dropped by a pulled delete:
/// evicted, with its cached bytes under `root`.
async fn evicted_peer_download(
    root: &Path,
) -> (SyncEngine, Arc<ScriptedRemote>, Arc<FakeTransfer>, PathBuf) {
    let remote = Arc::new(ScriptedRemote::new());
    let transfer = Arc::new(FakeTransfer::new());
    let engine = engine(Setup {
        remote: remote.clone(),
        transfer: transfer.clone(),
        root: Some(root.to_path_buf()),
        attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
    });
    sign_in(&engine, "u1");
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p9", "u2", PEER, "1")], vec![]),
    )
    .await;
    let cached = root.join("downloads").join(OWN_SHA256);
    std::fs::create_dir_all(cached.parent().expect("parent")).expect("downloads dir");
    std::fs::write(&cached, b"peer-bytes").expect("cache the bytes");
    let mut downloaded = Map::new();
    downloaded.insert("state".into(), json!("synced"));
    downloaded.insert("sha256".into(), json!(OWN_SHA256));
    downloaded.insert("size".into(), json!(10));
    downloaded.insert("local_path".into(), json!(cached.to_string_lossy()));
    engine
        .patch_attachment(PEER, &downloaded)
        .expect("record the download");
    pull(
        &engine,
        &remote,
        page("2", vec![], vec![tombstone("p9", "2")]),
    )
    .await;
    assert_eq!(state_of(&engine, PEER), Some(AttachmentState::Evicted));
    (engine, remote, transfer, cached)
}

/// The vacuum deletes an evicted row's cached bytes and forgets their path,
/// keeps the row and its hash, and never asks Storage for anything.
#[tokio::test]
async fn the_vacuum_deletes_an_evicted_rows_bytes_and_never_calls_storage() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (engine, _remote, transfer, cached) = evicted_peer_download(dir.path()).await;

    assert_eq!(vacuumed(&engine, &transfer).await, Vec::<String>::new());

    assert!(!cached.exists(), "the cached bytes are deleted");
    let evicted = engine
        .get_attachment(PEER)
        .expect("read")
        .expect("the row stays");
    assert_eq!(evicted.state, AttachmentState::Evicted);
    assert_eq!(evicted.local_path, None);
    assert_eq!(evicted.sha256.as_deref(), Some(OWN_SHA256));
    assert_eq!(
        engine.orphaned_attachments().expect("listed"),
        Vec::<kizunasync_store::AttachmentEntry>::new()
    );
}

/// A pull that carries an evicted reference again queues its download, and
/// the hash the row kept verifies it.
#[tokio::test]
async fn a_pull_that_carries_an_evicted_ref_again_queues_it_under_the_kept_hash() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (engine, remote, transfer, _cached) = evicted_peer_download(dir.path()).await;
    assert_eq!(vacuumed(&engine, &transfer).await, Vec::<String>::new());

    pull(
        &engine,
        &remote,
        page("3", vec![server_row("p9", "u2", PEER, "3")], vec![]),
    )
    .await;

    let queued = engine
        .get_attachment(PEER)
        .expect("read")
        .expect("the row is back");
    assert_eq!(queued.state, AttachmentState::Queued);
    assert_eq!(queued.direction, "download");
    assert_eq!(queued.sha256.as_deref(), Some(OWN_SHA256));
    assert_eq!(queued.size, Some(10));
    assert_eq!(queued.local_path, None);
}

// MARK: - Push verdicts

/// Write `photo` onto `todos`/`pk` locally.
fn replace_photo(engine: &SyncEngine, pk: &str, photo: &str, mutation_id: &str) {
    let mut columns = Map::new();
    columns.insert("photo".into(), json!(photo));
    engine
        .apply(LocalMutation {
            table: "todos".into(),
            pk: pk.into(),
            op: Op::Update,
            columns,
            transforms: None,
            precondition: None,
            batch_id: None,
            hlc: None,
            mutation_id: Some(mutation_id.into()),
        })
        .expect("replace the photo locally");
}

/// The server applied this device's replacement, so the reference it
/// replaced is garbage the moment the verdict lands.
#[tokio::test]
async fn an_applied_replacement_hands_the_owners_old_object_to_the_vacuum() {
    let (engine, remote, transfer) = signed_in();
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p1", "u1", OWN, "1")], vec![]),
    )
    .await;
    replace_photo(&engine, "p1", OWN_NEXT, "m1");

    engine.push_once().await.expect("push");

    assert_eq!(state_of(&engine, OWN), Some(AttachmentState::Orphaned));
    assert_eq!(vacuumed(&engine, &transfer).await, vec![OWN.to_string()]);
}

/// The server applied this device's delete of the row.
#[tokio::test]
async fn an_applied_delete_hands_the_owners_object_to_the_vacuum() {
    let (engine, remote, transfer) = signed_in();
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p1", "u1", OWN, "1")], vec![]),
    )
    .await;
    engine
        .apply(LocalMutation {
            table: "todos".into(),
            pk: "p1".into(),
            op: Op::Delete,
            columns: Map::new(),
            transforms: None,
            precondition: None,
            batch_id: None,
            hlc: None,
            mutation_id: Some("m1".into()),
        })
        .expect("delete the row locally");

    engine.push_once().await.expect("push");

    assert_eq!(state_of(&engine, OWN), Some(AttachmentState::Orphaned));
    assert_eq!(vacuumed(&engine, &transfer).await, vec![OWN.to_string()]);
}

/// A write the server refused never carried its new reference anywhere: the
/// object it introduced is garbage, and the one the server row keeps stays.
#[tokio::test]
async fn a_rejected_write_hands_the_object_it_introduced_to_the_vacuum() {
    let (engine, remote, transfer) = signed_in();
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p1", "u1", OWN, "1")], vec![]),
    )
    .await;
    replace_photo(&engine, "p1", OWN_NEXT, "m1");
    engine
        .enqueue_upload(EnqueueUpload {
            reference: OWN_NEXT.into(),
            upload_id: "own-next".into(),
            table: "todos".into(),
            pk: "p1".into(),
            column: "photo".into(),
            bucket: "media".into(),
            owner: "u1".into(),
            local_path: "/sandbox/own-next.png".into(),
            size: 9,
            sha256: None,
            content_type: None,
        })
        .expect("enqueue the new photo");
    remote.enqueue_push(PushResponse {
        verdicts: Some(vec![Verdict {
            mutation_id: "m1".into(),
            verdict: "rejected".into(),
            reason: Some("CONSTRAINT".into()),
            server_row: Some(server_row("p1", "u1", OWN, "1").columns),
        }]),
        signal: None,
        batch: None,
        unreadable: vec![],
    });

    engine.push_once().await.expect("push");

    assert_eq!(state_of(&engine, OWN_NEXT), Some(AttachmentState::Orphaned));
    assert_eq!(state_of(&engine, OWN), Some(AttachmentState::Queued));
    assert_eq!(
        vacuumed(&engine, &transfer).await,
        vec![OWN_NEXT.to_string()]
    );
}

/// A replacement of another user's object hands nothing to Storage: this
/// device only evicts its copy.
#[tokio::test]
async fn an_applied_replacement_of_a_peer_object_evicts_it() {
    let (engine, remote, transfer) = signed_in();
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p9", "u2", PEER, "1")], vec![]),
    )
    .await;
    replace_photo(&engine, "p9", OWN_NEXT, "m1");

    engine.push_once().await.expect("push");

    assert_eq!(state_of(&engine, PEER), Some(AttachmentState::Evicted));
    assert_eq!(vacuumed(&engine, &transfer).await, Vec::<String>::new());
}

/// A later write of the same push that puts the reference back keeps it: the
/// row still carries it once every verdict landed.
#[tokio::test]
async fn a_ref_the_row_carries_again_survives_the_verdict_that_replaced_it() {
    let (engine, remote, transfer) = signed_in();
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p1", "u1", OWN, "1")], vec![]),
    )
    .await;
    replace_photo(&engine, "p1", OWN_NEXT, "m1");
    replace_photo(&engine, "p1", OWN, "m2");

    engine.push_once().await.expect("push");

    assert_eq!(state_of(&engine, OWN), Some(AttachmentState::Queued));
    assert_eq!(vacuumed(&engine, &transfer).await, Vec::<String>::new());
}

// MARK: - A removal Storage refuses

/// The failure the second segment of a reference names, as in `u1/503/own.png`.
fn failure_named(reference: &str) -> TransferError {
    let name = reference.split('/').nth(1).unwrap_or_default();
    match name {
        "unauthorized" => TransferError::Unauthorized,
        "timed-out" => TransferError::TimedOut {
            detail: "removal".into(),
        },
        "failed" => TransferError::Failed("network down".into()),
        "interrupted" => TransferError::Interrupted { offset: 0 },
        status => TransferError::Http {
            status: status.parse().expect("a status"),
            detail: "refused".into(),
        },
    }
}

/// Refuses every removal the way the reference says, and counts the calls.
#[derive(Default)]
struct RefusingByName {
    inner: FakeTransfer,
    calls: Mutex<BTreeMap<String, u32>>,
}

#[async_trait]
impl Transfer for RefusingByName {
    fn supports_resumable(&self) -> bool {
        false
    }

    async fn upload_single_shot(
        &self,
        target: &UploadTarget,
        bytes: &[u8],
    ) -> Result<(), TransferError> {
        self.inner.upload_single_shot(target, bytes).await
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
        *self
            .calls
            .lock()
            .expect("lock")
            .entry(target.path.clone())
            .or_default() += 1;
        Err(failure_named(&target.path))
    }
}

/// A synced queue row of `u1` for `reference`, caching `local_path`.
fn synced_row(reference: &str, sha256: &str, local_path: Option<&Path>) -> AttachmentEntry {
    AttachmentEntry {
        reference: reference.into(),
        upload_id: "own".into(),
        table: "todos".into(),
        pk: "p1".into(),
        column: "photo".into(),
        bucket: "media".into(),
        owner: "u1".into(),
        sha256: Some(sha256.into()),
        content_type: None,
        size: Some(9),
        local_path: local_path.map(|path| path.to_string_lossy().into_owned()),
        direction: "upload".into(),
        state: AttachmentState::Synced,
        in_flight: false,
        fingerprint: None,
        progress: 0,
        attempts: 0,
        permanent: false,
        chunk_offset: 0,
        tus_url: None,
        error: None,
        created_at: attachment_fixtures::NOW.into(),
        updated_at: attachment_fixtures::NOW.into(),
        error_code: None,
    }
}

#[tokio::test]
async fn every_removal_failure_ends_evicted_after_its_own_number_of_attempts() {
    const BUDGET: u32 = 3;
    let names: Vec<String> = (300..=599)
        .map(|status| status.to_string())
        .chain(["unauthorized", "timed-out", "failed", "interrupted"].map(String::from))
        .collect();
    let transfer = Arc::new(RefusingByName::default());
    let engine = engine(Setup {
        remote: Arc::new(ScriptedRemote::new()),
        transfer: transfer.clone(),
        root: None,
        attachment_attempts: i64::from(BUDGET),
    });
    sign_in(&engine, "u1");
    let refused = |name: &str| ["401", "403", "unauthorized"].contains(&name);
    let reference_of = |name: &str| format!("u1/{name}/own.png");
    for name in &names {
        let reference = reference_of(name);
        engine
            .put_attachment(&synced_row(&reference, OWN_SHA256, None))
            .expect("put");
        engine.orphan_attachment(&reference).expect("orphan");
    }

    for vacuum in 1..=4 {
        engine.vacuum_attachments().await.expect("vacuum");

        for name in &names {
            let row = engine
                .get_attachment(&reference_of(name))
                .expect("read")
                .expect("the row stays");
            let expected = match (refused(name), vacuum < BUDGET) {
                (true, _) => (AttachmentState::Evicted, 0),
                (false, true) => (AttachmentState::Orphaned, i64::from(vacuum)),
                (false, false) => (AttachmentState::Evicted, i64::from(BUDGET - 1)),
            };
            assert_eq!((row.state, row.attempts), expected, "{name} after {vacuum}");
            assert_eq!(row.sha256.as_deref(), Some(OWN_SHA256), "{name}");
        }
    }
    let calls = transfer.calls.lock().expect("lock");
    for name in &names {
        let expected = if refused(name) { 1 } else { BUDGET };
        assert_eq!(calls.get(&reference_of(name)), Some(&expected), "{name}");
    }
}

// MARK: - Removals and shared files

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Removed,
    Status(u16),
    Network,
}

impl Outcome {
    fn answer(self) -> Result<(), TransferError> {
        match self {
            Self::Removed => Ok(()),
            Self::Status(status) => Err(TransferError::Http {
                status,
                detail: "unavailable".into(),
            }),
            Self::Network => Err(TransferError::Failed("network down".into())),
        }
    }

    /// The text a failed removal records on its row.
    fn recorded_failure(self) -> Option<String> {
        match self {
            Self::Removed => None,
            Self::Status(status) => {
                Some(format!("transfer failed with HTTP {status}: unavailable"))
            }
            Self::Network => Some("transfer failed: network down".into()),
        }
    }
}

/// Answers removals in the scripted order, then succeeds.
#[derive(Default)]
struct ScriptedRemoval {
    inner: FakeTransfer,
    script: Mutex<VecDeque<Outcome>>,
    calls: Mutex<Vec<(String, Outcome)>>,
}

#[async_trait]
impl Transfer for ScriptedRemoval {
    fn supports_resumable(&self) -> bool {
        false
    }

    async fn upload_single_shot(
        &self,
        target: &UploadTarget,
        bytes: &[u8],
    ) -> Result<(), TransferError> {
        self.inner.upload_single_shot(target, bytes).await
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
        let outcome = self
            .script
            .lock()
            .expect("lock")
            .pop_front()
            .unwrap_or(Outcome::Removed);
        self.calls
            .lock()
            .expect("lock")
            .push((target.path.clone(), outcome));
        outcome.answer()
    }
}

/// The contents the generated rows share, one sandbox file each.
const SHARED: [&[u8]; 3] = [b"first file", b"second file", b"third file"];

#[derive(Debug, Clone)]
struct Purge {
    /// Per row: the content it caches, and whether it starts orphaned.
    rows: Vec<(usize, bool)>,
    budget: i64,
    /// Per vacuum round: a live row orphaned before it.
    rounds: Vec<Option<usize>>,
    script: Vec<Outcome>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Expected {
    Live,
    Orphaned {
        attempts: i64,
        failure: Option<(String, &'static str)>,
    },
    Evicted,
    Purged,
}

/// What one removal answer leaves of an orphaned row.
fn after_removal(row: &Expected, outcome: Outcome, budget: i64) -> Result<Expected, TestCaseError> {
    let Expected::Orphaned { attempts, .. } = row else {
        return Err(TestCaseError::fail(format!("a removal for a {row:?} row")));
    };
    let attempts = attempts + 1;
    Ok(match outcome.recorded_failure() {
        None => Expected::Purged,
        Some(_) if matches!(outcome, Outcome::Status(401 | 403)) || attempts >= budget => {
            Expected::Evicted
        }
        Some(text) => Expected::Orphaned {
            attempts,
            failure: Some((text, "TRANSFER")),
        },
    })
}

fn check_queue(
    engine: &SyncEngine,
    purge: &Purge,
    model: &[Expected],
    files: &[PathBuf],
) -> TestCaseResult {
    for (index, expected) in model.iter().enumerate() {
        let content = purge.rows[index].0;
        let held = engine.get_attachment(&format!("u1/p{index}/own.png"))?;
        let Some(held) = held else {
            prop_assert_eq!(expected, &Expected::Purged, "row {} left the queue", index);
            continue;
        };
        let digest = kizunasync_transfer::sha256_hex(SHARED[content]);
        prop_assert_eq!(held.sha256.as_deref(), Some(digest.as_str()));
        let cached = files[content].to_string_lossy().into_owned();
        match expected {
            Expected::Live => {
                prop_assert_eq!(held.state, AttachmentState::Synced);
                prop_assert_eq!(held.local_path, Some(cached));
            }
            Expected::Orphaned { attempts, failure } => {
                prop_assert_eq!(held.state, AttachmentState::Orphaned);
                prop_assert_eq!(held.attempts, *attempts);
                prop_assert_eq!(held.error, failure.as_ref().map(|(text, _)| text.clone()));
                prop_assert_eq!(
                    held.error_code.as_deref(),
                    failure.as_ref().map(|(_, code)| *code)
                );
            }
            Expected::Evicted => {
                prop_assert_eq!(held.state, AttachmentState::Evicted);
                prop_assert_eq!(held.local_path, None);
            }
            Expected::Purged => return Err(TestCaseError::fail(format!("row {index} stayed"))),
        }
    }
    for (content, file) in files.iter().enumerate() {
        let used = purge.rows.iter().any(|(used, _)| *used == content);
        let named = model.iter().zip(&purge.rows).any(|(row, (used, _))| {
            *used == content && matches!(row, Expected::Live | Expected::Orphaned { .. })
        });
        prop_assert_eq!(file.exists(), used && named, "file {}", content);
    }
    Ok(())
}

async fn purge_rounds(purge: &Purge) -> TestCaseResult {
    let dir = tempfile::tempdir()?;
    let transfer = Arc::new(ScriptedRemoval {
        script: Mutex::new(purge.script.iter().copied().collect()),
        ..ScriptedRemoval::default()
    });
    let engine = engine(Setup {
        remote: Arc::new(ScriptedRemote::new()),
        transfer: transfer.clone(),
        root: Some(dir.path().to_path_buf()),
        attachment_attempts: purge.budget,
    });
    sign_in(&engine, "u1");
    std::fs::create_dir_all(dir.path().join("content"))?;
    let files: Vec<PathBuf> = SHARED
        .iter()
        .map(|bytes| {
            dir.path()
                .join("content")
                .join(kizunasync_transfer::sha256_hex(bytes))
        })
        .collect();
    let mut model = Vec::new();
    for (index, (content, orphaned)) in purge.rows.iter().enumerate() {
        std::fs::write(&files[*content], SHARED[*content])?;
        let reference = format!("u1/p{index}/own.png");
        let digest = kizunasync_transfer::sha256_hex(SHARED[*content]);
        engine.put_attachment(&synced_row(&reference, &digest, Some(&files[*content])))?;
        model.push(if *orphaned {
            engine.orphan_attachment(&reference)?;
            Expected::Orphaned {
                attempts: 0,
                failure: None,
            }
        } else {
            Expected::Live
        });
    }

    for orphaned in &purge.rounds {
        if let Some(index) = orphaned.map(|index| index % model.len())
            && model[index] == Expected::Live
        {
            engine.orphan_attachment(&format!("u1/p{index}/own.png"))?;
            model[index] = Expected::Orphaned {
                attempts: 0,
                failure: None,
            };
        }
        let due: BTreeSet<String> = (0..model.len())
            .filter(|index| matches!(model[*index], Expected::Orphaned { .. }))
            .map(|index| format!("u1/p{index}/own.png"))
            .collect();

        engine.vacuum_attachments().await?;

        let calls: Vec<(String, Outcome)> =
            transfer.calls.lock().expect("lock").drain(..).collect();
        let mut called = BTreeSet::new();
        for (reference, outcome) in calls {
            prop_assert!(called.insert(reference.clone()), "{} twice", reference);
            let index = (0..model.len())
                .find(|index| reference == format!("u1/p{index}/own.png"))
                .ok_or_else(|| TestCaseError::fail("an unknown reference"))?;
            model[index] = after_removal(&model[index], outcome, purge.budget)?;
        }
        prop_assert_eq!(called, due);
        check_queue(&engine, purge, &model, &files)?;
    }
    Ok(())
}

#[test]
fn the_vacuum_purges_only_removed_objects_and_only_unshared_files() {
    let outcome = prop_oneof![
        3 => Just(Outcome::Removed),
        1 => prop::sample::select(vec![401_u16, 403, 404, 500, 503]).prop_map(Outcome::Status),
        1 => Just(Outcome::Network),
    ];
    let strategy = (
        prop::collection::vec((0_usize..3, any::<bool>()), 1..=6),
        1_i64..=4,
        prop::collection::vec(prop::option::of(0_usize..6), 1..=5),
        prop::collection::vec(outcome, 0..=30),
    )
        .prop_map(|(rows, budget, rounds, script)| Purge {
            rows,
            budget,
            rounds,
            script,
        });
    let purge = |rows: Vec<(usize, bool)>, budget, rounds: usize, script: Vec<Outcome>| Purge {
        rows,
        budget,
        rounds: vec![None; rounds],
        script,
    };
    let alone = vec![(0, true)];
    let unavailable = Outcome::Status(503);
    check_cases(
        96,
        vec![
            purge(vec![(0, false), (0, true)], 3, 2, vec![]),
            purge(vec![(0, true), (0, true)], 3, 2, vec![]),
            purge(alone.clone(), 3, 2, vec![unavailable, Outcome::Removed]),
            purge(
                alone.clone(),
                DEFAULT_ATTACHMENT_ATTEMPTS,
                2,
                vec![Outcome::Status(401)],
            ),
            purge(
                alone.clone(),
                DEFAULT_ATTACHMENT_ATTEMPTS,
                2,
                vec![Outcome::Status(403)],
            ),
            purge(alone, 2, 2, vec![unavailable, unavailable]),
            purge(
                vec![(0, false), (0, true)],
                1,
                1,
                vec![Outcome::Status(403)],
            ),
        ],
        &strategy,
        |purge| drive(purge_rounds(&purge)),
    );
}

// MARK: - A reference back on a live row

const KEYS: [&str; 3] = ["p1", "p2", "p3"];
const REFERENCES: [&str; 3] = [OWN, OWN_NEXT, PEER];

#[derive(Debug, Clone, Copy)]
enum Delivered {
    Row(Option<usize>),
    Deleted,
}

#[derive(Debug, Clone)]
enum Life {
    Pull(Vec<(usize, Delivered)>),
    Change(usize, Option<usize>),
    Orphan(usize),
    Vacuum,
}

/// The reference the local row `pk` names.
fn named_by(engine: &SyncEngine, pk: &str) -> Result<Option<String>, TestCaseError> {
    Ok(engine.read_row("todos", pk)?.and_then(|row| {
        row.columns
            .get("photo")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
    }))
}

/// The references the local rows name.
fn live_references(engine: &SyncEngine) -> Result<BTreeSet<String>, TestCaseError> {
    let mut named = BTreeSet::new();
    for pk in KEYS {
        named.extend(named_by(engine, pk)?);
    }
    Ok(named)
}

fn change_photo(
    engine: &SyncEngine,
    pk: &str,
    photo: Option<usize>,
    step: usize,
) -> TestCaseResult {
    let exists = engine.read_row("todos", pk)?.is_some();
    let mut columns = Map::new();
    columns.insert("photo".into(), json!(photo.map(|index| REFERENCES[index])));
    if !exists {
        columns.insert("owner_id".into(), json!("u1"));
    }
    let written = engine.apply(LocalMutation {
        table: "todos".into(),
        pk: pk.into(),
        op: if exists { Op::Update } else { Op::Insert },
        columns,
        transforms: None,
        precondition: None,
        batch_id: None,
        hlc: None,
        mutation_id: Some(format!("change-{step}")),
    });
    // A deleted row refuses an attachment write.
    match written {
        Ok(()) | Err(kizunasync_engine::EngineError::LocalConstraint(_)) => Ok(()),
        Err(error) => Err(TestCaseError::fail(error.to_string())),
    }
}

async fn references_come_back(steps: &[Life]) -> TestCaseResult {
    let (engine, remote, transfer) = signed_in();
    for (step, life) in steps.iter().enumerate() {
        match life {
            Life::Pull(changes) => {
                let seq = (step + 1).to_string();
                let mut rows = Vec::new();
                let mut tombstones = Vec::new();
                let mut seen = BTreeSet::new();
                let mut delivered = Vec::new();
                for (key, change) in changes.iter().filter(|(key, _)| seen.insert(*key)) {
                    match change {
                        Delivered::Deleted => tombstones.push(tombstone(KEYS[*key], &seq)),
                        Delivered::Row(photo) => {
                            let reference = photo.map_or("", |index| REFERENCES[index]);
                            rows.push(server_row(KEYS[*key], "u1", reference, &seq));
                            if !reference.is_empty() {
                                delivered.push(reference);
                            }
                        }
                    }
                }
                pull(&engine, &remote, page(&seq, rows, tombstones)).await;

                let named = live_references(&engine)?;
                for reference in delivered {
                    if !named.contains(reference) {
                        continue;
                    }
                    let state = state_of(&engine, reference);
                    prop_assert!(
                        !matches!(
                            state,
                            None | Some(AttachmentState::Orphaned | AttachmentState::Evicted)
                        ),
                        "step {}: {} is {:?}",
                        step,
                        reference,
                        state
                    );
                }
            }
            Life::Change(key, photo) => change_photo(&engine, KEYS[*key], *photo, step)?,
            Life::Orphan(index) => engine.orphan_attachment(REFERENCES[*index])?,
            Life::Vacuum => {
                let named = live_references(&engine)?;
                let before = transfer.removed.lock().expect("lock").len();
                engine.vacuum_attachments().await?;
                for target in transfer.removed.lock().expect("lock").iter().skip(before) {
                    prop_assert!(
                        !named.contains(&target.path),
                        "step {}: {}",
                        step,
                        target.path
                    );
                }
            }
        }
    }
    Ok(())
}

#[test]
fn a_reference_back_on_a_live_row_is_downloadable_again() {
    let delivered = prop_oneof![
        3 => prop::option::weighted(0.8, 0_usize..3).prop_map(Delivered::Row),
        1 => Just(Delivered::Deleted),
    ];
    let life = prop_oneof![
        4 => prop::collection::vec((0_usize..3, delivered), 1..=3).prop_map(Life::Pull),
        1 => (0_usize..3, prop::option::of(0_usize..3))
            .prop_map(|(key, photo)| Life::Change(key, photo)),
        1 => (0_usize..3).prop_map(Life::Orphan),
        2 => Just(Life::Vacuum),
    ];
    let put = |key, reference| Life::Pull(vec![(key, Delivered::Row(Some(reference)))]);
    let delete = |key| Life::Pull(vec![(key, Delivered::Deleted)]);
    check_cases(
        128,
        vec![
            vec![put(0, 0), delete(0), put(1, 0)],
            vec![put(0, 0), delete(0), Life::Vacuum, put(1, 0), Life::Vacuum],
            vec![put(0, 0), put(1, 0), delete(0), Life::Vacuum],
            vec![put(2, 2), delete(2), put(2, 2)],
            vec![put(2, 2), delete(2), Life::Vacuum, put(0, 2)],
        ],
        &prop::collection::vec(life, 1..=12),
        |steps| drive(references_come_back(&steps)),
    );
}

// MARK: - Asking before a removal

/// Answers the removability question as scripted and records every removal.
/// While `held`, a question waits to be released.
struct Answering {
    inner: FakeTransfer,
    answer: Mutex<Result<Removal, TransferError>>,
    asked: Mutex<Vec<String>>,
    held: bool,
    question: Notify,
    release: Notify,
}

impl Answering {
    fn new(answer: Result<Removal, TransferError>, held: bool) -> Self {
        Self {
            inner: FakeTransfer::new(),
            answer: Mutex::new(answer),
            asked: Mutex::new(Vec::new()),
            held,
            question: Notify::new(),
            release: Notify::new(),
        }
    }

    fn answer_with(&self, answer: Result<Removal, TransferError>) {
        *self.answer.lock().expect("lock") = answer;
    }

    fn asked(&self) -> Vec<String> {
        self.asked.lock().expect("lock").clone()
    }

    fn removed(&self) -> Vec<String> {
        self.inner
            .removed
            .lock()
            .expect("lock")
            .iter()
            .map(|target| target.path.clone())
            .collect()
    }
}

#[async_trait]
impl Transfer for Answering {
    fn supports_resumable(&self) -> bool {
        false
    }

    async fn upload_single_shot(
        &self,
        target: &UploadTarget,
        bytes: &[u8],
    ) -> Result<(), TransferError> {
        self.inner.upload_single_shot(target, bytes).await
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

    async fn removable(&self, target: &ObjectTarget) -> Result<Removal, TransferError> {
        self.asked.lock().expect("lock").push(target.path.clone());
        if self.held {
            self.question.notify_one();
            self.release.notified().await;
        }
        self.answer.lock().expect("lock").clone()
    }

    async fn remove(&self, target: &ObjectTarget) -> Result<(), TransferError> {
        self.inner.remove(target).await
    }
}

/// An engine signed in as `u1` over `transfer`.
fn asking(transfer: &Arc<Answering>, attempts: i64) -> (SyncEngine, Arc<ScriptedRemote>) {
    let remote = Arc::new(ScriptedRemote::new());
    let engine = engine(Setup {
        remote: remote.clone(),
        transfer: transfer.clone(),
        root: None,
        attachment_attempts: attempts,
    });
    sign_in(&engine, "u1");
    (engine, remote)
}

/// `OWN` orphaned, then one vacuum under `answer`.
async fn vacuumed_under(answer: Result<Removal, TransferError>) -> (SyncEngine, Arc<Answering>) {
    let transfer = Arc::new(Answering::new(answer, false));
    let (engine, _) = asking(&transfer, DEFAULT_ATTACHMENT_ATTEMPTS);
    engine
        .put_attachment(&synced_row(OWN, OWN_SHA256, None))
        .expect("put");
    engine.orphan_attachment(OWN).expect("orphan");

    engine.vacuum_attachments().await.expect("vacuum");

    (engine, transfer)
}

fn row_of(engine: &SyncEngine) -> Option<(AttachmentState, i64)> {
    engine
        .get_attachment(OWN)
        .expect("read")
        .map(|row| (row.state, row.attempts))
}

/// The device holds only a copy of another row's reference. Dropping the copy
/// nominates the object, and the server, which sees the first row, keeps it.
#[tokio::test]
async fn a_copied_reference_that_is_cleared_leaves_an_object_the_server_keeps() {
    let transfer = Arc::new(Answering::new(Ok(Removal::Kept), false));
    let (engine, remote) = asking(&transfer, DEFAULT_ATTACHMENT_ATTEMPTS);
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p2", "u2", OWN, "1")], vec![]),
    )
    .await;
    pull(
        &engine,
        &remote,
        page("2", vec![server_row("p2", "u2", "", "2")], vec![]),
    )
    .await;
    assert_eq!(state_of(&engine, OWN), Some(AttachmentState::Orphaned));

    engine.vacuum_attachments().await.expect("vacuum");

    assert_eq!(transfer.asked(), vec![OWN.to_string()]);
    assert_eq!(transfer.removed(), Vec::<String>::new());
    assert_eq!(row_of(&engine), Some((AttachmentState::Evicted, 0)));
}

#[tokio::test]
async fn an_allowed_removal_deletes_the_object_and_the_row() {
    let (engine, transfer) = vacuumed_under(Ok(Removal::Allowed)).await;

    assert_eq!(transfer.removed(), vec![OWN.to_string()]);
    assert_eq!(row_of(&engine), None);
}

#[tokio::test]
async fn a_kept_object_is_evicted_without_a_storage_call() {
    let (engine, transfer) = vacuumed_under(Ok(Removal::Kept)).await;

    assert_eq!(transfer.removed(), Vec::<String>::new());
    assert_eq!(row_of(&engine), Some((AttachmentState::Evicted, 0)));
}

#[tokio::test]
async fn an_unknown_answer_leaves_the_orphan_to_be_asked_about_again() {
    let (engine, transfer) = vacuumed_under(Ok(Removal::Unknown)).await;

    assert_eq!(transfer.removed(), Vec::<String>::new());
    assert_eq!(row_of(&engine), Some((AttachmentState::Orphaned, 0)));

    transfer.answer_with(Ok(Removal::Allowed));
    engine.vacuum_attachments().await.expect("vacuum");

    assert_eq!(transfer.asked(), vec![OWN.to_string(); 2]);
    assert_eq!(transfer.removed(), vec![OWN.to_string()]);
    assert_eq!(row_of(&engine), None);
}

#[tokio::test]
async fn a_failed_question_counts_an_attempt_like_a_failed_removal() {
    let outage = TransferError::Http {
        status: 503,
        detail: "unavailable".into(),
    };
    let transfer = Arc::new(Answering::new(Err(outage), false));
    let (engine, _) = asking(&transfer, 2);
    engine
        .put_attachment(&synced_row(OWN, OWN_SHA256, None))
        .expect("put");
    engine.orphan_attachment(OWN).expect("orphan");

    engine.vacuum_attachments().await.expect("vacuum");
    assert_eq!(row_of(&engine), Some((AttachmentState::Orphaned, 1)));

    engine.vacuum_attachments().await.expect("vacuum");
    assert_eq!(row_of(&engine), Some((AttachmentState::Evicted, 1)));
    assert_eq!(transfer.removed(), Vec::<String>::new());
}

#[tokio::test]
async fn a_refused_question_ends_in_a_local_eviction() {
    let (engine, transfer) = vacuumed_under(Err(TransferError::Unauthorized)).await;

    assert_eq!(transfer.removed(), Vec::<String>::new());
    assert_eq!(row_of(&engine), Some((AttachmentState::Evicted, 0)));
}

/// A queued write names the reference again while the server is still
/// answering, which voids the answer.
#[tokio::test]
async fn a_write_that_re_adds_the_reference_during_the_question_stops_the_removal() {
    let transfer = Arc::new(Answering::new(Ok(Removal::Allowed), true));
    let (engine, remote) = asking(&transfer, DEFAULT_ATTACHMENT_ATTEMPTS);
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p1", "u1", "", "1")], vec![]),
    )
    .await;
    engine
        .put_attachment(&synced_row(OWN, OWN_SHA256, None))
        .expect("put");
    engine.orphan_attachment(OWN).expect("orphan");

    let (vacuum, ()) = tokio::join!(engine.vacuum_attachments(), async {
        transfer.question.notified().await;
        replace_photo(&engine, "p1", OWN, "m-again");
        transfer.release.notify_one();
    });
    vacuum.expect("vacuum");

    assert_eq!(transfer.removed(), Vec::<String>::new());
    assert_eq!(row_of(&engine), Some((AttachmentState::Orphaned, 0)));
}
