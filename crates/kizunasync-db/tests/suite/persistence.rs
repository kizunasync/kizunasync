#![allow(clippy::unwrap_used, clippy::expect_used)]
//! Persistence and type contracts at the engine's Turso boundary.

use kizunasync_db::{Connection, OptionalExtension, params};
use std::{
    fs,
    path::{Path, PathBuf},
};

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    name.into()
}

#[test]
fn checks_types_and_integer_ranges_without_coercing_pending_payloads() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("CREATE TABLE pending(id INTEGER, text TEXT, bytes BLOB, flag INTEGER)")
        .unwrap();
    let bytes = vec![0, 255, 128, 1];
    conn.execute(
        "INSERT INTO pending VALUES(?,?,?,?)",
        params![i64::MAX, "絆 🧪", bytes, true],
    )
    .unwrap();
    let decoded: (i64, String, Vec<u8>, bool) = conn
        .query_row("SELECT * FROM pending", [], |row| row.try_into())
        .unwrap();
    assert_eq!(decoded, (i64::MAX, "絆 🧪".into(), bytes, true));
    assert!(
        conn.query_row::<u32>("SELECT id FROM pending", [], |row| row.get(0))
            .is_err()
    );
    assert!(
        conn.query_row::<String>("SELECT bytes FROM pending", [], |row| row.get(0))
            .is_err()
    );
    assert!(
        conn.execute("INSERT INTO pending(id) VALUES(?)", params![u64::MAX])
            .is_err()
    );
    assert_eq!(
        conn.query_row::<i64>("SELECT id FROM pending WHERE 0", [], |row| row.get(0))
            .optional()
            .unwrap(),
        None
    );
    assert!(
        conn.query_row::<i64>("SELECT missing FROM pending", [], |row| row.get(0))
            .optional()
            .is_err()
    );
}

#[test]
fn reused_statements_do_not_leak_bindings_and_rollback_discards_both_writes() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("CREATE TABLE pending(id INTEGER PRIMARY KEY, payload TEXT)")
        .unwrap();
    for id in 0..100 {
        conn.execute(
            "INSERT INTO pending VALUES(?, ?)",
            params![id, format!("pending-{id}")],
        )
        .unwrap();
    }
    conn.execute_batch("BEGIN IMMEDIATE; INSERT INTO pending VALUES(101, 'row'); INSERT INTO pending VALUES(102, 'outbox'); ROLLBACK;").unwrap();
    assert_eq!(
        conn.query_row::<i64>("SELECT count(*) FROM pending", [], |row| row.get(0))
            .unwrap(),
        100
    );
    assert_eq!(
        conn.query_row::<String>("SELECT payload FROM pending WHERE id=?", [99], |row| row
            .get(0))
            .unwrap(),
        "pending-99"
    );
}

#[test]
fn interrupted_first_open_keeps_immutable_snapshot_and_retries() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE pending(id TEXT PRIMARY KEY); INSERT INTO pending VALUES('unsynced')",
        )
        .unwrap();
        conn.query_row::<i64>("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
            .unwrap();
        // No finish_migration: emulate termination before schema readiness.
    }
    let conn = Connection::open(&path).unwrap();
    let backup = sidecar(&path, ".kizunasync-pre-turso");
    let original = fs::read(backup.join("database")).unwrap();
    assert!(backup.join("manifest.json").exists());
    conn.finish_migration().unwrap();
    conn.execute("INSERT INTO pending VALUES(?)", ["after-upgrade"])
        .unwrap();
    drop(conn);
    let reopened = Connection::open(&path).unwrap();
    assert_eq!(
        reopened
            .query_row::<i64>("SELECT count(*) FROM pending", [], |row| row.get(0))
            .unwrap(),
        2
    );
    assert_eq!(fs::read(backup.join("database")).unwrap(), original);
    reopened.finish_migration().unwrap();
}

#[test]
fn first_open_is_exclusive_and_failed_integrity_never_marks_ready() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    let conn = Connection::open(&path).unwrap();
    assert!(Connection::open(&path).is_err());
    conn.finish_migration().unwrap();
    assert!(Connection::open(&path).is_ok());
    let corrupt = dir.path().join("corrupt.db");
    fs::write(&corrupt, b"not a SQLite database").unwrap();
    assert!(Connection::open(&corrupt).is_err());
    assert!(!sidecar(&corrupt, ".kizunasync-turso-v1").exists());
    assert_eq!(
        fs::read(sidecar(&corrupt, ".kizunasync-pre-turso").join("database")).unwrap(),
        b"not a SQLite database"
    );
}

#[test]
fn refuses_a_corrupt_backup_and_a_partial_readiness_marker() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("CREATE TABLE pending(id TEXT)").unwrap();
    }
    drop(Connection::open(&path).unwrap());
    let live = fs::read(&path).unwrap();
    fs::write(
        sidecar(&path, ".kizunasync-pre-turso").join("database"),
        b"corrupt snapshot",
    )
    .unwrap();
    assert!(Connection::open(&path).is_err());
    assert_eq!(fs::read(&path).unwrap(), live);
    fs::write(sidecar(&path, ".kizunasync-turso-v1"), b"partial").unwrap();
    assert!(Connection::open(&path).is_err());
    assert_eq!(fs::read(&path).unwrap(), live);
    assert_eq!(
        fs::read(sidecar(&path, ".kizunasync-turso-v1")).unwrap(),
        b"partial"
    );
}

