//! A pending write stays visible whichever path resets its row.
//!
//! `apply()` writes a queued mutation onto the local row at once. Every path
//! that later replaces that row (a pull boundary, a push reconcile installing a
//! server row or reverting a rejected write, an atomic-batch abort, a dead
//! letter) wipes the pending effect with it, so each one must replay the queued
//! mutations over the row it installed, FIFO and without resurrecting a row a
//! tombstone removed (D-outbox-rebase).

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::support::property::{check_cases, drive};
use async_trait::async_trait;
use kizunasync_engine::{
    ConflictMode, DEFAULT_ATTACHMENT_ATTEMPTS, EngineConfig, EngineDeps, EngineError,
    ProtocolRemote, SyncEngine, SyncMode, TableConfig,
};
use kizunasync_protocol::{
    BatchOutcome, ColumnValues, Op, PullRequest, PullResponse, PushRequest, PushResponse,
    RowChange, Tombstone, Verdict,
};
use kizunasync_store::{LocalMutation, LocalStore, OutboxEntry, RejectionKind};
use proptest::prelude::*;
use proptest::test_runner::TestCaseResult;
use serde_json::{Map, Value, json};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::rc::{Rc, Weak};
use std::sync::{Arc, Mutex};

/// The dead-letter budget `sync()` spends on one head.
const BUDGET: usize = 5;

/// Replays scripted answers in order. An exhausted pull script answers an
/// empty page; an exhausted push script is a test that pushed more than it
/// planned, so it fails loud.
#[derive(Default)]
struct Script {
    pulls: Mutex<VecDeque<PullResponse>>,
    pushes: Mutex<VecDeque<Result<PushResponse, EngineError>>>,
    /// The mutation the server refuses for good. While it is set, a push led by
    /// any other write fails in transit, and the scripted answers wait.
    refused_for_good: Mutex<Option<String>>,
}

impl Script {
    fn pull(&self, page: PullResponse) {
        self.pulls.lock().unwrap().push_back(page);
    }

    fn push(&self, answer: Result<PushResponse, EngineError>) {
        self.pushes.lock().unwrap().push_back(answer);
    }

    fn refuse_for_good(&self, mutation_id: Option<&str>) {
        *self.refused_for_good.lock().unwrap() = mutation_id.map(str::to_string);
    }
}

#[async_trait]
impl ProtocolRemote for Script {
    async fn pull(&self, _req: PullRequest) -> Result<PullResponse, EngineError> {
        Ok(self
            .pulls
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| page("0", vec![])))
    }

    async fn push(&self, req: PushRequest) -> Result<PushResponse, EngineError> {
        if let Some(doomed) = self.refused_for_good.lock().unwrap().as_deref() {
            let head = req.batch.mutations.first().map(|m| m.mutation_id.as_str());
            return Err(if head == Some(doomed) {
                EngineError::permanent_remote("bad request")
            } else {
                EngineError::remote("network down")
            });
        }
        self.pushes
            .lock()
            .unwrap()
            .pop_front()
            .expect("a push the script did not plan")
    }
}

fn config() -> EngineConfig {
    let mut params = Map::new();
    params.insert("owner_id".into(), json!("u1"));
    let mut tables = BTreeMap::new();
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

fn engine_with(remote: Arc<Script>) -> SyncEngine {
    let deps = EngineDeps {
        now: Box::new(|| "2024-01-01T00:00:00.000Z".into()),
        now_millis: Box::new(|| 1_704_067_200_000),
        ..EngineDeps::default()
    };
    SyncEngine::new(
        LocalStore::open_in_memory().expect("store"),
        config(),
        remote,
        deps,
    )
}

/// The object `value` names, as a column map.
fn columns(value: Value) -> ColumnValues {
    match value {
        Value::Object(map) => map,
        other => panic!("columns must be an object, got {other}"),
    }
}

/// A server row of `todos` owned by `u1`, carrying `extra` on top.
fn server_row(extra: Value) -> ColumnValues {
    let mut row = columns(json!({ "owner_id": "u1" }));
    row.extend(columns(extra));
    row
}

fn page(cursor: &str, rows: Vec<RowChange>) -> PullResponse {
    PullResponse {
        cursor: cursor.into(),
        has_more: false,
        rows,
        tombstones: vec![],
        signal: None,
        conflicts: None,
        unreadable: vec![],
        unreadable_conflicts: vec![],
    }
}

fn pulled(pk: &str, seq: &str, row: ColumnValues) -> RowChange {
    RowChange {
        table: "todos".into(),
        pk: pk.into(),
        seq: seq.into(),
        columns: row,
        deleted: false,
    }
}

/// The server's copy of `p1` lands locally through a committed pull.
async fn seed(engine: &SyncEngine, remote: &Script, row: ColumnValues) {
    remote.pull(page("1", vec![pulled("p1", "1", row)]));
    engine.pull_once().await.expect("seed pull");
}

struct Write<'a> {
    mutation_id: &'a str,
    op: Op,
    columns: Value,
    transforms: Option<Value>,
    precondition: Option<Value>,
    batch_id: Option<&'a str>,
}

impl<'a> Write<'a> {
    const fn update(mutation_id: &'a str, columns: Value) -> Self {
        Self {
            mutation_id,
            op: Op::Update,
            columns,
            transforms: None,
            precondition: None,
            batch_id: None,
        }
    }

    const fn in_batch(mut self, batch_id: &'a str) -> Self {
        self.batch_id = Some(batch_id);
        self
    }

    fn apply(self, engine: &SyncEngine) {
        self.apply_to(engine, "p1");
    }

