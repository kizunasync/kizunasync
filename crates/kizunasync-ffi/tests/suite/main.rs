//! The integration tests of `kizunasync-ffi`, one module per subject, in one program so the crate links once.

// MARK: - Subjects
mod default_features;
mod origin_hlc;
mod scenarios;
