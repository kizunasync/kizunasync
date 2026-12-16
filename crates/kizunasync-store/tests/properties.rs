//! Durable state after write conflicts, rollback and replay.

use kizunasync_protocol::{ColumnValues, Op};
use kizunasync_store::{LocalMutation, LocalStore, StoreError, apply_transforms};
use proptest::prelude::*;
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
            let expected = if sum.abs() < 2_147_483_648 { json!(sum) } else { Value::String(sum.to_string()) };
            prop_assert_eq!(next.get("n"), Some(&expected));
        }
    }
}
