//! The config every bridge parses: what it accepts, and what it refuses.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use kizunasync_engine::bridge::{open_store_at, parse_config};
use kizunasync_engine::error_catalog;
use kizunasync_engine::{EngineDeps, EngineError, ProtocolRemote, ScriptedRemote, SyncEngine};
use kizunasync_store::{LocalStore, VfsKind};
use serde_json::{Value, json};
use std::sync::Arc;

const ITEMS: &str = r#"{"client_id":"u","tables":{"items":{"bucket_column":"user_id","bucket_params":{"user_id":"u1"}}}}"#;

fn config_with(key: &str, value: Value) -> Value {
    let mut v: Value = serde_json::from_str(ITEMS).unwrap();
    v.as_object_mut().unwrap().insert(key.into(), value);
    v
}

#[tokio::test]
async fn configured_default_limit_reaches_the_pull_request() {
    let remote = Arc::new(ScriptedRemote::new());
    let protocol: Arc<dyn ProtocolRemote> = remote.clone();
    let engine = SyncEngine::new(
        open_store_at(None).unwrap(),
        parse_config(&config_with("default_limit", json!(50))).unwrap(),
        protocol,
        EngineDeps::default(),
    );
    engine
        .pull_once()
        .await
        .expect("pull against the scripted remote");
    let recorded = remote.last_pull.lock().unwrap();
    let emitted = serde_json::to_value(recorded.as_ref().expect("a pull was issued")).unwrap();
    assert_eq!(emitted.get("limit"), Some(&json!(50)));
}

/// A config that names no page size must put no `limit` on the wire at all:
/// `pull-request.schema.json` leaves it optional and the server defaults it.
#[tokio::test]
async fn an_unconfigured_page_size_omits_limit_from_the_pull_request() {
    let remote = Arc::new(ScriptedRemote::new());
    let protocol: Arc<dyn ProtocolRemote> = remote.clone();
    let engine = SyncEngine::new(
        open_store_at(None).unwrap(),
        parse_config(&serde_json::from_str::<Value>(ITEMS).unwrap()).unwrap(),
        protocol,
        EngineDeps::default(),
    );
    engine
        .pull_once()
        .await
        .expect("pull against the scripted remote");
    let recorded = remote.last_pull.lock().unwrap();
    let emitted = serde_json::to_value(recorded.as_ref().expect("a pull was issued")).unwrap();
    assert_eq!(emitted.get("limit"), None);
}

#[test]
fn the_store_path_selects_memory_or_a_file() {
    assert_eq!(open_store_at(None).unwrap().kind(), VfsKind::Memory);
    assert_eq!(
        open_store_at(Some(":memory:")).unwrap().kind(),
        VfsKind::Memory
    );

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("kizunasync.db");
    assert_eq!(
        open_store_at(Some(path.to_str().unwrap())).unwrap().kind(),
        VfsKind::File
    );

    let Err(err) = open_store_at(Some("")) else {
        panic!("an empty path is a configuration error");
    };
    assert!(matches!(err, EngineError::Config(_)), "{err}");
}

#[test]
fn a_path_that_cannot_open_keeps_the_store_error() {
    let dir = tempfile::tempdir().unwrap();
    let garbage = dir.path().join("garbage.db");
    std::fs::write(&garbage, [b'x'; 4096]).unwrap();
    let file = dir.path().join("file");
    std::fs::write(&file, b"x").unwrap();

    for (label, path) in [
        ("the directory itself", dir.path().to_path_buf()),
        (
            "a missing directory",
            dir.path().join("missing/kizunasync.db"),
        ),
        ("not a database", garbage),
        ("below a regular file", file.join("kizunasync.db")),
    ] {
        let path = path.to_str().unwrap();
        let Err(direct) = LocalStore::open_path(path) else {
            panic!("{label}: the store opened it");
        };
        let Err(error) = open_store_at(Some(path)) else {
            panic!("{label}: opened");
        };
        assert_eq!(error.code(), error_catalog::STORE, "{label}: {error}");
        let EngineError::Store(store) = &error else {
            panic!("{label}: {error}");
        };
        assert_eq!(store.to_string(), direct.to_string(), "{label}");
    }

    let good = dir.path().join("good.db");
    for path in [good.to_str().unwrap(), ":memory:"] {
        assert!(open_store_at(Some(path)).is_ok(), "{path}");
    }
}
