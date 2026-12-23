//! A decoded table answers as `apply_query` does over the same rows.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::support::cell;
use kizunasync_query::{
    Cells, Filter, OrderBy, Predicate, QueryError, QueryPlan, Row, TableImage, apply_query,
    matches_filters,
};
use proptest::prelude::*;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

const KEYS: [&str; 3] = ["a", "b", "c"];

#[derive(Clone, Debug)]
struct Held {
    row: Row,
    bytes: usize,
}

fn object_text(
    pk: &str,
    with_key: bool,
    pairs: Vec<(&str, Value)>,
    hide: bool,
    mixed: Value,
) -> String {
    let mut map = Map::new();
    if with_key {
        map.insert("id".into(), json!(pk));
    }
    for (column, value) in pairs {
        map.insert(column.into(), value);
    }
    if hide {
        map.insert("deleted".into(), json!(true));
    }
    map.insert("mix".into(), mixed);
    Value::Object(map).to_string()
}

fn parse_row(pk: &str, json: &str) -> Row {
    let mut row: Row = serde_json::from_str(json).unwrap();
    row.entry("id".to_string()).or_insert_with(|| json!(pk));
    row
}

fn hidden(row: &Row, hidden_by: Option<&str>) -> bool {
    hidden_by.is_some_and(|column| row.get(column).is_some_and(|cell| !cell.is_null()))
}

fn visible(
    model: &BTreeMap<String, Held>,
    hidden_by: Option<&str>,
    pks: Option<&[String]>,
) -> Vec<Row> {
    model
        .iter()
        .filter(|(pk, _)| pks.is_none_or(|keys| keys.iter().any(|key| key == *pk)))
        .filter(|(_, held)| !hidden(&held.row, hidden_by))
        .map(|(_, held)| held.row.clone())
        .collect()
}

fn same_error(left: &QueryError, right: &QueryError) -> bool {
    match (left, right) {
        (QueryError::SingleCardinality(_), QueryError::SingleCardinality(_))
        | (QueryError::MaybeSingleCardinality(_), QueryError::MaybeSingleCardinality(_)) => true,
        _ => left == right,
    }
}

fn indexed_filter() -> impl Strategy<Value = Filter> {
    prop_oneof![
        (0usize..3, cell()).prop_map(|(i, value)| Filter::Eq {
            column: KEYS[i].into(),
            value
        }),
        (0usize..3, prop::collection::vec(cell(), 0..4)).prop_map(|(i, values)| Filter::In {
            column: KEYS[i].into(),
            values
        }),
    ]
}

fn any_filter() -> impl Strategy<Value = Filter> {
    prop_oneof![
        indexed_filter(),
        Just(Filter::Gt {
            column: "a".into(),
            value: json!(0)
        }),
        Just(Filter::Like {
            column: "mix".into(),
            pattern: "%".into()
        }),
        Just(Filter::RegexMatch {
            column: "b".into(),
            pattern: "(".into()
        }),
        indexed_filter().prop_map(|eq| Filter::And {
            filters: vec![
                Filter::RegexMatch {
                    column: "b".into(),
                    pattern: "(".into(),
                },
                eq,
            ]
        }),
    ]
}

fn filter_list() -> impl Strategy<Value = Vec<Filter>> {
    prop_oneof![
        prop::collection::vec(any_filter(), 1..4),
        (any_filter(), any_filter()).prop_map(|(left, right)| {
            vec![Filter::And {
                filters: vec![left, right],
            }]
        }),
        (any_filter(), any_filter()).prop_map(|(left, right)| {
            vec![Filter::Or {
                filters: vec![left, right],
            }]
        }),
    ]
}

fn order_strategy() -> impl Strategy<Value = OrderBy> {
    (
        prop_oneof![Just("mix"), Just("a"), Just("b"), Just("c"), Just("m")],
        any::<bool>(),
        prop_oneof![Just(None), Just(Some(true)), Just(Some(false))],
    )
        .prop_map(|(column, ascending, nulls_first)| OrderBy {
            column: column.into(),
            ascending,
            nulls_first,
        })
}

fn plan_from(
    filters: Vec<Filter>,
    orders: Vec<OrderBy>,
    offset: i64,
    limit: i64,
    count: bool,
    cardinality: &str,
    projection: Option<Vec<String>>,
) -> QueryPlan {
    QueryPlan {
        filters,
        orders,
        offset: Some(offset),
        limit: Some(limit),
        projection,
        cardinality: cardinality.into(),
        include_deleted: false,
        count,
    }
}

fn projection_strategy() -> impl Strategy<Value = Option<Vec<String>>> {
    prop_oneof![
        Just(None),
        prop::collection::vec(
            prop_oneof![
                Just("id".to_string()),
                Just("a".to_string()),
                Just("mix".to_string()),
                Just(String::new()),
                Just(" ".to_string()),
                Just("absent".to_string()),
            ],
            0..4,
        )
        .prop_map(Some),
    ]
}

fn matching_keys(model: &BTreeMap<String, Held>, filters: &[Filter]) -> Vec<String> {
    model
        .iter()
        .filter(|(_, held)| matches_filters(&held.row, filters).unwrap_or(true))
        .map(|(pk, _)| pk.clone())
        .collect()
}

