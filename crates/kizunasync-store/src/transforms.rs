//! D-field-transforms field transforms: increment, arrayUnion, arrayRemove.

use kizunasync_protocol::{ColumnValues, Op};
use serde_json::{Map, Value};
use thiserror::Error;

/// Why a field transform could not apply.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[non_exhaustive]
pub enum TransformError {
    /// The transform itself is malformed (not an object, a missing or unknown
    /// `op`, a `by` that is not a signed integer, no `values` array), or is one
    /// the server would refuse.
    #[error("{0}")]
    Constraint(String),
}

fn int_text(value: &Value) -> Option<String> {
    match value {
        Value::Null => Some("0".to_owned()),
        Value::Number(number) => number
            .as_i64()
            .map(|n| n.to_string())
            .or_else(|| number.as_u64().map(|n| n.to_string())),
        Value::String(text) if looks_like_int(text) => Some(text.clone()),
        _ => None,
    }
}

fn looks_like_int(text: &str) -> bool {
    let (sign, rest) = text.strip_prefix('-').map_or((false, text), |r| (true, r));

    if rest.is_empty() {
        return false;
    }
    if rest == "0" {
        return !sign;
    }

    rest.as_bytes()[0] != b'0' && rest.bytes().all(|b| b.is_ascii_digit())
}

fn encode_int(n: i128) -> Value {
    match i64::try_from(n) {
        Ok(n) => Value::Number(n.into()),
        Err(_) => Value::String(n.to_string()),
    }
}

/// [`encode_int`] for a canonical decimal text of any length.
fn encode_int_text(text: String) -> Value {
    match text.parse::<i64>() {
        Ok(n) => Value::Number(n.into()),
        Err(_) => Value::String(text),
    }
}

/// Refuse a transform the server would refuse, before the write is queued.
///
/// No transforms, or an empty map, is fine for every op. Any transform on an
/// insert or a delete is refused. An increment whose `by` is null is refused.
/// A union or a removal whose `values` is missing, empty, or holds anything
/// but strings, integers and booleans is refused.
///
/// # Errors
///
/// [`TransformError::Constraint`] naming the first refusal in that order.
pub(crate) fn refuse_unsendable(
    op: Op,
    transforms: Option<&Map<String, Value>>,
) -> Result<(), TransformError> {
    let Some(transforms) = transforms else {
        return Ok(());
    };
    if transforms.is_empty() {
        return Ok(());
    }
    if op != Op::Update {
        return Err(TransformError::Constraint(
            "transforms ride only an update".into(),
        ));
    }
    for (column, spec) in transforms {
        let Some(obj) = spec.as_object() else {
            continue;
        };
        match obj.get("op").and_then(Value::as_str) {
            Some("increment") if obj.get("by") == Some(&Value::Null) => {
                return Err(TransformError::Constraint(format!(
                    "increment() on \"{column}\" requires a signed integer"
                )));
            }
            Some("arrayUnion") if !sendable_array_values(obj.get("values")) => {
                return Err(TransformError::Constraint(format!(
                    "arrayUnion() on \"{column}\" requires a non-empty array of strings, integers or booleans"
                )));
            }
            Some("arrayRemove") if !sendable_array_values(obj.get("values")) => {
                return Err(TransformError::Constraint(format!(
                    "arrayRemove() on \"{column}\" requires a non-empty array of strings, integers or booleans"
                )));
            }
            _ => {}
        }
    }
    Ok(())
}

fn sendable_array_values(values: Option<&Value>) -> bool {
    let Some(Value::Array(items)) = values else {
        return false;
    };
    !items.is_empty()
        && items.iter().all(|item| {
            matches!(item, Value::String(_) | Value::Bool(_))
                || item.as_i64().is_some()
                || item.as_u64().is_some()
        })
}

fn split_sign(text: &str) -> (bool, &str) {
    text.strip_prefix('-')
        .map_or((false, text), |digits| (true, digits))
}

fn cmp_digits(left: &str, right: &str) -> std::cmp::Ordering {
    let left = left.trim_start_matches('0');
    let right = right.trim_start_matches('0');
    left.len().cmp(&right.len()).then_with(|| left.cmp(right))
}

fn add_digits(left: &str, right: &str) -> String {
    let left = left.as_bytes();
    let right = right.as_bytes();
    let mut i = left.len();
    let mut j = right.len();
    let mut carry = 0u8;
    let mut digits = Vec::with_capacity(left.len().max(right.len()) + 1);
    while i > 0 || j > 0 || carry > 0 {
        let mut sum = carry;
        if i > 0 {
            i -= 1;
            sum += left[i] - b'0';
        }
        if j > 0 {
            j -= 1;
            sum += right[j] - b'0';
        }
        digits.push(sum % 10);
        carry = sum / 10;
    }
    let mut out = String::with_capacity(digits.len());
    for digit in digits.into_iter().rev() {
        out.push(char::from(b'0' + digit));
    }
    out
}

