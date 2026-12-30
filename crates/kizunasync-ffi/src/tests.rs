use super::*;
#[cfg(not(feature = "http"))]
use actor::{DEADLINE, within};
#[cfg(not(feature = "http"))]
use delivery::Heard;
use kizunasync_engine::EngineError;
use proptest::prelude::*;
use proptest::test_runner::TestRunner;

mod actor;
mod create_token;
mod delivery;

/// The faults this crate raises itself must carry a code the generated catalog
/// contains: `docs/reference/kotlin/types.md` promises every `KizunaSyncError` code
/// is the one that page's Errors table lists.
#[test]
fn crate_raised_faults_carry_a_catalog_code() {
    for error in [lock_err(), not_created(), crate::actor::stopped()] {
        let KizunaSyncFfiError::Engine { code, .. } = error;
        assert_eq!(code, ENGINE_UNAVAILABLE);
        assert!(
            kizunasync_engine::error_catalog::contains(&code),
            "{code} is outside the generated catalog"
        );
    }
}

/// The same code over the real `UniFFI` surface: a handle whose engine was
/// never created is the reachable half of the three.
#[test]
fn uniffi_call_before_create_reports_engine_unavailable() {
    let engine = KizunaSyncEngine::new();
    let error = engine
        .outbox_depth()
        .expect_err("a handle with no engine cannot answer");
    let KizunaSyncFfiError::Engine { code, .. } = error;
    assert_eq!(code, ENGINE_UNAVAILABLE);
}

/// A config the caller spelled wrong is caller input, not a dead handle, so
/// it must not arrive as `ENGINE_UNAVAILABLE`: a host that retries only on
/// that code would otherwise resend the same broken JSON forever.
#[test]
fn a_malformed_config_is_config_invalid_not_engine_unavailable() {
    let eng = KizunaSyncEngine::new();
    let error = eng
        .create("{ not json".into())
        .expect_err("a config that does not parse must fail");
    let KizunaSyncFfiError::Engine { code, .. } = error;
    assert_eq!(code, kizunasync_engine::error_catalog::CONFIG_INVALID);
}

#[test]
fn an_applied_insert_is_queryable_and_queued() {
    let eng = KizunaSyncEngine::new();
    eng.create(base_config().to_string()).expect("create");
    eng.apply(
        r#"{"table":"items","pk":"p-uniffi","op":"insert","mutation_id":"m-uniffi","columns":{"title":"Beta","user_id":"u1"}}"#
            .into(),
    )
    .expect("apply");
    let raw = eng
        .query(
            r#"{"table":"items","plan":{"filters":[{"kind":"eq","column":"title","value":"Beta"}],"cardinality":"many"}}"#
                .into(),
        )
        .expect("query");
    let rows: Value = serde_json::from_str(&raw).expect("json");
    assert_eq!(rows.as_array().expect("arr").len(), 1);
    assert_eq!(eng.outbox_depth().expect("depth"), 1);
}

const ITEMS: &str = r#"{"client_id":"u","schema_version":1,"tables":{"items":{"bucket_column":"user_id","bucket_params":{"user_id":"u1"}}}}"#;
const INSERT: &str = r#"{"table":"items","pk":"p-file","op":"insert","mutation_id":"m-file","columns":{"title":"Gamma","user_id":"u1"}}"#;
const QUERY: &str = r#"{"table":"items","plan":{"filters":[{"kind":"eq","column":"title","value":"Gamma"}],"cardinality":"many"}}"#;

/// The baseline create config every functional test builds from. `build_remote`
/// refuses a config without a `remote` key under the `http` feature, so this
/// carries a placeholder that satisfies the shape check without ever
/// resolving; without the feature the extra key is inert.
fn base_config() -> Value {
    let mut v: Value = serde_json::from_str(ITEMS).unwrap();
    if cfg!(feature = "http") {
        v.as_object_mut().unwrap().insert(
            "remote".into(),
            json!({"url": "https://127.0.0.1:1", "publishable_key": "pub-xxx"}),
        );
    }
    v
}

fn with_path(path: &str) -> String {
    let mut v = base_config();
    v.as_object_mut()
        .unwrap()
        .insert("database_path".into(), json!(path));
    v.to_string()
}

#[test]
fn file_backed_store_survives_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("kizunasync.sqlite");
    let path = path.to_str().expect("utf8 path");

    let first = KizunaSyncEngine::new();
    first.create(with_path(path)).expect("create");
    first.apply(INSERT.into()).expect("apply");
    assert_eq!(first.outbox_depth().expect("depth"), 1);
    drop(first);

    let second = KizunaSyncEngine::new();
    second.create(with_path(path)).expect("reopen");
    let raw = second.query(QUERY.into()).expect("query");
    let rows: Value = serde_json::from_str(&raw).expect("json");
    assert_eq!(rows.as_array().expect("arr").len(), 1);
    assert_eq!(second.outbox_depth().expect("depth"), 1);
}

