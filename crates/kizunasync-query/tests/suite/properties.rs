//! Query evaluation against a linear three-valued model.

use kizunasync_query::{
    Filter, OrderBy, Predicate, QueryError, QueryPlan, QueryResult, Row, apply_query,
};
use proptest::prelude::*;
use serde_json::{Value, json};

fn row(cell: Value) -> Row {
    Row::from_iter([("c".into(), cell)])
}

fn sql_in(cell: Option<&Value>, values: &[Value]) -> Option<bool> {
    if values.is_empty() {
        return Some(false);
    }
    let cell = cell.filter(|v| !v.is_null())?;
    let mut miss = Some(false);
    for value in values {
        if value.is_null() {
            miss = None;
        } else if value == cell || (cell.is_number() && cell.as_f64() == value.as_f64()) {
            return Some(true);
        }
    }
    miss
}

fn check_filter(rows: &[Row], filter: Filter, truth: &[Option<bool>]) -> Result<(), TestCaseError> {
    let negative = Filter::Not {
        filter: Box::new(filter.clone()),
    };
    for (filter, target) in [(filter, true), (negative, false)] {
        let plan = QueryPlan {
            filters: vec![filter],
            ..QueryPlan::default()
        };
        let predicate = Predicate::new(&plan.filters);
        let mut selected = Vec::new();
        for (row, answer) in rows.iter().zip(truth) {
            let expected = *answer == Some(target);
            prop_assert_eq!(predicate.matches(row)?, expected);
            if expected {
                selected.push(row.clone());
            }
        }
        prop_assert_eq!(
            apply_query(rows.to_vec(), &plan)?,
            QueryResult::Many(selected)
        );
    }
    Ok(())
}

proptest! {
    #[test]
    fn in_matches_a_linear_sql_model(member in ".{0,8}", pool in prop::collection::vec(".{0,6}", 1..8)) {
        let rows = vec![Row::new(), row(Value::Null), row(json!(member)), row(json!("absent-🙂")),
            row(json!(3)), row(json!(3.0)), row(json!(true)), row(json!([1])), row(json!({"k":1})), row(json!("日本語"))];
        let mut lists = vec![vec![], vec![Value::Null], vec![json!(3)], vec![json!(3.0), Value::Null]];
        for len in [4, 31, 32, 33, 128] {
            let mut values: Vec<_> = pool.iter().cycle().take(len - 2).map(|s| json!(s)).collect();
            values.extend([json!(member), json!("日本語")]);
            lists.push(values.clone());
            values[0] = Value::Null;
            lists.push(values.clone());
            values[1] = json!(3.0);
            lists.push(values);
        }
        for values in lists {
            let truth: Vec<_> = rows.iter().map(|r| sql_in(r.get("c"), &values)).collect();
            check_filter(&rows, Filter::In { column: "c".into(), values }, &truth)?;
        }
    }

    #[test]
    fn comparisons_preserve_unknown_and_numeric_boundaries(cell in any::<i32>(), bound in any::<i32>()) {
        let rows = [Row::new(), row(Value::Null), row(json!(cell)), row(json!(f64::from(bound)))];
        for (filter, answer, equal) in [
            (Filter::Eq { column:"c".into(), value:json!(bound) }, cell == bound, true),
            (Filter::Neq { column:"c".into(), value:json!(bound) }, cell != bound, false),
            (Filter::Gt { column:"c".into(), value:json!(bound) }, cell > bound, false),
            (Filter::Gte { column:"c".into(), value:json!(bound) }, cell >= bound, true),
            (Filter::Lt { column:"c".into(), value:json!(bound) }, cell < bound, false),
            (Filter::Lte { column:"c".into(), value:json!(bound) }, cell <= bound, true),
        ] {
            check_filter(&rows, filter, &[None, None, Some(answer), Some(equal)])?;
        }
    }

    #[test]
    fn a_single_representable_step_changes_a_range(bound in -1.0e12f64..1.0e12) {
        for n in [bound, 0.3, 0.0, 9_007_199_254_740_992.0] {
            let rows = [row(json!(n.next_down())), row(json!(n)), row(json!(n.next_up()))];
            check_filter(&rows, Filter::Gt { column: "c".into(), value: json!(n) },
                &[Some(false), Some(false), Some(true)])?;
            check_filter(&rows, Filter::Lt { column: "c".into(), value: json!(n) },
                &[Some(true), Some(false), Some(false)])?;
        }
    }

    #[test]
    fn integral_float_text_matches_its_integer(n in any::<i32>()) {
        let rows = [row(json!(n)), row(json!(f64::from(n)))];
        let filter = Filter::Like { column: "c".into(), pattern: n.to_string() };
        check_filter(&rows, filter, &[Some(true), Some(true)])?;
    }

    #[test]
    fn negative_limit_and_offset_are_refused(n in i64::MIN..0, value in any::<i32>()) {
        for (limit, offset) in [(Some(n), None), (None, Some(n))] {
            let plan = QueryPlan { limit, offset, ..QueryPlan::default() };
            for rows in [vec![], vec![row(json!(value))]] {
                prop_assert!(matches!(apply_query(rows, &plan), Err(QueryError::Unsupported(_))));
            }
        }
    }

    #[test]
    fn stable_window_counts_before_pagination(
        ranks in prop::collection::vec(-4i32..=4, 0..32), threshold in -4i32..=4,
        offset in 0u16..32, limit in 0u16..32,
    ) {
        let rows: Vec<_> = ranks.iter().enumerate().map(|(i, v)| {
            let mut r = row(json!(v));
            r.insert("id".into(), json!(i));
            r
        }).collect();
        let plan = QueryPlan {
            filters: vec![Filter::Gte {column:"c".into(), value:json!(threshold)}],
            orders: vec![OrderBy {column:"c".into(), ascending:true, nulls_first:None}],
            offset: Some(i64::from(offset)), limit: Some(i64::from(limit)), count: true,
            ..QueryPlan::default()
        };
        let mut matches: Vec<_> = ranks.iter().enumerate().filter(|(_, v)| **v >= threshold).collect();
        matches.sort_by_key(|(_, rank)| **rank);
        let count = matches.len();
        let page = matches.into_iter().skip(usize::from(offset)).take(usize::from(limit))
            .map(|(i, _)| rows[i].clone()).collect();
        prop_assert_eq!(apply_query(rows, &plan)?, QueryResult::Counted {rows: Box::new(QueryResult::Many(page)), count});
    }
}
