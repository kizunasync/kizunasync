//! A large upload over an engine, a store on a file and the Storage adapter,
//! cut, refused, shortened, killed and restarted against a fake server.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use async_trait::async_trait;
use kizunasync_engine::{
    ConflictMode, EngineConfig, EngineDeps, EnqueueUpload, MapAttachmentBytes, ScriptedRemote,
    SyncEngine, SyncMode, TableConfig,
};
use kizunasync_protocol::Op;
use kizunasync_remote_http::{
    HttpError, HttpMethod, HttpRequest, HttpResponse, HttpTransport, TusConfig, TusTransfer,
};
use kizunasync_store::{AttachmentState, LocalMutation, LocalStore};
use kizunasync_transfer::TUS_CHUNK_SIZE;
use proptest::prelude::*;
use proptest::test_runner::TestCaseError;
use serde_json::{Map, json};
use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

const REFERENCE: &str = "u1/p1/big.bin";
const LOCAL_PATH: &str = "/sandbox/big.bin";
const PROJECT: &str = "https://abc.supabase.co";
/// The access token of user `u1`, whose signature is never checked.
const SESSION: &str = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1MSIsInJvbGUiOiJhdXRoZW50aWNhdGVkIn0.c2lnbmF0dXJl";

/// What one PATCH meets; `u64` picks how much of the chunk the server keeps.
#[derive(Debug, Clone, Copy)]
enum Fault {
    LostBeforeDelivery,
    KeptThenLost(u64),
    KeptThenServerError(u64),
    KeptShort(u64),
    KeptThenKilled(u64),
    SessionDropped { gone: bool },
}

struct Session {
    url: String,
    metadata: String,
    length: u64,
    bytes: Vec<u8>,
    dropped: Option<u16>,
}

struct Server {
    db: PathBuf,
    payload: Vec<u8>,
    upsert: bool,
    faults: VecDeque<Fault>,
    sessions: Vec<Session>,
    drops: usize,
    confirms: usize,
    violations: Vec<String>,
}

/// How the transport answers: at once, or never.
enum Reply {
    Answer(Result<HttpResponse, HttpError>),
    Never,
}

fn answer(status: u16, headers: Vec<(String, String)>) -> Reply {
    Reply::Answer(Ok(HttpResponse {
        status,
        headers,
        body: b"{}".to_vec(),
    }))
}

fn lost() -> Reply {
    Reply::Answer(Err(HttpError::Transport("connection lost".into())))
}

impl Server {
    fn handle(&mut self, request: &HttpRequest) -> Reply {
        if request.url.contains("/rpc/attachment_confirm") {
            self.confirms += 1;
            if self.sessions.last().is_none_or(|s| s.bytes != self.payload) {
                self.violations.push("confirmed a partial object".into());
            }
            return answer(200, Vec::new());
        }
        if matches!(request.method, HttpMethod::Post | HttpMethod::Patch)
            && (request.header("x-upsert") == Some("true")) != self.upsert
        {
            self.violations
                .push(format!("x-upsert on {:?}", request.method));
        }
        match request.method {
            HttpMethod::Post => self.create(request),
            HttpMethod::Head => self.head(&request.url),
            HttpMethod::Patch => self.patch(request),
            HttpMethod::Get | HttpMethod::Delete => answer(405, Vec::new()),
        }
    }

    fn create(&mut self, request: &HttpRequest) -> Reply {
        let url = format!(
            "https://abc.storage.supabase.co/upload/resumable/{}",
            self.sessions.len()
        );
        self.sessions.push(Session {
            url: url.clone(),
            metadata: request.header("Upload-Metadata").unwrap().to_string(),
            length: request.header("Upload-Length").unwrap().parse().unwrap(),
            bytes: Vec::new(),
            dropped: None,
        });
        answer(201, vec![("Location".into(), url)])
    }

    fn head(&self, url: &str) -> Reply {
        let session = self.sessions.iter().find(|s| s.url == url).unwrap();
        if let Some(status) = session.dropped {
            return answer(status, Vec::new());
        }
        answer(
            200,
            vec![
                ("Upload-Metadata".into(), session.metadata.clone()),
                ("Upload-Offset".into(), session.bytes.len().to_string()),
                ("Upload-Length".into(), session.length.to_string()),
            ],
        )
    }

    /// The session URL the row holds, as a second connection to the file reads it.
    fn stored_session(&self) -> Option<String> {
        kizunasync_db::Connection::open(&self.db)
            .unwrap()
            .query_row(
                "SELECT tus_url FROM _kizunasync_attachments WHERE ref = ?1",
                [REFERENCE],
                |row| row.get::<_, Option<String>>(0),
            )
            .unwrap()
    }

