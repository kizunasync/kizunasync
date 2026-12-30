//! An atomic batch is never split by the push scan bound.
//!
//! The outbox read that feeds one push is capped, but the cap must not fall
//! INSIDE an all-or-nothing group: a batch sent as two `atomic:true` requests
//! can half-apply (P:verdict-completeness-transforms-and-conflict-rejection / D-atomic-batch-abort), and a batch dead-lettered in half leaves its
//! tail to apply on the next push, so the read that feeds one push reads a
//! batched head whole.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::support::property::{check_cases, drive};
use crate::support::pull::page;
use crate::support::push::engine_with;
use async_trait::async_trait;
use kizunasync_engine::{EngineError, ProtocolRemote, ScriptedRemote, SyncEngine, error_catalog};
use kizunasync_protocol::{
    BatchOutcome, ColumnValues, Op, PullRequest, PullResponse, PushRequest, PushResponse,
    RowChange, Verdict,
};
use kizunasync_store::LocalMutation;
use proptest::prelude::*;
use proptest::test_runner::TestCaseResult;
use serde_json::{Map, json};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{Arc, Mutex};

/// One over the 500-entry scan bound: a batch this size would split into a
/// 500-member request plus a 1-member one if the scan did not read a batched
/// head whole.
const OVERSIZED_BATCH: usize = 501;

/// The dead-letter budget: 5 consecutive permanent failures against the same head.
const BUDGET: usize = 5;

/// A remote whose push always fails permanently: the only classification the
/// dead-letter budget is allowed to drop.
struct PermanentlyFailingRemote;

#[async_trait]
impl ProtocolRemote for PermanentlyFailingRemote {
    async fn pull(&self, _req: PullRequest) -> Result<PullResponse, EngineError> {
        Ok(PullResponse {
            cursor: "0".into(),
            has_more: false,
            rows: vec![],
            tombstones: vec![],
            signal: None,
            conflicts: None,
            unreadable: vec![],
            unreadable_conflicts: vec![],
        })
    }

    async fn push(&self, _req: PushRequest) -> Result<PushResponse, EngineError> {
        Err(EngineError::permanent_remote("bad request"))
    }
}

fn insert_todo(engine: &SyncEngine, mutation_id: &str, pk: &str, batch_id: Option<&str>) {
    let mut columns = Map::new();
    columns.insert("owner_id".into(), json!("user-a"));
    columns.insert("title".into(), json!("hi"));
    engine
        .apply(LocalMutation {
            table: "todos".into(),
            pk: pk.into(),
            op: Op::Insert,
            columns,
            transforms: None,
            precondition: None,
            batch_id: batch_id.map(str::to_string),
            hlc: None,
            mutation_id: Some(mutation_id.into()),
        })
        .expect("apply");
}

fn fill_batch(engine: &SyncEngine, size: usize, batch_id: Option<&str>) {
    for n in 0..size {
        insert_todo(engine, &format!("m{n}"), &format!("p{n}"), batch_id);
    }
}

#[tokio::test]
async fn an_oversized_atomic_batch_goes_out_as_one_request() {
    let remote = Arc::new(ScriptedRemote::new());
    let engine = engine_with(remote.clone());
    fill_batch(&engine, OVERSIZED_BATCH, Some("B"));

    engine.push_once().await.expect("push");

    let sent = remote
        .last_push
        .lock()
        .expect("lock")
        .clone()
        .expect("sent");
    assert!(sent.batch.atomic, "a batched head pushes atomic:true");
    assert_eq!(sent.batch.mutations.len(), OVERSIZED_BATCH);
    // Every member left the queue on that one request: nothing trailed behind
    // for a second, separately-atomic push.
    assert_eq!(engine.get_outbox_depth().expect("depth"), 0);
}

