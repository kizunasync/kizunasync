//! Reconciliation is all-or-nothing against the store.
//!
//! A reconcile applies compensating reverts, advances the exactly-once watermark,
//! journals the loss and only THEN clears the outbox. If a store fault lands in
//! between and those earlier writes survive, the next push replays mutations the
//! client already compensated. Same hazard on the pull side: a half-applied page
//! under an advanced cursor is a mirror that silently lost rows.
//!
//! The faults are a `SQLite` trigger that aborts one statement, or a meta value
//! a read refuses, and the oracle is a dump of every engine table: the boundary
//! under test is the `store.transaction(...)` wrapper each reconcile path opens.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::support::property::{check_cases, drive};
use crate::support::pull::page;
use async_trait::async_trait;
use kizunasync_db::{Connection, Value as Cell, params};
use kizunasync_engine::{
    ConflictMode, DEFAULT_ATTACHMENT_ATTEMPTS, EngineConfig, EngineDeps, EngineError,
    ProtocolRemote, ScriptedRemote, SyncEngine, SyncMode, TableConfig, error_catalog,
};
use kizunasync_protocol::{
    BatchOutcome, Conflict, Op, PullRequest, PullResponse, PushRequest, PushResponse, RowChange,
    Signal, Tombstone, Verdict,
};
use kizunasync_store::{LocalMutation, LocalStore};
use proptest::prelude::*;
use proptest::test_runner::TestCaseResult;
use serde_json::{Map, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

const INJECTED: &str = "injected store fault";

const PAGES: &str = "_kizunasync_pull_pages";

fn server_columns(pk: &str) -> Map<String, serde_json::Value> {
    let mut columns = Map::new();
    columns.insert("id".into(), json!(pk));
    columns.insert("owner_id".into(), json!("user-a"));
    columns.insert("title".into(), json!("from server"));
    columns
}

fn rows_page(cursor: &str, has_more: bool, pks: &[&str]) -> PullResponse {
    let mut answer = page(cursor, has_more, &[]);
    answer.rows = pks
        .iter()
        .map(|pk| RowChange {
            table: "todos".into(),
            pk: (*pk).into(),
            seq: cursor.into(),
            columns: server_columns(pk),
            deleted: false,
        })
        .collect();
    answer
}

fn tombstone(pk: &str, seq: &str) -> Tombstone {
    Tombstone {
        table: "todos".into(),
        pk: pk.into(),
        seq: seq.into(),
    }
}

fn signal_page(signal_type: &str) -> PullResponse {
    let mut answer = page("0", false, &[]);
    answer.signal = Some(Signal {
        signal_type: signal_type.into(),
    });
    answer
}

fn config() -> EngineConfig {
    let mut tables = BTreeMap::new();
    let mut params = Map::new();
    params.insert("owner_id".into(), json!("user-a"));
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
    EngineConfig {
        tables,
        schema_version: 1,
        default_limit: None,
        attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
        client_id: "c1".into(),
    }
}

/// A file-backed engine: the injected trigger has to live in the same database.
fn engine_at(path: &Path, remote: Arc<dyn ProtocolRemote>) -> SyncEngine {
    let store = LocalStore::open_path(path).expect("store");
    let deps = EngineDeps {
        now: Box::new(|| "2024-01-01T00:00:00.000Z".into()),
        now_millis: Box::new(|| 1_704_067_200_000),
        ..EngineDeps::default()
    };
    SyncEngine::new(store, config(), remote, deps)
}

/// Run DDL/queries on the engine's database from a second connection. Triggers
/// are schema objects, so they outlive the connection that created them.
fn with_raw<R>(path: &Path, work: impl FnOnce(&Connection) -> R) -> R {
    let conn = Connection::open(path).expect("open raw");
    work(&conn)
}

fn execute(path: &Path, sql: &str) {
    with_raw(path, |conn| conn.execute_batch(sql).expect("raw sql"));
}

fn meta(path: &Path, key: &str) -> String {
    with_raw(path, |conn| {
        conn.query_row(
            "SELECT value FROM _kizunasync_meta WHERE key = ?1",
            [key],
            |row| row.get::<_, String>(0),
        )
        .expect("meta key")
    })
}

#[derive(Default)]
struct Answers {
    pull: Option<PullResponse>,
    push: Option<PushResponse>,
}

/// Gives each call the same answer until the scenario changes it. No pull answer is a transport failure.
#[derive(Default)]
struct SetRemote(Mutex<Answers>);

impl SetRemote {
    fn answer_pull(&self, answer: Option<PullResponse>) {
        self.0.lock().expect("answers").pull = answer;
    }

    fn answer_push(&self, answer: PushResponse) {
        self.0.lock().expect("answers").push = Some(answer);
    }
}

#[async_trait]
impl ProtocolRemote for SetRemote {
    async fn pull(&self, _req: PullRequest) -> Result<PullResponse, EngineError> {
        let answer = self.0.lock().expect("answers").pull.clone();
        answer.ok_or_else(|| EngineError::remote("network down"))
    }

    async fn push(&self, _req: PushRequest) -> Result<PushResponse, EngineError> {
        let answer = self.0.lock().expect("answers").push.clone();
        Ok(answer.expect("a push the scenario did not plan"))
    }
}

// MARK: - A store fault at any write or read

#[derive(Clone, Copy, Debug, PartialEq)]
enum Scenario {
    VerdictPush,
    BatchAbort,
    ResetOnPush,
    OnePageCommit,
    TwoPageCommit,
    RehydrationBoundary,
    CheckpointExpired,
    ResetOnPull,
    TransportFailure,
}

const SCENARIOS: [Scenario; 9] = [
    Scenario::VerdictPush,
    Scenario::BatchAbort,
    Scenario::ResetOnPush,
    Scenario::OnePageCommit,
    Scenario::TwoPageCommit,
    Scenario::RehydrationBoundary,
    Scenario::CheckpointExpired,
    Scenario::ResetOnPull,
    Scenario::TransportFailure,
];

impl Scenario {
    const fn pushes(self) -> bool {
        matches!(
            self,
            Self::VerdictPush | Self::BatchAbort | Self::ResetOnPush
        )
    }

    /// The meta values the faulted call reads.
    const fn reads(self) -> &'static [&'static str] {
        match self {
            Self::VerdictPush | Self::BatchAbort | Self::ResetOnPush => &["soft_blocked"],
            Self::OnePageCommit | Self::TwoPageCommit | Self::RehydrationBoundary => {
                &["soft_blocked", "page_cursor", "rehydrating", "cursor"]
            }
            Self::CheckpointExpired | Self::ResetOnPull => &["soft_blocked", "page_cursor"],
            Self::TransportFailure => &["soft_blocked", "page_cursor", "rehydrating"],
        }
    }

    /// A write of this scenario that is not the first of its kind, so the ones before it have to roll back.
    const fn late_write(self) -> Option<&'static str> {
        match self {
            Self::VerdictPush => {
                Some("BEFORE DELETE ON _kizunasync_outbox WHEN OLD.mutation_id = 'm2'")
            }
            Self::OnePageCommit => Some("BEFORE INSERT ON _kizunasync_rows WHEN NEW.pk = 's2'"),
            _ => None,
        }
    }
}

