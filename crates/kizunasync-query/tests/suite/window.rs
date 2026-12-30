//! A window of a sort equals a full stable sort, and numbers compare exactly.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use kizunasync_query::{Filter, OrderBy, QueryPlan, QueryResult, Row, apply_query};
use proptest::prelude::*;
use serde_json::{Value, json};

fn ids(result: QueryResult) -> Vec<String> {
    match result {
        QueryResult::Many(rows) => rows
            .iter()
            .map(|row| {
                row.get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string()
            })
            .collect(),
        other => panic!("expected many, got {other:?}"),
    }
}

fn cell_strategy() -> impl Strategy<Value = Value> {
    prop_oneof![
        Just(Value::Null),
        Just(json!(false)),
        Just(json!(true)),
        Just(json!(0)),
        Just(json!(1)),
        Just(json!(1.0)),
        Just(json!(1.5)),
        Just(json!("a")),
        Just(json!("b")),
        Just(json!("9")),
        Just(json!([1])),
        Just(json!({"k": 1})),
        Just(json!([2])),
        Just(json!({"k": 2})),
    ]
}

fn type_rank(value: &Value) -> u8 {
    match value {
        Value::Null => 0,
        Value::String(_) => 1,
        Value::Number(_) => 2,
        Value::Bool(_) => 3,
        Value::Array(_) => 4,
        Value::Object(_) => 5,
    }
}

fn decompose(number: &serde_json::Number) -> (i8, u128, i32) {
    if let Some(n) = number.as_i64() {
        return if n < 0 {
            (-1, u128::from(n.unsigned_abs()), 0)
        } else {
            (i8::from(n > 0), u128::from(n.unsigned_abs()), 0)
        };
    }
    if let Some(n) = number.as_u64() {
        return (i8::from(n > 0), u128::from(n), 0);
    }
    let float = number.as_f64().unwrap_or(0.0);
    if float == 0.0 {
        return (0, 0, 0);
    }
    let sign = if float.is_sign_negative() { -1 } else { 1 };
    let bits = float.abs().to_bits();
    let exp = ((bits >> 52) & 0x7ff) as i32;
    let frac = bits & ((1u64 << 52) - 1);
    if exp == 0 {
        (sign, u128::from(frac), -1074)
    } else {
        (sign, u128::from((1u64 << 52) | frac), exp - 1023 - 52)
    }
}

fn cmp_numbers(left: &Value, right: &Value) -> std::cmp::Ordering {
    let (ls, lm, le) = decompose(left.as_number().unwrap());
    let (rs, rm, re) = decompose(right.as_number().unwrap());
    match ls.cmp(&rs) {
        std::cmp::Ordering::Equal if ls == 0 => std::cmp::Ordering::Equal,
        std::cmp::Ordering::Equal => {
            let ordering = cmp_scaled(lm, le, rm, re);
            if ls < 0 { ordering.reverse() } else { ordering }
        }
        other => other,
    }
}

fn cmp_scaled(left_m: u128, left_e: i32, right_m: u128, right_e: i32) -> std::cmp::Ordering {
    if left_m == 0 || right_m == 0 {
        return left_m.cmp(&right_m);
    }
    let min_e = left_e.min(right_e);
    let left_shift = u32::try_from(left_e - min_e).unwrap_or(0);
    let right_shift = u32::try_from(right_e - min_e).unwrap_or(0);
    match (
        left_m.checked_shl(left_shift),
        right_m.checked_shl(right_shift),
    ) {
        (Some(left), Some(right)) => left.cmp(&right),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => left_e.cmp(&right_e).then(left_m.cmp(&right_m)),
    }
}

fn cmp_cells(left: &Value, right: &Value) -> std::cmp::Ordering {
    match (left, right) {
        (Value::Number(_), Value::Number(_)) => cmp_numbers(left, right),
        (Value::String(a), Value::String(b)) => a.cmp(b),
        (Value::Bool(a), Value::Bool(b)) => a.cmp(b),
        _ => type_rank(left).cmp(&type_rank(right)),
    }
}

fn is_nullish(value: Option<&Value>) -> bool {
    matches!(value, None | Some(Value::Null))
}

fn cmp_under(order: &OrderBy, left: Option<&Value>, right: Option<&Value>) -> std::cmp::Ordering {
    let nulls_first = order.nulls_first.unwrap_or(!order.ascending);
    match (is_nullish(left), is_nullish(right)) {
        (true, true) => std::cmp::Ordering::Equal,
        (true, false) if nulls_first => std::cmp::Ordering::Less,
        (true, false) => std::cmp::Ordering::Greater,
        (false, true) if nulls_first => std::cmp::Ordering::Greater,
        (false, true) => std::cmp::Ordering::Less,
        (false, false) if order.ascending => cmp_cells(left.unwrap(), right.unwrap()),
        (false, false) => cmp_cells(right.unwrap(), left.unwrap()),
    }
}

