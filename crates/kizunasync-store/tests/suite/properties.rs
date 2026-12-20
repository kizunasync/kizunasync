//! Durable state after write conflicts, rollback and replay.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use kizunasync_protocol::{ColumnValues, Op};
use kizunasync_store::{
    AttachmentEntry, AttachmentFailure, AttachmentState, LocalMutation, LocalStore, StoreError,
    apply_transforms,
};
use proptest::prelude::*;
use proptest::test_runner::{TestCaseError, TestRunner};
use serde_json::{Value, json};

fn columns(n: i64) -> ColumnValues {
    ColumnValues::from_iter([("n".into(), json!(n))])
}

fn write(pk: &str, op: Op, n: i64) -> LocalMutation {
    LocalMutation {
        table: "todos".into(),
        pk: pk.into(),
        op,
        columns: columns(n),
        transforms: None,
        precondition: None,
        batch_id: None,
        hlc: None,
        mutation_id: None,
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(32))]

    #[test]
    fn collisions_preserve_the_row_and_outbox(n in any::<i64>(), id in "[a-z]{1,12}") {
        let store = LocalStore::open_in_memory()?;
        store.apply(&write("a", Op::Insert, n), &id, "t0", None)?;
        let original = serde_json::to_value(store.list_outbox(2)?)?;
        for (pk, op, key) in [("a", Op::Insert, "second-id"), ("b", Op::Update, &id)] {
            let result = store.apply(&write(pk, op, !n), key, "t1", None);
            prop_assert!(matches!(result, Err(StoreError::Constraint(_))));
            prop_assert_eq!(store.read("todos", "a")?.map(|r| r.columns), Some(columns(n)));
            prop_assert!(store.read("todos", "b")?.is_none());
            prop_assert_eq!(store.outbox_depth()?, 1);
            prop_assert_eq!(&serde_json::to_value(store.list_outbox(2)?)?, &original);
        }
    }

    #[test]
    fn an_update_on_an_absent_key_is_queued(pk in "[a-z]{1,10}", n in any::<i64>()) {
        let store = LocalStore::open_in_memory()?;
        store.apply(&write(&pk, Op::Update, n), "m", "t0", None)?;
        let entries = store.list_outbox(2)?;
        prop_assert_eq!(entries.len(), 1);
        prop_assert_eq!(&entries[0].pk, &pk);
        prop_assert_eq!(entries[0].op, Op::Update);
        prop_assert_eq!(&entries[0].columns, &columns(n));
        prop_assert!(entries[0].pre_image.is_none());
    }

    #[test]
    fn authoritative_put_clears_only_its_own_shadow(pk in "[a-z]{1,10}", n in any::<i64>()) {
        let store = LocalStore::open_in_memory()?;
        for key in [pk.as_str(), "other-key"] {
            store.apply_tombstone("todos", key, "1", "t0")?;
            prop_assert!(store.has_tombstone("todos", key)?);
        }
        store.put_server_row("todos", &pk, &columns(n), "2")?;
        prop_assert!(!store.has_tombstone("todos", &pk)?);
        prop_assert!(store.has_tombstone("todos", "other-key")?);
        prop_assert_eq!(store.read("todos", &pk)?.map(|r| r.columns), Some(columns(n)));
    }

    #[test]
    fn a_failed_prefix_rolls_back_and_the_next_transaction_commits(
        steps in prop::collection::vec((0u8..3, any::<i64>()), 1..12), cut in 0usize..12
    ) {
        let store = LocalStore::open_in_memory()?;
        let apply = |steps: &[(u8, i64)]| -> Result<(), StoreError> {
            for &(op, n) in steps {
                match op {
                    0 => store.put_server_row("todos", "a", &columns(n), "1")?,
                    1 => store.apply_tombstone("todos", "a", "2", "t0")?,
                    _ => store.set_cursor(&n.unsigned_abs().to_string())?,
                }
            }
            Ok(())
        };
        store.put_server_row("todos", "a", &columns(42), "0")?;
        let initial = store.get_cursor()?;
        let result: Result<(), StoreError> = store.transaction(|| {
            apply(&steps[..cut.min(steps.len())])?;
            Err(StoreError::Constraint("injected".into()))
        });
        prop_assert!(matches!(result, Err(StoreError::Constraint(ref s)) if s == "injected"));
        prop_assert_eq!(store.read("todos", "a")?.map(|r| r.columns), Some(columns(42)));
        prop_assert!(!store.has_tombstone("todos", "a")?);
        prop_assert_eq!(store.get_cursor()?, initial.clone());

        store.transaction(|| apply(&steps))?;
        let mut expected = Some(columns(42));
        let mut cursor = initial;
        for (op, n) in steps {
            match op {
                0 => expected = Some(columns(n)),
                1 => expected = None,
                _ => cursor = n.unsigned_abs().to_string(),
            }
        }
        prop_assert_eq!(store.has_tombstone("todos", "a")?, expected.is_none());
        prop_assert_eq!(store.read("todos", "a")?.map(|r| r.columns), expected);
        prop_assert_eq!(store.get_cursor()?, cursor);
    }

    #[test]
    fn increment_matches_exact_decimal_sum(base in any::<i64>(), delta in any::<i64>()) {
        for (left, right) in [(base, delta), (base, !base), (i64::from(i32::MAX), delta.signum())] {
            let transform = ColumnValues::from_iter([("n".into(), json!({"op":"increment", "by":right}))]);
            let next = apply_transforms(&columns(left), &Some(transform))?;
            let sum = i128::from(left) + i128::from(right);
            let expected = match i64::try_from(sum) {
                Ok(n) => json!(n),
                Err(_) => Value::String(sum.to_string()),
            };
            prop_assert_eq!(next.get("n"), Some(&expected));
        }
    }
}

const NOW: &str = "2020-01-01T00:00:00.000Z";
const KEYS: [&str; 2] = ["p", "q"];
const COLS: [&str; 3] = ["title", "note", "created_at"];

#[derive(Clone, Debug)]
enum VisibleOp {
    Insert { key: u8, cols: Vec<(u8, String)> },
    Update { key: u8, cols: Vec<(u8, String)> },
    Delete { key: u8 },
    PullRows { rows: Vec<(u8, Vec<(u8, String)>)> },
    PullTombstone { key: u8 },
    DeadLetter,
}

fn cols_of(pairs: &[(u8, String)]) -> ColumnValues {
    pairs
        .iter()
        .map(|(col, value)| (COLS[*col as usize].into(), json!(value)))
        .collect()
}