struct Prepared {
    _dir: tempfile::TempDir,
    path: std::path::PathBuf,
    engine: SyncEngine,
}

fn queue_update(engine: &SyncEngine, mutation_id: &str, pk: &str, batch_id: Option<&str>) {
    engine
        .apply(LocalMutation {
            table: "todos".into(),
            pk: pk.into(),
            op: Op::Update,
            columns: Map::from_iter([("title".into(), json!("local"))]),
            transforms: None,
            precondition: None,
            batch_id: batch_id.map(str::to_string),
            hlc: None,
            mutation_id: Some(mutation_id.into()),
        })
        .expect("apply");
}

fn verdict(mutation_id: &str, reason: Option<&str>) -> Verdict {
    Verdict {
        mutation_id: mutation_id.into(),
        verdict: if reason.is_some() {
            "rejected"
        } else {
            "applied"
        }
        .into(),
        reason: reason.map(str::to_string),
        server_row: reason.is_none().then(|| server_columns("s0")),
    }
}

/// A store holding `s0` and `s1`, brought to the point where one call runs the scenario.
async fn prepare(scenario: Scenario) -> Result<Prepared, EngineError> {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("kizunasync.db");
    let remote = Arc::new(SetRemote::default());
    let engine = engine_at(&path, remote.clone());
    remote.answer_pull(Some(rows_page("1", false, &["s0", "s1"])));
    engine.pull_once().await?;

    let mut last_page = rows_page("9", false, &["s0", "s2"]);
    last_page.tombstones = vec![tombstone("s1", "9")];
    last_page.conflicts = Some(vec![Conflict {
        table: "todos".into(),
        pk: "s0".into(),
        column_name: "title".into(),
        loser_value: json!("mine"),
        winner_mutation_id: "peer".into(),
        conflict_mode: "arrival".into(),
        winner_seq: "9".into(),
    }]);
    let batch_id = (scenario == Scenario::BatchAbort).then_some("b");
    queue_update(&engine, "m1", "s0", batch_id);
    if scenario.pushes() {
        queue_update(&engine, "m2", "s1", batch_id);
    }
    let mut pushed = PushResponse {
        verdicts: None,
        signal: None,
        batch: None,
        unreadable: vec![],
    };
    match scenario {
        Scenario::VerdictPush => {
            pushed.verdicts = Some(vec![verdict("m1", None), verdict("m2", Some("CONSTRAINT"))]);
        }
        Scenario::BatchAbort => {
            pushed.batch = Some(BatchOutcome {
                outcome: "aborted".into(),
                offender_mutation_id: Some("m1".into()),
                reason: Some("CONSTRAINT".into()),
                server_row: Some(server_columns("s0")),
            });
        }
        Scenario::ResetOnPush => {
            pushed.signal = signal_page("RESET_REQUIRED").signal;
        }
        Scenario::OnePageCommit => remote.answer_pull(Some(last_page)),
        Scenario::TwoPageCommit => {
            remote.answer_pull(Some(rows_page("5", true, &["s3"])));
            engine.pull_once().await?;
            remote.answer_pull(Some(last_page));
        }
        Scenario::RehydrationBoundary => {
            remote.answer_pull(Some(signal_page("CHECKPOINT_EXPIRED")));
            engine.pull_once().await?;
            remote.answer_pull(Some(rows_page("9", false, &["s0"])));
        }
        Scenario::CheckpointExpired | Scenario::ResetOnPull | Scenario::TransportFailure => {
            remote.answer_pull(Some(rows_page("5", true, &["s3"])));
            engine.pull_once().await?;
            remote.answer_pull(match scenario {
                Scenario::CheckpointExpired => Some(signal_page("CHECKPOINT_EXPIRED")),
                Scenario::ResetOnPull => Some(signal_page("RESET_REQUIRED")),
                _ => None,
            });
        }
    }
    remote.answer_push(pushed);
    Ok(Prepared {
        _dir: dir,
        path,
        engine,
    })
}