fn sorted_ids(rows: &[Row], orders: &[OrderBy], offset: usize, limit: usize) -> Vec<String> {
    let mut indexed: Vec<(usize, &Row)> = rows.iter().enumerate().collect();
    indexed.sort_by(|(ia, a), (ib, b)| {
        for order in orders {
            let ordering = cmp_under(order, a.get(&order.column), b.get(&order.column));
            if ordering.is_ne() {
                return ordering;
            }
        }
        ia.cmp(ib)
    });
    indexed
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|(_, row)| {
            row.get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        })
        .collect()
}

fn order_strategy() -> impl Strategy<Value = OrderBy> {
    (
        prop_oneof![Just("a"), Just("b"), Just("c")],
        any::<bool>(),
        prop_oneof![Just(None), Just(Some(true)), Just(Some(false))],
    )
        .prop_map(|(column, ascending, nulls_first)| OrderBy {
            column: column.into(),
            ascending,
            nulls_first,
        })
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn a_window_of_a_sort_equals_the_full_sort(
        cells in prop::collection::vec((cell_strategy(), cell_strategy(), cell_strategy()), 0..24),
        orders in prop::collection::vec(order_strategy(), 1..4),
        offset in 0usize..30,
        limit in 0usize..30,
    ) {
        let rows: Vec<Row> = cells
            .into_iter()
            .enumerate()
            .map(|(i, (a, b, c))| {
                Row::from_iter([
                    ("id".into(), json!(format!("r{i}"))),
                    ("a".into(), a),
                    ("b".into(), b),
                    ("c".into(), c),
                ])
            })
            .collect();
        let plan = QueryPlan {
            orders: orders.clone(),
            offset: Some(i64::try_from(offset).unwrap()),
            limit: Some(i64::try_from(limit).unwrap()),
            ..QueryPlan::default()
        };
        let got = ids(apply_query(rows.clone(), &plan).unwrap());
        let want = sorted_ids(&rows, &orders, offset, limit);
        prop_assert_eq!(got, want);
    }

    #[test]
    fn the_cell_order_is_antisymmetric_and_transitive(
        a in cell_strategy(),
        b in cell_strategy(),
        c in cell_strategy(),
        ascending in any::<bool>(),
        nulls_first in prop_oneof![Just(None), Just(Some(true)), Just(Some(false))],
    ) {
        let order = OrderBy { column: "v".into(), ascending, nulls_first };
        let sorted_pair = |left: &Value, right: &Value| {
            let rows = vec![
                Row::from_iter([("id".into(), json!("x")), ("v".into(), left.clone())]),
                Row::from_iter([("id".into(), json!("y")), ("v".into(), right.clone())]),
            ];
            let plan = QueryPlan {
                orders: vec![order.clone()],
                ..QueryPlan::default()
            };
            ids(apply_query(rows, &plan).unwrap())
        };
        let cmp = |left: &Value, right: &Value| {
            if sorted_pair(left, right) == ["y", "x"] {
                std::cmp::Ordering::Greater
            } else if sorted_pair(right, left) == ["y", "x"] {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Equal
            }
        };
        prop_assert_eq!(cmp(&a, &b), cmp(&b, &a).reverse());
        let triple = [(&a, &b, &c), (&a, &c, &b), (&b, &a, &c), (&b, &c, &a), (&c, &a, &b), (&c, &b, &a)];
        for (left, mid, right) in triple {
            if cmp(left, mid) != std::cmp::Ordering::Greater
                && cmp(mid, right) != std::cmp::Ordering::Greater
            {
                prop_assert_ne!(cmp(left, right), std::cmp::Ordering::Greater);
            }
        }
    }
}

fn interesting_ints() -> impl Strategy<Value = i128> {
    prop_oneof![
        (-4i128..=4),
        (9_007_199_254_740_991i128..=9_007_199_254_740_997i128),
        (-9_007_199_254_740_997i128..=-9_007_199_254_740_991i128),
        (18_014_398_509_481_983i128..=18_014_398_509_481_989i128),
        Just(i128::from(i64::MIN)),
        Just(i128::from(i64::MAX)),
        Just(i128::from(u64::MAX)),
        Just(0),
    ]
}

#[expect(
    clippy::cast_precision_loss,
    reason = "the caller keeps the integer inside the range f64 holds exactly"
)]
fn exact_f64(value: i64) -> f64 {
    value as f64
}

fn json_number(value: i128) -> Value {
    if let Ok(n) = i64::try_from(value) {
        json!(n)
    } else if let Ok(n) = u64::try_from(value) {
        json!(n)
    } else {
        json!(0)
    }
}