#[test]
fn preserves_and_refuses_an_unfinished_sqlite_rollback_journal() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    fs::write(
        &path,
        include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture"),
    )
    .unwrap();
    let journal = [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];
    fs::write(sidecar(&path, "-journal"), journal).unwrap();
    let before = fs::read(&path).unwrap();
    let error = Connection::open(&path).err().unwrap().to_string();
    assert!(error.contains("unfinished SQLite rollback journal"));
    assert_eq!(fs::read(&path).unwrap(), before);
    assert_eq!(fs::read(sidecar(&path, "-journal")).unwrap(), journal);
    assert_eq!(
        fs::read(sidecar(&path, ".kizunasync-pre-turso").join("database-journal")).unwrap(),
        journal
    );
    assert!(!sidecar(&path, ".kizunasync-turso-v1").exists());
}

fn readiness_marker() -> Vec<u8> {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("marker.db");
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch("CREATE TABLE pending(id TEXT)").unwrap();
    conn.finish_migration().unwrap();
    drop(conn);
    fs::read(sidecar(&path, ".kizunasync-turso-v1")).unwrap()
}

fn plant_marked(image: &[u8], wal: Option<&[u8]>, marker: &[u8]) -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    fs::write(&path, image).unwrap();
    if let Some(wal) = wal {
        fs::write(sidecar(&path, "-wal"), wal).unwrap();
    }
    fs::write(sidecar(&path, ".kizunasync-turso-v1"), marker).unwrap();
    (dir, path)
}

fn declare_pages(image: &[u8], pages: u32, match_counter: bool) -> Vec<u8> {
    let mut bytes = image.to_vec();
    bytes[28..32].copy_from_slice(&pages.to_be_bytes());
    if match_counter {
        let valid_for = bytes[92..96].to_vec();
        bytes[24..28].copy_from_slice(&valid_for);
    } else if bytes[24..28] == bytes[92..96] {
        let counter = u32::from_be_bytes([bytes[24], bytes[25], bytes[26], bytes[27]]);
        bytes[24..28].copy_from_slice(&counter.wrapping_add(1).to_be_bytes());
    }
    bytes
}

fn pending_mutation_ids(path: &Path) -> Vec<String> {
    let conn = Connection::open(path).unwrap();
    let mut statement = conn
        .prepare("SELECT mutation_id FROM _kizunasync_outbox WHERE in_flight = 0 ORDER BY seq")
        .unwrap();
    statement
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(|row| row.unwrap())
        .collect()
}

fn outbox_count(path: &Path) -> i64 {
    let conn = Connection::open(path).unwrap();
    conn.query_row("SELECT count(*) FROM _kizunasync_outbox", [], |row| {
        row.get(0)
    })
    .unwrap()
}

fn assert_image_refusal(path: &Path, detail: &str, main: Option<&[u8]>) {
    let error = Connection::open(path).err().unwrap().to_string();
    assert!(
        error.contains(&format!("committed database image is {detail}")),
        "{error}"
    );
    match main {
        Some(bytes) => assert_eq!(fs::read(path).unwrap(), bytes),
        None => assert!(!path.exists()),
    }
}

#[test]
fn clean_creation_reopens_the_queued_row() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    assert!(!path.exists());
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE pending(id TEXT PRIMARY KEY); INSERT INTO pending VALUES('queued')",
        )
        .unwrap();
        conn.finish_migration().unwrap();
    }
    let image = fs::read(&path).unwrap();
    assert!(image.len() >= 512, "clean creation produced {image:?}");
    assert_eq!(&image[..16], b"SQLite format 3\0");
    for _ in 0..2 {
        let conn = Connection::open(&path).unwrap();
        let id: String = conn
            .query_row("SELECT id FROM pending", [], |row| row.get(0))
            .unwrap();
        assert_eq!(id, "queued");
    }
}

#[test]
fn fresh_no_page_open_publishes_no_marker() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    let conn = Connection::open(&path).unwrap();
    let main = fs::read(&path).unwrap_or_default();
    conn.finish_migration().unwrap();
    assert!(!sidecar(&path, ".kizunasync-turso-v1").exists());
    assert_eq!(fs::read(&path).unwrap_or_default(), main);
    let wal = sidecar(&path, "-wal");
    if wal.exists() {
        assert_eq!(fs::metadata(&wal).unwrap().len(), 0);
    }
    drop(conn);
    assert!(Connection::open(&path).is_ok());
}

#[test]
fn next_first_open_persists_a_queued_write_and_the_marker() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    let conn = Connection::open(&path).unwrap();
    conn.finish_migration().unwrap();
    drop(conn);
    assert!(!sidecar(&path, ".kizunasync-turso-v1").exists());

    let conn = Connection::open(&path).unwrap();
    conn.execute_batch(
        "CREATE TABLE pending(id TEXT PRIMARY KEY); INSERT INTO pending VALUES('queued')",
    )
    .unwrap();
    conn.finish_migration().unwrap();
    drop(conn);
    let marker = fs::read(sidecar(&path, ".kizunasync-turso-v1")).unwrap();
    assert_eq!(marker, readiness_marker());
    let conn = Connection::open(&path).unwrap();
    let id: String = conn
        .query_row("SELECT id FROM pending", [], |row| row.get(0))
        .unwrap();
    assert_eq!(id, "queued");
    assert_eq!(
        fs::read(sidecar(&path, ".kizunasync-turso-v1")).unwrap(),
        marker
    );
}