/// The faulted call: `Ok`, or the code it failed with.
async fn run(scenario: Scenario, engine: &SyncEngine) -> Result<(), String> {
    let answered = if scenario.pushes() {
        engine.push_once().await
    } else {
        engine.pull_once().await
    };
    answered.map_err(|error| error.code())
}

type Dump = BTreeMap<String, Vec<String>>;

fn engine_tables(conn: &Connection) -> Vec<String> {
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .expect("tables");
    stmt.query_map([], |row| row.get::<_, String>(0))
        .expect("tables")
        .map(|name| name.expect("table name"))
        .filter(|name| name.starts_with("_kizunasync"))
        .collect()
}

/// Every row of every engine table.
fn dump(path: &Path) -> Dump {
    with_raw(path, |conn| {
        engine_tables(conn)
            .into_iter()
            .map(|table| {
                let mut stmt = conn
                    .prepare(&format!("SELECT * FROM {table}"))
                    .expect("dump");
                let mut rows: Vec<String> = stmt
                    .query_map([], |row| {
                        let cells: Vec<Cell> = (0..)
                            .map_while(|column| row.get::<_, Cell>(column).ok())
                            .collect();
                        Ok(format!("{cells:?}"))
                    })
                    .expect("dump")
                    .map(|row| row.expect("dumped row"))
                    .collect();
                rows.sort();
                (table, rows)
            })
            .collect()
    })
}

