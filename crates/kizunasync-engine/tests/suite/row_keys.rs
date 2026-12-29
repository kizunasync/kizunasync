//! A table syncs by its own key (D-row-key): the engine derives every row's pk
//! from the key columns, mints one only for a table keyed by `id` whose row
//! names none, refuses a write that changes a key column, and reads rows with
//! the key columns the row carries.
//!
//! `seats` is keyed by the pair `(hall, seat)`, `notices` by an integer `id`,
//! `slugs` by a text column, and `todos` by the default `id`.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::support::property::check_cases;
use kizunasync_db::{Connection, params};
use kizunasync_engine::error_catalog;
use kizunasync_engine::{
    ApplyWhere, ConflictMode, DEFAULT_ATTACHMENT_ATTEMPTS, EngineConfig, EngineDeps, EngineError,
    ScriptedRemote, SyncEngine, SyncMode, TableConfig,
};
use kizunasync_protocol::Op;
use kizunasync_query::{Filter, QueryPlan, QueryResult, Row, apply_query};
use kizunasync_store::{LocalMutation, LocalStore, StoreError};
use proptest::prelude::*;
use proptest::test_runner::TestCaseResult;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

const SEATS: &str = "seats";
const NOTICES: &str = "notices";
const SLUGS: &str = "slugs";
const TODOS: &str = "todos";
const GRANTS: &str = "grants";
const UPPER_UUID: &str = "5F0C1C2E-8F3A-4B6D-9C1E-2A7B3C4D5E6F";
const LOWER_UUID: &str = "5f0c1c2e-8f3a-4b6d-9c1e-2a7b3c4d5e6f";
const MINTED: &str = "00000000-0000-4000-8000-00000000c0de";

fn table(key: &[&str]) -> TableConfig {
    TableConfig {
        bucket_column: String::new(),
        bucket_params: Map::new(),
        bucket_owner: false,
        attachments: BTreeMap::new(),
        soft_delete_column: None,
        sync_mode: SyncMode::ReadWrite,
        conflict_mode: ConflictMode::Arrival,
        key: key.iter().map(|column| (*column).to_string()).collect(),
    }
}

fn config() -> EngineConfig {
    let mut tables = BTreeMap::new();
    tables.insert(SEATS.into(), table(&["hall", "seat"]));
    tables.insert(NOTICES.into(), table(&["id"]));
    tables.insert(SLUGS.into(), table(&["slug"]));
    tables.insert(TODOS.into(), table(&["id"]));
    tables.insert(GRANTS.into(), table(&["tenant", "slug"]));
    EngineConfig {
        tables,
        schema_version: 1,
        default_limit: None,
        attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
        client_id: "c1".into(),
    }
}

/// Every uuid the engine asks for is [`MINTED`], and every mutation here pins
/// its own id, so a minted pk is recognisable.
fn engine_over(store: LocalStore) -> SyncEngine {
    SyncEngine::new(
        store,
        config(),
        Arc::new(ScriptedRemote::new()),
        EngineDeps {
            uuid: Box::new(|| MINTED.into()),
            ..EngineDeps::default()
        },
    )
}

fn engine() -> SyncEngine {
    engine_over(LocalStore::open_in_memory().unwrap())
}

fn columns(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap()
}

fn mutation(table: &str, pk: &str, op: Op, written: &Value) -> LocalMutation {
    LocalMutation {
        table: table.into(),
        pk: pk.into(),
        op,
        columns: columns(written),
        transforms: None,
        precondition: None,
        batch_id: None,
        hlc: None,
        mutation_id: Some(format!("m-{table}-{pk}-{written}")),
    }
}

fn insert(table: &str, written: &Value) -> LocalMutation {
    mutation(table, "", Op::Insert, written)
}

fn refusal_message(error: &EngineError) -> &str {
    assert_eq!(error.code(), error_catalog::LOCAL_CONSTRAINT, "{error}");
    let EngineError::LocalConstraint(message) = error else {
        panic!("not a local constraint: {error}");
    };
    message
}

fn eq(column: &str, value: Value) -> Filter {
    Filter::Eq {
        column: column.into(),
        value,
    }
}

fn filtered(filters: Vec<Filter>) -> QueryPlan {
    QueryPlan {
        filters,
        ..QueryPlan::default()
    }
}

fn rows(result: QueryResult) -> Vec<Row> {
    match result {
        QueryResult::Many(rows) => rows,
        other => panic!("expected many rows, got {other:?}"),
    }
}

// MARK: - Insert

/// The pk of a composite key is the JSON array text of its columns, and the
/// row, its outbox entry and the push all carry it.
#[test]
fn a_composite_insert_is_stored_and_queued_under_its_key_text() {
    let engine = engine();
    engine
        .apply(insert(
            SEATS,
            &json!({"hall": 1, "seat": 12, "holder": "ada"}),
        ))
        .unwrap();

    let stored = engine
        .read_row(SEATS, r#"["1", "12"]"#)
        .unwrap()
        .expect("row");
    assert_eq!(
        Value::Object(stored.columns),
        json!({"hall": 1, "seat": 12, "holder": "ada"})
    );
    let queued = engine.list_outbox(10).unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].pk, r#"["1", "12"]"#);
}

/// A single-column key is the column's own text, an integer as its decimal.
#[test]
fn a_single_key_insert_takes_the_column_text_as_its_pk() {
    let engine = engine();
    engine
        .apply(insert(NOTICES, &json!({"id": 42, "body": "doors at ten"})))
        .unwrap();
    engine
        .apply(insert(SLUGS, &json!({"slug": "hello world"})))
        .unwrap();

    assert!(engine.read_row(NOTICES, "42").unwrap().is_some());
    assert!(engine.read_row(SLUGS, "hello world").unwrap().is_some());
}

