#![allow(clippy::unwrap_used, clippy::expect_used)]
//! Stores written by SQLite, opened by Turso: every persisted table reads back
//! as it was, a WAL that was never checkpointed included. The fixtures stand for
//! the databases already on devices, so they are never generated again.

use kizunasync_db::Connection;
use kizunasync_store::LocalStore;
use serde_json::Value;
use std::{fs, path::Path};

fn verify_snapshot(path: &Path, expected: &Value, old_schema: bool) {
    let conn = Connection::open(path).unwrap();
    for (table, fixture) in expected.as_object().unwrap() {
        let columns = fixture["columns"].as_array().unwrap();
        let names = columns
            .iter()
            .map(|column| format!("\"{}\"", column.as_str().unwrap()))
            .collect::<Vec<_>>()
            .join(",");
        let mut statement = conn
            .prepare(&format!("SELECT json_array({names}) FROM \"{table}\""))
            .unwrap();
        let mut actual = statement
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .map(|row| serde_json::from_str::<Value>(&row.unwrap()).unwrap())
            .collect::<Vec<_>>();
        let mut expected_rows = fixture["rows"].as_array().unwrap().clone();
        actual.sort_by_cached_key(Value::to_string);
        expected_rows.sort_by_cached_key(Value::to_string);
        assert_eq!(actual, expected_rows, "changed persisted table {table}");
    }
    if old_schema {
        assert_eq!(
            conn.query_row::<Option<String>>(
                "SELECT error_code FROM _kizunasync_attachments",
                [],
                |row| row.get(0)
            )
            .unwrap(),
            None
        );
    }
}

fn rows<'a>(snapshot: &'a Value, table: &str) -> &'a [Value] {
    snapshot[table]["rows"].as_array().unwrap()
}

fn field<'a>(snapshot: &'a Value, table: &str, row: &'a Value, name: &str) -> &'a Value {
    let columns = snapshot[table]["columns"].as_array().unwrap();
    let index = columns.iter().position(|column| column == name).unwrap();
    &row[index]
}

fn meta(snapshot: &Value, key: &str) -> String {
    let table = "_kizunasync_meta";
    let row = rows(snapshot, table)
        .iter()
        .find(|row| field(snapshot, table, row, "key").as_str() == Some(key))
        .unwrap();
    field(snapshot, table, row, "value")
        .as_str()
        .unwrap()
        .to_string()
}

fn assert_outbox(store: &LocalStore, snapshot: &Value) {
    let table = "_kizunasync_outbox";
    let mut expected = Vec::new();
    for row in rows(snapshot, table) {
        if field(snapshot, table, row, "in_flight").as_i64() == Some(0) {
            expected.push((
                field(snapshot, table, row, "seq").as_i64().unwrap(),
                field(snapshot, table, row, "mutation_id")
                    .as_str()
                    .unwrap()
                    .to_string(),
                field(snapshot, table, row, "hlc")
                    .as_str()
                    .unwrap()
                    .to_string(),
                field(snapshot, table, row, "created_at")
                    .as_str()
                    .unwrap()
                    .to_string(),
            ));
        }
    }
    let queued = store.list_outbox(100).unwrap();
    assert_eq!(store.outbox_depth().unwrap(), expected.len());
    assert_eq!(queued.len(), expected.len());
    for (entry, (seq, id, hlc, created_at)) in queued.iter().zip(expected) {
        assert_eq!(entry.seq, seq);
        assert_eq!(entry.mutation_id, id);
        assert_eq!(entry.hlc.as_deref(), Some(hlc.as_str()));
        assert_eq!(entry.created_at, created_at);
    }
}

