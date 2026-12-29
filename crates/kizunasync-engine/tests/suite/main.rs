//! The integration tests of `kizunasync-engine`, one module per subject, in one program so the crate links once.

// MARK: - Shared
mod attachment_fixtures;
mod support;

// MARK: - Subjects
mod attachment_budget;
mod attachment_failures;
mod attachment_gc;
mod attachment_missing_bytes;
mod attachment_model;
mod attachment_paths;
mod bridge;
mod bucket_keys;
mod changed_tables;
mod client_identity;
mod conflict_journal;
mod conflict_vectors;
mod dead_letter;
mod error_catalog;
mod error_variants;
mod identity_change;
mod network_gate;
mod no_runtime_spawn;
mod origin_hlc;
mod owner_bucket;
mod pending_overlay;
mod pilot;
mod platform_shims;
mod pull_model;
mod pull_only;
mod push_batching;
mod push_response_shape;
mod query_paths;
mod reconcile_atomicity;
mod remote_envelope;
mod reset;
mod row_keys;
mod rpc_methods;
mod soft_delete;
mod stored_vocabulary;
mod unknown_outbox_op;
mod unreadable_values;
mod write_targets;
