//! A committed pull equals the server under the queued writes, whatever pages, failures, expiries and resets came before it.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::support::property::{check_cases, drive};
use crate::support::pull::params;
use async_trait::async_trait;
use kizunasync_engine::{
    ConflictMode, DEFAULT_ATTACHMENT_ATTEMPTS, EngineConfig, EngineDeps, EngineError,
    ProtocolRemote, SyncEngine, SyncMode, TableConfig,
};
use kizunasync_protocol::{
    ColumnValues, Op, PullRequest, PullResponse, PushRequest, PushResponse, RowChange, Signal,
    Tombstone,
};
use kizunasync_store::{LocalMutation, LocalStore};
use proptest::prelude::*;
use proptest::test_runner::TestCaseResult;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

const PKS: [&str; 4] = ["p0", "p1", "p2", "p3"];

#[derive(Clone, Copy, Debug)]
enum Turn {
    Upsert(usize),
    Remove(usize),
    Insert(usize),
    Update(usize),
    Increment(usize),
    Delete(usize),
    Pull,
    Reset,
}

/// The steps, the page size, and the pulls that fail in transit or answer `CHECKPOINT_EXPIRED`.
type History = (Vec<Turn>, usize, BTreeSet<usize>, BTreeSet<usize>);

#[derive(Clone, Copy, PartialEq)]
enum Answered {
    Failed,
    Expired,
    Staged,
    Committed,
}

#[derive(Default)]
struct Changes {
    rows: BTreeMap<String, (u64, ColumnValues)>,
    removed: BTreeMap<String, u64>,
    seq: u64,
    reaped: u64,
    page_size: usize,
    fail_at: BTreeSet<usize>,
    expire_at: BTreeSet<usize>,
    pulls: usize,
    /// The cursor of the last request, how it was answered, and the cursor of that answer.
    last: Option<(String, Answered, String)>,
}

/// Answers from the cursor it receives, `start:position` inside a transfer.
#[derive(Default)]
struct ChangeList(Mutex<Changes>);

#[async_trait]
impl ProtocolRemote for ChangeList {
    async fn pull(&self, req: PullRequest) -> Result<PullResponse, EngineError> {
        let mut server = self.0.lock().unwrap();
        let index = server.pulls;
        server.pulls += 1;
        if server.fail_at.contains(&index) {
            server.last = Some((req.cursor, Answered::Failed, String::new()));
            return Err(EngineError::remote("network down"));
        }
        let (start, position) = req
            .cursor
            .split_once(':')
            .unwrap_or((&req.cursor, &req.cursor));
        let (start, position): (u64, u64) = (start.parse().unwrap(), position.parse().unwrap());
        let mut answer = PullResponse {
            cursor: req.cursor.clone(),
            has_more: false,
            rows: vec![],
            tombstones: vec![],
            signal: None,
            conflicts: None,
            unreadable: vec![],
            unreadable_conflicts: vec![],
        };
        let injected = server.expire_at.contains(&index);
        if injected || (start != 0 && start < server.reaped) {
            if injected {
                server.reaped = server.seq;
                server.removed.clear();
            }
            answer.signal = Some(Signal {
                signal_type: "CHECKPOINT_EXPIRED".into(),
            });
            server.last = Some((req.cursor, Answered::Expired, String::new()));
            return Ok(answer);
        }

        let mut changes: Vec<(u64, String, Option<ColumnValues>)> = server
            .rows
            .iter()
            .map(|(pk, (seq, row))| (*seq, pk.clone(), Some(row.clone())))
            .chain(
                server
                    .removed
                    .iter()
                    .map(|(pk, seq)| (*seq, pk.clone(), None)),
            )
            .filter(|change| change.0 > position)
            .collect();
        changes.sort_by_key(|change| change.0);
        answer.has_more = changes.len() > server.page_size;
        changes.truncate(server.page_size);
        answer.cursor = match changes.last() {
            Some((last, ..)) if answer.has_more => format!("{start}:{last}"),
            _ => server.seq.to_string(),
        };
        for (seq, pk, row) in changes {
            match row {
                Some(columns) => answer.rows.push(RowChange {
                    table: "todos".into(),
                    pk,
                    seq: seq.to_string(),
                    columns,
                    deleted: false,
                }),
                None => answer.tombstones.push(Tombstone {
                    table: "todos".into(),
                    pk,
                    seq: seq.to_string(),
                }),
            }
        }
        let kind = if answer.has_more {
            Answered::Staged
        } else {
            Answered::Committed
        };
        server.last = Some((req.cursor, kind, answer.cursor.clone()));
        Ok(answer)
    }

