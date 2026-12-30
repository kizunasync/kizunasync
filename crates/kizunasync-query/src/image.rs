//! One table's rows kept decoded in primary-key order, so a read after the
//! first parses no JSON and copies only the rows it answers with.
//!
//! The image holds what its caller puts in it and reaches no storage. The
//! caller keeps it in step with the rows it was built from.
//!
//! # Allocation
//!
//! A row costs one boxed slice of cells beside its key; column names are stored
//! once per table.

use super::ast::{Filter, QueryError, QueryPlan, Row};
use super::cells::{AnswerRow, Cells};
use super::eval::{Predicate, QueryResult, evaluate};
use super::order::integer;
use serde::de::{DeserializeSeed, Deserializer, MapAccess, Visitor};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt;
use std::sync::Arc;

/// A table with fewer rows is scanned: reading every row costs less than
/// keeping an index in step with the writes.
const INDEXED_FROM_ROWS: usize = 64;

/// An index answers a read only when it leaves out at least this share of the
/// table; past it, a scan in key order costs less than looking each row up.
const WORTHWHILE_SHARE: usize = 8;

/// The columns one image keeps an index for at most. Every index is updated on
/// each put and remove and holds the keys of the table again, so the count caps
/// write cost and memory.
const MAX_INDEXES: usize = 8;

/// A sync can make a coarse column selective. Wait for repeated lookups
/// after a write before paying for another scan.
const RETRY_READS: u8 = 64;

/// A cell an index can look up. Two cells share a key exactly when the
/// evaluator's `eq` calls them equal: numbers by value, text and booleans as
/// they are. A null, an array or an object has no key.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum CellKey {
    Integer(i128),
    /// The bits of a number no integer equals.
    Float(u64),
    Text(Box<str>),
    Bool(bool),
}

impl CellKey {
    fn of(value: &Value) -> Option<Self> {
        match value {
            Value::String(text) => Some(Self::Text(text.as_str().into())),
            Value::Bool(flag) => Some(Self::Bool(*flag)),
            Value::Number(number) => match integer(number) {
                Some(value) => Some(Self::Integer(value)),
                None => number.as_f64().map(|value| Self::Float(value.to_bits())),
            },
            Value::Null | Value::Array(_) | Value::Object(_) => None,
        }
    }
}

/// What an image knows about looking a column up.
#[derive(Debug)]
enum ColumnIndex {
    /// A read named the column once. The second one builds the index, so a
    /// query that never repeats costs none.
    Probed,
    /// Too few distinct cells to be worth keeping.
    Coarse { revision: u64, remaining: u8 },
    /// The keys of the rows holding each cell, in key order.
    Built(HashMap<CellKey, Vec<Arc<str>>>),
}

#[derive(Debug)]
struct ImageCells {
    cells: Box<[Option<Value>]>,
    bytes: usize,
}

/// One row of a [`TableImage`].
///
/// A column the stored row lacks is absent. [`Cells::into_row`] gives back the
/// stored cells, plus the key column when the JSON lacked it.
#[derive(Debug, Clone, Copy)]
pub struct ImageRow<'a> {
    columns: &'a Columns,
    cells: &'a [Option<Value>],
}

/// The column names of a table, and the order that sorts them.
#[derive(Debug, Default)]
struct Columns {
    names: Vec<Arc<str>>,
    sorted: Vec<usize>,
}

impl Columns {
    fn position(&self, column: &str) -> Option<usize> {
        self.names.iter().position(|name| &**name == column)
    }

    /// The position of `column`, which joins the table when it is new. `near`
    /// is where the caller expects it: rows of one table list their columns in
    /// the same order.
    fn settle(&mut self, column: &str, near: usize) -> usize {
        if self.names.get(near).is_some_and(|name| &**name == column) {
            return near;
        }
        if let Some(position) = self.position(column) {
            return position;
        }

        let position = self.names.len();
        self.names.push(column.into());
        let names = &self.names;
        // Every entry of `sorted` is a position in `names`.
        let at = self
            .sorted
            .partition_point(|&other| *names[other] < *column);
        self.sorted.insert(at, position);
        position
    }
}