    fn apply_to(self, engine: &SyncEngine, pk: &str) {
        engine
            .apply(LocalMutation {
                table: "todos".into(),
                pk: pk.into(),
                op: self.op,
                columns: columns(self.columns),
                transforms: self.transforms.map(columns),
                precondition: self.precondition.map(columns),
                batch_id: self.batch_id.map(str::to_string),
                hlc: None,
                mutation_id: Some(self.mutation_id.into()),
            })
            .expect("apply");
    }
}

fn p1(engine: &SyncEngine) -> Option<ColumnValues> {
    engine
        .read_row("todos", "p1")
        .expect("read")
        .map(|row| row.columns)
}

fn verdicts(verdicts: Vec<Verdict>) -> PushResponse {
    PushResponse {
        verdicts: Some(verdicts),
        signal: None,
        batch: None,
        unreadable: vec![],
    }
}

fn applied(mutation_id: &str, server_row: Option<ColumnValues>) -> Verdict {
    Verdict {
        mutation_id: mutation_id.into(),
        verdict: "applied".into(),
        reason: None,
        server_row,
    }
}

fn rejected(mutation_id: &str, reason: &str, server_row: Option<ColumnValues>) -> Verdict {
    Verdict {
        mutation_id: mutation_id.into(),
        verdict: "rejected".into(),
        reason: Some(reason.into()),
        server_row,
    }
}

fn abort(offender: &str, server_row: Option<ColumnValues>) -> PushResponse {
    PushResponse {
        verdicts: None,
        signal: None,
        batch: Some(BatchOutcome {
            outcome: "aborted".into(),
            offender_mutation_id: Some(offender.into()),
            reason: Some("PRECONDITION".into()),
            server_row,
        }),
        unreadable: vec![],
    }
}

// MARK: - Atomic-batch abort

/// The abort reverts the batch's row, and the later write queued behind the
/// batch is still the local truth: through the abort, a failed later push, a
/// pull that does not carry the row, and a pull that does.
#[tokio::test]
async fn an_aborted_batch_keeps_a_later_pending_write_on_its_row_visible() {
    let remote = Arc::new(Script::default());
    let engine = engine_with(remote.clone());
    seed(&engine, &remote, server_row(json!({ "title": "orig" }))).await;
    Write::update("m1", json!({ "title": "one" }))
        .in_batch("b1")
        .apply(&engine);
    Write::update("m2", json!({ "title": "two" })).apply(&engine);

    remote.push(Ok(abort(
        "m1",
        Some(server_row(json!({ "title": "orig" }))),
    )));
    engine.push_once().await.expect("the abort reconciles");
    assert_eq!(p1(&engine), Some(server_row(json!({ "title": "two" }))));
    assert_eq!(engine.get_outbox_depth().unwrap(), 1);

    remote.push(Err(EngineError::remote("network down")));
    engine
        .push_once()
        .await
        .expect_err("the later push fails in transit");
    assert_eq!(p1(&engine), Some(server_row(json!({ "title": "two" }))));

    remote.pull(page("2", vec![]));
    engine.pull_once().await.expect("a pull without the row");
    assert_eq!(p1(&engine), Some(server_row(json!({ "title": "two" }))));

    remote.pull(page(
        "3",
        vec![pulled("p1", "3", server_row(json!({ "title": "orig" })))],
    ));
    engine.pull_once().await.expect("a pull carrying the row");
    assert_eq!(p1(&engine), Some(server_row(json!({ "title": "two" }))));
    assert_eq!(engine.get_outbox_depth().unwrap(), 1);
}

/// An abort that restores the row must not bring back a row a later queued
/// delete removed: the pending delete replays over the restored row.
#[tokio::test]
async fn an_abort_does_not_resurrect_a_row_a_pending_delete_removed() {
    let remote = Arc::new(Script::default());
    let engine = engine_with(remote.clone());
    seed(&engine, &remote, server_row(json!({ "title": "orig" }))).await;
    Write::update("m1", json!({ "title": "one" }))
        .in_batch("b1")
        .apply(&engine);
    Write {
        op: Op::Delete,
        ..Write::update("m2", json!({}))
    }
    .apply(&engine);

    remote.push(Ok(abort(
        "m1",
        Some(server_row(json!({ "title": "orig" }))),
    )));
    engine.push_once().await.expect("the abort reconciles");

    assert_eq!(p1(&engine), None);
    assert!(engine.has_tombstone("todos", "p1").unwrap());
    assert_eq!(engine.get_outbox_depth().unwrap(), 1);
}

/// An abort with no server row leaves the no-resurrection shadow, and a pending
/// update on that row stays queued without bringing the row back.
#[tokio::test]
async fn an_abort_without_a_server_row_keeps_the_row_gone_under_a_pending_update() {
    let remote = Arc::new(Script::default());
    let engine = engine_with(remote.clone());
    seed(&engine, &remote, server_row(json!({ "title": "orig" }))).await;
    Write::update("m1", json!({ "title": "one" }))
        .in_batch("b1")
        .apply(&engine);
    Write::update("m2", json!({ "title": "two" })).apply(&engine);

    remote.push(Ok(abort("m1", None)));
    engine.push_once().await.expect("the abort reconciles");

    assert_eq!(p1(&engine), None);
    assert_eq!(engine.get_outbox_depth().unwrap(), 1);
}

async fn empty_snapshot(engine: &SyncEngine, remote: &Script) {
    remote.pull(PullResponse {
        signal: Some(kizunasync_protocol::Signal {
            signal_type: "CHECKPOINT_EXPIRED".into(),
        }),
        ..page(&engine.get_checkpoint().unwrap(), vec![])
    });
    remote.pull(page("2", vec![]));
    engine.sync_pull().await.unwrap();
}