fn assert_rejections(store: &LocalStore, snapshot: &Value) {
    let table = "_kizunasync_rejections";
    let listed = store.list_rejections(true).unwrap();
    let expected = rows(snapshot, table);
    assert_eq!(listed.len(), expected.len());
    for row in expected {
        let id = field(snapshot, table, row, "mutation_id").as_str().unwrap();
        let actual = listed.iter().find(|item| item.mutation_id == id).unwrap();
        assert_eq!(
            actual.kind.as_str(),
            field(snapshot, table, row, "kind").as_str().unwrap()
        );
        assert_eq!(
            actual.reason,
            field(snapshot, table, row, "reason").as_str().unwrap()
        );
        assert_eq!(
            actual.table,
            field(snapshot, table, row, "table_name").as_str().unwrap()
        );
        assert_eq!(
            actual.pk,
            field(snapshot, table, row, "pk").as_str().unwrap()
        );
        assert_eq!(
            actual.at,
            field(snapshot, table, row, "at").as_i64().unwrap()
        );
        assert_eq!(
            actual.dismissed,
            field(snapshot, table, row, "dismissed").as_i64() != Some(0)
        );
        let changed: Vec<String> = serde_json::from_str(
            field(snapshot, table, row, "changed_columns")
                .as_str()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(actual.changed_columns, changed);
        assert_eq!(actual.columns, None);
        let server = field(snapshot, table, row, "server_row");
        let expected_server = server
            .as_str()
            .map(|json| serde_json::from_str(json).unwrap());
        assert_eq!(actual.server_row, expected_server);
    }
}

fn assert_attachment(store: &LocalStore, snapshot: &Value) {
    let table = "_kizunasync_attachments";
    let row = &rows(snapshot, table)[0];
    let attachment = store
        .get_attachment(field(snapshot, table, row, "ref").as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(
        attachment.chunk_offset,
        field(snapshot, table, row, "chunk_offset")
            .as_i64()
            .unwrap()
    );
    assert_eq!(
        attachment.progress,
        field(snapshot, table, row, "progress").as_i64().unwrap()
    );
    assert_eq!(
        attachment.attempts,
        field(snapshot, table, row, "attempts").as_i64().unwrap()
    );
    assert_eq!(
        attachment.state.as_str(),
        field(snapshot, table, row, "state").as_str().unwrap()
    );
    assert_eq!(
        attachment.tus_url.as_deref(),
        field(snapshot, table, row, "tus_url").as_str()
    );
    assert_eq!(
        attachment.error.as_deref(),
        field(snapshot, table, row, "error").as_str()
    );
    assert_eq!(
        attachment.upload_id,
        field(snapshot, table, row, "upload_id").as_str().unwrap()
    );
    assert_eq!(
        attachment.permanent,
        field(snapshot, table, row, "permanent").as_i64() != Some(0)
    );
    assert!(attachment.error_code.is_none());
}

fn assert_reopen(path: &Path, snapshot: &Value, old_schema: bool) {
    let store = LocalStore::open_path(path).unwrap();
    assert_eq!(
        store.meta_get("client_id").unwrap(),
        meta(snapshot, "client_id")
    );
    assert_eq!(
        store.meta_get("origin_hlc").unwrap(),
        meta(snapshot, "origin_hlc")
    );
    assert_eq!(
        store.meta_get("last_mutation_id").unwrap(),
        meta(snapshot, "last_mutation_id")
    );
    assert_eq!(store.get_cursor().unwrap(), meta(snapshot, "cursor"));
    assert_outbox(&store, snapshot);
    assert_rejections(&store, snapshot);
    assert_attachment(&store, snapshot);
    drop(store);
    verify_snapshot(path, snapshot, old_schema);
}

fn migrate(database: &[u8], wal: Option<&[u8]>, snapshot: &str, old_schema: bool) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("offline.db");
    fs::write(&path, database).unwrap();
    if let Some(wal) = wal {
        fs::write(dir.path().join("offline.db-wal"), wal).unwrap();
    }
    let expected: Value = serde_json::from_str(snapshot).unwrap();
    let store = LocalStore::open_path(&path).unwrap();
    assert_eq!(store.outbox_depth().unwrap(), 9); // One entry is already in flight.
    assert_eq!(store.list_outbox(100).unwrap().len(), 9);
    assert_eq!(store.get_cursor().unwrap(), meta(&expected, "cursor"));
    assert_eq!(
        store.meta_get("client_id").unwrap(),
        meta(&expected, "client_id")
    );
    let attachment = store.get_attachment("attachment-1").unwrap().unwrap();
    assert_eq!(attachment.chunk_offset, 6_291_456);
    assert_eq!(
        attachment.tus_url.as_deref(),
        Some("https://example.invalid/synthetic-upload")
    );
    drop(store);
    let backup = dir.path().join("offline.db.kizunasync-pre-turso");
    let preserved = fs::read(backup.join("database")).unwrap();
    assert_eq!(preserved, database);
    if let Some(wal) = wal {
        assert_eq!(fs::read(backup.join("database-wal")).unwrap(), wal);
    }
    // Two reopens: queued edits, identity, and the snapshot stay exact.
    assert_reopen(&path, &expected, old_schema);
    assert_reopen(&path, &expected, old_schema);
    assert_eq!(fs::read(backup.join("database")).unwrap(), preserved);
}

fn migrated_tree(database: &[u8], wal: Option<&[u8]>) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("offline.db");
    fs::write(&path, database).unwrap();
    if let Some(wal) = wal {
        fs::write(dir.path().join("offline.db-wal"), wal).unwrap();
    }
    drop(LocalStore::open_path(&path).unwrap());
    assert!(path.metadata().unwrap().len() > 0);
    assert!(dir.path().join("offline.db.kizunasync-turso-v1").is_file());
    dir
}