#[test]
fn a_reopened_journal_keeps_the_draft_separate_from_the_server_row_until_dismissal() {
    use kizunasync_engine::ScriptedRemote;
    use kizunasync_protocol::{PushResponse, Verdict};

    let dir = tempfile::tempdir().unwrap();
    let config = with_path(dir.path().join("draft.sqlite").to_str().unwrap());
    let remote = Arc::new(ScriptedRemote::new());
    remote.enqueue_push(PushResponse {
        verdicts: Some(vec![Verdict {
            mutation_id: "m-file".into(),
            verdict: "rejected".into(),
            reason: Some("CONSTRAINT".into()),
            server_row: Some(serde_json::Map::from_iter([(
                "title".into(),
                json!("server"),
            )])),
        }]),
        signal: None,
        batch: None,
        unreadable: vec![],
    });
    let first = KizunaSyncEngine::new();
    first.create_over(&config, remote).unwrap();
    first.apply(INSERT.into()).unwrap();
    first.push_once().unwrap();
    first.shutdown().unwrap();

    let second = KizunaSyncEngine::new();
    second.create(config).unwrap();
    let records = second.rejections(false).unwrap();
    assert_eq!(records.len(), 1);
    let record = &records[0];
    assert_eq!(
        serde_json::from_str::<Value>(&record.columns_json).unwrap(),
        serde_json::from_str::<Value>(INSERT).unwrap()["columns"]
    );
    assert_eq!(record.server_row_json, r#"{"title":"server"}"#);
    assert!(
        second
            .dismiss_rejection(record.mutation_id.clone())
            .unwrap()
    );
    let history = second.rejections(true).unwrap();
    assert_eq!(history[0].columns_json, "");
    assert_eq!(history[0].server_row_json, record.server_row_json);
}

fn code_of(error: KizunaSyncFfiError) -> String {
    let KizunaSyncFfiError::Engine { code, .. } = error;
    code
}

#[test]
fn remote_without_url_is_typed_error() {
    let mut v: Value = serde_json::from_str(ITEMS).unwrap();
    v.as_object_mut()
        .unwrap()
        .insert("remote".into(), json!({"anon_key": "pub-xxx"}));
    let eng = KizunaSyncEngine::new();
    let err = eng
        .create(v.to_string())
        .expect_err("remote without url must fail");
    assert_eq!(
        code_of(err),
        kizunasync_engine::error_catalog::CONFIG_INVALID
    );
}

#[test]
#[cfg(feature = "http")]
fn live_remote_does_not_auto_apply_like_scripted() {
    let mut v: Value = serde_json::from_str(ITEMS).unwrap();
    v.as_object_mut().unwrap().insert(
        "remote".into(),
        json!({
            "url": "https://127.0.0.1:1",
            "publishable_key": "pub-xxx",
        }),
    );
    let eng = KizunaSyncEngine::new();
    eng.create(v.to_string()).expect("create http remote");
    eng.apply(INSERT.into()).expect("apply");
    assert!(
        eng.sync().is_err(),
        "HTTP remote must not silently succeed like ScriptedRemote"
    );
    assert!(
        eng.sync().is_err(),
        "a second sync must reuse the engine runtime, not panic"
    );
    assert_eq!(eng.outbox_depth().expect("depth"), 1);
}

#[test]
fn the_typed_surface_lands_a_transform_a_filtered_update_and_a_seeded_checkpoint() {
    let eng = KizunaSyncEngine::new();
    eng.create(base_config().to_string()).expect("create");
    eng.apply(
        r#"{"table":"items","pk":"p1","op":"insert","mutation_id":"m1","columns":{"title":"A","user_id":"u1","rank":1,"done":false}}"#
            .into(),
    )
    .expect("insert");
    eng.apply(
        r#"{"table":"items","pk":"p1","op":"update","mutation_id":"m2","columns":{},"transforms":{"rank":{"op":"increment","by":2}}}"#
            .into(),
    )
    .expect("increment");
    let pks = eng
        .apply_where(
            "items".into(),
            "update".into(),
            r#"[{"kind":"eq","column":"done","value":false}]"#.into(),
            r#"{"title":"B"}"#.into(),
            String::new(),
            String::new(),
            String::new(),
        )
        .expect("apply_where");
    assert_eq!(pks, vec!["p1"]);
    let raw = eng
        .query(
            r#"{"table":"items","plan":{"filters":[{"kind":"eq","column":"title","value":"B"}],"cardinality":"single"}}"#
                .into(),
        )
        .expect("query");
    let row: Value = serde_json::from_str(&raw).expect("json");
    assert_eq!(row["title"], "B");
    assert_eq!(row["rank"], 3);
    assert!(eng.rejections(false).expect("rejections").is_empty());
    let checkpoint = eng.checkpoint().expect("checkpoint");
    assert!(!checkpoint.soft_blocked);
    eng.set_bucket(r#"{"user_id":"u2"}"#.into())
        .expect("bucket");
    eng.set_access_token(Some("jwt".into())).expect("token");
    eng.seed_checkpoint("c1".into()).expect("seed");
    assert_eq!(eng.checkpoint().expect("cp").cursor, "c1");
}

/// The owner and primary key of the row the attachment tests import a file
/// for: the engine refuses an attachment reference whose owner or primary key
/// is not a uuid.
#[cfg(not(feature = "http"))]
const PHOTO_OWNER: &str = "00000000-0000-4000-8000-0000000000a1";
#[cfg(not(feature = "http"))]
const PHOTO_PK: &str = "00000000-0000-4000-8000-0000000000b1";

#[cfg(not(feature = "http"))]
fn photo_row() -> String {
    json!({
        "table": "items",
        "pk": PHOTO_PK,
        "op": "insert",
        "mutation_id": "m1",
        "columns": {"title": "pic", "user_id": PHOTO_OWNER},
    })
    .to_string()
}

// Needs the scripted remote: the HTTP remote cannot sync offline.
#[test]
#[cfg(not(feature = "http"))]
fn from_file_without_remote_enqueues_and_applies_ref() {
    let dir = tempfile::tempdir().unwrap();
    let sandbox = dir.path().join("sandbox");
    let source = dir.path().join("photo.bin");
    std::fs::write(&source, b"hello-bytes").unwrap();
    let mut cfg: Value = base_config();
    let tables = cfg["tables"]["items"].as_object_mut().unwrap();
    tables.insert(
        "attachments".into(),
        json!({"image": {"storage_bucket": "media", "owner_column": "user_id"}}),
    );
    cfg.as_object_mut()
        .unwrap()
        .insert("attachment_root".into(), json!(sandbox.to_str().unwrap()));
    let eng = KizunaSyncEngine::new();
    eng.create(cfg.to_string()).expect("create");
    eng.apply(photo_row()).expect("insert");
    let imported = eng
        .from_file(
            "items".into(),
            "image".into(),
            PHOTO_PK.into(),
            source.to_str().unwrap().into(),
            Some("image/png".into()),
        )
        .expect("from_file");
    assert!(
        imported
            .reference
            .starts_with(&format!("{PHOTO_OWNER}/{PHOTO_PK}/"))
    );
    let status = eng
        .get_status(imported.reference.clone())
        .expect("status")
        .expect("queued");
    assert_eq!(status.state, "queued");
    eng.sync().expect("offline sync without HTTP");
    let raw = eng
        .query(r#"{"table":"items","plan":{"cardinality":"many"}}"#.into())
        .expect("query");
    let rows: Value = serde_json::from_str(&raw).expect("json");
    let row = rows.as_array().expect("arr")[0].clone();
    assert_eq!(row["image"], imported.reference);
    let resolved = eng
        .resolve_download(imported.reference.clone())
        .expect("resolve");
    assert_eq!(resolved.as_deref(), Some(imported.local_path.as_str()));
}

#[test]
fn a_library_build_refuses_a_missing_remote() {
    let error = crate::create::missing_remote_error();
    assert!(
        matches!(error, kizunasync_engine::EngineError::Config(_)),
        "{error}"
    );
}

#[test]
fn missing_client_id_is_typed_error() {
    let mut cfg: Value = base_config();
    cfg.as_object_mut().unwrap().remove("client_id");
    let eng = KizunaSyncEngine::new();
    let err = eng
        .create(cfg.to_string())
        .expect_err("client_id must be required");
    // Every refused config carries CONFIG_INVALID, so the message is what tells
    // one missing key from another: it is matched whole.
    match err {
        KizunaSyncFfiError::Engine { code, msg } => {
            assert_eq!(code, kizunasync_engine::error_catalog::CONFIG_INVALID);
            assert_eq!(msg, "config: client_id is required");
        }
    }
}

#[test]
fn attachment_spec_without_owner_column_is_typed_error() {
    let mut cfg: Value = base_config();
    cfg["tables"]["items"].as_object_mut().unwrap().insert(
        "attachments".into(),
        json!({"image": {"storage_bucket": "media"}}),
    );
    let eng = KizunaSyncEngine::new();
    let err = eng
        .create(cfg.to_string())
        .expect_err("a half-declared attachment must fail");
    // Every refused config carries CONFIG_INVALID, so the message is what names
    // the half-declared spec: it is matched whole.
    match err {
        KizunaSyncFfiError::Engine { code, msg } => {
            assert_eq!(code, kizunasync_engine::error_catalog::CONFIG_INVALID);
            assert_eq!(
                msg,
                "config: tables.items.attachments.image.owner_column is required"
            );
        }
    }
}

const PINNED_NOW: &str = "2021-05-05T05:05:05.000Z";
const PINNED_NOW_MS: i64 = 1_620_191_105_000;

fn queued_entries(engine: &KizunaSyncEngine) -> Vec<Value> {
    let raw = engine
        .call("inspect".into(), "{}".into())
        .expect("inspect call");
    let envelope: Value = serde_json::from_str(&raw).expect("json");
    assert_eq!(envelope["ok"], json!(true), "{envelope}");
    envelope["value"]["queued"]
        .as_array()
        .expect("queued rows")
        .clone()
}

#[test]
fn call_pins_the_embedder_clock() {
    let eng = KizunaSyncEngine::new();
    eng.create(base_config().to_string()).expect("create");
    let raw = eng
        .call(
            "apply".into(),
            json!({
                "table": "items",
                "pk": "p-clock",
                "op": "insert",
                "mutation_id": "m-clock",
                "columns": {"title": "Pinned", "user_id": "u1"},
                "now": PINNED_NOW,
                "now_ms": PINNED_NOW_MS,
            })
            .to_string(),
        )
        .expect("apply call");
    let envelope: Value = serde_json::from_str(&raw).expect("json");
    assert_eq!(envelope["ok"], json!(true), "{envelope}");
    let queued = queued_entries(&eng);
    assert_eq!(queued[0]["created_at"], json!(PINNED_NOW));
}

/// `apply_where` carries no explicit `now`, so its stamp can only come from
/// the deps the envelope pinned, the proof that `create` wired the clock in.
#[test]
fn pinned_clock_stamps_a_request_without_an_explicit_now() {
    let eng = KizunaSyncEngine::new();
    eng.create(base_config().to_string()).expect("create");
    eng.apply(
        r#"{"table":"items","pk":"p-clock","op":"insert","mutation_id":"m-seed","columns":{"title":"Seed","user_id":"u1","done":false}}"#
            .into(),
    )
    .expect("seed insert");
    let raw = eng
        .call(
            "apply_where".into(),
            json!({
                "table": "items",
                "op": "update",
                "filters": [{"kind": "eq", "column": "done", "value": false}],
                "columns": {"title": "Pinned"},
                "now": PINNED_NOW,
                "now_ms": PINNED_NOW_MS,
            })
            .to_string(),
        )
        .expect("apply_where call");
    let envelope: Value = serde_json::from_str(&raw).expect("json");
    assert_eq!(envelope["value"], json!(["p-clock"]), "{envelope}");
    let queued = queued_entries(&eng);
    assert_eq!(queued.len(), 2);
    assert_eq!(queued[1]["created_at"], json!(PINNED_NOW));
}

/// The clock a request carried reaches what the apply wrote: the row is in
/// the store and its outbox entry carries the pinned stamp, not the system
/// clock's. Read through the typed `inspect()`, which is also the proof that
/// it returns the bare snapshot rather than the envelope.
#[test]
fn a_pinned_now_reaches_the_row_the_apply_wrote() {
    let eng = KizunaSyncEngine::new();
    eng.create(base_config().to_string()).expect("create");
    eng.call(
        "apply".into(),
        json!({
            "table": "items",
            "pk": "p-clock",
            "op": "insert",
            "mutation_id": "m-clock",
            "columns": {"title": "Pinned", "user_id": "u1"},
            "now": PINNED_NOW,
            "now_ms": PINNED_NOW_MS,
        })
        .to_string(),
    )
    .expect("apply call");

    let snapshot: Value = serde_json::from_str(&eng.inspect().expect("inspect")).expect("json");
    assert_eq!(snapshot["depth"], json!(1), "{snapshot}");
    assert_eq!(snapshot["queued"][0]["pk"], json!("p-clock"));
    assert_eq!(snapshot["queued"][0]["created_at"], json!(PINNED_NOW));

    let raw = eng
        .query(
            r#"{"table":"items","plan":{"filters":[{"kind":"eq","column":"title","value":"Pinned"}],"cardinality":"single"}}"#
                .into(),
        )
        .expect("query");
    let row: Value = serde_json::from_str(&raw).expect("json");
    assert_eq!(row["title"], "Pinned");
}

#[test]
fn the_pinned_clock_does_not_leak_into_typed_methods() {
    let eng = KizunaSyncEngine::new();
    eng.create(base_config().to_string()).expect("create");
    eng.call(
        "apply".into(),
        json!({
            "table": "items",
            "pk": "p-pinned",
            "op": "insert",
            "mutation_id": "m-pinned",
            "columns": {"title": "Pinned", "user_id": "u1"},
            "now": PINNED_NOW,
            "now_ms": PINNED_NOW_MS,
        })
        .to_string(),
    )
    .expect("apply call");
    eng.apply(
        r#"{"table":"items","pk":"p-typed","op":"insert","mutation_id":"m-typed","columns":{"title":"Typed","user_id":"u1"}}"#
            .into(),
    )
    .expect("typed apply");
    let queued = queued_entries(&eng);
    assert_eq!(queued[0]["created_at"], json!(PINNED_NOW));
    assert_ne!(
        queued[1]["created_at"],
        json!(PINNED_NOW),
        "a typed apply after a pinned call must stamp with the system clock"
    );
}

// Needs the scripted remote: the HTTP remote cannot sync offline.
#[test]
#[cfg(not(feature = "http"))]
fn two_watchers_on_one_reference_are_notified_once_each_per_sync() {
    let dir = tempfile::tempdir().unwrap();
    let sandbox = dir.path().join("sandbox");
    let source = dir.path().join("photo.bin");
    std::fs::write(&source, b"hello-bytes").unwrap();
    let mut cfg: Value = base_config();
    cfg["tables"]["items"].as_object_mut().unwrap().insert(
        "attachments".into(),
        json!({"image": {"storage_bucket": "media", "owner_column": "user_id"}}),
    );
    cfg.as_object_mut()
        .unwrap()
        .insert("attachment_root".into(), json!(sandbox.to_str().unwrap()));
    let eng = KizunaSyncEngine::new();
    eng.create(cfg.to_string()).expect("create");
    eng.apply(photo_row()).expect("insert");
    let imported = eng
        .from_file(
            "items".into(),
            "image".into(),
            PHOTO_PK.into(),
            source.to_str().unwrap().into(),
            Some("image/png".into()),
        )
        .expect("from_file");
    let first: Arc<Heard<String>> = Heard::new();
    let second: Arc<Heard<String>> = Heard::new();
    eng.watch(imported.reference.clone(), first.clone())
        .expect("watch first");
    assert_eq!(
        first.wait_for(1).len(),
        1,
        "registration hands over the current status"
    );
    eng.watch(imported.reference.clone(), second.clone())
        .expect("watch second");
    second.wait_for(1);
    assert_eq!(
        first.snapshot().len(),
        1,
        "a second registration must not re-fire an existing listener"
    );
    eng.sync().expect("offline sync without HTTP");
    first.wait_for(2);
    second.wait_for(2);
    assert_eq!(first.snapshot().len(), 2);
    assert_eq!(second.snapshot().len(), 2);
}

/// A listener that calls back into the handle from its delivery: the handle
/// must be free by then, or this reentrant read would deadlock.
#[cfg(not(feature = "http"))]
struct ReentrantWatcher {
    engine: Arc<KizunaSyncEngine>,
    reference: String,
    observed: Arc<Heard<(String, String)>>,
}

#[cfg(not(feature = "http"))]
impl AttachmentListener for ReentrantWatcher {
    fn on_status(&self, status: FfiAttachmentStatus) {
        let echoed = self
            .engine
            .get_status(self.reference.clone())
            .expect("reentrant get_status")
            .map_or_else(|| "missing".to_string(), |current| current.state);
        self.observed.push((status.state, echoed));
    }
}

// Needs the scripted remote: the HTTP remote cannot sync offline.
#[test]
#[cfg(not(feature = "http"))]
fn attachment_listener_may_call_back_into_the_engine() {
    let dir = tempfile::tempdir().unwrap();
    let sandbox = dir.path().join("sandbox");
    let source = dir.path().join("photo.bin");
    std::fs::write(&source, b"hello-bytes").unwrap();
    let mut cfg: Value = base_config();
    cfg["tables"]["items"].as_object_mut().unwrap().insert(
        "attachments".into(),
        json!({"image": {"storage_bucket": "media", "owner_column": "user_id"}}),
    );
    cfg.as_object_mut()
        .unwrap()
        .insert("attachment_root".into(), json!(sandbox.to_str().unwrap()));
    let eng = Arc::new(KizunaSyncEngine::new());
    eng.create(cfg.to_string()).expect("create");
    eng.apply(photo_row()).expect("insert");
    let imported = eng
        .from_file(
            "items".into(),
            "image".into(),
            PHOTO_PK.into(),
            source.to_str().unwrap().into(),
            Some("image/png".into()),
        )
        .expect("from_file");
    let observed = Heard::new();
    let listener: Arc<dyn AttachmentListener> = Arc::new(ReentrantWatcher {
        engine: Arc::clone(&eng),
        reference: imported.reference.clone(),
        observed: Arc::clone(&observed),
    });
    let reference = imported.reference.clone();
    let notifier = Arc::clone(&eng);
    // Off the test thread with a deadline: a callback run while the handle is
    // held hangs instead of failing, and a hung assertion reports nothing.
    within(DEADLINE, move || {
        let id = notifier.watch(reference, listener).expect("watch");
        notifier.sync().expect("offline sync without HTTP");
        notifier.unwatch(id).expect("unwatch");
    })
    .expect("watch()/sync() never returned: a listener ran while the handle was held");

    let observed = observed.wait_for(2);
    assert_eq!(observed.len(), 2, "watch and sync each notify once");
    let (delivered, echoed) = &observed[1];
    assert_eq!(
        delivered, echoed,
        "the read after the last round saw the status that round delivered"
    );
    eng.shutdown().expect("shutdown");
}

#[test]
fn from_file_without_attachment_root_is_ports_missing() {
    let mut cfg: Value = base_config();
    cfg["tables"]["items"].as_object_mut().unwrap().insert(
        "attachments".into(),
        json!({"image": {"storage_bucket": "media", "owner_column": "user_id"}}),
    );
    let eng = KizunaSyncEngine::new();
    eng.create(cfg.to_string()).expect("create without root");
    eng.apply(
        r#"{"table":"items","pk":"p1","op":"insert","mutation_id":"m1","columns":{"title":"pic","user_id":"u1"}}"#
            .into(),
    )
    .expect("insert");
    let err = eng
        .from_file(
            "items".into(),
            "image".into(),
            "p1".into(),
            "/tmp/missing.bin".into(),
            None,
        )
        .expect_err("root required");
    match err {
        KizunaSyncFfiError::Engine { code, .. } => assert_eq!(code, "ATTACHMENT_PORTS_MISSING"),
    }
}

/// `KizunaSyncEngine` is `Send + Sync`: every handle method hands its work to
/// the engine thread and waits for the answer, so multiple Swift or Kotlin
/// threads may hold and call through the same handle concurrently.
#[test]
fn the_engine_handle_is_send_and_sync() {
    fn assert<T: Send + Sync>() {}
    assert::<KizunaSyncEngine>();
}

/// The typed `apply_where` takes its options as one JSON object, so a new
/// option needs no new signature: a cap, the returned rows (one JSON row per
/// element), and a one-row terminal named in the refusal, with nothing
/// written by a refused call. An unknown option is a `JSON` fault.
#[test]
fn apply_where_options_cap_return_rows_and_name_the_terminal() {
    let eng = KizunaSyncEngine::new();
    eng.create(base_config().to_string()).expect("create");
    for pk in ["p1", "p2"] {
        eng.apply(
            json!({"table":"items","pk":pk,"op":"insert","mutation_id":format!("m-{pk}"),"columns":{"title":"A","done":false,"user_id":"u1"}})
                .to_string(),
        )
        .expect("insert");
    }
    let open = || r#"[{"kind":"eq","column":"done","value":false}]"#.to_string();
    let write = |options: Value| {
        eng.apply_where(
            "items".into(),
            "update".into(),
            open(),
            r#"{"title":"B"}"#.into(),
            String::new(),
            String::new(),
            options.to_string(),
        )
    };
    let code_of = |error: KizunaSyncFfiError| match error {
        KizunaSyncFfiError::Engine { code, msg } => (code, msg),
    };

    let (code, msg) = code_of(write(json!({"max_affected": 1})).expect_err("past the cap"));
    assert_eq!(code, "LOCAL_CONSTRAINT");
    assert!(msg.contains("maxAffected(1)"), "{msg}");
    let (code, msg) =
        code_of(write(json!({"returning": true, "cardinality": "single"})).expect_err("two rows"));
    assert_eq!(code, "LOCAL_CONSTRAINT");
    assert!(
        msg.contains("single() requires exactly one row; got 2"),
        "{msg}"
    );
    let (code, _) = code_of(write(json!({"maxAffected": 1})).expect_err("unknown key"));
    assert_eq!(code, "JSON");
    assert_eq!(eng.outbox_depth().expect("depth"), 2);

    let rows = write(json!({"returning": true, "max_affected": 2})).expect("returning");
    let rows: Vec<Value> = rows
        .iter()
        .map(|row| serde_json::from_str(row).expect("row json"))
        .collect();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["id"], "p1");
    assert_eq!(rows[1]["title"], "B");
    let keys = write(json!({})).expect("keys");
    assert_eq!(keys, vec!["p1", "p2"]);
}

// MARK: - Remote faults

#[test]
fn a_remote_fault_has_one_code_per_surface() {
    let adapter_codes = [
        None,
        Some("23505"),
        Some("42501"),
        Some("PGRST301"),
        Some("REMOTE"),
    ];
    for retryable in [true, false] {
        for adapter_code in adapter_codes {
            for message in ["", "duplicate key value"] {
                let cell = format!("retryable {retryable}, {adapter_code:?}, {message:?}");
                let fault = if retryable {
                    EngineError::remote(message)
                } else {
                    EngineError::permanent_remote(message)
                }
                .with_code(adapter_code.map(str::to_string));
                let raw = kizunasync_engine::rpc::error_envelope(&fault);
                let envelope: Value = serde_json::from_str(&raw).expect("json");
                let KizunaSyncFfiError::Engine { code, msg } = fault.into();

                let typed = if retryable {
                    "REMOTE"
                } else {
                    "PERMANENT_TRANSPORT"
                };
                assert_eq!(code, typed, "{cell}");
                assert!(msg.contains(message), "{cell}: {msg}");
                let error = &envelope["error"];
                assert_eq!(error["kind"], "remote", "{cell}");
                assert_eq!(
                    error.get("code"),
                    adapter_code.map(Value::from).as_ref(),
                    "{cell}"
                );
                assert_eq!(error["retryable"], retryable, "{cell}");
                let carried = error["message"].as_str().expect("message");
                assert!(carried.contains(message), "{cell}: {carried}");
            }
        }
    }
}

// MARK: - Mutation shape

/// Each member of a mutation beside `op`, with the JSON type `LocalMutation` declares for it.
const MUTATION_MEMBERS: [(&str, &str); 8] = [
    ("table", "string"),
    ("pk", "string"),
    ("columns", "object"),
    ("transforms", "object"),
    ("precondition", "object"),
    ("batch_id", "string"),
    ("hlc", "string"),
    ("mutation_id", "string"),
];

/// The members `call("apply")` does not let a mutation leave out.
const CALL_REQUIRES: [&str; 3] = ["table", "pk", "columns"];

fn json_type(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn replacements() -> [Value; 6] {
    [
        json!(null),
        json!(true),
        json!(1),
        json!("x"),
        json!([]),
        json!({}),
    ]
}

/// The mutation the type table reads out of `sent`, or the code that refuses it.
fn expected_reading(sent: &Value) -> Result<Value, String> {
    let op = sent.get("op").and_then(Value::as_str).unwrap_or_default();
    if !["insert", "update", "delete"].contains(&op) {
        return Err("UNKNOWN_OP".into());
    }

    let mut read = json!({"table": "", "pk": "", "op": op, "columns": {}, "transforms": null,
        "precondition": null, "batch_id": null, "hlc": null, "mutation_id": null});
    for (member, takes) in MUTATION_MEMBERS {
        match sent.get(member) {
            None | Some(Value::Null) => {}
            Some(value) if json_type(value) == takes => read[member] = value.clone(),
            Some(_) => return Err("JSON".into()),
        }
    }
    Ok(read)
}

/// The code a door refused a mutation with, `None` when it took it, and how many writes it queued.
type DoorAnswer = (Option<String>, u32);

fn created() -> KizunaSyncEngine {
    let engine = KizunaSyncEngine::new();
    engine.create(base_config().to_string()).expect("create");
    engine
}

fn apply_typed(engine: &KizunaSyncEngine, mutation: &Value) -> DoorAnswer {
    let before = engine.outbox_depth().expect("depth");
    let refusal = engine
        .apply(mutation.to_string())
        .err()
        .map(|KizunaSyncFfiError::Engine { code, .. }| code);
    (refusal, engine.outbox_depth().expect("depth") - before)
}

fn apply_through_call(engine: &KizunaSyncEngine, mutation: &Value) -> DoorAnswer {
    let before = engine.outbox_depth().expect("depth");
    let raw = engine
        .call("apply".into(), mutation.to_string())
        .expect("an envelope");
    let envelope: Value = serde_json::from_str(&raw).expect("json");
    let refusal = envelope["error"]["code"].as_str().map(str::to_string);
    (refusal, engine.outbox_depth().expect("depth") - before)
}

/// Sends one mutation through both doors. `typed_door` and `call_door` take the same writes, so their histories stay equal.
fn check_mutation(
    typed_door: &KizunaSyncEngine,
    call_door: &KizunaSyncEngine,
    sent: &Value,
) -> Result<(), TestCaseError> {
    let expected = expected_reading(sent);
    let read = crate::create::mutation_from_value(sent)
        .map(|mutation| serde_json::to_value(mutation).expect("a mutation encodes"))
        .map_err(|error| error.code().clone());
    prop_assert_eq!(&read, &expected, "{}", sent);

    let nulled = CALL_REQUIRES
        .iter()
        .find(|member| sent.get(**member) == Some(&Value::Null));
    let typed = if let Some(member) = nulled {
        // The typed door reads a null member as absent and `call` refuses it, so the doors part ways: these go to engines of their own.
        let mut absent = sent.clone();
        absent.as_object_mut().expect("object").remove(*member);
        let typed = apply_typed(&created(), sent);
        prop_assert_eq!(&typed, &apply_typed(&created(), &absent), "{}", sent);
        let raw = apply_through_call(&created(), sent);
        prop_assert_eq!(raw, (Some("JSON".to_string()), 0), "{}", sent);
        typed
    } else {
        let typed = apply_typed(typed_door, sent);
        let raw = apply_through_call(call_door, sent);
        if expected.as_ref().is_err_and(|code| code == "UNKNOWN_OP") {
            prop_assert!(raw.0.is_some() && raw.1 == 0, "{}: {:?}", sent, raw);
        } else {
            prop_assert_eq!(&typed, &raw, "{}", sent);
        }
        typed
    };

    if let Err(code) = expected {
        prop_assert_eq!(typed, (Some(code), 0), "{}", sent);
    } else if typed.0.is_some() {
        prop_assert_eq!(typed.1, 0, "{} queued a refused write", sent);
    }
    Ok(())
}

/// A well-formed mutation with at most one member replaced by another JSON value.
fn mutation_with_one_replacement() -> impl Strategy<Value = Value> {
    let optional = (
        any::<bool>(),
        any::<bool>(),
        any::<bool>(),
        any::<bool>(),
        any::<bool>(),
    );
    let members: Vec<&str> = MUTATION_MEMBERS
        .iter()
        .map(|(member, _)| *member)
        .chain(["op"])
        .collect();
    let replaced = prop::option::of((
        prop::sample::select(members),
        prop::sample::select(replacements().to_vec()),
    ));
    (
        prop::sample::select(vec!["insert", "update", "delete"]),
        optional,
        replaced,
    )
        .prop_map(|(op, optional, replaced)| {
            let mut mutation = json!({"table": "items", "pk": "p1", "op": op,
                "columns": {"title": "B", "user_id": "u1"}});
            let (transforms, precondition, batch, hlc, id) = optional;
            let extras = [
                (
                    transforms,
                    "transforms",
                    json!({"rank": {"op": "increment", "by": 1}}),
                ),
                (precondition, "precondition", json!({"title": "A"})),
                (batch, "batch_id", json!("b1")),
                (hlc, "hlc", json!("2026-01-01T00:00:00.000Z|1|u")),
                (id, "mutation_id", json!("m1")),
            ];
            for (_, member, value) in extras.into_iter().filter(|(present, ..)| *present) {
                mutation[member] = value;
            }
            if let Some((member, value)) = replaced {
                mutation[member] = value;
            }
            mutation
        })
}

#[test]
fn typed_apply_reads_a_mutation_as_the_json_method_does() {
    let typed_door = created();
    let call_door = created();
    let base = json!({"table": "items", "pk": "p1", "op": "update", "columns": {"title": "B"}});
    for member in MUTATION_MEMBERS
        .iter()
        .map(|(member, _)| *member)
        .chain(["op"])
    {
        for value in replacements() {
            let mut mutation = base.clone();
            mutation[member] = value;
            check_mutation(&typed_door, &call_door, &mutation).expect("pinned cell");
        }
    }

    let cases = std::cell::Cell::new(0_u32);
    TestRunner::new(ProptestConfig::with_cases(256))
        .run(&mutation_with_one_replacement(), |mut mutation| {
            cases.set(cases.get() + 1);
            // Ids of its own, so a row an earlier case wrote cannot refuse this one.
            for member in ["pk", "mutation_id"] {
                if mutation[member].as_str().is_some_and(|text| text != "x") {
                    mutation[member] = json!(format!("{member}-{}", cases.get()));
                }
            }
            check_mutation(&typed_door, &call_door, &mutation)
        })
        .unwrap();
}

// MARK: - Config shapes

#[test]
fn create_opens_or_refuses_every_shape_of_path_and_remote() {
    use kizunasync_engine::error_catalog::{CONFIG_INVALID, STORE};

    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("store.sqlite");
    let orphan = dir.path().join("missing").join("store.sqlite");
    // Each `database_path`, and the code its own shape is refused with.
    let paths: [(Option<Value>, Option<&str>); 10] = [
        (None, None),
        (Some(json!(null)), None),
        (Some(json!(":memory:")), None),
        (Some(json!("")), Some(CONFIG_INVALID)),
        (Some(json!(file.to_str().expect("utf8"))), None),
        (Some(json!(orphan.to_str().expect("utf8"))), Some(STORE)),
        (Some(json!(7)), Some(CONFIG_INVALID)),
        (Some(json!(true)), Some(CONFIG_INVALID)),
        (Some(json!([])), Some(CONFIG_INVALID)),
        (Some(json!({})), Some(CONFIG_INVALID)),
    ];
    // Each `remote`, and whether this build can use it.
    let http = cfg!(feature = "http");
    let complete = json!({"url": "https://127.0.0.1:1", "publishable_key": "pub-xxx"});
    let remotes: [(Option<Value>, bool); 9] = [
        (None, !http),
        (Some(json!(null)), false),
        (Some(json!("https://x")), false),
        (Some(json!(7)), false),
        (Some(json!([])), false),
        (Some(json!({})), false),
        (Some(json!({"url": "https://127.0.0.1:1"})), false),
        (Some(json!({"publishable_key": "pub-xxx"})), false),
        (Some(complete), http),
    ];

    for (path, path_refusal) in &paths {
        for (remote, usable) in &remotes {
            let mut config: Value = serde_json::from_str(ITEMS).unwrap();
            if let Some(path) = path {
                config["database_path"] = path.clone();
            }
            if let Some(remote) = remote {
                config["remote"] = remote.clone();
            }
            // The store opens before the remote is read, so the path's refusal wins.
            let refusal = path_refusal.or((!usable).then_some(CONFIG_INVALID));

            let engine = KizunaSyncEngine::new();
            let created = engine.create(config.to_string()).err().map(code_of);

            assert_eq!(created.as_deref(), refusal, "{config}");
            let depth = engine.outbox_depth().map_err(code_of);
            let answer = if refusal.is_none() {
                Ok(0)
            } else {
                Err(ENGINE_UNAVAILABLE.to_string())
            };
            assert_eq!(depth, answer, "{config}");
        }
    }
}

// MARK: - Ops

#[derive(Debug, Clone, Copy)]
enum Door {
    Apply,
    ApplyWhere,
    Call,
}

const KNOWN_OPS: [&str; 3] = ["insert", "update", "delete"];

fn near_miss(op: &str, change: u8, cut: usize) -> String {
    match change {
        0 => op.to_uppercase(),
        1 => format!("{}{}", op[..1].to_uppercase(), &op[1..]),
        2 => format!(" {op}"),
        3 => format!("{op} "),
        4 => format!("{op}\0"),
        5 => format!("{op}s"),
        _ => {
            let mut letters: Vec<char> = op.chars().collect();
            letters.remove(cut % letters.len());
            letters.into_iter().collect()
        }
    }
}

/// An entry point and the `op` it is handed, `None` for a mutation without the key.
fn door_and_op() -> impl Strategy<Value = (Door, Option<Value>)> {
    let known = prop::sample::select(KNOWN_OPS.to_vec());
    let text = prop_oneof![
        3 => known.clone().prop_map(str::to_string),
        4 => (known, 0..7_u8, any::<usize>()).prop_map(|(op, change, cut)| near_miss(op, change, cut)),
        1 => prop::sample::select(vec!["", "upsert", "INSERT", "select"]).prop_map(str::to_string),
        1 => prop::collection::vec(any::<char>(), 0..12).prop_map(String::from_iter),
    ];
    let door = prop::sample::select(vec![Door::Apply, Door::ApplyWhere, Door::Call]);
    let not_text = prop::sample::select(vec![
        None,
        Some(json!(null)),
        Some(json!(7)),
        Some(json!([])),
    ]);
    prop_oneof![
        9 => (door, text).prop_map(|(door, op)| (door, Some(Value::String(op)))),
        1 => not_text.prop_map(|op| (Door::Apply, op)),
    ]
}

/// The one memory engine every op case runs on, with a row titled `seed` for `apply_where` to match.
struct OpEngine {
    engine: KizunaSyncEngine,
    next_pk: std::cell::Cell<u32>,
}

impl OpEngine {
    fn fresh_pk(&self) -> String {
        self.next_pk.set(self.next_pk.get() + 1);
        format!("p{}", self.next_pk.get())
    }

    fn rows(&self) -> String {
        self.engine
            .query(r#"{"table":"items","plan":{"cardinality":"many"}}"#.into())
            .expect("query")
    }

    fn keep_a_seeded_row(&self) {
        if self.rows().contains(r#""title":"seed""#) {
            return;
        }
        let row = json!({"table": "items", "pk": self.fresh_pk(), "op": "insert",
            "columns": {"title": "seed", "user_id": "u1"}});
        self.engine.apply(row.to_string()).expect("seed");
    }

    /// The code and message the door refused `op` with, `None` when it took it.
    fn send(&self, door: Door, op: Option<&Value>) -> Option<(String, String)> {
        let mut mutation = json!({"table": "items", "pk": self.fresh_pk(),
            "columns": {"title": "new", "user_id": "u1"}});
        if let Some(op) = op {
            mutation["op"] = op.clone();
        }
        let typed = |KizunaSyncFfiError::Engine { code, msg }| (code, msg);
        match door {
            Door::Apply => self.engine.apply(mutation.to_string()).err().map(typed),
            Door::ApplyWhere => self
                .engine
                .apply_where(
                    "items".into(),
                    op.and_then(Value::as_str).expect("a text op").into(),
                    r#"[{"kind":"eq","column":"title","value":"seed"}]"#.into(),
                    r#"{"done":true}"#.into(),
                    String::new(),
                    String::new(),
                    String::new(),
                )
                .err()
                .map(typed),
            Door::Call => {
                let raw = self
                    .engine
                    .call("apply".into(), mutation.to_string())
                    .expect("an envelope");
                let envelope: Value = serde_json::from_str(&raw).expect("json");
                (envelope["ok"] == false).then(|| {
                    let text = |key: &str| envelope["error"][key].as_str().unwrap_or_default();
                    (text("code").to_string(), text("message").to_string())
                })
            }
        }
    }

    fn check(&self, door: Door, op: Option<&Value>) -> Result<(), TestCaseError> {
        self.keep_a_seeded_row();
        let depth = self.engine.outbox_depth().expect("depth");
        let rows = self.rows();
        let refusal = self.send(door, op);
        let text = op.and_then(Value::as_str);

        if let Some(known) = text.filter(|op| KNOWN_OPS.contains(op)) {
            prop_assert!(
                refusal.as_ref().is_none_or(|(code, _)| code != UNKNOWN_OP),
                "{:?} {}: {:?}",
                door,
                known,
                refusal
            );
            if matches!(door, Door::Apply) && known == "insert" {
                prop_assert_eq!(refusal, None);
                prop_assert_eq!(self.engine.outbox_depth().expect("depth"), depth + 1);
            }
            return Ok(());
        }

        let Some((code, msg)) = refusal else {
            return Err(TestCaseError::fail(format!("{door:?} took the op {op:?}")));
        };
        if !matches!(door, Door::Call) {
            prop_assert_eq!(code, UNKNOWN_OP, "{:?} {:?}", door, op);
            prop_assert!(msg.contains(text.unwrap_or_default()), "{:?}: {}", op, msg);
        }
        if op.is_none() {
            prop_assert!(msg.contains("<missing>"), "{}", msg);
        }
        prop_assert_eq!(self.engine.outbox_depth().expect("depth"), depth);
        prop_assert_eq!(self.rows(), rows);
        Ok(())
    }
}

#[test]
fn only_the_three_ops_are_accepted_and_a_refused_one_writes_nothing() {
    let ops = OpEngine {
        engine: created(),
        next_pk: std::cell::Cell::new(0),
    };
    let fixed = [
        "insert", "update", "delete", "", "upsert", "INSERT", "select", "Insert", "Update",
        "Delete", " insert", "update ", "delete\0", "inserts", "updat", "elete",
    ];
    for door in [Door::Apply, Door::ApplyWhere, Door::Call] {
        for op in fixed {
            ops.check(door, Some(&json!(op))).expect("pinned op");
        }
    }
    for op in [None, Some(json!(null)), Some(json!(7)), Some(json!([]))] {
        ops.check(Door::Apply, op.as_ref()).expect("pinned op");
    }

    TestRunner::new(ProptestConfig::with_cases(256))
        .run(&door_and_op(), |(door, op)| ops.check(door, op.as_ref()))
        .unwrap();
}

// MARK: - JSON arguments

fn any_text() -> impl Strategy<Value = String> {
    prop::collection::vec(any::<char>(), 0..6).prop_map(String::from_iter)
}

fn any_scalar() -> impl Strategy<Value = Value> {
    prop_oneof![
        Just(Value::Null),
        any::<bool>().prop_map(Value::from),
        any::<i64>().prop_map(Value::from),
        any_text().prop_map(Value::from),
    ]
}

fn any_json() -> impl Strategy<Value = Value> {
    any_scalar().prop_recursive(3, 24, 4, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 0..4).prop_map(Value::Array),
            prop::collection::btree_map(any_text(), inner, 0..4)
                .prop_map(|fields| Value::Object(fields.into_iter().collect())),
        ]
    })
}

const SPECIAL_ARGUMENTS: [&str; 10] = [
    "",
    " ",
    "\n\t ",
    "null",
    "{}",
    "{ }",
    "[]",
    "[ ]",
    r#"[{"kind":"eq","column":"done","value":false}]"#,
    r#"[{"kind":"eq","column":"done"}]"#,
];

/// One argument text: arbitrary JSON compact or pretty in whitespace, a special text, or JSON cut short.
fn argument_text() -> impl Strategy<Value = String> {
    let pad = prop::sample::select(vec!["", " ", "\n", "\t  "]);
    let printed = || {
        (any_json(), any::<bool>()).prop_map(|(value, pretty)| {
            if pretty {
                serde_json::to_string_pretty(&value).expect("json")
            } else {
                value.to_string()
            }
        })
    };
    prop_oneof![
        3 => (pad.clone(), printed(), pad).prop_map(|(before, text, after)| format!("{before}{text}{after}")),
        2 => prop::sample::select(SPECIAL_ARGUMENTS.to_vec()).prop_map(str::to_string),
        1 => (printed(), any::<prop::sample::Index>()).prop_map(|(text, cut)| {
            let letters: Vec<char> = text.chars().collect();
            letters[..cut.index(letters.len())].iter().collect()
        }),
    ]
}

/// An `apply_where` options object, each member present or absent.
fn options_object() -> impl Strategy<Value = Map<String, Value>> {
    let cap = prop::sample::select(vec![
        json!(null),
        json!(-1),
        json!(0),
        json!(4_294_967_295_u64),
        json!(4_294_967_296_u64),
        json!(1.5),
    ]);
    let returning = prop_oneof![any_json(), any::<bool>().prop_map(Value::from)];
    let cardinality = prop_oneof![
        any_text().prop_map(Value::from),
        prop::sample::select(vec![json!(null), json!("single"), json!("maybeSingle")]),
    ];
    let unknown = any_scalar();
    (
        prop::option::of(cap),
        prop::option::of(returning),
        prop::option::of(cardinality),
        prop::option::weighted(0.2, unknown),
    )
        .prop_map(|(cap, returning, cardinality, unknown)| {
            [
                ("max_affected", cap),
                ("returning", returning),
                ("cardinality", cardinality),
                ("maxAffected", unknown),
            ]
            .into_iter()
            .filter_map(|(key, value)| value.map(|value| (key.to_string(), value)))
            .collect()
        })
}

fn check_argument(text: &str) -> Result<(), TestCaseError> {
    let trimmed = text.trim();
    let value = if trimmed.is_empty() {
        Ok(Value::Null)
    } else {
        serde_json::from_str::<Value>(trimmed)
    };
    let object = match &value {
        Ok(Value::Null) => Some(Map::new()),
        Ok(Value::Object(map)) => Some(map.clone()),
        _ => None,
    };
    let optional = match &value {
        Ok(Value::Null) => Some(None),
        Ok(Value::Object(map)) => Some((!map.is_empty()).then(|| map.clone())),
        _ => None,
    };
    let filters = match &value {
        Ok(Value::Null) => Some(Vec::new()),
        _ => serde_json::from_str::<Vec<Filter>>(trimmed).ok(),
    };
    let refused = |KizunaSyncFfiError::Engine { code, .. }| code;

    prop_assert_eq!(
        parse_object(text).map_err(refused),
        object.ok_or("JSON".to_string()),
        "object {:?}",
        text
    );
    prop_assert_eq!(
        parse_optional_object(text).map_err(refused),
        optional.ok_or("JSON".to_string()),
        "optional object {:?}",
        text
    );
    prop_assert_eq!(
        parse_filters(text).map_err(refused),
        filters.ok_or("JSON".to_string()),
        "filters {:?}",
        text
    );
    Ok(())
}

fn check_options(object: &Map<String, Value>) -> Result<(), TestCaseError> {
    let present = |key: &str| object.get(key).filter(|value| !value.is_null());
    let wrong: Vec<&String> = object
        .iter()
        .filter(|(_, value)| !value.is_null())
        .filter(|(key, value)| match key.as_str() {
            "max_affected" => value.as_u64().is_none_or(|cap| cap > 4_294_967_295),
            "returning" => !value.is_boolean(),
            "cardinality" => !["single", "maybeSingle"].map(Value::from).contains(value),
            _ => true,
        })
        .map(|(key, _)| key)
        .collect();

    match parse_apply_where_options(&Value::Object(object.clone()).to_string()) {
        Ok(options) => {
            prop_assert!(wrong.is_empty(), "{:?} kept", object);
            prop_assert_eq!(
                options.max_affected.map(u64::from),
                present("max_affected").and_then(Value::as_u64)
            );
            prop_assert_eq!(
                options.returning,
                present("returning") == Some(&Value::Bool(true))
            );
            let terminal = options.cardinality.map(|cardinality| match cardinality {
                WriteCardinality::Single => "single",
                WriteCardinality::MaybeSingle => "maybeSingle",
                _ => "other",
            });
            prop_assert_eq!(terminal, present("cardinality").and_then(Value::as_str));
        }
        Err(KizunaSyncFfiError::Engine { code, msg }) => {
            prop_assert_eq!(code, "JSON");
            prop_assert!(
                wrong.iter().any(|key| msg.contains(key.as_str())),
                "{:?}: {}",
                object,
                msg
            );
        }
    }
    Ok(())
}

#[test]
fn json_arguments_are_absent_exact_or_refused() {
    for text in SPECIAL_ARGUMENTS {
        check_argument(text).expect("pinned argument");
    }
    for cap in [
        json!(-1),
        json!(0),
        json!(4_294_967_295_u64),
        json!(4_294_967_296_u64),
        json!(1.5),
    ] {
        check_options(&Map::from_iter([("max_affected".to_string(), cap)])).expect("pinned cap");
    }

    TestRunner::new(ProptestConfig::with_cases(512))
        .run(&(argument_text(), options_object()), |(text, object)| {
            check_argument(&text)?;
            check_options(&object)
        })
        .unwrap();
}
