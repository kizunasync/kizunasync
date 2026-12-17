//! Exhaustive three-valued logic, comparisons, and identity tests.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::support::holds;
use kizunasync_query::{Filter, Row};
use serde_json::{Value, json};

fn row_n() -> Row {
    Row::from_iter([("n".into(), json!(1)), ("u".into(), Value::Null)])
}

fn selected(filter: Filter) -> bool {
    holds(&row_n(), filter)
}

#[derive(Clone, Debug)]
enum Tree {
    True,
    False,
    Unknown,
    And(Vec<Tree>),
    Or(Vec<Tree>),
    Not(Box<Tree>),
}

fn trees_at_most(depth: u8) -> Vec<Tree> {
    let mut out = vec![Tree::True, Tree::False, Tree::Unknown];
    if depth == 0 {
        return out;
    }
    let inner = trees_at_most(depth - 1);
    for tree in &inner {
        out.push(Tree::Not(Box::new(tree.clone())));
    }
    for ctor in [Tree::And, Tree::Or] {
        out.push(ctor(Vec::new()));
        for a in &inner {
            out.push(ctor(vec![a.clone()]));
        }
        for a in &inner {
            for b in &inner {
                out.push(ctor(vec![a.clone(), b.clone()]));
            }
        }
    }
    out
}

fn leaf_filter(tree: &Tree) -> Filter {
    match tree {
        Tree::True => Filter::Eq {
            column: "n".into(),
            value: json!(1),
        },
        Tree::False => Filter::Eq {
            column: "n".into(),
            value: json!(2),
        },
        Tree::Unknown => Filter::Eq {
            column: "u".into(),
            value: json!(1),
        },
        Tree::And(children) => Filter::And {
            filters: children.iter().map(leaf_filter).collect(),
        },
        Tree::Or(children) => Filter::Or {
            filters: children.iter().map(leaf_filter).collect(),
        },
        Tree::Not(child) => Filter::Not {
            filter: Box::new(leaf_filter(child)),
        },
    }
}

fn model(tree: &Tree) -> u8 {
    match tree {
        Tree::True => 2,
        Tree::False => 0,
        Tree::Unknown => 1,
        Tree::And(children) => children.iter().map(model).min().unwrap_or(2),
        Tree::Or(children) => children.iter().map(model).max().unwrap_or(0),
        Tree::Not(child) => 2 - model(child),
    }
}

#[test]
fn every_small_logic_tree_follows_three_valued_logic() {
    let trees = trees_at_most(2);
    let mut cases = 0usize;
    for tree in &trees {
        let value = model(tree);
        assert_eq!(selected(leaf_filter(tree)), value == 2, "{tree:?}");
        let negated = Tree::Not(Box::new(tree.clone()));
        assert_eq!(
            selected(leaf_filter(&negated)),
            model(&negated) == 2,
            "not {tree:?}"
        );
        cases += 2;
    }
    assert_eq!(cases, trees.len() * 2);
}

fn cell_pool() -> Vec<Option<Value>> {
    vec![
        None,
        Some(Value::Null),
        Some(json!(false)),
        Some(json!(true)),
        Some(json!(0)),
        Some(json!(-1)),
        Some(json!(1)),
        Some(json!(1.0)),
        Some(json!(1.5)),
        Some(json!(9)),
        Some(json!(10)),
        Some(json!("")),
        Some(json!("9")),
        Some(json!("10")),
        Some(json!("a")),
        Some(json!("b")),
        Some(json!("é")),
        Some(json!([1])),
        Some(json!({"k": 1})),
    ]
}

fn operand_pool() -> Vec<Value> {
    cell_pool().into_iter().flatten().collect()
}

fn row_of(cell: Option<&Value>) -> Row {
    let mut row = Row::new();
    if let Some(value) = cell {
        row.insert("c".into(), value.clone());
    }
    row
}

fn is_nullish(cell: Option<&Value>) -> bool {
    matches!(cell, None | Some(Value::Null))
}

