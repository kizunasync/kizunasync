//! Synthetic offline workloads on independent, reopenable replicas.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod attachment_fixtures;

use async_trait::async_trait;
use attachment_fixtures::{page, sign_in};
use kizunasync_engine::{
    AttachmentSpec, ConflictMode, DEFAULT_ATTACHMENT_ATTEMPTS, EngineConfig, EngineDeps,
    ScriptedRemote, SyncEngine, SyncMode, TableConfig,
};
use kizunasync_protocol::{Op, PushResponse, RowChange, Verdict};
use kizunasync_query::{OrderBy, QueryPlan, QueryResult};
use kizunasync_store::{AttachmentState, LocalMutation, LocalStore};
use kizunasync_transfer::{
    ConfirmMeta, ObjectTarget, Transfer, TransferError, UploadProgress, UploadTarget, sha256_hex,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

fn id(label: &str) -> String {
    let digest = sha256_hex(format!("inksquad-kizuna-pilot-fixture-v1\0{label}").as_bytes());
    let bytes = u128::from_str_radix(&digest[..32], 16)
        .unwrap()
        .to_be_bytes();
    uuid::Builder::from_random_bytes(bytes)
        .into_uuid()
        .to_string()
}

fn client(path: &Path, device: &str, owner: &str, remote: Arc<ScriptedRemote>) -> SyncEngine {
    std::fs::create_dir_all(path).unwrap();
    let table = TableConfig {
        bucket_column: "owner_id".into(),
        bucket_params: json!({"owner_id": owner}).as_object().unwrap().clone(),
        bucket_owner: true,
        attachments: BTreeMap::from([(
            "drawing".into(),
            AttachmentSpec {
                owner_column: "owner_id".into(),
                storage_bucket: "drawings".into(),
            },
        )]),
        soft_delete_column: None,
        sync_mode: SyncMode::ReadWrite,
        conflict_mode: ConflictMode::Arrival,
        key: vec!["id".into()],
    };
    let engine = SyncEngine::new(
        LocalStore::open_path(path.join("pilot.db")).unwrap(),
        EngineConfig {
            client_id: id(device),
            schema_version: 1,
            default_limit: None,
            tables: BTreeMap::from([("items".into(), table)]),
            attachment_attempts: DEFAULT_ATTACHMENT_ATTEMPTS,
        },
        remote,
        EngineDeps::default(),
    )
    .with_attachment_root(path.join("attachments"));
    sign_in(&engine, owner);
    engine
}

fn insert(engine: &SyncEngine, key: &str, values: Value) {
    let Value::Object(columns) = values else {
        panic!("expected fields")
    };
    engine
        .apply(LocalMutation {
            table: "items".into(),
            pk: key.into(),
            op: Op::Insert,
            columns,
            transforms: None,
            precondition: None,
            batch_id: None,
            hlc: None,
            mutation_id: Some(id(&format!("insert:{key}"))),
        })
        .unwrap();
}

#[tokio::test]
async fn offline_edits_reopen_and_push_in_two_exact_slices() {
    let dir = tempfile::tempdir().unwrap();
    let owner = id("owner:pending-edits");
    let remote = Arc::new(ScriptedRemote::new());
    {
        let engine = client(dir.path(), "a", &owner, remote.clone());
        for index in 0..501 {
            let key = id(&format!("pending-edit:{index}"));
            insert(
                &engine,
                &key,
                json!({"body": format!("pending-edit\0{index}")}),
            );
        }
    }
    let engine = client(dir.path(), "a", &owner, remote.clone());
    assert_eq!(engine.get_outbox_depth().unwrap(), 501);
    let mut bytes = Vec::new();
    for size in [500, 1] {
        engine.push_once().await.unwrap();
        let request = remote.last_push.lock().unwrap().take().unwrap();
        assert_eq!(request.batch.mutations.len(), size);
        for (index, mutation) in request.batch.mutations.into_iter().enumerate() {
            let index = if size == 1 { 500 } else { index };
            assert_eq!(mutation.pk, id(&format!("pending-edit:{index}")));
            assert_eq!(mutation.columns["owner_id"], owner);
            bytes.extend_from_slice(mutation.columns["body"].as_str().unwrap().as_bytes());
        }
    }
    assert_eq!(
        sha256_hex(&bytes),
        "f2b567a760dcf78569910427a1986cee69e764c4c7b634435c1b862fb01718ce"
    );
    engine.sync_push().await.unwrap();
    assert!(remote.last_push.lock().unwrap().is_none());
    drop(engine);
    let reopened = client(dir.path(), "a", &owner, remote);
    assert_eq!(reopened.get_outbox_depth().unwrap(), 0);
    assert_eq!(reopened.read_all_rows("items").unwrap().len(), 501);
}

#[test]
fn the_twenty_first_tied_image_stays_on_the_second_page_after_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let owner = id("owner:tied-images");
    let remote = Arc::new(ScriptedRemote::new());
    {
        let engine = client(dir.path(), "person", &owner, remote.clone());
        for i in 0..21 {
            let key = id(&format!("tied-image:{i:02}"));
            insert(
                &engine,
                &key,
                json!({"created_at": "1970-01-01T00:00:00.000Z", "body": format!("tied-image\0{i}")}),
            );
        }
    }
    let engine = client(dir.path(), "person", &owner, remote);
    let mut bytes = Vec::new();
    for (offset, expected) in [(0, 20), (20, 1)] {
        let plan = QueryPlan {
            orders: ["created_at", "id"]
                .map(|column| OrderBy {
                    column: column.into(),
                    ascending: false,
                    nulls_first: None,
                })
                .to_vec(),
            limit: Some(20),
            offset: Some(offset),
            ..QueryPlan::default()
        };
        let QueryResult::Many(rows) = engine.query("items", &plan).unwrap() else {
            panic!("expected rows")
        };
        assert_eq!(rows.len(), expected);
        for row in rows {
            bytes.extend_from_slice(row["body"].as_str().unwrap().as_bytes());
        }
    }
    assert_eq!(
        sha256_hex(&bytes),
        "6e0319fa1774fcb7869859a013c6e7ca60730520edbba3d56f8a32797057db0e"
    );
}