/// Every key column the insert leaves out, sets to null, or fills with
/// something other than a string or an integer is named, and nothing is stored
/// or queued.
#[test]
fn an_insert_whose_key_columns_spell_no_pk_names_them() {
    let engine = engine();

    let missing = engine
        .apply(insert(SEATS, &json!({"hall": 1, "holder": "ada"})))
        .unwrap_err();
    let message = refusal_message(&missing);
    assert!(message.contains("\"seat\""), "{message}");
    assert!(!message.contains("\"hall\""), "{message}");

    let invalid = engine
        .apply(insert(SEATS, &json!({"hall": 1.5, "seat": null})))
        .unwrap_err();
    let message = refusal_message(&invalid);
    assert!(message.contains("\"hall\""), "{message}");
    assert!(message.contains("\"seat\""), "{message}");

    for written in [json!({"id": ""}), json!({"id": null}), json!({"id": true})] {
        let refused = engine.apply(insert(NOTICES, &written)).unwrap_err();
        assert!(refusal_message(&refused).contains("\"id\""), "{written}");
    }

    assert_eq!(
        engine.read_all_rows(SEATS).unwrap(),
        Vec::<serde_json::Map<String, serde_json::Value>>::new()
    );
    assert_eq!(
        engine.read_all_rows(NOTICES).unwrap(),
        Vec::<serde_json::Map<String, serde_json::Value>>::new()
    );
    assert_eq!(engine.get_outbox_depth().unwrap(), 0);
}

/// A pk the caller passes is the row's identity only when the key columns
/// spell it: the key columns decide, exactly as a divergent `id` is refused.
#[test]
fn a_passed_pk_must_be_the_one_the_key_columns_spell() {
    let engine = engine();

    let divergent = engine
        .apply(mutation(
            SEATS,
            r#"["1", "13"]"#,
            Op::Insert,
            &json!({"hall": 1, "seat": 14}),
        ))
        .unwrap_err();
    refusal_message(&divergent);
    assert_eq!(engine.get_outbox_depth().unwrap(), 0);

    engine
        .apply(mutation(
            SEATS,
            r#"["1", "14"]"#,
            Op::Insert,
            &json!({"hall": 1, "seat": 14}),
        ))
        .unwrap();
    engine
        .apply(mutation(NOTICES, "7", Op::Insert, &json!({"id": 7})))
        .unwrap();
    let integer_as_text = engine
        .apply(mutation(NOTICES, "07", Op::Insert, &json!({"id": 7})))
        .unwrap_err();
    refusal_message(&integer_as_text);
}

/// A table keyed by `id` mints the pk of a row that names no `id`, and keeps a
/// passed pk as it is; every other key needs its columns.
#[test]
fn only_an_id_key_row_without_an_id_is_minted() {
    let engine = engine();
    engine
        .apply(insert(TODOS, &json!({"title": "works on a plane"})))
        .unwrap();
    engine
        .apply(mutation(TODOS, "p1", Op::Insert, &json!({"title": "kept"})))
        .unwrap();

    let stored = engine.read_row(TODOS, MINTED).unwrap().expect("minted row");
    assert_eq!(
        Value::Object(stored.columns),
        json!({"title": "works on a plane"})
    );
    assert!(engine.read_row(TODOS, "p1").unwrap().is_some());

    let unkeyed = engine
        .apply(insert(SLUGS, &json!({"title": "no slug"})))
        .unwrap_err();
    assert!(refusal_message(&unkeyed).contains("\"slug\""));
    assert!(engine.read_row(SLUGS, MINTED).unwrap().is_none());
}

// MARK: - Immutable key

/// The server answers `COLUMN_DENIED` for a key column in an update, even one
/// that repeats the stored value, so the engine refuses it before it is queued.
#[test]
fn an_update_that_names_a_key_column_is_refused() {
    let engine = engine();
    engine
        .apply(insert(
            SEATS,
            &json!({"hall": 1, "seat": 12, "holder": "ada"}),
        ))
        .unwrap();
    engine
        .apply(mutation(TODOS, "p1", Op::Insert, &json!({"title": "x"})))
        .unwrap();
    let depth = engine.get_outbox_depth().unwrap();
    let pk = r#"["1", "12"]"#;

    for written in [json!({"seat": 12}), json!({"hall": 2, "holder": "grace"})] {
        let refused = engine
            .apply(mutation(SEATS, pk, Op::Update, &written))
            .unwrap_err();
        refusal_message(&refused);
    }
    let same_id = engine
        .apply(mutation(TODOS, "p1", Op::Update, &json!({"id": "p1"})))
        .unwrap_err();
    assert!(refusal_message(&same_id).contains("\"id\""));

    let mut transformed = mutation(SEATS, pk, Op::Update, &json!({"holder": "grace"}));
    transformed.transforms = Some(columns(&json!({"seat": {"op": "increment", "by": "1"}})));
    let refused = engine.apply(transformed).unwrap_err();
    assert!(refusal_message(&refused).contains("\"seat\""));

    assert_eq!(engine.get_outbox_depth().unwrap(), depth);
    assert_eq!(
        engine.read_row(SEATS, pk).unwrap().expect("row").columns["holder"],
        json!("ada")
    );

    engine
        .apply(mutation(SEATS, pk, Op::Update, &json!({"holder": "grace"})))
        .unwrap();
    engine
        .apply(mutation(SEATS, pk, Op::Delete, &json!({})))
        .unwrap();
}