fn search_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => {
            if let Some(n) = number.as_i64() {
                n.to_string()
            } else if let Some(n) = number.as_u64() {
                n.to_string()
            } else if let Some(n) = number.as_f64() {
                if n.fract() == 0.0 {
                    format!("{n:.0}")
                } else {
                    number.to_string()
                }
            } else {
                number.to_string()
            }
        }
        Value::Bool(flag) => {
            if *flag {
                "true".into()
            } else {
                "false".into()
            }
        }
        Value::Array(_) | Value::Object(_) | Value::Null => String::new(),
    }
}

fn as_ratio(value: &Value) -> Option<(i128, i128)> {
    let number = value.as_number()?;
    if let Some(n) = number.as_i64() {
        return Some((i128::from(n), 1));
    }
    if let Some(n) = number.as_u64() {
        return Some((i128::from(n), 1));
    }
    let float = number.as_f64()?;
    if float.fract() == 0.0 && float.abs() < 1.0e30 {
        #[expect(
            clippy::cast_possible_truncation,
            reason = "integral float inside i128"
        )]
        return Some((float as i128, 1));
    }
    None
}

fn numbers_cmp(left: &Value, right: &Value) -> Option<i8> {
    if let (Some((ln, ld)), Some((rn, rd))) = (as_ratio(left), as_ratio(right)) {
        let l = ln * rd;
        let r = rn * ld;
        return Some(match l.cmp(&r) {
            std::cmp::Ordering::Less => -1,
            std::cmp::Ordering::Equal => 0,
            std::cmp::Ordering::Greater => 1,
        });
    }
    let lf = left.as_f64()?;
    let rf = right.as_f64()?;
    Some(match lf.total_cmp(&rf) {
        std::cmp::Ordering::Less => -1,
        std::cmp::Ordering::Equal => 0,
        std::cmp::Ordering::Greater => 1,
    })
}

fn oracle_cmp(cell: Option<&Value>, operand: &Value) -> Option<i8> {
    if is_nullish(cell) || operand.is_null() {
        return None;
    }
    let cell = cell?;
    if cell.is_number() && operand.is_number() {
        return numbers_cmp(cell, operand);
    }
    Some(match search_text(cell).cmp(&search_text(operand)) {
        std::cmp::Ordering::Less => -1,
        std::cmp::Ordering::Equal => 0,
        std::cmp::Ordering::Greater => 1,
    })
}

fn oracle_eq(cell: Option<&Value>, operand: &Value) -> Option<bool> {
    if is_nullish(cell) || operand.is_null() {
        return None;
    }
    let cell = cell?;
    if cell.is_number() && operand.is_number() {
        return Some(numbers_cmp(cell, operand) == Some(0));
    }
    Some(cell == operand)
}

fn range_filter(op: &str, value: Value) -> Filter {
    match op {
        "eq" => Filter::Eq {
            column: "c".into(),
            value,
        },
        "neq" => Filter::Neq {
            column: "c".into(),
            value,
        },
        "gt" => Filter::Gt {
            column: "c".into(),
            value,
        },
        "gte" => Filter::Gte {
            column: "c".into(),
            value,
        },
        "lt" => Filter::Lt {
            column: "c".into(),
            value,
        },
        "lte" => Filter::Lte {
            column: "c".into(),
            value,
        },
        other => panic!("unknown op {other}"),
    }
}

fn same_scalar_type(left: &Value, right: &Value) -> bool {
    (left.is_number() && right.is_number())
        || (left.is_string() && right.is_string())
        || (left.is_boolean() && right.is_boolean())
}