#[test]
fn committed_zero_byte_main_alone_is_not_created() {
    let marker = readiness_marker();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    fs::write(&path, []).unwrap();
    fs::write(sidecar(&path, ".kizunasync-turso-v1"), &marker).unwrap();
    assert_image_refusal(&path, "zero-length", Some(&[]));
    assert!(!sidecar(&path, "-wal").exists());
    assert_eq!(
        fs::read(sidecar(&path, ".kizunasync-turso-v1")).unwrap(),
        marker
    );
}

#[test]
fn committed_zero_byte_main_with_an_empty_wal_is_not_grown() {
    let marker = readiness_marker();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    fs::write(&path, []).unwrap();
    fs::write(sidecar(&path, "-wal"), []).unwrap();
    fs::write(sidecar(&path, ".kizunasync-turso-v1"), &marker).unwrap();
    assert_image_refusal(&path, "zero-length", Some(&[]));
    assert_eq!(fs::read(sidecar(&path, "-wal")).unwrap(), b"");
    assert_eq!(
        fs::read(sidecar(&path, ".kizunasync-turso-v1")).unwrap(),
        marker
    );
}

#[test]
fn marked_closed_image_and_uncheckpointed_wal_reopen_twice() {
    let marker = readiness_marker();
    let closed = include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture");
    let (_closed_dir, closed_path) = plant_marked(closed, None, &marker);
    assert_eq!(outbox_count(&closed_path), 10);
    assert_eq!(outbox_count(&closed_path), 10);
    assert_eq!(
        fs::read(sidecar(&closed_path, ".kizunasync-turso-v1")).unwrap(),
        marker
    );

    let wal = include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture-wal");
    let main = include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture");
    let (_wal_dir, wal_path) = plant_marked(main, Some(wal), &marker);
    assert_eq!(outbox_count(&wal_path), 10);
    assert_eq!(outbox_count(&wal_path), 10);
    assert_eq!(fs::read(sidecar(&wal_path, "-wal")).unwrap(), wal);
}

#[test]
fn stale_page_count_keeps_nine_pending_edits_and_a_matched_count_is_truncated() {
    let marker = readiness_marker();
    let image =
        include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture").as_slice();
    let pending: Vec<String> = (1..10).map(|id| format!("mutation-{id}")).collect();
    let stale = declare_pages(image, 1_234, false);
    assert_ne!(&stale[24..28], &stale[92..96]);
    assert_eq!(u32::from_be_bytes(stale[28..32].try_into().unwrap()), 1_234);
    let (_stale_dir, stale_path) = plant_marked(&stale, None, &marker);
    assert_eq!(pending_mutation_ids(&stale_path), pending);
    assert_eq!(pending_mutation_ids(&stale_path), pending);

    let matched = declare_pages(image, 1_234, true);
    assert_eq!(&matched[24..28], &matched[92..96]);
    let (_matched_dir, matched_path) = plant_marked(&matched, None, &marker);
    assert_image_refusal(&matched_path, "truncated", Some(&matched));
}

#[test]
fn committed_image_damage_does_not_create_or_grow_the_main_file() {
    let marker = readiness_marker();
    let image =
        include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture").as_slice();
    let wal = include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture-wal");

    let (_missing_dir, missing) = plant_marked(image, None, &marker);
    fs::remove_file(&missing).unwrap();
    assert_image_refusal(&missing, "missing", None);

    let (_fragment_dir, fragment_path) = plant_marked(image, None, &marker);
    let fragment = &image[..16];
    fs::write(&fragment_path, fragment).unwrap();
    assert_image_refusal(&fragment_path, "truncated", Some(fragment));

    let (_short_dir, short_path) = plant_marked(image, None, &marker);
    let short = &image[..4096];
    fs::write(&short_path, short).unwrap();
    assert_image_refusal(&short_path, "truncated", Some(short));

    let (_wal_dir, wal_path) = plant_marked(image, Some(wal), &marker);
    fs::remove_file(&wal_path).unwrap();
    assert_image_refusal(&wal_path, "missing", None);
    assert_eq!(fs::read(sidecar(&wal_path, "-wal")).unwrap(), wal);
}

