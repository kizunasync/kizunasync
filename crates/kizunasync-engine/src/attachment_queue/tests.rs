use super::*;
use crate::{
    AttachmentSpec, ConflictMode, DEFAULT_ATTACHMENT_ATTEMPTS, EngineConfig, EngineDeps,
    EngineError, ScriptedRemote, SyncEngine, SyncMode, TableConfig,
};
use kizunasync_protocol::Op;
use kizunasync_store::{AttachmentEntry, LocalMutation, LocalStore};
use kizunasync_transfer::{
    ConfirmMeta, FakeTransfer, ObjectMetadata, ObjectTarget, Transfer, TransferError, UploadTarget,
};
use serde_json::{Map, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

/// The session Supabase Auth hands user `u1`: `{"sub":"u1"}` as its payload.
/// The signature is never checked.
const SESSION_U1: &str = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2ln";

/// The session of user `u2`, a different identity than the one the fixtures
/// sign in as.
const SESSION_U2: &str = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MiJ9.c2ln";

/// The uuid owner and primary key an import names its object from.
const IMPORT_OWNER: &str = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const IMPORT_PK: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";

fn engine_with_transfer(transfer: Arc<FakeTransfer>) -> SyncEngine {
    engine_over(LocalStore::open_in_memory().expect("store"), transfer)
}

fn engine_over(store: LocalStore, transfer: Arc<dyn Transfer>) -> SyncEngine {
    let remote = Arc::new(ScriptedRemote::new());
    let mut tables = BTreeMap::new();
    let mut params = Map::new();
    params.insert("owner_id".into(), json!("u1"));
    tables.insert(
        "todos".into(),
        TableConfig {
            bucket_column: "owner_id".into(),
            bucket_params: params,
            bucket_owner: false,
            attachments: BTreeMap::new(),
            soft_delete_column: None,
            sync_mode: SyncMode::ReadWrite,
            conflict_mode: ConflictMode::Arrival,
            key: vec!["id".into()],
        },
    );
    let deps = EngineDeps {
        now: Box::new(|| "2020-01-01T00:00:00.000Z".into()),
        uuid: Box::new(|| "00000000-0000-4000-8000-000000000001".into()),
        ..EngineDeps::default()
    };
    let engine = SyncEngine::new(
        store,
        EngineConfig {
            tables,
            schema_version: 1,
            default_limit: None,
            attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
            client_id: "c1".into(),
        },
        remote,
        deps,
    )
    .with_transfer(transfer);
    engine.set_remote_access_token(Some(SESSION_U1.into()));
    engine
}

/// A `todos` that DECLARES `photo` as an attachment, over a caller-chosen
/// store and sandbox root: `from_file` and the resurrection guard are both
/// live here, while the default fixture declares none and keeps every other
/// test on the cheaper path.
fn engine_with_attachment_column(
    store: LocalStore,
    transfer: Arc<FakeTransfer>,
    root: PathBuf,
) -> SyncEngine {
    let remote = Arc::new(ScriptedRemote::new());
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
    let deps = EngineDeps {
        now: Box::new(|| "2020-01-01T00:00:00.000Z".into()),
        uuid: Box::new(|| "00000000-0000-4000-8000-000000000001".into()),
        ..EngineDeps::default()
    };
    let engine = SyncEngine::new(
        store,
        EngineConfig {
            tables,
            schema_version: 1,
            default_limit: None,
            attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
            client_id: "c1".into(),
        },
        remote,
        deps,
    )
    .with_transfer(transfer)
    .with_attachment_root(root);
    engine.set_remote_access_token(Some(SESSION_U1.into()));
    engine
}

/// Reads the durable row from a SECOND connection while `confirm` runs, so
/// the crash window between the bytes landing and the confirm settling can be
/// observed without any hook in the engine.
struct ConfirmWatcher {
    db: PathBuf,
    reference: String,
    in_flight_at_confirm: std::sync::Mutex<Option<i64>>,
}

#[async_trait::async_trait]
impl Transfer for ConfirmWatcher {
    fn supports_resumable(&self) -> bool {
        false
    }

    async fn upload_single_shot(
        &self,
        _target: &UploadTarget,
        _bytes: &[u8],
    ) -> Result<(), kizunasync_transfer::TransferError> {
        Ok(())
    }

    async fn confirm(
        &self,
        _target: &ObjectTarget,
        _meta: &ConfirmMeta,
        _table: &str,
    ) -> Result<(), TransferError> {
        let conn = kizunasync_db::Connection::open(&self.db).expect("open raw");
        let in_flight: i64 = conn
            .query_row(
                "SELECT in_flight FROM _kizunasync_attachments WHERE ref = ?1",
                [&self.reference],
                |row| row.get(0),
            )
            .expect("attachment row");
        *self.in_flight_at_confirm.lock().expect("lock") = Some(in_flight);
        Ok(())
    }

    async fn download(
        &self,
        _target: &ObjectTarget,
        _to_local_path: &str,
        _sha256: Option<&str>,
    ) -> Result<(), TransferError> {
        Err(TransferError::Failed("the watcher never downloads".into()))
    }

    async fn remove(&self, _target: &ObjectTarget) -> Result<(), TransferError> {
        Err(TransferError::Failed("the watcher never removes".into()))
    }
}

/// MATERIALIZES the bytes it is asked to download, so a resolve can observe a
/// real sandbox file ([`FakeTransfer`] only records the call).
struct DownloadingTransfer {
    payload: Vec<u8>,
    offline: bool,
    downloads: std::sync::Mutex<Vec<String>>,
    uploads: std::sync::Mutex<Vec<String>>,
}

impl DownloadingTransfer {
    fn new(payload: &[u8]) -> Self {
        Self {
            payload: payload.to_vec(),
            offline: false,
            downloads: std::sync::Mutex::new(Vec::new()),
            uploads: std::sync::Mutex::new(Vec::new()),
        }
    }

    /// Every download fails: the network loss that leaves an evicted row
    /// retryable instead of resolved.
    fn offline() -> Self {
        Self {
            offline: true,
            ..Self::new(b"unreachable")
        }
    }
}

#[async_trait::async_trait]
impl Transfer for DownloadingTransfer {
    fn supports_resumable(&self) -> bool {
        false
    }

    async fn upload_single_shot(
        &self,
        target: &UploadTarget,
        _bytes: &[u8],
    ) -> Result<(), TransferError> {
        self.uploads.lock().expect("lock").push(target.path.clone());
        Ok(())
    }

    async fn confirm(
        &self,
        _target: &ObjectTarget,
        _meta: &ConfirmMeta,
        _table: &str,
    ) -> Result<(), TransferError> {
        Ok(())
    }

    async fn download(
        &self,
        _target: &ObjectTarget,
        to_local_path: &str,
        _sha256: Option<&str>,
    ) -> Result<(), TransferError> {
        if self.offline {
            return Err(TransferError::Failed("network down".into()));
        }
        std::fs::write(to_local_path, &self.payload)
            .map_err(|error| TransferError::Failed(error.to_string()))?;
        self.downloads
            .lock()
            .expect("lock")
            .push(to_local_path.to_string());
        Ok(())
    }

    async fn remove(&self, _target: &ObjectTarget) -> Result<(), TransferError> {
        Ok(())
    }
}

/// One queue row in an arbitrary state: the durable shape a resolve reads
/// back after a restart, without replaying the drive that produced it. The
/// row keeps the SHA-256 of `payload` as this device's hash for the object.
fn attachment_row(
    reference: &str,
    direction: &str,
    state: AttachmentState,
    local_path: Option<&str>,
    payload: &[u8],
) -> AttachmentEntry {
    AttachmentEntry {
        reference: reference.into(),
        upload_id: "up1".into(),
        table: "todos".into(),
        pk: "p1".into(),
        column: "photo".into(),
        bucket: "media".into(),
        owner: "u1".into(),
        sha256: Some(kizunasync_transfer::sha256_hex(payload)),
        content_type: None,
        size: None,
        local_path: local_path.map(str::to_string),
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
        created_at: "2020-01-01T00:00:00.000Z".into(),
        updated_at: "2020-01-01T00:00:00.000Z".into(),
        error_code: None,
    }
}

/// The row `from_file` needs: `owner_id` for the reference, no attachment
/// column yet, so the resurrection guard does not fire on this write.
fn insert_owner_row(engine: &SyncEngine, op: Op, mutation_id: &str) {
    let mut columns = Map::new();
    columns.insert("title".into(), json!("hi"));
    columns.insert("owner_id".into(), json!("u1"));
    engine
        .apply(LocalMutation {
            table: "todos".into(),
            pk: "p1".into(),
            op,
            columns,
            transforms: None,
            precondition: None,
            batch_id: None,
            hlc: None,
            mutation_id: Some(mutation_id.into()),
        })
        .expect("apply owner row");
}

/// The row an import names its object from: a uuid primary key owned by a
/// uuid, with no attachment column yet.
fn insert_import_row(engine: &SyncEngine, op: Op, mutation_id: &str) {
    let mut columns = Map::new();
    columns.insert("title".into(), json!("hi"));
    columns.insert("owner_id".into(), json!(IMPORT_OWNER));
    engine
        .apply(LocalMutation {
            table: "todos".into(),
            pk: IMPORT_PK.into(),
            op,
            columns,
            transforms: None,
            precondition: None,
            batch_id: None,
            hlc: None,
            mutation_id: Some(mutation_id.into()),
        })
        .expect("apply import row");
}

/// The same row with the attachment column already carrying `reference`,
/// which is the state a drive reads when it decides whether a queued upload
/// still has a claim on the row.
fn insert_photo_row(engine: &SyncEngine, reference: &str) {
    let mut columns = Map::new();
    columns.insert("title".into(), json!("hi"));
    columns.insert("owner_id".into(), json!("u1"));
    columns.insert("photo".into(), json!(reference));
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

/// Write the ref onto the existing row: the apply an upload enqueued by
/// `from_file` was racing.
fn set_photo_ref(engine: &SyncEngine, reference: &str) {
    let mut columns = Map::new();
    columns.insert("photo".into(), json!(reference));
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
            mutation_id: Some("m2".into()),
        })
        .expect("apply ref");
}

