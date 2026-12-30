//! The codes `create` throws for a database file it cannot open.
//!
//! It has its own test binary because it spawns a child process: a spawned
//! child briefly holds copies of the parent's file descriptors, which can keep
//! the lock of a parallel test held.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use kizunasync_ffi::{KizunaSyncEngine, KizunaSyncFfiError};
use serde_json::json;
use std::io::{BufRead, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

/// Names the database a `holder_process` child opens and keeps.
const HELD_PATH: &str = "KIZUNASYNC_FFI_HELD_PATH";

fn create_at(engine: &KizunaSyncEngine, path: &Path) -> Result<(), KizunaSyncFfiError> {
    let mut config = json!({
        "client_id": "store-open",
        "schema_version": 1,
        "tables": {},
        "database_path": path.to_str().unwrap(),
    });
    // A build with the `http` feature refuses a config without a `remote`; this one is never resolved.
    if cfg!(feature = "http") {
        config["remote"] = json!({"url": "https://127.0.0.1:1", "publishable_key": "pub-xxx"});
    }
    engine.create(config.to_string())
}

fn code_of(created: Result<(), KizunaSyncFfiError>) -> String {
    let KizunaSyncFfiError::Engine { code, .. } = created.expect_err("the open must fail");
    code
}

/// A child holding its database open, killed and reaped when dropped.
struct Holder(Child);

impl Drop for Holder {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Start a child that opens `path` and answers once it holds it.
fn hold(path: &Path) -> Holder {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", "holder_process", "--nocapture"])
        .env(HELD_PATH, path)
        .stdout(Stdio::piped());
    let mut holder = Holder(command.spawn().unwrap());
    let output = holder.0.stdout.take().unwrap();
    let (ready, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let found = std::io::BufReader::new(output)
            .lines()
            .any(|line| line.is_ok_and(|line| line.ends_with("READY")));
        let _ = ready.send(found);
    });
    assert!(
        receiver.recv_timeout(Duration::from_secs(30)).unwrap(),
        "the child did not open the database"
    );
    holder
}

/// The child of `hold`; on its own, with no path named, it does nothing.
#[test]
fn holder_process() {
    let Ok(path) = std::env::var(HELD_PATH) else {
        return;
    };
    let engine = KizunaSyncEngine::new();
    create_at(&engine, Path::new(&path)).unwrap();
    println!("READY");
    std::io::stdout().flush().unwrap();
    loop {
        std::thread::park();
    }
}

#[test]
fn create_on_a_path_whose_folder_does_not_exist_throws_store() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("missing").join("kizunasync.sqlite");

    assert_eq!(code_of(create_at(&KizunaSyncEngine::new(), &path)), "STORE");
}

#[test]
fn create_on_a_database_another_process_holds_throws_store_busy() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("held.sqlite");
    let engine = KizunaSyncEngine::new();

    let holder = hold(&path);
    assert_eq!(code_of(create_at(&engine, &path)), "STORE_BUSY");
    drop(holder);
    create_at(&engine, &path).unwrap();
}