#[test]
fn zero_length_main_beside_a_prior_image_is_not_grown() {
    let image = include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture");
    let migrated = tempfile::tempdir().unwrap();
    let migrated_path = migrated.path().join("pending.db");
    fs::write(&migrated_path, image).unwrap();
    let conn = Connection::open(&migrated_path).unwrap();
    conn.finish_migration().unwrap();
    drop(conn);
    let preserved =
        fs::read(sidecar(&migrated_path, ".kizunasync-pre-turso").join("database")).unwrap();
    fs::write(&migrated_path, []).unwrap();
    assert_image_refusal(&migrated_path, "zero-length", Some(&[]));
    assert_eq!(
        fs::read(sidecar(&migrated_path, ".kizunasync-pre-turso").join("database")).unwrap(),
        preserved
    );

    let wrote = tempfile::tempdir().unwrap();
    let wrote_path = wrote.path().join("pending.db");
    let conn = Connection::open(&wrote_path).unwrap();
    conn.execute_batch(
        "CREATE TABLE pending(id TEXT PRIMARY KEY); INSERT INTO pending VALUES('queued')",
    )
    .unwrap();
    conn.finish_migration().unwrap();
    drop(conn);
    let wal = fs::read(sidecar(&wrote_path, "-wal")).unwrap();
    assert!(wal.len() >= 32);
    fs::write(&wrote_path, []).unwrap();
    assert_image_refusal(&wrote_path, "zero-length", Some(&[]));
    assert_eq!(fs::read(sidecar(&wrote_path, "-wal")).unwrap(), wal);
}

#[test]
fn malformed_marker_leaves_the_committed_image_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    let image = include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture");
    fs::write(&path, image).unwrap();
    fs::write(sidecar(&path, ".kizunasync-turso-v1"), b"partial").unwrap();
    let error = Connection::open(&path).err().unwrap().to_string();
    assert!(error.contains("invalid Turso migration marker"), "{error}");
    assert_eq!(fs::read(&path).unwrap(), image);
    assert_eq!(
        fs::read(sidecar(&path, ".kizunasync-turso-v1")).unwrap(),
        b"partial"
    );
}

#[test]
fn hot_journal_on_a_marked_image_preserves_bytes_and_refuses() {
    let marker = readiness_marker();
    let image = include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture");
    let (_dir, path) = plant_marked(image, None, &marker);
    let journal = [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];
    fs::write(sidecar(&path, "-journal"), journal).unwrap();
    let error = Connection::open(&path).err().unwrap().to_string();
    assert!(
        error.contains("unfinished SQLite rollback journal"),
        "{error}"
    );
    assert_eq!(fs::read(&path).unwrap(), image);
    assert_eq!(fs::read(sidecar(&path, "-journal")).unwrap(), journal);
    assert_eq!(
        fs::read(sidecar(&path, ".kizunasync-pre-turso").join("database")).unwrap(),
        image
    );
    assert_eq!(
        fs::read(sidecar(&path, ".kizunasync-turso-v1")).unwrap(),
        marker
    );
}

#[test]
fn stale_temporary_marker_does_not_replace_a_committed_image() {
    let marker = readiness_marker();
    let image = include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture");
    let (_dir, path) = plant_marked(image, None, &marker);
    let stale = b"stale temporary marker\n";
    fs::write(sidecar(&path, ".kizunasync-turso-v1.tmp"), stale).unwrap();
    assert_eq!(outbox_count(&path), 10);
    assert_eq!(outbox_count(&path), 10);
    assert_eq!(
        fs::read(sidecar(&path, ".kizunasync-turso-v1")).unwrap(),
        marker
    );
    assert_eq!(
        fs::read(sidecar(&path, ".kizunasync-turso-v1.tmp")).unwrap(),
        stale
    );
}

#[test]
fn temporary_marker_without_rename_still_opens_the_image() {
    let marker = readiness_marker();
    let image = include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture");
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    fs::write(&path, image).unwrap();
    fs::write(sidecar(&path, ".kizunasync-turso-v1.tmp"), &marker).unwrap();
    let conn = Connection::open(&path).unwrap();
    assert_eq!(
        conn.query_row::<i64>("SELECT count(*) FROM _kizunasync_outbox", [], |row| {
            row.get(0)
        })
        .unwrap(),
        10
    );
    assert_eq!(
        fs::read(sidecar(&path, ".kizunasync-pre-turso").join("database")).unwrap(),
        image
    );
    assert!(!sidecar(&path, ".kizunasync-turso-v1").exists());
    assert_eq!(
        fs::read(sidecar(&path, ".kizunasync-turso-v1.tmp")).unwrap(),
        marker
    );
    conn.finish_migration().unwrap();
    assert!(sidecar(&path, ".kizunasync-turso-v1").exists());
    assert!(!sidecar(&path, ".kizunasync-turso-v1.tmp").exists());
    drop(conn);
    assert_eq!(outbox_count(&path), 10);
}

#[test]
fn concurrent_first_open_releases_after_the_lock_holder_exits() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    let held = Connection::open(&path).unwrap();
    let before = path.exists().then(|| fs::read(&path).unwrap());
    let (sender, receiver) = std::sync::mpsc::channel();
    let contested = path.clone();
    std::thread::spawn(move || {
        let failed = Connection::open(&contested).is_err();
        let _ = sender.send(failed);
    });
    let failed = receiver
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    assert!(failed);
    match &before {
        Some(bytes) => assert_eq!(fs::read(&path).unwrap(), bytes.as_slice()),
        None => assert!(!path.exists()),
    }
    drop(held);
    let recovered = Connection::open(&path).unwrap();
    recovered.finish_migration().unwrap();
    drop(recovered);
    assert!(Connection::open(&path).is_ok());
}