/// One queued upload for the fixtures' single `todos` / `p1` / `photo` row
/// into the `media` bucket owned by `u1`; only the file and its declared size
/// differ between tests. `local_path` mirrors the sandbox layout the drive
/// hands to the byte source.
fn upload_of(upload_id: &str, extension: &str, size: i64) -> EnqueueUpload {
    let file = format!("{upload_id}.{extension}");
    EnqueueUpload {
        reference: format!("u1/p1/{file}"),
        upload_id: upload_id.into(),
        table: "todos".into(),
        pk: "p1".into(),
        column: "photo".into(),
        bucket: "media".into(),
        owner: "u1".into(),
        local_path: format!("/sandbox/{file}"),
        size,
        sha256: None,
        content_type: None,
    }
}

/// The 9-byte png most upload tests drive, carrying the digest and media type
/// `from_file` stamps and `confirm` reads back.
fn png_upload() -> EnqueueUpload {
    EnqueueUpload {
        sha256: Some("deadbeef".into()),
        content_type: Some("image/png".into()),
        ..upload_of("up1", "png", 9)
    }
}

/// A byte source holding the one sandbox file a drive is about to read.
fn bytes_with(local_path: &str, payload: Vec<u8>) -> Arc<MapAttachmentBytes> {
    let bytes = Arc::new(MapAttachmentBytes::new());
    bytes.insert(local_path, payload);
    bytes
}

/// A temporary directory and the sandbox root inside it, returned together so
/// the directory outlives the engine writing into it.
fn sandbox() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("sandbox");
    (dir, root)
}

#[tokio::test]
async fn queue_drive_syncs_upload() {
    let transfer = Arc::new(FakeTransfer::new());
    let engine = engine_with_transfer(transfer.clone());
    insert_photo_row(&engine, "u1/p1/up1.png");

    let bytes = bytes_with("/sandbox/up1.png", b"png-bytes".to_vec());
    engine.enqueue_upload(png_upload()).expect("enqueue");

    let n = engine
        .drive_attachment_queue(bytes, 10)
        .await
        .expect("drive");
    assert_eq!(n, 1);
    let status = engine
        .attachment_status("u1/p1/up1.png")
        .expect("status")
        .expect("present");
    assert_eq!(status.state, AttachmentState::Synced);
    assert_eq!(
        transfer.uploaded.lock().expect("lock").as_slice(),
        b"png-bytes"
    );
    assert_eq!(transfer.confirmed.lock().expect("lock").len(), 1);
}

/// A row that carries another reference is no server evidence: the write that
/// set it may still be queued, or rejected later. The drive releases the claim
/// and neither uploads nor orphans the object.
#[tokio::test]
async fn queue_releases_an_upload_its_row_no_longer_carries() {
    let transfer = Arc::new(FakeTransfer::new());
    let engine = engine_with_transfer(transfer.clone());
    insert_photo_row(&engine, "other-ref");
    engine
        .enqueue_upload(upload_of("old", "png", 1))
        .expect("enqueue");
    let bytes = bytes_with("/sandbox/old.png", b"x".to_vec());
    let n = engine
        .drive_attachment_queue(bytes, 10)
        .await
        .expect("drive");
    assert_eq!(n, 0);
    let released = engine
        .get_attachment("u1/p1/old.png")
        .expect("get")
        .expect("present");
    assert_eq!(released.state, AttachmentState::Queued);
    assert!(!released.in_flight);
    assert!(transfer.uploaded.lock().expect("lock").is_empty());
    assert_eq!(
        engine.orphaned_attachments().expect("orphaned"),
        Vec::<kizunasync_store::AttachmentEntry>::new()
    );
}

/// The third arm of the column check: `from_file` enqueues before the
/// caller's apply writes the ref, so an absent column is a live upload the
/// drive must RELEASE, never orphan (orphaning is terminal, because the bytes
/// would never upload and the vacuum would delete them).
#[tokio::test]
async fn queue_releases_claim_when_row_column_absent() {
    let transfer = Arc::new(FakeTransfer::new());
    let engine = engine_with_transfer(transfer.clone());
    insert_owner_row(&engine, Op::Insert, "m1");
    engine
        .enqueue_upload(upload_of("new", "png", 1))
        .expect("enqueue");
    let bytes = bytes_with("/sandbox/new.png", b"x".to_vec());

    let n = engine
        .drive_attachment_queue(bytes.clone(), 10)
        .await
        .expect("drive");
    assert_eq!(n, 0);
    let released = engine
        .get_attachment("u1/p1/new.png")
        .expect("get")
        .expect("present");
    assert_eq!(released.state, AttachmentState::Queued);
    assert!(!released.in_flight);

    // The apply the upload was racing lands, and the next drive uploads it.
    set_photo_ref(&engine, "u1/p1/new.png");
    let n = engine
        .drive_attachment_queue(bytes, 10)
        .await
        .expect("second drive");
    assert_eq!(n, 1);
    let status = engine
        .attachment_status("u1/p1/new.png")
        .expect("status")
        .expect("present");
    assert_eq!(status.state, AttachmentState::Synced);
}

#[tokio::test]
async fn queue_releases_claim_when_row_column_empty() {
    let transfer = Arc::new(FakeTransfer::new());
    let engine = engine_with_transfer(transfer);
    insert_photo_row(&engine, "");
    engine
        .enqueue_upload(upload_of("blank", "png", 1))
        .expect("enqueue");
    let bytes = bytes_with("/sandbox/blank.png", b"x".to_vec());
    let n = engine
        .drive_attachment_queue(bytes, 10)
        .await
        .expect("drive");
    assert_eq!(n, 0);
    let released = engine
        .get_attachment("u1/p1/blank.png")
        .expect("get")
        .expect("present");
    assert_eq!(released.state, AttachmentState::Queued);
    assert!(!released.in_flight);
}

#[tokio::test]
async fn queue_resume_after_interrupt() {
    let mut fake = FakeTransfer::new();
    fake.max_single = 4;
    fake.interrupt_once_at(5);
    let transfer = Arc::new(fake);
    let engine = engine_with_transfer(transfer.clone());
    insert_photo_row(&engine, "u1/p1/big.bin");
    let payload = vec![9u8; 20];
    let bytes = bytes_with("/sandbox/big.bin", payload.clone());
    engine
        .enqueue_upload(EnqueueUpload {
            content_type: Some("application/octet-stream".into()),
            ..upload_of("big", "bin", 20)
        })
        .expect("enqueue");

    // FakeTransfer interrupts once at offset 5 and keeps that session offset,
    // and `upload_with_policy` retries from it, so ONE drive finishes the upload.
    let n = engine
        .drive_attachment_queue(bytes, 10)
        .await
        .expect("drive");
    assert_eq!(n, 1);
    let status = engine
        .attachment_status("u1/p1/big.bin")
        .expect("status")
        .expect("present");
    assert_eq!(status.state, AttachmentState::Synced);
    assert_eq!(transfer.uploaded.lock().expect("lock").len(), 20);
}

#[tokio::test]
async fn confirm_failure_does_not_mark_synced() {
    let transfer = Arc::new(FakeTransfer::new());
    transfer.fail_next_confirm();
    let engine = engine_with_transfer(transfer.clone());
    insert_photo_row(&engine, "u1/p1/up1.png");
    let bytes = bytes_with("/sandbox/up1.png", b"png-bytes".to_vec());
    engine.enqueue_upload(png_upload()).expect("enqueue");
    let n = engine
        .drive_attachment_queue(bytes, 10)
        .await
        .expect("drive");
    assert_eq!(n, 0);
    let status = engine
        .attachment_status("u1/p1/up1.png")
        .expect("status")
        .expect("present");
    assert_eq!(status.state, AttachmentState::Failed);
    assert_eq!(status.error_code.as_deref(), Some("TRANSFER"));
    assert!(transfer.confirmed.lock().expect("lock").is_empty());
}

#[tokio::test]
async fn set_remote_access_token_fans_out_to_transfer() {
    let transfer = Arc::new(FakeTransfer::new());
    let engine = engine_with_transfer(transfer.clone());
    engine.set_remote_access_token(Some("jwt-fan".into()));
    assert_eq!(
        transfer.access_token.lock().expect("lock").as_deref(),
        Some("jwt-fan")
    );
    engine.set_remote_access_token(None);
    assert!(transfer.access_token.lock().expect("lock").is_none());
}

#[tokio::test]
async fn sync_drives_the_queue_when_transfer_is_attached() {
    let transfer = Arc::new(FakeTransfer::new());
    let bytes = bytes_with("/sandbox/up1.png", b"png-bytes".to_vec());
    let engine = engine_with_transfer(transfer.clone()).with_attachment_bytes(bytes);
    insert_photo_row(&engine, "u1/p1/up1.png");
    engine.enqueue_upload(png_upload()).expect("enqueue");
    engine.sync().await.expect("sync");
    let status = engine
        .attachment_status("u1/p1/up1.png")
        .expect("status")
        .expect("present");
    assert_eq!(status.state, AttachmentState::Synced);
    assert_eq!(transfer.confirmed.lock().expect("lock").len(), 1);
}

/// The claim must still be held when `confirm` runs: releasing it at the
/// mid-flight progress write would leave a process killed in that window
/// with a row nothing can reach: 'uploading' is not a candidate state.
#[tokio::test]
async fn the_upload_keeps_its_claim_until_confirm_settles() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = dir.path().join("kizunasync.db");
    let watcher = Arc::new(ConfirmWatcher {
        db: db.clone(),
        reference: "u1/p1/up1.png".into(),
        in_flight_at_confirm: std::sync::Mutex::new(None),
    });
    let engine = engine_over(LocalStore::open_path(&db).expect("store"), watcher.clone());
    insert_photo_row(&engine, "u1/p1/up1.png");
    let bytes = bytes_with("/sandbox/up1.png", b"png-bytes".to_vec());
    engine.enqueue_upload(png_upload()).expect("enqueue");

    let n = engine
        .drive_attachment_queue(bytes, 10)
        .await
        .expect("drive");
    assert_eq!(n, 1);
    assert_eq!(
        *watcher.in_flight_at_confirm.lock().expect("lock"),
        Some(1),
        "the row must still be claimed while confirm is in flight"
    );
    let settled = engine
        .get_attachment("u1/p1/up1.png")
        .expect("get")
        .expect("present");
    assert_eq!(settled.state, AttachmentState::Synced);
    assert!(!settled.in_flight);
}