fn queue_delete_and_offender(engine: &SyncEngine) {
    Write {
        op: Op::Delete,
        ..Write::update("m1", json!({})).in_batch("b1")
    }
    .apply(engine);
    Write {
        op: Op::Insert,
        ..Write::update("m2", json!({"id": "p2", "title": "new"})).in_batch("b1")
    }
    .apply_to(engine, "p2");
}

#[tokio::test]
async fn an_aborted_delete_cannot_restore_a_row_absent_from_the_fresh_snapshot() {
    let remote = Arc::new(Script::default());
    let engine = engine_with(remote.clone());
    seed(&engine, &remote, server_row(json!({ "title": "orig" }))).await;
    queue_delete_and_offender(&engine);
    empty_snapshot(&engine, &remote).await;
    assert_eq!(p1(&engine), None);
    assert_eq!(engine.list_outbox(1).unwrap()[0].pre_image, None);

    // Only the offender gets the server row. The other delete rolls back from its pre-image.
    remote.push(Ok(abort("m2", None)));
    engine.push_once().await.unwrap();
    assert_eq!(p1(&engine), None);
    assert!(engine.read_row("todos", "p2").unwrap().is_none());
    assert_eq!(engine.get_outbox_depth().unwrap(), 0);
}

#[test]
fn empty_snapshots_preserve_the_local_insert_an_aborted_delete_must_restore() {
    check_cases(24, vec![(1, 0)], &(1..=3, 0..=4), |(rounds, edits)| {
        drive(async {
            let remote = Arc::new(Script::default());
            let engine = engine_with(remote.clone());
            remote.pull(page("1", vec![]));
            engine.pull_once().await?;
            let mut expected = json!({"id": "p1", "title": "local"});
            Write {
                op: Op::Insert,
                ..Write::update("add", expected.clone())
            }
            .apply(&engine);
            let mut accepted = vec![applied("add", None)];
            for index in 0..edits {
                let id = format!("edit{index}");
                Write::update(&id, json!({"n": index})).apply(&engine);
                expected["n"] = json!(index);
                accepted.push(applied(&id, None));
            }
            queue_delete_and_offender(&engine);
            for _ in 0..rounds {
                empty_snapshot(&engine, &remote).await;
                prop_assert_eq!(p1(&engine), None);
            }
            remote.push(Ok(verdicts(accepted)));
            engine.push_once().await?;
            prop_assert_eq!(p1(&engine), None);
            remote.push(Ok(abort("m2", None)));
            engine.push_once().await?;
            prop_assert_eq!(p1(&engine), Some(columns(expected)));
            prop_assert_eq!(engine.get_outbox_depth()?, 0);
            Ok(())
        })
    });
}

#[test]
fn empty_snapshots_do_not_replay_stale_updates_into_a_new_insert() {
    let history = (1..=3, 1_usize..=4, any::<bool>());
    let pinned = vec![(1, 1, false), (1, 1, true)];
    check_cases(24, pinned, &history, |(rounds, edits, visible)| {
        drive(async {
            let remote = Arc::new(Script::default());
            let engine = engine_with(remote.clone());
            seed(&engine, &remote, server_row(json!({"title": "old"}))).await;
            for index in 0..edits {
                Write::update(&format!("edit{index}"), json!({"note": index})).apply(&engine);
            }
            empty_snapshot(&engine, &remote).await;
            prop_assert_eq!(p1(&engine), None);
            let new = json!({"id": "p1", "title": "new"});
            Write {
                op: Op::Insert,
                ..Write::update("add", new.clone())
            }
            .apply(&engine);
            for _ in 0..rounds {
                empty_snapshot(&engine, &remote).await;
                prop_assert_eq!(p1(&engine), Some(columns(new.clone())));
                let queued = engine.list_outbox(10)?;
                prop_assert_eq!(queued.len(), edits + 1);
                prop_assert!(queued.iter().all(|entry| entry.pre_image.is_none()));
            }

            let mut reply: Vec<_> = (0..edits)
                .map(|index| rejected(&format!("edit{index}"), "RLS_DENIED", None))
                .collect();
            reply.push(applied("add", None));
            remote.push(Ok(verdicts(reply)));
            engine.push_once().await?;
            prop_assert_eq!(engine.get_outbox_depth()?, 0);
            prop_assert_eq!(engine.list_rejections(false)?.len(), edits);
            // A replay can acknowledge the insert after the row has left the caller's scope.
            prop_assert_eq!(p1(&engine), None);
            let mut answer = page("3", vec![]);
            let expected = visible.then(|| columns(new));
            if let Some(row) = &expected {
                answer.rows.push(pulled("p1", "3", row.clone()));
            } else {
                answer.tombstones.push(Tombstone {
                    table: "todos".into(),
                    pk: "p1".into(),
                    seq: "3".into(),
                });
            }
            remote.pull(answer);
            engine.pull_once().await?;
            prop_assert_eq!(p1(&engine), expected);
            Ok(())
        })
    });
}

// MARK: - Per-mutation verdicts

