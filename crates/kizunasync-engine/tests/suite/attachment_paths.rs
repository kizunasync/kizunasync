//! Where attachment bytes may live on this device. An import names its object
//! `owner/pk/upload.ext` from uuid segments only; a peer's reference registers
//! for download whatever its shape, and its bytes land under the attachment
//! root named by their SHA-256 and nothing else; the vacuum deletes local files
//! only under that root.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::attachment_fixtures::{
    self, Setup, engine, page, pull, server_row, sign_in, state_of, tombstone,
};
use crate::support::property::{check_cases, drive};
use async_trait::async_trait;
use kizunasync_engine::{
    AttachmentSpec, ConflictMode, DEFAULT_ATTACHMENT_ATTEMPTS, EngineConfig, EngineDeps,
    EngineError, FsAttachmentBytes, ScriptedRemote, SyncEngine, SyncMode, TableConfig,
};
use kizunasync_protocol::Op;
use kizunasync_store::{AttachmentEntry, AttachmentState, LocalMutation, LocalStore};
use kizunasync_transfer::{
    ConfirmMeta, FakeTransfer, ObjectMetadata, ObjectTarget, Transfer, TransferError, UploadTarget,
    sha256_hex,
};
use proptest::prelude::*;
use proptest::test_runner::{TestCaseError, TestCaseResult};
use serde_json::{Map, json};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const OWNER: &str = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const PK: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
const PAYLOAD: &[u8] = b"peer-bytes";

// MARK: - Imports

/// A `todos` row owned by `owner` under primary key `pk`, with no photo yet.
fn insert_row(engine: &SyncEngine, pk: &str, owner: &str) {
    let mut columns = Map::new();
    columns.insert("title".into(), json!("works on a plane"));
    columns.insert("owner_id".into(), json!(owner));
    engine
        .apply(LocalMutation {
            table: "todos".into(),
            pk: pk.into(),
            op: Op::Insert,
            columns,
            transforms: None,
            precondition: None,
            batch_id: None,
            hlc: None,
            mutation_id: Some("m-insert".into()),
        })
        .expect("insert the row");
}

/// An importing engine over `root`, with one picked file beside it.
fn importer(root: &Path) -> (SyncEngine, PathBuf) {
    let engine = engine(Setup {
        remote: Arc::new(ScriptedRemote::new()),
        transfer: Arc::new(FakeTransfer::new()),
        root: Some(root.join("sandbox")),
        attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
    });
    let picked = root.join("picked.png");
    std::fs::write(&picked, b"png-bytes").expect("write the picked file");
    (engine, picked)
}

fn import(engine: &SyncEngine, pk: &str, picked: &Path) -> Result<String, EngineError> {
    engine
        .from_file(
            "todos",
            "photo",
            pk,
            picked.to_str().expect("utf-8 path"),
            Some("image/png"),
        )
        .map(|imported| imported.reference)
}

/// Nothing of a refused import is left: no queue row, no sandbox copy, and
/// the row's column untouched.
fn assert_nothing_imported(engine: &SyncEngine, pk: &str, root: &Path) {
    assert_eq!(
        engine.pending_attachments("upload").expect("pending"),
        Vec::<kizunasync_store::AttachmentEntry>::new()
    );
    assert!(!root.join("sandbox").join("content").exists());
    let row = engine.read_row("todos", pk).expect("read").expect("row");
    assert!(row.columns.get("photo").is_none());
}

#[test]
fn an_import_refuses_an_owner_that_is_not_a_uuid() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (engine, picked) = importer(dir.path());
    insert_row(&engine, PK, "../u1");

    let error = import(&engine, PK, &picked).expect_err("the owner is no uuid");

    assert!(matches!(error, EngineError::LocalConstraint(_)), "{error}");
    assert_nothing_imported(&engine, PK, dir.path());
}

#[test]
fn an_import_refuses_a_primary_key_that_is_not_a_uuid() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (engine, picked) = importer(dir.path());
    insert_row(&engine, "p1/../p2", OWNER);

    let error = import(&engine, "p1/../p2", &picked).expect_err("the pk is no uuid");

    assert!(matches!(error, EngineError::LocalConstraint(_)), "{error}");
    assert_nothing_imported(&engine, "p1/../p2", dir.path());
}

#[test]
fn an_import_names_its_object_from_uuid_segments() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (engine, picked) = importer(dir.path());
    insert_row(&engine, PK, OWNER);

    let reference = import(&engine, PK, &picked).expect("import");

    assert_eq!(
        reference,
        format!("{OWNER}/{PK}/9b2c8f1e-3d4a-4c5b-8e6f-7a8b9c0d1e2f.png")
    );
    assert_eq!(state_of(&engine, &reference), Some(AttachmentState::Queued));
}

// MARK: - Downloads

/// The server's record of an object that declares no media type.
fn described(sha256: String) -> ObjectMetadata {
    ObjectMetadata {
        sha256,
        media_type: None,
    }
}

/// Writes `PAYLOAD` to the destination it is handed and reports `server_sha`
/// as the object's metadata.
struct PeerStorage {
    server_sha: Option<String>,
    downloads: Mutex<Vec<String>>,
}

impl PeerStorage {
    fn new(server_sha: Option<String>) -> Self {
        Self {
            server_sha,
            downloads: Mutex::new(Vec::new()),
        }
    }
}

#[async_trait]
impl Transfer for PeerStorage {
    fn supports_resumable(&self) -> bool {
        false
    }