    async fn push(&self, _req: PushRequest) -> Result<PushResponse, EngineError> {
        Err(EngineError::remote("no push runs"))
    }
}

/// What the client owes the app: the rows of the last checkpoint, the rows the server took away, and the queue over both.
#[derive(Default)]
struct Owed {
    snapshot: BTreeMap<String, ColumnValues>,
    removed: BTreeSet<String>,
    queue: Vec<(usize, Op, ColumnValues, bool)>,
}

impl Owed {
    fn apply(
        &mut self,
        engine: &SyncEngine,
        step: usize,
        key: usize,
        op: Op,
        columns: &Value,
        increment: bool,
    ) -> TestCaseResult {
        let columns = columns.as_object().unwrap().clone();
        engine.apply(LocalMutation {
            table: "todos".into(),
            pk: PKS[key].into(),
            op,
            columns: columns.clone(),
            transforms: increment.then(|| {
                let by_one = json!({"n": {"op": "increment", "by": 1}});
                by_one.as_object().unwrap().clone()
            }),
            precondition: None,
            batch_id: None,
            hlc: None,
            mutation_id: Some(format!("m{step}")),
        })?;
        self.queue.push((key, op, columns, increment));
        Ok(())
    }

    fn commit(&mut self, server: &Changes) {
        let rows: BTreeMap<String, ColumnValues> = server
            .rows
            .iter()
            .map(|(pk, (_, row))| (pk.clone(), row.clone()))
            .collect();
        self.removed.extend(server.removed.keys().cloned());
        self.removed.extend(self.snapshot.keys().cloned());
        self.removed.retain(|pk| !rows.contains_key(pk));
        self.snapshot = rows;
    }

    fn rows(&self) -> BTreeMap<String, ColumnValues> {
        let mut rows = self.snapshot.clone();
        let mut removed = self.removed.clone();
        for (key, op, columns, increment) in &self.queue {
            let pk = PKS[*key].to_string();
            if *op == Op::Delete {
                rows.remove(&pk);
                removed.insert(pk);
            } else if !removed.contains(&pk) {
                let row = rows.entry(pk).or_default();
                row.extend(columns.clone());
                if *increment {
                    let count = row.get("n").and_then(Value::as_i64).unwrap_or(0);
                    row.insert("n".into(), json!(count + 1));
                }
            }
        }
        rows
    }
}

fn local_rows(engine: &SyncEngine) -> Result<BTreeMap<String, ColumnValues>, EngineError> {
    Ok(engine
        .read_local_rows("todos")?
        .into_iter()
        .map(|row| (row.pk, row.columns))
        .collect())
}