fn apply_op(
    store: &LocalStore,
    id: &str,
    op: Op,
    key: &str,
    columns: ColumnValues,
) -> Result<(), StoreError> {
    store.apply(
        &LocalMutation {
            table: "todos".into(),
            pk: key.into(),
            op,
            columns,
            transforms: None,
            precondition: None,
            batch_id: None,
            hlc: None,
            mutation_id: None,
        },
        id,
        NOW,
        None,
    )
}

#[derive(Clone, Debug, Default)]
struct VisibleModel {
    server: std::collections::BTreeMap<String, Option<ColumnValues>>,
    local: std::collections::BTreeMap<String, ColumnValues>,
    tombstones: std::collections::BTreeSet<String>,
    queue: Vec<(String, Op, ColumnValues)>,
}

impl VisibleModel {
    fn visible(&self, key: &str) -> Option<ColumnValues> {
        self.local.get(key).cloned()
    }

    fn merge(row: Option<ColumnValues>, columns: &ColumnValues) -> ColumnValues {
        let mut next = row.unwrap_or_default();
        for (column, cell) in columns {
            next.insert(column.clone(), cell.clone());
        }
        next
    }

    fn replay(&mut self, key: &str) {
        let mut row = match self.server.get(key) {
            Some(None) => None,
            Some(Some(columns)) => Some(columns.clone()),
            None => self.local.get(key).cloned(),
        };
        let mut own_delete = false;
        let server_tombstone = matches!(self.server.get(key), Some(None));
        if server_tombstone {
            self.tombstones.insert(key.into());
        } else if matches!(self.server.get(key), Some(Some(_))) {
            self.tombstones.remove(key);
        }
        for (pk, op, columns) in &self.queue {
            if pk != key {
                continue;
            }
            match op {
                Op::Delete => {
                    if !self.tombstones.contains(key) {
                        own_delete = true;
                    }
                    row = None;
                    self.tombstones.insert(key.into());
                }
                Op::Insert | Op::Update => {
                    if self.tombstones.contains(key) && !own_delete {
                        continue;
                    }
                    row = Some(Self::merge(row.take(), columns));
                    self.tombstones.remove(key);
                }
            }
        }
        match row {
            Some(columns) => {
                self.local.insert(key.into(), columns);
            }
            None => {
                self.local.remove(key);
            }
        }
    }
}

fn visible_op() -> impl Strategy<Value = VisibleOp> {
    let col = (0u8..3, "[a-z]{1,4}");
    prop_oneof![
        (0u8..2, prop::collection::vec(col.clone(), 1..3))
            .prop_map(|(key, cols)| VisibleOp::Insert { key, cols }),
        (0u8..2, prop::collection::vec(col.clone(), 1..3))
            .prop_map(|(key, cols)| VisibleOp::Update { key, cols }),
        (0u8..2).prop_map(|key| VisibleOp::Delete { key }),
        prop::collection::vec((0u8..2, prop::collection::vec(col, 1..4)), 0..3)
            .prop_map(|rows| VisibleOp::PullRows { rows }),
        (0u8..2).prop_map(|key| VisibleOp::PullTombstone { key }),
        Just(VisibleOp::DeadLetter),
    ]
}

fn run_visible(
    store: &LocalStore,
    model: &mut VisibleModel,
    op: &VisibleOp,
    seq: &mut i64,
    id: &mut u32,
) {
    match op {
        VisibleOp::Insert { key, cols } => {
            let pk = KEYS[*key as usize];
            if model.visible(pk).is_some() {
                return;
            }
            *id += 1;
            apply_op(store, &format!("m{id}"), Op::Insert, pk, cols_of(cols)).unwrap();
            model.local.insert(pk.into(), cols_of(cols));
            model.queue.push((pk.into(), Op::Insert, cols_of(cols)));
        }
        VisibleOp::Update { key, cols } => {
            let pk = KEYS[*key as usize];
            *id += 1;
            apply_op(store, &format!("m{id}"), Op::Update, pk, cols_of(cols)).unwrap();
            let next = VisibleModel::merge(model.local.get(pk).cloned(), &cols_of(cols));
            model.local.insert(pk.into(), next);
            model.queue.push((pk.into(), Op::Update, cols_of(cols)));
        }
        VisibleOp::Delete { key } => {
            let pk = KEYS[*key as usize];
            *id += 1;
            let none = ColumnValues::new();
            apply_op(store, &format!("m{id}"), Op::Delete, pk, none.clone()).unwrap();
            model.local.remove(pk);
            model.tombstones.insert(pk.into());
            model.queue.push((pk.into(), Op::Delete, none));
        }
        VisibleOp::PullRows { rows } => pull_rows(store, model, rows, seq),
        VisibleOp::PullTombstone { key } => {
            pull_tombstone(store, model, KEYS[*key as usize], seq);
        }
        VisibleOp::DeadLetter => drop_head(store, model),
    }
}

/// A page of server rows, committed with the replay over them.
fn pull_rows(
    store: &LocalStore,
    model: &mut VisibleModel,
    rows: &[(u8, Vec<(u8, String)>)],
    seq: &mut i64,
) {
    let mut reset = std::collections::BTreeSet::new();
    store
        .transaction(|| {
            for (key, cols) in rows {
                let pk = KEYS[*key as usize];
                *seq += 1;
                store.put_server_row("todos", pk, &cols_of(cols), &seq.to_string())?;
                model.server.insert(pk.into(), Some(cols_of(cols)));
                reset.insert(("todos".into(), pk.into()));
            }
            store.overlay_pending(&reset, NOW)
        })
        .unwrap();
    for (key, _) in rows {
        model.replay(KEYS[*key as usize]);
    }
}

/// A server tombstone, committed with the replay over it.
fn pull_tombstone(store: &LocalStore, model: &mut VisibleModel, pk: &str, seq: &mut i64) {
    *seq += 1;
    store
        .transaction(|| {
            store.apply_tombstone("todos", pk, &seq.to_string(), NOW)?;
            let reset = std::collections::BTreeSet::from([("todos".into(), pk.into())]);
            store.overlay_pending(&reset, NOW)
        })
        .unwrap();
    model.server.insert(pk.into(), None);
    model.replay(pk);
}

/// Dead-letter the oldest queued write, when the server holds its row.
fn drop_head(store: &LocalStore, model: &mut VisibleModel) {
    let Some(entry) = store.list_outbox(1).unwrap().into_iter().next() else {
        return;
    };
    if !matches!(model.server.get(&entry.pk), Some(Some(_))) {
        return;
    }
    let pk = entry.pk.clone();
    store
        .dead_letter(
            &[kizunasync_store::DeadLetterRecord {
                entry,
                reason: "PERMANENT_TRANSPORT".into(),
                created_at: NOW.into(),
                at: 1,
            }],
            NOW,
        )
        .unwrap();
    if !model.queue.is_empty() {
        model.queue.remove(0);
    }
    model.replay(&pk);
}

