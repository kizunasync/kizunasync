//! The integration tests of `kizunasync-remote-http`, one module per subject, in one program so the crate links once.

// MARK: - Subjects
mod durable_resume;
mod host_runtime_io;
mod live_e2e;
mod local_stack_download;
mod unreadable_values;