/// A rejected write reverts the row to the server's copy, and the next write
/// of the same batch, which the server applied, is laid back over it.
#[tokio::test]
async fn a_rejected_write_keeps_the_applied_later_write_of_the_same_batch() {
    let remote = Arc::new(Script::default());
    let engine = engine_with(remote.clone());
    seed(
        &engine,
        &remote,
        server_row(json!({ "title": "orig", "note": null })),
    )
    .await;
    Write {
        precondition: Some(json!({ "title": "x" })),
        ..Write::update("m1", json!({ "title": "three" }))
    }
    .apply(&engine);
    Write::update("m2", json!({ "note": "four" })).apply(&engine);

    remote.push(Ok(verdicts(vec![
        rejected(
            "m1",
            "PRECONDITION",
            Some(server_row(json!({ "title": "orig", "note": null }))),
        ),
        applied("m2", None),
    ])));
    engine.push_once().await.expect("the verdicts reconcile");

    assert_eq!(
        p1(&engine),
        Some(server_row(json!({ "title": "orig", "note": "four" })))
    );
    assert_eq!(engine.get_outbox_depth().unwrap(), 0);
    let journal = engine.list_rejections(false).unwrap();
    assert_eq!(journal.len(), 1);
    assert_eq!(journal[0].mutation_id, "m1");
    assert_eq!(journal[0].kind, RejectionKind::Rejected);
}

/// Only a write the server applied AFTER the row was reset is laid back over
/// it: a server row rendered after an applied increment already counts that
/// increment, and replaying it would count it twice.
#[tokio::test]
async fn an_applied_write_ahead_of_the_reset_is_not_replayed_onto_the_server_row() {
    let remote = Arc::new(Script::default());
    let engine = engine_with(remote.clone());
    seed(&engine, &remote, server_row(json!({ "likes": 0 }))).await;
    Write {
        transforms: Some(json!({ "likes": { "op": "increment", "by": 1 } })),
        ..Write::update("m1", json!({}))
    }
    .apply(&engine);
    Write {
        precondition: Some(json!({ "title": "x" })),
        ..Write::update("m2", json!({ "title": "t" }))
    }
    .apply(&engine);

    remote.push(Ok(verdicts(vec![
        applied("m1", None),
        rejected(
            "m2",
            "PRECONDITION",
            Some(server_row(json!({ "likes": 1 }))),
        ),
    ])));
    engine.push_once().await.expect("the verdicts reconcile");

    assert_eq!(p1(&engine), Some(server_row(json!({ "likes": 1 }))));
}

/// An applied verdict that installs the server's row resets it too: a write
/// still queued behind the pushed slice is laid back over that row.
#[tokio::test]
async fn an_applied_server_row_keeps_a_later_pending_write_on_its_row_visible() {
    let remote = Arc::new(Script::default());
    let engine = engine_with(remote.clone());
    seed(&engine, &remote, server_row(json!({ "title": "orig" }))).await;
    Write::update("m1", json!({ "title": "one" }))
        .in_batch("b1")
        .apply(&engine);
    Write::update("m2", json!({ "title": "two" })).apply(&engine);

    remote.push(Ok(verdicts(vec![applied(
        "m1",
        Some(server_row(json!({ "title": "one" }))),
    )])));
    engine.push_once().await.expect("the verdict reconciles");

    assert_eq!(p1(&engine), Some(server_row(json!({ "title": "two" }))));
    assert_eq!(engine.get_outbox_depth().unwrap(), 1);
}

// MARK: - Dead letter

/// Dropping the head reverts its row to the head's pre-image, and the later
/// write on that row, still queued, is laid back over it.
#[tokio::test]
async fn dead_lettering_a_write_keeps_a_later_pending_write_on_its_row_visible() {
    let remote = Arc::new(Script::default());
    let engine = engine_with(remote.clone());
    seed(
        &engine,
        &remote,
        server_row(json!({ "title": "orig", "note": null })),
    )
    .await;
    Write::update("m1", json!({ "title": "one" }))
        .in_batch("b1")
        .apply(&engine);
    Write::update("m2", json!({ "note": "two" })).apply(&engine);

    for _ in 0..BUDGET {
        remote.push(Err(EngineError::permanent_remote("bad request")));
    }
    // After the drop the loop pushes the survivor, which fails in transit.
    remote.push(Err(EngineError::remote("network down")));
    for _ in 0..BUDGET {
        let _ = engine.sync().await;
    }

    let dropped = engine.list_dead_letters().unwrap();
    assert_eq!(dropped.len(), 1);
    assert_eq!(dropped[0].mutation_id, "m1");
    assert_eq!(
        p1(&engine),
        Some(server_row(json!({ "title": "orig", "note": "two" })))
    );
    assert_eq!(engine.get_outbox_depth().unwrap(), 1);
}

const KEYS: [&str; 3] = ["p1", "p2", "p3"];
const COLS: [&str; 3] = ["title", "note", "flag"];

/// The rows by key; `None` for a key that holds no row.
type Rows = BTreeMap<String, Option<ColumnValues>>;

/// What the server answers to one write.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Answer {
    Applied,
    AppliedWithRow,
    Rejected,
}

#[derive(Clone, Debug)]
struct Planned {
    key: usize,
    op: Op,
    cols: Vec<(usize, String)>,
    batch: Option<u8>,
    answer: Answer,
}

fn planned() -> impl Strategy<Value = Planned> {
    (
        0..KEYS.len(),
        prop_oneof![Just(Op::Insert), Just(Op::Update), Just(Op::Delete)],
        prop::collection::vec((0..COLS.len(), "[a-z]{1,3}"), 1..3),
        prop_oneof![Just(None), Just(Some(0u8)), Just(Some(1u8))],
        prop_oneof![
            Just(Answer::Applied),
            Just(Answer::AppliedWithRow),
            Just(Answer::Rejected)
        ],
    )
        .prop_map(|(key, op, cols, batch, answer)| Planned {
            key,
            op,
            cols,
            batch,
            answer,
        })
}