/// An un-batched backlog stays bounded: only a batch may exceed the scan bound.
#[tokio::test]
async fn an_unbatched_backlog_stays_capped() {
    let remote = Arc::new(ScriptedRemote::new());
    let engine = engine_with(remote.clone());
    fill_batch(&engine, OVERSIZED_BATCH, None);

    engine.push_once().await.expect("push");

    let sent = remote
        .last_push
        .lock()
        .expect("lock")
        .clone()
        .expect("sent");
    assert!(!sent.batch.atomic);
    assert_eq!(sent.batch.mutations.len(), 500);
    assert_eq!(engine.get_outbox_depth().expect("depth"), 1);
}

#[tokio::test]
async fn an_oversized_atomic_batch_dead_letters_whole() {
    let engine = engine_with(Arc::new(PermanentlyFailingRemote));
    fill_batch(&engine, OVERSIZED_BATCH, Some("B"));

    for _ in 0..BUDGET {
        let _ = engine.sync().await;
    }

    // The whole group died together: no member survives to apply later.
    assert_eq!(engine.get_outbox_depth().expect("depth"), 0);
    assert_eq!(
        engine.list_dead_letters().expect("dead letters").len(),
        OVERSIZED_BATCH
    );
    assert_eq!(
        engine.read_all_rows("todos").expect("rows"),
        Vec::<serde_json::Map<String, serde_json::Value>>::new()
    );
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(12))]

    #[test]
    fn an_unbatched_prefix_then_an_atomic_group_leaves_in_two_pushes(
        prefix in 1usize..=5, group in 2usize..=6, salt in any::<u64>()
    ) {
        drive(async {
            let remote = Arc::new(ScriptedRemote::new());
            let engine = engine_with(remote.clone());
            let ids: Vec<_> = (0..prefix + group).map(|i| format!("{salt}-{i}")).collect();
            for (i, id) in ids.iter().enumerate() {
                insert_todo(&engine, id, id, (i >= prefix).then_some("B"));
            }
            for (atomic, expected, depth) in [(false, &ids[..prefix], group), (true, &ids[prefix..], 0)] {
                engine.push_once().await?;
                let sent = remote.last_push.lock().expect("lock").take().expect("push");
                prop_assert_eq!(sent.batch.atomic, atomic);
                let sent: Vec<_> = sent.batch.mutations.into_iter().map(|m| m.mutation_id).collect();
                prop_assert_eq!(sent.as_slice(), expected);
                prop_assert_eq!(engine.get_outbox_depth()?, depth);
            }
            Ok(())
        })?;
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(4))]

    #[test]
    fn sync_drains_multiple_unbatched_pages(extra in 1usize..=600) {
        drive(async {
            let remote = Arc::new(ScriptedRemote::new());
            let engine = engine_with(remote.clone());
            fill_batch(&engine, 500 + extra, None);
            engine.sync().await?;
            prop_assert_eq!(engine.get_outbox_depth()?, 0);
            let sent = remote.last_push.lock().expect("lock").take().expect("push");
            prop_assert!(!sent.batch.atomic);
            prop_assert_eq!(sent.batch.mutations.len(), (extra - 1) % 500 + 1);
            let last = sent.batch.mutations.last().expect("non-empty last page");
            prop_assert_eq!(&last.mutation_id, &format!("m{}", 499 + extra));
            Ok(())
        })?;
    }
}

// MARK: - The queue leaves as its runs

/// Drain a queue carrying `labels` as batch ids and hold the requests to its runs of equal label.
async fn leaves_as_its_runs(labels: &[Option<&str>]) {
    let remote = Arc::new(ScriptedRemote::new());
    let engine = engine_with(remote.clone());
    let ids: Vec<String> = (0..labels.len()).map(|n| format!("m{n}")).collect();
    for (id, label) in ids.iter().zip(labels) {
        insert_todo(&engine, id, id, *label);
    }

    let mut sent = Vec::new();
    loop {
        engine.push_once().await.expect("push");
        let Some(push) = remote.last_push.lock().expect("lock").take() else {
            break;
        };
        let members = push.batch.mutations.into_iter().map(|m| m.mutation_id);
        sent.push((push.batch.atomic, members.collect::<Vec<_>>()));
    }

    let mut rest = ids.as_slice();
    let runs: Vec<_> = labels
        .chunk_by(|a, b| a == b)
        .map(|run| {
            let (members, tail) = rest.split_at(run.len());
            rest = tail;
            (run[0].is_some(), members.to_vec())
        })
        .collect();
    assert_eq!(sent, runs, "{} writes, {labels:?}", labels.len());
}