/// The crash window between the bytes landing and `confirm` settling. The
/// row stays claimed there, so it is invisible to the queue until recovery
/// hands it back, and a released claim would have made it invisible
/// forever, since the candidate SELECT skips 'uploading'.
#[tokio::test]
async fn queue_recovers_an_upload_killed_before_confirm() {
    let transfer = Arc::new(FakeTransfer::new());
    let engine = engine_with_transfer(transfer.clone());
    insert_photo_row(&engine, "u1/p1/up1.png");
    let bytes = bytes_with("/sandbox/up1.png", b"png-bytes".to_vec());
    engine.enqueue_upload(png_upload()).expect("enqueue");

    // The state a process killed between `upload_with_policy` and `confirm`
    // leaves behind: claimed, uploading, offset persisted.
    let now = "2020-01-01T00:00:00.000Z";
    assert!(
        engine
            .store
            .claim_attachment("u1/p1/up1.png", AttachmentState::Uploading, now)
            .expect("claim")
            .is_some()
    );
    engine
        .store
        .record_upload_progress("u1/p1/up1.png", 9, Some("tus://media/u1/p1/up1.png"), now)
        .expect("mid-flight progress");
    let stranded = engine
        .get_attachment("u1/p1/up1.png")
        .expect("get")
        .expect("present");
    assert_eq!(stranded.state, AttachmentState::Uploading);
    assert!(stranded.in_flight);
    assert_eq!(
        engine.pending_attachments("upload").expect("pending"),
        Vec::<kizunasync_store::AttachmentEntry>::new()
    );

    engine
        .recover_in_flight_attachments()
        .expect("recover in flight");
    let recovered = engine
        .get_attachment("u1/p1/up1.png")
        .expect("get")
        .expect("present");
    assert_eq!(recovered.state, AttachmentState::Queued);
    assert!(!recovered.in_flight);

    let n = engine
        .drive_attachment_queue(bytes, 10)
        .await
        .expect("drive");
    assert_eq!(n, 1);
    let status = engine
        .attachment_status("u1/p1/up1.png")
        .expect("status")
        .expect("present");
    assert_eq!(status.state, AttachmentState::Synced);
    assert_eq!(transfer.confirmed.lock().expect("lock").len(), 1);
}

/// The pk a host names an import by is lowercased the way a write's is, so
/// an uppercase spelling of a uuid finds the stored row and the reference
/// and queued job carry the lowercase form the server keeps.
#[tokio::test]
async fn from_file_lowercases_an_uppercase_uuid_pk() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = dir.path().join("photo.bin");
    std::fs::write(&source, b"png-bytes").expect("write source");
    let engine = engine_with_attachment_column(
        LocalStore::open_in_memory().expect("store"),
        Arc::new(FakeTransfer::new()),
        dir.path().join("sandbox"),
    );
    insert_import_row(&engine, Op::Insert, "m1");

    let imported = engine
        .from_file(
            "todos",
            "photo",
            &IMPORT_PK.to_ascii_uppercase(),
            source.to_str().expect("source path"),
            Some("image/png"),
        )
        .expect("an uppercase pk names the stored row");

    assert!(
        imported.reference.contains(&format!("/{IMPORT_PK}/")),
        "{}",
        imported.reference
    );
    let pending = engine.pending_attachments("upload").expect("pending");
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].pk, IMPORT_PK);
    let row = engine
        .read_row("todos", IMPORT_PK)
        .expect("read")
        .expect("row");
    assert_eq!(row.columns["photo"], json!(imported.reference));
}

fn resolving_engine(transfer: Arc<DownloadingTransfer>, root: &Path) -> SyncEngine {
    engine_over(LocalStore::open_in_memory().expect("store"), transfer)
        .with_attachment_root(root.to_path_buf())
}

/// The sandbox file was evicted (an OS purge, a wiped cache) but the row
/// still says 'synced'. Without a re-drive the ref answers `None` forever:
/// the claim gate accepts 'queued'/'failed'/'uploading' only.
#[tokio::test]
async fn resolve_download_refetches_a_synced_row_whose_file_was_evicted() {
    let (_dir, root) = sandbox();
    let transfer = Arc::new(DownloadingTransfer::new(b"fresh-bytes"));
    let engine = resolving_engine(transfer.clone(), &root);
    let evicted = root
        .join("downloads")
        .join("evicted.png")
        .to_string_lossy()
        .into_owned();
    engine
        .put_attachment(&attachment_row(
            "u1/p1/up1.png",
            "download",
            AttachmentState::Synced,
            Some(&evicted),
            b"fresh-bytes",
        ))
        .expect("put");

    let resolved = engine
        .resolve_download("u1/p1/up1.png")
        .await
        .expect("resolve")
        .expect("a fresh sandbox path");
    assert_eq!(
        std::fs::read(&resolved).expect("read refetched bytes"),
        b"fresh-bytes"
    );
    assert_eq!(transfer.downloads.lock().expect("lock").len(), 1);
    let row = engine
        .get_attachment("u1/p1/up1.png")
        .expect("get")
        .expect("present");
    assert_eq!(row.state, AttachmentState::Synced);
    assert!(!row.in_flight);
    assert_eq!(row.local_path.as_deref(), Some(resolved.as_str()));
}

/// Direction does not gate the refetch: a synced UPLOAD has its bytes on
/// Storage, so an evicted sandbox file is just as fetchable, and the row
/// BECOMES a download, because the object is confirmed and only the local
/// copy is missing.
#[tokio::test]
async fn resolve_download_refetches_a_synced_upload() {
    let (_dir, root) = sandbox();
    let transfer = Arc::new(DownloadingTransfer::new(b"uploaded-bytes"));
    let engine = resolving_engine(transfer.clone(), &root);
    engine
        .put_attachment(&attachment_row(
            "u1/p1/up1.png",
            "upload",
            AttachmentState::Synced,
            Some("/sandbox/content/gone"),
            b"uploaded-bytes",
        ))
        .expect("put");

    let resolved = engine
        .resolve_download("u1/p1/up1.png")
        .await
        .expect("resolve")
        .expect("a fresh sandbox path");
    assert_eq!(
        std::fs::read(&resolved).expect("read refetched bytes"),
        b"uploaded-bytes"
    );
    let row = engine
        .get_attachment("u1/p1/up1.png")
        .expect("get")
        .expect("present");
    assert_eq!(row.direction, "download");
    assert_eq!(row.state, AttachmentState::Synced);
}

/// A refetch that FAILS must leave a retryable DOWNLOAD, never an upload the
/// drive will keep failing on "missing sandbox bytes": the local copy is
/// exactly what is gone, while the object is already confirmed on Storage.
#[tokio::test]
async fn a_failed_refetch_leaves_an_evicted_upload_as_a_retryable_download() {
    let (_dir, root) = sandbox();
    let transfer = Arc::new(DownloadingTransfer::offline());
    let engine = resolving_engine(transfer.clone(), &root);
    engine
        .put_attachment(&attachment_row(
            "u1/p1/up1.png",
            "upload",
            AttachmentState::Synced,
            Some("/sandbox/content/gone"),
            b"unreachable",
        ))
        .expect("put");

    assert!(
        engine
            .resolve_download("u1/p1/up1.png")
            .await
            .expect("resolve")
            .is_none()
    );
    let row = engine
        .get_attachment("u1/p1/up1.png")
        .expect("get")
        .expect("present");
    assert_eq!(row.direction, "download");
    assert_eq!(row.state, AttachmentState::Failed);
    assert!(!row.in_flight);
    // The recorded text is the row's contract with the app, so it is matched
    // whole: "network down" is this test's own offline transfer.
    assert_eq!(row.error.as_deref(), Some("transfer failed: network down"));
    assert_eq!(row.error_code.as_deref(), Some("TRANSFER"));

    // The upload drive must not see it at all.
    assert_eq!(
        engine
            .pending_attachments("upload")
            .expect("pending uploads"),
        Vec::<kizunasync_store::AttachmentEntry>::new()
    );
    let uploaded = engine
        .drive_attachment_queue(Arc::new(MapAttachmentBytes::new()), 10)
        .await
        .expect("drive");
    assert_eq!(uploaded, 0);
    assert!(transfer.uploads.lock().expect("lock").is_empty());
    let after_drive = engine
        .get_attachment("u1/p1/up1.png")
        .expect("get")
        .expect("present");
    assert_eq!(
        after_drive.error.as_deref(),
        Some("transfer failed: network down")
    );
    assert_eq!(
        engine
            .pending_attachments("download")
            .expect("pending downloads")
            .len(),
        1
    );
}

/// `create_dir_all` runs AFTER the claim, so its failure must release the row
/// like the metadata arm does: a bare `?` would strand it 'downloading' until
/// the next recovery pass.
#[tokio::test]
async fn a_download_directory_failure_releases_the_claim() {
    let (_dir, root) = sandbox();
    std::fs::create_dir_all(&root).expect("create root");
    // A FILE where the downloads directory belongs: create_dir_all cannot win.
    std::fs::write(root.join("downloads"), b"not a directory").expect("block downloads");
    let transfer = Arc::new(DownloadingTransfer::new(b"fresh-bytes"));
    let engine = resolving_engine(transfer.clone(), &root);
    engine
        .put_attachment(&attachment_row(
            "u1/p1/up1.png",
            "download",
            AttachmentState::Queued,
            None,
            b"fresh-bytes",
        ))
        .expect("put");

    assert!(
        engine
            .resolve_download("u1/p1/up1.png")
            .await
            .expect("resolve")
            .is_none()
    );
    let failed = engine
        .get_attachment("u1/p1/up1.png")
        .expect("get")
        .expect("present");
    assert_eq!(failed.state, AttachmentState::Failed);
    assert!(!failed.in_flight);
    // The recorded text names the step that failed, which is how the app tells
    // this arm from the metadata one; the OS wording after it varies.
    assert!(
        failed
            .error
            .expect("a recorded failure")
            .contains("create download dir")
    );
    assert_eq!(failed.error_code.as_deref(), Some("STORE"));
    assert!(transfer.downloads.lock().expect("lock").is_empty());

    // Released, so the next resolve retries once the path is usable again.
    std::fs::remove_file(root.join("downloads")).expect("unblock downloads");
    let resolved = engine
        .resolve_download("u1/p1/up1.png")
        .await
        .expect("retry")
        .expect("a fresh sandbox path");
    assert_eq!(
        std::fs::read(&resolved).expect("read refetched bytes"),
        b"fresh-bytes"
    );
    let synced = engine
        .attachment_status("u1/p1/up1.png")
        .expect("status")
        .expect("present");
    assert_eq!(synced.error_code, None, "a success clears the failure code");
}