fn assert_visible(store: &LocalStore, model: &VisibleModel) {
    for key in KEYS {
        let got = store.read("todos", key).unwrap().map(|row| row.columns);
        assert_eq!(got, model.visible(key), "{key}");
    }
    assert_eq!(store.outbox_depth().unwrap(), model.queue.len());
}

fn cell_pool() -> impl Strategy<Value = Value> {
    prop_oneof![
        Just(json!("a")),
        Just(json!("b")),
        Just(json!("1")),
        Just(json!(1)),
        Just(json!(true)),
        Just(json!("true")),
        Just(json!("")),
    ]
}

fn array_cell() -> impl Strategy<Value = Option<Value>> {
    prop_oneof![
        Just(None),
        Just(Some(Value::Null)),
        prop::collection::vec(cell_pool(), 0..7).prop_map(|items| Some(Value::Array(items))),
    ]
}

fn union_once(current: &[Value], values: &[Value]) -> Vec<Value> {
    let mut next = current.to_vec();
    for value in values {
        if !next.contains(value) {
            next.push(value.clone());
        }
    }
    next
}

fn remove_once(current: &[Value], values: &[Value]) -> Vec<Value> {
    current
        .iter()
        .filter(|member| !values.contains(member))
        .cloned()
        .collect()
}

fn as_array(cell: Option<&Value>) -> Vec<Value> {
    match cell {
        Some(Value::Array(items)) => items.clone(),
        _ => Vec::new(),
    }
}

fn transform_map(op: &str, values: &[Value]) -> serde_json::Map<String, Value> {
    let mut map = serde_json::Map::new();
    map.insert("labels".into(), json!({ "op": op, "values": values }));
    map
}

#[derive(Clone, Debug)]
enum Delta {
    Small(i64),
    Wide(i64),
}

fn delta_strategy() -> impl Strategy<Value = Delta> {
    prop_oneof![
        (-20i64..21).prop_map(Delta::Small),
        (-200_000_000i64..=200_000_000).prop_map(Delta::Wide),
    ]
}

/// A delta past 128 bits, its exact negation and a small one, in any order.
fn cancelling_deltas() -> impl Strategy<Value = Vec<Delta>> {
    (170_141_184i64..=200_000_000, -20i64..21).prop_flat_map(|(wide, small)| {
        Just(vec![
            Delta::Wide(wide),
            Delta::Wide(-wide),
            Delta::Small(small),
        ])
        .prop_shuffle()
    })
}

fn delta_value(delta: &Delta) -> Value {
    match delta {
        Delta::Small(n) => json!(n),
        Delta::Wide(m) => json!(format!("{m}{}", "0".repeat(30))),
    }
}

fn parts(delta: &Delta) -> (i128, i128) {
    match delta {
        Delta::Small(n) => (0, i128::from(*n)),
        Delta::Wide(m) => (i128::from(*m), 0),
    }
}

fn format_parts(high: i128, low: i128) -> String {
    let scale = 10i128.pow(30);
    let mut high = high;
    let mut low = low;
    high += low.div_euclid(scale);
    low = low.rem_euclid(scale);
    if high == 0 {
        return low.to_string();
    }
    if high < 0 && low != 0 {
        high += 1;
        low -= scale;
    }
    if low == 0 {
        format!("{high}{}", "0".repeat(30))
    } else if high < 0 {
        format!("-{}{:030}", high.unsigned_abs(), low.unsigned_abs())
    } else {
        format!("{high}{low:030}")
    }
}

fn encode_sum(high: i128, low: i128) -> Value {
    if high == 0 {
        return match i64::try_from(low) {
            Ok(n) => json!(n),
            Err(_) => Value::String(low.to_string()),
        };
    }
    let text = format_parts(high, low);
    if let Ok(n) = text.parse::<i128>() {
        match i64::try_from(n) {
            Ok(n) => json!(n),
            Err(_) => Value::String(text),
        }
    } else {
        let canonical = if text == "-0" { "0".into() } else { text };
        match canonical.parse::<i64>() {
            Ok(n) => json!(n),
            Err(_) => Value::String(canonical),
        }
    }
}

fn recogniser(op: Op, transforms: Option<&serde_json::Map<String, Value>>) -> bool {
    let Some(transforms) = transforms else {
        return true;
    };
    if transforms.is_empty() {
        return true;
    }
    if op != Op::Update {
        return false;
    }
    for spec in transforms.values() {
        let Some(obj) = spec.as_object() else {
            return false;
        };
        match obj.get("op").and_then(Value::as_str) {
            Some("increment") => {
                if !increment_by_ok(obj.get("by")) {
                    return false;
                }
            }
            Some("arrayUnion" | "arrayRemove") => {
                if !array_values_ok(obj.get("values")) {
                    return false;
                }
            }
            _ => return false,
        }
    }
    true
}

fn increment_by_ok(by: Option<&Value>) -> bool {
    match by {
        Some(Value::Number(n)) => n.as_i64().is_some() || n.as_u64().is_some(),
        Some(Value::String(text)) if text == "-0" => false,
        Some(Value::String(text)) => {
            let rest = text.strip_prefix('-').unwrap_or(text);
            !rest.is_empty()
                && rest.bytes().all(|b| b.is_ascii_digit())
                && (rest == "0" || !rest.starts_with('0'))
                && text != "-"
        }
        _ => false,
    }
}

fn array_values_ok(values: Option<&Value>) -> bool {
    let Some(Value::Array(items)) = values else {
        return false;
    };
    !items.is_empty()
        && items.iter().all(|item| {
            matches!(item, Value::String(_) | Value::Bool(_))
                || item.as_i64().is_some()
                || item.as_u64().is_some()
        })
}