#[tokio::test]
async fn every_short_queue_leaves_as_its_runs_of_equal_batch_id() {
    let mut queues: Vec<Vec<Option<&str>>> = vec![vec![]];
    for _ in 0..5 {
        queues = queues
            .iter()
            .flat_map(|queue| {
                [None, Some("A"), Some("B")].map(|label| [queue.as_slice(), &[label]].concat())
            })
            .collect();
        for queue in &queues {
            leaves_as_its_runs(queue).await;
        }
    }
    for at_the_limit in [OVERSIZED_BATCH - 2, OVERSIZED_BATCH - 1, OVERSIZED_BATCH] {
        let mut queue = vec![Some("A"); at_the_limit];
        queue.push(Some("B"));
        leaves_as_its_runs(&queue).await;
    }
}

// MARK: - Each push is one run, and an abort leaves nothing

const PKS: [&str; 4] = ["p0", "p1", "p2", "p3"];

/// Which rows the server holds first, the writes in runs that are batched or not, and the replies it tries to abort.
type Queued = (
    [bool; 4],
    Vec<(bool, Vec<(usize, bool)>)>,
    Vec<Option<usize>>,
);

#[derive(Default)]
struct Ledger {
    rows: BTreeMap<String, ColumnValues>,
    replies: VecDeque<Option<usize>>,
    /// Pks an aborted batch wrote.
    aborted: BTreeSet<String>,
    requests: Vec<(bool, Vec<String>)>,
    refused: bool,
}

/// Applies each request whole, or aborts it.
#[derive(Default)]
struct LedgerRemote(Mutex<Ledger>);

#[async_trait]
impl ProtocolRemote for LedgerRemote {
    async fn pull(&self, _req: PullRequest) -> Result<PullResponse, EngineError> {
        let ledger = self.0.lock().expect("ledger");
        let mut answer = page("1", false, &[]);
        answer.rows = ledger
            .rows
            .iter()
            .map(|(pk, columns)| RowChange {
                table: "todos".into(),
                pk: pk.clone(),
                seq: "1".into(),
                columns: columns.clone(),
                deleted: false,
            })
            .collect();
        Ok(answer)
    }

    async fn push(&self, req: PushRequest) -> Result<PushResponse, EngineError> {
        let mut ledger = self.0.lock().expect("ledger");
        let PushRequest { batch, .. } = req;
        let ids = batch.mutations.iter().map(|m| m.mutation_id.clone());
        ledger.requests.push((batch.atomic, ids.collect()));
        let spent = batch
            .mutations
            .iter()
            .any(|m| ledger.aborted.contains(&m.pk));
        let abort = ledger.replies.pop_front().flatten().filter(|_| !spent);
        ledger.refused = abort.is_some();
        let mut answer = PushResponse {
            verdicts: None,
            signal: None,
            batch: None,
            unreadable: vec![],
        };
        if let Some(pick) = abort {
            let offender = &batch.mutations[pick % batch.mutations.len()];
            answer.batch = Some(BatchOutcome {
                outcome: "aborted".into(),
                offender_mutation_id: Some(offender.mutation_id.clone()),
                reason: Some("CONSTRAINT".into()),
                server_row: ledger.rows.get(&offender.pk).cloned(),
            });
            if batch.atomic {
                ledger
                    .aborted
                    .extend(batch.mutations.iter().map(|m| m.pk.clone()));
            }
            return Ok(answer);
        }

        let verdicts = batch.mutations.into_iter().map(|mutation| {
            match mutation.op {
                Op::Delete => {
                    ledger.rows.remove(&mutation.pk);
                }
                Op::Insert => {
                    let row = ledger.rows.entry(mutation.pk.clone()).or_default();
                    row.extend(mutation.columns);
                }
                Op::Update => {
                    if let Some(row) = ledger.rows.get_mut(&mutation.pk) {
                        row.extend(mutation.columns);
                    }
                }
            }
            Verdict {
                mutation_id: mutation.mutation_id,
                verdict: "applied".into(),
                reason: None,
                server_row: ledger.rows.get(&mutation.pk).cloned(),
            }
        });
        answer.verdicts = Some(verdicts.collect());
        Ok(answer)
    }
}