impl Cells for ImageRow<'_> {
    fn cell(&self, column: &str) -> Option<&Value> {
        self.cells.get(self.columns.position(column)?)?.as_ref()
    }

    fn entries(&self) -> impl Iterator<Item = (&str, &Value)> {
        self.columns.sorted.iter().filter_map(|&position| {
            // `sorted` holds each index of `names` once, and a shorter `cells` means the row lacks later columns.
            let cell = self.cells.get(position)?.as_ref()?;
            Some((self.columns.names.get(position)?.as_ref(), cell))
        })
    }

    fn into_row(self) -> Row {
        self.entries()
            .map(|(column, cell)| (column.to_owned(), cell.clone()))
            .collect()
    }
}

/// One table's rows, decoded and in primary-key order.
#[derive(Debug, Default)]
pub struct TableImage {
    /// The column a single-column key is made of. A row that lacks it reads its
    /// own key there.
    key_column: Option<String>,
    columns: Columns,
    rows: BTreeMap<Arc<str>, ImageCells>,
    indexes: RefCell<HashMap<String, ColumnIndex>>,
    revision: u64,
    bytes: usize,
}

impl TableImage {
    /// An empty image of a table keyed by `key_column` alone, or by several
    /// columns when it is `None`.
    #[must_use]
    pub fn new(key_column: Option<&str>) -> Self {
        Self {
            key_column: key_column.map(str::to_owned),
            ..Self::default()
        }
    }

    /// The JSON text the held rows were decoded from, in bytes.
    #[must_use]
    pub const fn bytes(&self) -> usize {
        self.bytes
    }

    /// Hold the row `json` spells under `pk`, in place of any row already there.
    ///
    /// # Errors
    ///
    /// When `json` is not one JSON object. The image then holds what it held,
    /// column names included.
    pub fn put(&mut self, pk: &str, json: &str) -> Result<(), serde_json::Error> {
        let known = self.columns.names.len();
        let mut cells = match decode(&mut self.columns, json) {
            Ok(cells) => cells,
            Err(error) => {
                self.columns.names.truncate(known);
                self.columns.sorted.retain(|&position| position < known);
                return Err(error);
            }
        };

        if let Some(column) = &self.key_column {
            let position = self.columns.settle(column, 0);
            if cells.len() <= position {
                cells.resize(position + 1, None);
            }
            // `settle` returns a position inside `cells` after the resize above.
            cells[position].get_or_insert_with(|| Value::String(pk.to_owned()));
        }

        self.remove(pk);
        let pk: Arc<str> = pk.into();
        let row = ImageCells {
            cells: cells.into_boxed_slice(),
            bytes: json.len(),
        };
        for (column, index) in self.indexes.get_mut() {
            let ColumnIndex::Built(keys) = index else {
                continue;
            };
            let Some(key) = indexed_cell(&self.columns, &row, column) else {
                continue;
            };
            let held = keys.entry(key).or_default();
            if let Err(at) = held.binary_search(&pk) {
                held.insert(at, Arc::clone(&pk));
            }
        }
        self.bytes += row.bytes;
        self.rows.insert(pk, row);
        // A removal alone cannot increase the number of distinct cells.
        self.revision = self.revision.wrapping_add(1);
        Ok(())
    }

    /// Stop holding the row under `pk`, if there is one.
    pub fn remove(&mut self, pk: &str) {
        let Some(row) = self.rows.remove(pk) else {
            return;
        };
        self.bytes -= row.bytes;
        for (column, index) in self.indexes.get_mut() {
            let ColumnIndex::Built(keys) = index else {
                continue;
            };
            let Some(key) = indexed_cell(&self.columns, &row, column) else {
                continue;
            };
            let Some(held) = keys.get_mut(&key) else {
                continue;
            };
            if let Ok(at) = held.binary_search_by(|other| (**other).cmp(pk)) {
                held.remove(at);
            }
            if held.is_empty() {
                keys.remove(&key);
            }
        }
    }

