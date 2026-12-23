//! The tables the local-change events name cover every table whose rows an operation changed.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::support::property::drive;
use crate::support::push::deps;
use async_trait::async_trait;
use kizunasync_engine::{
    ConflictMode, DEFAULT_ATTACHMENT_ATTEMPTS, EngineConfig, EngineError, EngineEvent,
    ProtocolRemote, SyncEngine, SyncMode, TableConfig,
};
use kizunasync_protocol::{
    BatchOutcome, Op, PullRequest, PullResponse, PushRequest, PushResponse, RowChange, Signal,
    Tombstone, Verdict,
};
use kizunasync_query::{QueryPlan, QueryResult};
use kizunasync_store::{LocalMutation, LocalStore};
use proptest::prelude::*;
use proptest::test_runner::{TestCaseResult, TestRunner};
use serde_json::{Map, Value, json};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{Arc, Mutex};

const TABLES: [&str; 3] = ["alpha", "bravo", "charlie"];
const CASES: u32 = 200;
/// How often the run has to reach each operation for the property to say something about it.
const MINIMUM_OCCURRENCES: usize = 10;
/// Comfortably above the engine's dead-letter budget, so a drop always lands inside it.
const DEAD_LETTER_ROUNDS: usize = 20;

// MARK: - Operations

/// One row of the model, as `(table index, key index)`.
type RowRef = (usize, usize);

#[derive(Debug, Clone, Copy)]
enum Answer {
    Applied,
    AppliedWithRow,
    Rejected { keeps_row: bool },
    Aborted,
}

#[derive(Debug, Clone)]
struct Page {
    rows: Vec<RowRef>,
    tombstones: Vec<RowRef>,
}

#[derive(Debug, Clone)]
enum Step {
    Insert(RowRef),
    Update(RowRef),
    Delete(RowRef),
    Pull(Page),
    PullTwoPages(Page, Page),
    Push(Answer, Vec<RowRef>),
    DeadLetter(RowRef),
    Rehydrate(Page),
    Seed(RowRef),
    SeedTombstone(RowRef),
    Reset,
}

fn row_strategy() -> impl Strategy<Value = RowRef> {
    (0..TABLES.len(), 0..3_usize)
}

fn page_strategy() -> impl Strategy<Value = Page> {
    let rows = proptest::collection::vec(row_strategy(), 0..3);
    let tombstones = proptest::collection::vec(row_strategy(), 0..3);
    prop_oneof![
        1 => Just(Page { rows: vec![], tombstones: vec![] }),
        4 => (rows, tombstones).prop_map(|(rows, tombstones)| Page { rows, tombstones }),
    ]
}

fn answer_strategy() -> impl Strategy<Value = Answer> {
    prop_oneof![
        Just(Answer::Applied),
        Just(Answer::AppliedWithRow),
        any::<bool>().prop_map(|keeps_row| Answer::Rejected { keeps_row }),
        Just(Answer::Aborted),
    ]
}

fn step_strategy() -> impl Strategy<Value = Step> {
    let writes = proptest::collection::vec(row_strategy(), 1..4);
    prop_oneof![
        3 => row_strategy().prop_map(Step::Insert),
        2 => row_strategy().prop_map(Step::Update),
        2 => row_strategy().prop_map(Step::Delete),
        3 => page_strategy().prop_map(Step::Pull),
        1 => (page_strategy(), page_strategy()).prop_map(|(first, second)| Step::PullTwoPages(first, second)),
        4 => (answer_strategy(), writes).prop_map(|(answer, writes)| Step::Push(answer, writes)),
        1 => row_strategy().prop_map(Step::DeadLetter),
        2 => page_strategy().prop_map(Step::Rehydrate),
        1 => row_strategy().prop_map(Step::Seed),
        1 => row_strategy().prop_map(Step::SeedTombstone),
        1 => Just(Step::Reset),
    ]
}

// MARK: - Scripted server

#[derive(Default)]
struct Script {
    pulls: VecDeque<PullResponse>,
    /// `None` refuses the push for good.
    answer: Option<Answer>,
    cursor: u64,
}

