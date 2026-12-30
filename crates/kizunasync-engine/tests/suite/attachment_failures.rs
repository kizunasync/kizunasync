//! What a failed transfer leaves on its queue row: the engine catalog code of
//! the failure beside its message, and whether the row is retried within the
//! attachment budget or stopped for good.
//!
//! A status the host answered classifies the failure like tus-js-client
//! does: 401 releases the claim without charging it, 403, 409, 423 and every
//! server error are retried within the budget, and any other client error
//! ends the transfer for good.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::attachment_fixtures::{NOW, Setup, engine, page, sign_in};
use crate::support::property::{check_cases, drive as drive_property};
use async_trait::async_trait;
use kizunasync_engine::{
    DEFAULT_ATTACHMENT_ATTEMPTS, MapAttachmentBytes, ScriptedRemote, SyncEngine, rpc,
};
use kizunasync_protocol::Op;
use kizunasync_store::{AttachmentEntry, AttachmentState, LocalMutation};
use kizunasync_transfer::{
    ConfirmMeta, ObjectMetadata, ObjectTarget, Transfer, TransferError, UploadTarget, sha256_hex,
};
use proptest::prelude::*;
use proptest::test_runner::{TestCaseError, TestCaseResult};
use serde_json::{Map, Value, json};
use std::collections::VecDeque;
use std::future::{Future, poll_fn};
use std::path::Path;
use std::pin::{Pin, pin};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::Poll;

const UPLOAD: &str = "u1/p1/up.png";
const DOWNLOAD: &str = "u2/p9/peer.png";
const LOCAL_PATH: &str = "/sandbox/up.png";
const PAYLOAD: &[u8] = b"png-bytes";

/// A transfer whose uploads, confirms and downloads fail with the errors a test
/// scripts, one per call and in order, and succeed once the script is spent.
#[derive(Default)]
struct ScriptedFailures {
    uploads: Mutex<VecDeque<TransferError>>,
    downloads: Mutex<VecDeque<TransferError>>,
    confirms: Mutex<VecDeque<TransferError>>,
    upload_calls: AtomicUsize,
    download_calls: AtomicUsize,
    metadata_calls: AtomicUsize,
    remove_calls: AtomicUsize,
    confirm_calls: AtomicUsize,
    received: Mutex<Vec<(String, Vec<u8>)>>,
}

impl ScriptedFailures {
    fn uploads_failing(errors: Vec<TransferError>) -> Arc<Self> {
        Arc::new(Self {
            uploads: Mutex::new(errors.into()),
            ..Self::default()
        })
    }

    fn downloads_failing(errors: Vec<TransferError>) -> Arc<Self> {
        Arc::new(Self {
            downloads: Mutex::new(errors.into()),
            ..Self::default()
        })
    }
}

#[async_trait]
impl Transfer for ScriptedFailures {
    fn supports_resumable(&self) -> bool {
        false
    }

    async fn upload_single_shot(
        &self,
        target: &UploadTarget,
        bytes: &[u8],
    ) -> Result<(), TransferError> {
        self.upload_calls.fetch_add(1, Ordering::SeqCst);
        tokio::task::yield_now().await;
        if let Some(error) = self.uploads.lock().unwrap().pop_front() {
            return Err(error);
        }
        self.received
            .lock()
            .unwrap()
            .push((target.path.clone(), bytes.to_vec()));
        Ok(())
    }

    async fn confirm(
        &self,
        _target: &ObjectTarget,
        _meta: &ConfirmMeta,
        _table: &str,
    ) -> Result<(), TransferError> {
        self.confirm_calls.fetch_add(1, Ordering::SeqCst);
        tokio::task::yield_now().await;
        self.confirms
            .lock()
            .unwrap()
            .pop_front()
            .map_or(Ok(()), Err)
    }

    async fn download(
        &self,
        _target: &ObjectTarget,
        to_local_path: &str,
        _sha256: Option<&str>,
    ) -> Result<(), TransferError> {
        self.download_calls.fetch_add(1, Ordering::SeqCst);
        if let Some(error) = self.downloads.lock().unwrap().pop_front() {
            return Err(error);
        }
        std::fs::write(to_local_path, PAYLOAD).expect("write the download");
        Ok(())
    }