    fn patch(&mut self, request: &HttpRequest) -> Reply {
        if self.stored_session().as_deref() != Some(request.url.as_str()) {
            self.violations
                .push(format!("{} is not the stored session", request.url));
        }
        let fault = self.faults.pop_front();
        let session = self
            .sessions
            .iter_mut()
            .find(|s| s.url == request.url)
            .unwrap();
        let offset: usize = request.header("Upload-Offset").unwrap().parse().unwrap();
        if session.dropped.is_some() || offset != session.bytes.len() {
            self.violations.push(format!(
                "PATCH at {offset} of a session holding {}",
                session.bytes.len()
            ));
            return answer(409, Vec::new());
        }
        let sent = request.body.len() as u64;
        let keep = |some: u64, from: u64| usize::try_from(from + some % (sent + 1 - from)).unwrap();
        match fault {
            None => {
                session.bytes.extend_from_slice(&request.body);
                let held = session.bytes.len().to_string();
                answer(204, vec![("Upload-Offset".into(), held)])
            }
            Some(Fault::LostBeforeDelivery) => lost(),
            Some(Fault::KeptThenLost(some)) => {
                session
                    .bytes
                    .extend_from_slice(&request.body[..keep(some, 0)]);
                lost()
            }
            Some(Fault::KeptThenServerError(some)) => {
                session
                    .bytes
                    .extend_from_slice(&request.body[..keep(some, 0)]);
                answer(500, Vec::new())
            }
            Some(Fault::KeptShort(some)) => {
                session
                    .bytes
                    .extend_from_slice(&request.body[..keep(some, 1)]);
                let held = session.bytes.len().to_string();
                answer(204, vec![("Upload-Offset".into(), held)])
            }
            Some(Fault::KeptThenKilled(some)) => {
                session
                    .bytes
                    .extend_from_slice(&request.body[..keep(some, 0)]);
                Reply::Never
            }
            Some(Fault::SessionDropped { gone }) => {
                session.dropped = Some(if gone { 410 } else { 404 });
                self.drops += 1;
                answer(if gone { 410 } else { 404 }, Vec::new())
            }
        }
    }
}

struct FaultyTransport {
    server: Arc<Mutex<Server>>,
    killed: Arc<Notify>,
}

#[async_trait]
impl HttpTransport for FaultyTransport {
    async fn execute(&self, request: HttpRequest) -> Result<HttpResponse, HttpError> {
        let reply = self.server.lock().unwrap().handle(&request);
        match reply {
            Reply::Answer(settled) => settled,
            Reply::Never => {
                self.killed.notify_one();
                std::future::pending().await
            }
        }
    }
}

/// One run of the app: a new adapter and a new engine over the same file.
fn start_app(server: &Arc<Mutex<Server>>, killed: &Arc<Notify>) -> SyncEngine {
    let (db, upsert) = {
        let server = server.lock().unwrap();
        (server.db.clone(), server.upsert)
    };
    let mut config = TusConfig::new(PROJECT, "unused").with_single_shot_max_bytes(16);
    config.upsert = upsert;
    let transport = Arc::new(FaultyTransport {
        server: server.clone(),
        killed: killed.clone(),
    });
    let engine =
        engine_over(&db).with_transfer(Arc::new(TusTransfer::with_transport(config, transport)));
    engine.set_remote_access_token(Some(SESSION.into()));
    engine.recover_in_flight_attachments().unwrap();
    engine
}

fn engine_over(db: &Path) -> SyncEngine {
    let mut bucket_params = Map::new();
    bucket_params.insert("owner_id".into(), json!("u1"));
    let tables = BTreeMap::from([(
        "todos".to_string(),
        TableConfig {
            bucket_column: "owner_id".into(),
            bucket_params,
            bucket_owner: false,
            attachments: BTreeMap::new(),
            soft_delete_column: None,
            sync_mode: SyncMode::ReadWrite,
            conflict_mode: ConflictMode::Arrival,
            key: vec!["id".into()],
        },
    )]);
    SyncEngine::new(
        LocalStore::open_path(db).unwrap(),
        EngineConfig {
            tables,
            schema_version: 1,
            default_limit: None,
            attachment_attempts: 100,
            client_id: "c1".into(),
        },
        Arc::new(ScriptedRemote::new()),
        EngineDeps {
            now: Box::new(|| "2024-01-01T00:00:00.000Z".into()),
            uuid: Box::new(|| "00000000-0000-4000-8000-000000000001".into()),
            ..EngineDeps::default()
        },
    )
}

