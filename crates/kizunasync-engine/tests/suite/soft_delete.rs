//! Soft delete end to end on a table that declares the column.
//!
//! The app's delete is an update stamping that column, so a filter-targeted
//! `delete()` marks its rows and the outbox carries ordinary updates; the
//! low-level `apply` keeps refusing `op: delete` with `SOFT_DELETE_VIOLATION`
//! BEFORE anything is written; and a marked row is neither a read result nor a
//! write target unless the caller asks for `includeDeleted`.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::support::property::check_cases;
use kizunasync_engine::error_catalog;
use kizunasync_engine::{
    ApplyWhere, ConflictMode, DEFAULT_ATTACHMENT_ATTEMPTS, EngineConfig, EngineDeps, EngineError,
    ScriptedRemote, SyncEngine, SyncMode, TableConfig,
};
use kizunasync_protocol::Op;
use kizunasync_query::{Filter, QueryPlan, QueryResult};
use kizunasync_store::{LocalMutation, LocalStore};
use proptest::prelude::*;
use proptest::test_runner::TestCaseResult;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

/// The one stamp the fixed clock writes, so a marked row is recognizable.
const NOW: &str = "2024-01-01T00:00:00.000Z";

fn table(soft_delete_column: Option<&str>) -> TableConfig {
    let mut params = Map::new();
    params.insert("owner_id".into(), json!("user-a"));
    TableConfig {
        bucket_column: "owner_id".into(),
        bucket_params: params,
        bucket_owner: false,
        attachments: BTreeMap::new(),
        soft_delete_column: soft_delete_column.map(str::to_string),
        sync_mode: SyncMode::ReadWrite,
        conflict_mode: ConflictMode::Arrival,
        key: vec!["id".into()],
    }
}

fn engine(soft_delete_column: Option<&str>) -> SyncEngine {
    engine_over(BTreeMap::from([(
        "todos".into(),
        table(soft_delete_column),
    )]))
}

fn engine_over(tables: BTreeMap<String, TableConfig>) -> SyncEngine {
    let minted = AtomicU32::new(0);
    let deps = EngineDeps {
        now: Box::new(|| NOW.into()),
        uuid: Box::new(move || {
            let n = minted.fetch_add(1, Ordering::SeqCst) + 1;
            format!("00000000-0000-4000-8000-{n:012}")
        }),
        ..EngineDeps::default()
    };
    SyncEngine::new(
        LocalStore::open_in_memory().expect("store"),
        EngineConfig {
            tables,
            schema_version: 1,
            default_limit: None,
            attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
            client_id: "c1".into(),
        },
        Arc::new(ScriptedRemote::new()),
        deps,
    )
}

fn mutation(op: Op) -> LocalMutation {
    let mut columns = Map::new();
    if op != Op::Delete {
        columns.insert("owner_id".into(), json!("user-a"));
        columns.insert("title".into(), json!("works on a plane"));
    }
    LocalMutation {
        table: "todos".into(),
        pk: "p-1".into(),
        op,
        columns,
        transforms: None,
        precondition: None,
        batch_id: None,
        hlc: None,
        mutation_id: None,
    }
}

#[test]
fn an_update_that_marks_the_column_is_still_accepted() {
    let engine = engine(Some("deleted_at"));
    engine.apply(mutation(Op::Insert)).expect("insert");
    let mut marked = mutation(Op::Update);
    marked
        .columns
        .insert("deleted_at".into(), json!("2024-01-01T00:00:00.000Z"));
    engine.apply(marked).expect("soft delete rides an update");
    assert_eq!(engine.get_outbox_depth().expect("depth"), 2);
}

// MARK: - The filter-targeted surface

fn insert(engine: &SyncEngine, pk: &str) {
    let mut insert = mutation(Op::Insert);
    insert.pk = pk.to_string();
    insert.mutation_id = Some(format!("m-{pk}"));
    engine.apply(insert).expect("insert");
}

fn delete_where(pk: &str, include_deleted: bool) -> ApplyWhere {
    ApplyWhere {
        table: "todos".into(),
        filters: vec![Filter::Eq {
            column: "id".into(),
            value: json!(pk),
        }],
        op: Op::Delete,
        columns: Map::new(),
        precondition: None,
        transforms: None,
        include_deleted,
        max_affected: None,
        returning: false,
        cardinality: None,
    }
}

fn plan(include_deleted: bool) -> QueryPlan {
    QueryPlan {
        include_deleted,
        ..QueryPlan::default()
    }
}