/// Two writes of one row, the first refused and the second the head of the
/// second push, then a third that stays queued behind them.
fn refused_then_dropped() -> Vec<Planned> {
    let write = |column: usize, text: &str, batch, answer| Planned {
        key: 0,
        op: Op::Update,
        cols: vec![(column, text.into())],
        batch,
        answer,
    };
    vec![
        write(0, "refused", None, Answer::Rejected),
        write(0, "later", Some(0), Answer::Applied),
        write(1, "kept", Some(1), Answer::Applied),
    ]
}

/// The writes of a case, and which of its [`drop_rounds`] drops the head.
fn case_strategy() -> impl Strategy<Value = (Vec<Planned>, Option<usize>)> {
    prop_oneof![
        4 => (
            prop::collection::vec(planned(), 1..9),
            prop::option::of(0..8usize)
        ),
        1 => prop::collection::vec(planned(), 0..4).prop_map(|extra| {
            let mut writes = refused_then_dropped();
            writes.extend(extra);
            (writes, Some(1))
        }),
    ]
}

/// The push rounds before which dropping the head leaves later writes queued.
/// A batched head is dropped whole, so it needs a later run.
fn drop_rounds(writes: &[Planned]) -> Vec<usize> {
    let runs: Vec<&[Planned]> = writes.chunk_by(|a, b| a.batch == b.batch).collect();
    runs.iter()
        .enumerate()
        .filter(|(round, run)| {
            round + 1 < runs.len() || (run.len() > 1 && run.iter().all(|w| w.batch.is_none()))
        })
        .map(|(round, _)| round)
        .collect()
}

fn cols_of(pairs: &[(usize, String)]) -> ColumnValues {
    pairs
        .iter()
        .map(|(col, value)| (COLS[*col].into(), json!(value)))
        .collect()
}

/// The server's row with the queued writes to `pk` replayed over it in order.
fn overlay_visible(
    server: &Rows,
    queue: &[(String, Op, ColumnValues)],
    pk: &str,
) -> Option<ColumnValues> {
    let mut row = server.get(pk).cloned().flatten();
    let mut tombstone = matches!(server.get(pk), Some(None));
    let mut own_delete = false;
    for (key, op, columns) in queue {
        if key != pk {
            continue;
        }
        match op {
            Op::Delete => {
                if !tombstone {
                    own_delete = true;
                }
                row = None;
                tombstone = true;
            }
            Op::Insert | Op::Update => {
                if tombstone && !own_delete {
                    continue;
                }
                let mut next = row.clone().unwrap_or_default();
                next.extend(columns.clone());
                row = Some(next);
                tombstone = false;
            }
        }
    }
    row
}

fn apply_accepted(server: &mut Rows, write: &Planned) {
    let pk = KEYS[write.key];
    if write.op == Op::Delete {
        server.insert(pk.into(), None);
        return;
    }
    let mut next = server.get(pk).cloned().flatten().unwrap_or_default();
    next.extend(cols_of(&write.cols));
    server.insert(pk.into(), Some(next));
}

/// The device under test, the server's rows, and the rows the device must show.
struct Replica {
    engine: SyncEngine,
    remote: Arc<Script>,
    server: Rows,
    local: Rows,
    planned: BTreeMap<String, Planned>,
}

impl Replica {
    async fn seeded() -> Self {
        let remote = Arc::new(Script::default());
        let engine = engine_with(remote.clone());
        let server: Rows = KEYS
            .iter()
            .map(|pk| ((*pk).into(), Some(server_row(json!({ "title": "orig" })))))
            .collect();
        let rows = KEYS.iter().zip(1..).map(|(pk, seq)| {
            let row = server_row(json!({ "title": "orig" }));
            pulled(pk, &seq.to_string(), row)
        });
        remote.pull(page("1", rows.collect()));
        engine.pull_once().await.unwrap();
        Self {
            engine,
            remote,
            local: server.clone(),
            server,
            planned: BTreeMap::new(),
        }
    }

    /// Queue `writes` on the device; an insert of a visible row is an update.
    fn queue(&mut self, writes: Vec<Planned>) -> TestCaseResult {
        for (index, mut write) in writes.into_iter().enumerate() {
            let pk = KEYS[write.key];
            if write.op == Op::Insert && self.engine.read_row("todos", pk).unwrap().is_some() {
                write.op = Op::Update;
            }
            let columns = if write.op == Op::Delete {
                ColumnValues::new()
            } else {
                cols_of(&write.cols)
            };
            let mutation_id = format!("m{index}");
            self.engine
                .apply(LocalMutation {
                    table: "todos".into(),
                    pk: pk.into(),
                    op: write.op,
                    columns,
                    transforms: None,
                    precondition: None,
                    batch_id: write.batch.map(|id| format!("b{id}")),
                    hlc: None,
                    mutation_id: Some(mutation_id.clone()),
                })
                .unwrap();
            self.planned.insert(mutation_id, write);
        }
        let every_key = KEYS.iter().map(|pk| (*pk).to_string()).collect();
        self.restamp(&every_key, "after the writes")
    }

    /// Recompute the rows of `reset`, then compare every row with the device.
    fn restamp(&mut self, reset: &BTreeSet<String>, stage: &str) -> TestCaseResult {
        let queue: Vec<_> = self
            .queued()
            .into_iter()
            .map(|entry| (entry.pk, entry.op, entry.columns))
            .collect();
        for pk in reset {
            let row = overlay_visible(&self.server, &queue, pk);
            self.local.insert(pk.clone(), row);
        }
        self.assert_local(stage)
    }