fn copy_tree(from: &Path, to: &Path) {
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let dest = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            fs::create_dir(&dest).unwrap();
            copy_tree(&entry.path(), &dest);
        } else {
            fs::copy(entry.path(), dest).unwrap();
        }
    }
}

fn copied_main(source: &Path) -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    copy_tree(source, dir.path());
    let path = dir.path().join("offline.db");
    (dir, path)
}

#[test]
fn all_offline_state_survives_closed_sqlite_upgrade() {
    migrate(
        include_bytes!("../fixtures/closed.fixture"),
        None,
        include_str!("../fixtures/closed.json"),
        false,
    );
}

#[test]
fn committed_sqlite_wal_is_replayed_without_checkpointing_it_with_sqlite() {
    migrate(
        include_bytes!("../fixtures/dirty-wal.fixture"),
        Some(include_bytes!("../fixtures/dirty-wal.fixture-wal")),
        include_str!("../fixtures/dirty-wal.json"),
        false,
    );
}

#[test]
fn older_attachment_schema_is_upgraded_without_losing_upload_progress() {
    migrate(
        include_bytes!("../fixtures/old-schema.fixture"),
        None,
        include_str!("../fixtures/old-schema.json"),
        true,
    );
}

fn wal_path(path: &Path) -> std::path::PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push("-wal");
    name.into()
}