    async fn metadata(
        &self,
        _target: &ObjectTarget,
    ) -> Result<Option<ObjectMetadata>, TransferError> {
        self.metadata_calls.fetch_add(1, Ordering::SeqCst);
        tokio::task::yield_now().await;
        Ok(Some(ObjectMetadata {
            sha256: sha256_hex(PAYLOAD),
            media_type: None,
        }))
    }

    async fn remove(&self, _target: &ObjectTarget) -> Result<(), TransferError> {
        self.remove_calls.fetch_add(1, Ordering::SeqCst);
        tokio::task::yield_now().await;
        Ok(())
    }
}

/// An engine signed in as `u1` over `transfer`, with its sandbox under `root`.
fn signed_in(transfer: Arc<ScriptedFailures>, root: &Path) -> SyncEngine {
    let engine = engine(Setup {
        remote: Arc::new(ScriptedRemote::new()),
        transfer,
        root: Some(root.to_path_buf()),
        attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
    });
    sign_in(&engine, "u1");
    engine
}

/// A queue row for `reference` in `direction`, queued.
fn queued_row(reference: &str, direction: &str, local_path: Option<&str>) -> AttachmentEntry {
    AttachmentEntry {
        reference: reference.into(),
        upload_id: "up".into(),
        table: "todos".into(),
        pk: "p1".into(),
        column: "photo".into(),
        bucket: "media".into(),
        owner: "u1".into(),
        sha256: Some(sha256_hex(PAYLOAD)),
        content_type: None,
        size: None,
        local_path: local_path.map(str::to_string),
        direction: direction.into(),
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
    }
}

/// A row carrying [`UPLOAD`] and its queued upload.
fn with_queued_upload(engine: &SyncEngine, local_path: Option<&str>) {
    let mut columns = Map::new();
    columns.insert("owner_id".into(), json!("u1"));
    columns.insert("photo".into(), json!(UPLOAD));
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
        .expect("insert the row");
    engine
        .put_attachment(&queued_row(UPLOAD, "upload", local_path))
        .expect("queue the upload");
}

async fn drive(engine: &SyncEngine) {
    let bytes = Arc::new(MapAttachmentBytes::new());
    bytes.insert(LOCAL_PATH, PAYLOAD.to_vec());
    engine
        .drive_attachment_queue(bytes, 10)
        .await
        .expect("drive");
}

fn row(engine: &SyncEngine, reference: &str) -> AttachmentEntry {
    engine
        .get_attachment(reference)
        .expect("read")
        .expect("the row stays")
}

fn http(status: u16) -> TransferError {
    TransferError::Http {
        status,
        detail: "refused".into(),
    }
}

// MARK: - The failure code

#[tokio::test]
async fn an_upload_with_no_sandbox_path_records_a_store_failure() {
    let dir = tempfile::tempdir().expect("tempdir");
    let engine = signed_in(ScriptedFailures::uploads_failing(vec![]), dir.path());
    with_queued_upload(&engine, None);

    drive(&engine).await;

    let failed = row(&engine, UPLOAD);
    assert_eq!(failed.state, AttachmentState::Failed);
    assert_eq!(failed.error.as_deref(), Some("missing sandbox bytes"));
    assert_eq!(failed.error_code.as_deref(), Some("STORE"));
}

#[tokio::test]
async fn a_download_not_on_storage_yet_waits_queued_under_its_code() {
    let dir = tempfile::tempdir().expect("tempdir");
    let engine = signed_in(
        ScriptedFailures::downloads_failing(vec![TransferError::NotYetAvailable]),
        dir.path(),
    );
    engine
        .put_attachment(&queued_row(DOWNLOAD, "download", None))
        .expect("queue the download");

    assert_eq!(
        engine.resolve_download(DOWNLOAD).await.expect("resolve"),
        None
    );

    let waiting = row(&engine, DOWNLOAD);
    assert_eq!(waiting.state, AttachmentState::Queued);
    assert_eq!(waiting.error, None);
    assert_eq!(
        waiting.error_code.as_deref(),
        Some("ATTACHMENT_NOT_YET_AVAILABLE")
    );
    assert_eq!(waiting.attempts, 1);
    let status = engine
        .attachment_status(DOWNLOAD)
        .expect("status")
        .expect("present");
    assert_eq!(
        status.error_code.as_deref(),
        Some("ATTACHMENT_NOT_YET_AVAILABLE")
    );
}

