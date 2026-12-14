//! The integration tests of `kizunasync-store`, one module per subject, in one program so the crate links once.

// MARK: - Subjects
mod apply_outbox;
mod overlay_pending;
mod properties;
mod public_errors;
mod pushed_ids;
mod turso_migration;