#[test]
fn crash_around_lock_keeps_fixture_bytes_and_rows() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    let image = include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture");
    fs::write(&path, image).unwrap();
    let held = Connection::open(&path).unwrap();
    let live = fs::read(&path).unwrap();
    let preserved = fs::read(sidecar(&path, ".kizunasync-pre-turso").join("database")).unwrap();
    assert_eq!(preserved, image);
    let (sender, receiver) = std::sync::mpsc::channel();
    let contested = path.clone();
    std::thread::spawn(move || {
        let failed = Connection::open(&contested).is_err();
        let _ = sender.send(failed);
    });
    assert!(
        receiver
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap()
    );
    assert_eq!(fs::read(&path).unwrap(), live);
    assert_eq!(
        fs::read(sidecar(&path, ".kizunasync-pre-turso").join("database")).unwrap(),
        preserved
    );
    drop(held);
    assert_eq!(outbox_count(&path), 10);
    assert_eq!(outbox_count(&path), 10);
    assert_eq!(
        fs::read(sidecar(&path, ".kizunasync-pre-turso").join("database")).unwrap(),
        preserved
    );
}

#[test]
fn crash_after_snapshot_rename_retries_without_rewriting_the_backup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    let image = include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture");
    fs::write(&path, image).unwrap();
    // Residue from a crash during snapshot rename. The real stage uses a new name.
    let stage = sidecar(&path, ".kizunasync-pre-turso.1.1.tmp");
    fs::create_dir(&stage).unwrap();
    fs::write(stage.join("database"), b"partial rename").unwrap();
    let conn = Connection::open(&path).unwrap();
    let backup = sidecar(&path, ".kizunasync-pre-turso");
    assert_eq!(fs::read(backup.join("database")).unwrap(), image);
    assert_eq!(fs::read(stage.join("database")).unwrap(), b"partial rename");
    drop(conn);
    // Directory sync follows the rename. This residue has the snapshot and no marker.
    assert!(!sidecar(&path, ".kizunasync-turso-v1").exists());
    assert_eq!(outbox_count(&path), 10);
    assert_eq!(fs::read(backup.join("database")).unwrap(), image);
    let conn = Connection::open(&path).unwrap();
    conn.finish_migration().unwrap();
    drop(conn);
    assert_eq!(outbox_count(&path), 10);
    assert_eq!(fs::read(backup.join("database")).unwrap(), image);
}

fn copy_tree(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let dest = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_tree(&entry.path(), &dest);
        } else {
            fs::copy(entry.path(), dest).unwrap();
        }
    }
}

fn tree_bytes(dir: &Path) -> Vec<(String, Vec<u8>)> {
    let mut files = Vec::new();
    walk_tree(dir, "", &mut files);
    files.sort();
    files
}

fn walk_tree(directory: &Path, prefix: &str, files: &mut Vec<(String, Vec<u8>)>) {
    let mut entries = fs::read_dir(directory)
        .unwrap()
        .map(|entry| entry.unwrap())
        .collect::<Vec<_>>();
    entries.sort_by_key(fs::DirEntry::file_name);
    for entry in entries {
        let name = entry.file_name().into_string().unwrap();
        let relative = if prefix.is_empty() {
            name
        } else {
            format!("{prefix}/{name}")
        };
        if entry.file_type().unwrap().is_dir() {
            walk_tree(&entry.path(), &relative, files);
        } else {
            files.push((relative, fs::read(entry.path()).unwrap()));
        }
    }
}

fn assert_prior_image_survives(path: &Path, detail: &str) {
    let error = Connection::open(path).err().unwrap().to_string();
    assert!(
        error.contains(&format!("committed database image is {detail}")),
        "{error}"
    );
    assert!(!sidecar(path, ".kizunasync-turso-v1").exists());
    if detail == "missing" {
        assert!(!path.exists());
    } else {
        assert_eq!(fs::read(path).unwrap(), b"");
    }
}

#[test]
fn missing_or_empty_main_with_dirty_wal_is_not_replaced() {
    let wal =
        include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture-wal").as_slice();
    let missing_dir = tempfile::tempdir().unwrap();
    let missing = missing_dir.path().join("pending.db");
    fs::write(sidecar(&missing, "-wal"), wal).unwrap();
    assert_prior_image_survives(&missing, "missing");
    assert_eq!(fs::read(sidecar(&missing, "-wal")).unwrap(), wal);

    let empty_dir = tempfile::tempdir().unwrap();
    let empty = empty_dir.path().join("pending.db");
    fs::write(&empty, []).unwrap();
    fs::write(sidecar(&empty, "-wal"), wal).unwrap();
    assert_prior_image_survives(&empty, "zero-length");
    assert_eq!(fs::read(sidecar(&empty, "-wal")).unwrap(), wal);
}

#[test]
fn missing_main_keeps_a_completed_recovery_snapshot() {
    let source = tempfile::tempdir().unwrap();
    let source_path = source.path().join("pending.db");
    let image = include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture");
    fs::write(&source_path, image).unwrap();
    let conn = Connection::open(&source_path).unwrap();
    conn.finish_migration().unwrap();
    drop(conn);
    let snapshot = sidecar(&source_path, ".kizunasync-pre-turso");
    let saved = tree_bytes(&snapshot);
    assert_eq!(
        saved.iter().find(|(name, _)| name == "database").unwrap().1,
        image
    );

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    copy_tree(&snapshot, &sidecar(&path, ".kizunasync-pre-turso"));
    assert_prior_image_survives(&path, "missing");
    assert_eq!(tree_bytes(&sidecar(&path, ".kizunasync-pre-turso")), saved);
    assert!(!sidecar(&path, "-wal").exists());
}