/// The row that carries the reference and the job that uploads its object.
fn queue_upload(engine: &SyncEngine, size: usize) {
    let mut columns = Map::new();
    columns.insert("owner_id".into(), json!("u1"));
    columns.insert("photo".into(), json!(REFERENCE));
    engine
        .apply(LocalMutation {
            table: "todos".into(),
            pk: "p1".into(),
            op: Op::Insert,
            columns,
            transforms: None,
            precondition: None,
            batch_id: None,
            hlc: None,
            mutation_id: Some("m1".into()),
        })
        .unwrap();
    engine
        .enqueue_upload(EnqueueUpload {
            reference: REFERENCE.into(),
            upload_id: "big".into(),
            table: "todos".into(),
            pk: "p1".into(),
            column: "photo".into(),
            bucket: "media".into(),
            owner: "u1".into(),
            local_path: LOCAL_PATH.into(),
            size: i64::try_from(size).unwrap(),
            sha256: None,
            content_type: None,
        })
        .unwrap();
}

fn fault() -> impl Strategy<Value = Fault> {
    prop_oneof![
        Just(Fault::LostBeforeDelivery),
        any::<u64>().prop_map(Fault::KeptThenLost),
        any::<u64>().prop_map(Fault::KeptThenServerError),
        any::<u64>().prop_map(Fault::KeptShort),
        any::<u64>().prop_map(Fault::KeptThenKilled),
        any::<bool>().prop_map(|gone| Fault::SessionDropped { gone }),
    ]
}

/// Queues `payload`, drives the queue once per entry of `restarts`, and checks what arrived.
fn upload_survives(
    payload: &[u8],
    upsert: bool,
    faults: Vec<Fault>,
    restarts: &[bool],
) -> Result<(), TestCaseError> {
    let directory = tempfile::tempdir()?;
    let server = Arc::new(Mutex::new(Server {
        db: directory.path().join("kizunasync.db"),
        payload: payload.to_vec(),
        upsert,
        faults: faults.into(),
        sessions: Vec::new(),
        drops: 0,
        confirms: 0,
        violations: Vec::new(),
    }));
    let killed = Arc::new(Notify::new());
    let bytes = Arc::new(MapAttachmentBytes::new());
    bytes.insert(LOCAL_PATH, payload.to_vec());
    let runtime = tokio::runtime::Builder::new_current_thread().build()?;

    let mut engine = start_app(&server, &killed);
    queue_upload(&engine, payload.len());
    for &restart in restarts {
        let was_killed = runtime.block_on(async {
            tokio::select! {
                driven = engine.drive_attachment_queue(bytes.clone(), 10) => {
                    driven.map(|_| false)
                }
                () = killed.notified() => Ok(true),
            }
        })?;
        if was_killed || restart {
            drop(engine);
            engine = start_app(&server, &killed);
        }
    }

    let row = engine.get_attachment(REFERENCE)?.unwrap();
    let server = server.lock().unwrap();
    prop_assert!(server.violations.is_empty(), "{:?}", server.violations);
    prop_assert_eq!(row.state, AttachmentState::Synced, "{:?}", row.error);
    prop_assert_eq!(&server.sessions.last().unwrap().bytes, payload);
    prop_assert_eq!(server.sessions.len(), 1 + server.drops);
    prop_assert_eq!(server.confirms, 1);
    Ok(())
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    #[test]
    fn a_large_upload_survives_every_cut_and_restart(
        payload in proptest::collection::vec(any::<u8>(), 17..=4096),
        upsert in any::<bool>(),
        faults in proptest::collection::vec(fault(), 0..12),
        restarts in proptest::collection::vec(any::<bool>(), 14),
    ) {
        upload_survives(&payload, upsert, faults, &restarts)?;
    }
}

#[test]
fn an_upload_around_one_chunk_resumes_after_a_lost_connection_and_a_restart()
-> Result<(), TestCaseError> {
    for size in [TUS_CHUNK_SIZE - 1, TUS_CHUNK_SIZE + 1] {
        let payload: Vec<u8> = (0..=250).cycle().take(usize::try_from(size)?).collect();
        let kept_half = Fault::KeptThenLost(TUS_CHUNK_SIZE / 2);
        upload_survives(&payload, false, vec![kept_half], &[true, false])?;
    }
    Ok(())
}
