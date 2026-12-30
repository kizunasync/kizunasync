//! The integration tests of `kizunasync-query`, one module per subject, in one program so the crate links once.

// MARK: - Shared
mod support;

// MARK: - Subjects
mod image_oracle;
mod json_path;
mod like_containment;
mod logic;
mod parity_vectors;
mod predicate;
mod properties;
mod validation;
mod window;