    async fn upload_single_shot(
        &self,
        _target: &UploadTarget,
        _bytes: &[u8],
    ) -> Result<(), TransferError> {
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

    async fn metadata(
        &self,
        _target: &ObjectTarget,
    ) -> Result<Option<ObjectMetadata>, TransferError> {
        Ok(self.server_sha.clone().map(described))
    }

    async fn download(
        &self,
        _target: &ObjectTarget,
        to_local_path: &str,
        _sha256: Option<&str>,
    ) -> Result<(), TransferError> {
        std::fs::write(to_local_path, PAYLOAD)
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

/// A signed-in engine over `root` that has pulled a peer row carrying `reference`.
async fn with_peer_ref(root: &Path, storage: Arc<PeerStorage>, reference: &str) -> SyncEngine {
    let remote = Arc::new(ScriptedRemote::new());
    let engine = engine(Setup {
        remote: remote.clone(),
        transfer: storage,
        root: Some(root.to_path_buf()),
        attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
    });
    sign_in(&engine, "u1");
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p9", "u2", reference, "1")], vec![]),
    )
    .await;
    engine
}

#[tokio::test]
async fn a_download_without_a_known_hash_fails_closed() {
    const REFERENCE: &str = "u2/p9/peer.png";
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("sandbox");
    let storage = Arc::new(PeerStorage::new(None));
    let engine = with_peer_ref(&root, storage.clone(), REFERENCE).await;

    let resolved = engine.resolve_download(REFERENCE).await.expect("resolve");

    assert!(resolved.is_none());
    assert!(storage.downloads.lock().expect("lock").is_empty());
    assert!(!root.join("downloads").exists());
    let failed = engine
        .get_attachment(REFERENCE)
        .expect("read")
        .expect("row");
    assert_eq!(failed.state, AttachmentState::Failed);
    assert!(!failed.in_flight);
    assert_eq!(
        failed.error.as_deref(),
        Some("ATTACHMENT_UNVERIFIED: u2/p9/peer.png has no known SHA-256")
    );
    assert_eq!(failed.error_code.as_deref(), Some("ATTACHMENT_UNVERIFIED"));
}

/// A hash the server reports is a file name only when it is one: anything else
/// counts as no hash at all.
#[tokio::test]
async fn a_server_hash_that_is_not_a_sha256_is_never_a_file_name() {
    const REFERENCE: &str = "u2/p9/peer.png";
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("sandbox");
    let storage = Arc::new(PeerStorage::new(Some("../../escape".into())));
    let engine = with_peer_ref(&root, storage.clone(), REFERENCE).await;

    let resolved = engine.resolve_download(REFERENCE).await.expect("resolve");

    assert!(resolved.is_none());
    assert!(storage.downloads.lock().expect("lock").is_empty());
    assert_eq!(
        engine
            .get_attachment(REFERENCE)
            .expect("read")
            .expect("row")
            .state,
        AttachmentState::Failed
    );
}

/// This device's own object keeps the hash it was uploaded with when a pull
/// brings its reference back after handing it to the vacuum, so its download
/// verifies against that hash where the server reports none.
#[tokio::test]
async fn an_own_object_a_pull_brings_back_keeps_its_upload_hash() {
    const OWN: &str = "u1/p1/own.png";
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("sandbox");
    let storage = Arc::new(PeerStorage::new(None));
    let remote = Arc::new(ScriptedRemote::new());
    let engine = engine(Setup {
        remote: remote.clone(),
        transfer: storage.clone(),
        root: Some(root.clone()),
        attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
    });
    sign_in(&engine, "u1");
    engine
        .put_attachment(&AttachmentEntry {
            reference: OWN.into(),
            upload_id: "own".into(),
            table: "todos".into(),
            pk: "p1".into(),
            column: "photo".into(),
            bucket: "media".into(),
            owner: "u1".into(),
            sha256: Some(sha256_hex(PAYLOAD)),
            content_type: Some("image/png".into()),
            size: Some(10),
            local_path: None,
            direction: "upload".into(),
            state: AttachmentState::Synced,
            in_flight: false,
            fingerprint: None,
            progress: 10,
            attempts: 1,
            permanent: false,
            chunk_offset: 0,
            tus_url: None,
            error: None,
            created_at: attachment_fixtures::NOW.into(),
            updated_at: attachment_fixtures::NOW.into(),
            error_code: None,
        })
        .expect("the uploaded object");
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

    pull(
        &engine,
        &remote,
        page("3", vec![server_row("p2", "u1", OWN, "3")], vec![]),
    )
    .await;

    let registered = engine.get_attachment(OWN).expect("read").expect("row");
    assert_eq!(registered.state, AttachmentState::Queued);
    assert_eq!(registered.sha256, Some(sha256_hex(PAYLOAD)));
    let resolved = engine
        .resolve_download(OWN)
        .await
        .expect("resolve")
        .expect("the bytes are local");
    assert_eq!(
        PathBuf::from(&resolved),
        root.join("downloads").join(sha256_hex(PAYLOAD))
    );
}

// MARK: - Vacuum

/// An orphaned object whose row names `local_path` as its cached bytes.
fn orphan_at(engine: &SyncEngine, local_path: &Path) {
    engine
        .put_attachment(&AttachmentEntry {
            reference: "u1/p1/own.png".into(),
            upload_id: "own".into(),
            table: "todos".into(),
            pk: "p1".into(),
            column: "photo".into(),
            bucket: "media".into(),
            owner: "u1".into(),
            sha256: None,
            content_type: None,
            size: Some(9),
            local_path: Some(local_path.to_string_lossy().into_owned()),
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
        })
        .expect("put");
    engine.orphan_attachment("u1/p1/own.png").expect("orphan");
}

fn vacuuming(root: Option<PathBuf>) -> (SyncEngine, Arc<FakeTransfer>) {
    let transfer = Arc::new(FakeTransfer::new());
    let engine = engine(Setup {
        remote: Arc::new(ScriptedRemote::new()),
        transfer: transfer.clone(),
        root,
        attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
    });
    sign_in(&engine, "u1");
    (engine, transfer)
}

#[tokio::test]
async fn the_vacuum_deletes_no_file_outside_the_attachment_root() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("sandbox");
    std::fs::create_dir_all(&root).expect("root");
    let outside = dir.path().join("outside.bin");
    std::fs::write(&outside, b"not ours").expect("write");

    for recorded in [outside.clone(), root.join("..").join("outside.bin")] {
        let (engine, transfer) = vacuuming(Some(root.clone()));
        orphan_at(&engine, &recorded);

        engine.vacuum_attachments().await.expect("vacuum");

        assert_eq!(transfer.removed.lock().expect("lock").len(), 1);
        assert_eq!(state_of(&engine, "u1/p1/own.png"), None);
        assert!(outside.exists(), "{} must survive", recorded.display());
    }
}

#[tokio::test]
async fn the_vacuum_deletes_the_cached_bytes_under_the_root() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("sandbox");
    let cached = root.join("content").join("own-bytes");
    std::fs::create_dir_all(cached.parent().expect("parent")).expect("content dir");
    std::fs::write(&cached, b"png-bytes").expect("write");
    let (engine, _) = vacuuming(Some(root));
    orphan_at(&engine, &cached);

    engine.vacuum_attachments().await.expect("vacuum");

    assert!(!cached.exists());
}

#[tokio::test]
async fn a_client_without_an_attachment_root_deletes_no_local_file() {
    let dir = tempfile::tempdir().expect("tempdir");
    let cached = dir.path().join("own-bytes");
    std::fs::write(&cached, b"png-bytes").expect("write");
    let (engine, _) = vacuuming(None);
    orphan_at(&engine, &cached);

    engine.vacuum_attachments().await.expect("vacuum");

    assert_eq!(state_of(&engine, "u1/p1/own.png"), None);
    assert!(cached.exists());
}

// MARK: - Moved container

const IMPORT: &[u8] = b"png-bytes";

/// An engine whose database and attachment root both live under `support`, so a
/// test can move that directory the way an app container moves.
fn open_support(support: &Path, transfer: Arc<dyn Transfer>) -> SyncEngine {
    std::fs::create_dir_all(support).expect("support directory");
    let mut attachments = std::collections::BTreeMap::new();
    attachments.insert(
        "photo".to_string(),
        AttachmentSpec {
            storage_bucket: "media".into(),
            owner_column: "owner_id".into(),
        },
    );
    let mut params = Map::new();
    params.insert("owner_id".into(), json!("u1"));
    let mut tables = std::collections::BTreeMap::new();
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
    SyncEngine::new(
        LocalStore::open_path(support.join("local.sqlite")).expect("store"),
        EngineConfig {
            tables,
            schema_version: 1,
            default_limit: None,
            attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
            client_id: "c1".into(),
        },
        Arc::new(ScriptedRemote::new()),
        EngineDeps {
            now: Box::new(|| attachment_fixtures::NOW.into()),
            uuid: Box::new(|| "9b2c8f1e-3d4a-4c5b-8e6f-7a8b9c0d1e2f".into()),
            ..EngineDeps::default()
        },
    )
    .with_transfer(transfer)
    .with_attachment_root(support.join("attachments"))
}

fn attachment_root(support: &Path) -> PathBuf {
    support.join("attachments")
}

fn copy_tree(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).expect("copy destination");
    for entry in std::fs::read_dir(from).expect("read tree") {
        let entry = entry.expect("entry");
        let dest = to.join(entry.file_name());
        let kind = entry.file_type().expect("file type");
        if kind.is_dir() {
            copy_tree(&entry.path(), &dest);
        } else if kind.is_file() {
            std::fs::copy(entry.path(), dest).expect("copy file");
        }
    }
}

fn move_tree(from: &Path, to: &Path) {
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent).expect("destination parent");
    }
    std::fs::rename(from, to).expect("move container");
}

/// Import `IMPORT` from `picked` and return the queue reference and digest.
fn import_png(engine: &SyncEngine, picked: &Path) -> (String, String) {
    insert_row(engine, PK, OWNER);
    std::fs::write(picked, IMPORT).expect("write the picked file");
    let imported = engine
        .from_file(
            "todos",
            "photo",
            PK,
            picked.to_str().expect("utf-8 path"),
            Some("image/png"),
        )
        .expect("import");
    (imported.reference, imported.sha256)
}

fn content_file(root: &Path, sha: &str) -> PathBuf {
    root.join("content").join(sha)
}

fn download_file(root: &Path, sha: &str) -> PathBuf {
    root.join("downloads").join(sha)
}

async fn upload_queued(engine: &SyncEngine) -> usize {
    engine
        .drive_attachment_queue(Arc::new(FsAttachmentBytes), 10)
        .await
        .expect("drive")
}

fn queued_managed(
    reference: &str,
    direction: &str,
    local_path: &Path,
    sha: &str,
    state: AttachmentState,
) -> AttachmentEntry {
    AttachmentEntry {
        reference: reference.into(),
        upload_id: "upload-1".into(),
        table: "todos".into(),
        pk: PK.into(),
        column: "photo".into(),
        bucket: "media".into(),
        owner: OWNER.into(),
        sha256: Some(sha.into()),
        content_type: Some("image/png".into()),
        size: Some(i64::try_from(IMPORT.len()).expect("size")),
        local_path: Some(local_path.to_string_lossy().into_owned()),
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
        created_at: attachment_fixtures::NOW.into(),
        updated_at: attachment_fixtures::NOW.into(),
        error_code: None,
    }
}

/// Point the owner row at `reference` so a drive that fails open reaches the bytes.
fn carry(engine: &SyncEngine, reference: &str) {
    insert_row(engine, PK, OWNER);
    let mut columns = Map::new();
    columns.insert("photo".into(), json!(reference));
    engine
        .apply(LocalMutation {
            table: "todos".into(),
            pk: PK.into(),
            op: Op::Update,
            columns,
            transforms: None,
            precondition: None,
            batch_id: None,
            hlc: None,
            mutation_id: Some("m-photo".into()),
        })
        .expect("set the photo");
}