// MARK: - The session the queue runs under

/// The fixture engine with its session cleared again, as after a sign-out.
fn signed_out(engine: SyncEngine) -> SyncEngine {
    engine.set_remote_access_token(None);
    engine
}

#[tokio::test]
async fn a_drive_without_a_session_claims_nothing() {
    let transfer = Arc::new(FakeTransfer::new());
    let engine = signed_out(engine_with_transfer(transfer.clone()));
    insert_photo_row(&engine, "u1/p1/up1.png");
    engine.enqueue_upload(png_upload()).expect("enqueue");

    let n = engine
        .drive_attachment_queue(bytes_with("/sandbox/up1.png", b"png-bytes".to_vec()), 10)
        .await
        .expect("drive");

    assert_eq!(n, 0);
    let untouched = engine
        .get_attachment("u1/p1/up1.png")
        .expect("get")
        .expect("present");
    assert_eq!(untouched.state, AttachmentState::Queued);
    assert_eq!(untouched.attempts, 0);
    assert!(!untouched.in_flight);
    assert!(transfer.uploaded.lock().expect("lock").is_empty());
}

#[tokio::test]
async fn a_sync_without_a_session_uploads_nothing() {
    let transfer = Arc::new(FakeTransfer::new());
    let bytes = bytes_with("/sandbox/up1.png", b"png-bytes".to_vec());
    let engine = signed_out(engine_with_transfer(transfer.clone()).with_attachment_bytes(bytes));
    insert_photo_row(&engine, "u1/p1/up1.png");
    engine.enqueue_upload(png_upload()).expect("enqueue");

    engine.sync().await.expect("sync");

    assert!(transfer.uploaded.lock().expect("lock").is_empty());
    assert!(transfer.confirmed.lock().expect("lock").is_empty());
    let status = engine
        .attachment_status("u1/p1/up1.png")
        .expect("status")
        .expect("present");
    assert_eq!(status.state, AttachmentState::Queued);
}

/// An orphaned object whose row this test controls, so the vacuum has one
/// Storage removal to make.
fn orphan(engine: &SyncEngine, reference: &str) {
    engine
        .put_attachment(&attachment_row(
            reference,
            "upload",
            AttachmentState::Synced,
            None,
            b"old-bytes",
        ))
        .expect("put");
    engine.orphan_attachment(reference).expect("orphan");
}

#[tokio::test]
async fn a_vacuum_without_a_session_removes_nothing() {
    let transfer = Arc::new(FakeTransfer::new());
    let engine = signed_out(engine_with_transfer(transfer.clone()));
    orphan(&engine, "u1/p1/old.png");

    engine.vacuum_attachments().await.expect("vacuum");

    assert!(transfer.removed.lock().expect("lock").is_empty());
    assert_eq!(
        engine
            .attachment_status("u1/p1/old.png")
            .expect("status")
            .expect("the row waits for a session")
            .state,
        AttachmentState::Orphaned
    );
}

/// A store latched for another user's session moves no bytes at all: the
/// queue may belong to the previous user.
#[tokio::test]
async fn a_soft_blocked_store_drives_downloads_and_vacuums_nothing() {
    let (_dir, root) = sandbox();
    let transfer = Arc::new(FakeTransfer::new());
    let engine = engine_over(
        LocalStore::open_in_memory().expect("store"),
        transfer.clone(),
    )
    .with_attachment_root(root);
    insert_photo_row(&engine, "u1/p1/up1.png");
    engine.enqueue_upload(png_upload()).expect("enqueue");
    engine
        .put_attachment(&attachment_row(
            "u2/p9/peer.png",
            "download",
            AttachmentState::Queued,
            None,
            b"peer-bytes",
        ))
        .expect("put the download");
    orphan(&engine, "u1/p1/old.png");

    engine.set_remote_access_token(Some(SESSION_U2.into()));
    assert!(engine.is_soft_blocked().expect("block"));

    let driven = engine
        .drive_attachment_queue(bytes_with("/sandbox/up1.png", b"png-bytes".to_vec()), 10)
        .await
        .expect("drive");
    let resolved = engine
        .resolve_download("u2/p9/peer.png")
        .await
        .expect("resolve");
    engine.vacuum_attachments().await.expect("vacuum");

    assert_eq!(driven, 0);
    assert!(resolved.is_none());
    assert!(transfer.uploaded.lock().expect("lock").is_empty());
    assert!(transfer.downloaded.lock().expect("lock").is_empty());
    assert!(transfer.removed.lock().expect("lock").is_empty());
    for (reference, state) in [
        ("u1/p1/up1.png", AttachmentState::Queued),
        ("u2/p9/peer.png", AttachmentState::Queued),
        ("u1/p1/old.png", AttachmentState::Orphaned),
    ] {
        let entry = engine
            .get_attachment(reference)
            .expect("get")
            .expect("present");
        assert_eq!(entry.state, state, "{reference}");
        assert_eq!(entry.attempts, 0, "{reference}");
    }
}

/// Storage refusing the session: uploads answer 401, and a download finds no
/// session to send.
struct SessionRefused;

#[async_trait::async_trait]
impl Transfer for SessionRefused {
    fn supports_resumable(&self) -> bool {
        false
    }

    async fn upload_single_shot(
        &self,
        _target: &UploadTarget,
        _bytes: &[u8],
    ) -> Result<(), TransferError> {
        Err(TransferError::Http {
            status: 401,
            detail: "jwt expired".into(),
        })
    }

    async fn confirm(
        &self,
        _target: &ObjectTarget,
        _meta: &ConfirmMeta,
        _table: &str,
    ) -> Result<(), TransferError> {
        Ok(())
    }

    async fn metadata(
        &self,
        _target: &ObjectTarget,
    ) -> Result<Option<ObjectMetadata>, TransferError> {
        Ok(Some(ObjectMetadata {
            sha256: kizunasync_transfer::sha256_hex(b"peer-bytes"),
            media_type: None,
        }))
    }

    async fn download(
        &self,
        _target: &ObjectTarget,
        _to_local_path: &str,
        _sha256: Option<&str>,
    ) -> Result<(), TransferError> {
        Err(TransferError::Unauthorized)
    }

    async fn remove(&self, _target: &ObjectTarget) -> Result<(), TransferError> {
        Ok(())
    }
}

#[tokio::test]
async fn an_upload_refused_with_401_releases_its_claim_uncharged() {
    let engine = engine_over(
        LocalStore::open_in_memory().expect("store"),
        Arc::new(SessionRefused),
    );
    insert_photo_row(&engine, "u1/p1/up1.png");
    engine.enqueue_upload(png_upload()).expect("enqueue");

    let n = engine
        .drive_attachment_queue(bytes_with("/sandbox/up1.png", b"png-bytes".to_vec()), 10)
        .await
        .expect("drive");

    assert_eq!(n, 0);
    let released = engine
        .get_attachment("u1/p1/up1.png")
        .expect("get")
        .expect("present");
    assert_eq!(released.state, AttachmentState::Queued);
    assert!(!released.in_flight);
    assert_eq!(released.attempts, 0, "a refused session costs no attempt");
    assert!(released.error.is_none());
}

#[tokio::test]
async fn a_download_without_a_session_releases_its_claim_uncharged() {
    let (_dir, root) = sandbox();
    let engine = engine_over(
        LocalStore::open_in_memory().expect("store"),
        Arc::new(SessionRefused),
    )
    .with_attachment_root(root);
    engine
        .put_attachment(&attachment_row(
            "u2/p9/peer.png",
            "download",
            AttachmentState::Queued,
            None,
            b"peer-bytes",
        ))
        .expect("put");

    let resolved = engine
        .resolve_download("u2/p9/peer.png")
        .await
        .expect("resolve");

    assert!(resolved.is_none());
    let released = engine
        .get_attachment("u2/p9/peer.png")
        .expect("get")
        .expect("present");
    assert_eq!(released.state, AttachmentState::Queued);
    assert!(!released.in_flight);
    assert_eq!(released.attempts, 0, "a missing session costs no attempt");
}

/// The session URL a scripted upload persists, as a real TUS session would.
const SCRIPTED_SESSION: &str = "https://abc.storage.supabase.co/upload/resumable/s1";

/// Answers each resumable upload with the next scripted outcome, and records
/// the session URL each attempt was handed. Two interrupts at one offset make
/// the first drive persist a live session; the failure under test answers
/// the next drive, which resumes it.
struct ScriptedUpload {
    outcomes: std::sync::Mutex<std::collections::VecDeque<TransferError>>,
    sessions_seen: std::sync::Mutex<Vec<String>>,
}

impl ScriptedUpload {
    fn failing_a_resume_with(failure: TransferError) -> Arc<Self> {
        let interrupted = || TransferError::Interrupted { offset: 4 };
        // Twice, because the policy opens one new session for one the host dropped.
        let outcomes = [interrupted(), interrupted(), failure.clone(), failure];
        Arc::new(Self {
            outcomes: std::sync::Mutex::new(outcomes.into()),
            sessions_seen: std::sync::Mutex::new(Vec::new()),
        })
    }
}