#[test]
fn empty_artist_and_staff_stores_share_no_pending_rows() {
    let dir = tempfile::tempdir().unwrap();
    let accounts = [
        ("artist", vec!["inkboard", "layer"]),
        ("staff", vec!["preference"]),
        ("empty", vec![]),
    ];
    for (name, records) in &accounts {
        let engine = client(
            &dir.path().join(name),
            name,
            &id(&format!("owner:{name}")),
            Arc::default(),
        );
        for kind in records {
            insert(
                &engine,
                &id(&format!("owner:{name}:{kind}")),
                json!({"kind": kind}),
            );
        }
    }
    for (name, records) in accounts {
        let owner = id(&format!("owner:{name}"));
        let engine = client(&dir.path().join(name), name, &owner, Arc::default());
        assert_eq!(engine.get_outbox_depth().unwrap(), records.len());
        assert_eq!(engine.read_all_rows("items").unwrap().len(), records.len());
        for kind in records {
            let entry = engine
                .read_row("items", &id(&format!("owner:{name}:{kind}")))
                .unwrap()
                .unwrap();
            assert_eq!(entry.columns["owner_id"], owner);
            assert_eq!(entry.columns["kind"], kind);
        }
    }
}

#[tokio::test]
async fn successive_catalog_documents_keep_unknown_fields_and_stable_keys() {
    let dir = tempfile::tempdir().unwrap();
    let owner = id("owner:catalog");
    let remote = Arc::new(ScriptedRemote::new());
    let catalog = id("catalog");
    let ink = id("catalog-ink");
    for (seq, name, ext, extra, color) in [
        ("1", "One", "png", "a", "#111111"),
        ("2", "Two", "jpg", "b", "#222222"),
        ("3", "One", "png", "a", "#111111"),
    ] {
        let rows = json!([{"i": catalog, "n": name, "a": name.to_lowercase(), "o": 0, "e": ext,
            "f": format!("{catalog}.{ext}"), "x": format!("note-{extra}"),
            "k": [{"i": ink, "n": name, "h": color, "e": ext, "y": format!("ink-{extra}")}]}]);
        let doc = if seq == "3" {
            json!({"catalogs": rows})
        } else {
            rows
        };
        remote.enqueue_pull(page(
            seq,
            vec![RowChange {
                table: "items".into(),
                pk: catalog.clone(),
                seq: seq.into(),
                deleted: false,
                columns: json!({"id": catalog, "owner_id": owner, "doc": doc})
                    .as_object()
                    .unwrap()
                    .clone(),
            }],
            vec![],
        ));
        {
            let engine = client(dir.path(), "viewer", &owner, remote.clone());
            engine.pull_once().await.unwrap();
        }
        let reopened = client(dir.path(), "viewer", &owner, remote.clone());
        assert_eq!(reopened.get_checkpoint().unwrap(), seq);
        assert_eq!(
            reopened
                .read_row("items", &catalog)
                .unwrap()
                .unwrap()
                .columns["doc"],
            doc
        );
    }
}