#[tokio::test]
async fn an_unchanged_root_resolves_and_uploads_an_import_without_a_network_read() {
    let dir = tempfile::tempdir().expect("tempdir");
    let support = dir.path().join("support");
    let transfer = Arc::new(FakeTransfer::new());
    let engine = open_support(&support, transfer.clone());
    let (reference, sha) = import_png(&engine, &dir.path().join("picked.png"));

    let resolved = engine
        .resolve_download(&reference)
        .await
        .expect("resolve")
        .expect("the bytes are local");

    let cached = content_file(&attachment_root(&support), &sha);
    assert_eq!(PathBuf::from(&resolved), cached);
    assert_eq!(std::fs::read(&cached).expect("read"), IMPORT);
    assert_eq!(state_of(&engine, &reference), Some(AttachmentState::Queued));
    assert!(transfer.downloaded.lock().expect("lock").is_empty());

    sign_in(&engine, "u1");
    assert_eq!(upload_queued(&engine).await, 1);
    assert_eq!(transfer.uploaded.lock().expect("lock").as_slice(), IMPORT);
    assert_eq!(state_of(&engine, &reference), Some(AttachmentState::Synced));
}

#[tokio::test]
async fn a_restart_after_the_container_moves_resolves_the_import_offline() {
    let dir = tempfile::tempdir().expect("tempdir");
    let old = dir.path().join("old-container");
    let transfer = Arc::new(FakeTransfer::new());
    let (reference, sha) = {
        let engine = open_support(&old, transfer.clone());
        let imported = import_png(&engine, &dir.path().join("picked.png"));
        let resolved = engine
            .resolve_download(&imported.0)
            .await
            .expect("resolve")
            .expect("present before the move");
        assert_eq!(
            PathBuf::from(resolved),
            content_file(&attachment_root(&old), &imported.1)
        );
        imported
    };
    let new = dir.path().join("new-container");
    move_tree(&old, &new);

    let engine = open_support(&new, transfer.clone());
    let resolved = engine
        .resolve_download(&reference)
        .await
        .expect("resolve")
        .expect("the moved bytes");

    let cached = content_file(&attachment_root(&new), &sha);
    assert_eq!(PathBuf::from(&resolved), cached);
    assert_eq!(std::fs::read(&cached).expect("read"), IMPORT);
    let row = engine
        .get_attachment(&reference)
        .expect("read")
        .expect("row");
    assert_eq!(row.state, AttachmentState::Queued);
    assert_eq!(row.attempts, 0);
    assert_eq!(row.tus_url, None);
    assert_eq!(row.chunk_offset, 0);
    assert_eq!(row.upload_id, "9b2c8f1e-3d4a-4c5b-8e6f-7a8b9c0d1e2f");
    assert_eq!(row.direction, "upload");
    assert!(row.error.is_none());
    assert!(!row.in_flight);
    assert!(transfer.downloaded.lock().expect("lock").is_empty());
    assert!(transfer.uploaded.lock().expect("lock").is_empty());
}

#[tokio::test]
async fn a_queued_upload_sends_the_same_bytes_after_the_container_moves() {
    let dir = tempfile::tempdir().expect("tempdir");
    let old = dir.path().join("old-container");
    let reference = {
        let engine = open_support(&old, Arc::new(FakeTransfer::new()));
        import_png(&engine, &dir.path().join("picked.png")).0
    };
    let new = dir.path().join("new-container");
    move_tree(&old, &new);

    let transfer = Arc::new(FakeTransfer::new());
    let engine = open_support(&new, transfer.clone());
    sign_in(&engine, "u1");
    assert_eq!(upload_queued(&engine).await, 1);
    assert_eq!(transfer.uploaded.lock().expect("lock").as_slice(), IMPORT);
    assert!(transfer.downloaded.lock().expect("lock").is_empty());
    assert_eq!(state_of(&engine, &reference), Some(AttachmentState::Synced));
}

#[tokio::test]
async fn a_download_is_recovered_from_the_current_root_after_the_container_moves() {
    let dir = tempfile::tempdir().expect("tempdir");
    let old = dir.path().join("old-container");
    let sha = sha256_hex(PAYLOAD);
    let reference = "u2/p9/peer.png";
    {
        let engine = open_support(&old, Arc::new(FakeTransfer::new()));
        let cached = download_file(&attachment_root(&old), &sha);
        std::fs::create_dir_all(cached.parent().expect("parent")).expect("downloads");
        std::fs::write(&cached, PAYLOAD).expect("write");
        engine
            .put_attachment(&queued_managed(
                reference,
                "download",
                &cached,
                &sha,
                AttachmentState::Queued,
            ))
            .expect("queue the download");
    }
    let new = dir.path().join("new-container");
    move_tree(&old, &new);

    let transfer = Arc::new(FakeTransfer::new());
    let engine = open_support(&new, transfer.clone());
    sign_in(&engine, "u1");
    let resolved = engine
        .resolve_download(reference)
        .await
        .expect("resolve")
        .expect("the moved download");

    assert_eq!(
        PathBuf::from(&resolved),
        download_file(&attachment_root(&new), &sha)
    );
    assert_eq!(std::fs::read(&resolved).expect("read"), PAYLOAD);
    let row = engine
        .get_attachment(reference)
        .expect("read")
        .expect("row");
    assert_eq!(row.state, AttachmentState::Queued);
    assert_eq!(row.attempts, 0);
    assert_eq!(row.direction, "download");
    assert!(row.tus_url.is_none());
    assert!(transfer.downloaded.lock().expect("lock").is_empty());
}

/// Reports the same resumable offset forever, so one drive persists the session
/// instead of finishing the upload.
struct StuckUpload;

#[async_trait]
impl Transfer for StuckUpload {
    fn supports_resumable(&self) -> bool {
        true
    }

    fn single_shot_max_bytes(&self) -> u64 {
        4
    }

    async fn upload_single_shot(
        &self,
        _target: &UploadTarget,
        _bytes: &[u8],
    ) -> Result<(), TransferError> {
        Ok(())
    }

    async fn create_session(
        &self,
        _target: &UploadTarget,
        _size: u64,
    ) -> Result<String, TransferError> {
        Ok("tus://media/resume".into())
    }

    async fn upload_resumable(
        &self,
        _target: &UploadTarget,
        _bytes: &[u8],
        _url: &str,
        _held: Option<u64>,
    ) -> Result<(), TransferError> {
        Err(TransferError::Interrupted { offset: 4 })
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
        Ok(())
    }

    async fn remove(&self, _target: &ObjectTarget) -> Result<(), TransferError> {
        Ok(())
    }
}

#[tokio::test]
async fn a_resumable_session_survives_a_move_whose_bytes_no_longer_match() {
    let dir = tempfile::tempdir().expect("tempdir");
    let old = dir.path().join("old-container");
    let (reference, sha) = {
        let engine = open_support(&old, Arc::new(StuckUpload));
        let imported = import_png(&engine, &dir.path().join("picked.png"));
        sign_in(&engine, "u1");
        assert_eq!(upload_queued(&engine).await, 0);
        imported
    };
    let before = {
        let engine = open_support(&old, Arc::new(FakeTransfer::new()));
        engine
            .get_attachment(&reference)
            .expect("read")
            .expect("interrupted row")
    };
    assert_eq!(before.state, AttachmentState::Failed);
    assert_eq!(before.attempts, 1);
    assert_eq!(before.chunk_offset, 4);
    assert!(before.tus_url.is_some());

    let new = dir.path().join("new-container");
    copy_tree(&old, &new);
    std::fs::write(
        content_file(&attachment_root(&new), &sha),
        b"not-the-import",
    )
    .expect("corrupt");
    // The old root still holds the original bytes. Reading it would upload them.
    assert_eq!(
        std::fs::read(content_file(&attachment_root(&old), &sha)).expect("old bytes"),
        IMPORT
    );

    let again = Arc::new(FakeTransfer::new());
    let engine = open_support(&new, again.clone());
    sign_in(&engine, "u1");
    let resolved = engine.resolve_download(&reference).await.expect("resolve");
    assert!(resolved.is_none());
    assert_eq!(upload_queued(&engine).await, 0);
    let after = engine
        .get_attachment(&reference)
        .expect("read")
        .expect("row");
    assert_eq!(after, before);
    assert!(again.uploaded.lock().expect("lock").is_empty());
    assert!(again.downloaded.lock().expect("lock").is_empty());
    assert_eq!(
        std::fs::read(content_file(&attachment_root(&old), &sha)).expect("old bytes"),
        IMPORT
    );
}