#[tokio::test]
async fn a_download_the_device_cannot_write_records_a_store_failure() {
    let dir = tempfile::tempdir().expect("tempdir");
    let engine = signed_in(
        ScriptedFailures::downloads_failing(vec![TransferError::LocalIo {
            detail: "disk full".into(),
        }]),
        dir.path(),
    );
    engine
        .put_attachment(&queued_row(DOWNLOAD, "download", None))
        .expect("queue the download");

    engine.resolve_download(DOWNLOAD).await.expect("resolve");

    let failed = row(&engine, DOWNLOAD);
    assert_eq!(failed.state, AttachmentState::Failed);
    assert_eq!(failed.error_code.as_deref(), Some("STORE"));
}

#[tokio::test]
async fn a_download_whose_bytes_miss_the_hash_records_the_mismatch_and_retries() {
    let dir = tempfile::tempdir().expect("tempdir");
    let engine = signed_in(
        ScriptedFailures::downloads_failing(vec![TransferError::HashMismatch {
            path: DOWNLOAD.into(),
        }]),
        dir.path(),
    );
    engine
        .put_attachment(&queued_row(DOWNLOAD, "download", None))
        .expect("queue the download");

    assert_eq!(
        engine.resolve_download(DOWNLOAD).await.expect("resolve"),
        None
    );

    let failed = row(&engine, DOWNLOAD);
    assert_eq!(failed.state, AttachmentState::Failed);
    assert!(!failed.permanent);
    assert_eq!(failed.attempts, 1);
    assert_eq!(
        failed.error_code.as_deref(),
        Some("ATTACHMENT_HASH_MISMATCH")
    );
    assert!(
        failed
            .error
            .as_deref()
            .is_some_and(|error| error.starts_with("ATTACHMENT_HASH_MISMATCH: ")),
        "{:?}",
        failed.error
    );
    let status = engine
        .attachment_status(DOWNLOAD)
        .expect("status")
        .expect("present");
    assert_eq!(
        status.error_code.as_deref(),
        Some("ATTACHMENT_HASH_MISMATCH")
    );

    assert!(
        engine
            .resolve_download(DOWNLOAD)
            .await
            .expect("retry")
            .is_some(),
        "a mismatch is retried and the next good download lands"
    );
    assert_eq!(row(&engine, DOWNLOAD).error_code, None);
}

#[tokio::test]
async fn a_success_clears_the_last_failure_code() {
    let dir = tempfile::tempdir().expect("tempdir");
    let engine = signed_in(
        ScriptedFailures::uploads_failing(vec![http(503)]),
        dir.path(),
    );
    with_queued_upload(&engine, Some(LOCAL_PATH));

    drive(&engine).await;
    assert_eq!(row(&engine, UPLOAD).error_code.as_deref(), Some("TRANSFER"));
    drive(&engine).await;

    let synced = row(&engine, UPLOAD);
    assert_eq!(synced.state, AttachmentState::Synced);
    assert_eq!(synced.error_code, None);
}

// MARK: - Retried or stopped

/// Every status the host can answer an upload with, and whether the row
/// ends for good.
#[tokio::test]
async fn an_upload_refused_with_a_client_error_ends_for_good_and_the_rest_retry() {
    let cases = [
        (http(400), true),
        (http(404), true),
        (http(410), true),
        (http(413), true),
        (http(422), true),
        (
            TransferError::SessionRefused {
                status: 400,
                detail: "tus HEAD refused".into(),
            },
            true,
        ),
        (http(403), false),
        (http(409), false),
        (http(423), false),
        (http(500), false),
        (http(503), false),
        (TransferError::Failed("network down".into()), false),
    ];
    for (error, permanent) in cases {
        let dir = tempfile::tempdir().expect("tempdir");
        let transfer = ScriptedFailures::uploads_failing(vec![error.clone()]);
        let engine = signed_in(transfer.clone(), dir.path());
        with_queued_upload(&engine, Some(LOCAL_PATH));

        drive(&engine).await;
        drive(&engine).await;

        let settled = row(&engine, UPLOAD);
        assert_eq!(settled.permanent, permanent, "{error}");
        if permanent {
            assert_eq!(settled.state, AttachmentState::Failed, "{error}");
            assert_eq!(settled.attempts, 1, "{error}");
            assert!(!settled.in_flight, "{error}");
            assert_eq!(
                transfer.upload_calls.load(Ordering::SeqCst),
                1,
                "a stopped upload is never sent again: {error}"
            );
        } else {
            assert_eq!(settled.state, AttachmentState::Synced, "{error}");
            assert_eq!(transfer.upload_calls.load(Ordering::SeqCst), 2, "{error}");
        }
    }
}