#[derive(Default)]
struct Objects {
    data: Mutex<BTreeMap<String, Vec<u8>>>,
    confirmed: Mutex<BTreeMap<String, String>>,
    metadata_calls: AtomicUsize,
    downloads: AtomicUsize,
}

#[async_trait]
impl Transfer for Objects {
    fn supports_resumable(&self) -> bool {
        false
    }

    async fn upload_single_shot(
        &self,
        target: &UploadTarget,
        bytes: &[u8],
    ) -> Result<(), TransferError> {
        assert_eq!(target.bucket, "drawings");
        assert!(
            self.data
                .lock()
                .unwrap()
                .insert(target.path.clone(), bytes.to_owned())
                .is_none()
        );
        Ok(())
    }

    async fn upload_resumable(
        &self,
        _: &UploadTarget,
        _: &[u8],
        _: u64,
        _: Option<&str>,
    ) -> Result<UploadProgress, TransferError> {
        panic!("small drawings fit in one request")
    }

    async fn confirm(
        &self,
        target: &ObjectTarget,
        meta: &ConfirmMeta,
        table: &str,
    ) -> Result<(), TransferError> {
        assert_eq!(table, "items");
        let files = self.data.lock().unwrap();
        let data = &files[&target.path];
        assert_eq!(meta.sha256, sha256_hex(data));
        assert_eq!(meta.size, data.len() as u64);
        assert!(
            self.confirmed
                .lock()
                .unwrap()
                .insert(target.path.clone(), meta.sha256.clone())
                .is_none()
        );
        Ok(())
    }

    async fn metadata(&self, target: &ObjectTarget) -> Result<Option<String>, TransferError> {
        self.metadata_calls.fetch_add(1, Ordering::SeqCst);
        Ok(self.confirmed.lock().unwrap().get(&target.path).cloned())
    }

    async fn download(
        &self,
        target: &ObjectTarget,
        path: &str,
        digest: Option<&str>,
    ) -> Result<(), TransferError> {
        self.downloads.fetch_add(1, Ordering::SeqCst);
        let files = self.data.lock().unwrap();
        let bytes = &files[&target.path];
        assert_eq!(digest.unwrap(), sha256_hex(bytes));
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // Replacement requires the queue to release its staging handle first.
            drop(
                std::fs::OpenOptions::new()
                    .read(true)
                    .share_mode(0)
                    .open(path)
                    .expect("an atomic path adapter needs exclusive access"),
            );
        }
        kizunasync_transfer::atomic_write(Path::new(path), bytes)
    }

    async fn remove(&self, target: &ObjectTarget) -> Result<(), TransferError> {
        self.data.lock().unwrap().remove(&target.path);
        self.confirmed.lock().unwrap().remove(&target.path);
        Ok(())
    }
}

fn stage(engine: &SyncEngine, path: &Path, key: &str, owner: &str, bytes: &[u8]) -> String {
    let source = path.join("picked.bin");
    std::fs::write(&source, bytes).unwrap();
    let row = json!({"id": key, "owner_id": owner});
    if engine.read_row("items", key).unwrap().is_none() {
        engine
            .seed_row("items", key, row.as_object().unwrap(), "1")
            .unwrap();
    }
    let file = engine
        .from_file("items", "drawing", key, source.to_str().unwrap(), None)
        .unwrap();
    assert_eq!(sha256_hex(bytes), file.sha256);
    assert_eq!(std::fs::read(&file.local_path).unwrap(), bytes);
    file.reference
}

#[tokio::test]
async fn thirty_three_files_survive_offline_reopen_and_finish_in_two_drives() {
    let dir = tempfile::tempdir().unwrap();
    let owner = id("owner:uploads");
    let objects = Arc::new(Objects::default());
    let mut references = Vec::new();
    {
        let engine = client(dir.path(), "a", &owner, Arc::default());
        for i in 0..33 {
            let key = id(&format!("upload:{i}"));
            references.push(stage(
                &engine,
                dir.path(),
                &key,
                &owner,
                format!("upload\0{i}").as_bytes(),
            ));
        }
        assert_eq!(engine.get_outbox_depth().unwrap(), 33);
    }
    for n in [32, 33] {
        let engine = client(dir.path(), "a", &owner, Arc::default()).with_transfer(objects.clone());
        engine.sync().await.unwrap();
        assert_eq!(engine.get_outbox_depth().unwrap(), 0);
        assert_eq!(objects.confirmed.lock().unwrap().len(), n);
        assert_eq!(engine.pending_attachments("upload").unwrap().len(), 33 - n);
    }
    let files = objects.data.lock().unwrap();
    let bytes = references
        .iter()
        .flat_map(|key| files[key].iter().copied())
        .collect::<Vec<_>>();
    assert_eq!(
        sha256_hex(&bytes),
        "f720fb87a0691d38a26d0ffa92d709e1cbb9575d1ce9fa6b1c3b8578864aef90"
    );
}