#[derive(Default)]
struct Server {
    script: Mutex<Script>,
}

impl Server {
    fn next_cursor(&self) -> String {
        let mut script = self.script.lock().unwrap();
        script.cursor += 1;
        script.cursor.to_string()
    }

    fn queue_page(&self, page: &Page, has_more: bool) {
        let cursor = self.next_cursor();
        let response = PullResponse {
            rows: page
                .rows
                .iter()
                .map(|&(table, key)| RowChange {
                    table: TABLES[table].into(),
                    pk: format!("p{key}"),
                    seq: cursor.clone(),
                    columns: columns(&format!("pulled {cursor}")),
                    deleted: false,
                })
                .collect(),
            tombstones: page
                .tombstones
                .iter()
                .map(|&(table, key)| Tombstone {
                    table: TABLES[table].into(),
                    pk: format!("p{key}"),
                    seq: cursor.clone(),
                })
                .collect(),
            has_more,
            ..empty_pull(cursor)
        };
        self.script.lock().unwrap().pulls.push_back(response);
    }

    fn queue_expired_checkpoint(&self) {
        let response = PullResponse {
            signal: Some(Signal {
                signal_type: "CHECKPOINT_EXPIRED".into(),
            }),
            ..empty_pull(self.next_cursor())
        };
        self.script.lock().unwrap().pulls.push_back(response);
    }

    fn answer_pushes_with(&self, answer: Option<Answer>) {
        self.script.lock().unwrap().answer = answer;
    }
}

fn empty_pull(cursor: String) -> PullResponse {
    PullResponse {
        cursor,
        has_more: false,
        rows: vec![],
        tombstones: vec![],
        signal: None,
        conflicts: None,
        unreadable: vec![],
        unreadable_conflicts: vec![],
    }
}

fn columns(title: &str) -> Map<String, Value> {
    let mut columns = Map::new();
    columns.insert("owner_id".into(), json!("user-a"));
    columns.insert("title".into(), json!(title));
    columns
}

#[async_trait]
impl ProtocolRemote for Server {
    async fn pull(&self, _req: PullRequest) -> Result<PullResponse, EngineError> {
        let scripted = self.script.lock().unwrap().pulls.pop_front();
        Ok(scripted.unwrap_or_else(|| empty_pull(self.next_cursor())))
    }

    async fn push(&self, req: PushRequest) -> Result<PushResponse, EngineError> {
        let Some(answer) = self.script.lock().unwrap().answer else {
            return Err(EngineError::permanent_remote("bad request"));
        };
        if matches!(answer, Answer::Aborted) {
            return Ok(PushResponse {
                verdicts: None,
                signal: None,
                batch: Some(BatchOutcome {
                    outcome: "aborted".into(),
                    offender_mutation_id: Some(req.batch.mutations[0].mutation_id.clone()),
                    reason: Some("CONSTRAINT".into()),
                    server_row: None,
                }),
                unreadable: vec![],
            });
        }
        let verdicts = req
            .batch
            .mutations
            .iter()
            .map(|mutation| verdict(&mutation.mutation_id, answer))
            .collect();

        Ok(PushResponse {
            verdicts: Some(verdicts),
            signal: None,
            batch: None,
            unreadable: vec![],
        })
    }
}

fn verdict(mutation_id: &str, answer: Answer) -> Verdict {
    let (kind, reason, server_row) = match answer {
        Answer::Applied | Answer::Aborted => ("applied", None, None),
        Answer::AppliedWithRow => ("applied", None, Some(columns("from the server"))),
        Answer::Rejected { keeps_row } => (
            "rejected",
            Some("RLS_DENIED".to_string()),
            keeps_row.then(|| columns("kept by the server")),
        ),
    };
    Verdict {
        mutation_id: mutation_id.into(),
        verdict: kind.into(),
        reason,
        server_row,
    }
}

// MARK: - Model

type Snapshot = BTreeMap<&'static str, Vec<String>>;
type Tally = RefCell<BTreeMap<&'static str, usize>>;