fn config() -> EngineConfig {
    let mut tables = BTreeMap::new();
    tables.insert(
        "todos".to_string(),
        TableConfig {
            bucket_column: "owner_id".into(),
            bucket_params: params(&[("owner_id", "u1")]),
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

async fn equals_the_server((turns, page_size, fail_at, expire_at): History) -> TestCaseResult {
    let remote = Arc::new(ChangeList::default());
    {
        let mut server = remote.0.lock().unwrap();
        server.page_size = page_size;
        server.fail_at = fail_at;
        server.expire_at = expire_at;
    }
    let engine = SyncEngine::new(
        LocalStore::open_in_memory()?,
        config(),
        Arc::clone(&remote) as Arc<dyn ProtocolRemote>,
        EngineDeps::default(),
    );
    let mut owed = Owed::default();
    let mut seen = BTreeSet::new();
    let (mut committed, mut page, mut rehydrating) = ("0".to_string(), None::<String>, false);

    for (step, turn) in turns.into_iter().enumerate() {
        let local = local_rows(&engine)?;
        seen.extend(local.keys().cloned());
        let live = |key: usize| local.contains_key(PKS[key]);
        let write = match turn {
            Turn::Insert(key) if !live(key) && !seen.contains(PKS[key]) => {
                let columns =
                    json!({"id": PKS[key], "owner_id": "u1", "title": format!("l{step}"), "n": 0});
                Some((key, Op::Insert, columns, false))
            }
            Turn::Update(key) if live(key) => {
                Some((key, Op::Update, json!({"title": format!("l{step}")}), false))
            }
            Turn::Increment(key) if live(key) => Some((key, Op::Update, json!({}), true)),
            Turn::Delete(key) if live(key) => Some((key, Op::Delete, json!({}), false)),
            Turn::Upsert(key) => {
                let mut server = remote.0.lock().unwrap();
                server.seq += 1;
                let seq = server.seq;
                let row =
                    json!({"id": PKS[key], "owner_id": "u1", "title": format!("s{step}"), "n": 0});
                server.removed.remove(PKS[key]);
                server
                    .rows
                    .insert(PKS[key].into(), (seq, row.as_object().unwrap().clone()));
                None
            }
            Turn::Remove(key) => {
                let mut server = remote.0.lock().unwrap();
                if server.rows.remove(PKS[key]).is_some() {
                    server.seq += 1;
                    let seq = server.seq;
                    server.removed.insert(PKS[key].into(), seq);
                }
                None
            }
            Turn::Pull => {
                let expected = page.clone().unwrap_or_else(|| committed.clone());
                let pulled = engine.pull_once().await;
                let server = remote.0.lock().unwrap();
                let (cursor, answered, next) = server.last.clone().unwrap();
                prop_assert_eq!(cursor, expected, "step {}", step);
                prop_assert_eq!(
                    pulled.is_err(),
                    answered == Answered::Failed,
                    "{:?}",
                    pulled
                );
                match answered {
                    Answered::Committed => {
                        owed.commit(&server);
                        (committed, page, rehydrating) = (next, None, false);
                        prop_assert_eq!(local_rows(&engine)?, owed.rows(), "step {}", step);
                    }
                    Answered::Staged => page = Some(next),
                    Answered::Expired => (page, rehydrating) = (Some("0".into()), true),
                    Answered::Failed => page = rehydrating.then(|| "0".to_string()),
                }
                if answered != Answered::Committed {
                    prop_assert_eq!(local_rows(&engine)?, local, "step {}", step);
                }
                None
            }
            Turn::Reset => {
                engine.reset().await?;
                owed = Owed::default();
                seen.clear();
                (committed, page, rehydrating) = ("0".into(), None, false);
                prop_assert_eq!(local_rows(&engine)?, BTreeMap::new());
                prop_assert_eq!(engine.get_outbox_depth()?, 0);
                None
            }
            Turn::Insert(_) | Turn::Update(_) | Turn::Increment(_) | Turn::Delete(_) => None,
        };
        let Some((key, op, columns, increment)) = write else {
            continue;
        };
        owed.apply(&engine, step, key, op, &columns, increment)?;
    }
    Ok(())
}

fn turn() -> impl Strategy<Value = Turn> {
    let key = 0..PKS.len();
    prop_oneof![
        3 => key.clone().prop_map(Turn::Upsert),
        1 => key.clone().prop_map(Turn::Remove),
        1 => key.clone().prop_map(Turn::Insert),
        1 => key.clone().prop_map(Turn::Update),
        1 => key.clone().prop_map(Turn::Increment),
        1 => key.prop_map(Turn::Delete),
        4 => Just(Turn::Pull),
        1 => Just(Turn::Reset),
    ]
}

#[test]
fn a_committed_pull_equals_the_server_rows_under_the_queued_writes() {
    use Turn::{Delete, Insert, Pull, Remove, Reset, Update, Upsert};
    let none = BTreeSet::new;
    let only = |index| BTreeSet::from([index]);
    let two = || vec![Upsert(0), Upsert(1), Pull, Pull, Pull, Pull];
    let pinned: Vec<History> = vec![
        (vec![Insert(0), Upsert(1), Pull, Pull], 1, none(), only(0)),
        (two(), 1, only(1), none()),
        (two(), 1, none(), only(1)),
        (
            vec![Upsert(0), Upsert(1), Pull, Update(0), Pull],
            1,
            none(),
            none(),
        ),
        (
            vec![Upsert(0), Pull, Remove(0), Pull, Pull],
            1,
            none(),
            only(1),
        ),
        (
            vec![Upsert(0), Pull, Update(0), Remove(0), Pull, Pull],
            1,
            none(),
            only(1),
        ),
        (
            vec![Upsert(0), Upsert(1), Pull, Reset, Remove(0), Pull],
            1,
            none(),
            none(),
        ),
        (
            vec![Upsert(0), Pull, Delete(0), Upsert(0), Pull],
            1,
            none(),
            none(),
        ),
    ];
    let strategy = (
        prop::collection::vec(turn(), 1..=12),
        1usize..=3,
        prop::collection::btree_set(0usize..8, 0..=2),
        prop::collection::btree_set(0usize..8, 0..=2),
    );

    check_cases(96, pinned, &strategy, |history| {
        drive(equals_the_server(history))
    });
}