fn sub_digits(left: &str, right: &str) -> String {
    let left = left.as_bytes();
    let right = right.as_bytes();
    let mut i = left.len();
    let mut j = right.len();
    let mut borrow = 0i16;
    let mut digits = Vec::with_capacity(left.len());
    while i > 0 {
        i -= 1;
        let mut digit = i16::from(left[i] - b'0') - borrow;
        if j > 0 {
            j -= 1;
            digit -= i16::from(right[j] - b'0');
        }
        if digit < 0 {
            digit += 10;
            borrow = 1;
        } else {
            borrow = 0;
        }
        digits.push(u8::try_from(digit).unwrap_or(0));
    }
    while digits.last() == Some(&0) {
        digits.pop();
    }
    if digits.is_empty() {
        return "0".to_owned();
    }
    let mut out = String::with_capacity(digits.len());
    for digit in digits.into_iter().rev() {
        out.push(char::from(b'0' + digit));
    }
    out
}

fn add_int_texts(left: &str, right: &str) -> String {
    let (neg_left, left_digits) = split_sign(left);
    let (neg_right, right_digits) = split_sign(right);
    if neg_left == neg_right {
        let sum = add_digits(left_digits, right_digits);
        if neg_left && sum != "0" {
            format!("-{sum}")
        } else {
            sum
        }
    } else {
        match cmp_digits(left_digits, right_digits) {
            std::cmp::Ordering::Equal => "0".to_owned(),
            std::cmp::Ordering::Greater => {
                let diff = sub_digits(left_digits, right_digits);
                if neg_left && diff != "0" {
                    format!("-{diff}")
                } else {
                    diff
                }
            }
            std::cmp::Ordering::Less => {
                let diff = sub_digits(right_digits, left_digits);
                if neg_right && diff != "0" {
                    format!("-{diff}")
                } else {
                    diff
                }
            }
        }
    }
}

fn cell_key(value: &Value) -> String {
    value.to_string()
}

/// Apply `transforms` onto `row` (optimistic apply + D-outbox-rebase replay).
///
/// An increment against a cell that is not an integer leaves that cell
/// unchanged: the write still queues, and the server answers `CONSTRAINT`
/// (`increment/006-non-numeric-constraint`). A malformed operand (`by` missing
/// or not a signed integer, a non-object spec, an unknown op) is still
/// [`TransformError::Constraint`].
///
/// # Errors
///
/// [`TransformError::Constraint`] when a transform itself is malformed: not an
/// object, a missing or unknown `op`, a `by` that is not a signed integer, no
/// `values` array.
pub fn apply_transforms(
    row: &ColumnValues,
    transforms: &Option<Map<String, Value>>,
) -> Result<ColumnValues, TransformError> {
    let Some(transforms) = transforms else {
        return Ok(row.clone());
    };
    if transforms.is_empty() {
        return Ok(row.clone());
    }

    let mut next = row.clone();
    for (column, spec) in transforms {
        let obj = spec.as_object().ok_or_else(|| {
            TransformError::Constraint(format!("transform on \"{column}\" is not an object"))
        })?;
        let op = obj.get("op").and_then(Value::as_str).ok_or_else(|| {
            TransformError::Constraint(format!("transform on \"{column}\" is missing op"))
        })?;
        match op {
            "increment" => apply_increment(&mut next, column, obj)?,
            "arrayUnion" => apply_array_union(&mut next, column, obj)?,
            "arrayRemove" => apply_array_remove(&mut next, column, obj)?,
            other => {
                return Err(TransformError::Constraint(format!(
                    "unknown transform op \"{other}\" on \"{column}\""
                )));
            }
        }
    }
    Ok(next)
}

fn apply_increment(
    next: &mut ColumnValues,
    column: &str,
    obj: &Map<String, Value>,
) -> Result<(), TransformError> {
    let by = obj.get("by").ok_or_else(|| {
        TransformError::Constraint(format!("increment() on \"{column}\" is missing by"))
    })?;
    let Some(delta_text) = int_text(by) else {
        return Err(TransformError::Constraint(format!(
            "increment() on \"{column}\" requires a signed integer"
        )));
    };
    let base_text = match next.get(column) {
        None | Some(Value::Null) => "0".to_owned(),
        Some(current) => match int_text(current) {
            Some(text) => text,
            // A non-integer cell is left alone and the write still queues, because
            // the server is what answers `CONSTRAINT` (`increment/006`).
            None => return Ok(()),
        },
    };
    let sum = match (base_text.parse::<i128>(), delta_text.parse::<i128>()) {
        (Ok(base), Ok(delta)) => match base.checked_add(delta) {
            Some(n) => encode_int(n),
            None => encode_int_text(add_int_texts(&base_text, &delta_text)),
        },
        _ => encode_int_text(add_int_texts(&base_text, &delta_text)),
    };
    next.insert(column.to_string(), sum);
    Ok(())
}

