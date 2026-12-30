//! A JSON path in a local filter, sort, or projection is refused.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use kizunasync_query::{Filter, QueryError, QueryPlan, apply_query, validate_filters};
use proptest::prelude::*;
use serde_json::{Value, json};

fn path_column() -> impl Strategy<Value = String> {
    (
        "[a-z]{1,4}",
        prop_oneof![Just("->"), Just("->>")],
        "[a-z0-9]{1,4}",
    )
        .prop_map(|(head, arrow, tail)| format!("{head}{arrow}{tail}"))
}

fn leaf_for(column: String, kind: u8) -> Filter {
    match kind % 11 {
        0 => Filter::Eq {
            column,
            value: json!(1),
        },
        1 => Filter::Neq {
            column,
            value: json!(1),
        },
        2 => Filter::Gt {
            column,
            value: json!(1),
        },
        3 => Filter::Lt {
            column,
            value: json!(1),
        },
        4 => Filter::Is {
            column,
            value: Value::Null,
        },
        5 => Filter::IsDistinct {
            column,
            value: json!(1),
        },
        6 => Filter::Like {
            column,
            pattern: "%".into(),
        },
        7 => Filter::In {
            column,
            values: vec![json!(1)],
        },
        8 => Filter::Contains {
            column,
            value: json!(1),
        },
        9 => Filter::Overlaps {
            column,
            value: json!([1]),
        },
        _ => Filter::TextSearch {
            column,
            query: "a".into(),
            r#type: "plain".into(),
        },
    }
}

fn wrap(filter: Filter, depth: u8, beside_valid: bool) -> Filter {
    let mut node = filter;
    for i in 0..depth {
        if beside_valid && i == 0 {
            node = Filter::Or {
                filters: vec![
                    node,
                    Filter::Eq {
                        column: "id".into(),
                        value: json!("p1"),
                    },
                ],
            };
        } else {
            node = Filter::Not {
                filter: Box::new(node),
            };
        }
    }
    node
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(500))]

    #[test]
    fn a_json_path_is_refused_at_any_depth(
        column in path_column(),
        kind in 0u8..12,
        depth in 0u8..4,
        beside_valid in any::<bool>(),
        search in any::<bool>(),
    ) {
        let leaf = if search {
            Filter::Search {
                query: "a".into(),
                columns: Some(vec![column.clone()]),
            }
        } else {
            leaf_for(column.clone(), kind)
        };
        let tree = wrap(leaf, depth, beside_valid);
        let json = serde_json::to_value(&tree).unwrap();
        let parsed: Filter = serde_json::from_value(json).unwrap();
        let err = validate_filters(std::slice::from_ref(&parsed)).unwrap_err();
        prop_assert_eq!(
            err.to_string(),
            format!(
                "unsupported: \"{column}\": JSON paths are not supported in a local filter; filter on a column of the table"
            )
        );
        let plan = QueryPlan {
            filters: vec![parsed],
            ..QueryPlan::default()
        };
        let rows = vec![serde_json::from_value(json!({"id": "p1"})).unwrap()];
        prop_assert!(matches!(
            apply_query(rows, &plan),
            Err(QueryError::Unsupported(_))
        ));
        let plain_leaf = if search {
            Filter::Search {
                query: "a".into(),
                columns: Some(vec!["id".into()]),
            }
        } else {
            leaf_for("id".into(), kind)
        };
        let plain = wrap(plain_leaf, depth, beside_valid);
        prop_assert!(validate_filters(std::slice::from_ref(&plain)).is_ok());
        let sort = QueryPlan {
            orders: vec![kizunasync_query::OrderBy {
                column: column.clone(),
                ascending: true,
                nulls_first: None,
            }],
            ..QueryPlan::default()
        };
        let sort_err = apply_query(vec![], &sort).unwrap_err();
        prop_assert_eq!(
            sort_err.to_string(),
            format!(
                "unsupported: \"{column}\": JSON paths are not supported in a local sort; filter on a column of the table"
            )
        );
        let projection = QueryPlan {
            projection: Some(vec!["id".into(), column.clone()]),
            ..QueryPlan::default()
        };
        let projection_message = format!(
            "unsupported: \"{column}\": JSON paths are not supported in a local projection; filter on a column of the table"
        );
        prop_assert_eq!(
            apply_query(vec![], &projection).unwrap_err().to_string(),
            projection_message.clone()
        );
        let one = vec![serde_json::from_value(json!({"id": "p1"})).unwrap()];
        prop_assert_eq!(
            apply_query(one, &projection).unwrap_err().to_string(),
            projection_message
        );
    }
}
