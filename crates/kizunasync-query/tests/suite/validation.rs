//! A plan is refused for what it asks, before any row decides, and keeps its shape on the wire.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use kizunasync_query::{Filter, OrderBy, QueryError, QueryPlan, QueryResult, Row, apply_query};
use proptest::prelude::*;
use serde_json::{Value, json};
use std::collections::BTreeSet;

// MARK: - Generators

/// What the documented subset says of a construct, ordered so that the worst
/// part of a plan decides for the whole.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Verdict {
    Inside,
    /// A regex the local engine cannot compile: a plan of the right shape that
    /// cannot be evaluated.
    UnusablePattern,
    Outside,
}

fn inside_when(inside: bool) -> Verdict {
    if inside {
        Verdict::Inside
    } else {
        Verdict::Outside
    }
}

fn any_json() -> impl Strategy<Value = Value> {
    let scalar = prop_oneof![
        Just(Value::Null),
        any::<bool>().prop_map(Value::from),
        any::<i64>().prop_map(Value::from),
        (-1.0e9f64..1.0e9).prop_map(Value::from),
        prop_oneof![Just("null"), Just("true"), Just("x")].prop_map(Value::from),
        ".{0,6}".prop_map(Value::from),
    ];
    scalar.prop_recursive(2, 8, 3, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 0..3).prop_map(Value::Array),
            prop::collection::btree_map("[a-z_]{1,4}", inner, 0..3)
                .prop_map(|entries| Value::Object(entries.into_iter().collect())),
        ]
    })
}

fn is_leaf() -> impl Strategy<Value = (Filter, Verdict)> {
    any_json().prop_map(|value| {
        let verdict = inside_when(value.is_null() || value.is_boolean());
        let filter = Filter::Is {
            column: "c".into(),
            value,
        };
        (filter, verdict)
    })
}

fn text_search_leaf() -> impl Strategy<Value = (Filter, Verdict)> {
    let mode = prop_oneof![
        prop_oneof![Just("plain"), Just("phrase"), Just("websearch")].prop_map(str::to_string),
        prop_oneof![
            Just("webserach"),
            Just("Plain"),
            Just("plain "),
            Just(""),
            Just("raw")
        ]
        .prop_map(str::to_string),
        ".{0,8}",
    ];
    mode.prop_map(|mode| {
        let verdict = inside_when(["plain", "phrase", "websearch"].contains(&mode.as_str()));
        let filter = Filter::TextSearch {
            column: "c".into(),
            query: "a".into(),
            r#type: mode,
        };
        (filter, verdict)
    })
}

fn overlaps_leaf() -> impl Strategy<Value = (Filter, Verdict)> {
    prop_oneof![
        Just((json!([1, "a"]), Verdict::Inside)),
        Just((json!("[1,\"a\"]"), Verdict::Inside)),
        Just((Value::Null, Verdict::Inside)),
        prop_oneof![Just("[1,5)"), Just("(1,5]")]
            .prop_map(|range| (json!(range), Verdict::Outside)),
        any::<i64>().prop_map(|number| (json!(number), Verdict::Outside)),
        Just((json!({"k": 1}), Verdict::Outside)),
    ]
    .prop_map(|(value, verdict)| {
        let filter = Filter::Overlaps {
            column: "c".into(),
            value,
        };
        (filter, verdict)
    })
}

fn leaf() -> impl Strategy<Value = (Filter, Verdict)> {
    let eq = any_json().prop_map(|value| {
        let filter = Filter::Eq {
            column: "c".into(),
            value,
        };
        (filter, Verdict::Inside)
    });
    let unusable = (
        prop_oneof![Just("("), Just("(a)\\1"), Just("(?=a)b")],
        any::<bool>(),
    )
        .prop_map(|(pattern, ignore_case)| {
            let column = String::from("c");
            let pattern = pattern.to_string();
            let filter = if ignore_case {
                Filter::RegexIMatch { column, pattern }
            } else {
                Filter::RegexMatch { column, pattern }
            };
            (filter, Verdict::UnusablePattern)
        });

    prop_oneof![
        3 => eq,
        2 => is_leaf(),
        2 => text_search_leaf(),
        2 => overlaps_leaf(),
        1 => unusable,
    ]
}

fn joined(children: Vec<(Filter, Verdict)>) -> (Vec<Filter>, Verdict) {
    let worst = children
        .iter()
        .map(|(_, verdict)| *verdict)
        .max()
        .unwrap_or(Verdict::Inside);
    let filters = children.into_iter().map(|(filter, _)| filter).collect();
    (filters, worst)
}

fn tree() -> impl Strategy<Value = (Filter, Verdict)> {
    leaf().prop_recursive(3, 12, 2, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 0..=2).prop_map(|children| {
                let (filters, verdict) = joined(children);
                (Filter::And { filters }, verdict)
            }),
            prop::collection::vec(inner.clone(), 0..=2).prop_map(|children| {
                let (filters, verdict) = joined(children);
                (Filter::Or { filters }, verdict)
            }),
            inner.prop_map(|(filter, verdict)| {
                let negated = Filter::Not {
                    filter: Box::new(filter),
                };
                (negated, verdict)
            }),
        ]
    })
}