struct Waiting {
    id: String,
    pk: String,
    op: Op,
    columns: ColumnValues,
    batch_id: Option<String>,
}

/// The server rows with the queued writes over them. A row the server does not hold stays absent once an abort named it.
fn owed_row(ledger: &Ledger, queue: &[Waiting], pk: &str) -> Option<ColumnValues> {
    let mut row = ledger.rows.get(pk).cloned();
    if row.is_none() && ledger.aborted.contains(pk) {
        return None;
    }
    for write in queue.iter().filter(|write| write.pk == pk) {
        match write.op {
            Op::Delete => row = None,
            Op::Insert => row.get_or_insert_default().extend(write.columns.clone()),
            Op::Update => {
                if let Some(row) = &mut row {
                    row.extend(write.columns.clone());
                }
            }
        }
    }
    row
}

/// The shapes of queue the property has to meet.
fn shapes_of(queue: &[Waiting], seen: &mut BTreeSet<&'static str>) {
    let runs: Vec<&[Waiting]> = queue.chunk_by(|a, b| a.batch_id == b.batch_id).collect();
    let batched = |run: &[Waiting]| run[0].batch_id.is_some();
    if runs.windows(2).any(|w| batched(w[0]) && batched(w[1])) {
        seen.insert("two batches side by side");
    }
    if runs
        .windows(3)
        .any(|w| !batched(w[0]) && batched(w[1]) && !batched(w[2]))
    {
        seen.insert("a batch between two unbatched runs");
    }
    for run in runs.into_iter().filter(|run| batched(run)) {
        let pks: BTreeSet<&str> = run.iter().map(|write| write.pk.as_str()).collect();
        if pks.len() < run.len() {
            seen.insert("two members on one pk");
        }
        if run.iter().any(|write| write.op == Op::Insert) {
            seen.insert("a member that inserted its row");
        }
    }
}

