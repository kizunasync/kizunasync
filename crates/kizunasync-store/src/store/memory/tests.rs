use crate::store::LocalStore;
use crate::types::{DeadLetterRecord, LocalMutation};
use kizunasync_db::{Connection, params};
use kizunasync_protocol::{ColumnValues, Op};
use proptest::prelude::*;
use serde_json::json;
use std::collections::BTreeMap;

const NOW: &str = "2020-01-01T00:00:00.000Z";
const TABLES: [&str; 2] = ["todos", "notes"];
const KEYS: [&str; 2] = ["a", "b"];

fn columns(n: i64) -> ColumnValues {
    ColumnValues::from_iter([("n".into(), json!(n))])
}

fn mutation(table: &str, pk: &str, op: Op, n: i64) -> LocalMutation {
    LocalMutation {
        table: table.into(),
        pk: pk.into(),
        op,
        columns: if op == Op::Delete {
            ColumnValues::new()
        } else {
            columns(n)
        },
        transforms: None,
        precondition: None,
        batch_id: None,
        hlc: None,
        mutation_id: None,
    }
}

/// Queue a local write, turned into one the visible row allows. Inside a
/// transaction the write runs as the body of [`LocalStore::apply`], which opens
/// its own.
fn apply(store: &LocalStore, table: &str, pk: &str, op: Op, n: i64, id: &str, open: bool) {
    let visible = store.read(table, pk).unwrap().is_some();
    let op = match op {
        Op::Insert if visible => Op::Update,
        Op::Update | Op::Delete if !visible => Op::Insert,
        other => other,
    };
    let write = mutation(table, pk, op, n);
    if open {
        store.apply_inner(&write, id, NOW).unwrap();
    } else {
        store.apply(&write, id, NOW, None).unwrap();
    }
}

fn queue_count(store: &LocalStore) -> i64 {
    store
        .connection()
        .query_row("SELECT COUNT(*) FROM _kizunasync_outbox", [], |row| {
            row.get(0)
        })
        .unwrap()
}

fn image_rows(store: &LocalStore, table: &str) -> Option<BTreeMap<String, ColumnValues>> {
    store
        .with_image(table, None, |image| {
            image.select(&[], None, None).unwrap().into_iter().collect()
        })
        .unwrap()
}

fn file_rows(store: &LocalStore, table: &str) -> BTreeMap<String, ColumnValues> {
    store
        .read_all(table)
        .unwrap()
        .into_iter()
        .map(|row| (row.pk, row.columns))
        .collect()
}

fn assert_memory_equals_file(store: &LocalStore) {
    for table in TABLES {
        if let Some(held) = image_rows(store, table) {
            assert_eq!(held, file_rows(store, table), "{table}");
        }
        assert_eq!(
            i64::try_from(store.outbox_depth().unwrap()).unwrap(),
            queue_count(store)
        );
    }
}

/// Drop the oldest queued write. Inside a transaction the drop runs as the body
/// of [`LocalStore::dead_letter`], which opens its own.
fn dead_letter_head(store: &LocalStore, open: bool) {
    let Some(entry) = store.list_outbox(1).unwrap().into_iter().next() else {
        return;
    };
    let records = [DeadLetterRecord {
        entry,
        reason: "PERMANENT_TRANSPORT".into(),
        created_at: NOW.into(),
        at: 1,
    }];
    if open {
        store.dead_letter_inner(&records, NOW).unwrap();
    } else {
        store.dead_letter(&records, NOW).unwrap();
    }
}

fn clear_head(store: &LocalStore) {
    let Some(entry) = store.list_outbox(1).unwrap().into_iter().next() else {
        return;
    };
    store.clear_outbox_ids(&[entry.mutation_id]).unwrap();
}

/// `reset` is not a [`Leaf`]: it opens its own transaction and has no body to
/// run inside another one.
#[derive(Clone, Debug)]
enum Step {
    One(Leaf),
    Reset,
    Tx { steps: Vec<Leaf>, commit: bool },
}

