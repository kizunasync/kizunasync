//! The integration tests of `kizunasync-cli`, one module per subject, in one program so the crate links once.

// MARK: - Subjects
mod cli;
mod management_e2e;
mod properties;
mod supabase_cli;
mod support;
