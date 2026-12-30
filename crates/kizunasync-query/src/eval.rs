use super::ast::{
    CARDINALITY_MANY, CARDINALITY_MAYBE_SINGLE, CARDINALITY_SINGLE, Filter, QueryError, QueryPlan,
    Row, TEXT_SEARCH_PHRASE, TEXT_SEARCH_WEBSEARCH,
};
use super::cells::{AnswerRow, Cells};
use super::order::{compare_numbers, sorted_window};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::{BTreeSet, HashSet};
use std::rc::Rc;

fn compare_for_range(cell: Option<&Value>, expected: &Value) -> Option<Ordering> {
    let cell = known(cell)?;
    if expected.is_null() {
        return None;
    }

    if let (Value::Number(a), Value::Number(b)) = (cell, expected) {
        return Some(compare_numbers(a, b));
    }

    let left = value_as_search_text(Some(cell)).unwrap_or_default();
    let right = value_as_search_text(Some(expected)).unwrap_or_default();
    Some(left.cmp(&right))
}

#[cfg(test)]
thread_local! {
    /// The regexes and search terms this thread built, so a test can pin one
    /// build per query.
    pub(crate) static BUILDS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn count_build() {
    BUILDS.with(|builds| builds.set(builds.get() + 1));
}

/// A `LIKE` pattern as an anchored regex. `*` spans any run exactly as `%`
/// does: `PostgREST` reads it as `%` in a `like` value, so a pattern means here
/// what supabase-js would send.
fn like_to_regex(pattern: &str, case_insensitive: bool) -> Result<Regex, QueryError> {
    #[cfg(test)]
    count_build();
    let mut source = String::from("^");
    let chars: Vec<char> = pattern.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '\\' && i + 1 < chars.len() {
            source.push_str(&regex::escape(&chars[i + 1].to_string()));
            i += 2;
            continue;
        }
        if ch == '%' || ch == '*' {
            source.push_str(".*");
            i += 1;
            continue;
        }
        if ch == '_' {
            source.push('.');
            i += 1;
            continue;
        }
        source.push_str(&regex::escape(&ch.to_string()));
        i += 1;
    }
    source.push('$');
    let mut builder = regex::RegexBuilder::new(&source);
    builder
        .case_insensitive(case_insensitive)
        .dot_matches_new_line(true);
    builder
        .build()
        .map_err(|e| QueryError::InvalidFilter(e.to_string()))
}

/// A `regexMatch` or `regexIMatch` pattern as the regex it names, unanchored as
/// Postgres `~` and `~*` are. The `regex` crate has no backreferences and no
/// lookaround, so a pattern that needs them, like one that does not parse, is
/// refused by name rather than approximated.
fn regex_for(column: &str, pattern: &str, case_insensitive: bool) -> Result<Regex, QueryError> {
    #[cfg(test)]
    count_build();
    regex::RegexBuilder::new(pattern)
        .case_insensitive(case_insensitive)
        .dot_matches_new_line(true)
        .build()
        .map_err(|_| {
            let method = if case_insensitive {
                "regexIMatch"
            } else {
                "regexMatch"
            };
            QueryError::Unsupported(format!(
                "{method}(\"{column}\", \"{pattern}\"): the pattern is invalid or uses backreferences or lookaround, which the local regex engine does not support"
            ))
        })
}

pub(crate) fn value_as_search_text(v: Option<&Value>) -> Option<Cow<'_, str>> {
    match v {
        Some(Value::String(s)) => Some(Cow::Borrowed(s)),
        Some(Value::Number(n)) => Some(Cow::Owned(number_as_text(n))),
        Some(Value::Bool(b)) => Some(Cow::Borrowed(if *b { "true" } else { "false" })),
        // Null, absent, arrays and objects are not searchable text.
        _ => None,
    }
}

/// Largest magnitude an `f64` still represents every integer below exactly.
const MAX_EXACT_INTEGRAL_F64: f64 = 9_007_199_254_740_992.0;