#[test]
fn committed_replica_rejects_a_damaged_main_without_replacing_it() {
    let source = migrated_tree(include_bytes!("../fixtures/closed.fixture"), None);
    let main = fs::read(source.path().join("offline.db")).unwrap();
    let preserved = fs::read(
        source
            .path()
            .join("offline.db.kizunasync-pre-turso")
            .join("database"),
    )
    .unwrap();
    {
        let (_dir, path) = copied_main(source.path());
        let store = LocalStore::open_path(&path).unwrap();
        assert_eq!(store.outbox_depth().unwrap(), 9);
        assert_eq!(store.list_outbox(100).unwrap().len(), 9);
        assert_eq!(store.get_cursor().unwrap(), "900719925474099312345");
    }

    let (_dir, path) = copied_main(source.path());
    fs::remove_file(&path).unwrap();
    let missing = LocalStore::open_path(&path).err().unwrap().to_string();
    assert!(
        missing.contains("committed database image is missing"),
        "{missing}"
    );
    assert!(!path.exists());
    assert_eq!(
        fs::read(
            path.with_file_name("offline.db.kizunasync-pre-turso")
                .join("database")
        )
        .unwrap(),
        preserved
    );

    let (_dir, path) = copied_main(source.path());
    fs::write(&path, []).unwrap();
    let empty = LocalStore::open_path(&path).err().unwrap().to_string();
    assert!(
        empty.contains("committed database image is zero-length"),
        "{empty}"
    );
    assert_eq!(fs::read(&path).unwrap(), b"");
    assert_eq!(
        fs::read(
            path.with_file_name("offline.db.kizunasync-pre-turso")
                .join("database")
        )
        .unwrap(),
        preserved
    );

    let (_dir, path) = copied_main(source.path());
    let fragment = main[..16].to_vec();
    fs::write(&path, &fragment).unwrap();
    let truncated = LocalStore::open_path(&path).err().unwrap().to_string();
    assert!(
        truncated.contains("committed database image is truncated"),
        "{truncated}"
    );
    assert_eq!(fs::read(&path).unwrap(), fragment);

    if main.len() > 4096 {
        let (_dir, path) = copied_main(source.path());
        let short = main[..4096].to_vec();
        fs::write(&path, &short).unwrap();
        let error = LocalStore::open_path(&path).err().unwrap().to_string();
        assert!(
            error.contains("committed database image is truncated"),
            "{error}"
        );
        assert_eq!(fs::read(&path).unwrap(), short);
    }
}

#[test]
fn wal_without_a_main_image_is_left_unchanged() {
    let source = migrated_tree(
        include_bytes!("../fixtures/dirty-wal.fixture"),
        Some(include_bytes!("../fixtures/dirty-wal.fixture-wal")),
    );
    let (_dir, path) = copied_main(source.path());
    let wal = wal_path(&path);
    if !wal.exists() {
        fs::write(&wal, include_bytes!("../fixtures/dirty-wal.fixture-wal")).unwrap();
    }
    let wal_bytes = fs::read(&wal).unwrap();
    fs::remove_file(&path).unwrap();
    let error = LocalStore::open_path(&path).err().unwrap().to_string();
    assert!(
        error.contains("committed database image is missing"),
        "{error}"
    );
    assert!(!path.exists());
    assert_eq!(fs::read(&wal).unwrap(), wal_bytes);
}

#[test]
fn unmarked_dirty_wal_does_not_open_an_empty_store() {
    let wal = include_bytes!("../fixtures/dirty-wal.fixture-wal");
    let missing_dir = tempfile::tempdir().unwrap();
    let missing = missing_dir.path().join("offline.db");
    fs::write(wal_path(&missing), wal).unwrap();
    let missing_error = LocalStore::open_path(&missing).err().unwrap().to_string();
    assert!(
        missing_error.contains("committed database image is missing"),
        "{missing_error}"
    );
    assert!(!missing.exists());
    assert!(
        !wal_path(&missing)
            .with_file_name("offline.db.kizunasync-turso-v1")
            .exists()
    );
    assert_eq!(fs::read(wal_path(&missing)).unwrap(), wal);

    let empty_dir = tempfile::tempdir().unwrap();
    let empty = empty_dir.path().join("offline.db");
    fs::write(&empty, []).unwrap();
    fs::write(wal_path(&empty), wal).unwrap();
    let empty_error = LocalStore::open_path(&empty).err().unwrap().to_string();
    assert!(
        empty_error.contains("committed database image is zero-length"),
        "{empty_error}"
    );
    assert_eq!(fs::read(&empty).unwrap(), b"");
    assert_eq!(fs::read(wal_path(&empty)).unwrap(), wal);
}

fn suffixed(path: &Path, suffix: &str) -> std::path::PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    name.into()
}

