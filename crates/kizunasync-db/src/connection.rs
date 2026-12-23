//! One connection to the engine, with its statement cache and the storage it holds open.

#[cfg(target_arch = "wasm32")]
use crate::browser;
#[cfg(not(target_arch = "wasm32"))]
use crate::{Error, migration};
use crate::{Params, Result, Row, Statement, statement::Cache};
use std::{cell::RefCell, sync::Arc};
use turso_core::{IO, OpenOptions, SqliteDialect};

fn connect(
    io: Arc<dyn IO>,
    path: &str,
) -> Result<(Arc<turso_core::Connection>, Arc<turso_core::Database>)> {
    let options = OpenOptions::new(Arc::new(SqliteDialect));
    let database = turso_core::Database::open(io, path, options)?;
    Ok((database.connect()?, database))
}

/// One Turso connection and the database that owns it. A store transaction spans several statements and must have one owner: the statement cache keeps the connection `Send` and not `Sync`.
pub struct Connection {
    conn: Arc<turso_core::Connection>,
    pub(crate) cache: RefCell<Cache>,
    _database: Arc<turso_core::Database>,
    #[cfg(not(target_arch = "wasm32"))]
    migration: Option<migration::Migration>,
    #[cfg(target_arch = "wasm32")]
    lease: browser::Lease,
}