type IntegerCase = (&'static str, Filter, fn(i128, i128) -> bool);

proptest! {
    #![proptest_config(ProptestConfig::with_cases(3000))]

    #[test]
    fn integers_past_double_precision_keep_their_identity(
        a in interesting_ints(),
        delta in -3i128..=3,
        independent in interesting_ints(),
        pick_independent in any::<bool>(),
        as_float in any::<bool>(),
        rows_n in 1usize..24,
    ) {
        let b = if pick_independent {
            independent
        } else {
            a.saturating_add(delta).clamp(i128::from(i64::MIN), i128::from(u64::MAX))
        };
        let a = a.clamp(i128::from(i64::MIN), i128::from(u64::MAX));
        let left = json_number(a);
        let right = if as_float && b.abs() <= 9_007_199_254_740_992 {
            json!(exact_f64(i64::try_from(b).unwrap()))
        } else {
            json_number(b)
        };
        let rows: Vec<Row> = (0..rows_n)
            .map(|i| {
                let n = if i % 2 == 0 { left.clone() } else { right.clone() };
                Row::from_iter([("id".into(), json!(format!("r{i}"))), ("n".into(), n)])
            })
            .collect();
        for operand in [&left, &right] {
            let operand_int = if operand == &left { a } else { b };
            let cases: [IntegerCase; 8] = [
                (
                    "eq",
                    Filter::Eq {
                        column: "n".into(),
                        value: operand.clone(),
                    },
                    |cell, value| cell == value,
                ),
                (
                    "neq",
                    Filter::Neq {
                        column: "n".into(),
                        value: operand.clone(),
                    },
                    |cell, value| cell != value,
                ),
                (
                    "in",
                    Filter::In {
                        column: "n".into(),
                        values: vec![operand.clone()],
                    },
                    |cell, value| cell == value,
                ),
                (
                    "in-null",
                    Filter::In {
                        column: "n".into(),
                        values: vec![operand.clone(), Value::Null],
                    },
                    |cell, value| cell == value,
                ),
                (
                    "gt",
                    Filter::Gt {
                        column: "n".into(),
                        value: operand.clone(),
                    },
                    |cell, value| cell > value,
                ),
                (
                    "gte",
                    Filter::Gte {
                        column: "n".into(),
                        value: operand.clone(),
                    },
                    |cell, value| cell >= value,
                ),
                (
                    "lt",
                    Filter::Lt {
                        column: "n".into(),
                        value: operand.clone(),
                    },
                    |cell, value| cell < value,
                ),
                (
                    "lte",
                    Filter::Lte {
                        column: "n".into(),
                        value: operand.clone(),
                    },
                    |cell, value| cell <= value,
                ),
            ];
            for (name, filter, pred) in cases {
                let plan = QueryPlan {
                    filters: vec![filter],
                    ..QueryPlan::default()
                };
                let got = ids(apply_query(rows.clone(), &plan).unwrap());
                let expected: Vec<_> = rows
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| {
                        let cell = if i % 2 == 0 { a } else { b };
                        pred(cell, operand_int)
                    })
                    .map(|(_, row)| row["id"].as_str().unwrap().to_string())
                    .collect();
                prop_assert_eq!(got, expected, "{}", name);
            }
        }

        let ordered = QueryPlan {
            orders: vec![OrderBy { column: "n".into(), ascending: true, nulls_first: None }],
            ..QueryPlan::default()
        };
        let got_order = ids(apply_query(rows.clone(), &ordered).unwrap());
        let mut ranked = rows.clone();
        ranked.sort_by(|left, right| cmp_numbers(&left["n"], &right["n"]));
        let want_order: Vec<_> = ranked.iter().map(|row| row["id"].as_str().unwrap().to_string()).collect();
        prop_assert_eq!(got_order, want_order);

        if a.abs() <= 9_007_199_254_740_992 {
            let float = json!(exact_f64(i64::try_from(a).unwrap()));
            let row = Row::from_iter([("n".into(), json_number(a))]);
            let plan = QueryPlan {
                filters: vec![kizunasync_query::Filter::Eq { column: "n".into(), value: float }],
                ..QueryPlan::default()
            };
            prop_assert_eq!(ids(apply_query(vec![row], &plan).unwrap()).len(), 1);
        }
    }
}

#[test]
fn exact_number_comparison_covers_the_named_bounds() {
    let values = [
        json!(9_007_199_254_740_991_i64),
        json!(9_007_199_254_740_992_i64),
        json!(9_007_199_254_740_993_i64),
        json!(i64::MIN),
        json!(i64::MAX),
        json!(u64::MAX),
        json!(0.0),
        json!(-0.0),
        json!(1e30),
        json!(f64::MIN_POSITIVE),
        json!(-f64::MIN_POSITIVE),
    ];
    for left in &values {
        for right in &values {
            let rows = vec![
                Row::from_iter([("id".into(), json!("l")), ("n".into(), left.clone())]),
                Row::from_iter([("id".into(), json!("r")), ("n".into(), right.clone())]),
            ];
            let plan = QueryPlan {
                orders: vec![OrderBy {
                    column: "n".into(),
                    ascending: true,
                    nulls_first: None,
                }],
                ..QueryPlan::default()
            };
            let got = ids(apply_query(rows, &plan).unwrap());
            let ordering = cmp_numbers(left, right);
            let want = match ordering {
                std::cmp::Ordering::Greater => vec!["r".to_string(), "l".to_string()],
                _ => vec!["l".to_string(), "r".to_string()],
            };
            assert_eq!(got, want, "{left} vs {right}");
        }
    }
}