fn reopen_dirty_wal(live_wal: Option<&[u8]>) -> (tempfile::TempDir, std::path::PathBuf) {
    let main = include_bytes!("../fixtures/dirty-wal.fixture");
    let wal = include_bytes!("../fixtures/dirty-wal.fixture-wal");
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("offline.db");
    fs::write(&path, main).unwrap();
    fs::write(wal_path(&path), wal).unwrap();
    drop(Connection::open(&path).unwrap());
    let backup = suffixed(&path, ".kizunasync-pre-turso");
    assert_eq!(fs::read(backup.join("database")).unwrap(), main);
    assert_eq!(fs::read(backup.join("database-wal")).unwrap(), wal);
    assert!(!suffixed(&path, ".kizunasync-turso-v1").exists());
    // The snapshot is taken before Turso opens, so put those bytes back for the retry.
    fs::write(&path, main).unwrap();
    for suffix in ["-shm", "-journal"] {
        let extra = suffixed(&path, suffix);
        if extra.exists() {
            fs::remove_file(extra).unwrap();
        }
    }
    let live = wal_path(&path);
    if let Some(bytes) = live_wal {
        fs::write(live, bytes).unwrap();
    } else if live.exists() {
        fs::remove_file(live).unwrap();
    }
    (dir, path)
}

fn outbox_rows(path: &Path) -> i64 {
    let conn = Connection::open(path).unwrap();
    conn.query_row("SELECT count(*) FROM _kizunasync_outbox", [], |row| {
        row.get(0)
    })
    .unwrap()
}

#[test]
fn restored_dirty_wal_without_its_frames_does_not_initialize() {
    let main = include_bytes!("../fixtures/dirty-wal.fixture").as_slice();
    let wal = include_bytes!("../fixtures/dirty-wal.fixture-wal").as_slice();
    let (_dir, path) = reopen_dirty_wal(None);
    let backup = suffixed(&path, ".kizunasync-pre-turso");
    let saved_main = fs::read(backup.join("database")).unwrap();
    let saved_wal = fs::read(backup.join("database-wal")).unwrap();
    let saved_manifest = fs::read(backup.join("manifest.json")).unwrap();
    let error = LocalStore::open_path(&path).err().unwrap().to_string();
    assert!(error.contains("committed WAL is incomplete"), "{error}");
    assert_eq!(fs::read(&path).unwrap(), main);
    assert_eq!(main.len(), 4096);
    assert!(!wal_path(&path).exists());
    assert!(!suffixed(&path, ".kizunasync-turso-v1").exists());
    assert!(!suffixed(&path, ".kizunasync-turso-v1.tmp").exists());
    assert!(!suffixed(&path, "-shm").exists());
    assert_eq!(fs::read(backup.join("database")).unwrap(), saved_main);
    assert_eq!(fs::read(backup.join("database-wal")).unwrap(), saved_wal);
    assert_eq!(
        fs::read(backup.join("manifest.json")).unwrap(),
        saved_manifest
    );
    assert_eq!(saved_main, main);
    assert_eq!(saved_wal, wal);
}

#[test]
fn intact_dirty_wal_retry_keeps_ten_mutations() {
    let main = include_bytes!("../fixtures/dirty-wal.fixture").as_slice();
    let wal = include_bytes!("../fixtures/dirty-wal.fixture-wal").as_slice();
    let (_dir, path) = reopen_dirty_wal(Some(wal));
    let backup = suffixed(&path, ".kizunasync-pre-turso");
    let saved_main = fs::read(backup.join("database")).unwrap();
    let saved_wal = fs::read(backup.join("database-wal")).unwrap();
    let store = LocalStore::open_path(&path).unwrap();
    assert_eq!(store.outbox_depth().unwrap(), 9);
    assert_eq!(store.list_outbox(100).unwrap().len(), 9);
    drop(store);
    assert_eq!(outbox_rows(&path), 10);
    assert!(suffixed(&path, ".kizunasync-turso-v1").is_file());
    assert_eq!(fs::read(backup.join("database")).unwrap(), saved_main);
    assert_eq!(fs::read(backup.join("database-wal")).unwrap(), saved_wal);
    assert_eq!(saved_main, main);
    assert_eq!(saved_wal, wal);
}