#[tokio::test]
async fn a_download_refused_with_a_client_error_ends_for_good() {
    let dir = tempfile::tempdir().expect("tempdir");
    let engine = signed_in(
        ScriptedFailures::downloads_failing(vec![http(400)]),
        dir.path(),
    );
    engine
        .put_attachment(&queued_row(DOWNLOAD, "download", None))
        .expect("queue the download");

    engine.resolve_download(DOWNLOAD).await.expect("resolve");
    assert_eq!(
        engine.resolve_download(DOWNLOAD).await.expect("again"),
        None
    );

    let stopped = row(&engine, DOWNLOAD);
    assert_eq!(stopped.state, AttachmentState::Failed);
    assert!(stopped.permanent);
    assert_eq!(stopped.attempts, 1);
    assert_eq!(stopped.error_code.as_deref(), Some("TRANSFER"));
}

// MARK: - In-flight changes

async fn assert_pending<F: Future>(mut task: Pin<&mut F>) {
    let answer = poll_fn(|cx| Poll::Ready(task.as_mut().poll(cx))).await;
    assert!(answer.is_pending());
}

#[tokio::test]
async fn concurrent_misses_refetch_a_synced_upload_only_once() {
    let dir = tempfile::tempdir().unwrap();
    let transfer = ScriptedFailures::downloads_failing(vec![]);
    let engine = signed_in(transfer.clone(), dir.path());
    let mut missing = queued_row(UPLOAD, "upload", Some(LOCAL_PATH));
    missing.state = AttachmentState::Synced;
    engine.put_attachment(&missing).unwrap();

    let mut first = pin!(engine.resolve_download(UPLOAD));
    let mut second = pin!(engine.resolve_download(UPLOAD));
    assert_pending(first.as_mut()).await;
    assert_pending(second.as_mut()).await;
    let path = first.await.unwrap().unwrap();
    assert_eq!(second.await.unwrap(), Some(path.clone()));
    assert_eq!(std::fs::read(path).unwrap(), PAYLOAD);
    assert_eq!(transfer.download_calls.load(Ordering::SeqCst), 1);
    assert_eq!(transfer.metadata_calls.load(Ordering::SeqCst), 1);
    let done = row(&engine, UPLOAD);
    assert_eq!(done.state, AttachmentState::Synced);
    assert_eq!(done.direction, "download");
    assert_eq!(done.attempts, 1);
}

#[tokio::test]
async fn vacuum_rechecks_the_job_and_the_session_after_a_storage_call() {
    for replace in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let transfer = Arc::new(ScriptedFailures::default());
        let engine = signed_in(transfer.clone(), dir.path());
        let cached = dir.path().join("pending.png");
        std::fs::write(&cached, PAYLOAD).unwrap();
        let mut job = queued_row(UPLOAD, "upload", cached.to_str());
        job.state = AttachmentState::Orphaned;
        engine.put_attachment(&job).unwrap();
        let mut vacuum = pin!(engine.vacuum_attachments());
        assert_pending(vacuum.as_mut()).await;
        if replace {
            job.upload_id = "fresh".into();
            job.state = AttachmentState::Queued;
            engine.put_attachment(&job).unwrap();
        } else {
            sign_in(&engine, "u2");
        }
        let kept = row(&engine, UPLOAD);
        vacuum.await.unwrap();
        assert_eq!(transfer.remove_calls.load(Ordering::SeqCst), 1);
        assert_eq!(row(&engine, UPLOAD), kept);
        assert_eq!(std::fs::read(&cached).unwrap(), PAYLOAD);
    }
}

#[tokio::test]
async fn the_vacuum_keeps_a_ref_reintroduced_by_a_pending_write() {
    let dir = tempfile::tempdir().unwrap();
    let transfer = Arc::new(ScriptedFailures::default());
    let engine = signed_in(transfer.clone(), dir.path());
    with_queued_upload(&engine, Some(LOCAL_PATH));
    let mut orphan = row(&engine, UPLOAD);
    orphan.state = AttachmentState::Orphaned;
    engine.put_attachment(&orphan).unwrap();
    engine.vacuum_attachments().await.unwrap();
    assert_eq!(transfer.remove_calls.load(Ordering::SeqCst), 0);
    assert_eq!(engine.get_outbox_depth().unwrap(), 1);
    assert!(engine.get_attachment(UPLOAD).unwrap().is_some());
}