#[test]
fn missing_main_keeps_a_temporary_snapshot_directory() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    let image = include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture");
    let stage = sidecar(&path, ".kizunasync-pre-turso.42.4242.tmp");
    fs::create_dir(&stage).unwrap();
    fs::write(stage.join("database"), image).unwrap();
    assert_prior_image_survives(&path, "missing");
    assert_eq!(fs::read(stage.join("database")).unwrap(), image);
}

#[test]
fn other_prior_sidecars_do_not_become_a_blank_database() {
    let marker = readiness_marker();
    let shm_dir = tempfile::tempdir().unwrap();
    let shm = shm_dir.path().join("pending.db");
    fs::write(sidecar(&shm, "-shm"), b"prior-shm").unwrap();
    assert_prior_image_survives(&shm, "missing");
    assert_eq!(fs::read(sidecar(&shm, "-shm")).unwrap(), b"prior-shm");

    let journal_dir = tempfile::tempdir().unwrap();
    let journal = journal_dir.path().join("pending.db");
    let journal_bytes = [0, 0, 0, 0, 0, 0, 0, 0, 9];
    fs::write(sidecar(&journal, "-journal"), journal_bytes).unwrap();
    assert_prior_image_survives(&journal, "missing");
    assert_eq!(
        fs::read(sidecar(&journal, "-journal")).unwrap(),
        journal_bytes
    );

    let temp_dir = tempfile::tempdir().unwrap();
    let temp = temp_dir.path().join("pending.db");
    fs::write(sidecar(&temp, ".kizunasync-turso-v1.tmp"), &marker).unwrap();
    assert_prior_image_survives(&temp, "missing");
    assert_eq!(
        fs::read(sidecar(&temp, ".kizunasync-turso-v1.tmp")).unwrap(),
        marker
    );
}

#[test]
fn unrelated_names_and_empty_sidecars_still_allow_creation() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    let foreign = dir.path().join("other.db.kizunasync-pre-turso.7.8.tmp");
    fs::create_dir(&foreign).unwrap();
    fs::write(foreign.join("database"), b"foreign").unwrap();
    let similar = sidecar(&path, ".kizunasync-pre-turso.nope.1.tmp");
    fs::create_dir(&similar).unwrap();
    fs::write(similar.join("database"), b"similar").unwrap();
    fs::write(sidecar(&path, "-wal"), []).unwrap();
    fs::write(sidecar(&path, ".kizunasync-turso.lock"), []).unwrap();
    fs::write(sidecar(&path, ".kizunasync-turso-v1.tmp"), []).unwrap();

    let conn = Connection::open(&path).unwrap();
    conn.execute_batch(
        "CREATE TABLE pending(id TEXT PRIMARY KEY); INSERT INTO pending VALUES('queued')",
    )
    .unwrap();
    conn.finish_migration().unwrap();
    drop(conn);
    assert_eq!(fs::read(foreign.join("database")).unwrap(), b"foreign");
    assert_eq!(fs::read(similar.join("database")).unwrap(), b"similar");
    let reopened = Connection::open(&path).unwrap();
    let id: String = reopened
        .query_row("SELECT id FROM pending", [], |row| row.get(0))
        .unwrap();
    assert_eq!(id, "queued");
    assert!(sidecar(&path, ".kizunasync-turso-v1").is_file());
}

#[test]
fn a_committed_non_database_header_is_refused_before_any_file_is_written() {
    let marker = readiness_marker();
    let bytes = vec![0; 4096];
    let (_dir, path) = plant_marked(&bytes, None, &marker);
    assert_image_refusal(&path, "invalid", Some(&bytes));
    assert!(!sidecar(&path, "-wal").exists());
}

#[cfg(unix)]
#[test]
fn a_dangling_marker_cannot_turn_a_lost_image_into_a_first_install() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    let marker = sidecar(&path, ".kizunasync-turso-v1");
    std::os::unix::fs::symlink(dir.path().join("lost-marker"), &marker).unwrap();
    assert!(Connection::open(&path).is_err());
    assert!(!path.exists());
    assert!(marker.is_symlink());
}

#[cfg(unix)]
#[test]
fn a_dangling_main_is_not_a_new_replica() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    let missing = dir.path().join("unmounted.db");
    std::os::unix::fs::symlink(&missing, &path).unwrap();
    assert!(Connection::open(&path).is_err());
    assert!(!missing.exists());
    assert!(path.is_symlink());
}

#[test]
fn publishing_a_marker_does_not_truncate_a_linked_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    let other = dir.path().join("other.db");
    fs::write(&other, b"preserve me").unwrap();
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch("CREATE TABLE edits(id INTEGER PRIMARY KEY)")
        .unwrap();
    fs::hard_link(&other, sidecar(&path, ".kizunasync-turso-v1.tmp")).unwrap();
    conn.finish_migration().unwrap();
    assert_eq!(fs::read(&other).unwrap(), b"preserve me");
}