impl Connection {
    /// Open an in-memory database.
    ///
    /// # Errors
    /// Returns a Turso initialization error.
    pub fn open_in_memory() -> Result<Self> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            Self::open_without_migration(":memory:")
        }
        #[cfg(target_arch = "wasm32")]
        {
            let lease = browser::Lease::memory();
            let io = Arc::new(browser::BrowserIo::new(lease.id()));
            let (conn, database) = connect(io, "database")?;
            Ok(Self {
                conn,
                cache: RefCell::default(),
                _database: database,
                lease,
            })
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn open_without_migration(path: &str) -> Result<Self> {
        let io: Arc<dyn IO> = if path == ":memory:" {
            Arc::new(turso_core::MemoryIO::new())
        } else {
            Arc::new(turso_core::PlatformIO::new()?)
        };
        let (conn, database) = connect(io, path)?;
        // A write transaction otherwise makes a folder in the system's temp directory, which a killed process leaves behind.
        conn.set_temp_store(turso_core::TempStore::Memory);
        Ok(Self {
            conn,
            cache: RefCell::default(),
            _database: database,
            migration: None,
        })
    }

    /// Open a native database, preserving a pre-Turso snapshot before writes.
    ///
    /// # Errors
    /// Returns storage, exclusive-migration-lock or Turso errors.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn open(path: impl AsRef<std::path::Path>) -> Result<Self> {
        let path = path.as_ref();
        if path == std::path::Path::new(":memory:") {
            return Self::open_in_memory();
        }
        let text = path
            .to_str()
            .ok_or_else(|| Error::Value("database path is not UTF-8".into()))?;
        let migration = migration::Migration::prepare(path)?;
        let mut connection = Self::open_without_migration(text)?;
        connection.migration = Some(migration);
        Ok(connection)
    }

    /// Open persistent worker storage without shared WebAssembly memory.
    ///
    /// # Errors
    /// Returns browser access/locking errors or a Turso open error.
    #[cfg(target_arch = "wasm32")]
    pub async fn open_browser(
        name: &str,
        directory: &str,
        legacy_idb: &str,
    ) -> Result<(Self, u32)> {
        Self::open_browser_with(name, directory, legacy_idb, None).await
    }

    /// Open storage with an optional backend from the app's replica inventory.
    ///
    /// # Errors
    /// Refuses a missing or conflicting replica before granting the engine a handle.
    #[cfg(target_arch = "wasm32")]
    pub async fn open_browser_with(
        name: &str,
        directory: &str,
        legacy_idb: &str,
        existing: Option<browser::ExistingStorage>,
    ) -> Result<(Self, u32)> {
        let (lease, kind) = browser::Lease::open(name, directory, legacy_idb, existing).await?;
        let io = Arc::new(browser::BrowserIo::new(lease.id()));
        let (conn, database) = connect(io, "database")?;
        Ok((
            Self {
                conn,
                cache: RefCell::default(),
                _database: database,
                lease,
            },
            kind,
        ))
    }

    /// Worker-local storage lease for this connection.
    #[cfg(target_arch = "wasm32")]
    #[must_use]
    pub const fn browser_lease_id(&self) -> u32 {
        self.lease.id()
    }

    /// Record successful schema initialization after a native migration.
    ///
    /// # Errors
    /// Returns an error if the readiness marker cannot be persisted.
    pub fn finish_migration(&self) -> Result<()> {
        #[cfg(not(target_arch = "wasm32"))]
        let verify = self
            .migration
            .as_ref()
            .is_some_and(migration::Migration::needs_verification);
        #[cfg(target_arch = "wasm32")]
        let verify = self.lease.needs_verification();
        if verify {
            self.check_integrity()?;
        }
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(migration) = &self.migration {
            migration.finish()?;
        }
        #[cfg(target_arch = "wasm32")]
        self.lease.mark_ready()?;
        Ok(())
    }

    /// Delete the copy of the database that the upgrade from the `SQLite` store made beside it.
    ///
    /// # Errors
    /// Returns an error if the readiness marker is invalid or a copy cannot be deleted.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn discard_pre_upgrade_copy(&self) -> Result<()> {
        self.migration
            .as_ref()
            .map_or(Ok(()), migration::Migration::discard_snapshot)
    }

    /// Delete the browser store this database was imported from, once the placement records name the replica.
    ///
    /// # Errors
    /// Returns an error if the replica cannot be flushed or the older store cannot be deleted.
    #[cfg(target_arch = "wasm32")]
    pub async fn discard_pre_upgrade_copy(&self) -> Result<()> {
        self.lease.discard_imported().await
    }

    fn check_integrity(&self) -> Result<()> {
        let mut statement = self.prepare("PRAGMA integrity_check")?;
        let mut rows = statement.query([])?;
        let mut checked = false;
        while let Some(row) = rows.next()? {
            let result: String = row.get(0)?;
            if result != "ok" {
                return Err(crate::Error::Value(format!(
                    "database integrity check failed: {result}"
                )));
            }
            checked = true;
        }
        if !checked {
            return Err(crate::Error::Value(
                "database integrity check returned no result".into(),
            ));
        }
        Ok(())
    }

    /// Execute one statement and return its affected-row count.
    ///
    /// # Errors
    /// Returns binding or database errors.
    pub fn execute(&self, sql: &str, params: impl Params) -> Result<usize> {
        let result = self.prepare(sql)?.execute(params);
        // The engine reuses the schema cookie of a rolled-back schema change, so a program compiled inside that transaction could pass for a current one.
        if sql == "ROLLBACK" {
            self.cache.take();
        }
        result
    }

    /// Execute a batch of SQL statements.
    ///
    /// # Errors
    /// Returns the first database error.
    pub fn execute_batch(&self, mut sql: &str) -> Result<()> {
        while let Some((statement, end)) = self.conn.consume_stmt(sql)? {
            Statement::new(statement).execute([])?;
            sql = &sql[end..];
        }
        Ok(())
    }

    /// Prepare a statement. The cache keeps the 256 most recently used statements.
    ///
    /// # Errors
    /// Returns a SQL preparation error.
    pub fn prepare(&self, sql: &str) -> Result<Statement<'_>> {
        Ok(Statement::new(
            self.cache.borrow_mut().prepare(&self.conn, sql)?,
        ))
    }

    /// Decode the first row of a query.
    ///
    /// # Errors
    /// Returns a database, conversion or no-row error.
    pub fn query_row<T>(
        &self,
        sql: &str,
        params: impl Params,
        decode: impl FnOnce(&Row<'_>) -> Result<T>,
    ) -> Result<T> {
        self.prepare(sql)?.query_row(params, decode)
    }

    /// Whether this connection has no active transaction.
    ///
    /// # Errors
    /// Returns a connection-state error.
    pub fn is_autocommit(&self) -> Result<bool> {
        Ok(self.conn.get_auto_commit())
    }
}