fn transform_case() -> impl Strategy<Value = (Op, Option<serde_json::Map<String, Value>>)> {
    let op = prop_oneof![Just(Op::Insert), Just(Op::Update), Just(Op::Delete)];
    let by = prop_oneof![
        Just(None),
        Just(Some(Value::Null)),
        any::<i64>().prop_map(|n| Some(json!(n))),
        Just(Some(json!("12"))),
        Just(Some(json!("-3"))),
        Just(Some(json!("-0"))),
        Just(Some(json!("01"))),
        Just(Some(json!("1.5"))),
        Just(Some(json!(1.5))),
        Just(Some(json!(true))),
        Just(Some(json!([]))),
    ];
    let member = prop_oneof![
        Just(json!("a")),
        Just(json!(1)),
        Just(json!(1.5)),
        Just(json!(true)),
        Just(Value::Null),
        Just(json!([])),
        Just(json!({})),
    ];
    let values = prop_oneof![
        Just(None),
        Just(Some(Value::Null)),
        Just(Some(json!("a"))),
        Just(Some(json!([]))),
        prop::collection::vec(member, 1..4).prop_map(|items| Some(Value::Array(items))),
    ];
    let spec = prop_oneof![
        by.prop_map(|by| {
            let mut obj = serde_json::Map::new();
            obj.insert("op".into(), json!("increment"));
            if let Some(by) = by {
                obj.insert("by".into(), by);
            }
            obj
        }),
        (Just("arrayUnion"), values.clone()).prop_map(|(op, values)| {
            let mut obj = serde_json::Map::new();
            obj.insert("op".into(), json!(op));
            if let Some(values) = values {
                obj.insert("values".into(), values);
            }
            obj
        }),
        (Just("arrayRemove"), values).prop_map(|(op, values)| {
            let mut obj = serde_json::Map::new();
            obj.insert("op".into(), json!(op));
            if let Some(values) = values {
                obj.insert("values".into(), values);
            }
            obj
        }),
        Just({
            let mut obj = serde_json::Map::new();
            obj.insert("op".into(), json!("multiply"));
            obj
        }),
        Just(serde_json::Map::new()),
    ];
    let transforms = prop_oneof![
        Just(None),
        Just(Some(serde_json::Map::new())),
        (spec, prop_oneof![Just("n"), Just("labels")]).prop_map(|(obj, column)| {
            let mut map = serde_json::Map::new();
            map.insert(column.into(), Value::Object(obj));
            Some(map)
        }),
    ];
    (op, transforms)
}

#[derive(Clone, Debug)]
enum KeyOp {
    Insert { key: u8, n: i64 },
    Update { key: u8, n: i64 },
    Delete { key: u8 },
    Server { key: u8, n: i64 },
    Tombstone { key: u8 },
    Ack,
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn the_visible_rows_are_the_server_rows_under_the_queued_writes(
        ops in prop::collection::vec(visible_op(), 1..13)
    ) {
        let store = LocalStore::open_in_memory()?;
        let mut model = VisibleModel::default();
        let mut seq = 0;
        let mut id = 0;
        for script in [
            vec![
                VisibleOp::Delete { key: 0 },
                VisibleOp::Insert { key: 0, cols: vec![(0, "again".into())] },
                VisibleOp::PullRows { rows: vec![(0, vec![(0, "server".into())])] },
            ],
            vec![
                VisibleOp::Delete { key: 0 },
                VisibleOp::Insert { key: 0, cols: vec![(0, "again".into())] },
                VisibleOp::PullRows { rows: vec![(1, vec![(0, "other".into())])] },
            ],
            vec![
                VisibleOp::Delete { key: 0 },
                VisibleOp::Insert { key: 0, cols: vec![(0, "again".into())] },
                VisibleOp::PullRows { rows: vec![] },
            ],
            vec![
                VisibleOp::Update { key: 0, cols: vec![(0, "b".into())] },
                VisibleOp::PullRows { rows: vec![(0, vec![(1, "y".into())])] },
                VisibleOp::DeadLetter,
            ],
            vec![
                VisibleOp::Insert { key: 0, cols: vec![(0, "a".into())] },
                VisibleOp::PullRows { rows: vec![(0, vec![(0, "a".into()), (2, "t".into())])] },
            ],
        ] {
            let store = LocalStore::open_in_memory()?;
            let mut model = VisibleModel::default();
            let mut seq = 0;
            let mut id = 0;
            for op in script {
                run_visible(&store, &mut model, &op, &mut seq, &mut id);
                assert_visible(&store, &model);
            }
        }
        for op in ops {
            let before: Vec<_> = KEYS.iter().map(|key| model.visible(key)).collect();
            run_visible(&store, &mut model, &op, &mut seq, &mut id);
            if matches!(op, VisibleOp::PullRows { rows } if rows.is_empty()) {
                let after: Vec<_> = KEYS.iter().map(|key| model.visible(key)).collect();
                prop_assert_eq!(before, after);
            }
            for key in KEYS {
                let got = store.read("todos", key)?.map(|row| row.columns);
                prop_assert_eq!(got, model.visible(key));
            }
            prop_assert_eq!(store.outbox_depth()?, model.queue.len());
        }
    }