fn reopen_dirty_wal(live_wal: Option<&[u8]>) -> (tempfile::TempDir, PathBuf) {
    let main = include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture");
    let wal = include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture-wal");
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pending.db");
    fs::write(&path, main).unwrap();
    fs::write(sidecar(&path, "-wal"), wal).unwrap();
    drop(Connection::open(&path).unwrap());
    let backup = sidecar(&path, ".kizunasync-pre-turso");
    assert_eq!(fs::read(backup.join("database")).unwrap(), main);
    assert_eq!(fs::read(backup.join("database-wal")).unwrap(), wal);
    assert!(!sidecar(&path, ".kizunasync-turso-v1").exists());
    // The snapshot is taken before Turso opens, so put those bytes back for the retry.
    fs::write(&path, main).unwrap();
    for suffix in ["-shm", "-journal"] {
        let extra = sidecar(&path, suffix);
        if extra.exists() {
            fs::remove_file(extra).unwrap();
        }
    }
    let live = sidecar(&path, "-wal");
    if let Some(bytes) = live_wal {
        fs::write(live, bytes).unwrap();
    } else if live.exists() {
        fs::remove_file(live).unwrap();
    }
    (dir, path)
}

#[test]
fn pre_marker_retry_refuses_a_dirty_wal_restored_without_its_frames() {
    let main =
        include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture").as_slice();
    let wal =
        include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture-wal").as_slice();
    assert_eq!(main.len(), 4096);
    assert!(wal.len() > 1);
    let shorter = &wal[..wal.len() - 1];
    let mut changed = wal.to_vec();
    changed[32] ^= 1;
    let cases = [None, Some(&[][..]), Some(shorter), Some(changed.as_slice())];
    for live_wal in cases {
        let (_dir, path) = reopen_dirty_wal(live_wal);
        let backup = sidecar(&path, ".kizunasync-pre-turso");
        let saved = tree_bytes(&backup);
        let error = Connection::open(&path).err().unwrap().to_string();
        assert!(error.contains("committed WAL is incomplete"), "{error}");
        assert!(!error.contains("rollback journal"), "{error}");
        assert_eq!(fs::read(&path).unwrap(), main);
        assert!(!sidecar(&path, ".kizunasync-turso-v1").exists());
        assert!(!sidecar(&path, ".kizunasync-turso-v1.tmp").exists());
        assert!(!sidecar(&path, "-shm").exists());
        assert!(!sidecar(&path, "-journal").exists());
        match live_wal {
            Some(bytes) => assert_eq!(fs::read(sidecar(&path, "-wal")).unwrap(), bytes),
            None => assert!(!sidecar(&path, "-wal").exists()),
        }
        assert_eq!(tree_bytes(&backup), saved);
        assert_eq!(fs::read(backup.join("database")).unwrap(), main);
        assert_eq!(fs::read(backup.join("database-wal")).unwrap(), wal);
    }
}

#[test]
fn intact_dirty_wal_retry_replays_ten_pending_rows() {
    let main =
        include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture").as_slice();
    let wal =
        include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture-wal").as_slice();
    let (_dir, path) = reopen_dirty_wal(Some(wal));
    let backup = sidecar(&path, ".kizunasync-pre-turso");
    let saved = tree_bytes(&backup);
    assert_eq!(outbox_count(&path), 10);
    let conn = Connection::open(&path).unwrap();
    conn.finish_migration().unwrap();
    drop(conn);
    assert!(sidecar(&path, ".kizunasync-turso-v1").is_file());
    assert_eq!(outbox_count(&path), 10);
    assert_eq!(tree_bytes(&backup), saved);
    assert_eq!(fs::read(backup.join("database")).unwrap(), main);
    assert_eq!(fs::read(backup.join("database-wal")).unwrap(), wal);
}

#[test]
fn checkpointed_main_retries_without_the_dirty_wal() {
    let original =
        include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture").as_slice();
    let wal =
        include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture-wal").as_slice();
    let closed =
        include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture").as_slice();
    assert_ne!(closed, original);
    let (_dir, path) = reopen_dirty_wal(None);
    fs::write(&path, closed).unwrap();
    assert!(!sidecar(&path, "-wal").exists());
    let backup = sidecar(&path, ".kizunasync-pre-turso");
    let saved = tree_bytes(&backup);
    assert_eq!(outbox_count(&path), 10);
    assert_eq!(tree_bytes(&backup), saved);
    assert_eq!(fs::read(backup.join("database")).unwrap(), original);
    assert_eq!(fs::read(backup.join("database-wal")).unwrap(), wal);
}

#[test]
fn changed_user_version_cannot_substitute_for_a_checkpoint() {
    let (_dir, path) = reopen_dirty_wal(None);
    let mut main = fs::read(&path).unwrap();
    main[63] ^= 1;
    fs::write(&path, &main).unwrap();
    let before = tree_bytes(&sidecar(&path, ".kizunasync-pre-turso"));
    let error = Connection::open(&path).err().unwrap().to_string();
    assert!(error.contains("committed WAL is incomplete"), "{error}");
    assert_eq!(fs::read(&path).unwrap(), main);
    assert_eq!(tree_bytes(&sidecar(&path, ".kizunasync-pre-turso")), before);
    assert!(!sidecar(&path, ".kizunasync-turso-v1").exists());
}