    fn assert_local(&self, stage: &str) -> TestCaseResult {
        for pk in KEYS {
            let shown = self.engine.read_row("todos", pk).unwrap();
            prop_assert_eq!(
                shown.map(|row| row.columns),
                self.local.get(pk).cloned().flatten(),
                "{} {}",
                pk,
                stage
            );
        }
        Ok(())
    }

    fn queued(&self) -> Vec<OutboxEntry> {
        self.engine.list_outbox(20).unwrap()
    }

    /// The queued writes the next push sends.
    fn head_run(&self) -> Vec<OutboxEntry> {
        let mut queued = self.queued();
        let head = queued.first().and_then(|entry| entry.batch_id.clone());
        let run = queued.iter().take_while(|e| e.batch_id == head).count();
        queued.truncate(run);
        queued
    }

    async fn drain(&mut self, mut drop_round: Option<usize>) -> TestCaseResult {
        let mut round = 0;
        while self.engine.get_outbox_depth().unwrap() > 0 {
            if drop_round == Some(round) {
                drop_round = None;
                self.dead_letter_head().await?;
                continue;
            }
            self.push_round().await?;
            round += 1;
        }
        Ok(())
    }

    async fn push_round(&mut self) -> TestCaseResult {
        let sent = self.head_run();
        let answers = self.decide(&sent);
        let offender = sent
            .iter()
            .zip(&answers)
            .find(|(_, answer)| **answer == Answer::Rejected)
            .map(|(entry, _)| entry);
        let reset = match offender {
            Some(offender) if offender.batch_id.is_some() => self.abort(&sent, offender),
            _ => self.answer_each(&sent, &answers),
        };
        self.engine.push_once().await.unwrap();
        self.restamp(&reset, "after a push")
    }

    /// The answer to each write of one push, in order. A write to a key with no
    /// row is refused, and an accepted delete leaves its key with none.
    fn decide(&self, sent: &[OutboxEntry]) -> Vec<Answer> {
        let mut absent: BTreeSet<&str> = self
            .server
            .iter()
            .filter(|(_, row)| row.is_none())
            .map(|(pk, _)| pk.as_str())
            .collect();
        sent.iter()
            .map(|entry| {
                let write = &self.planned[&entry.mutation_id];
                if absent.contains(entry.pk.as_str()) {
                    Answer::Rejected
                } else if write.op == Op::Delete && write.answer != Answer::Rejected {
                    absent.insert(&entry.pk);
                    Answer::Applied
                } else {
                    write.answer
                }
            })
            .collect()
    }

    /// Script the abort of the batch `sent`, and answer the keys it resets.
    fn abort(&self, sent: &[OutboxEntry], offender: &OutboxEntry) -> BTreeSet<String> {
        let deleted_by_the_batch = sent
            .iter()
            .take_while(|entry| entry.mutation_id != offender.mutation_id)
            .any(|entry| entry.pk == offender.pk && entry.op == Op::Delete);
        let held = self.server.get(&offender.pk).cloned().flatten();
        let row = held.filter(|_| !deleted_by_the_batch);
        self.remote.push(Ok(abort(&offender.mutation_id, row)));
        sent.iter().map(|entry| entry.pk.clone()).collect()
    }

    /// Script one verdict per write of `sent`, and answer the keys they reset.
    fn answer_each(&mut self, sent: &[OutboxEntry], answers: &[Answer]) -> BTreeSet<String> {
        let mut reset = BTreeSet::new();
        let verdicts_sent = sent
            .iter()
            .zip(answers)
            .map(|(entry, answer)| self.answer_one(entry, *answer, &mut reset))
            .collect();
        self.remote.push(Ok(verdicts(verdicts_sent)));
        reset
    }

    fn answer_one(
        &mut self,
        entry: &OutboxEntry,
        answer: Answer,
        reset: &mut BTreeSet<String>,
    ) -> Verdict {
        match answer {
            Answer::Applied => {
                apply_accepted(&mut self.server, &self.planned[&entry.mutation_id]);
                applied(&entry.mutation_id, None)
            }
            Answer::AppliedWithRow => {
                let row = server_row(json!({ "title": "from-server" }));
                self.server.insert(entry.pk.clone(), Some(row.clone()));
                reset.insert(entry.pk.clone());
                applied(&entry.mutation_id, Some(row))
            }
            Answer::Rejected => {
                let row = self.server.get(&entry.pk).cloned().flatten();
                reset.insert(entry.pk.clone());
                rejected(&entry.mutation_id, "CONSTRAINT", row)
            }
        }
    }

    /// Fail the head for good until the budget drops it: one write, or the
    /// whole batch at the head.
    async fn dead_letter_head(&mut self) -> TestCaseResult {
        let mut doomed = self.head_run();
        if doomed[0].batch_id.is_none() {
            doomed.truncate(1);
        }
        let depth = self.engine.get_outbox_depth().unwrap();
        self.remote.refuse_for_good(Some(&doomed[0].mutation_id));
        for _ in 0..BUDGET {
            let _ = self.engine.sync().await;
        }
        self.remote.refuse_for_good(None);

        let dropped: BTreeSet<String> = self
            .engine
            .list_dead_letters()
            .unwrap()
            .into_iter()
            .map(|entry| entry.mutation_id)
            .collect();
        let expected: BTreeSet<String> = doomed.iter().map(|e| e.mutation_id.clone()).collect();
        prop_assert_eq!(dropped, expected);
        let left = self.engine.get_outbox_depth().unwrap();
        prop_assert_eq!(left, depth - doomed.len());
        prop_assert!(left > 0);
        let reset = doomed.into_iter().map(|entry| entry.pk).collect();
        self.restamp(&reset, "after the dead letter")
    }

