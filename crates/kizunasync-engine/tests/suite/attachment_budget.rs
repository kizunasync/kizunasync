//! One attachment gets a budget of transfer attempts, and the app owns what
//! happens after it.
//!
//! The embedder's queue counts its own attempts, so the kernel charges the
//! budget at the one moment a transfer is about to start: the claim. A row that
//! has already spent its attempts is stopped there instead of driven, landing in
//! `failed` with `permanent` set, and no candidate query returns it again. Retry
//! forgives the budget, cancel stops a transfer and keeps the row retryable, and
//! remove forgets it and hands the sandbox path back.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::attachment_fixtures::{self, Setup, page, sign_in};
use async_trait::async_trait;
use kizunasync_engine::{
    DEFAULT_ATTACHMENT_ATTEMPTS, EngineConfig, EngineDeps, EnqueueUpload, MapAttachmentBytes,
    ScriptedRemote, SyncEngine, rpc,
};
use kizunasync_protocol::Op;
use kizunasync_store::{AttachmentEntry, AttachmentState, LocalMutation, LocalStore};
use kizunasync_transfer::{
    ConfirmMeta, FakeTransfer, ObjectTarget, Transfer, TransferError, UploadTarget, sha256_hex,
};
use proptest::prelude::*;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::task::Poll;

const REFERENCE: &str = "u1/p1/photo.png";
const LOCAL_PATH: &str = "/sandbox/photo.png";
const NOW: &str = "2024-01-01T00:00:00.000Z";

fn engine(attachment_attempts: i64) -> SyncEngine {
    SyncEngine::new(
        LocalStore::open_in_memory().expect("store"),
        EngineConfig {
            tables: BTreeMap::new(),
            schema_version: 1,
            default_limit: None,
            attachment_attempts,
            client_id: "c1".into(),
        },
        Arc::new(ScriptedRemote::new()),
        EngineDeps {
            now: Box::new(|| NOW.into()),
            ..EngineDeps::default()
        },
    )
}

fn queued_upload(engine: &SyncEngine) {
    engine
        .put_attachment(&AttachmentEntry {
            reference: REFERENCE.into(),
            upload_id: "photo".into(),
            table: "todos".into(),
            pk: "p1".into(),
            column: "photo".into(),
            bucket: "media".into(),
            owner: "u1".into(),
            sha256: None,
            content_type: Some("image/png".into()),
            size: Some(9),
            local_path: Some(LOCAL_PATH.into()),
            direction: "upload".into(),
            state: AttachmentState::Queued,
            in_flight: false,
            fingerprint: None,
            progress: 0,
            attempts: 0,
            permanent: false,
            chunk_offset: 0,
            tus_url: None,
            error: None,
            created_at: NOW.into(),
            updated_at: NOW.into(),
            error_code: None,
        })
        .expect("enqueue");
}

/// What the embedder's queue writes when a transfer throws: the attempt it just
/// spent, the failed state, and the released claim.
fn record_failure(engine: &SyncEngine, attempts: i64) {
    let mut patch = Map::new();
    patch.insert("state".into(), json!("failed"));
    patch.insert("in_flight".into(), json!(false));
    patch.insert("attempts".into(), json!(attempts));
    patch.insert("error".into(), json!("network is down"));
    engine
        .patch_attachment(REFERENCE, &patch)
        .expect("record the failure");
}

fn is_pending(engine: &SyncEngine) -> bool {
    engine
        .pending_attachments("upload")
        .expect("pending")
        .iter()
        .any(|entry| entry.reference == REFERENCE)
}

fn drive_until_stopped(engine: &SyncEngine, budget: i64) {
    for attempt in 1..=budget {
        assert!(
            is_pending(engine),
            "attempt {attempt} of {budget} must still be a candidate"
        );
        assert!(
            engine
                .claim_attachment(REFERENCE, AttachmentState::Uploading)
                .expect("claim"),
            "attempt {attempt} of {budget} must be claimable"
        );
        record_failure(engine, attempt);
    }
}

