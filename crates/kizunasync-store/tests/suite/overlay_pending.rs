//! The one overlay of queued writes onto rows a reconcile or a pull replaced
//! (D-outbox-rebase): FIFO, only onto the rows the caller reset, a queued
//! delete always replayed, and never a queued insert or update over a
//! tombstone the server sent.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use kizunasync_protocol::{ColumnValues, Op};
use kizunasync_store::{DeadLetterRecord, LocalMutation, LocalStore, StoreError};
use proptest::prelude::*;
use serde_json::{Value, json};
use std::collections::BTreeSet;

const NOW: &str = "2020-01-01T00:00:00.000Z";

fn columns(value: Value) -> ColumnValues {
    match value {
        Value::Object(map) => map,
        other => panic!("columns must be an object, got {other}"),
    }
}

fn write(store: &LocalStore, mutation_id: &str, pk: &str, op: Op, value: Value) {
    store
        .apply(
            &LocalMutation {
                table: "todos".into(),
                pk: pk.into(),
                op,
                columns: columns(value),
                transforms: None,
                precondition: None,
                batch_id: None,
                hlc: None,
                mutation_id: None,
            },
            mutation_id,
            NOW,
            None,
        )
        .expect("apply");
}

fn reset_of(pks: &[&str]) -> BTreeSet<(String, String)> {
    pks.iter()
        .map(|pk| ("todos".to_string(), (*pk).to_string()))
        .collect()
}

fn overlay(store: &LocalStore, pks: &[&str]) {
    store
        .transaction(|| store.overlay_pending(&reset_of(pks), NOW))
        .expect("overlay");
}

fn row(store: &LocalStore, pk: &str) -> Option<ColumnValues> {
    store
        .read("todos", pk)
        .expect("read")
        .map(|row| row.columns)
}

#[test]
fn queued_writes_replay_in_order_onto_the_reset_rows_only() {
    let store = LocalStore::open_in_memory().expect("open");
    write(&store, "m1", "p1", Op::Insert, json!({ "title": "a" }));
    write(&store, "m2", "p1", Op::Update, json!({ "title": "b" }));
    write(&store, "m3", "p1", Op::Update, json!({ "note": "n" }));
    write(&store, "m4", "p2", Op::Insert, json!({ "title": "x" }));
    store
        .put_server_row("todos", "p1", &columns(json!({ "title": "server" })), "5")
        .expect("server p1");
    store
        .put_server_row("todos", "p2", &columns(json!({ "title": "server" })), "5")
        .expect("server p2");

    overlay(&store, &["p1"]);

    assert_eq!(
        row(&store, "p1"),
        Some(columns(json!({ "title": "b", "note": "n" })))
    );
    assert_eq!(
        row(&store, "p2"),
        Some(columns(json!({ "title": "server" }))),
        "a row the caller did not reset already holds its queued write"
    );
    assert_eq!(
        store.outbox_depth().expect("depth"),
        4,
        "nothing is queued twice"
    );
}

#[test]
fn a_queued_delete_replays_as_a_tombstone() {
    let store = LocalStore::open_in_memory().expect("open");
    write(&store, "m1", "p1", Op::Delete, json!({}));
    store
        .put_server_row("todos", "p1", &columns(json!({ "title": "server" })), "5")
        .expect("server p1");

    overlay(&store, &["p1"]);

    assert_eq!(row(&store, "p1"), None);
    assert!(store.has_tombstone("todos", "p1").expect("tombstone"));
}

#[test]
fn a_queued_write_never_resurrects_a_tombstoned_row() {
    let store = LocalStore::open_in_memory().expect("open");
    write(&store, "m1", "p1", Op::Insert, json!({ "title": "a" }));
    write(&store, "m2", "p1", Op::Update, json!({ "title": "b" }));
    store
        .apply_tombstone("todos", "p1", "7", NOW)
        .expect("pulled tombstone");

    overlay(&store, &["p1"]);

    assert_eq!(row(&store, "p1"), None);
    assert_eq!(
        store.outbox_depth().expect("depth"),
        2,
        "the writes stay queued"
    );
}