    #[test]
    fn a_deleted_key_is_gone_until_a_write_or_a_server_row_brings_it_back(
        ops in prop::collection::vec(
            prop_oneof![
                (0u8..2, any::<i64>()).prop_map(|(key, n)| KeyOp::Insert { key, n }),
                (0u8..2, any::<i64>()).prop_map(|(key, n)| KeyOp::Update { key, n }),
                (0u8..2).prop_map(|key| KeyOp::Delete { key }),
                (0u8..2, any::<i64>()).prop_map(|(key, n)| KeyOp::Server { key, n }),
                (0u8..2).prop_map(|key| KeyOp::Tombstone { key }),
                Just(KeyOp::Ack),
            ],
            1..13
        )
    ) {
        let store = LocalStore::open_in_memory()?;
        let mut model = std::collections::BTreeMap::<String, ColumnValues>::new();
        let mut seq = 0;
        let mut id = 0;
        let forced = [
            KeyOp::Insert { key: 0, n: 1 },
            KeyOp::Delete { key: 0 },
            KeyOp::Insert { key: 0, n: 2 },
            KeyOp::Delete { key: 0 },
            KeyOp::Ack,
            KeyOp::Tombstone { key: 1 },
            KeyOp::Insert { key: 1, n: 3 },
        ];
        for op in forced.into_iter().chain(ops) {
            id += 1;
            match op {
                KeyOp::Insert { key, n } => {
                    let pk = KEYS[key as usize];
                    let result = apply_op(&store, &format!("k{id}"), Op::Insert, pk, columns(n));
                    if model.contains_key(pk) {
                        prop_assert!(matches!(result, Err(StoreError::Constraint(_))));
                    } else {
                        result?;
                        model.insert(pk.into(), columns(n));
                    }
                }
                KeyOp::Update { key, n } => {
                    let pk = KEYS[key as usize];
                    apply_op(&store, &format!("k{id}"), Op::Update, pk, columns(n))?;
                    model
                        .entry(pk.into())
                        .and_modify(|row| {
                            row.insert("n".into(), json!(n));
                        })
                        .or_insert_with(|| columns(n));
                }
                KeyOp::Delete { key } => {
                    let pk = KEYS[key as usize];
                    apply_op(&store, &format!("k{id}"), Op::Delete, pk, ColumnValues::new())?;
                    model.remove(pk);
                }
                KeyOp::Server { key, n } => {
                    seq += 1;
                    let pk = KEYS[key as usize];
                    store.put_server_row("todos", pk, &columns(n), &seq.to_string())?;
                    model.insert(pk.into(), columns(n));
                }
                KeyOp::Tombstone { key } => {
                    seq += 1;
                    let pk = KEYS[key as usize];
                    store.apply_tombstone("todos", pk, &seq.to_string(), NOW)?;
                    model.remove(pk);
                }
                KeyOp::Ack => {
                    if let Some(entry) = store.list_outbox(1)? .into_iter().next() {
                        store.clear_outbox_ids(&[entry.mutation_id])?;
                    }
                }
            }
            for key in KEYS {
                let got = store.read("todos", key)?.map(|row| row.columns);
                prop_assert_eq!(got.clone(), model.get(key).cloned());
                let all = store.read_all("todos")?;
                prop_assert_eq!(all.iter().any(|row| row.pk == key), model.contains_key(key));
            }
        }
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(1000))]

    #[test]
    fn array_transforms_applied_twice_equal_once(
        current in array_cell(),
        values in prop::collection::vec(cell_pool(), 0..7)
    ) {
        let mut row = ColumnValues::new();
        if let Some(cell) = current.clone() {
            row.insert("labels".into(), cell);
        }
        let start = as_array(current.as_ref());
        for op in ["arrayUnion", "arrayRemove"] {
            let transforms = transform_map(op, &values);
            let once = apply_transforms(&row, &Some(transforms.clone()))?;
            let twice = apply_transforms(&once, &Some(transforms))?;
            prop_assert_eq!(&twice, &once);
            let expected = if op == "arrayUnion" {
                union_once(&start, &values)
            } else {
                remove_once(&start, &values)
            };
            prop_assert_eq!(once.get("labels"), Some(&Value::Array(expected)));
        }
    }

    #[test]
    fn increments_sum_exactly_in_any_order_and_grouping(
        base in prop_oneof![
            Just(None),
            Just(Some(Value::Null)),
            any::<i64>().prop_map(|n| Some(json!(n))),
            any::<i64>().prop_map(|n| Some(json!(n.to_string()))),
            Just(Some(json!(""))),
            Just(Some(json!("abc"))),
            Just(Some(json!(1.5))),
            Just(Some(json!(true))),
            Just(Some(json!([]))),
        ],
        deltas in prop_oneof![
            4 => prop::collection::vec(delta_strategy(), 1..7),
            1 => cancelling_deltas(),
        ],
        perm in prop::collection::vec(0usize..7, 1..7),
        edge in prop_oneof![
            Just(None),
            Just(Some(i64::MAX)),
            Just(Some(i64::MIN)),
        ]
    ) {
        let mut deltas = deltas;
        if let Some(total) = edge {
            deltas = vec![Delta::Small(total), Delta::Small(0)];
        }
        let mut row = ColumnValues::new();
        if let Some(cell) = base.clone() {
            row.insert("n".into(), cell);
        }
        let integer_base = match &base {
            None | Some(Value::Null) => Some((0, 0)),
            Some(Value::Number(n)) => n.as_i64().map(|v| (0, i128::from(v))),
            Some(Value::String(text)) => text.parse::<i64>().ok().map(|v| (0, i128::from(v))),
            _ => None,
        };
        let apply_all = |order: &[Delta]| -> Result<ColumnValues, kizunasync_store::TransformError> {
            let mut next = row.clone();
            for delta in order {
                let mut transforms = serde_json::Map::new();
                transforms.insert("n".into(), json!({ "op": "increment", "by": delta_value(delta) }));
                next = apply_transforms(&next, &Some(transforms))?;
            }
            Ok(next)
        };
        let original = apply_all(&deltas)?;
        let mut shuffled = deltas.clone();
        for (index, swap) in perm.iter().enumerate() {
            if index < shuffled.len() {
                let other = swap % shuffled.len();
                shuffled.swap(index, other);
            }
        }
        let permuted = apply_all(&shuffled)?;
        prop_assert_eq!(&original, &permuted);
        if let Some((mut high, mut low)) = integer_base {
            for delta in &deltas {
                let (dh, dl) = parts(delta);
                high += dh;
                low += dl;
            }
            prop_assert_eq!(original.get("n"), Some(&encode_sum(high, low)));
        } else {
            prop_assert_eq!(original.get("n"), base.as_ref());
        }

        for (start, delta) in [
            (i64::MAX, 1i64),
            (i64::MIN, -1),
        ] {
            let mut cell = ColumnValues::new();
            cell.insert("n".into(), json!(start));
            let mut transforms = serde_json::Map::new();
            transforms.insert("n".into(), json!({ "op": "increment", "by": delta }));
            let next = apply_transforms(&cell, &Some(transforms))?;
            let sum = i128::from(start) + i128::from(delta);
            prop_assert_eq!(next.get("n"), Some(&Value::String(sum.to_string())));
        }
        let mut cell = ColumnValues::new();
        cell.insert("n".into(), json!(i64::MAX));
        let mut transforms = serde_json::Map::new();
        transforms.insert("n".into(), json!({ "op": "increment", "by": 0 }));
        let next = apply_transforms(&cell, &Some(transforms.clone()))?;
        prop_assert_eq!(next.get("n"), Some(&json!(i64::MAX)));
        cell.insert("n".into(), json!(i64::MIN));
        let next = apply_transforms(&cell, &Some(transforms))?;
        prop_assert_eq!(next.get("n"), Some(&json!(i64::MIN)));
    }

    #[test]
    fn a_transform_is_queued_exactly_when_the_wire_contract_allows_it(
        (op, transforms) in transform_case()
    ) {
        let store = LocalStore::open_in_memory()?;
        store.put_server_row(
            "todos",
            "p",
            &ColumnValues::from_iter([
                ("n".into(), json!(1)),
                ("labels".into(), json!(["a"])),
            ]),
            "1",
        )?;
        let pk = if op == Op::Insert { "new" } else { "p" };
        let before_p = store.read("todos", "p")?;
        let before_new = store.read("todos", "new")?;
        let depth = store.outbox_depth()?;
        let result = store.apply(
            &LocalMutation {
                table: "todos".into(),
                pk: pk.into(),
                op,
                columns: ColumnValues::new(),
                transforms: transforms.clone(),
                precondition: None,
                batch_id: None,
                hlc: None,
                mutation_id: None,
            },
            "t1",
            NOW,
            None,
        );
        let allowed = recogniser(op, transforms.as_ref());
        prop_assert_eq!(result.is_ok(), allowed);
        if result.is_err() {
            prop_assert_eq!(
                store.read("todos", "p")?.map(|r| r.columns),
                before_p.map(|r| r.columns)
            );
            prop_assert_eq!(
                store.read("todos", "new")?.map(|r| r.columns),
                before_new.map(|r| r.columns)
            );
            prop_assert_eq!(store.outbox_depth()?, depth);
        }
    }
}