    async fn settle(&mut self) -> TestCaseResult {
        self.remote.pull(page("9", vec![]));
        self.engine.pull_once().await.unwrap();
        self.assert_local("after the settling pull")
    }
}

async fn run_case(writes: Vec<Planned>, drop_pick: Option<usize>) -> TestCaseResult {
    let rounds = drop_rounds(&writes);
    let drop_round = drop_pick
        .and_then(|pick| pick.checked_rem(rounds.len()))
        .map(|index| rounds[index]);
    let mut replica = Replica::seeded().await;
    replica.queue(writes)?;
    replica.drain(drop_round).await?;
    replica.settle().await
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(200))]

    #[test]
    fn a_refused_write_leaves_no_trace_on_the_device((writes, drop_pick) in case_strategy()) {
        drive(run_case(writes, drop_pick))?;
    }
}

// MARK: - Edits made while a push is in flight

const EDITED_KEYS: [&str; 2] = ["p0", "p1"];
const COLUMNS: [&str; 2] = ["a", "b"];

/// A write to one column of one key: an insert of a key nobody used yet, otherwise an update or a delete of the live row.
#[derive(Clone, Copy, Debug)]
struct Edit {
    key: usize,
    column: usize,
    delete: bool,
}

#[derive(Clone, Debug)]
enum Turn {
    Local(Edit),
    Elsewhere(Edit),
    Push(Vec<Edit>),
    Pull,
}

/// The server, and what the device is known to have seen and queued.
#[derive(Default)]
struct World {
    server: BTreeMap<String, (u64, Option<ColumnValues>)>,
    seq: u64,
    writes: u64,
    used: BTreeSet<String>,
    seen: BTreeMap<String, Option<ColumnValues>>,
    staged: Vec<(String, Option<ColumnValues>)>,
    queue: Vec<(String, String, Op, ColumnValues)>,
    in_flight: Vec<Edit>,
}

impl World {
    fn store(&mut self, pk: &str, row: Option<ColumnValues>) {
        self.seq += 1;
        self.used.insert(pk.to_string());
        self.server.insert(pk.to_string(), (self.seq, row));
    }

    /// The op and columns `edit` asks of a row that is `live`, or `None` for a key that is gone.
    fn ask(&mut self, edit: Edit, live: bool) -> Option<(&'static str, Op, ColumnValues)> {
        let pk = EDITED_KEYS[edit.key];
        self.writes += 1;
        let value = format!("v{}", self.writes);
        let mut written = columns(json!({ COLUMNS[edit.column]: value }));
        if live && edit.delete {
            return Some((pk, Op::Delete, ColumnValues::new()));
        }
        if live {
            return Some((pk, Op::Update, written));
        }
        if self.used.contains(pk) {
            return None;
        }
        written.extend(server_row(json!({ "id": pk })));
        Some((pk, Op::Insert, written))
    }

    fn local(&mut self, engine: &SyncEngine, edit: Edit) -> Result<(), EngineError> {
        let live = engine.read_row("todos", EDITED_KEYS[edit.key])?.is_some();
        let Some((pk, op, written)) = self.ask(edit, live) else {
            return Ok(());
        };
        let id = format!("m{}", self.writes);
        engine.apply(LocalMutation {
            table: "todos".into(),
            pk: pk.into(),
            op,
            columns: written.clone(),
            transforms: None,
            precondition: None,
            batch_id: None,
            hlc: None,
            mutation_id: Some(id.clone()),
        })?;
        self.used.insert(pk.to_string());
        self.queue.push((id, pk.to_string(), op, written));
        Ok(())
    }

    fn elsewhere(&mut self, edit: Edit) {
        let current = self
            .server
            .get(EDITED_KEYS[edit.key])
            .and_then(|(_, row)| row.clone());
        let Some((pk, op, written)) = self.ask(edit, current.is_some()) else {
            return;
        };
        let row = (op != Op::Delete).then(|| {
            let mut row = current.unwrap_or_default();
            row.extend(written);
            row
        });
        self.store(pk, row);
    }

    /// The rows the server last showed, with the queued writes folded over them in order.
    fn visible(&self, pk: &str) -> Option<ColumnValues> {
        let seen = self.seen.get(pk);
        let mut gone = matches!(seen, Some(None));
        let mut row = seen.cloned().flatten();
        for (_, _, op, written) in self.queue.iter().filter(|(_, key, ..)| key == pk) {
            if *op == Op::Delete {
                gone = true;
                row = None;
            } else if !gone {
                row.get_or_insert_default().extend(written.clone());
            }
        }
        row
    }
}

thread_local! {
    /// The engine under test, which is not `Sync`, for the edits a push makes before it answers.
    static EDITED: RefCell<Weak<SyncEngine>> = const { RefCell::new(Weak::new()) };
}

/// Applies a push in arrival order and pages a pull one change at a time.
#[derive(Default)]
struct SmallServer {
    world: Mutex<World>,
}

#[async_trait]
impl ProtocolRemote for SmallServer {
    async fn pull(&self, req: PullRequest) -> Result<PullResponse, EngineError> {
        let mut world = self.world.lock().unwrap();
        let from: u64 = req.cursor.parse().unwrap();
        let mut changes: Vec<(u64, String, Option<ColumnValues>)> = world
            .server
            .iter()
            .filter(|(_, (seq, _))| *seq > from)
            .map(|(pk, (seq, row))| (*seq, pk.clone(), row.clone()))
            .collect();
        changes.sort_by_key(|change| change.0);
        let has_more = changes.len() > 1;

        let mut answer = page(&req.cursor, vec![]);
        answer.has_more = has_more;
        if let Some((seq, pk, row)) = changes.into_iter().next() {
            answer.cursor = seq.to_string();
            world.staged.push((pk.clone(), row.clone()));
            match row {
                Some(row) => answer.rows.push(pulled(&pk, &answer.cursor, row)),
                None => answer.tombstones.push(Tombstone {
                    table: "todos".into(),
                    pk,
                    seq: answer.cursor.clone(),
                }),
            }
        }
        if !has_more {
            let committed = std::mem::take(&mut world.staged);
            world.seen.extend(committed);
        }
        Ok(answer)
    }