/// A number as the text surfaces address it: by value, so a float carrying no
/// fraction renders as the integer it equals and `like`, `search`, `textSearch`
/// and the mixed-type ordering fallback cannot tell `3` from `3.0`.
fn number_as_text(number: &serde_json::Number) -> String {
    if let Some(value) = number.as_i64() {
        return value.to_string();
    }
    if let Some(value) = number.as_u64() {
        return value.to_string();
    }
    match number.as_f64() {
        Some(0.0) => "0".to_string(),
        Some(value) if value.fract() == 0.0 && value.abs() < MAX_EXACT_INTEGRAL_F64 => {
            format!("{value:.0}")
        }
        _ => number.to_string(),
    }
}

/// Operand identity for `eq`, `neq`, `in` and the scalar case of the containment
/// filters: two numbers are the same operand when they name the same value, so an
/// integer matches the float that equals it. Everything else compares structurally.
fn json_scalar_equal(left: &Value, right: &Value) -> bool {
    if let (Value::Number(a), Value::Number(b)) = (left, right) {
        return compare_numbers(a, b).is_eq();
    }
    left == right
}

/// A JSON-looking text cell decoded for containment; any other cell as stored.
fn decode_json_cell(cell: &Value) -> Cow<'_, Value> {
    if let Value::String(s) = cell {
        let t = s.trim();
        // A brace/bracket-shaped cell that still fails to parse is not malformed
        // JSON to report: it is genuinely the literal string the row stores, so
        // containment compares it as text instead of erroring.
        if ((t.starts_with('{') && t.ends_with('}')) || (t.starts_with('[') && t.ends_with(']')))
            && let Ok(decoded) = serde_json::from_str(t)
        {
            return Cow::Owned(decoded);
        }
    }
    Cow::Borrowed(cell)
}

fn json_deep_equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| json_deep_equal(left, right))
        }
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left.iter().all(|(key, value)| {
                    right
                        .get(key)
                        .is_some_and(|other| json_deep_equal(value, other))
                })
        }
        _ => json_scalar_equal(left, right),
    }
}

fn json_contains(haystack: &Value, needle: &Value) -> bool {
    if !needle.is_object() && !needle.is_array() {
        return json_scalar_equal(haystack, needle);
    }
    if let Some(needle_arr) = needle.as_array() {
        let Some(hay_arr) = haystack.as_array() else {
            return false;
        };
        return needle_arr
            .iter()
            .all(|item| hay_arr.iter().any(|c| json_deep_equal(c, item)));
    }
    if let Some(needle_obj) = needle.as_object() {
        let Some(hay_obj) = haystack.as_object() else {
            return false;
        };
        return needle_obj.iter().all(|(k, v)| {
            if !hay_obj.contains_key(k) {
                return false;
            }
            let left = &hay_obj[k];
            if v.is_object() || v.is_array() {
                json_contains(left, v)
            } else {
                json_deep_equal(left, v)
            }
        });
    }
    false
}

/// The elements an `overlaps` operand names, or `None` for a null operand: a
/// JSON array as given, or text that parses as one.
///
/// # Errors
/// [`QueryError::Unsupported`] for any other operand. Text that opens with `[`
/// or `(` and holds a comma without parsing as a JSON array is a Postgres range
/// literal, which has no local representation.
pub(crate) fn overlap_operand<'v>(
    column: &str,
    value: &'v Value,
) -> Result<Option<Cow<'v, [Value]>>, QueryError> {
    match value {
        Value::Null => Ok(None),
        Value::Array(items) => Ok(Some(Cow::Borrowed(items.as_slice()))),
        Value::String(text) => {
            let trimmed = text.trim();
            if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(trimmed) {
                return Ok(Some(Cow::Owned(items)));
            }
            if (trimmed.starts_with('[') || trimmed.starts_with('(')) && trimmed.contains(',') {
                return Err(QueryError::Unsupported(format!(
                    "overlaps(\"{column}\", \"{text}\"): Postgres range types have no local representation"
                )));
            }
            Err(not_an_array(column, value))
        }
        Value::Bool(_) | Value::Number(_) | Value::Object(_) => Err(not_an_array(column, value)),
    }
}

fn not_an_array(column: &str, value: &Value) -> QueryError {
    QueryError::Unsupported(format!(
        "overlaps(\"{column}\", {value}): the operand must be an array"
    ))
}