// MARK: - Attachment queue

/// The two rows the queue steps run against: one upload and one download.
const JOBS: [(&str, &str, &str); 2] = [
    ("u1/p1/up.bin", "up", "upload"),
    ("u1/p2/down.bin", "down", "download"),
];

const STORED_STATES: [AttachmentState; 7] = [
    AttachmentState::Queued,
    AttachmentState::Uploading,
    AttachmentState::Downloading,
    AttachmentState::Synced,
    AttachmentState::Failed,
    AttachmentState::Orphaned,
    AttachmentState::Evicted,
];

#[derive(Debug, Clone, Copy)]
enum QueueStep {
    Put(AttachmentState),
    Enqueue(AttachmentState),
    Claim(AttachmentState),
    ClaimWithoutAttempt(AttachmentState),
    RepairSynced,
    SettleSynced,
    SettleFailed,
    FailForGood(i64),
    Retry,
    Cancel { refund: bool },
    Orphan,
    Evict,
    Recover,
    PatchMissing,
}

/// What the queue's contract says one row holds.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Job {
    state: AttachmentState,
    in_flight: bool,
    permanent: bool,
    attempts: i64,
    direction: String,
}

/// What a step answered, for the calls that answer something.
#[derive(Debug, PartialEq, Eq)]
enum Answered {
    Claim(Option<i64>),
    Found(bool),
    Refused,
    Nothing,
}

fn entry(job: usize, state: AttachmentState) -> AttachmentEntry {
    let (reference, upload_id, direction) = JOBS[job];
    AttachmentEntry {
        reference: reference.into(),
        upload_id: upload_id.into(),
        table: "todos".into(),
        pk: "p1".into(),
        column: "photo".into(),
        bucket: "media".into(),
        owner: "u1".into(),
        sha256: None,
        content_type: None,
        size: None,
        local_path: None,
        direction: direction.into(),
        state,
        in_flight: false,
        fingerprint: None,
        progress: 0,
        attempts: 0,
        permanent: false,
        chunk_offset: 0,
        tus_url: None,
        error: None,
        created_at: "t0".into(),
        updated_at: "t0".into(),
        error_code: None,
    }
}

fn fresh(job: usize, state: AttachmentState) -> Job {
    Job {
        state,
        in_flight: false,
        permanent: false,
        attempts: 0,
        direction: JOBS[job].2.into(),
    }
}

/// The three claim calls: the answer, and the row each one leaves.
fn expect_claim(row: Option<&mut Job>, step: QueueStep) -> Answered {
    use AttachmentState::{Downloading, Failed, Queued, Synced, Uploading};
    let Some(row) = row.filter(|row| !row.in_flight && !row.permanent) else {
        return Answered::Claim(None);
    };
    let (next, consumed) = match step {
        QueueStep::Claim(next) if matches!(row.state, Queued | Failed | Uploading) => {
            row.attempts += 1;
            (next, row.attempts - 1)
        }
        QueueStep::ClaimWithoutAttempt(next) => (next, row.attempts),
        QueueStep::RepairSynced if row.state == Synced => {
            row.attempts = 0;
            row.direction = "download".into();
            (Downloading, 0)
        }
        _ => return Answered::Claim(None),
    };
    row.state = next;
    row.in_flight = true;
    Answered::Claim(Some(consumed))
}

/// `retry` and `cancel`: they answer for any row, and change only one that
/// still has a transfer ahead of it.
fn expect_request(row: Option<&mut Job>, step: QueueStep) -> Answered {
    use AttachmentState::{Evicted, Failed, Orphaned, Queued, Synced};
    let Some(row) = row else {
        return Answered::Found(false);
    };
    if matches!(row.state, Orphaned | Evicted | Synced) {
        return Answered::Found(true);
    }
    if let QueueStep::Cancel { refund } = step {
        if refund && row.in_flight {
            row.attempts = (row.attempts - 1).max(0);
        }
        row.state = Failed;
    } else {
        row.state = Queued;
        row.permanent = false;
        row.attempts = 0;
    }
    row.in_flight = false;
    Answered::Found(true)
}

/// The writes that settle one row, which answer nothing.
fn expect_write(row: &mut Job, step: QueueStep) {
    use AttachmentState::{Evicted, Failed, Orphaned, Synced};
    row.state = match step {
        QueueStep::SettleSynced => Synced,
        QueueStep::SettleFailed => Failed,
        QueueStep::FailForGood(attempts) => {
            row.permanent = true;
            row.attempts = attempts;
            Failed
        }
        QueueStep::Orphan => Orphaned,
        QueueStep::Evict if row.state != Orphaned => Evicted,
        _ => return,
    };
    row.in_flight = false;
}

/// The contract of each queue call.
fn expect(model: &mut [Option<Job>; 2], job: usize, step: QueueStep) -> Answered {
    use AttachmentState::{Downloading, Queued, Uploading};
    match step {
        QueueStep::Put(state) => model[job] = Some(fresh(job, state)),
        QueueStep::Enqueue(state) => match model[job].as_mut() {
            Some(row) => {
                row.state = state;
                row.in_flight = false;
            }
            None => model[job] = Some(fresh(job, state)),
        },
        QueueStep::Recover => {
            for row in model.iter_mut().flatten() {
                if row.in_flight || matches!(row.state, Uploading | Downloading) {
                    row.in_flight = false;
                    row.state = Queued;
                }
            }
        }
        QueueStep::PatchMissing => return Answered::Refused,
        QueueStep::Claim(_) | QueueStep::ClaimWithoutAttempt(_) | QueueStep::RepairSynced => {
            return expect_claim(model[job].as_mut(), step);
        }
        QueueStep::Retry | QueueStep::Cancel { .. } => {
            return expect_request(model[job].as_mut(), step);
        }
        QueueStep::SettleSynced
        | QueueStep::SettleFailed
        | QueueStep::FailForGood(_)
        | QueueStep::Orphan
        | QueueStep::Evict => {
            if let Some(row) = model[job].as_mut() {
                expect_write(row, step);
            }
        }
    }
    Answered::Nothing
}