#[async_trait::async_trait]
impl Transfer for ScriptedUpload {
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
        Err(TransferError::Failed(
            "the script never uploads in one shot".into(),
        ))
    }

    async fn create_session(
        &self,
        _target: &UploadTarget,
        _size: u64,
    ) -> Result<String, TransferError> {
        Ok(SCRIPTED_SESSION.into())
    }

    async fn upload_resumable(
        &self,
        _target: &UploadTarget,
        _bytes: &[u8],
        url: &str,
        _held: Option<u64>,
    ) -> Result<(), TransferError> {
        self.sessions_seen
            .lock()
            .expect("lock")
            .push(url.to_string());
        Err(self
            .outcomes
            .lock()
            .expect("lock")
            .pop_front()
            .unwrap_or_else(|| TransferError::Failed("the script ran out".into())))
    }

    async fn confirm(
        &self,
        _target: &ObjectTarget,
        _meta: &ConfirmMeta,
        _table: &str,
    ) -> Result<(), TransferError> {
        Ok(())
    }

    async fn download(
        &self,
        _target: &ObjectTarget,
        _to_local_path: &str,
        _sha256: Option<&str>,
    ) -> Result<(), TransferError> {
        Err(TransferError::TimedOut {
            detail: "signed download".into(),
        })
    }

    async fn metadata(
        &self,
        _target: &ObjectTarget,
    ) -> Result<Option<ObjectMetadata>, TransferError> {
        Ok(Some(ObjectMetadata {
            sha256: kizunasync_transfer::sha256_hex(b"peer-bytes"),
            media_type: None,
        }))
    }

    async fn remove(&self, _target: &ObjectTarget) -> Result<(), TransferError> {
        Ok(())
    }
}

/// Drives the scripted upload twice: the first drive persists the session,
/// the second resumes it into the failure under test. Answers the row the
/// second drive left.
async fn resume_into(failure: TransferError) -> (AttachmentEntry, Arc<ScriptedUpload>) {
    let transfer = ScriptedUpload::failing_a_resume_with(failure);
    let engine = engine_over(
        LocalStore::open_in_memory().expect("store"),
        transfer.clone(),
    );
    insert_photo_row(&engine, "u1/p1/up1.png");
    engine.enqueue_upload(png_upload()).expect("enqueue");
    let bytes = bytes_with("/sandbox/up1.png", b"png-bytes".to_vec());

    engine
        .drive_attachment_queue(bytes.clone(), 10)
        .await
        .expect("first drive");
    let persisted = engine
        .get_attachment("u1/p1/up1.png")
        .expect("get")
        .expect("present");
    assert_eq!(persisted.tus_url.as_deref(), Some(SCRIPTED_SESSION));
    assert_eq!(persisted.chunk_offset, 4);

    engine
        .drive_attachment_queue(bytes, 10)
        .await
        .expect("second drive");
    assert_eq!(
        transfer.sessions_seen.lock().expect("lock").last(),
        Some(&SCRIPTED_SESSION.to_string()),
        "the second drive resumes the persisted session"
    );
    let row = engine
        .get_attachment("u1/p1/up1.png")
        .expect("get")
        .expect("present");
    (row, transfer)
}

#[tokio::test]
async fn a_refused_session_is_dropped_and_the_failure_carries_its_code() {
    let (row, _) = resume_into(TransferError::SessionRefused {
        status: 403,
        detail: "tus HEAD refused".into(),
    })
    .await;

    assert_eq!(row.state, AttachmentState::Failed);
    assert_eq!(
        row.tus_url, None,
        "the refused session is never resumed again"
    );
    assert_eq!(row.chunk_offset, 0);
    assert_eq!(row.attempts, 2);
    assert!(!row.permanent, "a 403 is retried within the budget");
    assert_eq!(row.error_code.as_deref(), Some("ATTACHMENT_UPLOAD_EXPIRED"));
    let error = row.error.expect("the failure is recorded");
    assert!(
        error.starts_with("ATTACHMENT_UPLOAD_EXPIRED: u1/p1/up1.png"),
        "{error}"
    );
}

#[tokio::test]
async fn a_session_refused_with_401_is_dropped_and_releases_the_claim_uncharged() {
    let (row, _) = resume_into(TransferError::SessionRefused {
        status: 401,
        detail: "jwt expired".into(),
    })
    .await;

    assert_eq!(row.state, AttachmentState::Queued);
    assert!(!row.in_flight);
    assert_eq!(row.attempts, 1, "the refused session costs no attempt");
    assert_eq!(row.tus_url, None);
    assert!(row.error.is_none());
    assert!(row.error_code.is_none());
}

#[tokio::test]
async fn an_expired_session_is_dropped_and_the_failure_carries_its_code() {
    let (row, _) = resume_into(TransferError::SessionExpired).await;

    assert_eq!(row.state, AttachmentState::Failed);
    assert_eq!(row.tus_url, None);
    assert_eq!(row.chunk_offset, 0);
    assert_eq!(row.error_code.as_deref(), Some("ATTACHMENT_UPLOAD_EXPIRED"));
    let error = row.error.expect("the failure is recorded");
    assert!(error.starts_with("ATTACHMENT_UPLOAD_EXPIRED: "), "{error}");
}

/// A deadline does not end the session: the next attempt resumes it.
#[tokio::test]
async fn a_timed_out_upload_keeps_its_session_and_carries_the_timeout_code() {
    let (row, _) = resume_into(TransferError::TimedOut {
        detail: "tus HEAD".into(),
    })
    .await;

    assert_eq!(row.state, AttachmentState::Failed);
    assert_eq!(row.tus_url.as_deref(), Some(SCRIPTED_SESSION));
    assert_eq!(
        row.error_code.as_deref(),
        Some("ATTACHMENT_TRANSFER_TIMEOUT")
    );
    let error = row.error.expect("the failure is recorded");
    assert!(
        error.starts_with("ATTACHMENT_TRANSFER_TIMEOUT: "),
        "{error}"
    );
}

#[tokio::test]
async fn a_timed_out_download_carries_the_timeout_code() {
    let (_dir, root) = sandbox();
    let engine = engine_over(
        LocalStore::open_in_memory().expect("store"),
        ScriptedUpload::failing_a_resume_with(TransferError::SessionExpired),
    )
    .with_attachment_root(root);
    engine
        .put_attachment(&attachment_row(
            "u2/p9/peer.png",
            "download",
            AttachmentState::Queued,
            None,
            b"peer-bytes",
        ))
        .expect("put");

    engine
        .resolve_download("u2/p9/peer.png")
        .await
        .expect("resolve");

    let row = engine
        .get_attachment("u2/p9/peer.png")
        .expect("get")
        .expect("present");
    assert_eq!(row.state, AttachmentState::Failed);
    assert_eq!(
        row.error_code.as_deref(),
        Some("ATTACHMENT_TRANSFER_TIMEOUT")
    );
    let error = row.error.expect("the failure is recorded");
    assert!(
        error.starts_with("ATTACHMENT_TRANSFER_TIMEOUT: u2/p9/peer.png"),
        "{error}"
    );
}

/// A row that a drive leaves `failed` says why, whatever ended the transfer.
#[tokio::test]
async fn every_failed_upload_says_why() {
    let detail = || "the host said no".to_string();
    let answered = [400, 403, 500].into_iter().flat_map(|status| {
        [
            TransferError::Http {
                status,
                detail: detail(),
            },
            TransferError::SessionRefused {
                status,
                detail: detail(),
            },
        ]
    });
    let unanswered = [
        TransferError::Failed(detail()),
        TransferError::LocalIo { detail: detail() },
        TransferError::Interrupted { offset: u64::MAX },
        TransferError::NotYetAvailable,
        TransferError::FilesystemUnavailable,
        TransferError::LocalBytesMissing { path: detail() },
        TransferError::Unauthorized,
        TransferError::SessionExpired,
        TransferError::TimedOut { detail: detail() },
        TransferError::OriginMismatch,
        TransferError::HashMismatch { path: detail() },
        TransferError::TooLarge { limit: 8 },
        TransferError::Protocol { detail: detail() },
    ];

    for failure in answered.chain(unanswered) {
        let (row, _) = resume_into(failure.clone()).await;

        if row.state == AttachmentState::Failed {
            let message = row.error.as_deref().unwrap_or_default();
            assert!(
                message.contains(&failure.to_string()),
                "{failure}: {message}"
            );
            assert_eq!(
                row.error_code.as_deref(),
                Some(super::failure_code(&failure)),
                "{failure}"
            );
        } else {
            assert_eq!(failure, TransferError::Unauthorized, "{:?}", row.state);
        }
        if let TransferError::Interrupted { .. } = failure {
            assert_eq!((row.progress, row.chunk_offset), (i64::MAX, i64::MAX));
            assert_eq!(row.tus_url.as_deref(), Some(SCRIPTED_SESSION));
        }
    }
}

#[tokio::test]
async fn confirm_names_the_table_whose_row_carries_the_reference() {
    let transfer = Arc::new(FakeTransfer::new());
    let engine = engine_with_transfer(transfer.clone());
    insert_photo_row(&engine, "u1/p1/up1.png");
    engine.enqueue_upload(png_upload()).expect("enqueue");

    engine
        .drive_attachment_queue(bytes_with("/sandbox/up1.png", b"png-bytes".to_vec()), 10)
        .await
        .expect("drive");

    let confirmed = transfer.confirmed.lock().expect("lock");
    assert_eq!(confirmed.len(), 1);
    assert_eq!(confirmed[0].2, "todos");
}

fn synced_upload(now: &str) -> AttachmentEntry {
    AttachmentEntry {
        reference: "u1/p1/id.bin".into(),
        upload_id: "id".into(),
        table: "todos".into(),
        pk: "p1".into(),
        column: "photo".into(),
        bucket: "media".into(),
        owner: "u1".into(),
        sha256: Some("abc".into()),
        content_type: None,
        size: None,
        local_path: Some("sandbox/abc".into()),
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
        created_at: now.into(),
        updated_at: now.into(),
        error_code: None,
    }
}