fn apply_array_union(
    next: &mut ColumnValues,
    column: &str,
    obj: &Map<String, Value>,
) -> Result<(), TransformError> {
    let values = obj.get("values").and_then(Value::as_array).ok_or_else(|| {
        TransformError::Constraint(format!(
            "arrayUnion() on \"{column}\" requires a values array"
        ))
    })?;
    let mut current = match next.get(column) {
        Some(Value::Array(items)) => items.clone(),
        _ => Vec::new(),
    };
    let mut seen: std::collections::BTreeSet<String> = current.iter().map(cell_key).collect();
    for member in values {
        let key = cell_key(member);
        if seen.insert(key) {
            current.push(member.clone());
        }
    }
    next.insert(column.to_string(), Value::Array(current));
    Ok(())
}

fn apply_array_remove(
    next: &mut ColumnValues,
    column: &str,
    obj: &Map<String, Value>,
) -> Result<(), TransformError> {
    let values = obj.get("values").and_then(Value::as_array).ok_or_else(|| {
        TransformError::Constraint(format!(
            "arrayRemove() on \"{column}\" requires a values array"
        ))
    })?;
    let remove: std::collections::BTreeSet<String> = values.iter().map(cell_key).collect();
    let current = match next.get(column) {
        Some(Value::Array(items)) => items.clone(),
        _ => Vec::new(),
    };
    let kept: Vec<Value> = current
        .into_iter()
        .filter(|member| !remove.contains(&cell_key(member)))
        .collect();
    next.insert(column.to_string(), Value::Array(kept));
    Ok(())
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::apply_transforms;
    use serde_json::{Map, Value, json};

    #[test]
    fn increment_adds_to_missing_and_existing() {
        let mut row = Map::new();
        row.insert("likes".to_string(), json!(1));
        let mut transforms = Map::new();
        transforms.insert("likes".to_string(), json!({ "op": "increment", "by": 2 }));
        let next = apply_transforms(&row, &Some(transforms)).unwrap();
        assert_eq!(next.get("likes"), Some(&json!(3)));
    }

    #[test]
    fn an_array_remove_after_a_union_drops_only_the_named_value() {
        let row = Map::new();
        let mut union = Map::new();
        union.insert(
            "labels".to_string(),
            json!({ "op": "arrayUnion", "values": ["urgent", "home"] }),
        );
        let with_union = apply_transforms(&row, &Some(union)).unwrap();
        let mut remove = Map::new();
        remove.insert(
            "labels".to_string(),
            json!({ "op": "arrayRemove", "values": ["urgent"] }),
        );
        let next = apply_transforms(&with_union, &Some(remove)).unwrap();
        assert_eq!(next.get("labels"), Some(&json!(["home"])));
    }

    #[test]
    fn increment_on_a_non_integer_cell_is_left_untouched() {
        let mut row = Map::new();
        row.insert("title".to_string(), json!("start"));
        let mut transforms = Map::new();
        transforms.insert("title".to_string(), json!({ "op": "increment", "by": 1 }));
        let next = apply_transforms(&row, &Some(transforms)).unwrap();
        assert_eq!(next.get("title"), Some(&json!("start")));
    }

    #[test]
    fn increment_past_i64_max_encodes_the_decimal_string() {
        let mut row = Map::new();
        row.insert("likes".to_string(), json!("9223372036854775807"));
        let mut transforms = Map::new();
        transforms.insert("likes".to_string(), json!({ "op": "increment", "by": 1 }));
        let next = apply_transforms(&row, &Some(transforms)).unwrap();
        assert_eq!(next.get("likes"), Some(&json!("9223372036854775808")));
    }

    #[test]
    fn increment_past_i128_still_applies_as_a_decimal_string() {
        let mut row = Map::new();
        row.insert(
            "likes".to_string(),
            json!("1000000000000000000000000000000000000000"),
        );
        let mut transforms = Map::new();
        transforms.insert("likes".to_string(), json!({ "op": "increment", "by": 1 }));
        let next = apply_transforms(&row, &Some(transforms)).unwrap();
        assert_eq!(
            next.get("likes"),
            Some(&json!("1000000000000000000000000000000000000001"))
        );
    }

    fn alphabet_cells() -> Vec<Option<Vec<String>>> {
        let alphabet = ["a", "b", ""];
        let mut cells = vec![None, Some(Vec::new())];
        for length in 1..=3 {
            let mut stack = vec![Vec::new()];
            for _ in 0..length {
                let mut next = Vec::new();
                for prefix in stack {
                    for member in alphabet {
                        let mut row = prefix.clone();
                        row.push(member.to_string());
                        next.push(row);
                    }
                }
                stack = next;
            }
            cells.extend(stack.into_iter().map(Some));
        }
        cells
    }

    fn alphabet_lists() -> Vec<Vec<String>> {
        alphabet_cells()
            .into_iter()
            .flatten()
            .filter(|list| !list.is_empty())
            .collect()
    }

    fn union_model(cell: Option<Vec<String>>, values: &[String]) -> Vec<String> {
        let mut next = cell.unwrap_or_default();
        for value in values {
            if !next.iter().any(|held| held == value) {
                next.push(value.clone());
            }
        }
        next
    }

    fn remove_model(cell: Option<Vec<String>>, values: &[String]) -> Vec<String> {
        cell.unwrap_or_default()
            .into_iter()
            .filter(|member| !values.iter().any(|value| value == member))
            .collect()
    }

    fn labels_row(cell: Option<&Vec<String>>) -> Map<String, Value> {
        let mut row = Map::new();
        match cell {
            None => {
                row.insert("labels".to_string(), Value::Null);
            }
            Some(items) => {
                row.insert(
                    "labels".to_string(),
                    Value::Array(items.iter().cloned().map(Value::String).collect()),
                );
            }
        }
        row
    }

    #[test]
    fn array_union_and_array_remove_leave_the_array_the_documented_rule_names() {
        for cell in alphabet_cells() {
            for values in alphabet_lists() {
                let mut union = Map::new();
                union.insert(
                    "labels".to_string(),
                    json!({ "op": "arrayUnion", "values": values }),
                );
                let united = apply_transforms(&labels_row(cell.as_ref()), &Some(union)).unwrap();
                let expected_union: Vec<Value> = union_model(cell.clone(), &values)
                    .into_iter()
                    .map(Value::String)
                    .collect();
                assert_eq!(united.get("labels"), Some(&Value::Array(expected_union)));

                let mut remove = Map::new();
                remove.insert(
                    "labels".to_string(),
                    json!({ "op": "arrayRemove", "values": values }),
                );
                let removed = apply_transforms(&labels_row(cell.as_ref()), &Some(remove)).unwrap();
                let expected_remove: Vec<Value> = remove_model(cell.clone(), &values)
                    .into_iter()
                    .map(Value::String)
                    .collect();
                assert_eq!(removed.get("labels"), Some(&Value::Array(expected_remove)));
            }
        }
    }

    #[test]
    fn array_union_on_a_non_array_cell_starts_from_an_empty_array() {
        let mut row = Map::new();
        row.insert("labels".to_string(), json!("urgent"));
        let mut transforms = Map::new();
        transforms.insert(
            "labels".to_string(),
            json!({ "op": "arrayUnion", "values": ["home"] }),
        );
        let next = apply_transforms(&row, &Some(transforms)).unwrap();
        assert_eq!(next.get("labels"), Some(&json!(["home"])));
    }

    #[test]
    fn the_text_adder_is_exact_for_every_small_pair_and_at_any_length() {
        for a in -120_i128..=120 {
            for b in -120_i128..=120 {
                let left = a.to_string();
                let right = b.to_string();
                let sum = super::add_int_texts(&left, &right);
                assert_eq!(sum, (a + b).to_string(), "{a} + {b}");
                assert_canonical(&sum);
            }
        }

        let mut index = 0_usize;
        for a in -120_i128..=120 {
            for b in -120_i128..=120 {
                if index.is_multiple_of(7) {
                    for k in [36_usize, 38, 60] {
                        let left = pad_zeros(&a.to_string(), k);
                        let right = pad_zeros(&b.to_string(), k);
                        let sum = super::add_int_texts(&left, &right);
                        let expected = if a + b == 0 {
                            "0".to_owned()
                        } else {
                            format!("{}{}", a + b, "0".repeat(k))
                        };
                        assert_eq!(sum, expected, "{left} + {right}");
                        assert_canonical(&sum);
                    }
                }
                index += 1;
            }
        }

        for k in [36_usize, 38, 60] {
            let nines = "9".repeat(k);
            let one = "1";
            let power = format!("1{}", "0".repeat(k));
            assert_eq!(super::add_int_texts(&nines, one), power);
            assert_eq!(super::add_int_texts(&power, "-1"), nines, "10^{k} minus 1");
            assert_canonical(&power);
            assert_canonical(&nines);
        }
    }

    fn pad_zeros(text: &str, k: usize) -> String {
        if text == "0" {
            return "0".to_owned();
        }
        format!("{text}{}", "0".repeat(k))
    }

    fn assert_canonical(text: &str) {
        assert_ne!(text, "-0");
        let digits = text.strip_prefix('-').unwrap_or(text);
        assert!(
            digits == "0" || !digits.starts_with('0'),
            "leading zero in {text}"
        );
    }
}
