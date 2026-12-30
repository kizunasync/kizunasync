#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
//! Process-termination recovery at the engine's Turso boundary, and what a database another process holds answers.
//!
//! These tests spawn child processes, so they live in their own test binary:
//! a spawned child briefly holds copies of the parent's file descriptors,
//! which kept the migration lock of a parallel `persistence` test held.

use kizunasync_db::{Connection, Error};
use std::{
    fs,
    io::BufRead,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Duration,
};

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    name.into()
}

const CLOSED: &[u8] = include_bytes!("../../kizunasync-store/tests/fixtures/closed.fixture");

/// A `crash_worker` on `path`, not yet started.
fn worker(path: &Path) -> Command {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", "crash_worker", "--nocapture"])
        .env("KIZUNASYNC_DB_CRASH_PATH", path)
        .env_remove("KIZUNASYNC_DB_CRASH_COMMITTED")
        .stdout(Stdio::piped());
    command
}

/// A child holding its database open, killed and reaped when dropped.
struct Holder(Child);

impl Drop for Holder {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start(mut command: Command) -> Holder {
    let mut holder = Holder(command.spawn().unwrap());
    let output = holder.0.stdout.take().unwrap();
    let (ready, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let found = std::io::BufReader::new(output)
            .lines()
            .any(|line| line.is_ok_and(|line| line == "READY"));
        let _ = ready.send(found);
    });
    assert!(
        receiver.recv_timeout(Duration::from_secs(30)).unwrap(),
        "child failed to reach the requested commit boundary"
    );
    holder
}

fn busy_text(opened: kizunasync_db::Result<Connection>) -> String {
    match opened {
        Err(Error::Busy(text)) => text,
        Err(other) => panic!("expected a held database, got {other:?}"),
        Ok(_) => panic!("expected a held database, the open succeeded"),
    }
}

#[test]
fn crash_worker() {
    use std::io::Write;
    let Ok(path) = std::env::var("KIZUNASYNC_DB_CRASH_PATH") else {
        return;
    };
    let conn = Connection::open(path).unwrap();
    conn.finish_migration().unwrap();
    conn.execute_batch("BEGIN IMMEDIATE;
      INSERT INTO _kizunasync_rows(table_name,pk,row_json) VALUES('todos','after-upgrade','{\"title\":\"pending\"}');
      INSERT INTO _kizunasync_outbox(mutation_id,table_name,pk,op,columns_json,created_at)
        VALUES('after-upgrade','todos','after-upgrade','insert','{\"title\":\"pending\"}','2026-10-16T00:00:00Z');").unwrap();
    if std::env::var("KIZUNASYNC_DB_CRASH_COMMITTED").is_ok() {
        conn.execute_batch("COMMIT").unwrap();
    }
    println!("READY");
    std::io::stdout().flush().unwrap();
    loop {
        std::thread::park();
    }
}

#[test]
fn process_termination_recovers_committed_writes_and_discards_partial_transactions() {
    for committed in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pending.db");
        fs::write(&path, CLOSED).unwrap();
        let mut command = worker(&path);
        if committed {
            command.env("KIZUNASYNC_DB_CRASH_COMMITTED", "1");
        }
        drop(start(command));
        let recovered = Connection::open(&path).unwrap();
        let expected = if committed { 11 } else { 10 };
        for table in ["_kizunasync_rows", "_kizunasync_outbox"] {
            let count = recovered
                .query_row::<i64>(&format!("SELECT count(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(
                count, expected,
                "wrong recovery after committed={committed} in {table}"
            );
        }
        assert_eq!(
            fs::read(sidecar(&path, ".kizunasync-pre-turso").join("database")).unwrap(),
            CLOSED
        );
    }
}

#[test]
fn a_database_another_process_holds_is_busy() {
    let dir = tempfile::tempdir().unwrap();
    let held = dir.path().join("held.db");
    fs::write(&held, CLOSED).unwrap();
    let holder = start(worker(&held));
    assert_eq!(
        busy_text(Connection::open(&held)),
        "another process holds the database"
    );
    drop(holder);
    drop(Connection::open(&held).unwrap());

    let opening = dir.path().join("opening.db");
    let lock = fs::File::create(sidecar(&opening, ".kizunasync-turso.lock")).unwrap();
    lock.lock().unwrap();
    assert_eq!(
        busy_text(Connection::open(&opening)),
        "another client is opening the database"
    );
    lock.unlock().unwrap();
    drop(Connection::open(&opening).unwrap());
}

#[cfg(unix)]
#[test]
fn a_killed_process_leaves_no_temporary_folder() {
    let dir = tempfile::tempdir().unwrap();
    let temporary = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    fs::write(&path, CLOSED).unwrap();
    let mut command = worker(&path);
    command.env("TMPDIR", temporary.path());
    drop(start(command));

    let left: Vec<_> = fs::read_dir(temporary.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert!(left.is_empty(), "left in the temp directory: {left:?}");
}
