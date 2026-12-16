//! Shared push engine with a fixed wall clock and in-memory store.

use kizunasync_engine::{
    AttachmentSpec, ConflictMode, DEFAULT_ATTACHMENT_ATTEMPTS, EngineConfig, EngineDeps,
    ProtocolRemote, SyncEngine, SyncMode, TableConfig,
};
use kizunasync_store::LocalStore;
use serde_json::{Map, json};
use std::collections::BTreeMap;
use std::sync::Arc;

pub(super) fn config_with(attachments: BTreeMap<String, AttachmentSpec>) -> EngineConfig {
    let mut tables = BTreeMap::new();
    let mut params = Map::new();
    params.insert("owner_id".into(), json!("user-a"));
    tables.insert(
        "todos".into(),
        TableConfig {
            bucket_column: "owner_id".into(),
            bucket_params: params,
            bucket_owner: false,
            attachments,
            soft_delete_column: None,
            sync_mode: SyncMode::ReadWrite,
            conflict_mode: ConflictMode::Arrival,
            key: vec!["id".into()],
        },
    );
    EngineConfig {
        tables,
        schema_version: 1,
        default_limit: None,
        attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
        client_id: "c1".into(),
    }
}

pub(super) fn deps() -> EngineDeps {
    EngineDeps {
        now: Box::new(|| "2024-01-01T00:00:00.000Z".into()),
        now_millis: Box::new(|| 1_704_067_200_000),
        ..EngineDeps::default()
    }
}

pub(super) fn engine_with(remote: Arc<dyn ProtocolRemote>) -> SyncEngine {
    let store = LocalStore::open_in_memory().expect("store");
    SyncEngine::new(store, config_with(BTreeMap::new()), remote, deps())
}