fn answered_ids(engine: &SyncEngine, include_deleted: bool) -> Vec<String> {
    let QueryResult::Many(rows) = engine
        .query("todos", &plan(include_deleted))
        .expect("query")
    else {
        panic!("a many plan answers many");
    };
    rows.iter()
        .filter_map(|row| row.get("id").and_then(Value::as_str))
        .map(str::to_string)
        .collect()
}

/// The app's delete: the row stays, the column carries the engine's `now`, and
/// the server sees an ordinary update.
#[test]
fn a_targeted_delete_marks_the_row_and_queues_an_update() {
    let engine = engine(Some("deleted_at"));
    insert(&engine, "p-1");

    let targeted = engine
        .apply_where(delete_where("p-1", false))
        .expect("targeted delete");

    assert_eq!(targeted.keys, vec!["p-1".to_string()]);
    let row = engine
        .read_row("todos", "p-1")
        .expect("read")
        .expect("the marked row is still there");
    assert_eq!(row.columns.get("deleted_at"), Some(&json!(NOW)));
    let queued = engine.list_outbox(10).expect("outbox");
    let marked = queued.last().expect("the delete queued something");
    assert_eq!(marked.op, Op::Update);
    assert_eq!(marked.columns.get("deleted_at"), Some(&json!(NOW)));
}

/// A marked row is not a row any more: the default read skips it, and the same
/// plan with `includeDeleted` brings it back.
#[test]
fn a_marked_row_leaves_the_default_read_and_returns_with_include_deleted() {
    let engine = engine(Some("deleted_at"));
    insert(&engine, "p-1");
    insert(&engine, "p-2");
    engine
        .apply_where(delete_where("p-1", false))
        .expect("targeted delete");

    assert_eq!(answered_ids(&engine, false), vec!["p-2".to_string()]);
    assert_eq!(
        answered_ids(&engine, true),
        vec!["p-1".to_string(), "p-2".to_string()]
    );
}

/// A marked row is no more a write target than a read result, so a second
/// `delete()` matches nothing until the caller asks for the marked rows.
#[test]
fn a_marked_row_is_targeted_again_only_with_include_deleted() {
    let engine = engine(Some("deleted_at"));
    insert(&engine, "p-1");
    engine
        .apply_where(delete_where("p-1", false))
        .expect("targeted delete");

    assert_eq!(
        engine
            .apply_where(delete_where("p-1", false))
            .expect("second delete")
            .keys,
        Vec::<String>::new()
    );
    assert_eq!(
        engine
            .apply_where(delete_where("p-1", true))
            .expect("second delete over the marked rows")
            .keys,
        vec!["p-1".to_string()]
    );
}

/// The app's delete answers the row as it read before the mark, as a hard
/// delete does, although the row stays in the store.
#[test]
fn a_returning_soft_delete_answers_the_row_before_the_mark() {
    let engine = engine(Some("deleted_at"));
    insert(&engine, "p-1");

    let applied = engine
        .apply_where(ApplyWhere {
            returning: true,
            ..delete_where("p-1", false)
        })
        .expect("targeted delete");

    assert_eq!(applied.keys, vec!["p-1".to_string()]);
    let rows = applied.rows.expect("rows were asked for");
    assert_eq!(
        Value::Array(rows.into_iter().map(Value::Object).collect()),
        json!([{"id":"p-1","owner_id":"user-a","title":"works on a plane"}])
    );
    let marked = engine
        .read_row("todos", "p-1")
        .expect("read")
        .expect("the marked row is still there");
    assert_eq!(marked.columns.get("deleted_at"), Some(&json!(NOW)));
}

// MARK: - No local operation removes a row

/// The table that declares a soft-delete column, and the one that declares none.
const SOFT: &str = "todos";
const PLAIN: &str = "notes";

#[derive(Clone, Copy, Debug)]
enum Verb {
    Insert,
    Update,
    Delete,
    DeleteWhere { include_deleted: bool },
}

#[derive(Clone, Copy, Debug)]
struct Step {
    table: &'static str,
    pk: &'static str,
    verb: Verb,
}

fn step() -> impl Strategy<Value = Step> {
    let verb = prop_oneof![
        Just(Verb::Insert),
        Just(Verb::Update),
        Just(Verb::Delete),
        any::<bool>().prop_map(|include_deleted| Verb::DeleteWhere { include_deleted }),
    ];
    let table = prop::sample::select(vec![SOFT, PLAIN]);
    let pk = prop::sample::select(vec!["p-1", "p-2", "p-3", "p-4"]);

    (table, pk, verb).prop_map(|(table, pk, verb)| Step { table, pk, verb })
}