#[test]
fn the_attempt_past_the_budget_stops_the_row_for_good() {
    let engine = engine(DEFAULT_ATTACHMENT_ATTEMPTS);
    queued_upload(&engine);

    drive_until_stopped(&engine, DEFAULT_ATTACHMENT_ATTEMPTS);

    assert!(
        is_pending(&engine),
        "a row that spent its budget is still a candidate until the claim charges it"
    );
    assert!(
        !engine
            .claim_attachment(REFERENCE, AttachmentState::Uploading)
            .expect("claim past the budget"),
        "the claim past the budget must be refused"
    );

    let status = engine
        .attachment_status(REFERENCE)
        .expect("status")
        .expect("the row is still there");
    assert_eq!(status.state, AttachmentState::Failed);
    assert!(status.permanent, "the budget stopped it for good");
    assert!(
        !is_pending(&engine),
        "a permanent row is no candidate for any later drive"
    );
    assert_eq!(
        engine
            .get_attachment(REFERENCE)
            .expect("entry")
            .expect("present")
            .attempts,
        DEFAULT_ATTACHMENT_ATTEMPTS,
        "the row records the attempts it consumed, not the claim that stopped it"
    );
}

/// The budget is the config's, so a client that asks for fewer attempts gets
/// fewer.
#[test]
fn the_configured_budget_is_the_one_charged() {
    let engine = engine(2);
    queued_upload(&engine);

    drive_until_stopped(&engine, 2);

    assert!(
        !engine
            .claim_attachment(REFERENCE, AttachmentState::Uploading)
            .expect("claim past the budget")
    );
    assert!(
        engine
            .attachment_status(REFERENCE)
            .expect("status")
            .expect("present")
            .permanent
    );
}

#[test]
fn retry_forgives_the_budget_and_makes_the_row_a_candidate_again() {
    let engine = engine(2);
    queued_upload(&engine);
    drive_until_stopped(&engine, 2);
    assert!(
        !engine
            .claim_attachment(REFERENCE, AttachmentState::Uploading)
            .expect("claim past the budget")
    );

    assert!(engine.retry_attachment(REFERENCE).expect("retry"));

    let entry = engine
        .get_attachment(REFERENCE)
        .expect("entry")
        .expect("present");
    assert_eq!(entry.state, AttachmentState::Queued);
    assert_eq!(entry.attempts, 0);
    assert!(!entry.permanent);
    assert!(entry.error.is_none());
    assert!(is_pending(&engine), "the forgiven row drives again");
    assert!(
        !engine.retry_attachment("u1/p1/absent.png").expect("retry"),
        "a reference no row carries retries nothing"
    );
}

#[test]
fn cancel_stops_the_transfer_and_leaves_the_row_retryable() {
    let engine = engine(DEFAULT_ATTACHMENT_ATTEMPTS);
    queued_upload(&engine);
    assert!(
        engine
            .claim_attachment(REFERENCE, AttachmentState::Uploading)
            .expect("claim")
    );

    assert!(engine.cancel_attachment(REFERENCE).expect("cancel"));

    let entry = engine
        .get_attachment(REFERENCE)
        .expect("entry")
        .expect("present");
    assert_eq!(entry.state, AttachmentState::Failed);
    assert!(!entry.in_flight, "the claim is released");
    assert!(!entry.permanent, "cancelling is not the budget's refusal");
    assert!(is_pending(&engine));
}

#[test]
fn remove_forgets_the_row_and_hands_back_the_sandbox_path() {
    let engine = engine(DEFAULT_ATTACHMENT_ATTEMPTS);
    queued_upload(&engine);

    assert_eq!(
        engine.remove_attachment(REFERENCE).expect("remove"),
        Some(LOCAL_PATH.to_string()),
        "the host deletes the bytes this engine cannot"
    );

    assert!(
        engine
            .attachment_status(REFERENCE)
            .expect("status")
            .is_none()
    );
    assert_eq!(
        engine.remove_attachment(REFERENCE).expect("remove again"),
        None
    );
}

// MARK: - Native sync wakes