fn perform(store: &LocalStore, job: usize, step: QueueStep) -> Result<Answered, StoreError> {
    let (reference, upload_id, _) = JOBS[job];
    match step {
        QueueStep::Put(state) => store.put_attachment(&entry(job, state))?,
        QueueStep::Enqueue(state) => store.enqueue_attachment(&entry(job, state))?,
        QueueStep::Claim(next) => {
            return Ok(Answered::Claim(
                store.claim_attachment(reference, next, "t1")?,
            ));
        }
        QueueStep::ClaimWithoutAttempt(next) => {
            return Ok(Answered::Claim(
                store.claim_attachment_without_attempt(reference, next, "t1")?,
            ));
        }
        QueueStep::RepairSynced => {
            return Ok(Answered::Claim(
                store.claim_synced_repair(reference, "t1", upload_id)?,
            ));
        }
        QueueStep::SettleSynced => {
            store.update_attachment_state(reference, AttachmentState::Synced, false, None, "t1")?;
        }
        QueueStep::SettleFailed => {
            let failure = AttachmentFailure {
                message: "refused",
                code: "TRANSFER",
            };
            store.update_attachment_state(
                reference,
                AttachmentState::Failed,
                false,
                Some(failure),
                "t1",
            )?;
        }
        QueueStep::FailForGood(attempts) => {
            store.fail_attachment_permanently(reference, attempts, "t1")?;
        }
        QueueStep::Retry => {
            return Ok(Answered::Found(store.retry_attachment(reference, "t1")?));
        }
        QueueStep::Cancel { refund } => {
            return Ok(Answered::Found(
                store.cancel_attachment(reference, refund, "t1")?,
            ));
        }
        QueueStep::Orphan => store.mark_attachment_orphaned(reference, "t1")?,
        QueueStep::Evict => store.mark_attachment_evicted(reference, "t1")?,
        QueueStep::Recover => store.recover_in_flight_attachments("t1")?,
        QueueStep::PatchMissing => {
            let patch = ColumnValues::from_iter([("state".into(), json!("missing"))]);
            return match store.update_attachment(reference, &patch, "t1") {
                Err(StoreError::Constraint(_)) => Ok(Answered::Refused),
                Err(error) => Err(error),
                Ok(()) => Ok(Answered::Nothing),
            };
        }
    }
    Ok(Answered::Nothing)
}

fn queue_step() -> impl Strategy<Value = QueueStep> {
    let state = || prop::sample::select(STORED_STATES.to_vec());
    prop_oneof![
        state().prop_map(QueueStep::Put),
        state().prop_map(QueueStep::Enqueue),
        state().prop_map(QueueStep::Claim),
        state().prop_map(QueueStep::ClaimWithoutAttempt),
        Just(QueueStep::RepairSynced),
        Just(QueueStep::SettleSynced),
        Just(QueueStep::SettleFailed),
        (0_i64..6).prop_map(QueueStep::FailForGood),
        Just(QueueStep::Retry),
        any::<bool>().prop_map(|refund| QueueStep::Cancel { refund }),
        Just(QueueStep::Orphan),
        Just(QueueStep::Evict),
        Just(QueueStep::Recover),
        Just(QueueStep::PatchMissing),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn attachment_rows_follow_the_queue_state_machine(
        steps in prop::collection::vec((0_usize..2, queue_step()), 1..=40)
    ) {
        prop_assert!(serde_json::from_value::<AttachmentState>(json!("missing")).is_err());
        let store = LocalStore::open_in_memory()?;
        let mut model = [None, None];
        for (job, step) in steps {
            let expected = expect(&mut model, job, step);
            prop_assert_eq!(perform(&store, job, step)?, expected, "{:?}", step);

            for ((reference, _, direction), row) in JOBS.iter().zip(&model) {
                let held = store.get_attachment(reference)?.map(|held| Job {
                    state: held.state,
                    in_flight: held.in_flight,
                    permanent: held.permanent,
                    attempts: held.attempts,
                    direction: held.direction,
                });
                prop_assert_eq!(&held, row, "{:?}", step);

                let listed = [*direction, "upload", "download"]
                    .iter()
                    .any(|direction| {
                        store
                            .list_pending_attachments(direction, 10)
                            .is_ok_and(|rows| rows.iter().any(|r| r.reference == *reference))
                    });
                let pending = row.as_ref().is_some_and(|row| {
                    matches!(row.state, AttachmentState::Queued | AttachmentState::Failed)
                        && !row.in_flight
                        && !row.permanent
                });
                prop_assert_eq!(listed, pending, "{:?}", step);
            }
        }
    }
}

// MARK: - Recovery

const PATHS: [&str; 3] = ["sandbox/a", "sandbox/b", "sandbox/c"];
const BUDGET: i64 = 5;

/// One queue row as generated, on one of [`PATHS`] or on none.
#[derive(Debug, Clone)]
struct Seeded {
    state: AttachmentState,
    in_flight: bool,
    permanent: bool,
    attempts: i64,
    progress: i64,
    chunk_offset: i64,
    tus_url: Option<String>,
    failure: Option<(String, String)>,
    path: Option<usize>,
}

impl Seeded {
    fn plain(state: AttachmentState, in_flight: bool, path: usize) -> Self {
        Self {
            state,
            in_flight,
            permanent: false,
            attempts: 1,
            progress: 3,
            chunk_offset: 4,
            tus_url: Some("tus://media/u1".into()),
            failure: None,
            path: Some(path),
        }
    }

    fn entry(&self, index: usize) -> AttachmentEntry {
        AttachmentEntry {
            reference: format!("u1/p1/{index}.bin"),
            in_flight: self.in_flight,
            permanent: self.permanent,
            attempts: self.attempts,
            progress: self.progress,
            chunk_offset: self.chunk_offset,
            tus_url: self.tus_url.clone(),
            error: self.failure.as_ref().map(|(message, _)| message.clone()),
            error_code: self.failure.as_ref().map(|(_, code)| code.clone()),
            local_path: self.path.map(|path| PATHS[path].into()),
            sha256: Some("0".repeat(64)),
            size: Some(9),
            ..entry(0, self.state)
        }
    }
}

/// The row recovery leaves in place of `seeded`: a claimed or running row is
/// queued at `now`, and any other row is what it was.
fn recovered(seeded: &AttachmentEntry, now: &str) -> AttachmentEntry {
    let running = matches!(
        seeded.state,
        AttachmentState::Uploading | AttachmentState::Downloading
    );
    if !seeded.in_flight && !running {
        return seeded.clone();
    }
    AttachmentEntry {
        state: AttachmentState::Queued,
        in_flight: false,
        updated_at: now.into(),
        ..seeded.clone()
    }
}

fn seed(store: &LocalStore, rows: &[AttachmentEntry]) -> Result<(), StoreError> {
    store.transaction(|| {
        rows.iter()
            .try_for_each(|row| store.enqueue_attachment(row))
    })
}

fn read_back(
    store: &LocalStore,
    rows: &[AttachmentEntry],
) -> Result<Vec<Option<AttachmentEntry>>, StoreError> {
    rows.iter()
        .map(|row| store.get_attachment(&row.reference))
        .collect()
}

fn seeded_row() -> impl Strategy<Value = Seeded> {
    let claimable = [
        AttachmentState::Queued,
        AttachmentState::Uploading,
        AttachmentState::Downloading,
        AttachmentState::Failed,
    ];
    (
        (
            prop::sample::select(STORED_STATES.to_vec()),
            any::<bool>(),
            any::<bool>(),
            0..6_i64,
        ),
        (
            0..100_i64,
            0..100_i64,
            prop::option::of("tus://[a-z]{1,8}"),
            prop::option::of(("[a-z ]{1,8}", "[A-Z_]{1,8}")),
            prop::option::of(0..PATHS.len()),
        ),
    )
        .prop_map(
            move |(
                (state, in_flight, permanent, attempts),
                (progress, chunk_offset, tus_url, failure, path),
            )| Seeded {
                state,
                in_flight: in_flight && claimable.contains(&state),
                permanent,
                attempts,
                progress,
                chunk_offset,
                tus_url,
                failure,
                path,
            },
        )
}

fn check_recovery(seeded: &[Seeded]) -> Result<(), TestCaseError> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("queue.db");
    let rows: Vec<AttachmentEntry> = seeded
        .iter()
        .enumerate()
        .map(|(index, row)| row.entry(index))
        .collect();
    seed(&LocalStore::open_path(&path)?, &rows)?;

    let store = LocalStore::open_path(&path)?;
    store.recover_in_flight_attachments("t1")?;
    let expected: Vec<Option<AttachmentEntry>> =
        rows.iter().map(|row| Some(recovered(row, "t1"))).collect();
    let after = read_back(&store, &rows)?;
    for row in after.iter().flatten() {
        prop_assert!(!row.in_flight, "{:?}", row);
        prop_assert!(
            !matches!(
                row.state,
                AttachmentState::Uploading | AttachmentState::Downloading
            ),
            "{:?}",
            row
        );
    }
    prop_assert_eq!(&after, &expected);
    store.recover_in_flight_attachments("t2")?;
    prop_assert_eq!(&read_back(&store, &rows)?, &expected);

    let excluded = rows.iter().map(|row| Some(row.reference.as_str()));
    for excluded in excluded.chain([None]) {
        for at in PATHS.into_iter().chain(["sandbox/other"]) {
            let live = expected
                .iter()
                .flatten()
                .filter(|row| row.local_path.as_deref() == Some(at))
                .filter(|row| {
                    !matches!(
                        row.state,
                        AttachmentState::Orphaned | AttachmentState::Evicted
                    )
                })
                .filter(|row| excluded != Some(row.reference.as_str()))
                .count();
            prop_assert_eq!(
                store.count_live_attachments_at_local_path(at, excluded)?,
                u64::try_from(live)?,
                "{} without {:?}",
                at,
                excluded
            );
        }
    }
    Ok(())
}