struct Model {
    engine: SyncEngine,
    server: Arc<Server>,
    events: Arc<Mutex<Vec<EngineEvent>>>,
    batches: usize,
}

/// What one step did, read from its events and the rows around it.
struct Outcome {
    changed: BTreeSet<&'static str>,
    announced: Vec<Option<BTreeSet<String>>>,
}

impl Model {
    fn new() -> Self {
        let server = Arc::new(Server::default());
        let remote: Arc<dyn ProtocolRemote> = server.clone();
        let store = LocalStore::open_in_memory().unwrap();
        let engine = SyncEngine::new(store, config(), remote, deps());
        let events = Arc::new(Mutex::new(Vec::new()));
        let recorder = Arc::clone(&events);
        let _ = engine.subscribe(Arc::new(move |event: EngineEvent| {
            recorder.lock().unwrap().push(event);
        }));
        Self {
            engine,
            server,
            events,
            batches: 0,
        }
    }

    fn snapshot(&self) -> Snapshot {
        TABLES
            .iter()
            .map(|&table| {
                let answer = self.engine.query(table, &QueryPlan::default()).unwrap();
                let QueryResult::Many(rows) = answer else {
                    panic!("a plan without a cardinality answers a list");
                };
                let mut rows: Vec<String> = rows
                    .iter()
                    .map(|row| serde_json::to_string(row).unwrap())
                    .collect();
                rows.sort();
                (table, rows)
            })
            .collect()
    }

    fn write(&self, row: RowRef, op: Op, batch_id: Option<String>) -> Result<(), EngineError> {
        let (table, key) = row;
        let mut columns = columns("written here");
        columns.insert("id".into(), json!(format!("p{key}")));
        if op == Op::Update {
            columns = Map::new();
            columns.insert("title".into(), json!("edited here"));
        }
        if op == Op::Delete {
            columns = Map::new();
        }
        self.engine.apply(LocalMutation {
            table: TABLES[table].into(),
            pk: format!("p{key}"),
            op,
            columns,
            transforms: None,
            precondition: None,
            batch_id,
            hlc: None,
            mutation_id: None,
        })
    }

    async fn drain_outbox(&self) {
        self.server.answer_pushes_with(Some(Answer::Applied));
        while self.engine.get_outbox_depth().unwrap() > 0 {
            self.engine.push_once().await.unwrap();
        }
    }

    /// Put the writes a push step sends at the head of the outbox. An abort only answers an atomic batch.
    async fn queue_writes(&mut self, answer: Answer, rows: &[RowRef]) {
        let is_atomic = matches!(answer, Answer::Aborted);
        if is_atomic {
            self.drain_outbox().await;
            self.batches += 1;
        }
        let batch_id = is_atomic.then(|| format!("batch-{}", self.batches));
        for &row in rows {
            // An insert over a held row is refused, so the write lands as an edit of it.
            if self.write(row, Op::Insert, batch_id.clone()).is_err() {
                self.write(row, Op::Update, batch_id.clone()).unwrap();
            }
        }
    }

    fn begin(&self) -> Snapshot {
        let before = self.snapshot();
        self.events.lock().unwrap().clear();
        before
    }

    fn finish(&self, before: &Snapshot) -> Outcome {
        let after = self.snapshot();
        let changed = TABLES
            .iter()
            .copied()
            .filter(|table| before[table] != after[table])
            .collect();
        let announced = self
            .events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                EngineEvent::LocalChanged { tables } => Some(tables.clone()),
                _ => None,
            })
            .collect();
        Outcome { changed, announced }
    }

    fn saw_dead_letter(&self) -> bool {
        self.events
            .lock()
            .unwrap()
            .iter()
            .any(|event| matches!(event, EngineEvent::DeadLetter { .. }))
    }
}