struct PendingUploads {
    engine: SyncEngine,
    bytes: Arc<MapAttachmentBytes>,
    remote: Arc<ScriptedRemote>,
    recipient: Arc<FakeTransfer>,
}

impl PendingUploads {
    async fn new(root: &Path) -> Self {
        let bytes = Arc::new(MapAttachmentBytes::new());
        let remote = Arc::new(ScriptedRemote::new());
        let recipient = Arc::new(FakeTransfer::new());
        let engine = attachment_fixtures::engine(Setup {
            remote: remote.clone(),
            transfer: recipient.clone(),
            root: Some(root.to_owned()),
            attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
        })
        .with_attachment_bytes(bytes.clone());
        sign_in(&engine, "u1");
        engine.seed_checkpoint("1").await.unwrap();
        Self {
            engine,
            bytes,
            remote,
            recipient,
        }
    }

    fn add(&self, index: usize) {
        let pk = format!("p{index:03}");
        let reference = photo(index);
        let payload = reference.as_bytes().to_vec();
        let mut columns = Map::new();
        columns.insert("owner_id".into(), json!("u1"));
        columns.insert("photo".into(), json!(reference));
        self.engine
            .apply(LocalMutation {
                table: "todos".into(),
                pk: pk.clone(),
                op: Op::Insert,
                columns,
                transforms: None,
                precondition: None,
                batch_id: None,
                hlc: None,
                mutation_id: Some(format!("m-{pk}")),
            })
            .unwrap();
        let local_path = format!("/sandbox/{pk}.png");
        self.engine
            .enqueue_upload(EnqueueUpload {
                reference,
                upload_id: pk.clone(),
                table: "todos".into(),
                pk,
                column: "photo".into(),
                bucket: "media".into(),
                owner: "u1".into(),
                local_path: local_path.clone(),
                size: i64::try_from(payload.len()).unwrap(),
                sha256: None,
                content_type: None,
            })
            .unwrap();
        self.bytes.insert(local_path, payload);
    }

    fn mark_moved(&self, index: usize) {
        let reference = photo(index);
        let digest = sha256_hex(reference.as_bytes());
        let mut patch = Map::new();
        patch.insert("sha256".into(), json!(digest));
        patch.insert(
            "local_path".into(),
            json!(format!("/previous/content/{digest}")),
        );
        self.engine.patch_attachment(&reference, &patch).unwrap();
    }

    async fn wake(&self, cursor: &str) {
        self.remote.enqueue_pull(page(cursor, vec![], vec![]));
        self.engine.sync().await.unwrap();
        assert_eq!(self.engine.get_checkpoint().unwrap(), cursor);
        assert_eq!(self.engine.get_outbox_depth().unwrap(), 0);
    }

    async fn pending(&self) -> usize {
        let answer = rpc::dispatch(
            &self.engine,
            "attachment_pending",
            r#"{"direction":"upload"}"#,
        )
        .await;
        let envelope: Value = serde_json::from_str(&answer).unwrap();
        assert_eq!(envelope["ok"], true);
        envelope["value"].as_array().unwrap().len()
    }

    fn confirmed(&self) -> Vec<String> {
        self.recipient
            .confirmed
            .lock()
            .unwrap()
            .iter()
            .map(|(target, meta, table)| {
                assert_eq!(table, "todos");
                assert_eq!(target.bucket, "media");
                assert_eq!(meta.sha256, sha256_hex(target.path.as_bytes()));
                target.path.clone()
            })
            .collect()
    }
}

fn photo(index: usize) -> String {
    format!("u1/p{index:03}/photo.png")
}

#[tokio::test]
async fn each_wake_gives_the_pull_a_turn_after_at_most_32_uploads() {
    for size in [31_usize, 32, 33, 65] {
        let dir = tempfile::tempdir().unwrap();
        let batch = PendingUploads::new(dir.path()).await;
        for index in 0..size {
            batch.add(index);
        }
        assert_eq!(batch.pending().await, size);
        for wake in 1..=size.div_ceil(32) {
            batch.wake(&(wake + 1).to_string()).await;
            let sent = (wake * 32).min(size);
            assert_eq!(batch.confirmed(), (0..sent).map(photo).collect::<Vec<_>>());
            assert_eq!(batch.pending().await, size - sent);
            assert_eq!(
                batch.recipient.uploaded.lock().unwrap().as_slice(),
                photo(sent - 1).as_bytes()
            );
        }
    }
}

