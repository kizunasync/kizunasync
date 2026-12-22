use super::ast::{
    Filter, QueryError, QueryPlan, TEXT_SEARCH_PHRASE, TEXT_SEARCH_PLAIN, TEXT_SEARCH_WEBSEARCH,
};
use super::eval::overlap_operand;

/// Refuse every construct outside the local subset in `filters`, including the
/// children of `and`, `or` and `not`.
///
/// Read before any row is: the engine's filter-targeted writes run this on the
/// request they were handed, so a write refuses every construct a read refuses,
/// with the same code. A write refuses more: the engine also turns down a node
/// that names no rows (an empty `and` or `or`, a blank search pattern), which a
/// read evaluates as [`Filter`] documents. A pattern is not compiled here;
/// [`Predicate::new`](crate::Predicate::new) refuses one that cannot be.
///
/// # Errors
/// [`QueryError::Unsupported`] naming the construct: a `textSearch` type outside
/// `plain`, `phrase` and `websearch`, an `is` operand that is not JSON null,
/// `true` or `false`, an `overlaps` operand that is not an array, or a column
/// name that is a JSON path.
pub fn validate_filters(filters: &[Filter]) -> Result<(), QueryError> {
    for filter in filters {
        validate_filter(filter)?;
    }
    Ok(())
}

/// A column name that contains `->` is a JSON path, which a local read cannot follow.
fn refuse_json_path(column: &str, place: &str) -> Result<(), QueryError> {
    if column.contains("->") {
        return Err(QueryError::Unsupported(format!(
            "\"{column}\": JSON paths are not supported in a local {place}; filter on a column of the table"
        )));
    }
    Ok(())
}

fn validate_filter(filter: &Filter) -> Result<(), QueryError> {
    match filter {
        Filter::TextSearch { column, r#type, .. } => {
            refuse_json_path(column, "filter")?;
            let mode = r#type.as_str();
            if matches!(
                mode,
                TEXT_SEARCH_PLAIN | TEXT_SEARCH_PHRASE | TEXT_SEARCH_WEBSEARCH
            ) {
                return Ok(());
            }
            Err(QueryError::Unsupported(format!(
                "textSearch(\"{column}\", type: \"{mode}\"): type must be plain, phrase, or websearch"
            )))
        }
        Filter::Is { column, value } => {
            refuse_json_path(column, "filter")?;
            if value.is_null() || value.is_boolean() {
                return Ok(());
            }
            Err(QueryError::Unsupported(
                "is(): operand must be null, true, or false".to_string(),
            ))
        }
        Filter::Overlaps { column, value } => {
            refuse_json_path(column, "filter")?;
            overlap_operand(column, value).map(|_| ())
        }
        Filter::And { filters } | Filter::Or { filters } => validate_filters(filters),
        Filter::Not { filter } => validate_filter(filter),
        Filter::Search { columns, .. } => {
            if let Some(columns) = columns {
                for column in columns {
                    refuse_json_path(column, "filter")?;
                }
            }
            Ok(())
        }
        Filter::Eq { column, .. }
        | Filter::Neq { column, .. }
        | Filter::Gt { column, .. }
        | Filter::Gte { column, .. }
        | Filter::Lt { column, .. }
        | Filter::Lte { column, .. }
        | Filter::Like { column, .. }
        | Filter::Ilike { column, .. }
        | Filter::RegexMatch { column, .. }
        | Filter::RegexIMatch { column, .. }
        | Filter::IsDistinct { column, .. }
        | Filter::In { column, .. }
        | Filter::Contains { column, .. }
        | Filter::ContainedBy { column, .. } => refuse_json_path(column, "filter"),
    }
}

impl QueryPlan {
    /// Refuse every construct outside the local subset before a single row is read.
    ///
    /// [`crate::eval::apply_query`] runs this itself; a caller that evaluates a plan piecemeal
    /// runs it first, so an unsupported plan never half-answers.
    ///
    /// # Errors
    /// [`QueryError::Unsupported`] naming the construct: a projection entry that
    /// carries `(` or `:` (a relational embed or a rename), a column name that
    /// is a JSON path, a limit or an offset below zero, or whatever
    /// [`validate_filters`] refuses.
    pub fn validate(&self) -> Result<(), QueryError> {
        validate_filters(&self.filters)?;
        for order in &self.orders {
            refuse_json_path(&order.column, "sort")?;
        }
        if let Some(limit) = self.limit
            && limit < 0
        {
            return Err(QueryError::Unsupported(format!(
                "limit({limit}): a limit below zero is not supported locally"
            )));
        }
        if let Some(offset) = self.offset
            && offset < 0
        {
            return Err(QueryError::Unsupported(format!(
                "offset({offset}): an offset below zero is not supported locally"
            )));
        }
        if let Some(projection) = &self.projection {
            for entry in projection {
                let entry = entry.trim();
                if entry.contains('(') {
                    return Err(QueryError::Unsupported(format!(
                        "select(\"{entry}\"): relational embeds are not supported locally; the local store holds each synced table without foreign-key joins, so read related rows with a second query"
                    )));
                }
                if entry.contains(':') {
                    return Err(QueryError::Unsupported(format!(
                        "select(\"{entry}\"): renames are not supported locally"
                    )));
                }
                refuse_json_path(entry, "projection")?;
            }
        }
        Ok(())
    }
}
