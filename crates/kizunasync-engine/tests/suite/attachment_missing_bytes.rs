//! A claimed upload whose local bytes are absent is a permanent fault, and the
//! queue says so in the row rather than in a sentence a host has to read.
//!
//! Re-reading the same sandbox path cannot produce bytes that are not there, so
//! the failure must not look like the transport losses the queue retries. The
//! row lands `failed` with the typed message. The attempt is counted until
//! the budget stops the row. A host can restore its bytes and request a retry.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use async_trait::async_trait;
use kizunasync_engine::{
    AttachmentBytes, AttachmentSpec, ConflictMode, DEFAULT_ATTACHMENT_ATTEMPTS, EngineConfig,
    EngineDeps, EngineError, EnqueueUpload, FsAttachmentBytes, MapAttachmentBytes, ScriptedRemote,
    SyncEngine, SyncMode, TableConfig,
};
use kizunasync_protocol::Op;
use kizunasync_store::{AttachmentState, LocalMutation, LocalStore};
use kizunasync_transfer::{
    ConfirmMeta, FakeTransfer, ObjectTarget, Transfer, TransferError, UploadTarget,
};
use serde_json::{Map, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

const REFERENCE: &str = "u1/p1/gone.png";
const LOCAL_PATH: &str = "/sandbox/gone.png";

/// The exact text the row carries: `EngineError`'s transfer prefix over the
/// transfer's own missing-bytes message, naming the path that has no bytes.
const EXPECTED_ERROR: &str = "transfer: local attachment bytes missing at /sandbox/gone.png";

/// The session of user `u1` (`{"sub":"u1"}`), which the drive needs before it
/// claims anything. The signature is never checked.
const SESSION: &str = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2ln";

fn engine(transfer: Arc<dyn Transfer>) -> SyncEngine {
    let mut attachments = BTreeMap::new();
    attachments.insert(
        "photo".to_string(),
        AttachmentSpec {
            storage_bucket: "media".into(),
            owner_column: "owner_id".into(),
        },
    );
    let mut params = Map::new();
    params.insert("owner_id".into(), json!("u1"));
    let mut tables = BTreeMap::new();
    tables.insert(
        "todos".into(),
        TableConfig {
            bucket_column: "owner_id".into(),
            bucket_params: params,
            bucket_owner: false,
            attachments,
            soft_delete_column: None,
            sync_mode: SyncMode::ReadWrite,
            conflict_mode: ConflictMode::Arrival,
            key: vec!["id".into()],
        },
    );
    let engine = SyncEngine::new(
        LocalStore::open_in_memory().expect("store"),
        EngineConfig {
            tables,
            schema_version: 1,
            default_limit: None,
            attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
            client_id: "c1".into(),
        },
        Arc::new(ScriptedRemote::new()),
        EngineDeps {
            now: Box::new(|| "2020-01-01T00:00:00.000Z".into()),
            ..EngineDeps::default()
        },
    )
    .with_transfer(transfer);
    engine.set_remote_access_token(Some(SESSION.into()));
    engine
}

/// The row the upload belongs to, with the column already holding the reference
/// so the drive reaches the byte read instead of releasing the claim.
fn insert_photo_row(engine: &SyncEngine) {
    let mut columns = Map::new();
    columns.insert("title".into(), json!("hi"));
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
        .expect("apply photo row");
}

fn queued_upload() -> EnqueueUpload {
    EnqueueUpload {
        reference: REFERENCE.into(),
        upload_id: "gone".into(),
        table: "todos".into(),
        pk: "p1".into(),
        column: "photo".into(),
        bucket: "media".into(),
        owner: "u1".into(),
        local_path: LOCAL_PATH.into(),
        size: 9,
        sha256: None,
        content_type: None,
    }
}

#[tokio::test]
async fn a_claimed_upload_without_local_bytes_fails_with_the_typed_error() {
    let transfer = Arc::new(FakeTransfer::new());
    let engine = engine(transfer.clone());
    insert_photo_row(&engine);
    engine.enqueue_upload(queued_upload()).expect("enqueue");
    // An empty byte source is the evicted sandbox file: the path is recorded,
    // nothing answers for it.
    let bytes = Arc::new(MapAttachmentBytes::new());

    let completed = engine
        .drive_attachment_queue(bytes.clone(), 10)
        .await
        .expect("the drive itself reports the row, never an error");

    assert_eq!(completed, 0);
    let row = engine
        .get_attachment(REFERENCE)
        .expect("read row")
        .expect("row present");
    assert_eq!(row.state, AttachmentState::Failed);
    assert!(!row.in_flight, "a settled failure holds no claim");
    assert_eq!(row.error.as_deref(), Some(EXPECTED_ERROR));
    assert_eq!(row.error_code.as_deref(), Some("STORE"));
    assert_eq!(row.attempts, 1, "the attempt is counted");

    // Nothing left for Storage to hold: the bytes never existed to send.
    assert!(transfer.uploaded.lock().expect("lock").is_empty());
    assert!(transfer.confirmed.lock().expect("lock").is_empty());

    let again = engine
        .drive_attachment_queue(bytes.clone(), 10)
        .await
        .expect("second pass");

    assert_eq!(again, 0);
    let second = engine
        .get_attachment(REFERENCE)
        .expect("read row")
        .expect("row present");
    assert_eq!(second.state, AttachmentState::Failed);
    assert_eq!(second.error.as_deref(), Some(EXPECTED_ERROR));
    assert_eq!(second.attempts, 2, "each pass counts its own attempt");

    for _ in 2..=DEFAULT_ATTACHMENT_ATTEMPTS {
        assert_eq!(
            engine
                .drive_attachment_queue(bytes.clone(), 10)
                .await
                .unwrap(),
            0
        );
    }
    let stopped = engine.get_attachment(REFERENCE).unwrap().unwrap();
    assert!(stopped.permanent);
    assert_eq!(stopped.attempts, DEFAULT_ATTACHMENT_ATTEMPTS);
    assert_eq!(
        engine.pending_attachments("upload").unwrap(),
        Vec::<kizunasync_store::AttachmentEntry>::new()
    );
    bytes.insert(LOCAL_PATH, b"recovered".to_vec());
    assert_eq!(
        engine
            .drive_attachment_queue(bytes.clone(), 10)
            .await
            .unwrap(),
        0
    );
    assert_eq!(engine.get_attachment(REFERENCE).unwrap().unwrap(), stopped);
    assert!(engine.retry_attachment(REFERENCE).unwrap());
    assert_eq!(engine.drive_attachment_queue(bytes, 10).await.unwrap(), 1);
    assert_eq!(transfer.uploaded.lock().unwrap().as_slice(), b"recovered");
}

/// The classification behind the text: a push loop that keeps queued only what
/// [`EngineError::is_budget_exempt`] allows must not resend this one forever.
#[test]
fn missing_local_bytes_counts_against_the_dead_letter_budget() {
    let error = EngineError::Transfer(TransferError::LocalBytesMissing {
        path: LOCAL_PATH.into(),
    });
    assert!(!error.is_budget_exempt());
    assert_eq!(error.to_string(), EXPECTED_ERROR);
}

// MARK: - Which files are there

/// Keeps the bytes each reference was uploaded with, and the references of
/// every upload and confirm call.
#[derive(Default)]
struct Objects {
    held: Mutex<BTreeMap<String, Vec<u8>>>,
    called: Mutex<BTreeSet<String>>,
}

#[async_trait]
impl Transfer for Objects {
    fn supports_resumable(&self) -> bool {
        false
    }

    async fn upload_single_shot(
        &self,
        target: &UploadTarget,
        bytes: &[u8],
    ) -> Result<(), TransferError> {
        self.called
            .lock()
            .expect("lock")
            .insert(target.path.clone());
        self.held
            .lock()
            .expect("lock")
            .insert(target.path.clone(), bytes.to_vec());
        Ok(())
    }

    async fn confirm(
        &self,
        target: &ObjectTarget,
        _meta: &ConfirmMeta,
        _table: &str,
    ) -> Result<(), TransferError> {
        self.called
            .lock()
            .expect("lock")
            .insert(target.path.clone());
        Ok(())
    }

    async fn download(
        &self,
        _target: &ObjectTarget,
        _to_local_path: &str,
        _sha256: Option<&str>,
    ) -> Result<(), TransferError> {
        Err(TransferError::NotYetAvailable)
    }

    async fn remove(&self, _target: &ObjectTarget) -> Result<(), TransferError> {
        Ok(())
    }
}

#[derive(Debug, Clone, Copy)]
enum Provider {
    Map,
    Files,
}

const UPLOADS: usize = 4;

/// Drive [`UPLOADS`] queued uploads of which the bits of `present` name the
/// ones whose file is there.
async fn drive_with_files(present: usize, provider: Provider) {
    let case = format!("files {present:04b}, {provider:?}");
    let dir = tempfile::tempdir().expect("tempdir");
    let transfer = Arc::new(Objects::default());
    let engine = engine(transfer.clone());
    let map = MapAttachmentBytes::new();
    let jobs: Vec<(String, String, Vec<u8>, bool)> = (0..UPLOADS)
        .map(|index| {
            let reference = format!("u1/p{index}/f{index}.png");
            let path = dir.path().join(format!("f{index}.png"));
            let path = path.to_str().expect("utf-8 path").to_string();
            let bytes = vec![b'a'; index + 1];
            (reference, path, bytes, present & (1 << index) != 0)
        })
        .collect();
    for (index, (reference, path, bytes, there)) in jobs.iter().enumerate() {
        if *there {
            std::fs::write(path, bytes).expect("write the file");
            map.insert(path, bytes.clone());
        }
        let mut columns = Map::new();
        columns.insert("owner_id".into(), json!("u1"));
        columns.insert("photo".into(), json!(reference));
        engine
            .apply(LocalMutation {
                table: "todos".into(),
                pk: format!("p{index}"),
                op: Op::Insert,
                columns,
                transforms: None,
                precondition: None,
                batch_id: None,
                hlc: None,
                mutation_id: Some(format!("m{index}")),
            })
            .expect("write the row");
        engine
            .enqueue_upload(EnqueueUpload {
                reference: reference.clone(),
                upload_id: format!("f{index}"),
                pk: format!("p{index}"),
                local_path: path.clone(),
                size: i64::try_from(bytes.len()).expect("size"),
                ..queued_upload()
            })
            .expect("enqueue");
    }

    let bytes: Arc<dyn AttachmentBytes> = match provider {
        Provider::Map => Arc::new(map),
        Provider::Files => Arc::new(FsAttachmentBytes),
    };
    let completed = engine
        .drive_attachment_queue(bytes, 10)
        .await
        .expect("drive");

    assert_eq!(completed, jobs.iter().filter(|job| job.3).count(), "{case}");
    let sent: BTreeMap<String, Vec<u8>> = jobs
        .iter()
        .filter(|job| job.3)
        .map(|job| (job.0.clone(), job.2.clone()))
        .collect();
    assert_eq!(
        transfer
            .called
            .lock()
            .expect("lock")
            .iter()
            .collect::<Vec<_>>(),
        sent.keys().collect::<Vec<_>>(),
        "{case}"
    );
    assert_eq!(*transfer.held.lock().expect("lock"), sent, "{case}");
    for (reference, path, _, there) in &jobs {
        let row = engine
            .get_attachment(reference)
            .expect("read row")
            .expect("row present");
        if *there {
            assert_eq!(row.state, AttachmentState::Synced, "{case}");
        } else {
            assert_eq!(row.state, AttachmentState::Failed, "{case}");
            assert_eq!(row.error_code.as_deref(), Some("STORE"), "{case}");
            assert!(
                row.error.is_some_and(|error| error.contains(path)),
                "{case}"
            );
            assert_eq!((row.attempts, row.in_flight), (1, false), "{case}");
        }
    }
}

#[tokio::test]
async fn each_missing_file_fails_alone_as_a_store_fault() {
    for provider in [Provider::Map, Provider::Files] {
        for present in 0..1 << UPLOADS {
            drive_with_files(present, provider).await;
        }
    }
}