async fn one_run_per_push(
    (seeded, runs, replies): Queued,
    seen: &RefCell<BTreeSet<&'static str>>,
) -> TestCaseResult {
    let remote = Arc::new(LedgerRemote::default());
    for (pk, _) in PKS.iter().zip(seeded).filter(|(_, seeded)| *seeded) {
        let row = json!({"id": pk, "owner_id": "user-a", "title": "seeded"});
        let row = row.as_object().cloned().unwrap_or_default();
        remote
            .0
            .lock()
            .expect("ledger")
            .rows
            .insert((*pk).into(), row);
    }
    let engine = engine_with(remote.clone());
    engine.pull_once().await?;

    let mut queue = Vec::new();
    let writes = runs
        .iter()
        .enumerate()
        .flat_map(|(run, (batched, writes))| {
            let batch_id = batched.then(|| format!("b{run}"));
            writes.iter().map(move |write| (batch_id.clone(), *write))
        });
    for (n, (batch_id, (key, delete))) in writes.take(14).enumerate() {
        let pk = PKS[key];
        let live = engine.read_row("todos", pk)?.is_some();
        let (op, columns) = match (live, delete) {
            (true, true) => (Op::Delete, json!({})),
            (true, false) => (Op::Update, json!({"title": format!("t{n}")})),
            (false, _) => (
                Op::Insert,
                json!({"id": pk, "owner_id": "user-a", "title": format!("t{n}")}),
            ),
        };
        // Reinserting a deleted key needs a DELETE_WINS verdict outside this model of batch aborts.
        if op == Op::Insert
            && queue
                .iter()
                .any(|w: &Waiting| w.pk == pk && w.op == Op::Delete)
        {
            continue;
        }
        let write = Waiting {
            id: format!("m{n}"),
            pk: pk.into(),
            op,
            columns: columns.as_object().cloned().unwrap_or_default(),
            batch_id,
        };
        engine.apply(LocalMutation {
            table: "todos".into(),
            pk: write.pk.clone(),
            op,
            columns: write.columns.clone(),
            transforms: None,
            precondition: None,
            batch_id: write.batch_id.clone(),
            hlc: None,
            mutation_id: Some(write.id.clone()),
        })?;
        queue.push(write);
    }
    shapes_of(&queue, &mut seen.borrow_mut());
    remote.0.lock().expect("ledger").replies = replies.into();

    while !queue.is_empty() {
        let run = queue
            .chunk_by(|a, b| a.batch_id == b.batch_id)
            .next()
            .map_or(0, <[Waiting]>::len);
        let atomic = queue[0].batch_id.is_some();
        let expected: Vec<String> = queue[..run].iter().map(|write| write.id.clone()).collect();
        let before = (engine.read_local_rows("todos")?, engine.list_outbox(100)?);

        let pushed = engine.push_once().await;

        let ledger = remote.0.lock().expect("ledger");
        prop_assert_eq!(ledger.requests.last(), Some(&(atomic, expected)));
        if ledger.refused && !atomic {
            let code = pushed.map_err(|error| error.code());
            prop_assert_eq!(
                code,
                Err(error_catalog::MALFORMED_PUSH_RESPONSE.to_string())
            );
            let after = (engine.read_local_rows("todos")?, engine.list_outbox(100)?);
            prop_assert_eq!(format!("{after:?}"), format!("{before:?}"));
            return Ok(());
        }
        pushed?;
        let answered: Vec<Waiting> = queue.drain(..run).collect();
        if ledger.refused
            && queue.iter().any(|later| {
                later.batch_id.is_none() && answered.iter().any(|write| write.pk == later.pk)
            })
        {
            seen.borrow_mut().insert("writes behind an aborted batch");
        }
        for pk in PKS {
            let row = engine.read_row("todos", pk)?.map(|row| row.columns);
            prop_assert_eq!(row, owed_row(&ledger, &queue, pk), "{}", pk);
        }
    }
    Ok(())
}

#[test]
fn each_push_is_one_whole_run_and_an_aborted_batch_leaves_no_trace() {
    let pinned: Vec<Queued> = vec![
        (
            [true, false, false, false],
            vec![
                (true, vec![(1, false), (1, false), (0, false)]),
                (false, vec![(0, false), (1, false)]),
            ],
            vec![Some(2)],
        ),
        (
            [true, true, false, false],
            vec![
                (false, vec![(0, false)]),
                (true, vec![(1, true)]),
                (false, vec![(2, false)]),
                (true, vec![(3, false)]),
                (true, vec![(0, false)]),
            ],
            vec![None, Some(0), None, None, Some(0)],
        ),
        (
            [true, false, false, false],
            vec![(false, vec![(0, false), (2, false)])],
            vec![Some(0)],
        ),
    ];
    let strategy = (
        any::<[bool; 4]>(),
        prop::collection::vec(
            (
                any::<bool>(),
                prop::collection::vec((0..PKS.len(), prop::bool::weighted(0.25)), 1..=4),
            ),
            1..=6,
        ),
        prop::collection::vec(prop::option::of(0usize..14), 0..6),
    );
    let seen = RefCell::new(BTreeSet::new());

    check_cases(96, pinned, &strategy, |case| {
        drive(one_run_per_push(case, &seen))
    });

    assert_eq!(seen.into_inner().len(), 5, "every shape of queue was met");
}
