//! The failures of a local database operation, and how the engine's own are read.

use turso_core::{CompletionError, LimboError};

/// A database or value-conversion failure.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// Another client or an open transaction holds the database; the same call may succeed later.
    #[error("{0}")]
    Busy(String),
    /// Turso could not complete an operation.
    #[error("{0}")]
    Turso(String),
    /// No row matched a query expecting one result.
    #[error("query returned no rows")]
    QueryReturnedNoRows,
    /// A parameter or result has the wrong type or range.
    #[error("database value: {0}")]
    Value(String),
    /// A filesystem operation failed.
    #[error(transparent)]
    Io(#[from] std::io::Error),
    /// A browser storage operation failed.
    #[error("browser storage: {0}")]
    Browser(String),
}

impl From<LimboError> for Error {
    fn from(error: LimboError) -> Self {
        match error {
            LimboError::LockingError(text) if text.contains("another process") => {
                Self::Busy("another process holds the database".into())
            }
            LimboError::Busy => Self::Busy("database is locked".into()),
            LimboError::BusySnapshot | LimboError::CommitDependencyAborted => {
                Self::Busy("database snapshot is stale, rollback and retry the transaction".into())
            }
            LimboError::ForeignKeyConstraint(text)
            | LimboError::Constraint(text)
            | LimboError::Corrupt(text) => Self::Turso(text),
            LimboError::NotADB => Self::Turso("file is not a database".into()),
            LimboError::ReadOnly => Self::Turso("database is readonly".into()),
            LimboError::Interrupt => Self::Turso("interrupted".into()),
            LimboError::CompletionError(CompletionError::IOError(kind, operation)) => {
                Self::Turso(format!("I/O error ({operation}): {kind}"))
            }
            other => Self::Turso(other.to_string()),
        }
    }
}

/// Result of a local database operation.
pub type Result<T> = std::result::Result<T, Error>;

/// Convert a no-row result to an optional value.
pub trait OptionalExtension<T> {
    /// Return `None` only for a query that returned no rows.
    ///
    /// # Errors
    /// Preserves all other errors.
    fn optional(self) -> Result<Option<T>>;
}
impl<T> OptionalExtension<T> for Result<T> {
    fn optional(self) -> Result<Option<T>> {
        match self {
            Ok(value) => Ok(Some(value)),
            Err(Error::QueryReturnedNoRows) => Ok(None),
            Err(error) => Err(error),
        }
    }
}
