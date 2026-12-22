//! A reset leaves no copy of the database behind: the copy an upgrade from the `SQLite` store made beside it goes with the rows.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use kizunasync_engine::{
    DEFAULT_ATTACHMENT_ATTEMPTS, EngineConfig, EngineDeps, ScriptedRemote, SyncEngine,
};
use kizunasync_store::LocalStore;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const SQLITE_STORE: &[u8] =
    include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture");
const COPY: &str = "offline.db.kizunasync-pre-turso";
const MARKER: &str = "offline.db.kizunasync-turso-v1";
const STAGE: &str = "offline.db.kizunasync-pre-turso.7.8.tmp";

fn engine(path: &Path) -> SyncEngine {
    let config = EngineConfig {
        tables: BTreeMap::new(),
        schema_version: 1,
        default_limit: None,
        attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
        client_id: "00000000-0000-4000-8000-00000000000a".into(),
    };
    SyncEngine::new(
        LocalStore::open_path(path).expect("store"),
        config,
        Arc::new(ScriptedRemote::default()) as Arc<_>,
        EngineDeps::default(),
    )
}

/// A database the `SQLite` store wrote, opened once so the upgrade has copied it.
fn upgraded() -> (tempfile::TempDir, PathBuf, SyncEngine) {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("offline.db");
    fs::write(&path, SQLITE_STORE).unwrap();
    let engine = engine(&path);
    assert_eq!(
        fs::read(dir.path().join(COPY).join("database")).unwrap(),
        SQLITE_STORE
    );
    assert!(engine.get_outbox_depth().unwrap() > 0);
    (dir, path, engine)
}

fn planted(dir: &Path, name: &str) -> PathBuf {
    let directory = dir.join(name);
    fs::create_dir(&directory).unwrap();
    fs::write(directory.join("database"), b"rows").unwrap();
    directory
}

#[tokio::test]
async fn a_reset_removes_the_pre_upgrade_copy_and_the_store_opens_again() {
    let (dir, path, first) = upgraded();

    first.reset().await.unwrap();

    assert!(!dir.path().join(COPY).exists());
    assert!(dir.path().join(MARKER).is_file());
    drop(first);
    assert_eq!(engine(&path).get_outbox_depth().unwrap(), 0);
    assert!(!dir.path().join(COPY).exists());
}

#[tokio::test]
async fn a_store_with_an_invalid_marker_keeps_its_copy() {
    let (dir, _path, engine) = upgraded();
    fs::write(dir.path().join(MARKER), b"partial").unwrap();

    let error = engine.reset().await.unwrap_err();

    assert!(
        error.to_string().contains("invalid Turso migration marker"),
        "{error}"
    );
    assert_eq!(
        fs::read(dir.path().join(COPY).join("database")).unwrap(),
        SQLITE_STORE
    );
}

#[tokio::test]
async fn a_reset_removes_a_leftover_staging_directory_and_no_look_alike() {
    let (dir, _path, engine) = upgraded();
    let stage = planted(dir.path(), STAGE);
    let look_alike = planted(dir.path(), "offline.db.kizunasync-pre-turso.nope.1.tmp");

    engine.reset().await.unwrap();

    assert!(!stage.exists());
    assert!(look_alike.join("database").is_file());
}

#[tokio::test]
async fn a_reset_leaves_the_copies_of_a_neighbouring_database() {
    let (dir, _path, engine) = upgraded();
    let copy = planted(dir.path(), "other.db.kizunasync-pre-turso");
    let stage = planted(dir.path(), "other.db.kizunasync-pre-turso.7.8.tmp");

    engine.reset().await.unwrap();

    assert!(copy.join("database").is_file());
    assert!(stage.join("database").is_file());
}

#[cfg(unix)]
#[tokio::test]
async fn a_reset_removes_a_linked_copy_without_following_it() {
    let (dir, _path, engine) = upgraded();
    let elsewhere = tempfile::tempdir().expect("tempdir");
    let target = planted(elsewhere.path(), "kept");
    fs::remove_dir_all(dir.path().join(COPY)).unwrap();
    std::os::unix::fs::symlink(&target, dir.path().join(COPY)).unwrap();
    std::os::unix::fs::symlink(&target, dir.path().join(STAGE)).unwrap();

    engine.reset().await.unwrap();

    assert!(fs::symlink_metadata(dir.path().join(COPY)).is_err());
    assert!(fs::symlink_metadata(dir.path().join(STAGE)).is_err());
    assert_eq!(fs::read(target.join("database")).unwrap(), b"rows");
}

#[cfg(unix)]
#[tokio::test]
async fn a_copy_that_cannot_be_removed_fails_the_reset_until_it_can() {
    use kizunasync_engine::{EngineError, EngineEvent};
    use kizunasync_store::StoreError;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let (dir, _path, engine) = upgraded();
    let copy = dir.path().join(COPY);
    let changes = Arc::new(AtomicUsize::new(0));
    let seen = Arc::clone(&changes);
    let _subscription = engine.subscribe(Arc::new(move |event: EngineEvent| {
        if matches!(event, EngineEvent::LocalChanged { .. }) {
            seen.fetch_add(1, Ordering::Relaxed);
        }
    }));

    fs::set_permissions(&copy, fs::Permissions::from_mode(0o500)).unwrap();
    let refused = engine.reset().await;
    fs::set_permissions(&copy, fs::Permissions::from_mode(0o700)).unwrap();

    let error = refused.unwrap_err();
    assert!(
        matches!(
            error,
            EngineError::Store(StoreError::Sqlite(kizunasync_db::Error::Io(_)))
        ),
        "{error}"
    );
    assert_eq!(engine.get_outbox_depth().unwrap(), 0);
    assert_eq!(changes.load(Ordering::Relaxed), 1);
    assert!(copy.join("database").is_file());

    assert_eq!(
        engine.reset().await.unwrap(),
        ["/synthetic/pending-attachment.bin"]
    );

    assert!(!copy.exists());
}
