//! The integration tests of `kizunasync-db`, one module per subject, in one program so the crate links once.

// MARK: - Subjects
mod columns;
mod persistence;
mod statement_cache;
mod values;