/// The `(table, operation, meta key)` of every write the scenario's call makes.
async fn writes_of(scenario: Scenario) -> Result<BTreeSet<(String, String, String)>, EngineError> {
    let prepared = prepare(scenario).await?;
    with_raw(&prepared.path, |conn| {
        conn.execute_batch("CREATE TABLE written (name TEXT, op TEXT, key TEXT)")
            .expect("log table");
        for table in engine_tables(conn) {
            for op in ["INSERT", "UPDATE", "DELETE"] {
                let key = match (table.as_str(), op) {
                    ("_kizunasync_meta", "DELETE") => "OLD.key",
                    ("_kizunasync_meta", _) => "NEW.key",
                    _ => "''",
                };
                conn.execute_batch(&format!(
                    "CREATE TRIGGER log_{op}_{table} AFTER {op} ON {table}
                     BEGIN INSERT INTO written VALUES ('{table}', '{op}', {key}); END"
                ))
                .expect("log trigger");
            }
        }
    });
    let _ = run(scenario, &prepared.engine).await;
    Ok(with_raw(&prepared.path, |conn| {
        let mut stmt = conn
            .prepare("SELECT name, op, key FROM written")
            .expect("log");
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .expect("log")
            .map(|write| write.expect("logged write"))
            .collect()
    }))
}

