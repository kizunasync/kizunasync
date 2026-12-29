use crate::error::StoreError;
use crate::store::memory::Memory;
use kizunasync_db::Connection;

/// Takes the write lock up front rather than at the first write.
#[cfg(not(target_arch = "wasm32"))]
const BEGIN: &str = "BEGIN IMMEDIATE";
/// Turso backs an immediate transaction with a temporary database whose clock
/// panics on `wasm32-unknown-unknown`. A browser store has one connection, so
/// nothing can take the lock before its first write.
#[cfg(target_arch = "wasm32")]
const BEGIN: &str = "BEGIN";

/// A transaction that rolls back unless it is committed.
///
/// `kizunasync_db::Connection::transaction` needs `&mut Connection` while every store
/// method takes `&self`, so the scope is driven by raw statements instead. `Drop`
/// is the safety net: an early return, a `?`, or an unwind releases the guard and
/// the partial write is undone.
pub(crate) struct TransactionScope<'a> {
    conn: &'a Connection,
    memory: &'a Memory,
    committed: bool,
}

impl<'a> TransactionScope<'a> {
    /// Opens the scope with [`BEGIN`].
    ///
    /// # Errors
    ///
    /// [`StoreError::Busy`] when another connection already holds the write lock, or [`StoreError::Sqlite`] when the transaction cannot begin for another reason.
    pub(crate) fn begin(conn: &'a Connection, memory: &'a Memory) -> Result<Self, StoreError> {
        Self::start(conn, memory, BEGIN)
    }

    /// Pin a snapshot on the first read without reserving the writer.
    pub(crate) fn deferred(conn: &'a Connection, memory: &'a Memory) -> Result<Self, StoreError> {
        Self::start(conn, memory, "BEGIN")
    }

    fn start(conn: &'a Connection, memory: &'a Memory, begin: &str) -> Result<Self, StoreError> {
        conn.execute(begin, [])?;
        let scope = Self {
            conn,
            memory,
            committed: false,
        };
        memory.begin();
        Ok(scope)
    }

    /// Commits the scope and disarms the rollback in [`Drop`].
    ///
    /// # Errors
    ///
    /// [`StoreError::Sqlite`] when the commit fails, after which `Drop` still
    /// rolls the scope back.
    pub(crate) fn commit(mut self) -> Result<(), StoreError> {
        self.conn.execute("COMMIT", [])?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for TransactionScope<'_> {
    fn drop(&mut self) {
        if !self.committed {
            // A failing rollback leaves nothing to do and nothing to report from
            // `Drop`: either the connection already left the transaction (the
            // COMMIT that failed) or it is unusable, and the caller is already
            // carrying the original error.
            let _ = self.conn.execute("ROLLBACK", []);
        }
        self.memory.end(self.committed);
    }
}
