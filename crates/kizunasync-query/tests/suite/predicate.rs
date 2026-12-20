//! A held predicate answers as a fresh evaluation does, and validation refuses first.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use kizunasync_query::{
    Filter, Predicate, QueryPlan, QueryResult, Row, TableImage, apply_query, matches_filters,
    validate_filters,
};
use proptest::prelude::*;
use proptest::strategy::ValueTree;
use proptest::test_runner::TestRunner;
use serde_json::{Value, json};

fn cell() -> impl Strategy<Value = Option<Value>> {
    prop_oneof![
        Just(None),
        Just(Some(Value::Null)),
        Just(Some(json!(0))),
        Just(Some(json!(1))),
        Just(Some(json!("a"))),
        Just(Some(json!("b"))),
        Just(Some(json!([1]))),
        Just(Some(json!("x"))),
    ]
}

fn row_strategy() -> impl Strategy<Value = Row> {
    (cell(), cell()).prop_map(|(a, b)| {
        let mut row = Row::new();
        if let Some(value) = a {
            row.insert("a".into(), value);
        }
        if let Some(value) = b {
            row.insert("b".into(), value);
        }
        row
    })
}

fn in_list(len: usize, with_null: bool, with_number: bool) -> Vec<Value> {
    let mut values: Vec<Value> = (0..len).map(|i| json!(format!("s{i}"))).collect();
    if with_null && !values.is_empty() {
        values[0] = Value::Null;
    }
    if with_number && values.len() > 1 {
        values[1] = json!(1);
    }
    values
}

fn column_strategy() -> impl Strategy<Value = String> + Clone {
    prop_oneof![Just("a".to_string()), Just("b".to_string())]
}

fn comparison_leaf() -> impl Strategy<Value = Filter> {
    let column = column_strategy();
    prop_oneof![
        column.clone().prop_map(|column| Filter::Eq {
            column,
            value: json!("a")
        }),
        column.clone().prop_map(|column| Filter::Neq {
            column,
            value: json!("a")
        }),
        column.clone().prop_map(|column| Filter::Gt {
            column,
            value: json!(0)
        }),
        column.clone().prop_map(|column| Filter::Gte {
            column,
            value: json!(0)
        }),
        column.clone().prop_map(|column| Filter::Lt {
            column,
            value: json!(1)
        }),
        column.clone().prop_map(|column| Filter::Lte {
            column,
            value: json!(1)
        }),
        column.clone().prop_map(|column| Filter::Is {
            column,
            value: Value::Null
        }),
        column.clone().prop_map(|column| Filter::Is {
            column,
            value: json!("x")
        }),
        column.prop_map(|column| Filter::IsDistinct {
            column,
            value: json!("a")
        }),
    ]
}

fn pattern_leaf() -> impl Strategy<Value = Filter> {
    let column = column_strategy();
    prop_oneof![
        column.clone().prop_map(|column| Filter::Like {
            column,
            pattern: "%a%".into()
        }),
        column.clone().prop_map(|column| Filter::Ilike {
            column,
            pattern: "%A%".into()
        }),
        column.clone().prop_map(|column| Filter::RegexMatch {
            column,
            pattern: "(".into()
        }),
        column.clone().prop_map(|column| Filter::RegexMatch {
            column,
            pattern: "a".into()
        }),
        column.prop_map(|column| Filter::RegexIMatch {
            column,
            pattern: "a".into()
        }),
    ]
}

fn collection_leaf() -> impl Strategy<Value = Filter> {
    let column = column_strategy();
    prop_oneof![
        column.clone().prop_map(|column| Filter::Contains {
            column,
            value: json!([1])
        }),
        column.clone().prop_map(|column| Filter::ContainedBy {
            column,
            value: json!([1, 2])
        }),
        column.clone().prop_map(|column| Filter::Overlaps {
            column,
            value: json!(3)
        }),
        column.clone().prop_map(|column| Filter::Overlaps {
            column,
            value: json!("[1,2)")
        }),
        column.clone().prop_map(|column| Filter::Overlaps {
            column,
            value: json!([1])
        }),
        column.clone().prop_map(|column| Filter::TextSearch {
            column,
            query: "a".into(),
            r#type: "nope".into()
        }),
        column.clone().prop_map(|column| Filter::TextSearch {
            column,
            query: "a".into(),
            r#type: "plain".into()
        }),
        column.clone().prop_map(|column| Filter::TextSearch {
            column,
            query: "a".into(),
            r#type: "phrase".into()
        }),
        column.clone().prop_map(|column| Filter::TextSearch {
            column,
            query: "a".into(),
            r#type: "websearch".into()
        }),
        (
            column,
            prop_oneof![Just(0usize), Just(1), Just(31), Just(32), Just(40)],
            any::<bool>(),
            any::<bool>()
        )
            .prop_map(|(column, len, with_null, with_number)| Filter::In {
                column,
                values: in_list(len, with_null, with_number)
            }),
        Just(Filter::Search {
            query: "a".into(),
            columns: Some(vec!["a".into(), "b".into()])
        }),
    ]
}

