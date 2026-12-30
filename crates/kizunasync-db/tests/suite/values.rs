//! What is bound to a statement is what a row gives back.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use kizunasync_db::{Connection, FromValue, Value};
use proptest::prelude::*;

fn value() -> impl Strategy<Value = Value> {
    prop_oneof![
        Just(Value::Null),
        prop_oneof![
            Just(i64::MIN),
            Just(i64::MAX),
            Just(-1),
            Just(0),
            Just(1),
            any::<i64>()
        ]
        .prop_map(Value::Integer),
        prop_oneof![
            Just(f64::INFINITY),
            Just(f64::NEG_INFINITY),
            Just(f64::NAN),
            Just(-0.0),
            Just(f64::MAX),
            Just(f64::from_bits(1)),
            Just(212.918_907_267_134_59),
            proptest::num::f64::NORMAL | proptest::num::f64::SUBNORMAL | proptest::num::f64::ZERO,
        ]
        .prop_map(Value::Real),
        proptest::collection::vec(
            prop_oneof![
                Just('\0'),
                Just('\''),
                Just('"'),
                Just('\u{1F600}'),
                any::<char>()
            ],
            0..64,
        )
        .prop_map(|characters| Value::Text(characters.into_iter().collect())),
        proptest::collection::vec(any::<u8>(), 0..=4096).prop_map(Value::Blob),
    ]
}

fn read<T: FromValue>(connection: &Connection) -> T {
    connection
        .query_row("SELECT v FROM t", [], |row| row.get(0))
        .unwrap()
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn every_value_survives_a_bind_and_a_read(bound in value()) {
        let connection = Connection::open_in_memory().unwrap();
        connection.execute_batch("CREATE TABLE t (v)").unwrap();
        connection.execute("INSERT INTO t VALUES (?1)", [bound.clone()]).unwrap();

        match bound {
            Value::Real(real) if real.is_nan() => {
                prop_assert_eq!(read::<Value>(&connection), Value::Null);
            }
            Value::Null => {
                prop_assert_eq!(read::<Value>(&connection), Value::Null);
                prop_assert_eq!(read::<Option<i64>>(&connection), None);
            }
            Value::Integer(integer) => {
                prop_assert_eq!(read::<Value>(&connection), Value::Integer(integer));
                prop_assert_eq!(read::<i64>(&connection), integer);
            }
            Value::Real(real) => {
                prop_assert!(matches!(
                    read::<Value>(&connection),
                    Value::Real(back) if back.to_bits() == real.to_bits()
                ));
                prop_assert_eq!(read::<f64>(&connection).to_bits(), real.to_bits());
            }
            Value::Text(text) => {
                prop_assert_eq!(read::<Value>(&connection), Value::Text(text.clone()));
                prop_assert_eq!(read::<String>(&connection), text);
            }
            Value::Blob(bytes) => {
                prop_assert_eq!(read::<Value>(&connection), Value::Blob(bytes.clone()));
                prop_assert_eq!(read::<Vec<u8>>(&connection), bytes);
            }
        }
    }
}