#[test]
fn a_fresh_snapshot_can_remove_the_row_under_one_or_more_queued_updates() {
    for count in 1..=2 {
        let store = LocalStore::open_in_memory().expect("open");
        store
            .put_server_row(
                "todos",
                "p1",
                &columns(json!({"id": "p1", "title": "first"})),
                "1",
            )
            .unwrap();
        for index in 0..count {
            write(
                &store,
                &format!("m{index}"),
                "p1",
                Op::Update,
                json!({"title": index}),
            );
        }
        store.delete_row("todos", "p1").unwrap();
        overlay(&store, &["p1"]);

        assert_eq!(row(&store, "p1"), None);
        let queued = store.list_outbox(10).unwrap();
        assert_eq!(queued.len(), count);
        assert!(queued.iter().all(|entry| entry.pre_image.is_none()));
    }
}

#[test]
fn a_fresh_snapshot_preserves_an_insert_that_never_reached_the_server() {
    let store = LocalStore::open_in_memory().expect("open");
    write(
        &store,
        "m1",
        "p1",
        Op::Insert,
        json!({"id": "p1", "title": "local"}),
    );
    write(&store, "m2", "p1", Op::Update, json!({"title": "edited"}));
    store.delete_row("todos", "p1").unwrap();
    overlay(&store, &["p1"]);

    assert_eq!(
        row(&store, "p1"),
        Some(columns(json!({"id": "p1", "title": "edited"})))
    );
    assert_eq!(store.list_outbox(10).unwrap().len(), 2);
}

#[test]
fn a_failed_overlay_rolls_back_with_the_callers_transaction() {
    let store = LocalStore::open_in_memory().expect("open");
    write(&store, "m1", "p1", Op::Update, json!({ "title": "b" }));
    store
        .put_server_row("todos", "p1", &columns(json!({ "title": "server" })), "5")
        .expect("server p1");

    let outcome: Result<(), StoreError> = store.transaction(|| {
        store.overlay_pending(&reset_of(&["p1"]), NOW)?;
        Err(StoreError::Constraint(
            "the caller's later write failed".into(),
        ))
    });

    assert!(outcome.is_err());
    assert_eq!(
        row(&store, "p1"),
        Some(columns(json!({ "title": "server" })))
    );
}

#[test]
fn a_dead_letter_replays_the_writes_queued_behind_the_dropped_one() {
    let store = LocalStore::open_in_memory().expect("open");
    store
        .put_server_row(
            "todos",
            "p1",
            &columns(json!({ "title": "orig", "note": null })),
            "1",
        )
        .expect("server p1");
    write(&store, "m1", "p1", Op::Update, json!({ "title": "one" }));
    write(&store, "m2", "p1", Op::Update, json!({ "note": "two" }));
    let head = store.list_outbox(1).expect("outbox").remove(0);
    assert_eq!(head.mutation_id, "m1");

    store
        .dead_letter(
            &[DeadLetterRecord {
                entry: head,
                reason: "PERMANENT_TRANSPORT".into(),
                created_at: NOW.into(),
                at: 1_577_836_800_000,
            }],
            NOW,
        )
        .expect("dead letter");

    assert_eq!(
        row(&store, "p1"),
        Some(columns(json!({ "title": "orig", "note": "two" })))
    );
    let queued = store.list_outbox(10).expect("outbox");
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].mutation_id, "m2");
    assert_eq!(store.list_dead_letters().expect("dead letters").len(), 1);
}

/// One queued update: plain column values, or one transform.
#[derive(Clone, Debug)]
enum Accepted {
    Title(String),
    Increment(i64),
    Union(Vec<String>),
    Remove(Vec<String>),
}

fn accepted() -> impl Strategy<Value = Accepted> {
    let values = || prop::collection::vec("[a-z]{1,3}", 1..3);
    prop_oneof![
        "[a-z]{1,4}".prop_map(Accepted::Title),
        (-5i64..6).prop_map(Accepted::Increment),
        values().prop_map(Accepted::Union),
        values().prop_map(Accepted::Remove),
    ]
}