fn projection_entry() -> impl Strategy<Value = (String, Verdict)> {
    prop_oneof![
        prop_oneof![
            Just("c"),
            Just("id"),
            Just("  c "),
            Just(" id"),
            Just("absent"),
            Just(""),
            Just("  "),
        ]
        .prop_map(|entry| (entry.to_string(), Verdict::Inside)),
        prop_oneof![Just("rel(x)"), Just("a:b")]
            .prop_map(|entry| (entry.to_string(), Verdict::Outside)),
    ]
}

fn order() -> impl Strategy<Value = OrderBy> {
    (
        "[a-z_]{1,6}",
        any::<bool>(),
        prop_oneof![Just(None), Just(Some(true)), Just(Some(false))],
    )
        .prop_map(|(column, ascending, nulls_first)| OrderBy {
            column,
            ascending,
            nulls_first,
        })
}

fn any_plan() -> impl Strategy<Value = QueryPlan> {
    let grammar = (
        prop::collection::vec(tree().prop_map(|(filter, _)| filter), 0..=2),
        prop::collection::vec(order(), 0..=3),
        prop::option::of(prop::collection::vec("[a-z_]{1,6}", 0..=2)),
    );
    let settings = (
        any::<Option<i64>>(),
        any::<Option<i64>>(),
        prop_oneof![Just("many"), Just("single"), Just("maybeSingle")],
        any::<bool>(),
        any::<bool>(),
    );
    (grammar, settings).prop_map(
        |((filters, orders, projection), (limit, offset, cardinality, include_deleted, count))| {
            QueryPlan {
                filters,
                orders,
                limit,
                offset,
                projection,
                cardinality: cardinality.into(),
                include_deleted,
                count,
            }
        },
    )
}

// MARK: - The plan on the wire

/// Every object key of `wire` as the JSON pointer of its object beside the key,
/// the operand values aside.
fn keys_of(wire: &Value, at: &str, keys: &mut Vec<(String, String)>) {
    match wire {
        Value::Object(entries) => {
            for (key, value) in entries {
                keys.push((at.to_string(), key.clone()));
                if key != "value" && key != "values" {
                    keys_of(value, &format!("{at}/{key}"), keys);
                }
            }
        }
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                keys_of(item, &format!("{at}/{index}"), keys);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
    }
}

fn snake_case(key: &str) -> String {
    let mut snake = String::new();
    for letter in key.chars() {
        if letter.is_uppercase() {
            snake.push('_');
        }
        snake.extend(letter.to_lowercase());
    }
    snake
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(2000))]

    #[test]
    fn validation_refuses_exactly_the_constructs_outside_the_subset(
        trees in prop::collection::vec(tree(), 0..=2),
        entries in prop::option::of(prop::collection::vec(projection_entry(), 0..=3)),
        with_row in any::<bool>(),
    ) {
        let (filters, filtered) = joined(trees);
        let projected = entries
            .iter()
            .flatten()
            .map(|(_, verdict)| *verdict)
            .max()
            .unwrap_or(Verdict::Inside);
        let verdict = filtered.max(projected);
        let plan = QueryPlan {
            filters,
            projection: entries.map(|entries| entries.into_iter().map(|(entry, _)| entry).collect()),
            ..QueryPlan::default()
        };
        let row = Row::from_iter([("id".into(), json!("p1")), ("c".into(), json!("a"))]);
        let table = if with_row { vec![row.clone()] } else { Vec::new() };

        prop_assert_eq!(plan.validate().is_err(), verdict == Verdict::Outside);
        for rows in [table, Vec::new()] {
            let answer = apply_query(rows.clone(), &plan);
            if verdict != Verdict::Inside {
                prop_assert!(
                    matches!(answer, Err(QueryError::Unsupported(_))),
                    "{answer:?}"
                );
                continue;
            }
            let Ok(QueryResult::Many(kept)) = answer else {
                return Err(TestCaseError::fail(format!("expected rows, got {answer:?}")));
            };
            let names: BTreeSet<&str> = plan.projection.as_ref().map_or_else(
                || row.keys().map(String::as_str).collect(),
                |entries| {
                    entries
                        .iter()
                        .map(|entry| entry.trim())
                        .filter(|entry| !entry.is_empty())
                        .collect()
                },
            );
            for returned in &kept {
                let keys: BTreeSet<&str> = returned.keys().map(String::as_str).collect();
                prop_assert_eq!(&keys, &names);
            }
        }
    }

    #[test]
    fn a_plan_survives_the_wire_and_every_key_is_camel_case(
        plan in any_plan(),
        pick in any::<prop::sample::Index>(),
    ) {
        let wire = serde_json::to_value(&plan).unwrap();
        let read: QueryPlan = serde_json::from_value(wire.clone()).unwrap();
        prop_assert_eq!(&read, &plan);

        let mut keys = Vec::new();
        keys_of(&wire, "", &mut keys);
        for (_, key) in &keys {
            prop_assert!(!key.contains('_'), "{key} in {wire}");
        }

        let multi_word: Vec<_> = keys
            .iter()
            .filter(|(_, key)| key.chars().any(char::is_uppercase))
            .collect();
        let (at, key) = multi_word[pick.index(multi_word.len())];
        let mut renamed = wire.clone();
        let object = renamed.pointer_mut(at).and_then(Value::as_object_mut).unwrap();
        let setting = object.remove(key).unwrap();
        object.insert(snake_case(key), setting);
        prop_assert!(
            serde_json::from_value::<QueryPlan>(renamed).is_err(),
            "{key} was read under its snake_case spelling: {wire}"
        );
    }
}