#[derive(Clone, Debug)]
enum Leaf {
    Write {
        table: u8,
        key: u8,
        op: Op,
        n: i64,
    },
    Server {
        table: u8,
        key: u8,
        n: i64,
    },
    Tombstone {
        table: u8,
        key: u8,
    },
    DeleteRow {
        table: u8,
        key: u8,
    },
    Revert {
        table: u8,
        key: u8,
        row: Option<i64>,
    },
    DeadLetter,
    ClearHead,
    Read {
        table: u8,
    },
    Depth,
}

fn leaf() -> impl Strategy<Value = Leaf> {
    let op = prop_oneof![Just(Op::Insert), Just(Op::Update), Just(Op::Delete)];
    prop_oneof![
        (0u8..2, 0u8..2, op, any::<i64>()).prop_map(|(table, key, op, n)| Leaf::Write {
            table,
            key,
            op,
            n
        }),
        (0u8..2, 0u8..2, any::<i64>()).prop_map(|(table, key, n)| Leaf::Server { table, key, n }),
        (0u8..2, 0u8..2).prop_map(|(table, key)| Leaf::Tombstone { table, key }),
        (0u8..2, 0u8..2).prop_map(|(table, key)| Leaf::DeleteRow { table, key }),
        (0u8..2, 0u8..2, any::<Option<i64>>()).prop_map(|(table, key, row)| Leaf::Revert {
            table,
            key,
            row
        }),
        Just(Leaf::DeadLetter),
        Just(Leaf::ClearHead),
        (0u8..2).prop_map(|table| Leaf::Read { table }),
        Just(Leaf::Depth),
    ]
}

fn step() -> impl Strategy<Value = Step> {
    prop_oneof![
        9 => leaf().prop_map(Step::One),
        1 => Just(Step::Reset),
        2 => (prop::collection::vec(leaf(), 1..4), any::<bool>())
            .prop_map(|(steps, commit)| Step::Tx { steps, commit }),
    ]
}

fn run_leaf(store: &LocalStore, leaf: &Leaf, id: &str, open: bool) {
    let name = |table: u8, key: u8| (TABLES[usize::from(table)], KEYS[usize::from(key)]);
    match leaf {
        Leaf::Write { table, key, op, n } => {
            let (table, pk) = name(*table, *key);
            apply(store, table, pk, *op, *n, id, open);
        }
        Leaf::Server { table, key, n } => {
            let (table, pk) = name(*table, *key);
            store.put_server_row(table, pk, &columns(*n), "1").unwrap();
        }
        Leaf::Tombstone { table, key } => {
            let (table, pk) = name(*table, *key);
            store.apply_tombstone(table, pk, "2", NOW).unwrap();
        }
        Leaf::DeleteRow { table, key } => {
            let (table, pk) = name(*table, *key);
            store.delete_row(table, pk).unwrap();
        }
        Leaf::Revert { table, key, row } => {
            let (table, pk) = name(*table, *key);
            let pre = row.map(columns);
            store.revert_row(table, pk, pre.as_ref()).unwrap();
        }
        Leaf::DeadLetter => dead_letter_head(store, open),
        Leaf::ClearHead => clear_head(store),
        Leaf::Read { table } => {
            let _ = image_rows(store, TABLES[usize::from(*table)]);
        }
        Leaf::Depth => {
            let _ = store.outbox_depth().unwrap();
        }
    }
}