#[test]
fn comparisons_follow_the_sql_truth_table() {
    let cells = cell_pool();
    let operands = operand_pool();
    let mut cases = 0usize;
    for cell in &cells {
        for operand in &operands {
            let row = row_of(cell.as_ref());
            let cmp = oracle_cmp(cell.as_ref(), operand);
            let eq = oracle_eq(cell.as_ref(), operand);
            let answers = [
                ("eq", eq),
                ("neq", eq.map(|holds| !holds)),
                ("gt", cmp.map(|o| o == 1)),
                ("gte", cmp.map(|o| o >= 0)),
                ("lt", cmp.map(|o| o == -1)),
                ("lte", cmp.map(|o| o <= 0)),
            ];
            for (op, truth) in answers {
                let filter = range_filter(op, operand.clone());
                let got = holds(&row, filter.clone());
                assert_eq!(got, truth == Some(true), "{cell:?} {op} {operand}");
                let negated = holds(
                    &row,
                    Filter::Not {
                        filter: Box::new(filter),
                    },
                );
                assert_eq!(negated, truth == Some(false), "not {cell:?} {op} {operand}");
                cases += 1;
            }
            if let (Some(cell_value), false) =
                (cell, is_nullish(cell.as_ref()) || operand.is_null())
            {
                if same_scalar_type(cell_value, operand) {
                    let lt = holds(&row, range_filter("lt", operand.clone()));
                    let eq = holds(&row, range_filter("eq", operand.clone()));
                    let gt = holds(&row, range_filter("gt", operand.clone()));
                    assert_eq!(
                        [lt, eq, gt].into_iter().filter(|flag| *flag).count(),
                        1,
                        "{cell_value} vs {operand}"
                    );
                } else if cell_value.is_number() || operand.is_number() {
                    assert!(
                        !holds(&row, range_filter("eq", operand.clone())),
                        "eq across types {cell_value} {operand}"
                    );
                }
            }
        }
    }
    assert_eq!(cases, cells.len() * operands.len() * 6);
    let nine = row_of(Some(&json!(9)));
    assert!(!holds(&nine, range_filter("lt", json!("9"))));
    assert!(holds(&nine, range_filter("gte", json!("9"))));
}

fn pool_member(value: &Value) -> Value {
    if value.as_f64() == Some(1.0) {
        json!(1)
    } else {
        value.clone()
    }
}

fn distinct_oracle(cell: Option<&Value>, operand: &Value) -> bool {
    let left = cell.cloned().unwrap_or(Value::Null);
    if left.is_null() && operand.is_null() {
        return false;
    }
    if left.is_null() || operand.is_null() {
        return true;
    }
    if left.is_number() && operand.is_number() {
        return numbers_cmp(&left, operand) != Some(0);
    }
    pool_member(&left) != pool_member(operand)
}

fn is_oracle(cell: Option<&Value>, operand: &Value) -> bool {
    let left = cell.cloned().unwrap_or(Value::Null);
    if operand.is_null() {
        left.is_null()
    } else {
        left == *operand
    }
}

#[test]
fn is_and_is_distinct_are_never_unknown() {
    let cells = cell_pool();
    let operands = operand_pool();
    let is_operands = [Value::Null, json!(true), json!(false)];
    let mut cases = 0usize;
    for cell in &cells {
        let row = row_of(cell.as_ref());
        for operand in &is_operands {
            let filter = Filter::Is {
                column: "c".into(),
                value: operand.clone(),
            };
            let got = holds(&row, filter.clone());
            assert_eq!(
                got,
                is_oracle(cell.as_ref(), operand),
                "is {cell:?} {operand}"
            );
            let negated = holds(
                &row,
                Filter::Not {
                    filter: Box::new(filter),
                },
            );
            assert_ne!(got, negated, "exactly one of is and not is");
            let distinct = holds(
                &row,
                Filter::IsDistinct {
                    column: "c".into(),
                    value: operand.clone(),
                },
            );
            assert_eq!(distinct, !got, "isDistinct({operand}) vs not is");
            cases += 1;
        }
        for operand in &operands {
            let filter = Filter::IsDistinct {
                column: "c".into(),
                value: operand.clone(),
            };
            let got = holds(&row, filter.clone());
            assert_eq!(
                got,
                distinct_oracle(cell.as_ref(), operand),
                "isDistinct {cell:?} {operand}"
            );
            let negated = holds(
                &row,
                Filter::Not {
                    filter: Box::new(filter),
                },
            );
            assert_ne!(got, negated);
            if !operand.is_null()
                && !matches!(operand, Value::Bool(_))
                && !is_nullish(cell.as_ref())
            {
                let neq = holds(&row, range_filter("neq", operand.clone()));
                assert_eq!(got, neq, "isDistinct vs neq {cell:?} {operand}");
            }
            cases += 1;
        }
    }
    assert_eq!(cases, cells.len() * (is_operands.len() + operands.len()));
}