#[tokio::test]
async fn missing_bytes_after_a_move_leave_the_queued_upload_intact() {
    let dir = tempfile::tempdir().expect("tempdir");
    let old = dir.path().join("old-container");
    let (reference, sha) = {
        let engine = open_support(&old, Arc::new(FakeTransfer::new()));
        import_png(&engine, &dir.path().join("picked.png"))
    };
    let new = dir.path().join("new-container");
    move_tree(&old, &new);
    std::fs::remove_file(content_file(&attachment_root(&new), &sha)).expect("remove bytes");

    let transfer = Arc::new(FakeTransfer::new());
    let engine = open_support(&new, transfer.clone());
    let before = engine
        .get_attachment(&reference)
        .expect("read")
        .expect("row");
    sign_in(&engine, "u1");
    assert!(
        engine
            .resolve_download(&reference)
            .await
            .expect("resolve")
            .is_none()
    );
    assert_eq!(upload_queued(&engine).await, 0);
    let after = engine
        .get_attachment(&reference)
        .expect("read")
        .expect("row");
    assert_eq!(after, before);
    assert_eq!(after.state, AttachmentState::Queued);
    assert!(transfer.uploaded.lock().expect("lock").is_empty());
    assert!(transfer.downloaded.lock().expect("lock").is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn a_symlink_in_the_current_root_is_not_followed() {
    let dir = tempfile::tempdir().expect("tempdir");
    let old = dir.path().join("old-container");
    let sha = sha256_hex(IMPORT);
    let reference = format!("{OWNER}/{PK}/upload.png");
    {
        let engine = open_support(&old, Arc::new(FakeTransfer::new()));
        carry(&engine, &reference);
        let cached = content_file(&attachment_root(&old), &sha);
        std::fs::create_dir_all(cached.parent().expect("parent")).expect("content");
        std::fs::write(&cached, IMPORT).expect("write");
        engine
            .put_attachment(&queued_managed(
                &reference,
                "upload",
                &cached,
                &sha,
                AttachmentState::Queued,
            ))
            .expect("queue");
    }
    let new = dir.path().join("new-container");
    move_tree(&old, &new);
    let outside = dir.path().join("outside.bin");
    std::fs::write(&outside, IMPORT).expect("outside bytes");
    let cached = content_file(&attachment_root(&new), &sha);
    std::fs::remove_file(&cached).expect("remove the real file");
    std::os::unix::fs::symlink(&outside, &cached).expect("symlink");

    let transfer = Arc::new(FakeTransfer::new());
    let engine = open_support(&new, transfer.clone());
    let before = engine
        .get_attachment(&reference)
        .expect("read")
        .expect("row");
    sign_in(&engine, "u1");
    assert!(
        engine
            .resolve_download(&reference)
            .await
            .expect("resolve")
            .is_none()
    );
    assert_eq!(upload_queued(&engine).await, 0);
    assert_eq!(
        engine
            .get_attachment(&reference)
            .expect("read")
            .expect("row"),
        before
    );
    assert_eq!(std::fs::read(&outside).expect("outside"), IMPORT);
    assert!(
        cached
            .symlink_metadata()
            .expect("link")
            .file_type()
            .is_symlink()
    );
    assert!(transfer.uploaded.lock().expect("lock").is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn a_symlinked_content_directory_is_neither_read_nor_deleted() {
    let dir = tempfile::tempdir().expect("tempdir");
    let support = dir.path().join("support");
    let root = attachment_root(&support);
    std::fs::create_dir_all(&root).expect("root");
    let sha = sha256_hex(IMPORT);
    let outside = dir.path().join("outside-content");
    std::fs::create_dir_all(&outside).expect("outside");
    let outside_file = outside.join(&sha);
    std::fs::write(&outside_file, IMPORT).expect("outside bytes");
    std::os::unix::fs::symlink(&outside, root.join("content")).expect("link content");

    let reference = format!("u1/{PK}/upload.png");
    let stored = root.join("content").join(&sha);
    let transfer = Arc::new(FakeTransfer::new());
    let engine = open_support(&support, transfer.clone());
    carry(&engine, &reference);
    engine
        .put_attachment(&queued_managed(
            &reference,
            "upload",
            &stored,
            &sha,
            AttachmentState::Queued,
        ))
        .expect("queue");
    let before = engine
        .get_attachment(&reference)
        .expect("read")
        .expect("row");
    sign_in(&engine, "u1");

    assert!(
        engine
            .resolve_download(&reference)
            .await
            .expect("resolve")
            .is_none()
    );
    assert_eq!(upload_queued(&engine).await, 0);
    assert_eq!(
        engine
            .get_attachment(&reference)
            .expect("read")
            .expect("row"),
        before
    );
    assert!(transfer.uploaded.lock().expect("lock").is_empty());
    assert_eq!(std::fs::read(&outside_file).expect("outside"), IMPORT);

    engine.orphan_attachment(&reference).expect("orphan");
    engine.vacuum_attachments().await.expect("vacuum");
    assert_eq!(std::fs::read(&outside_file).expect("outside"), IMPORT);
    assert!(
        root.join("content")
            .symlink_metadata()
            .expect("link")
            .file_type()
            .is_symlink()
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_symlinked_downloads_directory_is_neither_read_nor_deleted() {
    let dir = tempfile::tempdir().expect("tempdir");
    let support = dir.path().join("support");
    let root = attachment_root(&support);
    std::fs::create_dir_all(&root).expect("root");
    let sha = sha256_hex(PAYLOAD);
    let outside = dir.path().join("outside-downloads");
    std::fs::create_dir_all(&outside).expect("outside");
    let outside_file = outside.join(&sha);
    std::fs::write(&outside_file, PAYLOAD).expect("outside bytes");
    std::os::unix::fs::symlink(&outside, root.join("downloads")).expect("link downloads");

    let reference = format!("u1/{PK}/peer.png");
    let stored = dir
        .path()
        .join("old-container")
        .join("attachments")
        .join("downloads")
        .join(&sha);
    let transfer = Arc::new(FakeTransfer::new());
    let engine = open_support(&support, transfer.clone());
    engine
        .put_attachment(&queued_managed(
            &reference,
            "download",
            &stored,
            &sha,
            AttachmentState::Queued,
        ))
        .expect("queue");
    let before = engine
        .get_attachment(&reference)
        .expect("read")
        .expect("row");
    sign_in(&engine, "u1");

    assert!(
        engine
            .resolve_download(&reference)
            .await
            .expect("resolve")
            .is_none()
    );
    assert!(transfer.downloaded.lock().expect("lock").is_empty());
    assert_eq!(
        engine
            .get_attachment(&reference)
            .expect("read")
            .expect("row"),
        before
    );
    assert_eq!(std::fs::read(&outside_file).expect("outside"), PAYLOAD);

    engine.orphan_attachment(&reference).expect("orphan");
    engine.vacuum_attachments().await.expect("vacuum");
    assert_eq!(std::fs::read(&outside_file).expect("outside"), PAYLOAD);
    assert!(
        root.join("downloads")
            .symlink_metadata()
            .expect("link")
            .file_type()
            .is_symlink()
    );
}

#[tokio::test]
async fn a_stored_path_that_escapes_is_not_opened() {
    let dir = tempfile::tempdir().expect("tempdir");
    let support = dir.path().join("support");
    let sha = sha256_hex(IMPORT);
    let reference = format!("{OWNER}/{PK}/upload.png");
    let root = attachment_root(&support);
    // `root/content/../../outside/...` is `support/outside/...` once the OS resolves `..`.
    let canary = support.join("outside").join("content").join(&sha);
    std::fs::create_dir_all(canary.parent().expect("parent")).expect("canary dir");
    std::fs::write(&canary, IMPORT).expect("canary");
    let stored = root
        .join("content")
        .join("..")
        .join("..")
        .join("outside")
        .join("content")
        .join(&sha);

    let transfer = Arc::new(FakeTransfer::new());
    let engine = open_support(&support, transfer.clone());
    carry(&engine, &reference);
    engine
        .put_attachment(&queued_managed(
            &reference,
            "upload",
            &stored,
            &sha,
            AttachmentState::Queued,
        ))
        .expect("queue");
    let before = engine
        .get_attachment(&reference)
        .expect("read")
        .expect("row");
    sign_in(&engine, "u1");

    assert!(
        engine
            .resolve_download(&reference)
            .await
            .expect("resolve")
            .is_none()
    );
    assert_eq!(upload_queued(&engine).await, 0);
    assert_eq!(
        engine
            .get_attachment(&reference)
            .expect("read")
            .expect("row"),
        before
    );
    assert_eq!(std::fs::read(&canary).expect("canary"), IMPORT);
    assert!(!content_file(&root, &sha).exists());
    assert!(transfer.uploaded.lock().expect("lock").is_empty());
}

#[tokio::test]
async fn the_old_root_is_left_in_place_when_the_new_root_has_the_bytes() {
    let dir = tempfile::tempdir().expect("tempdir");
    let old = dir.path().join("old-container");
    let (reference, sha) = {
        let engine = open_support(&old, Arc::new(FakeTransfer::new()));
        import_png(&engine, &dir.path().join("picked.png"))
    };
    let new = dir.path().join("new-container");
    copy_tree(&old, &new);
    std::fs::write(
        content_file(&attachment_root(&old), &sha),
        b"stale-old-root",
    )
    .expect("tamper");

    let transfer = Arc::new(FakeTransfer::new());
    let engine = open_support(&new, transfer.clone());
    sign_in(&engine, "u1");
    let resolved = engine
        .resolve_download(&reference)
        .await
        .expect("resolve")
        .expect("current root");

    assert_eq!(
        PathBuf::from(&resolved),
        content_file(&attachment_root(&new), &sha)
    );
    assert_eq!(std::fs::read(&resolved).expect("read"), IMPORT);
    assert_eq!(
        std::fs::read(content_file(&attachment_root(&old), &sha)).expect("old"),
        b"stale-old-root"
    );
    assert!(transfer.downloaded.lock().expect("lock").is_empty());
}

#[tokio::test]
async fn the_vacuum_removes_the_relocated_file_and_not_the_old_root() {
    let dir = tempfile::tempdir().expect("tempdir");
    let old = dir.path().join("old-container");
    let sha = sha256_hex(IMPORT);
    let reference = "u1/p1/own.png";
    {
        let engine = open_support(&old, Arc::new(FakeTransfer::new()));
        let cached = content_file(&attachment_root(&old), &sha);
        std::fs::create_dir_all(cached.parent().expect("parent")).expect("content");
        std::fs::write(&cached, IMPORT).expect("write");
        engine
            .put_attachment(&queued_managed(
                reference,
                "upload",
                &cached,
                &sha,
                AttachmentState::Orphaned,
            ))
            .expect("orphan");
    }
    let new = dir.path().join("new-container");
    copy_tree(&old, &new);

    let engine = open_support(&new, Arc::new(FakeTransfer::new()));
    sign_in(&engine, "u1");
    engine.vacuum_attachments().await.expect("vacuum");

    assert!(!content_file(&attachment_root(&new), &sha).exists());
    assert_eq!(
        std::fs::read(content_file(&attachment_root(&old), &sha)).expect("old"),
        IMPORT
    );
    assert_eq!(state_of(&engine, reference), None);
}

#[tokio::test]
async fn the_vacuum_keeps_a_relocated_file_a_live_row_still_names() {
    let dir = tempfile::tempdir().expect("tempdir");
    let new_root = dir.path().join("current").join("attachments");
    let sha = sha256_hex(IMPORT);
    let cached = content_file(&new_root, &sha);
    std::fs::create_dir_all(cached.parent().expect("parent")).expect("content");
    std::fs::write(&cached, IMPORT).expect("write");
    let orphan_path = dir
        .path()
        .join("previous")
        .join("attachments")
        .join("content")
        .join(&sha);
    let live_path = dir
        .path()
        .join("older")
        .join("attachments")
        .join("content")
        .join(&sha);

    let engine = open_support(&dir.path().join("current"), Arc::new(FakeTransfer::new()));
    engine
        .put_attachment(&queued_managed(
            "u1/p1/live.png",
            "upload",
            &live_path,
            &sha,
            AttachmentState::Queued,
        ))
        .expect("live");
    engine
        .put_attachment(&queued_managed(
            "u1/p1/own.png",
            "upload",
            &orphan_path,
            &sha,
            AttachmentState::Orphaned,
        ))
        .expect("orphan");
    sign_in(&engine, "u1");
    engine.vacuum_attachments().await.expect("vacuum");

    assert_eq!(std::fs::read(&cached).expect("shared bytes"), IMPORT);
    assert_eq!(
        state_of(&engine, "u1/p1/live.png"),
        Some(AttachmentState::Queued)
    );
    assert_eq!(state_of(&engine, "u1/p1/own.png"), None);
}

#[tokio::test]
async fn changed_bytes_under_the_original_digest_are_not_returned_or_confirmed() {
    let dir = tempfile::tempdir().unwrap();
    let transfer = Arc::new(FakeTransfer::new());
    let engine = open_support(dir.path(), transfer.clone());
    let (reference, digest) = import_png(&engine, &dir.path().join("picked.png"));
    let cached = content_file(&attachment_root(dir.path()), &digest);
    std::fs::write(&cached, b"bad-bytes").unwrap();
    assert_eq!(engine.resolve_download(&reference).await.unwrap(), None);
    sign_in(&engine, "u1");
    assert_eq!(upload_queued(&engine).await, 0);
    assert!(transfer.uploaded.lock().unwrap().is_empty());
    assert!(transfer.confirmed.lock().unwrap().is_empty());
    assert_eq!(
        engine.get_attachment(&reference).unwrap().unwrap().attempts,
        0
    );
    std::fs::write(&cached, IMPORT).unwrap();
    assert_eq!(upload_queued(&engine).await, 1);
    assert_eq!(transfer.uploaded.lock().unwrap().as_slice(), IMPORT);
}

#[tokio::test]
async fn a_download_adapter_cannot_publish_bytes_that_disagree_with_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let transfer = Arc::new(PeerStorage::new(Some(sha256_hex(b"different"))));
    let reference = "u2/p9/drawing.bin";
    let engine = with_peer_ref(dir.path(), transfer, reference).await;
    assert_eq!(engine.resolve_download(reference).await.unwrap(), None);
    let entry = engine.get_attachment(reference).unwrap().unwrap();
    assert_eq!(entry.state, AttachmentState::Failed);
    assert_eq!(
        entry.error_code.as_deref(),
        Some("ATTACHMENT_HASH_MISMATCH")
    );
    assert!(entry.local_path.is_none());
}

#[test]
fn importing_a_file_does_not_adopt_damaged_content_with_the_same_name() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, picked) = importer(dir.path());
    insert_row(&engine, PK, OWNER);
    let cached = content_file(&dir.path().join("sandbox"), &sha256_hex(IMPORT));
    std::fs::create_dir_all(cached.parent().unwrap()).unwrap();
    std::fs::write(&cached, b"bad-bytes").unwrap();
    assert!(import(&engine, PK, &picked).is_err());
    assert_eq!(std::fs::read(cached).unwrap(), b"bad-bytes");
    assert_eq!(
        engine.pending_attachments("upload").unwrap(),
        Vec::<kizunasync_store::AttachmentEntry>::new()
    );
}

// MARK: - What the vacuum keeps

/// The contents the managed files of the generated rows are named after.
const CACHED: [&[u8]; 3] = [b"first cached", b"second cached", b"third cached"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Copy {
    None,
    Intact,
    Damaged,
}

#[derive(Debug, Clone, Copy)]
enum Cached {
    /// `content/<digest>` or `downloads/<digest>`, under the current root or an
    /// older one, with the copy the current root holds of an older path.
    Managed {
        older: bool,
        downloads: bool,
        digest: usize,
        moved: Copy,
    },
    Host(usize),
    Outside,
    DotDot,
    NoFile,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Hash {
    Right,
    Another,
    None,
}

#[derive(Debug, Clone, Copy)]
struct Naming {
    state: AttachmentState,
    cached: Cached,
    hash: Hash,
    damaged: bool,
}

/// Where a row's path lies, and the digest index its bytes are written from.
fn naming_path(temp: &Path, index: usize, naming: &Naming) -> (PathBuf, usize) {
    let root = temp.join("root");
    match naming.cached {
        Cached::Managed {
            older,
            downloads,
            digest,
            ..
        } => {
            let under = if older { temp.join("older") } else { root };
            let file = if downloads {
                download_file
            } else {
                content_file
            };
            (file(&under, &sha256_hex(CACHED[digest])), digest)
        }
        Cached::Host(number) => (root.join(format!("host-{number}.bin")), number),
        Cached::Outside => (temp.join(format!("outside-{}.bin", index % 3)), index % 3),
        Cached::DotDot => (root.join("..").join("outside.bin"), 0),
        Cached::NoFile => (root.join(format!("absent-{index}.bin")), 0),
    }
}

/// The file at the current root a managed path stands for.
fn current_copy(temp: &Path, naming: &Naming) -> Option<PathBuf> {
    let Cached::Managed {
        downloads, digest, ..
    } = naming.cached
    else {
        return None;
    };
    let file = if downloads {
        download_file
    } else {
        content_file
    };
    Some(file(&temp.join("root"), &sha256_hex(CACHED[digest])))
}

fn write_named_files(temp: &Path, rows: &[Naming]) {
    let mut files = std::collections::BTreeMap::new();
    for (index, naming) in rows.iter().enumerate() {
        let (path, digest) = naming_path(temp, index, naming);
        if !matches!(naming.cached, Cached::NoFile) {
            *files.entry(path).or_insert((digest, false)) = (digest, naming.damaged);
        }
        if let Cached::Managed {
            older: true, moved, ..
        } = naming.cached
            && moved != Copy::None
        {
            let current = current_copy(temp, naming).expect("managed");
            files
                .entry(current)
                .or_insert((digest, moved == Copy::Damaged));
        }
    }
    std::fs::create_dir_all(temp.join("root")).expect("root");
    for (path, (digest, damaged)) in files {
        std::fs::create_dir_all(path.parent().expect("parent")).expect("directory");
        let bytes: &[u8] = if damaged { b"damaged" } else { CACHED[digest] };
        std::fs::write(path, bytes).expect("write");
    }
}

fn every_file(directory: &Path, into: &mut std::collections::BTreeMap<PathBuf, Vec<u8>>) {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return;
    };
    for entry in entries {
        let path = entry.expect("entry").path();
        if path.symlink_metadata().expect("metadata").is_dir() {
            every_file(&path, into);
        } else {
            into.insert(path.clone(), std::fs::read(&path).unwrap_or_default());
        }
    }
}

fn every_directory(directory: &Path, into: &mut std::collections::BTreeSet<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return;
    };
    for entry in entries {
        let path = entry.expect("entry").path();
        if path.symlink_metadata().expect("metadata").is_dir() {
            every_directory(&path, into);
            into.insert(path);
        }
    }
}

async fn vacuum_keeps(rows: &[Naming]) -> TestCaseResult {
    let dir = tempfile::tempdir()?;
    let temp = dir.path();
    let root = temp.join("root");
    write_named_files(temp, rows);
    let (engine, _) = vacuuming(Some(root.clone()));
    for (index, naming) in rows.iter().enumerate() {
        let (path, digest) = naming_path(temp, index, naming);
        let sha = match naming.hash {
            Hash::Right => Some(sha256_hex(CACHED[digest])),
            Hash::Another => Some(sha256_hex(CACHED[(digest + 1) % 3])),
            Hash::None => None,
        };
        let reference = format!("u1/p{index}/f.bin");
        let mut entry = queued_managed(&reference, "upload", &path, "", naming.state);
        entry.sha256 = sha;
        engine.put_attachment(&entry)?;
    }
    let mut before = std::collections::BTreeMap::new();
    every_file(temp, &mut before);

    let live = |naming: &Naming| {
        !matches!(
            naming.state,
            AttachmentState::Orphaned | AttachmentState::Evicted
        )
    };
    let mut kept = Vec::new();
    let mut gone = Vec::new();
    for (index, naming) in rows.iter().enumerate() {
        if live(naming) {
            kept.push(match current_copy(temp, naming) {
                Some(current) => current,
                None => naming_path(temp, index, naming).0.components().collect(),
            });
        }
    }
    for (path, bytes) in &before {
        let older_or_outside = !path.starts_with(&root);
        let managed = path
            .parent()
            .is_some_and(|parent| parent.ends_with("content") || parent.ends_with("downloads"));
        let damaged = managed && bytes == b"damaged";
        if older_or_outside || damaged {
            kept.push(path.clone());
        }
        let naming: Vec<&Naming> = rows
            .iter()
            .filter(|naming| current_copy(temp, naming).as_ref() == Some(path))
            .collect();
        if !damaged
            && !naming.is_empty()
            && naming
                .iter()
                .all(|naming| !live(naming) && naming.hash == Hash::Right)
        {
            gone.push(path.clone());
        }
    }

    engine.vacuum_attachments().await?;

    let mut after = std::collections::BTreeMap::new();
    every_file(temp, &mut after);
    for path in kept {
        // A `..` path resolves to the file the walk lists without it.
        let path = if path.ends_with("outside.bin") {
            temp.join("outside.bin")
        } else {
            path
        };
        prop_assert_eq!(after.get(&path), before.get(&path), "kept: {:?}", path);
    }
    for path in gone {
        prop_assert!(!after.contains_key(&path), "stays: {:?}", path);
    }
    Ok(())
}

fn naming() -> impl Strategy<Value = Naming> {
    let state = prop::sample::select(vec![
        AttachmentState::Synced,
        AttachmentState::Queued,
        AttachmentState::Failed,
        AttachmentState::Orphaned,
        AttachmentState::Orphaned,
        AttachmentState::Evicted,
    ]);
    let copy = prop::sample::select(vec![Copy::None, Copy::Intact, Copy::Intact, Copy::Damaged]);
    let cached = prop_oneof![
        6 => (any::<bool>(), any::<bool>(), 0_usize..3, copy).prop_map(
            |(older, downloads, digest, moved)| Cached::Managed {
                older,
                downloads,
                digest,
                moved,
            }
        ),
        1 => (0_usize..3).prop_map(Cached::Host),
        1 => Just(Cached::Outside),
        1 => Just(Cached::DotDot),
        1 => Just(Cached::NoFile),
    ];
    let hash = prop_oneof![
        4 => Just(Hash::Right),
        1 => Just(Hash::Another),
        1 => Just(Hash::None),
    ];
    (state, cached, hash, prop::bool::weighted(0.2)).prop_map(|(state, cached, hash, damaged)| {
        Naming {
            state,
            cached,
            hash,
            damaged,
        }
    })
}

#[test]
fn the_vacuum_keeps_every_live_and_every_outside_file() {
    let content = |older, moved| Cached::Managed {
        older,
        downloads: false,
        digest: 0,
        moved,
    };
    let row = |state, cached| Naming {
        state,
        cached,
        hash: Hash::Right,
        damaged: false,
    };
    let orphaned = |cached| row(AttachmentState::Orphaned, cached);
    let queued = |cached| row(AttachmentState::Queued, cached);
    let here = content(false, Copy::None);
    let moved = content(true, Copy::Intact);
    check_cases(
        64,
        vec![
            vec![orphaned(here), queued(here)],
            vec![orphaned(here), queued(moved)],
            vec![queued(here), orphaned(content(true, Copy::None))],
            vec![orphaned(here), orphaned(here)],
            vec![orphaned(here), orphaned(moved)],
            vec![Naming {
                damaged: true,
                ..orphaned(here)
            }],
            vec![orphaned(content(true, Copy::Damaged))],
            vec![orphaned(Cached::Outside), orphaned(Cached::DotDot)],
        ],
        &prop::collection::vec(naming(), 1..=8),
        |rows| drive(vacuum_keeps(&rows)),
    );
}

// MARK: - What a download publishes

/// What a download leaves at the path it is handed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Delivery {
    Whole,
    Prefix,
    Longer,
    Flipped,
    Nothing,
    Deleted,
    Linked,
    Other,
}

impl Delivery {
    /// The bytes left in a regular file, `None` when none is left.
    fn left(self, payload: &[u8]) -> Option<Vec<u8>> {
        let mut bytes = payload.to_vec();
        match self {
            Self::Whole => {}
            Self::Prefix => bytes.truncate(payload.len() / 2),
            Self::Longer => bytes.push(0),
            Self::Flipped => match bytes.first_mut() {
                Some(first) => *first ^= 1,
                None => bytes.push(1),
            },
            Self::Nothing => bytes.clear(),
            Self::Other => bytes.insert(0, b'!'),
            Self::Deleted | Self::Linked => return None,
        }
        Some(bytes)
    }
}

/// Answers the metadata lookup and the download as scripted.
struct ScriptedDownload {
    metadata: Result<Option<ObjectMetadata>, TransferError>,
    delivery: Delivery,
    answer: Result<(), TransferError>,
    payload: Vec<u8>,
    /// Holds the payload, for a link to stand in for the download.
    elsewhere: PathBuf,
    lookups: std::sync::atomic::AtomicUsize,
    downloads: std::sync::atomic::AtomicUsize,
}

impl ScriptedDownload {
    fn new(payload: &[u8], delivery: Delivery, elsewhere: PathBuf) -> Self {
        Self {
            metadata: Ok(Some(described(sha256_hex(payload)))),
            delivery,
            answer: Ok(()),
            payload: payload.to_vec(),
            elsewhere,
            lookups: std::sync::atomic::AtomicUsize::new(0),
            downloads: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    fn calls(&self) -> (usize, usize) {
        let ordering = std::sync::atomic::Ordering::SeqCst;
        (self.lookups.load(ordering), self.downloads.load(ordering))
    }
}

#[async_trait]
impl Transfer for ScriptedDownload {
    fn supports_resumable(&self) -> bool {
        false
    }

    async fn upload_single_shot(
        &self,
        _target: &UploadTarget,
        _bytes: &[u8],
    ) -> Result<(), TransferError> {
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

    async fn metadata(
        &self,
        _target: &ObjectTarget,
    ) -> Result<Option<ObjectMetadata>, TransferError> {
        self.lookups
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.metadata.clone()
    }

    async fn download(
        &self,
        _target: &ObjectTarget,
        to_local_path: &str,
        _sha256: Option<&str>,
    ) -> Result<(), TransferError> {
        self.downloads
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        match self.delivery.left(&self.payload) {
            Some(_) if self.delivery == Delivery::Nothing => {}
            Some(bytes) => std::fs::write(to_local_path, bytes).expect("write the download"),
            None => std::fs::remove_file(to_local_path).expect("drop the staged file"),
        }
        #[cfg(unix)]
        if self.delivery == Delivery::Linked {
            std::os::unix::fs::symlink(&self.elsewhere, to_local_path).expect("link");
        }
        self.answer.clone()
    }

    async fn remove(&self, _target: &ObjectTarget) -> Result<(), TransferError> {
        Ok(())
    }
}

const PEER_REFERENCE: &str = "u2/p9/peer.png";

/// A signed-in engine over `root` holding one queued download of `reference`,
/// whose row keeps `kept` as its digest.
fn downloading(
    root: &Path,
    storage: Arc<ScriptedDownload>,
    reference: &str,
    kept: Option<&str>,
) -> Result<SyncEngine, EngineError> {
    let engine = engine(Setup {
        remote: Arc::new(ScriptedRemote::new()),
        transfer: storage,
        root: Some(root.to_path_buf()),
        attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
    });
    sign_in(&engine, "u1");
    let mut entry = queued_managed(reference, "download", root, "", AttachmentState::Queued);
    entry.local_path = None;
    entry.sha256 = kept.map(str::to_owned);
    engine.put_attachment(&entry)?;
    Ok(engine)
}

/// The names of the entries of `root/downloads`.
fn downloaded_names(root: &Path) -> Vec<String> {
    std::fs::read_dir(root.join("downloads"))
        .into_iter()
        .flatten()
        .map(|entry| {
            entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Before {
    Absent,
    Right,
    Damaged,
}

async fn published_matches(
    payload: &[u8],
    delivery: Delivery,
    answer: Result<(), TransferError>,
    before: Before,
) -> TestCaseResult {
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("sandbox");
    let hash = sha256_hex(payload);
    let published = download_file(&root, &hash);
    std::fs::create_dir_all(root.join("downloads"))?;
    let held: Option<&[u8]> = match before {
        Before::Absent => None,
        Before::Right => Some(payload),
        Before::Damaged => Some(b"damaged"),
    };
    if let Some(held) = held {
        std::fs::write(&published, held)?;
    }
    let elsewhere = dir.path().join("elsewhere.bin");
    std::fs::write(&elsewhere, payload)?;
    let mut storage = ScriptedDownload::new(payload, delivery, elsewhere);
    let right = answer.is_ok() && delivery.left(payload).as_deref() == Some(payload);
    storage.answer = answer;
    let engine = downloading(&root, Arc::new(storage), PEER_REFERENCE, None)?;

    let resolved = engine.resolve_download(PEER_REFERENCE).await?;

    prop_assert_eq!(
        resolved.map(PathBuf::from),
        right.then(|| published.clone())
    );
    prop_assert_eq!(
        state_of(&engine, PEER_REFERENCE) == Some(AttachmentState::Synced),
        right
    );
    let expected = if right { Some(payload) } else { held };
    let now = std::fs::read(&published).ok();
    prop_assert_eq!(now.as_deref(), expected);
    let names: Vec<String> = expected.iter().map(|_| hash.clone()).collect();
    prop_assert_eq!(downloaded_names(&root), names);
    Ok(())
}

#[cfg(unix)]
#[test]
fn a_published_download_always_matches_its_name() {
    let delivery = prop::sample::select(vec![
        Delivery::Whole,
        Delivery::Whole,
        Delivery::Prefix,
        Delivery::Longer,
        Delivery::Flipped,
        Delivery::Nothing,
        Delivery::Deleted,
        Delivery::Linked,
    ]);
    let interrupted = TransferError::Interrupted { offset: 1 };
    let failed = TransferError::Http {
        status: 500,
        detail: "unavailable".into(),
    };
    let answer = prop_oneof![
        3 => Just(Ok(())),
        1 => Just(Err(interrupted)),
        1 => Just(Err(failed)),
    ];
    let before = prop::sample::select(vec![Before::Absent, Before::Right, Before::Damaged]);
    let mut pinned = Vec::new();
    for payload in [Vec::new(), vec![3_u8; 9_000]] {
        for delivery in [Delivery::Whole, Delivery::Prefix, Delivery::Linked] {
            pinned.push((payload.clone(), delivery, Ok(()), Before::Damaged));
        }
    }
    check_cases(
        96,
        pinned,
        &(
            prop::collection::vec(any::<u8>(), 0..=300),
            delivery,
            answer,
            before,
        ),
        |(payload, delivery, answer, before)| {
            drive(published_matches(&payload, delivery, answer, before))
        },
    );
}

// MARK: - Where a peer's download lands

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReferenceShape {
    WellFormed,
    Absolute,
    DotDot,
    Spaces,
    Unicode,
    NoSlash,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Digest {
    None,
    Right,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Lookup {
    Right,
    Other,
    Malformed,
    None,
    Refused(u16),
    Network,
}

#[derive(Debug, Clone)]
struct Landing {
    shape: ReferenceShape,
    payload: Vec<u8>,
    kept: Digest,
    lookup: Lookup,
    /// `None` is a transfer that fails.
    delivery: Option<Delivery>,
}

async fn lands_at_its_hash(case: &Landing) -> TestCaseResult {
    let dir = tempfile::tempdir()?;
    let temp = dir.path();
    let root = temp.join("one").join("root");
    let reference = match case.shape {
        ReferenceShape::WellFormed => PEER_REFERENCE.to_string(),
        ReferenceShape::Absolute => temp.join("absolute.png").to_string_lossy().into_owned(),
        ReferenceShape::DotDot => "../../escaped.png".into(),
        ReferenceShape::Spaces => "u2/p9/my holiday photo.png".into(),
        ReferenceShape::Unicode => "u2/p9/фото-é.png".into(),
        ReferenceShape::NoSlash => "peer".into(),
    };
    let right = sha256_hex(&case.payload);
    let other_bytes = Delivery::Other.left(&case.payload).expect("bytes");
    let other = sha256_hex(&other_bytes);
    let kept = match case.kept {
        Digest::None => None,
        Digest::Right => Some(right.clone()),
        Digest::Other => Some(other.clone()),
    };
    let delivery = case.delivery.unwrap_or(Delivery::Nothing);
    let mut storage = ScriptedDownload::new(&case.payload, delivery, temp.to_path_buf());
    storage.metadata = match case.lookup {
        Lookup::Right => Ok(Some(described(right.clone()))),
        Lookup::Other => Ok(Some(described(other.clone()))),
        Lookup::Malformed => Ok(Some(described("../../escape".into()))),
        Lookup::None => Ok(None),
        Lookup::Refused(status) => Err(TransferError::Http {
            status,
            detail: "refused".into(),
        }),
        Lookup::Network => Err(TransferError::Failed("network down".into())),
    };
    if case.delivery.is_none() {
        storage.answer = Err(TransferError::Failed("network down".into()));
    }
    let server = match case.lookup {
        Lookup::Right => Some(right.clone()),
        Lookup::Other => Some(other),
        _ => None,
    };
    let answered = !matches!(case.lookup, Lookup::Refused(_) | Lookup::Network);
    let digest = server.clone().or_else(|| kept.clone());
    let storage = Arc::new(storage);
    let engine = downloading(&root, storage.clone(), &reference, kept.as_deref())?;

    let resolved = engine.resolve_download(&reference).await?;

    if let Some(path) = &resolved {
        prop_assert!(answered, "published without a metadata answer");
        let digest = digest.ok_or_else(|| TestCaseError::fail("published with no digest"))?;
        prop_assert_eq!(Path::new(path), download_file(&root, &digest));
        prop_assert_eq!(sha256_hex(&std::fs::read(path)?), digest);
    }
    if !answered {
        prop_assert_eq!(storage.calls().1, 0);
        let held = engine
            .get_attachment(&reference)?
            .ok_or_else(|| TestCaseError::fail("no row"))?;
        prop_assert!(!held.in_flight && !held.permanent);
        if case.lookup == Lookup::Refused(401) {
            prop_assert_eq!((held.state, held.attempts), (AttachmentState::Queued, 0));
        } else {
            prop_assert_eq!(held.state, AttachmentState::Failed);
        }
    }
    let whole = case
        .delivery
        .and_then(|delivery| delivery.left(&case.payload));
    if case.lookup == Lookup::Right && whole.as_ref() == Some(&case.payload) {
        prop_assert!(resolved.is_some(), "a good download is not published");
    }
    if resolved.is_some() {
        let calls = storage.calls();
        prop_assert_eq!(engine.resolve_download(&reference).await?, resolved);
        prop_assert_eq!(storage.calls(), calls);
    }
    let mut files = std::collections::BTreeMap::new();
    every_file(temp, &mut files);
    for (path, bytes) in files {
        let downloads = root.join("downloads");
        prop_assert_eq!(path.parent(), Some(downloads.as_path()));
        prop_assert_eq!(path, download_file(&root, &sha256_hex(&bytes)));
    }
    Ok(())
}

#[test]
fn a_download_lands_at_its_hash_or_not_at_all() {
    let shape = prop::sample::select(vec![
        ReferenceShape::WellFormed,
        ReferenceShape::Absolute,
        ReferenceShape::DotDot,
        ReferenceShape::Spaces,
        ReferenceShape::Unicode,
        ReferenceShape::NoSlash,
    ]);
    let kept = prop::sample::select(vec![Digest::None, Digest::Right, Digest::Other]);
    let lookup = prop::sample::select(vec![
        Lookup::Right,
        Lookup::Right,
        Lookup::Right,
        Lookup::Other,
        Lookup::Malformed,
        Lookup::None,
        Lookup::Refused(401),
        Lookup::Refused(403),
        Lookup::Refused(500),
        Lookup::Network,
    ]);
    let delivery = prop::sample::select(vec![
        Some(Delivery::Whole),
        Some(Delivery::Whole),
        Some(Delivery::Prefix),
        Some(Delivery::Other),
        None,
    ]);
    let strategy = (
        shape,
        prop::collection::vec(any::<u8>(), 0..=2048),
        kept,
        lookup,
        delivery,
    )
        .prop_map(|(shape, payload, kept, lookup, delivery)| Landing {
            shape,
            payload,
            kept,
            lookup,
            delivery,
        });
    let landing = |shape, kept, lookup| Landing {
        shape,
        payload: PAYLOAD.to_vec(),
        kept,
        lookup,
        delivery: Some(Delivery::Whole),
    };
    let mut pinned: Vec<Landing> = [
        Lookup::Refused(401),
        Lookup::Refused(403),
        Lookup::Refused(500),
        Lookup::Network,
    ]
    .map(|lookup| landing(ReferenceShape::WellFormed, Digest::Right, lookup))
    .into();
    for shape in [
        ReferenceShape::DotDot,
        ReferenceShape::Absolute,
        ReferenceShape::NoSlash,
    ] {
        pinned.push(landing(shape, Digest::None, Lookup::Right));
    }
    pinned.push(landing(
        ReferenceShape::WellFormed,
        Digest::None,
        Lookup::Malformed,
    ));
    check_cases(96, pinned, &strategy, |case| {
        drive(lands_at_its_hash(&case))
    });
}

// MARK: - A verified file, never the Storage key

const SEGMENTS: [&str; 6] = [
    "peer.png",
    "фото é",
    "my photo",
    "back\\slash",
    "..",
    "outside",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ServerDigest {
    Right,
    None,
    Uppercase,
    Path,
}

#[derive(Debug, Clone)]
struct Resolution {
    reference: String,
    bytes: Vec<u8>,
    server: ServerDigest,
    kept: Digest,
    delivery: Delivery,
}

async fn resolves_to_a_verified_file(case: &Resolution) -> TestCaseResult {
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("root");
    std::fs::create_dir_all(&root)?;
    std::fs::write(dir.path().join("neighbour.bin"), b"neighbour")?;
    let digest = sha256_hex(&case.bytes);
    let kept = match case.kept {
        Digest::None => None,
        Digest::Right => Some(digest.clone()),
        Digest::Other => Some(sha256_hex(b"another object")),
    };
    let server = match case.server {
        ServerDigest::Right => Some(digest.clone()),
        ServerDigest::None => None,
        ServerDigest::Uppercase => Some(digest.to_ascii_uppercase()),
        ServerDigest::Path => Some("../x".into()),
    };
    let mut storage = ScriptedDownload::new(&case.bytes, case.delivery, dir.path().to_path_buf());
    storage.metadata = Ok(server.clone().map(described));
    let remote = Arc::new(ScriptedRemote::new());
    let engine = engine(Setup {
        remote: remote.clone(),
        transfer: Arc::new(storage),
        root: Some(root.clone()),
        attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
    });
    sign_in(&engine, "u1");
    let reference = case.reference.as_str();
    pull(
        &engine,
        &remote,
        page("1", vec![server_row("p9", "u2", reference, "1")], vec![]),
    )
    .await;
    prop_assert_eq!(state_of(&engine, reference), Some(AttachmentState::Queued));
    let mut patch = Map::new();
    patch.insert("sha256".into(), json!(kept));
    engine.patch_attachment(reference, &patch)?;
    let neighbours = || {
        let mut files = std::collections::BTreeMap::new();
        every_file(dir.path(), &mut files);
        files.retain(|path, _| !path.starts_with(&root));
        let mut directories = std::collections::BTreeSet::new();
        every_directory(dir.path(), &mut directories);
        directories.retain(|path| !path.starts_with(&root));
        (files, directories)
    };
    let before = neighbours();

    let resolved = engine.resolve_download(reference).await?;

    // A digest is usable when it is 64 lowercase hex characters.
    let usable =
        |sha: &String| sha.len() == 64 && sha.chars().all(|c| "0123456789abcdef".contains(c));
    let wanted = server.filter(usable).or(kept);
    let written = case
        .delivery
        .left(&case.bytes)
        .map(|bytes| sha256_hex(&bytes));
    let held = engine
        .get_attachment(reference)?
        .ok_or_else(|| TestCaseError::fail("no row"))?;
    if let Some(sha) = wanted.filter(|sha| written.as_ref() == Some(sha)) {
        let expected = download_file(&root, &sha);
        let resolved = resolved.ok_or_else(|| TestCaseError::fail("nothing resolved"))?;
        prop_assert_eq!(Path::new(&resolved), &expected);
        prop_assert_eq!(held.local_path.as_deref(), Some(resolved.as_str()));
        prop_assert_ne!(resolved.as_str(), reference);
        prop_assert_eq!(sha256_hex(&std::fs::read(&expected)?), sha);
    } else {
        prop_assert_eq!(resolved, None);
        prop_assert_eq!(downloaded_names(&root), Vec::<String>::new());
        prop_assert_ne!(held.state, AttachmentState::Synced);
    }
    prop_assert_eq!(neighbours(), before);
    Ok(())
}

#[test]
fn a_resolved_download_is_a_verified_file_named_by_its_hash() {
    let reference = (
        any::<bool>(),
        prop::collection::vec(prop::sample::select(SEGMENTS.to_vec()), 1..=6),
    )
        .prop_map(|(leading, segments)| {
            let joined = segments.join("/");
            if leading {
                format!("/{joined}")
            } else {
                joined
            }
        });
    let server = prop::sample::select(vec![
        ServerDigest::Right,
        ServerDigest::Right,
        ServerDigest::Right,
        ServerDigest::None,
        ServerDigest::Uppercase,
        ServerDigest::Path,
    ]);
    let kept = prop::sample::select(vec![Digest::Right, Digest::Other, Digest::None]);
    let delivery = prop::sample::select(vec![
        Delivery::Whole,
        Delivery::Whole,
        Delivery::Whole,
        Delivery::Prefix,
        Delivery::Longer,
        Delivery::Flipped,
        Delivery::Nothing,
    ]);
    let strategy = (
        reference,
        prop::collection::vec(any::<u8>(), 0..=4096),
        server,
        kept,
        delivery,
    )
        .prop_map(|(reference, bytes, server, kept, delivery)| Resolution {
            reference,
            bytes,
            server,
            kept,
            delivery,
        });
    let resolution = |reference: &str, bytes: &[u8], delivery| Resolution {
        reference: reference.into(),
        bytes: bytes.to_vec(),
        server: ServerDigest::Right,
        kept: Digest::None,
        delivery,
    };
    let mut pinned = vec![
        resolution("../../outside/evil.png", PAYLOAD, Delivery::Whole),
        resolution("/etc/peer.png", PAYLOAD, Delivery::Whole),
        resolution(PEER_REFERENCE, b"", Delivery::Whole),
    ];
    for delivery in [
        Delivery::Prefix,
        Delivery::Longer,
        Delivery::Flipped,
        Delivery::Nothing,
    ] {
        pinned.push(resolution(PEER_REFERENCE, PAYLOAD, delivery));
    }
    check_cases(96, pinned, &strategy, |case| {
        drive(resolves_to_a_verified_file(&case))
    });
}

// MARK: - Media types

/// The content type the row records once a download of `reference` commits,
/// for a server record naming `media_type`.
async fn recorded_type(reference: &str, media_type: Option<&str>) -> Option<String> {
    let dir = tempfile::tempdir().expect("tempdir");
    let payload = b"a peer's bytes";
    let mut storage = ScriptedDownload::new(payload, Delivery::Whole, dir.path().to_path_buf());
    storage.metadata = Ok(Some(ObjectMetadata {
        sha256: sha256_hex(payload),
        media_type: media_type.map(str::to_owned),
    }));
    let engine =
        downloading(&dir.path().join("root"), Arc::new(storage), reference, None).expect("engine");
    // A peer's row holds no type of its own until a download commits.
    let mut peer = engine
        .get_attachment(reference)
        .expect("read")
        .expect("the queued row");
    peer.content_type = None;
    engine.put_attachment(&peer).expect("put");

    engine
        .resolve_download(reference)
        .await
        .expect("resolve")
        .expect("the bytes are local");

    engine
        .get_attachment(reference)
        .expect("read")
        .expect("the row stays")
        .content_type
}

#[tokio::test]
async fn a_download_records_the_media_type_the_server_names() {
    assert_eq!(
        recorded_type("u2/p9/peer.png", Some("application/pdf"))
            .await
            .as_deref(),
        Some("application/pdf")
    );
}

#[tokio::test]
async fn a_download_the_server_names_no_type_for_takes_the_one_of_its_extension() {
    for (reference, expected) in [
        ("u2/p9/peer.png", Some("image/png")),
        ("u2/p9/peer.JPEG", Some("image/jpeg")),
        ("u2/p9/peer.pdf", Some("application/pdf")),
        ("u2/p9/peer.bin", None),
        ("u2/p9/peer", None),
    ] {
        for unnamed in [None, Some("")] {
            assert_eq!(
                recorded_type(reference, unnamed).await.as_deref(),
                expected,
                "{reference}"
            );
        }
    }
}