    /// Answer `plan` over the held rows, as [`crate::apply_query`] answers it
    /// over the same rows in key order. `pks` narrows the read to those keys
    /// when the caller knows that no other row can match, and a row whose
    /// `hidden_by` cell is set is left out before the plan sees it.
    ///
    /// # Errors
    ///
    /// The refusals of [`crate::apply_query`].
    pub fn query<'a>(
        &'a self,
        plan: &'a QueryPlan,
        hidden_by: Option<&str>,
        pks: Option<&[String]>,
    ) -> Result<QueryResult<AnswerRow<'a, ImageRow<'a>>>, QueryError> {
        plan.validate()?;
        let decided_by = plan.decisive_matches().filter(|_| pks.is_none());
        let visible = self
            .candidates(&plan.filters, pks, decided_by.is_none())
            .map(|(_, row)| row)
            .filter(|row| !is_hidden(row, hidden_by));
        evaluate(visible, plan, decided_by)
    }

    /// The rows `filters` select, each beside its key, in key order. `hidden_by`
    /// and `pks` mean what they mean to [`Self::query`].
    ///
    /// # Errors
    ///
    /// The refusals of [`Predicate::new`].
    pub fn select(
        &self,
        filters: &[Filter],
        hidden_by: Option<&str>,
        pks: Option<&[String]>,
    ) -> Result<Vec<(String, Row)>, QueryError> {
        let predicate = Predicate::new(filters)?;
        let mut selected = Vec::new();
        for (pk, row) in self.candidates(filters, pks, true) {
            if !is_hidden(&row, hidden_by) && predicate.matches(&row) {
                selected.push((pk.to_owned(), row.into_row()));
            }
        }
        Ok(selected)
    }

    fn view<'a>(&'a self, row: &'a ImageCells) -> ImageRow<'a> {
        ImageRow {
            columns: &self.columns,
            cells: &row.cells,
        }
    }

    /// The rows that can satisfy `filters`, in key order: the ones `pks` names,
    /// the ones an indexed column names, or every row.
    fn candidates<'a>(
        &'a self,
        filters: &[Filter],
        pks: Option<&[String]>,
        retry: bool,
    ) -> Box<dyn Iterator<Item = (&'a str, ImageRow<'a>)> + 'a> {
        let named = match pks {
            Some(pks) => Some(
                pks.iter()
                    .filter_map(|pk| self.rows.get_key_value(pk.as_str()))
                    .map(|(pk, _)| Arc::clone(pk))
                    .collect(),
            ),
            None => self.indexed_keys(filters, retry),
        };
        match named {
            Some(keys) => Box::new(
                BTreeSet::into_iter(keys)
                    .filter_map(|pk| self.rows.get_key_value(&*pk))
                    .map(|(pk, row)| (&**pk, self.view(row))),
            ),
            None => Box::new(self.rows.iter().map(|(pk, row)| (&**pk, self.view(row)))),
        }
    }

    /// The keys the most selective indexed conjunct of `filters` leaves, or
    /// `None` when no index leaves out enough of the table.
    fn indexed_keys(&self, filters: &[Filter], retry: bool) -> Option<BTreeSet<Arc<str>>> {
        if self.rows.len() < INDEXED_FROM_ROWS {
            return None;
        }

        let mut probes = Vec::new();
        equality_probes(filters, &mut probes);
        let mut indexes = self.indexes.borrow_mut();
        let mut best: Option<Vec<&Vec<Arc<str>>>> = None;
        let mut best_size = self.rows.len() / WORTHWHILE_SHARE;
        let mut seen = HashSet::new();
        for (column, _) in &probes {
            // Several conjuncts can name the same column in one read.
            if probes.len() == 1 || seen.insert(*column) {
                self.probe(&mut indexes, column, retry);
            }
        }
        for (column, operands) in probes {
            let Some(ColumnIndex::Built(keys)) = indexes.get(column) else {
                continue;
            };
            let held: Vec<_> = operands
                .iter()
                .filter_map(|operand| keys.get(&CellKey::of(operand)?))
                .collect();
            let size = held.iter().map(|keys| keys.len()).sum();
            if size <= best_size {
                best_size = size;
                best = Some(held);
            }
        }
        best.map(|held| held.into_iter().flatten().cloned().collect())
    }

    /// Note a read that looks `column` up, building its index on the second one.
    fn probe(&self, indexes: &mut HashMap<String, ColumnIndex>, column: &str, retry: bool) {
        match indexes.get_mut(column) {
            Some(index) => {
                match index {
                    ColumnIndex::Built(_) => return,
                    ColumnIndex::Coarse {
                        revision,
                        remaining,
                    } => {
                        if !retry || *revision == self.revision {
                            return;
                        }
                        *remaining -= 1;
                        if *remaining > 0 {
                            return;
                        }
                    }
                    ColumnIndex::Probed => {}
                }
                *index = self.build_index(column);
            }
            None if self.columns.position(column).is_some() => {
                // One-off and coarse probes must not reserve the last slot indefinitely.
                if indexes.len() == MAX_INDEXES {
                    let _ = indexes
                        .extract_if(|_, index| !matches!(index, ColumnIndex::Built(_)))
                        .next();
                }
                if indexes.len() < MAX_INDEXES {
                    indexes.insert(column.to_owned(), ColumnIndex::Probed);
                }
            }
            None => {}
        }
    }

    fn build_index(&self, column: &str) -> ColumnIndex {
        let mut keys: HashMap<CellKey, Vec<Arc<str>>> = HashMap::new();
        for (pk, row) in &self.rows {
            if let Some(key) = indexed_cell(&self.columns, row, column) {
                keys.entry(key).or_default().push(Arc::clone(pk));
            }
        }
        if keys.len() < WORTHWHILE_SHARE {
            return ColumnIndex::Coarse {
                revision: self.revision,
                remaining: RETRY_READS,
            };
        }
        ColumnIndex::Built(keys)
    }
}