/// Postgres `&&` over one cell: unknown for a null or absent cell or a null
/// operand, false for a cell that decodes to no array, and otherwise whether one
/// of its elements equals one the operand names.
fn overlap_truth(cell: Option<&Value>, operand: Option<&[Value]>) -> Truth {
    let operand = operand?;
    let cell = known(cell)?;

    Some(match decode_json_cell(cell).as_ref() {
        Value::Array(items) => items
            .iter()
            .any(|item| operand.iter().any(|named| json_deep_equal(item, named))),
        _ => false,
    })
}

/// `IS DISTINCT FROM`, with an absent column read as null: never unknown.
fn distinct_truth(cell: Option<&Value>, value: &Value) -> bool {
    let cell = cell.unwrap_or(&Value::Null);
    match (cell.is_null(), value.is_null()) {
        (true, true) => false,
        (true, false) | (false, true) => true,
        (false, false) => !json_scalar_equal(cell, value),
    }
}

/// A predicate's SQL truth value: `Some(true)`, `Some(false)`, or `None` for
/// unknown, the answer a comparison with a null or absent cell gives.
type Truth = Option<bool>;

/// The cell a comparison reads, or `None` when it is null or absent.
fn known(cell: Option<&Value>) -> Option<&Value> {
    cell.filter(|value| !value.is_null())
}

/// `test` over the cell and the operand, or unknown when either is null or
/// absent: SQL compares nothing with NULL.
fn compare_known(
    cell: Option<&Value>,
    operand: &Value,
    test: impl FnOnce(&Value, &Value) -> bool,
) -> Truth {
    let cell = known(cell)?;
    if operand.is_null() {
        return None;
    }
    Some(test(cell, operand))
}

/// SQL `IN`: true on a member, false on an empty list whatever the cell holds
/// (as `= ANY('{}')`), and otherwise unknown for a null or absent cell or when a
/// member is null.
fn membership(cell: Option<&Value>, values: &[Value]) -> Truth {
    if values.is_empty() {
        return Some(false);
    }

    let cell = known(cell)?;
    if values.iter().any(|value| json_scalar_equal(cell, value)) {
        return Some(true);
    }
    if values.iter().any(Value::is_null) {
        None
    } else {
        Some(false)
    }
}

#[derive(Debug)]
struct StringMembers<'a> {
    keys: HashSet<&'a str>,
    has_null: bool,
}

impl<'a> StringMembers<'a> {
    fn build(values: &'a [Value]) -> Option<Self> {
        if values
            .iter()
            .any(|v| !matches!(v, Value::String(_) | Value::Null))
        {
            return None;
        }
        Some(Self {
            keys: values.iter().filter_map(Value::as_str).collect(),
            has_null: values.iter().any(Value::is_null),
        })
    }

    fn contains(&self, cell: Option<&Value>) -> Truth {
        let matched = known(cell)?.as_str().is_some_and(|s| self.keys.contains(s));
        (matched || !self.has_null).then_some(matched)
    }
}

/// A `LIKE` or regex pattern over the cell's text; unknown for a null or
/// absent cell, false for a cell that has no text form (an array or an object).
fn like_truth(cell: Option<&Value>, regex: &Regex) -> Truth {
    let cell = known(cell)?;
    Some(value_as_search_text(Some(cell)).is_some_and(|text| regex.is_match(&text)))
}

/// Case-insensitive substring over the named columns, or over every string and
/// number cell. Each named column is one comparison, OR-ed together: a null or
/// absent cell among them is unknown unless another column matches.
fn search_truth(row: &impl Cells, needle: &str, columns: Option<&[String]>) -> Truth {
    if needle.is_empty() {
        return Some(true);
    }

    let has_needle = |cell: &Value| {
        value_as_search_text(Some(cell)).is_some_and(|text| text.to_lowercase().contains(needle))
    };
    let Some(columns) = columns else {
        return Some(
            row.entries()
                .map(|(_, cell)| cell)
                .filter(|cell| cell.is_string() || cell.is_number())
                .any(has_needle),
        );
    };

    let mut answer = Some(false);
    for column in columns {
        match known(row.cell(column)) {
            None => answer = None,
            Some(cell) if has_needle(cell) => return Some(true),
            Some(_) => {}
        }
    }
    answer
}