#[tokio::test]
async fn a_missing_prefix_cannot_starve_later_uploads_or_postpone_repaired_rows_forever() {
    let dir = tempfile::tempdir().unwrap();
    let batch = PendingUploads::new(dir.path()).await;
    for index in 0..67 {
        batch.add(index);
        if index < 65 && index != 17 {
            batch.mark_moved(index);
        }
    }
    batch.wake("2").await;
    assert_eq!(batch.confirmed(), [photo(17)]);
    assert_eq!(batch.pending().await, 66);

    let mut repair = Map::new();
    repair.insert("local_path".into(), json!("/sandbox/p000.png"));
    batch.engine.patch_attachment(&photo(0), &repair).unwrap();
    batch.engine.remove_attachment(&photo(31)).unwrap();
    for index in 67..102 {
        batch.add(index);
    }
    batch.wake("3").await;
    assert_eq!(batch.confirmed(), [photo(17)]);
    batch.wake("4").await;
    let mut expected = vec![photo(17)];
    expected.extend((65..96).map(photo));
    assert_eq!(batch.confirmed(), expected);
    batch.wake("5").await;
    let sent = batch.confirmed();
    assert!(sent.contains(&photo(0)));
    assert!(sent.contains(&photo(66)));
    let untouched = batch.engine.get_attachment(&photo(1)).unwrap().unwrap();
    assert_eq!(untouched.attempts, 0);
    assert_eq!(untouched.state, AttachmentState::Queued);
    assert!(!untouched.in_flight);
}

#[tokio::test]
async fn resetting_a_store_discards_any_stalled_upload_position() {
    let dir = tempfile::tempdir().unwrap();
    let batch = PendingUploads::new(dir.path()).await;
    for index in 10..43 {
        batch.add(index);
        batch.mark_moved(index);
    }
    batch.wake("2").await;
    assert_eq!(batch.confirmed(), Vec::<String>::new());
    batch.engine.reset().await.unwrap();
    sign_in(&batch.engine, "u1");
    batch.engine.seed_checkpoint("3").await.unwrap();
    batch.add(1);
    batch.add(99);
    batch.wake("4").await;
    assert_eq!(batch.confirmed(), [photo(1), photo(99)]);
}

// MARK: - The native queue's budget

/// Answers every upload with a 503 while `refusing`, and otherwise suspends once
/// before it succeeds, so a test can cancel while the upload is pending.
#[derive(Default)]
struct SlowOrRefusing {
    refusing: AtomicBool,
    uploads: AtomicUsize,
    confirms: AtomicUsize,
}

#[async_trait]
impl Transfer for SlowOrRefusing {
    fn supports_resumable(&self) -> bool {
        false
    }

    async fn upload_single_shot(
        &self,
        _target: &UploadTarget,
        _bytes: &[u8],
    ) -> Result<(), TransferError> {
        self.uploads.fetch_add(1, Ordering::SeqCst);
        if self.refusing.load(Ordering::SeqCst) {
            return Err(TransferError::Http {
                status: 503,
                detail: "unavailable".into(),
            });
        }
        tokio::task::yield_now().await;
        Ok(())
    }