/// Whether the row's soft-delete column marks it deleted: an absent cell and a
/// null one both leave it live.
pub(crate) fn is_hidden(row: &impl Cells, hidden_by: Option<&str>) -> bool {
    hidden_by.is_some_and(|column| row.cell(column).is_some_and(|cell| !cell.is_null()))
}

fn indexed_cell(columns: &Columns, row: &ImageCells, column: &str) -> Option<CellKey> {
    CellKey::of(row.cells.get(columns.position(column)?)?.as_ref()?)
}

/// Decode one JSON object into the cells of `columns`.
fn decode(columns: &mut Columns, json: &str) -> Result<Vec<Option<Value>>, serde_json::Error> {
    let mut deserializer = serde_json::Deserializer::from_str(json);
    let cells = CellsSeed { columns }.deserialize(&mut deserializer)?;
    deserializer.end()?;
    Ok(cells)
}

/// The `eq` and `in` filters every matching row satisfies: the ones in the list
/// and inside an `and` of it, at any depth. An operand that is an array or an
/// object has no [`CellKey`], so a filter naming one is left to the scan.
fn equality_probes<'a>(filters: &'a [Filter], probes: &mut Vec<(&'a str, &'a [Value])>) {
    for filter in filters {
        let (column, operands) = match filter {
            Filter::Eq { column, value } => (column, std::slice::from_ref(value)),
            Filter::In { column, values } => (column, values.as_slice()),
            Filter::And { filters } => {
                equality_probes(filters, probes);
                continue;
            }
            Filter::Neq { .. }
            | Filter::Gt { .. }
            | Filter::Gte { .. }
            | Filter::Lt { .. }
            | Filter::Lte { .. }
            | Filter::Like { .. }
            | Filter::Ilike { .. }
            | Filter::RegexMatch { .. }
            | Filter::RegexIMatch { .. }
            | Filter::Is { .. }
            | Filter::IsDistinct { .. }
            | Filter::Contains { .. }
            | Filter::ContainedBy { .. }
            | Filter::Overlaps { .. }
            | Filter::Or { .. }
            | Filter::Not { .. }
            | Filter::Search { .. }
            | Filter::TextSearch { .. } => continue,
        };
        if operands
            .iter()
            .all(|operand| !operand.is_array() && !operand.is_object())
        {
            probes.push((column, operands));
        }
    }
}

/// Decodes one JSON object straight into the cells of a table's columns.
struct CellsSeed<'a> {
    columns: &'a mut Columns,
}