/// A filter-targeted update naming a key column is refused whatever the
/// filters match, none included, so the answer never depends on local rows.
#[test]
fn a_targeted_update_that_names_a_key_column_is_refused() {
    let engine = engine();
    engine
        .apply(insert(
            SEATS,
            &json!({"hall": 1, "seat": 12, "holder": "ada"}),
        ))
        .unwrap();
    let depth = engine.get_outbox_depth().unwrap();

    for holder in ["ada", "nobody"] {
        let refused = engine
            .apply_where(ApplyWhere {
                table: SEATS.into(),
                filters: vec![eq("holder", json!(holder))],
                op: Op::Update,
                columns: columns(&json!({"seat": 13})),
                transforms: None,
                precondition: None,
                include_deleted: false,
                max_affected: None,
                returning: false,
                cardinality: None,
            })
            .unwrap_err();
        assert!(refusal_message(&refused).contains("\"seat\""), "{holder}");
    }
    assert_eq!(engine.get_outbox_depth().unwrap(), depth);
}

// MARK: - Reads

/// A read reports the key columns the row carries, an integer as an integer;
/// only a lone key column the row lacks is filled from the pk, and a composite
/// key adds nothing.
#[test]
fn a_read_keeps_the_row_key_columns_and_fills_only_a_missing_lone_one() {
    let store = LocalStore::open_in_memory().unwrap();
    store
        .put_server_row(NOTICES, "7", &columns(&json!({"id": 7, "body": "b"})), "1")
        .unwrap();
    store
        .put_server_row(TODOS, "p1", &columns(&json!({"title": "no id"})), "2")
        .unwrap();
    store
        .put_server_row(
            SEATS,
            r#"["1", "12"]"#,
            &columns(&json!({"hall": 1, "seat": 12})),
            "3",
        )
        .unwrap();
    let engine = engine_over(store);

    assert_eq!(
        engine.read_all_rows(NOTICES).unwrap(),
        [columns(&json!({"id": 7, "body": "b"}))]
    );
    assert_eq!(
        engine.read_all_rows(TODOS).unwrap(),
        [columns(&json!({"id": "p1", "title": "no id"}))]
    );
    assert_eq!(
        engine.read_all_rows(SEATS).unwrap(),
        [columns(&json!({"hall": 1, "seat": 12}))]
    );
    assert_eq!(
        rows(
            engine
                .query(SEATS, &filtered(vec![eq("seat", json!(12))]))
                .unwrap()
        ),
        [columns(&json!({"hall": 1, "seat": 12}))]
    );
}

// MARK: - Read paths

/// A file store holding readable rows beside one whose stored JSON does not
/// decode, so a read that reaches it fails.
struct Broken {
    _dir: tempfile::TempDir,
    engine: SyncEngine,
}

fn broken(table: &str, readable: &[(&str, Value)], unreadable: &str) -> Broken {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let store = LocalStore::open_path(&path).unwrap();
    for (pk, written) in readable {
        store
            .put_server_row(table, pk, &columns(written), "1")
            .unwrap();
    }
    write_unreadable_row(&path, table, unreadable);
    Broken {
        _dir: dir,
        engine: engine_over(store),
    }
}

fn write_unreadable_row(path: &Path, table: &str, pk: &str) {
    Connection::open(path)
        .unwrap()
        .execute(
            "INSERT INTO _kizunasync_rows(table_name, pk, row_json, deleted, updated_seq)
             VALUES (?1, ?2, '{not json', 0, '0')",
            params![table, pk],
        )
        .unwrap();
}

fn reached_the_broken_row(result: &Result<QueryResult, EngineError>) -> bool {
    matches!(result, Err(EngineError::Store(StoreError::Json(_))))
}

/// An `eq` or `in` on the one column of a single-column key reads only the
/// rows it names, whatever the column is called.
#[test]
fn a_lone_key_column_lookup_reads_only_the_rows_it_names() {
    let fixture = broken(
        SLUGS,
        &[("a", json!({"slug": "a"})), ("b", json!({"slug": "b"}))],
        "zz",
    );
    let engine = &fixture.engine;

    assert!(reached_the_broken_row(
        &engine.query(SLUGS, &filtered(vec![eq("title", json!("x"))]))
    ));
    assert_eq!(
        rows(
            engine
                .query(SLUGS, &filtered(vec![eq("slug", json!("b"))]))
                .unwrap()
        ),
        [columns(&json!({"slug": "b"}))]
    );
    let listed = Filter::In {
        column: "slug".into(),
        values: vec![json!("b"), json!("a"), json!("gone")],
    };
    assert_eq!(
        rows(engine.query(SLUGS, &filtered(vec![listed])).unwrap()).len(),
        2
    );
}