/// The terms a `textSearch` query needs in a cell, lowercased: none for a
/// blank query, the whole query for `phrase`, every quoted phrase and bare
/// token for `websearch`, and every token for `plain`.
fn search_terms(query: &str, mode: &str) -> Result<Vec<String>, QueryError> {
    let raw = query.trim();
    if raw.is_empty() {
        return Ok(Vec::new());
    }

    if mode == TEXT_SEARCH_PHRASE {
        return Ok(vec![raw.to_lowercase()]);
    }

    if mode == TEXT_SEARCH_WEBSEARCH {
        #[cfg(test)]
        count_build();
        let mut terms = Vec::new();
        let quoted =
            Regex::new("\"([^\"]+)\"").map_err(|e| QueryError::InvalidFilter(e.to_string()))?;
        let without = quoted.replace_all(raw, |caps: &regex::Captures| {
            terms.push(caps[1].to_lowercase());
            " "
        });
        terms.extend(tokens(&without));
        return Ok(terms);
    }

    Ok(tokens(raw))
}

/// The lowercased whitespace-separated tokens of `text`.
fn tokens(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split_whitespace()
        .map(str::to_string)
        .collect()
}

/// Token, phrase or web search over one text cell: unknown for a null or
/// absent cell, false for a cell with no text form, and otherwise whether the
/// cell holds every term of the query ([`search_terms`]).
fn text_search_truth(cell: Option<&Value>, terms: &[String]) -> Truth {
    let cell = known(cell)?;

    Some(value_as_search_text(Some(cell)).is_some_and(|text| {
        let haystack = text.to_lowercase();
        terms.iter().all(|term| haystack.contains(term.as_str()))
    }))
}

/// One filter, ready to evaluate: it owns whatever its kind has to build, so
/// answering for a row cannot fail.
#[derive(Debug)]
enum Node<'a> {
    /// One cell against the filter's operand.
    Compare {
        column: &'a str,
        operand: &'a Value,
        truth: fn(Option<&Value>, &Value) -> Truth,
    },
    /// An `in` list short enough to scan, or holding something other than text.
    Listed {
        column: &'a str,
        values: &'a [Value],
    },
    /// A long `in` list of texts.
    Indexed {
        column: &'a str,
        members: StringMembers<'a>,
    },
    /// `like`, `ilike`, `regexMatch` and `regexIMatch`.
    Matches {
        column: &'a str,
        regex: Regex,
    },
    /// `overlaps`; no operand when the filter's is null.
    Overlaps {
        column: &'a str,
        operand: Option<Cow<'a, [Value]>>,
    },
    /// `search`, its needle trimmed and lowercased.
    Search {
        needle: String,
        columns: Option<&'a [String]>,
    },
    /// `textSearch`, split into its terms.
    Terms {
        column: &'a str,
        terms: Vec<String>,
    },
    And(Vec<Self>),
    Or(Vec<Self>),
    Not(Box<Self>),
}