#[test]
fn rewritten_uncommitted_wal_tail_does_not_hide_the_last_good_commit() {
    let main = include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture");
    let wal = include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture-wal");
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("tail.db");
    let mut saved = wal.to_vec();
    saved.extend_from_slice(&wal[32..32 + 24 + 4096]);
    fs::write(&path, main).unwrap();
    fs::write(sidecar(&path, "-wal"), &saved).unwrap();
    drop(Connection::open(&path).unwrap());
    fs::write(&path, main).unwrap();
    fs::write(sidecar(&path, "-wal"), wal).unwrap();
    assert_eq!(outbox_count(&path), 10);
    let backup = sidecar(&path, ".kizunasync-pre-turso");
    assert_eq!(fs::read(backup.join("database-wal")).unwrap(), saved);
}

#[test]
fn checkpointed_pages_do_not_hide_an_older_committed_wal() {
    let closed = include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture");
    let wal = include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture-wal");
    // The first valid transaction creates the schema without the ten queued mutations.
    let stale = &wal[..140_112];
    let (_dir, path) = reopen_dirty_wal(Some(stale));
    fs::write(&path, closed).unwrap();
    let error = Connection::open(&path).err().unwrap().to_string();
    assert!(error.contains("committed WAL is incomplete"), "{error}");
    assert_eq!(fs::read(&path).unwrap(), closed);
    assert_eq!(fs::read(sidecar(&path, "-wal")).unwrap(), stale);
    assert!(!sidecar(&path, ".kizunasync-turso-v1").exists());
}

#[test]
fn checkpoint_after_index_creation_preserves_verified_mutations() {
    let wal = include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture-wal");
    for erase in [false, true] {
        let (_dir, path) = reopen_dirty_wal(Some(wal));
        let backup = sidecar(&path, ".kizunasync-pre-turso");
        let saved = tree_bytes(&backup);
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE INDEX _kizunasync_overwrites_winner ON _kizunasync_overwrites
            (table_name, pk, column_name, winner_mutation_id, winner_seq)",
        )
        .unwrap();
        if erase {
            conn.execute_batch("DELETE FROM _kizunasync_outbox WHERE seq = (SELECT min(seq) FROM _kizunasync_outbox)").unwrap();
        }
        let busy: i64 = conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
            .unwrap();
        assert_eq!(busy, 0);
        drop(conn);
        assert!(!sidecar(&path, ".kizunasync-turso-v1").exists());
        if erase {
            assert!(Connection::open(&path).is_err());
        } else {
            assert_eq!(outbox_count(&path), 10);
        }
        assert_eq!(tree_bytes(&backup), saved);
    }
}

#[test]
fn a_shorter_wal_that_repeats_checkpointed_pages_is_harmless() {
    use turso::core::storage::sqlite3_ondisk::{WalHeader, checksum_wal, read_u32};

    let closed = include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture");
    let header =
        &include_bytes!("../../../kizunasync-store/tests/fixtures/dirty-wal.fixture-wal")[..32];
    let wal_header = WalHeader {
        magic: read_u32(header, 0),
        page_size: 4096,
        ..WalHeader::default()
    };
    let native = cfg!(target_endian = "big") == (wal_header.magic & 1 != 0);
    let mut sum = (read_u32(header, 24), read_u32(header, 28));
    let mut wal = header.to_vec();
    let pages = u32::try_from(closed.len() / 4096).unwrap();
    for page in [4_u32, 18] {
        let start = (page as usize - 1) * 4096;
        let body = &closed[start..start + 4096];
        let commit = [page.to_be_bytes(), pages.to_be_bytes()].concat();
        sum = checksum_wal(&commit, &wal_header, sum, native);
        sum = checksum_wal(body, &wal_header, sum, native);
        wal.extend_from_slice(&commit);
        wal.extend_from_slice(&header[16..24]);
        wal.extend_from_slice(&sum.0.to_be_bytes());
        wal.extend_from_slice(&sum.1.to_be_bytes());
        wal.extend_from_slice(body);
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("client.db");
    fs::write(&path, closed).unwrap();
    fs::write(sidecar(&path, "-wal"), &wal).unwrap();
    drop(Connection::open(&path).unwrap());
    fs::write(&path, closed).unwrap();
    fs::write(sidecar(&path, "-wal"), &wal[..32 + 24 + 4096]).unwrap();
    assert_eq!(outbox_count(&path), 10);
}

#[test]
fn checkpoint_recovery_obeys_the_authoritative_page_count_over_padding() {
    let closed = include_bytes!("../../../kizunasync-store/tests/fixtures/closed.fixture");
    for stale in [false, true] {
        let (_dir, path) = reopen_dirty_wal(None);
        let mut padded = closed.to_vec();
        padded.extend_from_slice(&[0; 4096]);
        if stale {
            padded[92] ^= 1;
        }
        fs::write(&path, padded).unwrap();
        if stale {
            assert!(Connection::open(&path).is_err());
        } else {
            assert_eq!(outbox_count(&path), 10);
        }
    }
}