/// A composite key has no single column a filter names it by, so even an
/// `eq` on every key column reads the whole table, and `id` is an ordinary
/// column there.
#[test]
fn a_composite_key_lookup_takes_the_full_path() {
    let fixture = broken(
        SEATS,
        &[(r#"["1", "12"]"#, json!({"hall": 1, "seat": 12}))],
        r#"["9", "9"]"#,
    );
    let engine = &fixture.engine;

    let both = vec![eq("hall", json!(1)), eq("seat", json!(12))];
    assert!(reached_the_broken_row(
        &engine.query(SEATS, &filtered(both))
    ));
    assert!(reached_the_broken_row(&engine.query(
        SEATS,
        &filtered(vec![eq("id", json!(r#"["1", "12"]"#))])
    )));
}

fn is_in(column: &str, values: Vec<Value>) -> Filter {
    Filter::In {
        column: column.into(),
        values,
    }
}

fn target(table: &str, filters: Vec<Filter>) -> ApplyWhere {
    ApplyWhere {
        table: table.into(),
        filters,
        op: Op::Update,
        columns: columns(&json!({"body": "moved", "holder": "grace"})),
        transforms: None,
        precondition: None,
        include_deleted: false,
        max_affected: None,
        returning: false,
        cardinality: None,
    }
}

/// A float may compare equal to an integer with another spelling, so it needs a scan.
#[test]
fn an_integer_key_lookup_reads_only_the_rows_it_names() {
    let fixture = broken(
        NOTICES,
        &[("7", json!({"id": 7})), ("10", json!({"id": 10}))],
        "zz",
    );
    let engine = &fixture.engine;

    assert_eq!(
        rows(
            engine
                .query(NOTICES, &filtered(vec![eq("id", json!(7))]))
                .unwrap()
        ),
        [columns(&json!({"id": 7}))]
    );
    let listed = is_in(
        "id",
        vec![json!(10), json!(7), json!("7"), Value::Null, json!(true)],
    );
    assert_eq!(
        rows(engine.query(NOTICES, &filtered(vec![listed])).unwrap()),
        [columns(&json!({"id": 10})), columns(&json!({"id": 7}))],
        "the named rows come back in pk order, and the text \"7\" equals no integer"
    );

    for id in [
        json!(9_007_199_254_740_993_i64),
        json!(i64::MIN),
        json!(u64::MAX),
    ] {
        assert_eq!(
            rows(
                engine
                    .query(NOTICES, &filtered(vec![eq("id", id)]))
                    .unwrap()
            ),
            Vec::<Row>::new()
        );
    }
    for unbounded in [json!(7.0), json!(1.5)] {
        assert!(
            reached_the_broken_row(
                &engine.query(NOTICES, &filtered(vec![eq("id", unbounded.clone())]))
            ),
            "{unbounded}"
        );
    }
}

/// Integers on both sides of the largest one an f64 holds apart from its
/// neighbours, and the two ends of i64.
const EDGE_IDS: [i64; 11] = [
    0,
    7,
    -7,
    9_007_199_254_740_991,
    -9_007_199_254_740_991,
    9_007_199_254_740_992,
    -9_007_199_254_740_992,
    9_007_199_254_740_993,
    -9_007_199_254_740_993,
    i64::MIN,
    i64::MAX,
];

#[expect(
    clippy::cast_precision_loss,
    reason = "the float that rounds onto a neighbouring integer is the operand under test"
)]
fn as_float(id: i64) -> Value {
    json!(id as f64)
}

fn id_operand() -> impl Strategy<Value = Value> {
    let edge = || prop::sample::select(EDGE_IDS.as_slice());
    prop_oneof![
        3 => edge().prop_map(|id| json!(id)),
        1 => edge().prop_map(|id| json!(id.to_string())),
        1 => edge().prop_map(as_float),
        1 => prop::sample::select(vec![
            json!("07"),
            json!("7.0"),
            json!(7.5),
            json!(true),
            Value::Null,
            json!([7]),
        ]),
    ]
}

fn id_leaf() -> impl Strategy<Value = Filter> {
    prop_oneof![
        id_operand().prop_map(|operand| eq("id", operand)),
        prop::collection::vec(id_operand(), 1..4).prop_map(|operands| is_in("id", operands)),
    ]
}

fn id_filter() -> impl Strategy<Value = Filter> {
    let pair = || prop::collection::vec(id_leaf(), 2);
    prop_oneof![
        4 => id_leaf(),
        1 => pair().prop_map(|filters| Filter::And { filters }),
        1 => pair().prop_map(|filters| Filter::And {
            filters: vec![Filter::And { filters }],
        }),
        1 => pair().prop_map(|filters| Filter::Or { filters }),
        1 => id_leaf().prop_map(|leaf| Filter::Not {
            filter: Box::new(leaf),
        }),
    ]
}

/// The query answers what the evaluator answers over every stored row, and a
/// write under the same filters touches those rows.
fn lookup_matches_the_scan((ids, filters): (Vec<i64>, Vec<Filter>)) -> TestCaseResult {
    let store = LocalStore::open_in_memory()?;
    for id in &ids {
        store.put_server_row(NOTICES, &id.to_string(), &columns(&json!({"id": id})), "1")?;
    }
    // A write matching several rows needs a fresh mutation id for each one.
    let remote = Arc::new(ScriptedRemote::new());
    let engine = SyncEngine::new(store, config(), remote, EngineDeps::default());
    let stored = engine.read_local_rows(NOTICES)?;
    let table: Vec<Row> = stored.into_iter().map(|row| row.columns).collect();
    let plan = filtered(filters.clone());

    let scanned = apply_query(table, &plan)?;
    prop_assert_eq!(&engine.query(NOTICES, &plan)?, &scanned);

    let selected: Vec<String> = rows(scanned)
        .iter()
        .map(|row| row["id"].to_string())
        .collect();
    let written = engine.apply_where(target(NOTICES, filters))?;
    prop_assert_eq!(written.keys, selected);

    Ok(())
}

/// Whichever path a lookup takes, it answers what the evaluator answers over
/// the whole table, for any operand type and for the integers f64 cannot tell
/// apart.
#[test]
fn an_integer_key_lookup_answers_what_a_full_scan_answers() {
    let above = 9_007_199_254_740_992_i64;
    let near = vec![7, above, above + 1];
    let mut pinned: Vec<(Vec<i64>, Vec<Filter>)> = [
        eq("id", json!(7)),
        eq("id", json!(7.0)),
        eq("id", json!("7")),
        eq("id", json!(-1)),
        eq("id", json!(above)),
        eq("id", json!(above + 1)),
        is_in("id", vec![json!(7), json!(above + 1)]),
    ]
    .map(|filter| (near.clone(), vec![filter]))
    .into();
    pinned.push((vec![above, above + 1], vec![eq("id", json!(above))]));
    pinned.push((vec![7], vec![is_in("id", vec![Value::Null, json!(7)])]));
    let ids = prop::collection::btree_set(prop::sample::select(EDGE_IDS.as_slice()), 1..12)
        .prop_map(|ids| ids.into_iter().collect::<Vec<_>>());

    check_cases(
        500,
        pinned,
        &(ids, prop::collection::vec(id_filter(), 1..3)),
        lookup_matches_the_scan,
    );
}

/// A row inserted under an integer key reads back, and is targeted, by that
/// integer.
#[test]
fn an_integer_key_insert_reads_back_by_its_key() {
    let engine = engine();
    engine
        .apply(insert(NOTICES, &json!({"id": 42, "body": "doors at ten"})))
        .unwrap();

    let single = QueryPlan {
        cardinality: "single".into(),
        ..filtered(vec![eq("id", json!(42))])
    };
    assert_eq!(
        engine.query(NOTICES, &single).unwrap(),
        QueryResult::One(columns(&json!({"id": 42, "body": "doors at ten"})))
    );
    let applied = engine
        .apply_where(target(NOTICES, vec![is_in("id", vec![json!(42)])]))
        .unwrap();
    assert_eq!(applied.keys, ["42"]);
}

/// A row inserted under a composite key reads back, and is targeted, by its
/// key columns.
#[test]
fn a_composite_key_insert_reads_back_by_its_key_columns() {
    let engine = engine();
    engine
        .apply(insert(
            SEATS,
            &json!({"hall": 1, "seat": 12, "holder": "ada"}),
        ))
        .unwrap();
    engine
        .apply(insert(
            SEATS,
            &json!({"hall": 2, "seat": 12, "holder": "linus"}),
        ))
        .unwrap();

    let seat = vec![eq("hall", json!(1)), eq("seat", json!(12))];
    assert_eq!(
        rows(engine.query(SEATS, &filtered(seat.clone())).unwrap()),
        [columns(&json!({"hall": 1, "seat": 12, "holder": "ada"}))]
    );
    let row_of_hall_two = vec![
        eq("hall", json!(2)),
        is_in("seat", vec![json!(12), json!(13)]),
    ];
    assert_eq!(
        rows(engine.query(SEATS, &filtered(row_of_hall_two)).unwrap()),
        [columns(&json!({"hall": 2, "seat": 12, "holder": "linus"}))]
    );
    let applied = engine.apply_where(target(SEATS, seat)).unwrap();
    assert_eq!(applied.keys, [r#"["1", "12"]"#]);
}

// MARK: - Uuid keys

/// The server keeps a uuid in lowercase, so a uuid-shaped key value in any
/// case is lowercased before the pk is derived: the stored row, the queued
/// write and the push all carry the lowercase form, and a column outside the
/// key keeps what the app wrote.
#[tokio::test]
async fn an_uppercase_uuid_key_is_stored_queued_and_pushed_in_lowercase() {
    let remote = Arc::new(ScriptedRemote::new());
    let engine = SyncEngine::new(
        LocalStore::open_in_memory().unwrap(),
        config(),
        remote.clone(),
        EngineDeps::default(),
    );
    engine
        .apply(insert(
            TODOS,
            &json!({"id": UPPER_UUID, "note": UPPER_UUID}),
        ))
        .unwrap();
    engine
        .apply(insert(
            GRANTS,
            &json!({"tenant": UPPER_UUID, "slug": "Mixed-Case"}),
        ))
        .unwrap();

    let todo = engine.read_row(TODOS, LOWER_UUID).unwrap().expect("todo");
    assert_eq!(
        Value::Object(todo.columns),
        json!({"id": LOWER_UUID, "note": UPPER_UUID})
    );
    let grant_pk = format!(r#"["{LOWER_UUID}", "Mixed-Case"]"#);
    let grant = engine.read_row(GRANTS, &grant_pk).unwrap().expect("grant");
    assert_eq!(
        Value::Object(grant.columns),
        json!({"tenant": LOWER_UUID, "slug": "Mixed-Case"})
    );

    engine.push_once().await.unwrap();
    let pushed = remote.last_push.lock().unwrap().clone().expect("a push");
    let sent: Vec<(String, Value)> = pushed
        .batch
        .mutations
        .iter()
        .map(|mutation| (mutation.pk.clone(), Value::Object(mutation.columns.clone())))
        .collect();
    assert_eq!(
        sent,
        [
            (
                LOWER_UUID.to_string(),
                json!({"id": LOWER_UUID, "note": UPPER_UUID})
            ),
            (
                grant_pk,
                json!({"tenant": LOWER_UUID, "slug": "Mixed-Case"})
            ),
        ]
    );
    assert_eq!(engine.get_outbox_depth().unwrap(), 0);
}

/// Every pk the engine is handed is lowercased the same way: one it mints from
/// an uppercase uuid source, one the caller mints, one passed beside key
/// columns, and the pk an update or a delete targets.
#[test]
fn every_uuid_shaped_pk_the_engine_sees_is_lowercased() {
    let engine = SyncEngine::new(
        LocalStore::open_in_memory().unwrap(),
        config(),
        Arc::new(ScriptedRemote::new()),
        EngineDeps {
            uuid: Box::new(|| UPPER_UUID.into()),
            ..EngineDeps::default()
        },
    );
    engine
        .apply(insert(TODOS, &json!({"title": "minted by the engine"})))
        .unwrap();
    assert_eq!(
        engine.read_all_rows(TODOS).unwrap(),
        [columns(
            &json!({"id": LOWER_UUID, "title": "minted by the engine"})
        )]
    );

    let other_upper = "ABCDEF01-2345-4789-ABCD-EF0123456789";
    let other_lower = "abcdef01-2345-4789-abcd-ef0123456789";
    engine
        .apply(mutation(
            TODOS,
            other_upper,
            Op::Insert,
            &json!({"title": "minted by the host"}),
        ))
        .unwrap();
    assert!(engine.read_row(TODOS, other_lower).unwrap().is_some());

    let third_upper = "0123ABCD-0000-4000-8000-00000000C0DE";
    engine
        .apply(mutation(
            TODOS,
            third_upper,
            Op::Insert,
            &json!({"id": third_upper}),
        ))
        .unwrap();
    assert!(
        engine
            .read_row(TODOS, &third_upper.to_ascii_lowercase())
            .unwrap()
            .is_some()
    );

    let grant = format!(r#"["{UPPER_UUID}", "Mixed-Case"]"#);
    engine
        .apply(mutation(
            GRANTS,
            &grant,
            Op::Insert,
            &json!({"tenant": UPPER_UUID, "slug": "Mixed-Case"}),
        ))
        .unwrap();
    assert!(
        engine
            .read_row(GRANTS, &format!(r#"["{LOWER_UUID}", "Mixed-Case"]"#))
            .unwrap()
            .is_some()
    );

    engine
        .apply(mutation(
            TODOS,
            UPPER_UUID,
            Op::Update,
            &json!({"title": "renamed"}),
        ))
        .unwrap();
    engine
        .apply(mutation(TODOS, other_upper, Op::Delete, &json!({})))
        .unwrap();
    assert_eq!(
        engine
            .read_row(TODOS, LOWER_UUID)
            .unwrap()
            .expect("row")
            .columns["title"],
        json!("renamed")
    );
    assert!(engine.read_row(TODOS, other_lower).unwrap().is_none());

    let queued: Vec<String> = engine
        .list_outbox(10)
        .unwrap()
        .into_iter()
        .map(|entry| entry.pk)
        .collect();
    assert_eq!(
        queued,
        [
            LOWER_UUID.to_string(),
            other_lower.to_string(),
            third_upper.to_ascii_lowercase(),
            format!(r#"["{LOWER_UUID}", "Mixed-Case"]"#),
            LOWER_UUID.to_string(),
            other_lower.to_string(),
        ]
    );
}

/// A uuid-shaped operand of an `eq`, `neq` or `in` on a key column names its
/// lowercase form too, on the key path and on the full path alike, so a caller
/// spelling a uuid key in uppercase names the row the engine stored under the
/// lowercase form. A column outside the key compares what the app wrote.
#[test]
fn a_uuid_operand_on_a_key_column_names_its_lowercase_form_too() {
    let engine = engine();
    let other = "abcdef01-2345-4789-abcd-ef0123456789";
    engine
        .apply(insert(
            TODOS,
            &json!({"id": UPPER_UUID, "note": UPPER_UUID}),
        ))
        .unwrap();
    engine
        .apply(insert(TODOS, &json!({"id": other, "note": "plain"})))
        .unwrap();
    engine
        .apply(insert(GRANTS, &json!({"tenant": UPPER_UUID, "slug": "a"})))
        .unwrap();

    let ids = |table: &str, filters: Vec<Filter>| -> Vec<Value> {
        rows(engine.query(table, &filtered(filters)).unwrap())
            .into_iter()
            .map(|row| row.get("id").or_else(|| row.get("slug")).cloned().unwrap())
            .collect()
    };
    assert_eq!(
        ids(TODOS, vec![eq("id", json!(UPPER_UUID))]),
        [json!(LOWER_UUID)]
    );
    assert_eq!(
        ids(
            TODOS,
            vec![is_in("id", vec![json!(UPPER_UUID), json!("missing")])]
        ),
        [json!(LOWER_UUID)]
    );
    assert_eq!(
        ids(
            TODOS,
            vec![Filter::Neq {
                column: "id".into(),
                value: json!(UPPER_UUID)
            }]
        ),
        [json!(other)]
    );
    let either = Filter::Or {
        filters: vec![eq("id", json!(UPPER_UUID))],
    };
    assert_eq!(ids(TODOS, vec![either]), [json!(LOWER_UUID)]);
    let negated = Filter::Not {
        filter: Box::new(Filter::Neq {
            column: "id".into(),
            value: json!(UPPER_UUID),
        }),
    };
    assert_eq!(ids(TODOS, vec![negated]), [json!(LOWER_UUID)]);
    assert_eq!(
        ids(GRANTS, vec![eq("tenant", json!(UPPER_UUID))]),
        [json!("a")]
    );

    assert_eq!(
        ids(TODOS, vec![eq("note", json!(UPPER_UUID))]),
        [json!(LOWER_UUID)]
    );
    assert_eq!(
        ids(TODOS, vec![eq("note", json!(LOWER_UUID))]),
        Vec::<serde_json::Value>::new()
    );

    let applied = engine
        .apply_where(target(TODOS, vec![eq("id", json!(UPPER_UUID))]))
        .unwrap();
    assert_eq!(applied.keys, [LOWER_UUID]);
}

/// The lowercase form still takes the key path: an unreadable row beside
/// the named one is never reached.
#[test]
fn an_uppercase_uuid_key_lookup_reads_only_the_row_it_names() {
    let fixture = broken(TODOS, &[(LOWER_UUID, json!({"title": "x"}))], "zz");

    assert_eq!(
        rows(
            fixture
                .engine
                .query(TODOS, &filtered(vec![eq("id", json!(UPPER_UUID))]))
                .unwrap()
        ),
        [columns(&json!({"id": LOWER_UUID, "title": "x"}))]
    );
}

// MARK: - Text keys shaped like a uuid

/// The components the generated keys draw from: uuids in each letter case, texts just outside the uuid grammar, and plain text.
const KEY_TEXTS: [&str; 10] = [
    LOWER_UUID,
    UPPER_UUID,
    "5F0c1C2e-8F3a-4B6d-9C1e-2A7b3C4d5E6f",
    "abcdef01-2345-4789-abcd-ef0123456789",
    "ABCDEF01-2345-4789-ABCD-EF0123456789",
    "ABCDEF01-2345-4789-ABCD-EF012345678",
    "GBCDEF01-2345-4789-ABCD-EF0123456789",
    "ABCDEF01_2345_4789_ABCD_EF0123456789",
    "Plain",
    "plain",
];

/// The lowercase form of a uuid-shaped text, and any other text as it is.
fn lowercase_form(text: &str) -> String {
    let groups: Vec<&str> = text.split('-').collect();
    let shaped = groups.iter().map(|group| group.len()).eq([8, 4, 4, 4, 12])
        && groups
            .iter()
            .all(|group| group.bytes().all(|byte| byte.is_ascii_hexdigit()));
    if shaped {
        text.to_ascii_lowercase()
    } else {
        text.to_string()
    }
}

/// Whether `operand` names the key text `stored`: as written, or through its lowercase form.
fn names(operand: &str, stored: &str) -> bool {
    stored == operand || stored == lowercase_form(operand)
}

/// `text` in uppercase when it is a lowercase uuid, so an address spells it in another case.
fn in_other_case(text: &str) -> String {
    let upper = text.to_ascii_uppercase();
    if lowercase_form(&upper) == text {
        upper
    } else {
        text.to_string()
    }
}

/// The pk of the key `components`: the text of a lone one, the jsonb array text of several.
fn key_pk(components: &[String]) -> String {
    match components {
        [only] => only.clone(),
        several => {
            let quoted: Vec<String> = several.iter().map(|text| format!("\"{text}\"")).collect();
            format!("[{}]", quoted.join(", "))
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum Operator {
    Eq,
    Neq,
    In,
}

#[derive(Debug, Clone, Copy)]
enum Act {
    Read,
    ByPk(Op),
    ByFilter(Op),
}

#[derive(Debug)]
struct KeyCase {
    composite: bool,
    rows: Vec<[usize; 2]>,
    act: Act,
    operator: Operator,
    column: usize,
    operands: Vec<usize>,
    row: prop::sample::Index,
    other_case: bool,
}

impl KeyCase {
    fn table(&self) -> &'static str {
        if self.composite { GRANTS } else { SLUGS }
    }

    fn key(&self) -> &'static [&'static str] {
        if self.composite {
            &["tenant", "slug"]
        } else {
            &["slug"]
        }
    }

    /// The stored keys, each one once.
    fn stored(&self) -> Vec<Vec<String>> {
        let mut stored: Vec<Vec<String>> = Vec::new();
        for picks in &self.rows {
            let components: Vec<String> = picks
                .iter()
                .take(self.key().len())
                .map(|pick| KEY_TEXTS[*pick].to_string())
                .collect();
            if !stored.contains(&components) {
                stored.push(components);
            }
        }
        stored
    }

    fn operands(&self) -> Vec<&'static str> {
        let count = match self.operator {
            Operator::Eq | Operator::Neq => 1,
            Operator::In => self.operands.len(),
        };
        self.operands
            .iter()
            .take(count)
            .map(|pick| KEY_TEXTS[*pick])
            .collect()
    }

    fn filter(&self) -> Filter {
        let column = self.key()[self.column % self.key().len()].to_string();
        let operands = self.operands();
        match self.operator {
            Operator::Eq => eq(&column, json!(operands[0])),
            Operator::Neq => Filter::Neq {
                column,
                value: json!(operands[0]),
            },
            Operator::In => is_in(&column, operands.iter().map(|text| json!(text)).collect()),
        }
    }

    /// The rows the filter names, by a linear scan.
    fn filtered_rows(&self, stored: &[Vec<String>]) -> Vec<usize> {
        let column = self.column % self.key().len();
        let operands = self.operands();
        (0..stored.len())
            .filter(|row| {
                let listed = operands
                    .iter()
                    .any(|operand| names(operand, &stored[*row][column]));
                match self.operator {
                    Operator::Eq | Operator::In => listed,
                    Operator::Neq => !listed,
                }
            })
            .collect()
    }

    /// The pk an app passes for one stored row, and the row it names: the one stored under that text, else under its lowercase form. Only a row stored wholly in lowercase is spelled in another case, so every address names a row.
    fn addressed(&self, stored: &[Vec<String>]) -> (String, usize) {
        let picked = &stored[self.row.index(stored.len())];
        let recased = self.other_case && picked.iter().all(|part| lowercase_form(part) == *part);
        let spelled: Vec<String> = picked
            .iter()
            .map(|part| {
                if recased {
                    in_other_case(part)
                } else {
                    part.clone()
                }
            })
            .collect();
        let exact = stored.iter().position(|row| *row == spelled);
        let row = exact.or_else(|| {
            let lowered: Vec<String> = spelled.iter().map(|text| lowercase_form(text)).collect();
            stored.iter().position(|row| *row == lowered)
        });
        (key_pk(&spelled), row.unwrap())
    }
}

fn key_case() -> impl Strategy<Value = KeyCase> {
    let pick = 0..KEY_TEXTS.len();
    let write = prop_oneof![Just(Op::Update), Just(Op::Delete)];
    let act = prop_oneof![
        Just(Act::Read),
        write.clone().prop_map(Act::ByPk),
        write.prop_map(Act::ByFilter),
    ];
    let operator = prop_oneof![Just(Operator::Eq), Just(Operator::Neq), Just(Operator::In)];
    (
        any::<bool>(),
        prop::collection::vec([pick.clone(), pick.clone()], 1..=4),
        act,
        operator,
        0..2_usize,
        prop::collection::vec(pick, 1..=3),
        any::<prop::sample::Index>(),
        any::<bool>(),
    )
        .prop_map(
            |(composite, rows, act, operator, column, operands, row, other_case)| KeyCase {
                composite,
                rows,
                act,
                operator,
                column,
                operands,
                row,
                other_case,
            },
        )
}

/// A store holding `stored` as pulled rows, each carrying its position in `n`.
fn pulled(case: &KeyCase, stored: &[Vec<String>]) -> SyncEngine {
    let store = LocalStore::open_in_memory().unwrap();
    for (position, components) in stored.iter().enumerate() {
        let mut row = Map::from_iter([("n".to_string(), json!(position))]);
        for (column, text) in case.key().iter().zip(components) {
            row.insert((*column).to_string(), json!(text));
        }
        store
            .put_server_row(case.table(), &key_pk(components), &row, "1")
            .unwrap();
    }
    // A filtered write mints one mutation id per row it changes, so the ids have to differ.
    SyncEngine::new(
        store,
        config(),
        Arc::new(ScriptedRemote::new()),
        EngineDeps::default(),
    )
}

/// Run the case's write and answer the rows it has to change.
fn write(engine: &SyncEngine, case: &KeyCase, stored: &[Vec<String>]) -> (Op, Vec<usize>) {
    let columns_of = |op: Op| match op {
        Op::Delete => json!({}),
        Op::Insert | Op::Update => json!({"done": true}),
    };
    match case.act {
        Act::Read => (Op::Update, Vec::new()),
        Act::ByPk(op) => {
            let (pk, row) = case.addressed(stored);
            engine
                .apply(mutation(case.table(), &pk, op, &columns_of(op)))
                .unwrap();
            (op, vec![row])
        }
        Act::ByFilter(op) => {
            let request = ApplyWhere {
                op,
                columns: columns(&columns_of(op)),
                ..target(case.table(), vec![case.filter()])
            };
            engine.apply_where(request).unwrap();
            (op, case.filtered_rows(stored))
        }
    }
}

fn check_key_case(case: &KeyCase) -> TestCaseResult {
    let stored = case.stored();
    let engine = pulled(case, &stored);

    if matches!(case.act, Act::Read) {
        let mut read: Vec<u64> = rows(
            engine
                .query(case.table(), &filtered(vec![case.filter()]))
                .unwrap(),
        )
        .iter()
        .map(|row| row["n"].as_u64().unwrap())
        .collect();
        read.sort_unstable();
        let expected: Vec<u64> = case
            .filtered_rows(&stored)
            .into_iter()
            .map(|row| row as u64)
            .collect();
        prop_assert_eq!(read, expected);
    }

    let (op, changed) = write(&engine, case, &stored);
    for (position, components) in stored.iter().enumerate() {
        let row = engine.read_row(case.table(), &key_pk(components)).unwrap();
        if !changed.contains(&position) {
            let kept = row.expect("kept");
            prop_assert_eq!(kept.columns.get("done"), None);
        } else if op == Op::Delete {
            prop_assert!(row.is_none(), "{components:?} is still there");
        } else {
            let kept = row.expect("kept");
            prop_assert_eq!(kept.columns.get("done"), Some(&json!(true)));
        }
    }
    let deleted = if op == Op::Delete { changed.len() } else { 0 };
    prop_assert_eq!(
        engine.read_all_rows(case.table()).unwrap().len(),
        stored.len() - deleted
    );
    let mut queued: Vec<String> = engine
        .list_outbox(10)
        .unwrap()
        .into_iter()
        .map(|entry| entry.pk)
        .collect();
    queued.sort_unstable();
    let mut expected: Vec<String> = changed.iter().map(|row| key_pk(&stored[*row])).collect();
    expected.sort_unstable();
    prop_assert_eq!(queued, expected);
    Ok(())
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(200))]

    #[test]
    fn a_pulled_key_is_addressed_by_the_text_the_server_sent(case in key_case()) {
        check_key_case(&case)?;
    }
}

// MARK: - Key length

/// A key of 2600 bytes is stored and queued, whether its bytes are one or two
/// to a character.
#[test]
fn a_key_of_2600_bytes_is_accepted() {
    for slug in ["a".repeat(2600), "é".repeat(1300)] {
        let engine = engine();

        engine
            .apply(insert(SLUGS, &json!({ "slug": slug })))
            .unwrap();

        assert!(engine.read_row(SLUGS, &slug).unwrap().is_some());
        assert_eq!(engine.list_outbox(10).unwrap()[0].pk, slug);
    }
}

/// The limit counts the bytes of the key text, the JSON array of a composite
/// key included, and a refused write stores and queues nothing.
#[test]
fn a_key_over_2600_bytes_is_refused() {
    let long = "a".repeat(2601);
    let multibyte = format!("{}a", "é".repeat(1300));
    let writes = [
        insert(SLUGS, &json!({ "slug": long })),
        insert(SLUGS, &json!({ "slug": multibyte })),
        insert(GRANTS, &json!({"tenant": "a".repeat(2593), "slug": "b"})),
        mutation(SLUGS, &long, Op::Update, &json!({"title": "x"})),
        mutation(SLUGS, &long, Op::Delete, &json!({})),
    ];

    for write in writes {
        let engine = engine();
        let table = write.table.clone();

        let refused = engine.apply(write).unwrap_err();

        let message = refusal_message(&refused);
        assert!(
            message.contains(&table) && message.contains("2600 bytes"),
            "{message}"
        );
        assert!(engine.list_outbox(10).unwrap().is_empty());
    }
}