#[test]
fn repairing_a_synced_row_resets_the_budget_instead_of_stopping_it() {
    let engine = engine_with_transfer(Arc::new(FakeTransfer::new()));
    let now = "2020-01-01T00:00:00.000Z";
    engine.put_attachment(&synced_upload(now)).expect("put");
    let mut patch = Map::new();
    patch.insert("attempts".into(), json!(DEFAULT_ATTACHMENT_ATTEMPTS));
    patch.insert("progress".into(), json!(40));
    patch.insert("fingerprint".into(), json!("tus-old"));
    patch.insert("error".into(), json!("old"));
    patch.insert("error_code".into(), json!("TRANSFER"));
    engine
        .patch_attachment("u1/p1/id.bin", &patch)
        .expect("dirty");

    let wrong = engine
        .claim_attachment_for_embedder("u1/p1/id.bin", AttachmentState::Downloading, Some("other"))
        .expect("wrong upload");
    assert!(!wrong);
    let untouched = engine
        .get_attachment("u1/p1/id.bin")
        .expect("get")
        .expect("row");
    assert_eq!(untouched.state, AttachmentState::Synced);
    assert_eq!(untouched.attempts, DEFAULT_ATTACHMENT_ATTEMPTS);
    assert_eq!(untouched.direction, "upload");
    assert!(!untouched.permanent);

    let won = engine
        .claim_attachment_for_embedder("u1/p1/id.bin", AttachmentState::Downloading, Some("id"))
        .expect("repair");
    assert!(won);
    let row = engine
        .get_attachment("u1/p1/id.bin")
        .expect("get")
        .expect("row");
    assert_eq!(row.state, AttachmentState::Downloading);
    assert!(row.in_flight);
    assert!(!row.permanent);
    assert_eq!(row.attempts, 0);
    assert_eq!(row.direction, "download");
    assert_eq!(row.progress, 0);
    assert_eq!(row.fingerprint, None);
    assert_eq!(row.error, None);
    assert_eq!(row.local_path, None);
    assert_eq!(row.sha256.as_deref(), Some("abc"));

    let second = engine
        .claim_attachment_for_embedder("u1/p1/id.bin", AttachmentState::Downloading, Some("id"))
        .expect("second");
    assert!(!second);
    let still = engine
        .get_attachment("u1/p1/id.bin")
        .expect("get")
        .expect("row");
    assert_eq!(still.state, AttachmentState::Downloading);
    assert!(still.in_flight);
    assert_eq!(still.attempts, 0);
    assert!(!still.permanent);
}

// MARK: - Properties

use crate::engine::tests::{check_cases, poll_to_end};
use proptest::prelude::*;
use proptest::test_runner::{TestCaseError, TestCaseResult};
use std::collections::{BTreeMap as Sorted, BTreeSet};
use std::path::{Component, Path};

#[cfg(unix)]
mod vacuum;

// MARK: - Failure buckets

#[test]
fn every_transfer_error_falls_in_one_bucket() {
    let detail = || "x".to_string();
    let answered = (0..=u16::MAX).flat_map(|status| {
        [
            TransferError::Http {
                status,
                detail: detail(),
            },
            TransferError::SessionRefused {
                status,
                detail: detail(),
            },
        ]
    });
    let unanswered = kizunasync_transfer::every_transfer_error()
        .into_iter()
        .filter(|error| {
            !matches!(
                error,
                TransferError::Http { .. } | TransferError::SessionRefused { .. }
            )
        });
    let mut cases = 0;

    for error in answered.chain(unanswered) {
        cases += 1;
        let status = match &error {
            TransferError::Http { status, .. } | TransferError::SessionRefused { status, .. } => {
                Some(*status)
            }
            _ => None,
        };
        let refunded = matches!(error, TransferError::Unauthorized) || status == Some(401);
        let stopped = status.is_some_and(|code| {
            (400..=499).contains(&code) && ![401, 403, 409, 423].contains(&code)
        });

        assert_eq!(
            (refused_the_session(&error), ends_for_good(&error)),
            (refunded, stopped),
            "{error:?}"
        );
        let session_lost = matches!(
            error,
            TransferError::SessionExpired | TransferError::SessionRefused { .. }
        );
        assert_eq!(ends_the_session(&error), session_lost, "{error:?}");
        if !refunded {
            let code = failure_code(&error);
            assert!(crate::error_catalog::contains(code), "{error:?}: {code}");
        }
        if matches!(error, TransferError::SessionRefused { .. }) {
            assert_eq!(
                failure_code(&error),
                "ATTACHMENT_UPLOAD_EXPIRED",
                "{error:?}"
            );
        }
    }
    assert_eq!(cases, 131_085);
}

// MARK: - Accepted names

const DIGEST_TEXT: &str = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const UUID_TEXT: &str = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

/// 64 lowercase hex characters.
fn reads_as_sha256(text: &str) -> bool {
    text.chars().count() == 64 && text.chars().all(|c| "0123456789abcdef".contains(c))
}

/// The 8-4-4-4-12 hex text of RFC 9562, in either case.
fn reads_as_uuid(text: &str) -> bool {
    let groups: Vec<&str> = text.split('-').collect();
    groups
        .iter()
        .map(|group| group.chars().count())
        .eq([8, 4, 4, 4, 12])
        && groups
            .iter()
            .flat_map(|group| group.chars())
            .all(|c| "0123456789abcdefABCDEF".contains(c))
}

/// Every one-byte change, every prefix, one more character, and the multibyte
/// texts that keep the byte length of `valid`.
fn near_misses(valid: &str) -> Vec<String> {
    let mut texts = Vec::new();
    for position in 0..valid.len() {
        for byte in 0_u8..=127 {
            let mut bytes = valid.as_bytes().to_vec();
            bytes[position] = byte;
            texts.push(String::from_utf8(bytes).expect("ascii"));
        }
    }
    texts.extend((0..=valid.len()).map(|end| valid[..end].to_string()));
    texts.push(format!("{valid}a"));
    for wide in ["é", "０", "𝟘"] {
        for position in 0..=valid.len() - wide.len() {
            let mut text = valid.to_string();
            text.replace_range(position..position + wide.len(), wide);
            texts.push(text);
        }
    }
    texts
}

#[test]
fn accepted_hashes_and_uuids_are_single_path_components() {
    let root = Path::new("/sandbox/attachments");
    let mut texts = vec![".".to_string(), "..".to_string(), String::new()];
    texts.extend(near_misses(DIGEST_TEXT));
    texts.extend(near_misses(UUID_TEXT));
    assert!(texts.len() > 13_000);

    for text in &texts {
        let accepted = (is_sha256(text), is_uuid(text));
        assert_eq!(
            accepted,
            (reads_as_sha256(text), reads_as_uuid(text)),
            "{text:?}"
        );
        if accepted.0 || accepted.1 {
            let parts: Vec<Component<'_>> = Path::new(text).components().collect();
            assert_eq!(parts, [Component::Normal(text.as_ref())], "{text:?}");
            let download = sandbox_download_path(root, text);
            assert_eq!(download.parent(), Some(root.join("downloads").as_path()));
        }
    }
}

// MARK: - Crashes mid-transfer

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CrashIn {
    Upload,
    Confirm,
}

/// One process life: it dies inside `call` for one pending upload, and may
/// first lose the connection of an earlier one at an offset.
#[derive(Debug, Clone, Copy)]
struct CrashRound {
    call: CrashIn,
    target: usize,
    interrupt: Option<(usize, u64)>,
}

#[derive(Default)]
struct HostSide {
    round: usize,
    hang: Option<(CrashIn, String)>,
    hung: bool,
    interrupt: Option<(String, u64)>,
    sessions: u32,
    /// The URL of a session no byte has been sent to.
    opened: Option<String>,
    /// Per reference: the session URL it was handed, and the offset last reported.
    saved: Sorted<String, (String, u64)>,
    started: Sorted<String, BTreeSet<usize>>,
    received: Sorted<String, Vec<u8>>,
    violations: Vec<String>,
}

/// Uploads resumably, and never returns from the call a round dies in.
#[derive(Default)]
struct CrashingHost(std::sync::Mutex<HostSide>);

impl CrashingHost {
    fn side(&self) -> std::sync::MutexGuard<'_, HostSide> {
        self.0.lock().expect("lock")
    }

    async fn die_if_chosen(&self, call: CrashIn, reference: &str) {
        let chosen = self
            .side()
            .hang
            .as_ref()
            .is_some_and(|(at, target)| *at == call && target == reference);
        if chosen {
            self.side().hung = true;
            std::future::pending::<()>().await;
        }
    }
}

#[async_trait::async_trait]
impl Transfer for CrashingHost {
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
        Err(TransferError::Failed(
            "every upload here is resumable".into(),
        ))
    }

    async fn create_session(
        &self,
        target: &UploadTarget,
        _size: u64,
    ) -> Result<String, TransferError> {
        let mut side = self.side();
        if side.saved.contains_key(&target.path) {
            side.violations
                .push(format!("{}: a second session", target.path));
        }
        side.sessions += 1;
        let url = format!("https://storage.test/upload/{}", side.sessions);
        side.saved.insert(target.path.clone(), (url.clone(), 0));
        side.opened = Some(url.clone());
        let round = side.round;
        side.started
            .entry(target.path.clone())
            .or_default()
            .insert(round);
        Ok(url)
    }

    async fn upload_resumable(
        &self,
        target: &UploadTarget,
        bytes: &[u8],
        url: &str,
        held: Option<u64>,
    ) -> Result<(), TransferError> {
        {
            let mut side = self.side();
            let round = side.round;
            side.started
                .entry(target.path.clone())
                .or_default()
                .insert(round);
            // Only the call that follows the opening knows the offset the host holds.
            let expected = side.opened.take().filter(|opened| opened == url).map(|_| 0);
            let saved = side.saved.get(&target.path).map(|(saved, _)| saved.clone());
            if saved.as_deref() != Some(url) || held != expected {
                side.violations
                    .push(format!("{}: {url} held {held:?}", target.path));
            }
        }
        self.die_if_chosen(CrashIn::Upload, &target.path).await;

        let mut side = self.side();
        let lost = side
            .interrupt
            .as_ref()
            .filter(|(reference, _)| *reference == target.path)
            .map(|(_, offset)| *offset);
        if let Some(offset) = lost {
            side.saved.insert(target.path.clone(), (url.into(), offset));
            return Err(TransferError::Interrupted { offset });
        }
        let sent = bytes.len() as u64;
        side.saved.insert(target.path.clone(), (url.into(), sent));
        side.received.insert(target.path.clone(), bytes.to_vec());
        Ok(())
    }

    async fn confirm(
        &self,
        target: &ObjectTarget,
        _meta: &ConfirmMeta,
        _table: &str,
    ) -> Result<(), TransferError> {
        self.die_if_chosen(CrashIn::Confirm, &target.path).await;
        Ok(())
    }

    async fn download(
        &self,
        _target: &ObjectTarget,
        _to_local_path: &str,
        _sha256: Option<&str>,
    ) -> Result<(), TransferError> {
        Err(TransferError::Failed("this host never downloads".into()))
    }

    async fn remove(&self, _target: &ObjectTarget) -> Result<(), TransferError> {
        Err(TransferError::Failed("this host never removes".into()))
    }
}