/// The pks each table holds: every one written, less the plain-table deletes.
type Held = BTreeMap<&'static str, BTreeSet<String>>;

fn check_step(engine: &SyncEngine, held: &mut Held, step: Step) -> TestCaseResult {
    let Step { table, pk, verb } = step;
    let snapshot = || -> Result<String, EngineError> {
        let rows = engine.read_local_rows(table)?;
        Ok(format!("{rows:?} {:?}", engine.list_outbox(100)?))
    };
    let before = snapshot()?;
    let depth = engine.get_outbox_depth()?;
    let written = |op| LocalMutation {
        table: table.into(),
        pk: pk.into(),
        ..mutation(op)
    };
    let pks = held.entry(table).or_default();
    let mut hard_deleted = false;
    match verb {
        Verb::Insert if pks.contains(pk) => {
            prop_assert!(engine.apply(written(Op::Insert)).is_err());
            prop_assert_eq!(snapshot()?, before);
        }
        Verb::Insert => {
            engine.apply(written(Op::Insert))?;
            pks.insert(pk.into());
        }
        // An update of a pk the table does not hold stores it too.
        Verb::Update => {
            engine.apply(written(Op::Update))?;
            pks.insert(pk.into());
        }
        Verb::Delete if table == SOFT => {
            let Err(error) = engine.apply(written(Op::Delete)) else {
                return Err(TestCaseError::fail("the delete was accepted"));
            };
            prop_assert!(
                matches!(&error, EngineError::SoftDeleteViolation { table } if table == SOFT),
                "{error:?}"
            );
            prop_assert_eq!(error.code(), error_catalog::SOFT_DELETE_VIOLATION);
            prop_assert!(!error.is_budget_exempt());
            prop_assert_eq!(snapshot()?, before);
        }
        Verb::Delete => {
            engine.apply(written(Op::Delete))?;
            pks.remove(pk);
            hard_deleted = true;
        }
        Verb::DeleteWhere { include_deleted } => {
            let request = ApplyWhere {
                table: table.into(),
                ..delete_where(pk, include_deleted)
            };
            let keys = engine.apply_where(request)?.keys;
            if table == PLAIN {
                let expected: Vec<String> = pks.take(pk).into_iter().collect();
                prop_assert_eq!(&keys, &expected);
                hard_deleted = !keys.is_empty();
                prop_assert!(hard_deleted || snapshot()? == before);
            }
        }
    }

    let queued = engine.list_outbox(100)?;
    if hard_deleted {
        prop_assert_eq!(queued.len(), depth + 1);
        let last = queued.last().map(|entry| (entry.op, entry.pk.as_str()));
        prop_assert_eq!(last, Some((Op::Delete, pk)));
    }
    prop_assert!(
        queued
            .iter()
            .all(|entry| entry.table != SOFT || entry.op != Op::Delete)
    );
    let stored: BTreeSet<String> = engine
        .read_local_rows(table)?
        .into_iter()
        .map(|row| row.pk)
        .collect();
    prop_assert_eq!(&stored, pks);

    Ok(())
}

fn no_row_leaves_the_soft_table(steps: Vec<Step>) -> TestCaseResult {
    let engine = engine_over(BTreeMap::from([
        (SOFT.into(), table(Some("deleted_at"))),
        (PLAIN.into(), table(None)),
    ]));
    let mut held = Held::new();
    for step in steps {
        check_step(&engine, &mut held, step)?;
    }

    Ok(())
}

#[test]
fn no_local_operation_hard_deletes_on_a_soft_delete_table() {
    let on = |table, verb| Step {
        table,
        pk: "p-1",
        verb,
    };
    let mark = Verb::DeleteWhere {
        include_deleted: false,
    };
    // A delete meets a missing pk, a live row and a marked row, on both tables.
    let pinned = [SOFT, PLAIN].map(|table| {
        [
            Verb::Delete,
            Verb::Insert,
            Verb::Delete,
            mark,
            Verb::Delete,
            Verb::Insert,
            mark,
        ]
        .map(|verb| on(table, verb))
        .to_vec()
    });

    check_cases(
        96,
        pinned.into(),
        &prop::collection::vec(step(), 1..40),
        no_row_leaves_the_soft_table,
    );
}