    async fn confirm(
        &self,
        _target: &ObjectTarget,
        _meta: &ConfirmMeta,
        _table: &str,
    ) -> Result<(), TransferError> {
        self.confirms.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    async fn download(
        &self,
        _target: &ObjectTarget,
        _to_local_path: &str,
        _sha256: Option<&str>,
    ) -> Result<(), TransferError> {
        Err(TransferError::Failed("this queue never downloads".into()))
    }

    async fn remove(&self, _target: &ObjectTarget) -> Result<(), TransferError> {
        Err(TransferError::Failed("this queue never removes".into()))
    }
}

#[derive(Debug, Clone, Copy)]
enum QueueCall {
    FailedDrive,
    CanceledDrive,
    Retry,
}

/// An engine with its own transfer port and one queued upload.
fn native_queue(budget: i64, transfer: Arc<SlowOrRefusing>) -> SyncEngine {
    let engine = attachment_fixtures::engine(Setup {
        remote: Arc::new(ScriptedRemote::new()),
        transfer,
        root: None,
        attachment_attempts: budget,
    });
    sign_in(&engine, "u1");
    let mut columns = Map::new();
    columns.insert("owner_id".into(), json!("u1"));
    columns.insert("photo".into(), json!(REFERENCE));
    engine
        .apply(LocalMutation {
            table: "todos".into(),
            pk: "p1".into(),
            op: Op::Insert,
            columns,
            transforms: None,
            precondition: None,
            batch_id: None,
            hlc: None,
            mutation_id: Some("m1".into()),
        })
        .expect("apply");
    engine
        .enqueue_upload(EnqueueUpload {
            reference: REFERENCE.into(),
            upload_id: "photo".into(),
            table: "todos".into(),
            pk: "p1".into(),
            column: "photo".into(),
            bucket: "media".into(),
            owner: "u1".into(),
            local_path: LOCAL_PATH.into(),
            size: 9,
            sha256: None,
            content_type: None,
        })
        .expect("enqueue");
    engine
}

async fn call(engine: &SyncEngine, transfer: &SlowOrRefusing, queue_call: QueueCall) {
    let bytes = Arc::new(MapAttachmentBytes::new());
    bytes.insert(LOCAL_PATH, b"png-bytes".to_vec());
    transfer.refusing.store(
        matches!(queue_call, QueueCall::FailedDrive),
        Ordering::SeqCst,
    );
    match queue_call {
        QueueCall::FailedDrive => {
            engine
                .drive_attachment_queue(bytes, 10)
                .await
                .expect("drive");
        }
        QueueCall::CanceledDrive => {
            let mut drive = std::pin::pin!(engine.drive_attachment_queue(bytes, 10));
            let first =
                std::future::poll_fn(|context| Poll::Ready(drive.as_mut().poll(context))).await;
            engine.cancel_attachment(REFERENCE).expect("cancel");
            if first.is_pending() {
                drive.await.expect("drive");
            }
        }
        QueueCall::Retry => {
            engine.retry_attachment(REFERENCE).expect("retry");
        }
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    #[test]
    fn only_failed_transfers_spend_the_attempt_budget(
        budget in 1_i64..=6,
        calls in prop::collection::vec(
            prop::sample::select(vec![
                QueueCall::FailedDrive,
                QueueCall::CanceledDrive,
                QueueCall::Retry,
            ]),
            1..=20,
        ),
    ) {
        let transfer = Arc::new(SlowOrRefusing::default());
        let engine = native_queue(budget, transfer.clone());
        let runtime = tokio::runtime::Builder::new_current_thread().build()?;
        let (mut failures, mut stopped, mut uploads) = (0_i64, false, 0_usize);

        for queue_call in calls {
            runtime.block_on(call(&engine, &transfer, queue_call));
            match queue_call {
                QueueCall::Retry => (failures, stopped) = (0, false),
                _ if stopped => {}
                _ if failures >= budget => stopped = true,
                QueueCall::FailedDrive => (failures, uploads) = (failures + 1, uploads + 1),
                QueueCall::CanceledDrive => uploads += 1,
            }

            let row = engine.get_attachment(REFERENCE)?.ok_or_else(|| TestCaseError::fail("no row"))?;
            prop_assert_eq!(row.attempts, failures, "{:?}", queue_call);
            prop_assert!(row.attempts <= budget);
            prop_assert_eq!(row.permanent, stopped, "{:?}", queue_call);
            prop_assert_ne!(row.state, AttachmentState::Synced);
            prop_assert_eq!(transfer.uploads.load(Ordering::SeqCst), uploads, "{:?}", queue_call);
            prop_assert_eq!(transfer.confirms.load(Ordering::SeqCst), 0);
        }
    }
}