impl<'a> Node<'a> {
    fn new(filter: &'a Filter) -> Result<Self, QueryError> {
        Ok(match filter {
            Filter::Eq { column, value } => Self::compare(column, value, |cell, operand| {
                compare_known(cell, operand, json_scalar_equal)
            }),
            Filter::Neq { column, value } => Self::compare(column, value, |cell, operand| {
                compare_known(cell, operand, |cell, operand| {
                    !json_scalar_equal(cell, operand)
                })
            }),
            Filter::Gt { column, value } => Self::compare(column, value, |cell, operand| {
                compare_for_range(cell, operand).map(Ordering::is_gt)
            }),
            Filter::Gte { column, value } => Self::compare(column, value, |cell, operand| {
                compare_for_range(cell, operand).map(Ordering::is_ge)
            }),
            Filter::Lt { column, value } => Self::compare(column, value, |cell, operand| {
                compare_for_range(cell, operand).map(Ordering::is_lt)
            }),
            Filter::Lte { column, value } => Self::compare(column, value, |cell, operand| {
                compare_for_range(cell, operand).map(Ordering::is_le)
            }),
            // Never unknown: it folds an absent column into null and answers true
            // or false on every row.
            Filter::Is { column, value } => Self::compare(column, value, |cell, operand| {
                let cell = cell.unwrap_or(&Value::Null);
                Some(if operand.is_null() {
                    cell.is_null()
                } else {
                    cell == operand
                })
            }),
            Filter::IsDistinct { column, value } => {
                Self::compare(column, value, |cell, operand| {
                    Some(distinct_truth(cell, operand))
                })
            }
            Filter::Contains { column, value } => Self::compare(column, value, |cell, operand| {
                compare_known(cell, operand, |cell, operand| {
                    json_contains(&decode_json_cell(cell), operand)
                })
            }),
            Filter::ContainedBy { column, value } => {
                Self::compare(column, value, |cell, operand| {
                    compare_known(cell, operand, |cell, operand| {
                        json_contains(operand, &decode_json_cell(cell))
                    })
                })
            }
            Filter::In { column, values } => Self::listed(column, values),
            Filter::Like { column, pattern } => Self::Matches {
                column,
                regex: like_to_regex(pattern, false)?,
            },
            Filter::Ilike { column, pattern } => Self::Matches {
                column,
                regex: like_to_regex(pattern, true)?,
            },
            Filter::RegexMatch { column, pattern } => Self::Matches {
                column,
                regex: regex_for(column, pattern, false)?,
            },
            Filter::RegexIMatch { column, pattern } => Self::Matches {
                column,
                regex: regex_for(column, pattern, true)?,
            },
            Filter::Overlaps { column, value } => Self::Overlaps {
                column,
                operand: overlap_operand(column, value)?,
            },
            Filter::Search { query, columns } => Self::Search {
                needle: query.trim().to_lowercase(),
                columns: columns.as_deref(),
            },
            Filter::TextSearch {
                column,
                query,
                r#type,
            } => Self::Terms {
                column,
                terms: search_terms(query, r#type)?,
            },
            Filter::And { filters } => Self::And(Self::each(filters)?),
            Filter::Or { filters } => Self::Or(Self::each(filters)?),
            Filter::Not { filter } => Self::Not(Box::new(Self::new(filter)?)),
        })
    }

    fn each(filters: &'a [Filter]) -> Result<Vec<Self>, QueryError> {
        filters.iter().map(Self::new).collect()
    }

    const fn compare(
        column: &'a str,
        operand: &'a Value,
        truth: fn(Option<&Value>, &Value) -> Truth,
    ) -> Self {
        Self::Compare {
            column,
            operand,
            truth,
        }
    }

    fn listed(column: &'a str, values: &'a [Value]) -> Self {
        // Short lists cost less to scan than to index.
        let members = (values.len() >= 32)
            .then(|| StringMembers::build(values))
            .flatten();
        match members {
            Some(members) => Self::Indexed { column, members },
            None => Self::Listed { column, values },
        }
    }
}

/// SQL `AND` over `nodes`: false as soon as one child is false, otherwise
/// unknown when a child is unknown, and true for an empty list.
fn all_of(row: &impl Cells, nodes: &[Node<'_>]) -> Truth {
    let mut answer = Some(true);
    for node in nodes {
        match truth_of(row, node) {
            Some(false) => return Some(false),
            None => answer = None,
            Some(true) => {}
        }
    }
    answer
}

/// SQL `OR` over `nodes`: true as soon as one child is true, otherwise
/// unknown when a child is unknown, and false for an empty list.
fn any_of(row: &impl Cells, nodes: &[Node<'_>]) -> Truth {
    let mut answer = Some(false);
    for node in nodes {
        match truth_of(row, node) {
            Some(true) => return Some(true),
            None => answer = None,
            Some(false) => {}
        }
    }
    answer
}

/// The SQL truth value of one node on one row.
fn truth_of(row: &impl Cells, node: &Node<'_>) -> Truth {
    match node {
        Node::Compare {
            column,
            operand,
            truth,
        } => truth(row.cell(column), operand),
        Node::Listed { column, values } => membership(row.cell(column), values),
        Node::Indexed { column, members } => members.contains(row.cell(column)),
        Node::Matches { column, regex } => like_truth(row.cell(column), regex),
        Node::Overlaps { column, operand } => overlap_truth(row.cell(column), operand.as_deref()),
        Node::Search { needle, columns } => search_truth(row, needle, *columns),
        Node::Terms { column, terms } => text_search_truth(row.cell(column), terms),
        Node::And(nodes) => all_of(row, nodes),
        Node::Or(nodes) => any_of(row, nodes),
        Node::Not(node) => truth_of(row, node).map(|holds| !holds),
    }
}

/// A filter list ready to evaluate over many rows, combined with AND under
/// the same three-valued logic as [`matches_filter`].
///
/// Making one compiles every `like`, `ilike`, `regexMatch` and `regexIMatch`
/// pattern and splits every `textSearch` query, so answering for a row cannot
/// fail and a pattern that cannot compile is refused whatever rows follow.
/// Hold one per query.
#[derive(Debug)]
pub struct Predicate<'a> {
    nodes: Vec<Node<'a>>,
}

impl<'a> Predicate<'a> {
    /// Prepare `filters` for evaluation, building everything a row will need.
    ///
    /// # Errors
    /// [`QueryError::InvalidFilter`] when a `like`/`ilike` pattern does not
    /// compile, and [`QueryError::Unsupported`] when a `regexMatch`/`regexIMatch`
    /// pattern does not or an `overlaps` operand is not an array.
    pub fn new(filters: &'a [Filter]) -> Result<Self, QueryError> {
        Ok(Self {
            nodes: Node::each(filters)?,
        })
    }

    /// Whether `row` satisfies every filter, the answer [`matches_filters`]
    /// gives. The caller validates the filters first
    /// ([`crate::validate::validate_filters`]).
    #[must_use]
    pub fn matches(&self, row: &impl Cells) -> bool {
        all_of(row, &self.nodes) == Some(true)
    }
}

/// Whether one row satisfies one predicate: whether the predicate is true on
/// it, under SQL three-valued logic.
///
/// A comparison with a null or absent cell, or with a null operand, is unknown;
/// `not` of unknown is unknown; `and` and `or` follow the SQL truth tables; and
/// only a true predicate selects the row, so an unknown one rejects it exactly
/// like a false one. [`Filter::Is`] is never unknown, so it is how a caller
/// finds nulls.
///
/// The caller validates the tree first ([`crate::validate::validate_filters`]); this evaluates it.
/// It builds the predicate's patterns for this one row: a caller that
/// evaluates many rows holds one [`Predicate`] instead.
///
/// # Errors
/// What [`Predicate::new`] refuses, whatever `row` holds.
pub fn matches_filter(row: &Row, filter: &Filter) -> Result<bool, QueryError> {
    Ok(Predicate::new(std::slice::from_ref(filter))?.matches(row))
}

/// Whether one row satisfies every predicate of `filters`, combined with AND
/// under the same three-valued logic as [`matches_filter`]. An empty list
/// selects every row. It builds the patterns for this one row: a caller that
/// evaluates many rows holds one [`Predicate`] instead.
///
/// # Errors
/// What [`Predicate::new`] refuses, whatever `row` holds.
pub fn matches_filters(row: &Row, filters: &[Filter]) -> Result<bool, QueryError> {
    Ok(Predicate::new(filters)?.matches(row))
}

/// Evaluate one plan over `rows`: validate, filter, count when asked, sort,
/// skip the offset, limit, project, then enforce the cardinality.
///
/// Rows keep their input order until a sort key reorders them. This is the
/// oracle of every local read: a caller that hands it only the rows able to
/// decide the answer ([`crate::conjunct_keys`], [`QueryPlan::decisive_matches`])
/// gets the answer the whole table would give, except that a cardinality refusal
/// counts only the matches it was handed.
///
/// # Errors
/// [`QueryError::Unsupported`] for a construct outside the local subset or a
/// regex the local engine cannot compile, whatever `rows` holds,
/// [`QueryError::InvalidFilter`] for a `like` pattern that does not compile,
/// [`QueryError::InvalidCardinality`] for a cardinality outside the three known
/// ones, and [`QueryError::SingleCardinality`] / [`QueryError::MaybeSingleCardinality`]
/// when the row count contradicts the cardinality the caller asked for.
///
/// # Examples
///
/// ```
/// use kizunasync_query::{QueryPlan, apply_query};
/// use serde_json::{Map, json};
///
/// let mut row = Map::new();
/// row.insert("id".into(), json!("p1"));
/// let result = apply_query(vec![row], &QueryPlan::default())?;
/// assert!(matches!(result, kizunasync_query::QueryResult::Many(rows) if rows.len() == 1));
/// # Ok::<(), kizunasync_query::QueryError>(())
/// ```
pub fn apply_query(rows: Vec<Row>, plan: &QueryPlan) -> Result<QueryResult, QueryError> {
    plan.validate()?;
    Ok(evaluate(rows, plan, None)?.map(Cells::into_row))
}

/// Evaluate a plan its caller validated, as [`apply_query`] documents it.
/// `decided_by` is how many matches decide the answer
/// ([`QueryPlan::decisive_matches`]): the walk over `rows` stops there.
pub(crate) fn evaluate<R: Cells>(
    rows: impl IntoIterator<Item = R>,
    plan: &QueryPlan,
    decided_by: Option<usize>,
) -> Result<QueryResult<AnswerRow<'_, R>>, QueryError> {
    let predicate = Predicate::new(&plan.filters)?;
    let mut matches = Vec::new();
    if decided_by != Some(0) {
        for row in rows {
            if predicate.matches(&row) {
                matches.push(row);
                if decided_by == Some(matches.len()) {
                    break;
                }
            }
        }
    }
    let match_count = matches.len();

    // Validated at or above zero; a count `usize` cannot hold is past the end of
    // any result set.
    let count = |rows: i64| usize::try_from(rows).unwrap_or(usize::MAX);
    let offset = plan.offset.map_or(0, count);
    let limit = plan.limit.map_or(usize::MAX, count);
    let columns: Option<Rc<[&str]>> = plan.projection.as_ref().map(|columns| {
        let columns: BTreeSet<&str> = columns
            .iter()
            .map(|column| column.trim())
            .filter(|column| !column.is_empty())
            .collect();
        columns.into_iter().collect()
    });
    let answer = sorted_window(matches, &plan.orders, offset, limit)
        .map(|row| AnswerRow {
            row,
            columns: columns.clone(),
        })
        .collect();

    let shaped = shape_by_cardinality(answer, &plan.cardinality)?;
    if !plan.count {
        return Ok(shaped);
    }
    Ok(QueryResult::Counted {
        rows: Box::new(shaped),
        count: match_count,
    })
}

/// The rows as the cardinality names them: every row, exactly one, or at most
/// one.
fn shape_by_cardinality<R>(
    mut rows: Vec<R>,
    cardinality: &str,
) -> Result<QueryResult<R>, QueryError> {
    match cardinality {
        CARDINALITY_MANY => Ok(QueryResult::Many(rows)),
        CARDINALITY_SINGLE => {
            if rows.len() != 1 {
                return Err(QueryError::SingleCardinality(rows.len()));
            }
            Ok(QueryResult::One(rows.remove(0)))
        }
        CARDINALITY_MAYBE_SINGLE => {
            if rows.len() > 1 {
                return Err(QueryError::MaybeSingleCardinality(rows.len()));
            }
            Ok(QueryResult::Maybe(rows.pop()))
        }
        // A typo'd cardinality silently answering `many` would hand a caller that
        // asked for one row a whole table (no silent fallback).
        other => Err(QueryError::InvalidCardinality(other.to_string())),
    }
}

/// What one plan answers, shaped by its cardinality: an array for `many`, an
/// object for `single`, an object or null for `maybeSingle`. Untagged on the wire,
/// so the JSON is the bare value, and a plan that asked for `count` answers
/// `{"rows": <that value>, "count": n}`. The shapes overlap on the wire, so a
/// host decodes the answer by the plan it sent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum QueryResult<R = Row> {
    /// Every matching row, in plan order.
    Many(Vec<R>),
    /// The single matching row `single()` demanded.
    One(R),
    /// The at-most-one matching row `maybeSingle()` allowed.
    Maybe(Option<R>),
    /// The answer of a `count` plan: the shape its cardinality names, beside how
    /// many rows the filters matched before the offset and the limit. `rows` is
    /// never itself `Counted`.
    Counted {
        /// The answer the plan gives without `count`.
        rows: Box<Self>,
        /// The rows the filters matched, before the offset and the limit.
        count: usize,
    },
}

impl<R> QueryResult<R> {
    /// The same answer with `change` applied to each of its rows.
    #[must_use]
    pub fn map<T>(self, change: impl Fn(R) -> T + Copy) -> QueryResult<T> {
        match self {
            Self::Many(rows) => QueryResult::Many(rows.into_iter().map(change).collect()),
            Self::One(row) => QueryResult::One(change(row)),
            Self::Maybe(row) => QueryResult::Maybe(row.map(change)),
            Self::Counted { rows, count } => QueryResult::Counted {
                rows: Box::new(rows.map(change)),
                count,
            },
        }
    }
}