fn leaf_strategy() -> impl Strategy<Value = Filter> {
    prop_oneof![comparison_leaf(), pattern_leaf(), collection_leaf()]
}

fn tree_strategy() -> impl Strategy<Value = Filter> {
    leaf_strategy().prop_recursive(3, 12, 3, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 0..3).prop_map(|filters| Filter::And { filters }),
            prop::collection::vec(inner.clone(), 0..3).prop_map(|filters| Filter::Or { filters }),
            inner.prop_map(|filter| Filter::Not {
                filter: Box::new(filter)
            }),
        ]
    })
}

fn invalid_leaf(filter: &Filter) -> bool {
    match filter {
        Filter::Is { value, .. } => !(value.is_null() || value.is_boolean()),
        Filter::Overlaps { value, .. } => overlaps_refused(value),
        Filter::TextSearch { r#type, .. } => {
            !matches!(r#type.as_str(), "plain" | "phrase" | "websearch")
        }
        Filter::And { filters } | Filter::Or { filters } => filters.iter().any(invalid_leaf),
        Filter::Not { filter } => invalid_leaf(filter),
        _ => false,
    }
}

fn overlaps_refused(value: &Value) -> bool {
    match value {
        Value::Null | Value::Array(_) => false,
        Value::String(text) => {
            let trimmed = text.trim();
            if serde_json::from_str::<Value>(trimmed).is_ok_and(|parsed| parsed.is_array()) {
                return false;
            }
            true
        }
        Value::Bool(_) | Value::Number(_) | Value::Object(_) => true,
    }
}

fn has_bad_regex(filter: &Filter) -> bool {
    match filter {
        Filter::RegexMatch { pattern, .. } | Filter::RegexIMatch { pattern, .. } => pattern == "(",
        Filter::And { filters } | Filter::Or { filters } => filters.iter().any(has_bad_regex),
        Filter::Not { filter } => has_bad_regex(filter),
        _ => false,
    }
}

/// What a filter list meets before a row is read.
#[derive(Clone, Copy, Debug)]
enum Outcome {
    RefusedByShape,
    RefusedByPattern,
    Answered,
}

fn outcome(filters: &[Filter]) -> Outcome {
    if validate_filters(filters).is_err() {
        Outcome::RefusedByShape
    } else if Predicate::new(filters).is_err() {
        Outcome::RefusedByPattern
    } else {
        Outcome::Answered
    }
}

fn image_of(rows: &[Row]) -> TableImage {
    let mut image = TableImage::new(None);
    for (i, row) in rows.iter().enumerate() {
        let json = serde_json::to_string(row).unwrap();
        image.put(&format!("r{i}"), &json).unwrap();
    }
    image
}

#[test]
fn every_outcome_of_a_generated_tree_is_common() {
    const SAMPLE: usize = 2000;
    let mut runner = TestRunner::deterministic();
    let strategy = tree_strategy();
    let mut counts = [0usize; 3];
    for _ in 0..SAMPLE {
        let tree = strategy.new_tree(&mut runner).unwrap().current();
        counts[outcome(&[tree]) as usize] += 1;
    }
    assert!(
        counts.iter().all(|count| count * 20 >= SAMPLE),
        "shape, pattern, answered: {counts:?}"
    );
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(2000))]

    #[test]
    fn a_tree_is_refused_over_any_rows_or_answered_as_a_fresh_evaluation_does(
        rows in prop::collection::vec(row_strategy(), 1..9),
        tree in tree_strategy(),
    ) {
        let filters = vec![tree];
        let shape = validate_filters(&filters);
        prop_assert_eq!(shape.is_err(), invalid_leaf(&filters[0]));
        let held = Predicate::new(&filters);
        if shape.is_ok() {
            prop_assert_eq!(held.is_err(), has_bad_regex(&filters[0]));
        }

        let plan = QueryPlan {
            filters: filters.clone(),
            ..QueryPlan::default()
        };
        // A plan checks its shape first; `select` takes filters its caller checked.
        let unbuilt = held.as_ref().err();
        let refusal = shape.as_ref().err().or(unbuilt);
        for read in [rows.as_slice(), &[]] {
            let image = image_of(read);
            let answer = apply_query(read.to_vec(), &plan);
            let queried = image.query(&plan, None, None).err();
            prop_assert_eq!(answer.as_ref().err(), refusal);
            prop_assert_eq!(queried.as_ref(), refusal);
            if let Some(error) = unbuilt {
                let selected = image.select(&filters, None, None).err();
                prop_assert_eq!(selected.as_ref(), Some(error));
            }
        }

        if let (None, Ok(held)) = (refusal, &held) {
            let mut kept = Vec::new();
            for row in &rows {
                let holds = held.matches(row);
                prop_assert_eq!(Ok(holds), matches_filters(row, &filters));
                if holds {
                    kept.push(row.clone());
                }
            }
            prop_assert_eq!(apply_query(rows.clone(), &plan), Ok(QueryResult::Many(kept)));
        }
    }
}