fn oracle_select(
    model: &BTreeMap<String, Held>,
    filters: &[Filter],
    hidden_by: Option<&str>,
    pks: Option<&[String]>,
) -> Result<Vec<(String, Row)>, QueryError> {
    let predicate = Predicate::new(filters)?;
    let mut expected = Vec::new();
    for (pk, held) in model {
        if pks.is_some_and(|keys| !keys.iter().any(|key| key == pk)) {
            continue;
        }
        if hidden(&held.row, hidden_by) {
            continue;
        }
        if predicate.matches(&held.row) {
            expected.push((pk.clone(), held.row.clone()));
        }
    }
    Ok(expected)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(48))]

    #[test]
    fn a_decoded_table_answers_as_the_oracle_does(
        initial in 0usize..201,
        step_count in 1usize..61,
        indexed_flags in prop::collection::vec(any::<bool>(), 61),
        hide_flags in prop::collection::vec(any::<bool>(), 61),
        pk_flags in prop::collection::vec(any::<bool>(), 61),
        filters in prop::collection::vec(filter_list(), 61),
        indexed_filters in prop::collection::vec(indexed_filter(), 61),
        order_lists in prop::collection::vec(prop::collection::vec(order_strategy(), 0..4), 61),
        offsets in prop::collection::vec(0i64..6, 61),
        limits in prop::collection::vec(0i64..6, 61),
        counts in prop::collection::vec(any::<bool>(), 61),
        cards in prop::collection::vec(prop_oneof![Just("many"), Just("single"), Just("maybeSingle")], 61),
        projections in prop::collection::vec(projection_strategy(), 61),
        kinds in prop::collection::vec(0u8..6, 61),
        picks in prop::collection::vec(any::<usize>(), 61),
        extras in prop::collection::vec(
            (
                prop::collection::vec((prop_oneof![Just("a"), Just("b"), Just("c"), Just("m")], cell()), 0..5),
                any::<bool>(),
                cell(),
                any::<bool>(),
            ),
            220,
        ),
        extra_pks in prop::collection::vec("[a-z0-9]{1,4}", 0..6),
    ) {
        let mut image = TableImage::new(Some("id"));
        let mut model: BTreeMap<String, Held> = BTreeMap::new();
        let mut next = 0usize;
        let mut extra_at = 0usize;
        let mut retired: Vec<String> = Vec::new();

        let mut put = |image: &mut TableImage, model: &mut BTreeMap<String, Held>, pk: String, with_key: bool| {
            let (pairs, hide, mixed, _) = extras[extra_at % extras.len()].clone();
            extra_at += 1;
            let json = object_text(&pk, with_key, pairs, hide, mixed);
            image.put(&pk, &json).unwrap();
            model.insert(pk.clone(), Held { row: parse_row(&pk, &json), bytes: json.len() });
        };

        for i in 0..initial.min(200) {
            put(&mut image, &mut model, format!("r{i}"), true);
            next = i + 1;
        }

        for step_i in 0..step_count {
            match kinds[step_i] {
                0 if model.len() < 200 => {
                    let pk = if !retired.is_empty() && picks[step_i] % 2 == 0 {
                        retired.swap_remove(picks[step_i] % retired.len())
                    } else {
                        let pk = format!("r{next}");
                        next += 1;
                        pk
                    };
                    put(&mut image, &mut model, pk, true);
                }
                1 if !model.is_empty() => {
                    let pk = model.keys().nth(picks[step_i] % model.len()).unwrap().clone();
                    put(&mut image, &mut model, pk, false);
                }
                2 if !model.is_empty() => {
                    let pk = model.keys().nth(picks[step_i] % model.len()).unwrap().clone();
                    image.remove(&pk);
                    model.remove(&pk);
                    retired.push(pk);
                }
                3 => {
                    let before = image.bytes();
                    let before_len = model.len();
                    let refused = image.put("bad", "{\"ghost\":1");
                    prop_assert!(refused.is_err());
                    prop_assert_eq!(image.bytes(), before);
                    prop_assert_eq!(image.select(&[], None, None).unwrap().len(), before_len);
                }
                _ => {}
            }

            let hidden_by = hide_flags[step_i].then_some("deleted");
            let plan_filters = if indexed_flags[step_i] || step_i % 2 == 0 {
                vec![indexed_filters[step_i].clone()]
            } else {
                filters[step_i].clone()
            };
            let pks = if pk_flags[step_i] {
                let mut keys = matching_keys(&model, &plan_filters);
                for pk in model.keys() {
                    if picks[step_i] % 3 == 0 && !keys.iter().any(|held| held == pk) {
                        keys.push(pk.clone());
                    }
                }
                keys.extend(extra_pks.iter().cloned());
                keys.sort();
                keys.dedup();
                Some(keys)
            } else {
                None
            };
            let plan = plan_from(
                plan_filters.clone(),
                order_lists[step_i].clone(),
                offsets[step_i],
                limits[step_i],
                counts[step_i],
                cards[step_i],
                projections[step_i].clone(),
            );

            let rows = visible(&model, hidden_by, pks.as_deref());
            match (image.query(&plan, hidden_by, pks.as_deref()), apply_query(rows, &plan)) {
                (Ok(left), Ok(right)) => {
                    let left = left.map(Cells::into_row);
                    prop_assert_eq!(
                        serde_json::to_value(&left).unwrap(),
                        serde_json::to_value(&right).unwrap()
                    );
                }
                (Err(left), Err(right)) => {
                    prop_assert!(same_error(&left, &right), "{left} vs {right}");
                }
                (left, right) => prop_assert!(false, "{left:?} vs {right:?}"),
            }

            match (
                image.select(&plan_filters, hidden_by, pks.as_deref()),
                oracle_select(&model, &plan_filters, hidden_by, pks.as_deref()),
            ) {
                (Ok(left), Ok(right)) => prop_assert_eq!(left, right),
                (Err(left), Err(right)) => {
                    prop_assert!(same_error(&left, &right), "{left} vs {right}");
                }
                (left, right) => prop_assert!(false, "{left:?} vs {right:?}"),
            }

            let bytes: usize = model.values().map(|held| held.bytes).sum();
            prop_assert_eq!(image.bytes(), bytes);
        }
    }
}
