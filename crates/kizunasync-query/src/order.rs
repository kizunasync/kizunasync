//! The order of an answer: how two cells compare, and which rows a window of
//! the sorted rows holds.

use super::ast::OrderBy;
use super::cells::Cells;
use serde_json::{Number, Value};
use std::cmp::Ordering;

/// Compare two numbers by the value they name, exactly: an integer and a float
/// are never rounded to meet, so `2^53` and `2^53 + 1` differ and `3` equals
/// `3.0`. Total, because a JSON number is never NaN.
pub(crate) fn compare_numbers(left: &Number, right: &Number) -> Ordering {
    match (integer(left), integer(right)) {
        (Some(left), Some(right)) => left.cmp(&right),
        (Some(left), None) => compare_integer_to_float(left, float(right)),
        (None, Some(right)) => compare_integer_to_float(right, float(left)).reverse(),
        (None, None) => float(left).total_cmp(&float(right)),
    }
}

/// Past every 64-bit integer and inside the range of `i128`.
const INTEGRAL_FLOAT_LIMIT: f64 = 1.0e30;

/// The integer a number names, or `None` for one with a fraction or at or past
/// [`INTEGRAL_FLOAT_LIMIT`]. A float equal to an integer names it, and `-0.0`
/// names zero.
pub(crate) fn integer(number: &Number) -> Option<i128> {
    if let Some(value) = number.as_i64() {
        return Some(value.into());
    }
    if let Some(value) = number.as_u64() {
        return Some(value.into());
    }
    let value = float(number);
    #[expect(
        clippy::cast_possible_truncation,
        reason = "the guard keeps the float integral and inside the range `i128` holds exactly"
    )]
    let named =
        (value.fract() == 0.0 && value.abs() < INTEGRAL_FLOAT_LIMIT).then_some(value as i128);
    named
}

fn float(number: &Number) -> f64 {
    number.as_f64().unwrap_or(f64::NAN)
}

/// `float` names no integer below [`INTEGRAL_FLOAT_LIMIT`], so it either has a
/// fraction or lies past every 64-bit integer.
fn compare_integer_to_float(integer: i128, float: f64) -> Ordering {
    if float.abs() >= INTEGRAL_FLOAT_LIMIT {
        return if float > 0.0 {
            Ordering::Less
        } else {
            Ordering::Greater
        };
    }
    #[expect(
        clippy::cast_possible_truncation,
        reason = "the guard above keeps the floor inside the range `i128` holds"
    )]
    let floor = float.floor() as i128;
    // A fraction puts the float strictly above its floor.
    integer.cmp(&floor).then(Ordering::Less)
}

/// Where a cell sorts among cells of other types, the order Postgres gives
/// `jsonb`: text, then numbers, then booleans, then arrays and objects.
const fn type_rank(value: &Value) -> u8 {
    match value {
        Value::Null => 0,
        Value::String(_) => 1,
        Value::Number(_) => 2,
        Value::Bool(_) => 3,
        Value::Array(_) => 4,
        Value::Object(_) => 5,
    }
}

/// Compare two cells a sort key reads: numbers by value, text by its bytes,
/// `false` before `true`, cells of different types by [`type_rank`]. Two arrays,
/// like two objects, keep the order they came in.
fn compare_cells(left: &Value, right: &Value) -> Ordering {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => compare_numbers(left, right),
        (Value::String(left), Value::String(right)) => left.cmp(right),
        (Value::Bool(left), Value::Bool(right)) => left.cmp(right),
        _ => type_rank(left).cmp(&type_rank(right)),
    }
}

/// Compare two cells under one sort key. `None` is a null or absent cell, which
/// lands where the key puts nulls whichever way it sorts.
fn compare_under(order: &OrderBy, left: Option<&Value>, right: Option<&Value>) -> Ordering {
    let nulls_first = order.nulls_first.unwrap_or(!order.ascending);
    match (left, right) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) if nulls_first => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) if nulls_first => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(left), Some(right)) if order.ascending => compare_cells(left, right),
        (Some(left), Some(right)) => compare_cells(right, left),
    }
}

/// The rows from `offset` on, `limit` of them at most, of `rows` sorted by
/// `orders`: the first key decides, the next one breaks its ties, and rows equal
/// on every key keep the order they came in.
///
/// A window that ends before the last row sorts only the rows up to its end.
pub(crate) fn sorted_window<R: Cells>(
    rows: Vec<R>,
    orders: &[OrderBy],
    offset: usize,
    limit: usize,
) -> impl Iterator<Item = R> {
    let end = offset.saturating_add(limit);
    if orders.is_empty() {
        return Window::InOrder(rows.into_iter().skip(offset).take(limit));
    }

    let keys: Vec<Box<[Option<&Value>]>> = rows
        .iter()
        .map(|row| {
            orders
                .iter()
                .map(|order| row.cell(&order.column).filter(|cell| !cell.is_null()))
                .collect()
        })
        .collect();
    let compare = |&left: &usize, &right: &usize| {
        // `left` and `right` are positions in `keys`, which was built from the same `rows`.
        orders
            .iter()
            .zip(keys[left].iter().zip(&keys[right]))
            .map(|(order, (left, right))| compare_under(order, *left, *right))
            .find(|ordering| ordering.is_ne())
            .unwrap_or_else(|| left.cmp(&right))
    };
    let mut positions: Vec<usize> = (0..rows.len()).collect();
    if end < positions.len() {
        if end > 0 {
            positions.select_nth_unstable_by(end - 1, compare);
        }
        positions.truncate(end);
    }
    positions.sort_unstable_by(compare);
    positions.drain(..offset.min(positions.len()));

    let mut rows: Vec<Option<R>> = rows.into_iter().map(Some).collect();
    Window::Sorted(positions.into_iter().filter_map(move |position| {
        // `position` is one of `0..rows.len()`, the same range `positions` was built from.
        rows[position].take()
    }))
}

/// The two shapes [`sorted_window`] answers in.
enum Window<A, B> {
    InOrder(A),
    Sorted(B),
}

impl<R, A: Iterator<Item = R>, B: Iterator<Item = R>> Iterator for Window<A, B> {
    type Item = R;

    fn next(&mut self) -> Option<R> {
        match self {
            Self::InOrder(rows) => rows.next(),
            Self::Sorted(rows) => rows.next(),
        }
    }
}