impl<'de> DeserializeSeed<'de> for CellsSeed<'_> {
    type Value = Vec<Option<Value>>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for CellsSeed<'_> {
    type Value = Vec<Option<Value>>;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a row as a JSON object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut entries: A) -> Result<Self::Value, A::Error> {
        let mut cells = vec![None; self.columns.names.len()];
        let mut near = 0;
        while let Some(position) = entries.next_key_seed(ColumnSeed {
            columns: self.columns,
            near,
        })? {
            if cells.len() <= position {
                cells.resize(position + 1, None);
            }
            // The resize above makes `position` a valid index.
            cells[position] = Some(entries.next_value()?);
            near = position + 1;
        }
        Ok(cells)
    }
}

/// Resolves a column name to its position without keeping the text.
struct ColumnSeed<'a> {
    columns: &'a mut Columns,
    near: usize,
}

impl<'de> DeserializeSeed<'de> for ColumnSeed<'_> {
    type Value = usize;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<usize, D::Error> {
        deserializer.deserialize_str(self)
    }
}

impl Visitor<'_> for ColumnSeed<'_> {
    type Value = usize;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a column name")
    }

    fn visit_str<E>(self, column: &str) -> Result<usize, E> {
        Ok(self.columns.settle(column, self.near))
    }
}

#[cfg(test)]
mod tests {
    // Test assertions: an unwrap, expect, or panic here reports a broken test,
    // not a runtime fault.
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::{ColumnIndex, TableImage};
    use crate::ast::{Filter, QueryPlan, Row};
    use crate::eval::apply_query;
    use serde_json::{Value, json};