fn queued_uploads(engine: &SyncEngine, dir: &Path, count: usize) -> Vec<(String, Vec<u8>)> {
    (0..count)
        .map(|index| {
            let pk = format!("p{index}");
            let reference = format!("u1/{pk}/up.bin");
            let path = dir.join(format!("{index}.bin"));
            let bytes = format!("the bytes of upload {index}").into_bytes();
            std::fs::write(&path, &bytes).expect("write the source");
            let mut columns = Map::new();
            columns.insert("owner_id".into(), json!("u1"));
            columns.insert("photo".into(), json!(reference));
            engine
                .apply(LocalMutation {
                    table: "todos".into(),
                    pk: pk.clone(),
                    op: Op::Insert,
                    columns,
                    transforms: None,
                    precondition: None,
                    batch_id: None,
                    hlc: None,
                    mutation_id: Some(format!("m{index}")),
                })
                .expect("insert the row");
            engine
                .enqueue_upload(EnqueueUpload {
                    reference: reference.clone(),
                    upload_id: "up".into(),
                    pk,
                    local_path: path.to_string_lossy().into_owned(),
                    ..upload_of("up", "bin", 0)
                })
                .expect("enqueue");
            (reference, bytes)
        })
        .collect()
}

/// Poll `sync` until the host holds the call this life dies in.
async fn run_until_hung(engine: &SyncEngine, host: &CrashingHost) -> bool {
    let mut sync = std::pin::pin!(engine.sync());
    for _ in 0..1_000 {
        let finished = std::future::poll_fn(|context| {
            std::task::Poll::Ready(sync.as_mut().poll(context).is_ready())
        })
        .await;
        if finished {
            return false;
        }
        if host.side().hung {
            return true;
        }
        tokio::task::yield_now().await;
    }
    false
}

fn begin_life(host: &CrashingHost, round: usize, pending: &[String], crash: Option<CrashRound>) {
    let mut side = host.side();
    side.round = round;
    side.hung = false;
    side.hang = None;
    side.interrupt = None;
    if let Some(crash) = crash {
        let target = crash.target % pending.len();
        side.hang = Some((crash.call, pending[target].clone()));
        side.interrupt = crash
            .interrupt
            .filter(|_| target > 0)
            .map(|(index, offset)| (pending[index % target].clone(), offset));
    }
}

fn crashed_uploads_finish(uploads: usize, rounds: &[CrashRound]) -> TestCaseResult {
    poll_to_end(async {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("queue.db");
        let host = Arc::new(CrashingHost::default());
        let reopen = || engine_over(LocalStore::open_path(&db).expect("store"), host.clone());
        let sources = queued_uploads(&reopen(), dir.path(), uploads);

        for (round, crash) in rounds.iter().enumerate() {
            let engine = reopen();
            let mut pending = Vec::new();
            for (reference, _) in &sources {
                let row = engine.get_attachment(reference)?.expect("row");
                if let Some((url, offset)) = host.side().saved.get(reference) {
                    prop_assert_eq!(row.tus_url.as_ref(), Some(url));
                    prop_assert_eq!(row.chunk_offset, i64::try_from(*offset)?);
                }
                if row.state != AttachmentState::Synced {
                    pending.push(reference.clone());
                }
            }
            if pending.is_empty() {
                break;
            }
            begin_life(&host, round, &pending, Some(*crash));
            prop_assert!(run_until_hung(&engine, &host).await, "no crash point");
        }

        let engine = reopen();
        begin_life(&host, rounds.len(), &[], None);
        engine.sync().await?;

        let side = host.side();
        prop_assert_eq!(&side.violations, &Vec::<String>::new());
        for (reference, bytes) in &sources {
            let row = engine.get_attachment(reference)?.expect("row");
            prop_assert_eq!(row.state, AttachmentState::Synced, "{}", reference);
            prop_assert!(!row.in_flight, "{}", reference);
            let lives = side.started.get(reference).map_or(0, BTreeSet::len);
            prop_assert_eq!(row.attempts, i64::try_from(lives)?, "{}", reference);
            prop_assert_eq!(side.received.get(reference), Some(bytes));
        }
        Ok(())
    })
}

#[test]
fn a_crashed_transfer_is_driven_again_after_reopening() {
    let round = (
        prop::sample::select(vec![CrashIn::Upload, CrashIn::Confirm]),
        0_usize..4,
        prop::option::of((0_usize..4, 0_u64..16)),
    )
        .prop_map(|(call, target, interrupt)| CrashRound {
            call,
            target,
            interrupt,
        });
    let crash = |call, target, interrupt| CrashRound {
        call,
        target,
        interrupt,
    };
    check_cases(
        12,
        vec![
            (1, vec![crash(CrashIn::Confirm, 0, None)]),
            (
                2,
                vec![
                    crash(CrashIn::Upload, 1, Some((0, 5))),
                    crash(CrashIn::Upload, 0, None),
                ],
            ),
        ],
        &(1_usize..=4, prop::collection::vec(round, 1..=3)),
        |(uploads, rounds)| crashed_uploads_finish(uploads, &rounds),
    );
}

// MARK: - Failed imports

/// What stands between an import and its row write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fault {
    None,
    /// A peer's delete left the no-resurrection shadow.
    Shadow,
    /// The write of the outbox entry fails in the store.
    Store,
}

#[derive(Debug, Clone, Copy)]
struct Import {
    row: usize,
    content: usize,
    drive_first: bool,
}

const CONTENTS: [&[u8]; 3] = [b"first picture", b"second picture", b"third picture"];

fn import_pk(row: usize) -> String {
    format!("0f8fad5b-d9cb-469f-a165-70867728950{row}")
}

/// An importing engine whose ids never repeat, one row per entry of `faults`.
fn importing_engine(dir: &Path, transfer: Arc<FakeTransfer>, faults: &[Fault]) -> SyncEngine {
    let db = dir.join("imports.db");
    let next = std::sync::atomic::AtomicU64::new(0);
    let mut engine = engine_with_attachment_column(
        LocalStore::open_path(&db).expect("store"),
        transfer,
        dir.join("sandbox"),
    );
    engine.deps.uuid = Box::new(move || {
        let id = next.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        format!("{id:08x}-0000-4000-8000-000000000000")
    });
    for (row, fault) in faults.iter().enumerate() {
        let pk = import_pk(row);
        let op = if *fault == Fault::Shadow {
            engine.seed_tombstone("todos", &pk, "7").expect("shadow");
            Op::Update
        } else {
            Op::Insert
        };
        let mut columns = Map::new();
        columns.insert("owner_id".into(), json!(IMPORT_OWNER));
        engine
            .apply(LocalMutation {
                table: "todos".into(),
                pk: pk.clone(),
                op,
                columns,
                transforms: None,
                precondition: None,
                batch_id: None,
                hlc: None,
                mutation_id: Some(format!("row-{row}")),
            })
            .expect("write the row");
        if *fault == Fault::Store {
            kizunasync_db::Connection::open(&db)
                .expect("open raw")
                .execute_batch(&format!(
                    "CREATE TRIGGER fail_{row} BEFORE INSERT ON _kizunasync_outbox
                     WHEN NEW.op = 'update' AND NEW.pk = '{pk}'
                     BEGIN SELECT RAISE(ABORT, 'injected store fault'); END;"
                ))
                .expect("install trigger");
        }
    }
    engine
}

fn queue_references(
    engine: &SyncEngine,
) -> Result<(BTreeSet<String>, BTreeSet<String>), EngineError> {
    let names = |rows: Vec<AttachmentEntry>| rows.into_iter().map(|row| row.reference).collect();
    Ok((
        names(engine.orphaned_attachments()?),
        names(engine.pending_attachments("upload")?),
    ))
}