fn config() -> EngineConfig {
    let tables = TABLES
        .iter()
        .map(|&table| {
            let mut params = Map::new();
            params.insert("owner_id".into(), json!("user-a"));
            let config = TableConfig {
                bucket_column: "owner_id".into(),
                bucket_params: params,
                bucket_owner: false,
                attachments: BTreeMap::new(),
                soft_delete_column: None,
                sync_mode: SyncMode::ReadWrite,
                conflict_mode: ConflictMode::Arrival,
                key: vec!["id".into()],
            };
            (table.to_string(), config)
        })
        .collect();
    EngineConfig {
        tables,
        schema_version: 1,
        default_limit: None,
        attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
        client_id: "c1".into(),
    }
}

// MARK: - Oracle

/// Every changed table is named, unless a reset announced that every table may have changed.
fn check_named(step: &Step, outcome: &Outcome) -> TestCaseResult {
    if outcome.announced.iter().any(Option::is_none) {
        prop_assert!(
            matches!(step, Step::Reset),
            "{step:?} announced every table"
        );
        return Ok(());
    }
    let named = named_tables(outcome);
    for table in &outcome.changed {
        prop_assert!(
            named.contains(*table),
            "{step:?} changed {table} and named {named:?}"
        );
    }
    for tables in outcome.announced.iter().flatten() {
        prop_assert!(!tables.is_empty(), "{step:?} announced an empty set");
    }
    Ok(())
}

fn named_tables(outcome: &Outcome) -> BTreeSet<String> {
    outcome
        .announced
        .iter()
        .flatten()
        .flatten()
        .cloned()
        .collect()
}

fn count(tally: &Tally, operation: &'static str) {
    *tally.borrow_mut().entry(operation).or_default() += 1;
}

// MARK: - Steps

async fn run_step(model: &mut Model, step: &Step, tally: &Tally) -> TestCaseResult {
    match step {
        Step::Insert(row) => run_write(model, step, (*row, Op::Insert), tally),
        Step::Update(row) => run_write(model, step, (*row, Op::Update), tally),
        Step::Delete(row) => run_write(model, step, (*row, Op::Delete), tally),
        Step::Pull(page) => run_pull(model, step, &[page], tally).await,
        Step::PullTwoPages(first, second) => run_pull(model, step, &[first, second], tally).await,
        Step::Push(answer, rows) => run_push(model, step, (*answer, rows), tally).await,
        Step::DeadLetter(row) => run_dead_letter(model, step, *row, tally).await,
        Step::Rehydrate(page) => run_rehydration(model, step, page, tally).await,
        Step::Seed(row) | Step::SeedTombstone(row) => run_seed(model, step, *row, tally),
        Step::Reset => run_reset(model, step, tally).await,
    }
}

fn run_write(model: &Model, step: &Step, (row, op): (RowRef, Op), tally: &Tally) -> TestCaseResult {
    let before = model.begin();
    let written = model.write(row, op, None);
    let outcome = model.finish(&before);
    check_named(step, &outcome)?;
    if written.is_err() {
        prop_assert!(
            outcome.announced.is_empty(),
            "a refused write was announced"
        );
        return Ok(());
    }
    let expected = BTreeSet::from([TABLES[row.0].to_string()]);
    prop_assert_eq!(named_tables(&outcome), expected);
    count(
        tally,
        match op {
            Op::Insert => "insert",
            Op::Update => "update",
            Op::Delete => "delete",
        },
    );
    Ok(())
}

async fn run_pull(model: &Model, step: &Step, pages: &[&Page], tally: &Tally) -> TestCaseResult {
    for (index, page) in pages.iter().enumerate() {
        model.server.queue_page(page, index + 1 < pages.len());
    }
    let before = model.begin();
    for _ in pages {
        model.engine.pull_once().await.unwrap();
    }
    let outcome = model.finish(&before);
    check_named(step, &outcome)?;
    let is_empty = pages
        .iter()
        .all(|page| page.rows.is_empty() && page.tombstones.is_empty());
    if is_empty {
        prop_assert!(outcome.announced.is_empty(), "an empty pull was announced");
        count(tally, "empty pull");
    }
    count(
        tally,
        if pages.len() > 1 {
            "two pages"
        } else {
            "pull page"
        },
    );
    Ok(())
}