    #[test]
    fn a_refused_put_keeps_the_column_names() {
        let mut image = TableImage::new(Some("id"));
        image.put("p1", r#"{"id":"p1","title":"Alpha"}"#).unwrap();
        let names = image.columns.names.clone();
        let sorted = image.columns.sorted.clone();
        assert!(image.put("p2", r#"{"ghost":1"#).is_err());
        assert_eq!(image.columns.names, names);
        assert_eq!(image.columns.sorted, sorted);
        assert!(image.put("p2", "[1]").is_err());
        assert_eq!(image.columns.names, names);
        assert_eq!(image.columns.sorted, sorted);
        assert!(image.put("p2", r#"{"ghost":1} x"#).is_err());
        assert_eq!(image.columns.names, names);
        assert_eq!(image.columns.sorted, sorted);
    }

    #[test]
    fn a_built_index_stays_in_step_with_put_and_remove() {
        let mut image = TableImage::new(Some("id"));
        for i in 0..100 {
            image
                .put(&format!("r{i}"), &format!(r#"{{"id":"r{i}","a":{i}}}"#))
                .unwrap();
        }
        let plan = QueryPlan {
            filters: vec![Filter::Eq {
                column: "a".into(),
                value: json!(1),
            }],
            ..QueryPlan::default()
        };
        let _ = image.query(&plan, None, None).unwrap();
        let _ = image.query(&plan, None, None).unwrap();
        image.put("r1", r#"{"id":"r1","a":200}"#).unwrap();
        image.remove("r2");
        image.put("r2", r#"{"id":"r2","a":201}"#).unwrap();
        let rebuilt = match image.build_index("a") {
            ColumnIndex::Built(keys) => keys,
            other => panic!("expected a built index, got {other:?}"),
        };
        let held = match image.indexes.borrow().get("a") {
            Some(ColumnIndex::Built(keys)) => keys.clone(),
            other => panic!("expected a built index, got {other:?}"),
        };
        assert_eq!(held, rebuilt);
    }

    proptest::proptest! {
        #![proptest_config(proptest::test_runner::Config::with_cases(24))]

        #[test]
        fn selective_lookups_survive_one_off_and_coarse_probes(
            repeat in proptest::collection::vec(proptest::bool::ANY, super::MAX_INDEXES..=2 * super::MAX_INDEXES),
            needle in 0..super::INDEXED_FROM_ROWS,
        ) {
            let mut image = TableImage::new(Some("id"));
            for i in 0..super::INDEXED_FROM_ROWS {
                let mut row = json!({"a": i, "b": i});
                for k in 0..repeat.len() {
                    row[format!("flag{k}")] = json!(i % 2 == 0);
                }
                image.put(&format!("r{i}"), &row.to_string()).unwrap();
            }
            let lookup = |column: &str, value: Value| {
                image.indexed_keys(&[Filter::Eq { column: column.into(), value }], true)
            };
            let _ = lookup("a", json!(needle));
            let first = lookup("a", json!(needle)).unwrap();
            for (k, twice) in repeat.into_iter().enumerate() {
                let flag = format!("flag{k}");
                let _ = lookup(&flag, json!(true));
                if twice {
                    let _ = lookup(&flag, json!(false));
                }
            }
            let _ = lookup("b", json!(needle));
            proptest::prop_assert_eq!(lookup("b", json!(needle)), Some(first.clone()));
            proptest::prop_assert_eq!(lookup("a", json!(needle)), Some(first));
            proptest::prop_assert!(image.indexes.borrow().len() <= super::MAX_INDEXES);
        }

        #[test]
        fn a_changed_coarse_column_retries_only_on_unbounded_reads(
            needle in 1..super::WORTHWHILE_SHARE,
            limited in 1..=2 * super::RETRY_READS,
            duplicates in 1..=8_usize,
            writes in proptest::collection::vec(proptest::bool::ANY, usize::from(super::RETRY_READS - 1)),
        ) {
            let mut image = TableImage::new(Some("id"));
            for i in 0..super::INDEXED_FROM_ROWS {
                image.put(&format!("r{i}"), r#"{"a":0}"#).unwrap();
            }
            let condition = Filter::Eq { column: "a".into(), value: json!(needle) };
            let plan = QueryPlan {
                filters: vec![Filter::And { filters: vec![condition; duplicates] }],
                limit: Some(1),
                ..QueryPlan::default()
            };
            for _ in 0..=super::RETRY_READS {
                proptest::prop_assert!(image.indexed_keys(&plan.filters, true).is_none());
            }
            for i in 1..super::WORTHWHILE_SHARE {
                image.put(&format!("r{i}"), &json!({"a": i}).to_string()).unwrap();
            }
            for _ in 0..limited {
                let _ = image.query(&plan, None, None).unwrap();
            }
            for write in writes {
                if write {
                    image.put("r0", r#"{"a":0}"#).unwrap();
                }
                proptest::prop_assert!(image.indexed_keys(&plan.filters, true).is_none());
            }
            let keys = image.indexed_keys(&plan.filters, true).unwrap();
            let pk = format!("r{needle}");
            proptest::prop_assert_eq!(keys.len(), 1);
            proptest::prop_assert!(keys.contains(pk.as_str()));
        }
    }

    #[test]
    fn an_indexed_lookup_finds_the_numbers_a_scan_finds() {
        let special = [
            json!(-0.0),
            json!(0),
            json!("0"),
            json!(9_007_199_254_740_992_i64),
            json!(9_007_199_254_740_992.0_f64),
            json!(9_007_199_254_740_993_i64),
            json!("9007199254740993"),
            json!(9_223_372_036_854_775_808_u64),
            json!(9_223_372_036_854_775_808.0_f64),
            json!(1e30),
            json!(1.5),
        ];
        let mut image = TableImage::new(Some("id"));
        let mut rows = Vec::new();
        for i in 0..220 {
            let cell = special
                .get(i % 22)
                .cloned()
                .unwrap_or_else(|| json!(1000 + i));
            let pk = format!("r{i:03}");
            let text = format!(r#"{{"id":"{pk}","a":{cell}}}"#);
            image.put(&pk, &text).unwrap();
            rows.push(serde_json::from_str::<Row>(&text).unwrap());
        }

        for value in &special {
            let column = String::from("a");
            let filters: [Filter; 2] = [
                Filter::Eq {
                    column: column.clone(),
                    value: value.clone(),
                },
                Filter::In {
                    column,
                    values: vec![Value::clone(value)],
                },
            ];
            for filter in filters {
                let plan = QueryPlan {
                    filters: vec![filter],
                    ..QueryPlan::default()
                };
                let scanned =
                    serde_json::to_string(&apply_query(rows.clone(), &plan).unwrap()).unwrap();
                for _ in 0..3 {
                    let answer = image.query(&plan, None, None).unwrap();
                    assert_eq!(serde_json::to_string(&answer).unwrap(), scanned, "{plan:?}");
                }
                assert!(
                    image.indexed_keys(&plan.filters, true).is_some(),
                    "{plan:?}"
                );
            }
        }
    }
}