/// A cell of the server's row, of any JSON shape, or absent.
fn server_cell() -> impl Strategy<Value = Option<Value>> {
    prop_oneof![
        Just(None),
        Just(Some(Value::Null)),
        Just(Some(json!(true))),
        Just(Some(json!(3))),
        Just(Some(json!(1.5))),
        Just(Some(json!("x"))),
        Just(Some(json!("7"))),
        prop::collection::vec("[a-z]{1,3}", 0..4).prop_map(|items| Some(json!(items))),
        Just(Some(json!({ "k": 1 }))),
    ]
}

fn seed_row() -> ColumnValues {
    columns(json!({ "title": "seed", "n": 0, "labels": [] }))
}

fn queue_accepted(store: &LocalStore, mutation_id: &str, write: &Accepted) {
    let transform = |column: &str, spec: Value| Some(columns(json!({ column: spec })));
    let (cols, transforms) = match write {
        Accepted::Title(title) => (json!({ "title": title }), None),
        Accepted::Increment(by) => (
            json!({}),
            transform("n", json!({ "op": "increment", "by": by })),
        ),
        Accepted::Union(values) => (
            json!({}),
            transform("labels", json!({ "op": "arrayUnion", "values": values })),
        ),
        Accepted::Remove(values) => (
            json!({}),
            transform("labels", json!({ "op": "arrayRemove", "values": values })),
        ),
    };
    store
        .apply(
            &LocalMutation {
                table: "todos".into(),
                pk: "p1".into(),
                op: Op::Update,
                columns: columns(cols),
                transforms,
                precondition: None,
                batch_id: None,
                hlc: None,
                mutation_id: None,
            },
            mutation_id,
            NOW,
            None,
        )
        .expect("apply");
}

/// The documented rules folded over the server's row: a plain value replaces,
/// an increment adds to an integer or an integer text, counts an absent or null
/// cell as zero and leaves any other, and an array transform over a cell that is
/// not an array starts from an empty list.
fn replayed(server: ColumnValues, writes: &[Accepted]) -> ColumnValues {
    let mut row = server;
    for write in writes {
        match write {
            Accepted::Title(title) => {
                row.insert("title".into(), json!(title));
            }
            Accepted::Increment(by) => {
                let base = match row.get("n") {
                    None | Some(Value::Null) => Some(0),
                    Some(Value::String(text)) => text.parse::<i64>().ok(),
                    Some(cell) => cell.as_i64(),
                };
                if let Some(base) = base {
                    row.insert("n".into(), json!(base + by));
                }
            }
            Accepted::Union(values) => {
                let mut labels = labels_of(&row);
                for value in values {
                    if !labels.contains(&json!(value)) {
                        labels.push(json!(value));
                    }
                }
                row.insert("labels".into(), Value::Array(labels));
            }
            Accepted::Remove(values) => {
                let mut labels = labels_of(&row);
                labels.retain(|item| !values.iter().any(|value| item == &json!(value)));
                row.insert("labels".into(), Value::Array(labels));
            }
        }
    }
    row
}

fn labels_of(row: &ColumnValues) -> Vec<Value> {
    row.get("labels")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(500))]

    #[test]
    fn an_accepted_write_replays_over_any_server_row(
        writes in prop::collection::vec(accepted(), 1..5),
        title in server_cell(),
        n in server_cell(),
        labels in server_cell()
    ) {
        let store = LocalStore::open_in_memory().unwrap();
        store.put_server_row("todos", "p1", &seed_row(), "1").unwrap();
        for (index, write) in writes.iter().enumerate() {
            queue_accepted(&store, &format!("w{index}"), write);
        }
        let depth = store.outbox_depth().unwrap();
        let mut server_row = seed_row();
        for (column, cell) in [("title", title), ("n", n), ("labels", labels)] {
            match cell {
                Some(cell) => server_row.insert(column.into(), cell),
                None => server_row.remove(column),
            };
        }
        store
            .transaction(|| {
                store.put_server_row("todos", "p1", &server_row, "2")?;
                store.overlay_pending(&reset_of(&["p1"]), NOW)
            })
            .unwrap();
        assert_eq!(store.outbox_depth().unwrap(), depth);
        assert_eq!(row(&store, "p1"), Some(replayed(server_row, &writes)));
    }
}