#[tokio::test]
async fn switching_users_during_metadata_does_not_fetch_an_object_for_the_old_session() {
    let dir = tempfile::tempdir().unwrap();
    let transfer = ScriptedFailures::downloads_failing(vec![]);
    let engine = signed_in(transfer.clone(), dir.path());
    engine
        .put_attachment(&queued_row(DOWNLOAD, "download", None))
        .unwrap();
    let mut waiting = pin!(engine.resolve_download(DOWNLOAD));
    assert_pending(waiting.as_mut()).await;
    sign_in(&engine, "u2");
    assert_eq!(waiting.await.unwrap(), None);
    let untouched = row(&engine, DOWNLOAD);
    assert!(!untouched.in_flight);
    assert_eq!(untouched.attempts, 0);
    assert_eq!(untouched.state, AttachmentState::Queued);
    assert_eq!(transfer.download_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_cancelled_or_replaced_claim_cannot_confirm_a_late_upload() {
    for replace in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let transfer = ScriptedFailures::uploads_failing(vec![]);
        let engine = signed_in(transfer.clone(), dir.path());
        with_queued_upload(&engine, Some(LOCAL_PATH));
        let mut upload = pin!(drive(&engine));
        assert_pending(upload.as_mut()).await;
        assert!(row(&engine, UPLOAD).in_flight);
        let mut pull = pin!(engine.sync_pull());
        assert_pending(pull.as_mut()).await;
        if replace {
            let mut replacement = queued_row(UPLOAD, "upload", Some("/sandbox/new.png"));
            replacement.upload_id = "different".into();
            engine.put_attachment(&replacement).unwrap();
        } else {
            assert!(engine.cancel_attachment(UPLOAD).unwrap());
        }
        let after_change = row(&engine, UPLOAD);
        upload.await;
        pull.await.unwrap();
        assert_eq!(row(&engine, UPLOAD), after_change);
        assert_eq!(transfer.confirm_calls.load(Ordering::SeqCst), 0);
    }
}

#[tokio::test]
async fn a_claim_acquired_during_the_previous_upload_keeps_its_owner() {
    let dir = tempfile::tempdir().unwrap();
    let transfer = ScriptedFailures::uploads_failing(vec![]);
    let engine = signed_in(transfer.clone(), dir.path());
    with_queued_upload(&engine, Some(LOCAL_PATH));
    let next = "u1/p2/other.png";
    let mut later = queued_row(next, "upload", Some(LOCAL_PATH));
    later.pk = "p2".into();
    engine.put_attachment(&later).unwrap();
    let mut upload = pin!(drive(&engine));
    assert_pending(upload.as_mut()).await;
    assert!(
        engine
            .claim_attachment(next, AttachmentState::Uploading)
            .unwrap()
    );
    let claimed = row(&engine, next);
    upload.await;
    assert_eq!(row(&engine, next), claimed);
    assert_eq!(transfer.upload_calls.load(Ordering::SeqCst), 1);
    assert!(engine.cancel_attachment(next).unwrap());
    assert_eq!(row(&engine, next).state, AttachmentState::Failed);
}

#[tokio::test]
async fn successive_syncs_retry_transient_uploads_and_leave_permanent_failures_observable() {
    for (status, permanent) in [(503, false), (413, true)] {
        let dir = tempfile::tempdir().unwrap();
        let transfer = ScriptedFailures::uploads_failing(vec![http(status)]);
        let remote = Arc::new(ScriptedRemote::new());
        let bytes = Arc::new(MapAttachmentBytes::new());
        bytes.insert(LOCAL_PATH, PAYLOAD.to_vec());
        let engine = engine(Setup {
            remote: remote.clone(),
            transfer: transfer.clone(),
            root: Some(dir.path().into()),
            attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
        })
        .with_attachment_bytes(bytes);
        sign_in(&engine, "u1");
        engine.seed_checkpoint("1").await.unwrap();
        with_queued_upload(&engine, Some(LOCAL_PATH));

        for cursor in ["2", "3", "4"] {
            remote.enqueue_pull(page(cursor, vec![], vec![]));
            engine.sync().await.unwrap();
            assert_eq!(engine.get_checkpoint().unwrap(), cursor);
            let waiting = engine.pending_attachments("upload").unwrap();
            assert_eq!(waiting.len(), usize::from(!permanent && cursor == "2"));
            if cursor == "2" {
                let failed = row(&engine, UPLOAD);
                assert_eq!(failed.state, AttachmentState::Failed);
                assert_eq!(failed.permanent, permanent);
            }
        }

        let query = json!({"reference": UPLOAD}).to_string();
        let status: Value =
            serde_json::from_str(&rpc::dispatch(&engine, "attachment_status", &query).await)
                .unwrap();
        assert_eq!(status["ok"], true);
        assert_eq!(status["value"]["permanent"], permanent);
        let received = transfer.received.lock().unwrap();
        if permanent {
            assert_eq!(status["value"]["state"], "failed");
            assert_eq!(transfer.upload_calls.load(Ordering::SeqCst), 1);
            assert!(received.is_empty());
        } else {
            assert_eq!(status["value"]["state"], "synced");
            assert_eq!(transfer.upload_calls.load(Ordering::SeqCst), 2);
            assert_eq!(
                received.as_slice(),
                &[(UPLOAD.to_owned(), PAYLOAD.to_vec())]
            );
        }
    }
}

#[tokio::test]
async fn a_successful_upload_does_not_spend_the_budget_of_a_later_cache_refill() {
    let dir = tempfile::tempdir().unwrap();
    let transfer = Arc::new(ScriptedFailures::default());
    let engine = signed_in(transfer.clone(), dir.path());
    let mut missing = queued_row(UPLOAD, "upload", Some(LOCAL_PATH));
    missing.state = AttachmentState::Synced;
    engine.put_attachment(&missing).unwrap();
    let mut budget = Map::new();
    budget.insert("attempts".into(), json!(DEFAULT_ATTACHMENT_ATTEMPTS));
    engine.patch_attachment(UPLOAD, &budget).unwrap();
    assert_eq!(row(&engine, UPLOAD).attempts, DEFAULT_ATTACHMENT_ATTEMPTS);
    let local = engine
        .resolve_download(UPLOAD)
        .await
        .unwrap()
        .expect("refetch");
    assert_eq!(std::fs::read(local).unwrap(), PAYLOAD);
    assert_eq!(row(&engine, UPLOAD).attempts, 1);
    assert_eq!(transfer.download_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn an_opaque_token_cannot_borrow_the_previous_upload_session() {
    let dir = tempfile::tempdir().unwrap();
    let transfer = ScriptedFailures::uploads_failing(vec![]);
    let engine = signed_in(transfer.clone(), dir.path());
    with_queued_upload(&engine, Some(LOCAL_PATH));
    let before = row(&engine, UPLOAD);
    engine.set_remote_access_token(Some("unreadable".into()));
    drive(&engine).await;
    assert_eq!(transfer.upload_calls.load(Ordering::SeqCst), 0);
    assert_eq!(row(&engine, UPLOAD), before);
    sign_in(&engine, "u1");
    drive(&engine).await;
    assert_eq!(transfer.confirm_calls.load(Ordering::SeqCst), 1);
    assert_eq!(row(&engine, UPLOAD).state, AttachmentState::Synced);
}

// MARK: - A late answer

/// Which call of an upload is still waiting when the app acts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Waiting {
    Upload,
    Confirm,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AppCall {
    Nothing,
    Cancel,
    Retry,
    PutAgain,
    Recover,
    SignOut,
    Remove,
}

fn act(engine: &SyncEngine, call: AppCall) {
    match call {
        AppCall::Nothing => {}
        AppCall::Cancel => assert!(engine.cancel_attachment(UPLOAD).unwrap()),
        AppCall::Retry => assert!(engine.retry_attachment(UPLOAD).unwrap()),
        AppCall::PutAgain => {
            let mut replacement = queued_row(UPLOAD, "upload", Some(LOCAL_PATH));
            replacement.upload_id = "different".into();
            engine.put_attachment(&replacement).unwrap();
        }
        AppCall::Recover => engine.recover_in_flight_attachments().unwrap(),
        AppCall::SignOut => engine.set_remote_access_token(None),
        AppCall::Remove => {
            engine.remove_attachment(UPLOAD).unwrap();
        }
    }
}

async fn answer_late(waiting: Waiting, call: AppCall, answer: Option<TransferError>) {
    let case = format!("{waiting:?}, {call:?}, {answer:?}");
    let dir = tempfile::tempdir().unwrap();
    let transfer = Arc::new(ScriptedFailures::default());
    let script = match waiting {
        Waiting::Upload => &transfer.uploads,
        Waiting::Confirm => &transfer.confirms,
    };
    script.lock().unwrap().extend(answer.clone());
    let engine = signed_in(transfer.clone(), dir.path());
    with_queued_upload(&engine, Some(LOCAL_PATH));
    let still_claimed = |engine: &SyncEngine| {
        let held = row(engine, UPLOAD);
        assert_eq!(
            (held.in_flight, held.state),
            (true, AttachmentState::Uploading),
            "{case}"
        );
    };

    let mut late = pin!(drive(&engine));
    assert_pending(late.as_mut()).await;
    still_claimed(&engine);
    if waiting == Waiting::Confirm {
        assert_pending(late.as_mut()).await;
        assert_eq!(transfer.confirm_calls.load(Ordering::SeqCst), 1, "{case}");
        still_claimed(&engine);
    }
    act(&engine, call);
    let after_call = engine.get_attachment(UPLOAD).unwrap();
    late.await;

    match call {
        AppCall::Nothing => {
            let settled = row(&engine, UPLOAD);
            let (state, permanent) = match &answer {
                None => (AttachmentState::Synced, false),
                Some(error) => (AttachmentState::Failed, error.status() == Some(400)),
            };
            assert_eq!(
                (settled.state, settled.permanent, settled.in_flight),
                (state, permanent, false),
                "{case}"
            );
        }
        AppCall::SignOut => {
            let released = row(&engine, UPLOAD);
            assert_eq!(
                (released.state, released.in_flight, released.attempts),
                (AttachmentState::Queued, false, 0),
                "{case}"
            );
        }
        AppCall::Cancel
        | AppCall::Retry
        | AppCall::PutAgain
        | AppCall::Recover
        | AppCall::Remove => {
            assert_eq!(engine.get_attachment(UPLOAD).unwrap(), after_call, "{case}");
        }
    }
    if call != AppCall::Nothing && waiting == Waiting::Upload {
        assert_eq!(transfer.confirm_calls.load(Ordering::SeqCst), 0, "{case}");
    }

    sign_in(&engine, "u1");
    drive(&engine).await;
    if let Some(held) = engine.get_attachment(UPLOAD).unwrap()
        && !held.permanent
    {
        assert_eq!(held.state, AttachmentState::Synced, "{case}");
    }
}

#[tokio::test]
async fn a_late_answer_never_settles_a_job_that_changed() {
    for waiting in [Waiting::Upload, Waiting::Confirm] {
        for call in [
            AppCall::Nothing,
            AppCall::Cancel,
            AppCall::Retry,
            AppCall::PutAgain,
            AppCall::Recover,
            AppCall::SignOut,
            AppCall::Remove,
        ] {
            for answer in [
                None,
                Some(http(500)),
                Some(http(400)),
                Some(TransferError::Interrupted { offset: 1 }),
            ] {
                answer_late(waiting, call, answer).await;
            }
        }
    }
}

// MARK: - The budget and the final refusals

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Answer {
    Ok,
    Connection,
    Status(u16),
    NotYetAvailable,
}

impl Answer {
    fn error(self) -> Option<TransferError> {
        match self {
            Self::Ok => None,
            Self::Connection => Some(TransferError::Failed("network down".into())),
            Self::Status(status) => Some(http(status)),
            Self::NotYetAvailable => Some(TransferError::NotYetAvailable),
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum Turn {
    Drive(Answer),
    Retry,
    Cancel,
    Remove,
}

/// What the adapter saw and what was charged since the last retry.
#[derive(Default)]
struct Charged {
    calls: i64,
    failures: i64,
    stopped: bool,
    synced: bool,
    removed: bool,
}

async fn spend_budget(downloads: bool, budget: i64, turns: &[Turn]) -> TestCaseResult {
    let dir = tempfile::tempdir()?;
    let transfer = Arc::new(ScriptedFailures::default());
    let engine = engine(Setup {
        remote: Arc::new(ScriptedRemote::new()),
        transfer: transfer.clone(),
        root: Some(dir.path().to_path_buf()),
        attachment_attempts: budget,
    });
    sign_in(&engine, "u1");
    let (reference, script, calls) = if downloads {
        engine.put_attachment(&queued_row(DOWNLOAD, "download", None))?;
        (DOWNLOAD, &transfer.downloads, &transfer.download_calls)
    } else {
        with_queued_upload(&engine, Some(LOCAL_PATH));
        (UPLOAD, &transfer.uploads, &transfer.upload_calls)
    };
    let mut model = Charged::default();

    for turn in turns {
        let before = calls.load(Ordering::SeqCst);
        let mut sends = false;
        match *turn {
            Turn::Drive(answer) => {
                let answer = if !downloads && answer == Answer::NotYetAvailable {
                    Answer::Connection
                } else {
                    answer
                };
                {
                    let mut script = script.lock().unwrap();
                    script.clear();
                    script.extend(answer.error());
                }
                if model.removed || model.synced || model.stopped {
                } else if model.failures >= budget {
                    model.stopped = true;
                } else {
                    sends = true;
                    match answer {
                        Answer::Ok => model.synced = true,
                        Answer::Status(401) => {}
                        Answer::Status(400 | 404 | 422) => {
                            model.failures += 1;
                            model.stopped = true;
                        }
                        Answer::Status(_) | Answer::Connection | Answer::NotYetAvailable => {
                            model.failures += 1;
                        }
                    }
                    if answer != Answer::Status(401) {
                        model.calls += 1;
                    }
                }
                if downloads {
                    engine.resolve_download(reference).await?;
                } else {
                    drive(&engine).await;
                }
            }
            Turn::Retry => {
                engine.retry_attachment(reference)?;
                if !model.synced {
                    (model.calls, model.failures, model.stopped) = (0, 0, false);
                }
            }
            Turn::Cancel => {
                engine.cancel_attachment(reference)?;
            }
            Turn::Remove => {
                engine.remove_attachment(reference)?;
                model.removed = true;
            }
        }

        let made = calls.load(Ordering::SeqCst) - before;
        prop_assert_eq!(made, usize::from(sends), "{:?}", turn);
        prop_assert!(model.calls <= budget);
        let held = engine.get_attachment(reference)?;
        if model.removed {
            prop_assert_eq!(held, None);
            continue;
        }
        let held = held.ok_or_else(|| TestCaseError::fail("no row"))?;
        prop_assert!((0..=budget).contains(&held.attempts), "{:?}", held.attempts);
        if model.synced {
            prop_assert_eq!(held.state, AttachmentState::Synced);
            prop_assert_eq!(held.error_code, None);
        } else if model.stopped {
            prop_assert!(held.permanent, "{:?}", turn);
        } else if model.failures < budget {
            prop_assert!(!held.permanent, "{:?}", turn);
        }
    }
    Ok(())
}

#[test]
fn a_transfer_never_outlives_its_budget_or_a_final_refusal() {
    let answer = prop_oneof![
        1 => Just(Answer::Ok),
        3 => Just(Answer::Connection),
        3 => Just(Answer::Status(500)),
        1 => prop::sample::select(vec![400_u16, 404, 422]).prop_map(Answer::Status),
        2 => Just(Answer::Status(401)),
        2 => Just(Answer::NotYetAvailable),
    ];
    let turn = prop_oneof![
        8 => answer.prop_map(Turn::Drive),
        1 => Just(Turn::Retry),
        1 => Just(Turn::Cancel),
        1 => prop::bool::weighted(0.3).prop_map(|remove| {
            if remove { Turn::Remove } else { Turn::Retry }
        }),
    ];
    let (fail, ok) = (Turn::Drive(Answer::Status(500)), Turn::Drive(Answer::Ok));
    let refused = Turn::Drive(Answer::Status(401));
    let mut pinned = Vec::new();
    for downloads in [false, true] {
        pinned.push((downloads, 1, vec![fail, fail]));
        pinned.push((downloads, 3, vec![fail, fail, fail, fail]));
        pinned.push((downloads, 2, vec![fail, refused, ok]));
        pinned.push((downloads, 2, vec![fail, fail, ok, Turn::Retry, ok]));
        for status in [400, 404, 422] {
            let stop = Turn::Drive(Answer::Status(status));
            pinned.push((
                downloads,
                3,
                vec![stop, ok, Turn::Cancel, ok, Turn::Retry, ok],
            ));
        }
    }
    check_cases(
        64,
        pinned,
        &(
            any::<bool>(),
            1_i64..=5,
            prop::collection::vec(turn, 1..=30),
        ),
        |(downloads, budget, turns)| drive_property(spend_budget(downloads, budget, &turns)),
    );
}
