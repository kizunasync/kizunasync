//! How the evaluator reads a row: an owned map, or a view of a decoded image.
//!
//! A missing column is absent, never a stored null, until a projection fills it.

use super::ast::Row;
use serde::{Serialize, Serializer};
use serde_json::Value;
use std::rc::Rc;

/// A row the evaluator reads by column name: an owned [`Row`], or a view of a
/// row its caller keeps decoded ([`crate::ImageRow`]).
pub trait Cells {
    /// The cell under `column`, or `None` when the row lacks it.
    fn cell(&self, column: &str) -> Option<&Value>;

    /// Every cell the row carries beside its column, in column-name order.
    fn entries(&self) -> impl Iterator<Item = (&str, &Value)>;

    /// The row as an owned map.
    fn into_row(self) -> Row;
}

impl Cells for Row {
    fn cell(&self, column: &str) -> Option<&Value> {
        self.get(column)
    }

    fn entries(&self) -> impl Iterator<Item = (&str, &Value)> {
        self.iter().map(|(column, cell)| (column.as_str(), cell))
    }

    fn into_row(self) -> Row {
        self
    }
}

/// One row of an answer: a row the plan matched, cut to the columns the plan
/// keeps. A column the row lacks reads as null.
#[derive(Debug, Clone)]
pub struct AnswerRow<'p, R> {
    pub(crate) row: R,
    /// The kept columns, each once and in name order, or `None` for all of them.
    pub(crate) columns: Option<Rc<[&'p str]>>,
}

static NULL: Value = Value::Null;

impl<R: Cells> Cells for AnswerRow<'_, R> {
    fn cell(&self, column: &str) -> Option<&Value> {
        match &self.columns {
            Some(columns) if !columns.contains(&column) => None,
            Some(_) => Some(self.row.cell(column).unwrap_or(&NULL)),
            None => self.row.cell(column),
        }
    }

    fn entries(&self) -> impl Iterator<Item = (&str, &Value)> {
        let whole = self.columns.is_none().then(|| self.row.entries());
        let kept = self.columns.iter().flat_map(|columns| {
            columns
                .iter()
                .map(|&column| (column, self.row.cell(column).unwrap_or(&NULL)))
        });
        whole.into_iter().flatten().chain(kept)
    }

    fn into_row(self) -> Row {
        if self.columns.is_none() {
            return self.row.into_row();
        }
        self.entries()
            .map(|(column, cell)| (column.to_owned(), cell.clone()))
            .collect()
    }
}

impl<R: Cells> Serialize for AnswerRow<'_, R> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_map(self.entries())
    }
}