fn run_step(store: &LocalStore, step: &Step, id: &str) {
    match step {
        Step::One(leaf) => run_leaf(store, leaf, id, false),
        Step::Reset => {
            store.reset(1, "c1").unwrap();
        }
        Step::Tx { steps, commit } => {
            let result: Result<(), crate::StoreError> = store.transaction(|| {
                for (position, leaf) in steps.iter().enumerate() {
                    run_leaf(store, leaf, &format!("{id}-{position}"), true);
                }
                if *commit {
                    Ok(())
                } else {
                    Err(crate::StoreError::Constraint("rolled back".into()))
                }
            });
            assert_eq!(result.is_ok(), *commit, "{result:?}");
        }
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn the_memory_answers_what_the_file_holds(
        budget in prop_oneof![Just(0_usize), Just(60), Just(32 << 20)],
        which in prop::collection::vec(any::<bool>(), 1..41),
        steps in prop::collection::vec(step(), 1..41),
    ) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("store.db");
        let left = LocalStore::open_path_with_budget(&path, budget).unwrap();
        let right = LocalStore::open_path_with_budget(&path, budget).unwrap();
        let len = which.len().min(steps.len());
        for (index, (on_right, step)) in which.iter().zip(steps.iter()).take(len).enumerate() {
            let store = if *on_right { &right } else { &left };
            run_step(store, step, &format!("m{index}"));
            assert_memory_equals_file(&left);
            assert_memory_equals_file(&right);
        }
    }
}

#[test]
fn a_held_table_answers_a_second_read_from_memory() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let store = LocalStore::open_path(&path).unwrap();
    store
        .put_server_row("todos", "a", &columns(1), "1")
        .unwrap();
    let first = image_rows(&store, "todos").unwrap();
    assert_eq!(first.get("a"), Some(&columns(1)));

    Connection::open(&path)
        .unwrap()
        .execute(
            "UPDATE _kizunasync_rows SET row_json = ?1 WHERE table_name = ?2 AND pk = ?3",
            params![r#"{"n":99}"#, "todos", "a"],
        )
        .unwrap();

    let second = image_rows(&store, "todos").unwrap();
    assert_eq!(second.get("a"), Some(&columns(1)));
    assert_eq!(
        store.read("todos", "a").unwrap().unwrap().columns,
        columns(99)
    );
}

#[test]
fn a_table_past_the_budget_is_never_held_and_still_answers() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let store = LocalStore::open_path_with_budget(&path, 8).unwrap();
    store
        .put_server_row("todos", "a", &columns(1), "1")
        .unwrap();
    store
        .put_server_row("todos", "b", &columns(2), "1")
        .unwrap();
    assert!(!store.holds_image("todos"));
    assert!(image_rows(&store, "todos").is_none());
    assert_eq!(file_rows(&store, "todos").len(), 2);
    assert_eq!(
        store.read("todos", "a").unwrap().unwrap().columns,
        columns(1)
    );
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(24))]

    #[test]
    fn a_table_can_fit_again_after_a_delete_or_a_replacement(
        large in 10_000_i64..100_000_000,
        delete in any::<bool>(),
        hot in any::<bool>(),
    ) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("store.db");
        let store = LocalStore::open_path_with_budget(&path, 14).unwrap();
        store.put_server_row("todos", "a", &columns(1), "1").unwrap();
        if hot {
            prop_assert!(image_rows(&store, "todos").is_some());
        }
        store.put_server_row("todos", "b", &columns(large), "2").unwrap();
        prop_assert!(image_rows(&store, "todos").is_none());
        store.for_each_row("todos", |_| {
            Ok::<_, crate::error::StoreError>(std::ops::ControlFlow::Break(()))
        }).unwrap();
        prop_assert!(matches!(store.memory.tables.borrow().get("todos"), Some(super::Slot::TooLarge)));
        if delete {
            store.delete_row("todos", "b").unwrap();
        } else {
            store.put_server_row("todos", "b", &columns(2), "3").unwrap();
        }
        let nested = store.with_image("notes", None, |_| file_rows(&store, "todos")).unwrap();
        let expected = file_rows(&store, "todos");
        prop_assert_eq!(nested.as_ref(), Some(&expected));
        prop_assert_eq!(image_rows(&store, "todos"), Some(expected));
        prop_assert!(store.holds_image("todos"));
    }
}