fn respond_to_update(sender: &SyncEngine, outbound: &ScriptedRemote, key: &str) {
    // The SQL pack returns the full readable row after an update.
    let after = sender.read_row("items", key).unwrap().unwrap().columns;
    outbound.enqueue_push(PushResponse {
        verdicts: Some(vec![Verdict {
            mutation_id: sender.list_outbox(1).unwrap()[0].mutation_id.clone(),
            verdict: "applied".into(),
            reason: None,
            server_row: Some(after),
        }]),
        signal: None,
        batch: None,
    });
}

#[tokio::test]
async fn a_second_client_receives_each_drawing_byte_for_byte_and_reuses_verified_downloads() {
    let dir = tempfile::tempdir().unwrap();
    let owner = id("owner:artist");
    let key = id("owner:artist:inkboard");
    let writer = dir.path().join("writer");
    let viewer = dir.path().join("viewer");
    let outbound = Arc::new(ScriptedRemote::new());
    let inbound = Arc::new(ScriptedRemote::new());
    let objects = Arc::new(Objects::default());
    let mut previous = None;
    for version in 1_u8..=3 {
        let seq = (version + 1).to_string();
        let mut bytes = vec![0_u8; 256 * 1024];
        bytes[0] = 0xff;
        bytes[65_535] = version;
        bytes[262_143] = 0x80;
        let reference = {
            let engine = client(&writer, "a", &owner, outbound.clone());
            let reference = stage(&engine, &writer, &key, &owner, &bytes);
            assert_eq!(engine.get_outbox_depth().unwrap(), 1);
            reference
        };
        {
            let sender =
                client(&writer, "a", &owner, outbound.clone()).with_transfer(objects.clone());
            respond_to_update(&sender, &outbound, &key);
            sender.sync().await.unwrap();
            assert_eq!(
                sender.get_attachment(&reference).unwrap().unwrap().state,
                AttachmentState::Synced
            );
            assert_eq!(sender.get_outbox_depth().unwrap(), 0);
        }
        let pushed = outbound.last_push.lock().unwrap().take().unwrap();
        assert_eq!(pushed.batch.mutations.len(), 1);
        let mutation = &pushed.batch.mutations[0];
        assert_eq!(mutation.pk, key);
        assert_eq!(mutation.columns["drawing"], reference);
        let mut columns = mutation.columns.clone();
        columns.insert("owner_id".into(), json!(owner));
        columns.insert("id".into(), json!(key));
        inbound.enqueue_pull(page(
            &seq,
            vec![RowChange {
                table: mutation.table.clone(),
                pk: mutation.pk.clone(),
                seq: seq.clone(),
                columns,
                deleted: false,
            }],
            vec![],
        ));
        {
            let receiver =
                client(&viewer, "b", &owner, inbound.clone()).with_transfer(objects.clone());
            receiver.sync_pull().await.unwrap();
            let fields = receiver.read_row("items", &key).unwrap().unwrap().columns;
            assert_eq!(fields["drawing"], reference);
            assert_ne!(previous.as_ref(), Some(&reference));
            let path = receiver
                .resolve_download(&reference)
                .await
                .unwrap()
                .unwrap_or_else(|| {
                    panic!(
                        "drawing {version} unavailable: {:?}",
                        receiver.get_attachment(&reference)
                    )
                });
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
            for _ in 0..100 {
                assert_eq!(
                    receiver
                        .resolve_download(&reference)
                        .await
                        .unwrap()
                        .as_ref(),
                    Some(&path)
                );
            }
        }
        let reopened = client(&viewer, "b", &owner, inbound.clone());
        let local = reopened
            .resolve_download(&reference)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(std::fs::read(local).unwrap(), bytes);
        assert_eq!(
            objects.downloads.load(Ordering::SeqCst),
            usize::from(version)
        );
        assert_eq!(
            objects.metadata_calls.load(Ordering::SeqCst),
            usize::from(version)
        );
        previous = Some(reference);
    }
}