fn failed_imports_leave_nothing(faults: &[Fault], imports: &[Import]) -> TestCaseResult {
    let dir = tempfile::tempdir()?;
    let transfer = Arc::new(FakeTransfer::new());
    let engine = importing_engine(dir.path(), transfer.clone(), faults);
    let sources: Vec<PathBuf> = CONTENTS
        .iter()
        .enumerate()
        .map(|(index, bytes)| {
            let path = dir.path().join(format!("picked-{index}.png"));
            std::fs::write(&path, bytes).expect("write the picked file");
            path
        })
        .collect();
    let mut on_row: Vec<Option<String>> = vec![None; faults.len()];
    let mut sent = BTreeSet::new();
    let mut failed = BTreeSet::new();
    let mut kept = BTreeSet::new();
    let drive = |on_row: &[Option<String>], sent: &mut BTreeSet<String>| {
        sent.extend(on_row.iter().flatten().cloned());
        poll_to_end(engine.drive_attachment_queue(Arc::new(FsAttachmentBytes), 10))
    };

    for import in imports {
        if import.drive_first {
            drive(&on_row, &mut sent)?;
        }
        let row = import.row % faults.len();
        let before = queue_references(&engine)?;
        let answer = engine.from_file(
            "todos",
            "photo",
            &import_pk(row),
            sources[import.content].to_str().expect("utf-8 path"),
            Some("image/png"),
        );
        let after = queue_references(&engine)?;
        match faults[row] {
            Fault::None => {
                on_row[row] = Some(answer?.reference);
                kept.insert(import.content);
            }
            Fault::Shadow | Fault::Store => {
                let error = answer.expect_err("the row write fails");
                let expected = match error {
                    EngineError::LocalConstraint(_) => Fault::Shadow,
                    EngineError::Store(_) => Fault::Store,
                    other => return Err(TestCaseError::fail(other.to_string())),
                };
                prop_assert_eq!(faults[row], expected);
                prop_assert_eq!(&after.1, &before.1, "a failed import waits for no upload");
                let new: Vec<&String> = after.0.difference(&before.0).collect();
                prop_assert_eq!(new.len(), 1, "one evicted row");
                prop_assert_eq!(
                    engine.get_attachment(new[0])?.map(|held| held.state),
                    Some(AttachmentState::Evicted)
                );
                failed.insert(new[0].clone());
            }
        }
    }
    drive(&on_row, &mut sent)?;
    poll_to_end(engine.vacuum_attachments())?;

    let confirmed: BTreeSet<String> = transfer
        .confirmed
        .lock()
        .expect("lock")
        .iter()
        .map(|(target, _, _)| target.path.clone())
        .collect();
    prop_assert_eq!(confirmed, sent);
    prop_assert!(transfer.removed.lock().expect("lock").is_empty());
    for reference in &failed {
        let state = engine.get_attachment(reference)?.map(|held| held.state);
        prop_assert!(
            matches!(state, None | Some(AttachmentState::Evicted)),
            "{:?}",
            state
        );
    }
    for (row, reference) in on_row.iter().enumerate() {
        let columns = engine
            .read_row("todos", &import_pk(row))?
            .expect("row")
            .columns;
        prop_assert_eq!(
            columns.get("photo").and_then(serde_json::Value::as_str),
            reference.as_deref()
        );
    }
    for (index, bytes) in CONTENTS.iter().enumerate() {
        let cached = dir
            .path()
            .join("sandbox/content")
            .join(kizunasync_transfer::sha256_hex(bytes));
        prop_assert_eq!(cached.exists(), kept.contains(&index), "content {}", index);
    }
    Ok(())
}

#[test]
fn a_failed_import_never_uploads_and_leaves_no_bytes() {
    let fault = prop::sample::select(vec![Fault::None, Fault::Shadow, Fault::Store]);
    let import = (0_usize..5, 0_usize..3, prop::bool::weighted(0.3)).prop_map(
        |(row, content, drive_first)| Import {
            row,
            content,
            drive_first,
        },
    );
    let into = |row, content| Import {
        row,
        content,
        drive_first: false,
    };
    let mut pinned = Vec::new();
    for fault in [Fault::Shadow, Fault::Store] {
        let rows = vec![fault, Fault::None];
        pinned.push((rows.clone(), vec![into(0, 0), into(1, 0)]));
        pinned.push((rows.clone(), vec![into(0, 0)]));
        pinned.push((rows, vec![into(1, 0), into(0, 1)]));
    }
    check_cases(
        16,
        pinned,
        &(
            prop::collection::vec(fault, 2..=5),
            prop::collection::vec(import, 1..=10),
        ),
        |(faults, imports)| failed_imports_leave_nothing(&faults, &imports),
    );
}

// MARK: - Undeclared sizes

#[derive(Debug, Clone, Copy)]
enum Declared {
    Zero,
    Negative(i64),
    Exact,
    Absent,
}

fn confirmed_as_sent(payload: &[u8], declared: Declared) -> TestCaseResult {
    let transfer = Arc::new(FakeTransfer::new());
    let engine = engine_with_transfer(transfer.clone());
    let reference = "u1/p1/up1.bin";
    insert_photo_row(&engine, reference);
    let length = i64::try_from(payload.len())?;
    let size = match declared {
        Declared::Zero => Some(0),
        Declared::Negative(size) => Some(size),
        Declared::Exact => Some(length),
        Declared::Absent => None,
    };
    match size {
        Some(size) => engine.enqueue_upload(upload_of("up1", "bin", size))?,
        None => engine.put_attachment(&AttachmentEntry {
            sha256: None,
            ..attachment_row(
                reference,
                "upload",
                AttachmentState::Queued,
                Some("/sandbox/up1.bin"),
                payload,
            )
        })?,
    }

    let bytes = bytes_with("/sandbox/up1.bin", payload.to_vec());
    prop_assert_eq!(poll_to_end(engine.drive_attachment_queue(bytes, 10))?, 1);
    let confirmed = transfer.confirmed.lock().expect("lock");
    prop_assert_eq!(confirmed.len(), 1);
    prop_assert_eq!(confirmed[0].1.size, payload.len() as u64);
    prop_assert_eq!(
        &confirmed[0].1.sha256,
        &kizunasync_transfer::sha256_hex(payload)
    );
    Ok(())
}

#[test]
fn an_undeclared_size_is_confirmed_as_the_length_sent() {
    let declared = prop_oneof![
        Just(Declared::Zero),
        (i64::MIN..0).prop_map(Declared::Negative),
        Just(Declared::Exact),
        Just(Declared::Absent),
    ];
    check_cases(
        48,
        vec![
            (Vec::new(), Declared::Zero),
            (vec![7], Declared::Absent),
            (b"png-bytes".to_vec(), Declared::Zero),
            (b"png-bytes".to_vec(), Declared::Negative(i64::MIN)),
        ],
        &(prop::collection::vec(any::<u8>(), 0..=4096), declared),
        |(payload, declared)| confirmed_as_sent(&payload, declared),
    );
}

// MARK: - Interrupted uploads

const SESSIONS: [&str; 3] = [
    "https://host/upload/resumable/a",
    "https://host/upload/resumable/b",
    "https://host/upload/resumable/c",
];

/// How one drive ends: the offset of its interrupt, and the session the host
/// opens in that drive, if any.
type Interrupt = (u64, Option<&'static str>);

/// Ends every attempt of a drive with that drive's interrupt. To open a session
/// it first drops the one it was handed.
#[derive(Default)]
struct InterruptingUpload {
    drive: std::sync::Mutex<Interrupt>,
    handed: std::sync::Mutex<Vec<String>>,
}

#[async_trait::async_trait]
impl Transfer for InterruptingUpload {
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
        Err(TransferError::Failed("never in one shot".into()))
    }

    async fn create_session(
        &self,
        _target: &UploadTarget,
        _size: u64,
    ) -> Result<String, TransferError> {
        let (offset, opens) = *self.drive.lock().expect("lock");
        opens
            .map(String::from)
            .ok_or(TransferError::Interrupted { offset })
    }

    async fn upload_resumable(
        &self,
        _target: &UploadTarget,
        _bytes: &[u8],
        url: &str,
        _held: Option<u64>,
    ) -> Result<(), TransferError> {
        self.handed.lock().expect("lock").push(url.to_string());
        let (offset, opens) = *self.drive.lock().expect("lock");
        if opens.is_some_and(|opened| opened != url) {
            return Err(TransferError::SessionExpired);
        }
        Err(TransferError::Interrupted { offset })
    }

    async fn confirm(
        &self,
        _target: &ObjectTarget,
        _meta: &ConfirmMeta,
        _table: &str,
    ) -> Result<(), TransferError> {
        Ok(())
    }

    async fn download(
        &self,
        _target: &ObjectTarget,
        _to_local_path: &str,
        _sha256: Option<&str>,
    ) -> Result<(), TransferError> {
        Err(TransferError::Failed("no download".into()))
    }

    async fn remove(&self, _target: &ObjectTarget) -> Result<(), TransferError> {
        Ok(())
    }
}

fn check_interrupts(drives: Vec<Interrupt>) -> TestCaseResult {
    let transfer = Arc::new(InterruptingUpload::default());
    let engine = engine_over(
        LocalStore::open_in_memory().expect("store"),
        transfer.clone(),
    );
    insert_photo_row(&engine, "u1/p1/up1.png");
    engine.enqueue_upload(png_upload()).expect("enqueue");
    let bytes = bytes_with("/sandbox/up1.png", b"png-bytes".to_vec());

    let mut session: Option<&str> = None;
    for (attempt, (offset, opens)) in (1..).zip(drives) {
        *transfer.drive.lock().expect("lock") = (offset, opens);
        transfer.handed.lock().expect("lock").clear();
        poll_to_end(engine.drive_attachment_queue(bytes.clone(), 10)).expect("drive");

        let handed = transfer.handed.lock().expect("lock").first().cloned();
        prop_assert_eq!(handed.as_deref(), session.or(opens));
        session = opens.or(session);
        let row = engine
            .get_attachment("u1/p1/up1.png")
            .expect("get")
            .expect("present");
        let confirmed = i64::try_from(offset).unwrap_or(i64::MAX);
        prop_assert_eq!((row.chunk_offset, row.progress), (confirmed, confirmed));
        prop_assert_eq!(row.tus_url.as_deref(), session);
        prop_assert!(!row.in_flight && !row.permanent);
        prop_assert_eq!(row.attempts, attempt);
    }
    Ok(())
}

#[test]
fn the_row_keeps_the_last_session_and_offset_across_interrupts() {
    let [a, b, _] = SESSIONS.map(Some);
    let past_i64 = i64::MAX.unsigned_abs() + 1;
    let pinned = vec![
        vec![(0, None)],
        vec![(1, a), (0, None)],
        vec![(1, None), (u64::MAX, a), (past_i64, b), (1, None)],
    ];
    let offset = prop_oneof![
        proptest::sample::select(vec![0, 1, i64::MAX.unsigned_abs() + 1, u64::MAX]),
        any::<u64>(),
    ];
    let session = proptest::option::of(proptest::sample::select(SESSIONS.to_vec()));
    let drives = proptest::collection::vec((offset, session), 1..=4);
    check_cases(128, pinned, &drives, check_interrupts);
}