enum Fault {
    /// A trigger that aborts the writes its clause names.
    Write(String),
    /// A meta value replaced by a blob, which a text read refuses.
    Read(&'static str),
}

async fn faults_of(scenario: Scenario) -> Result<Vec<Fault>, EngineError> {
    let writes = writes_of(scenario).await?;
    let mut clauses: BTreeSet<String> = writes
        .into_iter()
        .map(|(table, op, key)| {
            if key.is_empty() {
                format!("BEFORE {op} ON {table}")
            } else {
                format!("BEFORE {op} ON {table} WHEN NEW.key = '{key}'")
            }
        })
        .collect();
    assert!(!clauses.is_empty(), "{scenario:?} writes nothing");
    clauses.extend(scenario.late_write().map(str::to_string));
    let reads = scenario.reads().iter().map(|key| Fault::Read(key));
    Ok(clauses.into_iter().map(Fault::Write).chain(reads).collect())
}

/// Install `fault` and answer the SQL that takes it away again.
fn inject(path: &Path, fault: &Fault) -> String {
    match fault {
        Fault::Write(clause) => {
            execute(
                path,
                &format!(
                    "CREATE TRIGGER fault {clause} BEGIN SELECT RAISE(ABORT, '{INJECTED}'); END"
                ),
            );
            "DROP TRIGGER fault".into()
        }
        Fault::Read(key) => {
            let stored = with_raw(path, |conn| {
                let sql = "SELECT value FROM _kizunasync_meta WHERE key = ?1";
                conn.query_row(sql, params![*key], |row| row.get::<_, String>(0))
                    .ok()
            });
            let spoiled = format!("INSERT INTO _kizunasync_meta VALUES ('{key}', X'00')");
            if let Some(value) = stored {
                execute(
                    path,
                    &format!("DELETE FROM _kizunasync_meta WHERE key = '{key}'"),
                );
                execute(path, &spoiled);
                format!("UPDATE _kizunasync_meta SET value = '{value}' WHERE key = '{key}'")
            } else {
                execute(path, &spoiled);
                format!("DELETE FROM _kizunasync_meta WHERE key = '{key}'")
            }
        }
    }
}

/// `after` is `before`, plus at most the one page the call received.
fn unchanged(before: &Dump, after: &Dump) -> bool {
    before.len() == after.len()
        && before.iter().all(|(table, rows)| {
            let kept = &after[table];
            if table != PAGES {
                return kept == rows;
            }
            rows.iter().all(|row| kept.contains(row)) && kept.len() <= rows.len() + 1
        })
}

async fn changes_nothing(scenario: Scenario) -> TestCaseResult {
    let twin = prepare(scenario).await?;
    let outcome = run(scenario, &twin.engine).await;
    let expected = dump(&twin.path);

    for (index, fault) in faults_of(scenario).await?.iter().enumerate() {
        let prepared = prepare(scenario).await?;
        let before = dump(&prepared.path);
        let events = prepared.engine.recent_event_names();
        let heal = inject(&prepared.path, fault);
        // The dump of an unreadable value is the faulted one.
        let faulted = match fault {
            Fault::Read(_) => dump(&prepared.path),
            Fault::Write(_) => before.clone(),
        };

        let code = run(scenario, &prepared.engine).await;

        prop_assert_eq!(
            code,
            Err(error_catalog::STORE.to_string()),
            "fault {} of {:?}",
            index,
            scenario
        );
        let after = dump(&prepared.path);
        prop_assert!(
            unchanged(&faulted, &after),
            "fault {index} of {scenario:?} left {after:?} over {faulted:?}"
        );
        prop_assert_eq!(prepared.engine.recent_event_names(), events);

        execute(&prepared.path, &heal);
        prop_assert_eq!(run(scenario, &prepared.engine).await, outcome.clone());
        prop_assert_eq!(dump(&prepared.path), expected.clone(), "{:?}", scenario);
    }
    Ok(())
}

#[test]
fn a_store_fault_at_any_write_changes_nothing_and_the_retry_converges() {
    for scenario in SCENARIOS {
        if let Err(error) = drive(changes_nothing(scenario)) {
            panic!("{scenario:?}: {error}");
        }
    }
}

// MARK: - A signalled answer

#[derive(Clone, Copy, Debug)]
enum Word {
    ResetRequired,
    CheckpointExpired,
    Unknown,
}

/// The committed rows, the staged pages, the signal and what rides on it, then the snapshot.
type Signalled = (
    Vec<usize>,
    Vec<Vec<usize>>,
    Word,
    (Vec<usize>, Vec<usize>, bool, u32),
    Vec<usize>,
);

fn named(keys: &[usize]) -> Vec<String> {
    let distinct: BTreeSet<String> = keys.iter().map(|key| format!("p{key}")).collect();
    distinct.into_iter().collect()
}

fn page_of(cursor: &str, has_more: bool, keys: &[usize]) -> PullResponse {
    let pks = named(keys);
    let pks: Vec<&str> = pks.iter().map(String::as_str).collect();
    rows_page(cursor, has_more, &pks)
}

fn last_cursor(remote: &ScriptedRemote) -> Option<String> {
    let last = remote.last_pull.lock().expect("lock").take();
    last.map(|request| request.cursor)
}

fn mirror(engine: &SyncEngine) -> Result<(String, String), EngineError> {
    Ok((
        format!("{:?}", engine.read_local_rows("todos")?),
        engine.get_checkpoint()?,
    ))
}

async fn applies_nothing((committed, staged, word, riding, snapshot): Signalled) -> TestCaseResult {
    let remote = Arc::new(ScriptedRemote::new());
    let engine = crate::support::push::engine_with(remote.clone());
    remote.enqueue_pull(page_of("1", false, &committed));
    engine.pull_once().await?;
    let mut requested_next = "1".to_string();
    for (n, keys) in staged.iter().enumerate() {
        requested_next = (n + 2).to_string();
        remote.enqueue_pull(page_of(&requested_next, true, keys));
        engine.pull_once().await?;
    }
    let before = mirror(&engine)?;

    let (rows, removed, has_more, cursor) = riding;
    let mut signalled = page_of(&cursor.to_string(), has_more, &rows);
    signalled.tombstones = named(&removed)
        .iter()
        .map(|pk| tombstone(pk, "9"))
        .collect();
    let name = match word {
        Word::ResetRequired => "RESET_REQUIRED",
        Word::CheckpointExpired => "CHECKPOINT_EXPIRED",
        Word::Unknown => "COFFEE_BREAK",
    };
    signalled.signal = signal_page(name).signal;
    remote.enqueue_pull(signalled);
    let answered = engine.pull_once().await;

    prop_assert_eq!(mirror(&engine)?, before.clone());
    last_cursor(&remote);
    match word {
        Word::ResetRequired => {
            answered?;
            engine.pull_once().await?;
            engine.sync_pull().await?;
            prop_assert_eq!(last_cursor(&remote), None);
        }
        Word::CheckpointExpired => {
            answered?;
            let mut fresh = page_of("20", false, &snapshot);
            for row in &mut fresh.rows {
                row.columns.insert("title".into(), json!("snapshot"));
            }
            let expected: Vec<_> = fresh
                .rows
                .iter()
                .map(|row| (row.pk.clone(), row.columns.clone()))
                .collect();
            remote.enqueue_pull(fresh);
            engine.pull_once().await?;
            prop_assert_eq!(last_cursor(&remote), Some("0".to_string()));
            let held: Vec<_> = engine
                .read_local_rows("todos")?
                .into_iter()
                .map(|row| (row.pk, row.columns))
                .collect();
            prop_assert_eq!(held, expected);
        }
        Word::Unknown => {
            let code = answered.map_err(|error| error.code());
            prop_assert_eq!(code, Err(error_catalog::UNKNOWN_SIGNAL.to_string()));
            engine.pull_once().await?;
            prop_assert_eq!(last_cursor(&remote), Some(requested_next));
        }
    }
    Ok(())
}

#[test]
fn a_signalled_answer_applies_nothing_whatever_else_it_carries() {
    let keys = || prop::collection::vec(0usize..6, 0..=3);
    let pinned: Vec<Signalled> = [Word::ResetRequired, Word::CheckpointExpired, Word::Unknown]
        .into_iter()
        .map(|word| {
            let riding = (vec![4, 5], vec![0], false, 50);
            (vec![0, 1], vec![vec![2]], word, riding, vec![1, 3])
        })
        .collect();
    let strategy = (
        keys(),
        prop::collection::vec(keys(), 0..=2),
        prop_oneof![
            Just(Word::ResetRequired),
            Just(Word::CheckpointExpired),
            Just(Word::Unknown)
        ],
        (keys(), keys(), any::<bool>(), 0u32..100),
        keys(),
    );

    check_cases(200, pinned, &strategy, |case| drive(applies_nothing(case)));
}

/// A committed rehydration boundary must not leave the keyset position and the
/// rehydration flag behind: the next page would be a SECOND snapshot replace and
/// would drop every row it does not carry.
#[tokio::test]
async fn a_committed_checkpoint_ends_the_pagination_sequence_atomically() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("kizunasync.db");
    let remote = Arc::new(SetRemote::default());
    remote.answer_pull(Some(rows_page("10", false, &["p1"])));
    let engine = engine_at(&path, remote);

    engine.pull_once().await.expect("commit");

    assert_eq!(meta(&path, "page_cursor"), "");
    assert_eq!(meta(&path, "rehydrating"), "0");
}