async fn run_push(
    model: &mut Model,
    step: &Step,
    (answer, rows): (Answer, &[RowRef]),
    tally: &Tally,
) -> TestCaseResult {
    model.queue_writes(answer, rows).await;
    model.server.answer_pushes_with(Some(answer));
    let before = model.begin();
    model.engine.push_once().await.unwrap();
    let outcome = model.finish(&before);
    check_named(step, &outcome)?;
    count(
        tally,
        match answer {
            Answer::Applied => "applied",
            Answer::AppliedWithRow => "applied with a server row",
            Answer::Rejected { .. } => "rejected",
            Answer::Aborted => "aborted",
        },
    );
    let is_refusal = matches!(answer, Answer::Rejected { .. } | Answer::Aborted);
    if is_refusal && !outcome.changed.is_empty() {
        count(tally, "push that reverts a row");
    }
    Ok(())
}

async fn run_dead_letter(
    model: &mut Model,
    step: &Step,
    row: RowRef,
    tally: &Tally,
) -> TestCaseResult {
    model.queue_writes(Answer::Applied, &[row]).await;
    model.server.answer_pushes_with(None);
    let before = model.begin();
    for _ in 0..DEAD_LETTER_ROUNDS {
        // Every round below the budget reports the refusal and keeps the write queued.
        let _refused = model.engine.sync_push().await;
        if model.saw_dead_letter() {
            break;
        }
    }
    prop_assert!(model.saw_dead_letter(), "no write was dropped");
    check_named(step, &model.finish(&before))?;
    count(tally, "dead letter");
    Ok(())
}

async fn run_rehydration(model: &Model, step: &Step, page: &Page, tally: &Tally) -> TestCaseResult {
    model.server.queue_expired_checkpoint();
    model.server.queue_page(page, false);
    let before = model.begin();
    model.engine.pull_once().await.unwrap();
    model.engine.pull_once().await.unwrap();
    let after = model.snapshot();
    check_named(step, &model.finish(&before))?;
    if TABLES
        .iter()
        .any(|table| after[table].len() < before[table].len())
    {
        count(tally, "rehydration that drops rows");
    }
    Ok(())
}

fn run_seed(model: &Model, step: &Step, row: RowRef, tally: &Tally) -> TestCaseResult {
    let (table, key) = (TABLES[row.0], format!("p{}", row.1));
    let before = model.begin();
    if matches!(step, Step::Seed(_)) {
        model
            .engine
            .seed_row(table, &key, &columns("seeded"), "1")
            .unwrap();
    } else {
        model.engine.seed_tombstone(table, &key, "1").unwrap();
    }
    check_named(step, &model.finish(&before))?;
    count(tally, "seed");
    Ok(())
}

async fn run_reset(model: &Model, step: &Step, tally: &Tally) -> TestCaseResult {
    let before = model.begin();
    model.engine.reset().await.unwrap();
    let outcome = model.finish(&before);
    check_named(step, &outcome)?;
    prop_assert_eq!(outcome.announced, vec![None]);
    count(tally, "reset");
    Ok(())
}

async fn run_case(steps: Vec<Step>, tally: &Tally) -> TestCaseResult {
    let mut model = Model::new();
    for step in &steps {
        run_step(&mut model, step, tally).await?;
    }
    Ok(())
}

#[test]
fn every_table_whose_rows_an_operation_changes_is_named_by_its_event() {
    let tally = Tally::default();
    let mut runner = TestRunner::new(ProptestConfig::with_cases(CASES));
    let steps = proptest::collection::vec(step_strategy(), 1..20);

    runner
        .run(&steps, |steps| drive(run_case(steps, &tally)))
        .unwrap();

    let tally = tally.borrow();
    for operation in [
        "insert",
        "update",
        "delete",
        "pull page",
        "empty pull",
        "two pages",
        "applied",
        "applied with a server row",
        "rejected",
        "aborted",
        "push that reverts a row",
        "dead letter",
        "rehydration that drops rows",
        "seed",
        "reset",
    ] {
        let seen = tally.get(operation).copied().unwrap_or_default();
        assert!(
            seen >= MINIMUM_OCCURRENCES,
            "{operation} occurred {seen} times"
        );
    }
}