    async fn push(&self, req: PushRequest) -> Result<PushResponse, EngineError> {
        let mut world = self.world.lock().unwrap();
        let engine = EDITED.with_borrow(Weak::upgrade).unwrap();
        for edit in std::mem::take(&mut world.in_flight) {
            world.local(&engine, edit)?;
        }

        let mut answers = Vec::new();
        for mutation in req.batch.mutations {
            let current = world
                .server
                .get(&mutation.pk)
                .and_then(|(_, row)| row.clone());
            world.queue.retain(|(id, ..)| *id != mutation.mutation_id);
            if mutation.op != Op::Insert && current.is_none() {
                world.seen.insert(mutation.pk.clone(), None);
                answers.push(rejected(&mutation.mutation_id, "DELETE_WINS", None));
                continue;
            }
            let row = (mutation.op != Op::Delete).then(|| {
                let mut row = current.unwrap_or_default();
                row.extend(mutation.columns.clone());
                row
            });
            world.store(&mutation.pk, row.clone());
            world.seen.insert(mutation.pk.clone(), row.clone());
            answers.push(applied(&mutation.mutation_id, row));
        }
        Ok(verdicts(answers))
    }
}

fn check_world(engine: &SyncEngine, world: &World) -> TestCaseResult {
    for pk in EDITED_KEYS {
        let row = engine.read_row("todos", pk)?.map(|row| row.columns);
        prop_assert_eq!(row, world.visible(pk), "{}", pk);
    }
    let queued: Vec<String> = engine
        .list_outbox(100)?
        .into_iter()
        .map(|entry| entry.mutation_id)
        .collect();
    let unreceived: Vec<String> = world.queue.iter().map(|write| write.0.clone()).collect();
    prop_assert_eq!(queued, unreceived, "a write left the outbox unsent");
    Ok(())
}

async fn survives_the_push(turns: Vec<Turn>) -> TestCaseResult {
    let remote = Arc::new(SmallServer::default());
    let engine = Rc::new(SyncEngine::new(
        LocalStore::open_in_memory()?,
        config(),
        Arc::clone(&remote) as Arc<dyn ProtocolRemote>,
        EngineDeps::default(),
    ));
    EDITED.set(Rc::downgrade(&engine));
    let seeded = server_row(json!({ "id": "p0", "a": "seed", "b": "seed" }));
    remote.world.lock().unwrap().store("p0", Some(seeded));
    engine.sync_pull().await?;

    for turn in turns {
        match turn {
            Turn::Local(edit) => remote.world.lock().unwrap().local(&engine, edit)?,
            Turn::Elsewhere(edit) => remote.world.lock().unwrap().elsewhere(edit),
            Turn::Push(edits) => {
                remote.world.lock().unwrap().in_flight = edits;
                engine.push_once().await?;
                remote.world.lock().unwrap().in_flight.clear();
            }
            Turn::Pull => engine.pull_once().await?,
        }
        check_world(&engine, &remote.world.lock().unwrap())?;
    }

    while engine.get_outbox_depth()? > 0 {
        engine.push_once().await?;
    }
    engine.sync_pull().await?;
    let world = remote.world.lock().unwrap();
    let device: BTreeMap<String, ColumnValues> = engine
        .read_local_rows("todos")?
        .into_iter()
        .map(|row| (row.pk, row.columns))
        .collect();
    let server: BTreeMap<String, ColumnValues> = world
        .server
        .iter()
        .filter_map(|(pk, (_, row))| Some((pk.clone(), row.clone()?)))
        .collect();
    prop_assert_eq!(device, server);
    Ok(())
}

fn edit() -> impl Strategy<Value = Edit> {
    (
        0..EDITED_KEYS.len(),
        0..COLUMNS.len(),
        prop::bool::weighted(0.2),
    )
        .prop_map(|(key, column, delete)| Edit {
            key,
            column,
            delete,
        })
}

#[test]
fn an_edit_made_while_a_push_is_in_flight_survives_and_is_pushed() {
    let on = |key, column| Edit {
        key,
        column,
        delete: false,
    };
    let pinned = vec![
        vec![Turn::Local(on(0, 0)), Turn::Push(vec![on(0, 1)])],
        vec![Turn::Local(on(0, 0)), Turn::Elsewhere(on(0, 1)), Turn::Pull],
        vec![
            Turn::Local(on(1, 0)),
            Turn::Push(vec![on(1, 1), on(0, 0)]),
            Turn::Elsewhere(Edit {
                delete: true,
                ..on(0, 0)
            }),
            Turn::Push(vec![]),
        ],
    ];
    let turn = prop_oneof![
        3 => edit().prop_map(Turn::Local),
        2 => edit().prop_map(Turn::Elsewhere),
        3 => prop::collection::vec(edit(), 0..=2).prop_map(Turn::Push),
        2 => Just(Turn::Pull),
    ];

    check_cases(256, pinned, &prop::collection::vec(turn, 1..=10), |turns| {
        drive(survives_the_push(turns))
    });
}