#[test]
#[expect(
    clippy::panic,
    reason = "a failed property names the rows that broke it"
)]
fn recovery_releases_claims_and_live_counts_match_the_rows() {
    use AttachmentState::{Downloading, Evicted, Orphaned, Synced, Uploading};
    let pinned = vec![
        vec![
            Seeded::plain(Uploading, true, 0),
            Seeded::plain(Downloading, true, 0),
            Seeded::plain(Uploading, false, 1),
            Seeded::plain(Downloading, false, 1),
        ],
        vec![
            Seeded::plain(Synced, false, 0),
            Seeded::plain(Orphaned, false, 0),
            Seeded::plain(Evicted, false, 0),
        ],
    ];
    for rows in &pinned {
        if let Err(error) = check_recovery(rows) {
            panic!("pinned case {rows:?}: {error}");
        }
    }
    let mut runner = TestRunner::new(ProptestConfig::with_cases(64));
    let rows = prop::collection::vec(seeded_row(), 0..8);
    if let Err(error) = runner.run(&rows, |rows| check_recovery(&rows)) {
        panic!("{error}");
    }
}

#[test]
fn recovery_frees_every_running_row_and_touches_no_other() -> Result<(), TestCaseError> {
    let mut rows = Vec::new();
    for state in STORED_STATES {
        for in_flight in [false, true] {
            for permanent in [false, true] {
                for direction in ["upload", "download"] {
                    for attempts in [0, 1, BUDGET] {
                        let seeded = Seeded {
                            permanent,
                            attempts,
                            ..Seeded::plain(state, in_flight, 0)
                        };
                        let mut row = seeded.entry(rows.len());
                        row.direction = direction.into();
                        rows.push(row);
                    }
                }
            }
        }
    }
    let store = LocalStore::open_in_memory()?;
    seed(&store, &rows)?;

    store.recover_in_flight_attachments("t1")?;
    let expected: Vec<Option<AttachmentEntry>> =
        rows.iter().map(|row| Some(recovered(row, "t1"))).collect();
    let after = read_back(&store, &rows)?;
    for row in after.iter().flatten() {
        prop_assert!(!row.in_flight, "{:?}", row);
        prop_assert!(
            !matches!(
                row.state,
                AttachmentState::Uploading | AttachmentState::Downloading
            ),
            "{:?}",
            row
        );
    }
    prop_assert_eq!(&after, &expected);
    store.recover_in_flight_attachments("t2")?;
    prop_assert_eq!(&read_back(&store, &rows)?, &expected);

    let freed: Vec<&AttachmentEntry> = rows
        .iter()
        .filter(|row| recovered(row, "t1") != **row && !row.permanent)
        .collect();
    for direction in ["upload", "download"] {
        let pending = store.list_pending_attachments(direction, rows.len())?;
        for row in freed.iter().filter(|row| row.direction == direction) {
            prop_assert!(
                pending.iter().any(|held| held.reference == row.reference),
                "{:?}",
                row
            );
        }
    }
    for row in freed {
        let claimed = store.claim_attachment(&row.reference, AttachmentState::Uploading, "t3")?;
        prop_assert_eq!(claimed, Some(row.attempts), "{:?}", row);
    }
    Ok(())
}
