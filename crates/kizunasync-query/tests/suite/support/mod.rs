//! Helpers shared by the query crate's integration tests.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use kizunasync_query::{Filter, QueryPlan, QueryResult, Row, apply_query};
use proptest::prelude::*;
use serde_json::{Value, json};

/// Whether `filter` keeps `row`.
pub fn holds(row: &Row, filter: Filter) -> bool {
    let plan = QueryPlan {
        filters: vec![filter],
        ..QueryPlan::default()
    };
    match apply_query(vec![row.clone()], &plan).unwrap() {
        QueryResult::Many(rows) => !rows.is_empty(),
        other => panic!("expected many, got {other:?}"),
    }
}

/// A cell drawn for a decoded-table row.
pub fn cell() -> impl Strategy<Value = Value> {
    prop_oneof![
        Just(Value::Null),
        Just(json!(false)),
        Just(json!(true)),
        (0i64..12).prop_map(|n| json!(n)),
        (0i32..12).prop_map(|n| json!(f64::from(n))),
        Just(json!(1.5)),
        Just(json!(2.5)),
        Just(json!("x")),
        Just(json!("y")),
        Just(json!([1])),
        Just(json!({"k": 1})),
    ]
}
