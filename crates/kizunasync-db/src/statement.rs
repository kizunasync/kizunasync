//! Prepared statements, the rows they lend, and the cache of their compiled programs.

use crate::{Connection, Error, Params, Result, Row, Value};
use std::{collections::HashMap, marker::PhantomData, num::NonZero, sync::Arc};
use turso_core::{PreparedProgram, Program, QueryMode, Statement as CoreStatement};

// MARK: - Statement

/// A prepared Turso statement.
pub struct Statement<'connection> {
    statement: CoreStatement,
    _owner: PhantomData<&'connection Connection>,
}

impl Statement<'_> {
    pub(crate) fn new(statement: CoreStatement) -> Self {
        Self {
            statement,
            _owner: PhantomData,
        }
    }

    /// Execute a prepared statement.
    ///
    /// # Errors
    /// Returns parameter or database errors, and refuses a statement that returns a row.
    pub fn execute(&mut self, params: impl Params) -> Result<usize> {
        self.bind(params.values()?)?;
        if step(&mut self.statement)?.is_some() {
            return Err(Error::Value("unexpected row during execution".into()));
        }
        usize::try_from(self.statement.n_change())
            .map_err(|_| Error::Value("affected-row count exceeds usize".into()))
    }

    /// Start a query over a prepared statement.
    ///
    /// # Errors
    /// Returns parameter or database errors.
    pub fn query(&mut self, params: impl Params) -> Result<Rows<'_>> {
        self.bind(params.values()?)?;
        Ok(Rows {
            statement: &mut self.statement,
        })
    }

    /// Decode the first query row.
    ///
    /// # Errors
    /// Returns database, conversion or no-row errors.
    pub fn query_row<T>(
        &mut self,
        params: impl Params,
        decode: impl FnOnce(&Row<'_>) -> Result<T>,
    ) -> Result<T> {
        let mut rows = self.query(params)?;
        let row = rows.next()?.ok_or(Error::QueryReturnedNoRows)?;
        decode(&row)
    }

    /// Decode each query row as an iterator.
    ///
    /// # Errors
    /// Returns parameter or query-start errors.
    pub fn query_map<T, F: FnMut(&Row<'_>) -> Result<T>>(
        &mut self,
        params: impl Params,
        decode: F,
    ) -> Result<MappedRows<'_, T, F>> {
        Ok(MappedRows {
            rows: self.query(params)?,
            decode,
            marker: PhantomData,
        })
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn column_names(&self) -> Vec<String> {
        (0..self.statement.num_columns())
            .map(|index| self.statement.get_column_name(index).into_owned())
            .collect()
    }

    fn bind(&mut self, values: Vec<Value>) -> Result<()> {
        self.statement.reset()?;
        self.statement.clear_bindings();
        for (position, value) in values.into_iter().enumerate() {
            let slot = NonZero::<usize>::MIN.saturating_add(position);
            if !self.statement.parameters().has_slot(slot) {
                return Err(Error::Value(format!("bind index {slot} is out of bounds")));
            }
            self.statement.bind_at(slot, value.into())?;
        }
        Ok(())
    }
}

fn step(statement: &mut CoreStatement) -> Result<Option<&turso_core::Row>> {
    Ok(statement.run_one_step_blocking(|| Ok(()), || Ok(()))?)
}

// MARK: - Rows

/// A streaming result set that lends one row at a time.
pub struct Rows<'statement> {
    statement: &'statement mut CoreStatement,
}
impl Rows<'_> {
    /// Advance to the next row.
    ///
    /// # Errors
    /// Returns a database error.
    #[expect(
        clippy::should_implement_trait,
        reason = "a row borrows the cursor, which Iterator::next cannot express"
    )]
    pub fn next(&mut self) -> Result<Option<Row<'_>>> {
        Ok(step(self.statement)?.map(Row::new))
    }
}

/// Iterator applying a caller's decoder to each result row.
pub struct MappedRows<'statement, T, F> {
    rows: Rows<'statement>,
    decode: F,
    marker: PhantomData<T>,
}
impl<T, F: FnMut(&Row<'_>) -> Result<T>> Iterator for MappedRows<'_, T, F> {
    type Item = Result<T>;
    fn next(&mut self) -> Option<Self::Item> {
        match self.rows.next() {
            Ok(Some(row)) => Some((self.decode)(&row)),
            Ok(None) => None,
            Err(error) => Some(Err(error)),
        }
    }
}

// MARK: - Cache

const CACHED_STATEMENTS: usize = 256;

struct Cached {
    program: Arc<PreparedProgram>,
    mode: QueryMode,
    used: u64,
}

/// Compiled programs by SQL text, the least recently used one leaving first.
#[derive(Default)]
pub(crate) struct Cache {
    statements: HashMap<String, Cached>,
    tick: u64,
}

impl Cache {
    pub(crate) fn prepare(
        &mut self,
        connection: &Arc<turso_core::Connection>,
        sql: &str,
    ) -> Result<CoreStatement> {
        self.tick += 1;
        if let Some(cached) = self.statements.get_mut(sql)
            && cached.program.is_compatible_with(connection)
        {
            cached.used = self.tick;
            let program =
                Program::from_prepared(Arc::clone(&cached.program), Arc::clone(connection));
            let pager = connection.get_pager();
            return Ok(CoreStatement::new(program, pager, cached.mode, 0));
        }
        let statement = connection.prepare(sql)?;
        if self.statements.len() == CACHED_STATEMENTS && !self.statements.contains_key(sql) {
            self.drop_oldest();
        }
        self.statements.insert(
            sql.to_owned(),
            Cached {
                program: Arc::clone(statement.get_program().prepared()),
                mode: statement.get_query_mode(),
                used: self.tick,
            },
        );
        Ok(statement)
    }

    fn drop_oldest(&mut self) {
        let oldest = self
            .statements
            .iter()
            .min_by_key(|(_, cached)| cached.used)
            .map(|(sql, _)| sql.clone());
        if let Some(sql) = oldest {
            self.statements.remove(&sql);
        }
    }
}

// Test assertions: an unwrap, expect, or panic here reports a broken test, not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::CACHED_STATEMENTS;
    use crate::Connection;
    use proptest::prelude::*;
    use std::collections::BTreeSet;

    const TEXTS: usize = 300;

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(32))]

        #[test]
        fn the_cache_keeps_the_most_recently_used_statements(
            drawn in proptest::collection::vec(0..TEXTS, 1..1200),
        ) {
            let connection = Connection::open_in_memory().unwrap();
            let mut model: Vec<String> = Vec::new();
            for number in drawn {
                let sql = format!("SELECT {number}");
                connection.prepare(&sql).unwrap();
                model.retain(|used| *used != sql);
                model.push(sql);
                if model.len() > CACHED_STATEMENTS {
                    model.remove(0);
                }

                let cache = connection.cache.borrow();
                prop_assert!(cache.statements.len() <= CACHED_STATEMENTS);
                prop_assert_eq!(
                    cache.statements.keys().collect::<BTreeSet<_>>(),
                    model.iter().collect::<BTreeSet<_>>()
                );
            }
        }
    }
}
