//! Local work never waits for the network.
//!
//! The calls that pull or push (`sync`, `sync_push`, `sync_pull`,
//! `push_once`, `pull_once`), a remote attachment fetch and vacuum, and the
//! calls that must not interleave with them (`reset`, `seed_checkpoint`) take
//! the engine's gate and run one at a time.
//! Local reads and writes never take it, so they answer while a network call
//! awaits the remote. Every test drives its futures on one current-thread
//! runtime, the way a bridge drives one engine on one thread.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::attachment_fixtures::sign_in;
use crate::support::property::{check_cases, drive};
use crate::support::pull::{page, params};
use async_trait::async_trait;
use kizunasync_engine::{
    ConflictMode, DEFAULT_ATTACHMENT_ATTEMPTS, EngineConfig, EngineDeps, EngineError,
    EnqueueUpload, ProtocolRemote, SyncEngine, SyncMode, TableConfig, clock, rpc,
};
use kizunasync_protocol::{
    Conflict, Op, PullRequest, PullResponse, PushRequest, PushResponse, Verdict,
};
use kizunasync_store::{LocalMutation, LocalStore};
use kizunasync_transfer::{FakeTransfer, sha256_hex};
use proptest::prelude::*;
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::{Pin, pin};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::Poll;
use std::time::Duration;
use tokio::sync::{Notify, Semaphore};

/// How long a test waits for the engine before it fails instead of hanging.
const BOUND: Duration = Duration::from_secs(5);

// MARK: - A remote the test holds

/// A remote whose pulls wait until the test lets them through, counting how
/// many are in flight at once.
struct HeldRemote {
    /// One permit per pull the test lets through.
    released: Semaphore,
    /// Woken each time a pull reaches the remote.
    entered: Notify,
    in_flight: AtomicUsize,
    most_in_flight: AtomicUsize,
    pulls: Mutex<Vec<PullRequest>>,
    answers: Mutex<VecDeque<Result<PullResponse, EngineError>>>,
}

impl HeldRemote {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            released: Semaphore::new(0),
            entered: Notify::new(),
            in_flight: AtomicUsize::new(0),
            most_in_flight: AtomicUsize::new(0),
            pulls: Mutex::new(Vec::new()),
            answers: Mutex::new(VecDeque::new()),
        })
    }

    fn answer(&self, answer: Result<PullResponse, EngineError>) {
        self.answers.lock().unwrap().push_back(answer);
    }

    fn release(&self, pulls: usize) {
        self.released.add_permits(pulls);
    }

    fn pulls(&self) -> Vec<PullRequest> {
        self.pulls.lock().unwrap().clone()
    }

    fn last_pull(&self) -> PullRequest {
        self.pulls().pop().expect("a pull reached the remote")
    }
}

#[async_trait]
impl ProtocolRemote for HeldRemote {
    async fn pull(&self, req: PullRequest) -> Result<PullResponse, EngineError> {
        self.pulls.lock().unwrap().push(req);
        let now_in_flight = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        self.most_in_flight
            .fetch_max(now_in_flight, Ordering::SeqCst);
        self.entered.notify_one();

        self.released.acquire().await.unwrap().forget();
        self.in_flight.fetch_sub(1, Ordering::SeqCst);
        self.answers
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Ok(page("0", false, &[])))
    }

    async fn push(&self, req: PushRequest) -> Result<PushResponse, EngineError> {
        let verdicts = req
            .batch
            .mutations
            .iter()
            .map(|mutation| Verdict {
                mutation_id: mutation.mutation_id.clone(),
                verdict: "applied".into(),
                reason: None,
                server_row: Some(mutation.columns.clone()),
            })
            .collect();
        Ok(PushResponse {
            verdicts: Some(verdicts),
            signal: None,
            batch: None,
            unreadable: vec![],
        })
    }
}

// MARK: - Engines, pages, and calls

fn todos_config() -> EngineConfig {
    let mut tables = BTreeMap::new();
    tables.insert(
        "todos".to_string(),
        TableConfig {
            bucket_column: "owner_id".into(),
            bucket_params: params(&[("owner_id", "u1")]),
            bucket_owner: false,
            attachments: BTreeMap::new(),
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

/// `todos`, bucketed on `owner_id`, opened with `owner_id` set to `u1`.
fn engine(remote: &Arc<HeldRemote>) -> SyncEngine {
    SyncEngine::new(
        LocalStore::open_in_memory().unwrap(),
        todos_config(),
        Arc::clone(remote) as Arc<dyn ProtocolRemote>,
        EngineDeps {
            now: Box::new(|| "2024-01-01T00:00:00.000Z".into()),
            now_millis: Box::new(|| 1_704_067_200_000),
            ..EngineDeps::default()
        },
    )
}

fn insert(pk: &str) -> LocalMutation {
    LocalMutation {
        table: "todos".into(),
        pk: pk.into(),
        op: Op::Insert,
        columns: params(&[("owner_id", "u1"), ("title", "works on a plane")]),
        transforms: None,
        precondition: None,
        batch_id: None,
        hlc: None,
        mutation_id: Some(format!("m-{pk}")),
    }
}

fn local_pks(engine: &SyncEngine) -> Vec<String> {
    engine
        .read_local_rows("todos")
        .unwrap()
        .into_iter()
        .map(|row| row.pk)
        .collect()
}

/// One call through the JSON surface every bridge dispatches on, as its
/// decoded envelope.
async fn call(engine: &SyncEngine, method: &str, params: Value) -> Value {
    serde_json::from_str(&rpc::dispatch(engine, method, &params.to_string()).await).unwrap()
}

/// Poll `future` once and hand back what it answered, `Pending` included.
async fn poll_once<F: Future + Unpin>(future: &mut F) -> Poll<F::Output> {
    std::future::poll_fn(|cx| Poll::Ready(Pin::new(&mut *future).poll(cx))).await
}

// MARK: - Network calls run one at a time

/// The second sync reaches the remote only after the first one returned, so
/// the remote never holds two of this engine's pulls at once.
#[tokio::test]
async fn two_syncs_run_one_at_a_time() {
    let remote = HeldRemote::new();
    let engine = engine(&remote);

    let hold = async {
        remote.entered.notified().await;
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        assert_eq!(
            remote.pulls().len(),
            1,
            "the second sync reached the remote while the first one awaited it"
        );
        remote.release(2);
    };
    let (first, second, ()) = tokio::join!(engine.sync(), engine.sync(), hold);

    first.expect("first sync");
    second.expect("second sync");
    assert_eq!(remote.pulls().len(), 2);
    assert_eq!(remote.most_in_flight.load(Ordering::SeqCst), 1);
}

/// A write, a read and the queue depth answer through the bridge surface
/// while a sync awaits the remote, and the write survives the page the sync
/// commits after them.
#[tokio::test]
async fn local_calls_answer_while_a_sync_awaits_the_remote() {
    let remote = HeldRemote::new();
    remote.answer(Ok(page("5", false, &[("p1", "u1")])));
    let engine = engine(&remote);

    let local = async {
        remote.entered.notified().await;
        let mutation = serde_json::to_value(insert("p2")).unwrap();
        let applied = call(&engine, "apply", mutation).await;
        let read = call(&engine, "query", json!({ "table": "todos" })).await;
        let depth = call(&engine, "outbox_depth", json!({})).await;
        let direct = engine
            .query("todos", &kizunasync_query::QueryPlan::default())
            .unwrap();
        remote.release(1);
        (applied, read, depth, direct)
    };
    let (synced, (applied, read, depth, direct)) = tokio::time::timeout(BOUND, async {
        tokio::join!(call(&engine, "sync", json!({})), local)
    })
    .await
    .expect("a local call waited for the sync");

    assert_eq!(applied, json!({ "ok": true, "value": null }));
    assert_eq!(read["value"][0]["id"], json!("p2"), "{read}");
    assert_eq!(depth, json!({ "ok": true, "value": 1 }));
    assert_eq!(serde_json::to_value(direct).unwrap()[0]["id"], json!("p2"));
    assert_eq!(synced, json!({ "ok": true, "value": null }));
    assert_eq!(local_pks(&engine), vec!["p1", "p2"]);
    assert_eq!(engine.get_outbox_depth().unwrap(), 1);
}

/// A reset waits for the sync in flight, so it wipes the page that sync
/// commits instead of being overwritten by it.
#[tokio::test]
async fn reset_waits_for_the_sync_in_flight() {
    let remote = HeldRemote::new();
    remote.answer(Ok(page("5", false, &[("p1", "u1")])));
    let engine = engine(&remote);

    let local = async {
        remote.entered.notified().await;
        let mut reset = pin!(engine.reset());
        assert!(
            poll_once(&mut reset).await.is_pending(),
            "the reset ran while a sync awaited the remote"
        );
        remote.release(1);
        reset.await
    };
    let (synced, reset) = tokio::join!(engine.sync(), local);

    synced.expect("sync");
    reset.expect("reset");
    assert_eq!(local_pks(&engine), Vec::<String>::new());
    assert_eq!(engine.get_checkpoint().unwrap(), "0");
}

/// A seeded checkpoint waits for the pull in flight, so the pull's commit
/// cannot overwrite it.
#[tokio::test]
async fn seeding_a_checkpoint_waits_for_the_pull_in_flight() {
    let remote = HeldRemote::new();
    remote.answer(Ok(page("5", false, &[])));
    let engine = engine(&remote);

    let local = async {
        remote.entered.notified().await;
        let mut seed = pin!(engine.seed_checkpoint("42"));
        assert!(
            poll_once(&mut seed).await.is_pending(),
            "the seed ran while a pull awaited the remote"
        );
        remote.release(1);
        seed.await
    };
    let (pulled, seeded) = tokio::join!(engine.pull_once(), local);

    pulled.expect("pull");
    seeded.expect("seed");
    assert_eq!(engine.get_checkpoint().unwrap(), "42");
}

/// A cache miss waits for the sync in flight, so the attachment branch of that
/// sync can never reclaim the claim the download holds.
#[tokio::test]
async fn resolving_an_unknown_reference_waits_for_the_sync_in_flight() {
    let remote = HeldRemote::new();
    let engine = engine(&remote);

    let local = async {
        remote.entered.notified().await;
        let mut download = pin!(engine.resolve_download("u1/p1/photo.png"));
        assert!(
            poll_once(&mut download).await.is_pending(),
            "the download ran while a sync awaited the remote"
        );
        remote.release(1);
        download.await
    };
    let (synced, resolved) = tokio::join!(engine.sync(), local);

    synced.expect("sync");
    assert_eq!(resolved.expect("resolve"), None);
}

/// The vacuum waits for the sync in flight like every call that reaches
/// Storage.
#[tokio::test]
async fn vacuuming_waits_for_the_sync_in_flight() {
    let remote = HeldRemote::new();
    let engine = engine(&remote);

    let local = async {
        remote.entered.notified().await;
        let mut vacuum = pin!(engine.vacuum_attachments());
        assert!(
            poll_once(&mut vacuum).await.is_pending(),
            "the vacuum ran while a sync awaited the remote"
        );
        remote.release(1);
        vacuum.await
    };
    let (synced, vacuumed) = tokio::join!(engine.sync(), local);

    synced.expect("sync");
    vacuumed.expect("vacuum");
}

// MARK: - A scope replaced while a pull awaits

/// `set_bucket` answers while a pull awaits the remote, and a new value
/// replaces the scope that pull was asked under: the answer commits nothing,
/// and the next pull starts over from `"0"` under the new scope.
#[tokio::test]
async fn a_pull_answered_under_a_replaced_scope_commits_nothing() {
    let remote = HeldRemote::new();
    let engine = engine(&remote);
    engine.seed_checkpoint("3").await.unwrap();
    remote.answer(Ok(page("5", false, &[("a1", "u1")])));

    let rescope = async {
        remote.entered.notified().await;
        let answered = call(
            &engine,
            "set_bucket",
            json!({ "params": { "owner_id": "u2" } }),
        )
        .await;
        remote.release(1);
        answered
    };
    let (pulled, rescoped) = tokio::join!(call(&engine, "pull_once", json!({})), rescope);

    assert_eq!(rescoped, json!({ "ok": true, "value": null }));
    assert_eq!(pulled, json!({ "ok": true, "value": null }));
    assert!(
        local_pks(&engine).is_empty(),
        "the old scope's page committed"
    );
    assert_eq!(engine.get_checkpoint().unwrap(), "3");

    remote.answer(Ok(page("9", false, &[("b1", "u2")])));
    remote.release(1);
    engine.pull_once().await.expect("the new scope's bootstrap");

    let bootstrap = remote.last_pull();
    assert_eq!(bootstrap.cursor, "0");
    assert_eq!(bootstrap.buckets[0].params["owner_id"], json!("u2"));
    assert_eq!(local_pks(&engine), vec!["b1"]);
    assert_eq!(engine.get_checkpoint().unwrap(), "9");
}

/// A page of a longer sequence answered under the replaced scope is not
/// staged, and its keyset position does not replace the restart from `"0"`.
#[tokio::test]
async fn a_page_answered_under_a_replaced_scope_is_not_staged() {
    let remote = HeldRemote::new();
    let engine = engine(&remote);
    engine.seed_checkpoint("3").await.unwrap();
    remote.answer(Ok(page("4", true, &[("a1", "u1")])));

    let rescope = async {
        remote.entered.notified().await;
        engine
            .set_bucket_params(&params(&[("owner_id", "u2")]))
            .unwrap();
        remote.release(1);
    };
    let (pulled, ()) = tokio::join!(engine.pull_once(), rescope);
    pulled.expect("pull");

    remote.answer(Ok(page("9", false, &[("b1", "u2")])));
    remote.release(1);
    engine.pull_once().await.expect("the new scope's bootstrap");

    assert_eq!(remote.last_pull().cursor, "0");
    assert_eq!(local_pks(&engine), vec!["b1"]);
    assert_eq!(engine.get_checkpoint().unwrap(), "9");
}

/// A pull that fails after its scope was replaced leaves the restart armed:
/// the next pull still starts over from `"0"`.
#[tokio::test]
async fn a_pull_that_fails_under_a_replaced_scope_keeps_the_restart() {
    let remote = HeldRemote::new();
    let engine = engine(&remote);
    engine.seed_checkpoint("3").await.unwrap();
    remote.answer(Err(EngineError::remote("offline")));

    let rescope = async {
        remote.entered.notified().await;
        engine
            .set_bucket_params(&params(&[("owner_id", "u2")]))
            .unwrap();
        remote.release(1);
    };
    let (pulled, ()) = tokio::join!(engine.pull_once(), rescope);
    assert!(
        matches!(
            pulled,
            Err(EngineError::Remote {
                retryable: true,
                ..
            })
        ),
        "{pulled:?}"
    );

    remote.answer(Ok(page("9", false, &[("b1", "u2")])));
    remote.release(1);
    engine.pull_once().await.expect("the new scope's bootstrap");

    assert_eq!(remote.last_pull().cursor, "0");
    assert_eq!(local_pks(&engine), vec!["b1"]);
}

/// A sync whose scope was replaced while its pull awaited goes on to pull the
/// new scope from `"0"` before it returns.
#[tokio::test]
async fn a_sync_whose_scope_was_replaced_pulls_the_new_scope_before_it_returns() {
    let remote = HeldRemote::new();
    let engine = engine(&remote);
    engine.seed_checkpoint("3").await.unwrap();
    remote.answer(Ok(page("5", false, &[("a1", "u1")])));
    remote.answer(Ok(page("9", false, &[("b1", "u2")])));

    let rescope = async {
        remote.entered.notified().await;
        engine
            .set_bucket_params(&params(&[("owner_id", "u2")]))
            .unwrap();
        remote.release(1);
        remote.entered.notified().await;
        remote.release(1);
    };
    let (synced, ()) = tokio::time::timeout(BOUND, async { tokio::join!(engine.sync(), rescope) })
        .await
        .expect("the sync never pulled the new scope");
    synced.expect("sync");

    let pulls = remote.pulls();
    assert_eq!(pulls.len(), 2);
    assert_eq!(pulls[1].cursor, "0");
    assert_eq!(pulls[1].buckets[0].params["owner_id"], json!("u2"));
    assert_eq!(local_pks(&engine), vec!["b1"]);
    assert_eq!(engine.get_checkpoint().unwrap(), "9");
}

// MARK: - The clock is per dispatch

const SYNC_NOW: &str = "2021-05-05T05:05:05.000Z";
const SYNC_NOW_MS: i64 = 1_620_191_105_000;
const WRITE_NOW: &str = "2021-06-06T06:06:06.000Z";
const WRITE_NOW_MS: i64 = 1_622_959_566_000;

/// A write dispatched while a sync awaits the remote stamps the clock its own
/// request carried, and the sync, resumed after it, journals with the clock
/// the sync's request carried: two dispatches in flight on one thread never
/// read each other's time.
#[tokio::test]
async fn interleaved_dispatches_each_stamp_their_own_clock() {
    let remote = HeldRemote::new();
    let engine = SyncEngine::new(
        LocalStore::open_in_memory().unwrap(),
        todos_config(),
        Arc::clone(&remote) as Arc<dyn ProtocolRemote>,
        clock::deps(),
    );
    let mut conflicted = page("5", false, &[("p1", "u1")]);
    conflicted.conflicts = Some(vec![Conflict {
        table: "todos".into(),
        pk: "p1".into(),
        column_name: "owner_id".into(),
        loser_value: json!("u1"),
        winner_mutation_id: "peer-1".into(),
        conflict_mode: "arrival".into(),
        winner_seq: "5".into(),
    }]);
    remote.answer(Ok(conflicted));
    engine.apply(insert("p1")).unwrap();
    engine.sync_push().await.unwrap();

    let write = async {
        remote.entered.notified().await;
        let targeted = call(
            &engine,
            "apply_where",
            json!({
                "table": "todos",
                "op": "update",
                "filters": [{ "kind": "eq", "column": "id", "value": "p1" }],
                "columns": { "title": "rewritten" },
                "now": WRITE_NOW,
                "now_ms": WRITE_NOW_MS,
            }),
        )
        .await;
        remote.release(1);
        targeted
    };
    let pinned_sync = json!({ "now": SYNC_NOW, "now_ms": SYNC_NOW_MS });
    let (synced, targeted) = tokio::join!(call(&engine, "sync", pinned_sync), write);

    assert_eq!(synced, json!({ "ok": true, "value": null }));
    assert_eq!(targeted, json!({ "ok": true, "value": ["p1"] }));
    let queued = engine.list_outbox(10).unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].created_at, WRITE_NOW);
    let overwrites = engine.list_overwrites(false).unwrap();
    assert_eq!(overwrites.len(), 1);
    assert_eq!(overwrites[0].at, SYNC_NOW_MS);
}

// MARK: - Retained files and cache misses

fn cached_row(engine: &SyncEngine, root: &Path, name: &str) -> PathBuf {
    let digest = sha256_hex(name.as_bytes());
    let path = root.join("content").join(&digest);
    let reference = format!("u1/p1/{name}");
    engine
        .enqueue_upload(EnqueueUpload {
            reference: reference.clone(),
            upload_id: name.into(),
            table: "todos".into(),
            pk: "p1".into(),
            column: "photo".into(),
            bucket: "media".into(),
            owner: "u1".into(),
            local_path: path.to_str().unwrap().into(),
            size: i64::try_from(name.len()).unwrap(),
            sha256: Some(digest),
            content_type: None,
        })
        .unwrap();
    engine
        .patch_attachment(&reference, &params(&[("state", "synced")]))
        .unwrap();
    path
}

#[tokio::test]
async fn retained_bytes_answer_during_a_pull_but_missing_bytes_wait_and_recheck() {
    let dir = tempfile::tempdir().unwrap();
    let remote = HeldRemote::new();
    let storage = Arc::new(FakeTransfer::new());
    let engine = engine(&remote)
        .with_attachment_root(dir.path().to_owned())
        .with_transfer(storage.clone());
    sign_in(&engine, "u1");
    let present = cached_row(&engine, dir.path(), "present");
    let missing = cached_row(&engine, dir.path(), "missing");
    std::fs::create_dir_all(present.parent().unwrap()).unwrap();
    std::fs::write(&present, b"present").unwrap();

    let local = async {
        remote.entered.notified().await;
        let mut waiting = pin!(engine.resolve_download("u1/p1/missing"));
        assert!(poll_once(&mut waiting).await.is_pending());
        let mut retained = pin!(engine.resolve_download("u1/p1/present"));
        let Poll::Ready(Ok(Some(path))) = poll_once(&mut retained).await else {
            panic!("local bytes waited for the remote");
        };
        assert_eq!(Path::new(&path), present);
        assert_eq!(std::fs::read(path).unwrap(), b"present");
        assert_eq!(remote.in_flight.load(Ordering::SeqCst), 1);
        std::fs::write(&missing, b"missing").unwrap();
        remote.release(1);
        waiting.await
    };
    let (synced, found) = tokio::join!(engine.sync(), local);
    synced.unwrap();
    assert_eq!(found.unwrap().as_deref(), missing.to_str());
    assert!(storage.downloaded.lock().unwrap().is_empty());
}

#[tokio::test]
async fn an_identity_change_while_waiting_withholds_the_previous_users_files() {
    let dir = tempfile::tempdir().unwrap();
    let remote = HeldRemote::new();
    let storage = Arc::new(FakeTransfer::new());
    let engine = engine(&remote)
        .with_attachment_root(dir.path().to_owned())
        .with_transfer(storage.clone());
    sign_in(&engine, "u1");
    let file = cached_row(&engine, dir.path(), "cached");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();

    let change = async {
        remote.entered.notified().await;
        let mut waiting = pin!(engine.resolve_download("u1/p1/cached"));
        assert!(poll_once(&mut waiting).await.is_pending());
        std::fs::write(&file, b"cached").unwrap();
        sign_in(&engine, "u2");
        remote.release(1);
        waiting.await
    };
    let (pulled, found) = tokio::join!(engine.pull_once(), change);
    pulled.unwrap();
    assert!(engine.is_soft_blocked().unwrap());
    assert_eq!(found.unwrap(), None);
    assert_eq!(engine.resolve_download("u1/p1/cached").await.unwrap(), None);
    assert!(storage.downloaded.lock().unwrap().is_empty());
}

#[tokio::test]
async fn eviction_while_waiting_invalidates_a_newly_present_path() {
    let dir = tempfile::tempdir().unwrap();
    let remote = HeldRemote::new();
    let engine = engine(&remote).with_attachment_root(dir.path().to_owned());
    let file = cached_row(&engine, dir.path(), "removed");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();

    let evict = async {
        remote.entered.notified().await;
        let mut waiting = pin!(engine.resolve_download("u1/p1/removed"));
        assert!(poll_once(&mut waiting).await.is_pending());
        std::fs::write(&file, b"removed").unwrap();
        engine.orphan_attachment("u1/p1/removed").unwrap();
        remote.release(1);
        waiting.await
    };
    let (pulled, found) = tokio::join!(engine.pull_once(), evict);
    pulled.unwrap();
    assert_eq!(found.unwrap(), None);
    assert_eq!(
        engine.resolve_download("u1/p1/removed").await.unwrap(),
        None
    );
}

// MARK: - Overlapping network calls

#[derive(Clone, Copy, Debug, PartialEq)]
enum NetworkCall {
    Sync,
    SyncPush,
    SyncPull,
    PushOnce,
    PullOnce,
}

impl NetworkCall {
    async fn run(self, engine: &SyncEngine) -> Result<(), EngineError> {
        match self {
            Self::Sync => engine.sync().await,
            Self::SyncPush => engine.sync_push().await,
            Self::SyncPull => engine.sync_pull().await,
            Self::PushOnce => engine.push_once().await,
            Self::PullOnce => engine.pull_once().await,
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum Step {
    Poll(usize),
    Insert,
}

/// The calls, what happens between them, and how long each request stays out.
type Overlap = (Vec<NetworkCall>, Vec<Step>, Vec<u8>);

/// Holds each request for the next of `delays` polls before it answers.
struct SlowRemote {
    delays: Mutex<VecDeque<u8>>,
    in_flight: AtomicUsize,
    most_in_flight: AtomicUsize,
    answered: AtomicUsize,
    pushed: Mutex<Vec<String>>,
}

impl SlowRemote {
    async fn hold(&self) {
        let now_in_flight = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        self.most_in_flight
            .fetch_max(now_in_flight, Ordering::SeqCst);
        let delay = {
            let mut delays = self.delays.lock().unwrap();
            delays.rotate_left(1);
            delays.back().copied().unwrap_or(0)
        };
        for _ in 0..delay {
            tokio::task::yield_now().await;
        }
        self.in_flight.fetch_sub(1, Ordering::SeqCst);
        self.answered.fetch_add(1, Ordering::SeqCst);
    }
}

#[async_trait]
impl ProtocolRemote for SlowRemote {
    async fn pull(&self, _req: PullRequest) -> Result<PullResponse, EngineError> {
        self.hold().await;
        Ok(page("0", false, &[]))
    }

    async fn push(&self, req: PushRequest) -> Result<PushResponse, EngineError> {
        let mutations = req.batch.mutations;
        let ids = mutations
            .iter()
            .map(|mutation| mutation.mutation_id.clone());
        self.pushed.lock().unwrap().extend(ids);
        self.hold().await;

        let verdicts = mutations
            .into_iter()
            .map(|mutation| Verdict {
                mutation_id: mutation.mutation_id,
                verdict: "applied".into(),
                reason: None,
                server_row: Some(mutation.columns),
            })
            .collect();
        Ok(PushResponse {
            verdicts: Some(verdicts),
            signal: None,
            batch: None,
            unreadable: vec![],
        })
    }
}

/// The rounds that finish every call, far above what five calls over six writes need.
const POLL_ROUNDS: usize = 200;

async fn takes_turns(
    (calls, steps, delays): Overlap,
    overlapped: &std::cell::Cell<bool>,
) -> Result<(), TestCaseError> {
    let remote = Arc::new(SlowRemote {
        delays: Mutex::new(delays.into()),
        in_flight: AtomicUsize::new(0),
        most_in_flight: AtomicUsize::new(0),
        answered: AtomicUsize::new(0),
        pushed: Mutex::new(Vec::new()),
    });
    let engine = SyncEngine::new(
        LocalStore::open_in_memory()?,
        todos_config(),
        Arc::clone(&remote) as Arc<dyn ProtocolRemote>,
        EngineDeps::default(),
    );
    let mut running: Vec<_> = calls
        .iter()
        .map(|call| Some(Box::pin(call.run(&engine))))
        .collect();
    let mut written = Vec::new();
    let mut syncs_started = std::collections::BTreeSet::new();

    for step in steps {
        match step {
            Step::Insert if written.len() < 6 => {
                let pk = format!("p{}", written.len());
                engine.apply(insert(&pk))?;
                written.push(format!("m-{pk}"));
            }
            Step::Insert => {}
            Step::Poll(pick) => {
                let index = pick % running.len();
                let Some(future) = running[index].as_mut() else {
                    continue;
                };
                if calls[index] == NetworkCall::Sync {
                    syncs_started.insert(index);
                }
                if syncs_started.len() >= 2
                    && remote.answered.load(Ordering::SeqCst) == 0
                    && !written.is_empty()
                {
                    overlapped.set(true);
                }
                if let Poll::Ready(answer) = poll_once(future).await {
                    answer?;
                    running[index] = None;
                }
            }
        }
    }
    for _ in 0..POLL_ROUNDS {
        for slot in &mut running {
            if let Some(future) = slot.as_mut()
                && let Poll::Ready(answer) = poll_once(future).await
            {
                answer?;
                *slot = None;
            }
        }
    }
    prop_assert!(
        running.iter().all(Option::is_none),
        "a call never completed"
    );
    engine.sync().await?;

    prop_assert_eq!(remote.most_in_flight.load(Ordering::SeqCst), 1);
    prop_assert_eq!(&*remote.pushed.lock().unwrap(), &written);
    prop_assert_eq!(engine.get_outbox_depth()?, 0);
    Ok(())
}

#[test]
fn overlapping_network_calls_take_turns_and_push_each_write_once() {
    use NetworkCall::{PullOnce, PushOnce, Sync, SyncPull, SyncPush};
    let pinned = vec![(
        vec![Sync, Sync],
        vec![Step::Insert, Step::Poll(0), Step::Poll(1), Step::Insert],
        vec![3],
    )];
    let strategy = (
        prop::collection::vec(
            prop_oneof![
                Just(Sync),
                Just(SyncPush),
                Just(SyncPull),
                Just(PushOnce),
                Just(PullOnce)
            ],
            2..=5,
        ),
        prop::collection::vec(
            prop_oneof![4 => (0usize..5).prop_map(Step::Poll), 1 => Just(Step::Insert)],
            0..40,
        ),
        prop::collection::vec(0u8..=4, 1..8),
    );
    let overlapped = std::cell::Cell::new(false);

    check_cases(128, pinned, &strategy, |case| {
        drive(takes_turns(case, &overlapped))
    });

    assert!(
        overlapped.get(),
        "two syncs started before the first was answered, with a write queued"
    );
}

// MARK: - The clock of every overlapping call

const YEAR_STARTS_MS: [i64; 10] = [
    946_684_800_000,
    978_307_200_000,
    1_009_843_200_000,
    1_041_379_200_000,
    1_072_915_200_000,
    1_104_537_600_000,
    1_136_073_600_000,
    1_167_609_600_000,
    1_199_145_600_000,
    1_230_768_000_000,
];

#[derive(Clone, Copy, Debug)]
enum Stamped {
    Apply,
    ApplyWhere,
    Sync,
}

#[derive(Clone, Copy, Debug)]
enum Carried {
    Both,
    NowOnly,
    MillisOnly,
    Neither,
}

/// The calls with their clocks, the order they are polled in, and how long each request stays out.
type Clocked = (Vec<(Stamped, Carried, usize)>, Vec<usize>, Vec<u8>);

/// Holds each request, and journals one overwrite per pull, numbered in the order pulls arrive.
struct ConflictingRemote {
    delays: Mutex<VecDeque<u8>>,
    pulls: AtomicUsize,
}

impl ConflictingRemote {
    async fn hold(&self) {
        let delay = {
            let mut delays = self.delays.lock().unwrap();
            delays.rotate_left(1);
            delays.back().copied().unwrap_or(0)
        };
        for _ in 0..delay {
            tokio::task::yield_now().await;
        }
    }
}

#[async_trait]
impl ProtocolRemote for ConflictingRemote {
    async fn pull(&self, _req: PullRequest) -> Result<PullResponse, EngineError> {
        let number = self.pulls.fetch_add(1, Ordering::SeqCst);
        self.hold().await;
        let mut answer = page("1", false, &[]);
        answer.conflicts = Some(vec![Conflict {
            table: "todos".into(),
            pk: "seeded".into(),
            column_name: "title".into(),
            loser_value: json!("mine"),
            winner_mutation_id: format!("peer-{number}"),
            conflict_mode: "arrival".into(),
            winner_seq: "1".into(),
        }]);
        Ok(answer)
    }

    async fn push(&self, req: PushRequest) -> Result<PushResponse, EngineError> {
        self.hold().await;
        let verdicts = req
            .batch
            .mutations
            .into_iter()
            .map(|mutation| Verdict {
                mutation_id: mutation.mutation_id,
                verdict: "applied".into(),
                reason: None,
                server_row: Some(mutation.columns),
            })
            .collect();
        Ok(PushResponse {
            verdicts: Some(verdicts),
            signal: None,
            batch: None,
            unreadable: vec![],
        })
    }
}

type ExpectedClock = (Option<String>, Option<i64>);

fn stamped_params(
    index: usize,
    method: Stamped,
    carried: Carried,
    year: usize,
) -> Result<(Value, ExpectedClock), TestCaseError> {
    let now = format!("{}-01-01T00:00:{index:02}.000Z", 2000 + year);
    let now_ms = YEAR_STARTS_MS[year] + 1_000 * i64::try_from(index).unwrap();
    let mut params = match method {
        Stamped::Apply => serde_json::to_value(insert(&format!("a{index}")))?,
        Stamped::ApplyWhere => json!({
            "table": "todos",
            "op": "update",
            "filters": [{ "kind": "eq", "column": "id", "value": format!("s{index}") }],
            "columns": { "title": "rewritten" },
        }),
        Stamped::Sync => json!({}),
    };
    let now_field = matches!(carried, Carried::Both | Carried::NowOnly).then_some(now.clone());
    let millis_field = matches!(carried, Carried::Both | Carried::MillisOnly).then_some(now_ms);
    if let Some(now) = &now_field {
        params["now"] = json!(now);
    }
    if let Some(now_ms) = millis_field {
        params["now_ms"] = json!(now_ms);
    }
    // A call that carries only milliseconds stamps their instant on queued rows.
    let clock = (
        now_field.or_else(|| millis_field.map(|_| now)),
        millis_field,
    );
    Ok((params, clock))
}

async fn stamps_its_own_clock((calls, order, delays): Clocked) -> Result<(), TestCaseError> {
    let remote = Arc::new(ConflictingRemote {
        delays: Mutex::new(delays.into()),
        pulls: AtomicUsize::new(0),
    });
    let engine = SyncEngine::new(
        LocalStore::open_in_memory()?,
        todos_config(),
        Arc::clone(&remote) as Arc<dyn ProtocolRemote>,
        clock::deps(),
    );
    for index in 0..calls.len() {
        engine.apply(insert(&format!("s{index}")))?;
    }
    engine.sync_push().await?;

    let system = EngineDeps::default();
    let before = ((system.now)(), (system.now_millis)());
    let mut clocks = Vec::new();
    let mut running = Vec::new();
    for (index, (method, carried, year)) in calls.iter().copied().enumerate() {
        let (params, clock) = stamped_params(index, method, carried, year)?;
        clocks.push(clock);
        let name = match method {
            Stamped::Apply => "apply",
            Stamped::ApplyWhere => "apply_where",
            Stamped::Sync => "sync",
        };
        let engine = &engine;
        running.push(Some(Box::pin(
            async move { call(engine, name, params).await },
        )));
    }

    let mut pulled_by = Vec::new();
    let mut started = vec![false; calls.len()];
    let every_call_in_turn = (0..POLL_ROUNDS).flat_map(|_| 0..calls.len());
    for index in order.into_iter().chain(every_call_in_turn) {
        let index = index % running.len();
        let Some(future) = running[index].as_mut() else {
            continue;
        };
        if matches!(calls[index].0, Stamped::Sync) && !started[index] {
            pulled_by.push(index);
        }
        started[index] = true;
        if let Poll::Ready(envelope) = poll_once(future).await {
            prop_assert_eq!(&envelope["ok"], &json!(true), "{}", envelope);
            running[index] = None;
        }
    }
    prop_assert!(
        running.iter().all(Option::is_none),
        "a call never completed"
    );
    let after = ((system.now)(), (system.now_millis)());

    for entry in engine.list_outbox(100)? {
        let index: usize = entry.pk[1..].parse().unwrap();
        match &clocks[index].0 {
            Some(now) => prop_assert_eq!(&entry.created_at, now, "{:?}", calls[index]),
            None => prop_assert!(
                (before.0.clone()..=after.0.clone()).contains(&entry.created_at),
                "{:?} stamped {}",
                calls[index],
                entry.created_at
            ),
        }
    }
    let overwrites = engine.list_overwrites(false)?;
    prop_assert_eq!(overwrites.len(), pulled_by.len());
    for (number, index) in pulled_by.into_iter().enumerate() {
        let winner = format!("peer-{number}");
        let overwrite = overwrites
            .iter()
            .find(|o| o.winner_mutation_id == winner)
            .ok_or_else(|| TestCaseError::fail(format!("missing overwrite for {winner}")))?;
        match clocks[index].1 {
            Some(now_ms) => prop_assert_eq!(overwrite.at, now_ms, "{:?}", calls[index]),
            None => prop_assert!(
                (before.1..=after.1).contains(&overwrite.at),
                "{:?}",
                calls[index]
            ),
        }
    }
    Ok(())
}

#[test]
fn overlapping_calls_each_stamp_the_clock_they_carried() {
    use Carried::{Both, Neither, NowOnly};
    let pinned = vec![
        (
            vec![(Stamped::Apply, Both, 0), (Stamped::ApplyWhere, NowOnly, 1)],
            vec![0, 1],
            vec![0],
        ),
        (
            vec![
                (Stamped::Sync, Both, 5),
                (Stamped::ApplyWhere, Both, 6),
                (Stamped::Apply, Neither, 0),
            ],
            vec![0, 1, 2],
            vec![3],
        ),
    ];
    let strategy = (
        prop::collection::vec(
            (
                prop_oneof![
                    Just(Stamped::Apply),
                    Just(Stamped::ApplyWhere),
                    Just(Stamped::Sync)
                ],
                prop_oneof![
                    Just(Carried::Both),
                    Just(Carried::NowOnly),
                    Just(Carried::MillisOnly),
                    Just(Carried::Neither)
                ],
                0usize..10,
            ),
            2..=6,
        ),
        prop::collection::vec(0usize..6, 0..30),
        prop::collection::vec(0u8..=3, 1..8),
    );

    check_cases(128, pinned, &strategy, |case| {
        drive(stamps_its_own_clock(case))
    });

    for bridge in [
        "../kizunasync-wasm/src",
        "../kizunasync-napi/src",
        "../kizunasync-ffi/src",
    ] {
        assert_eq!(default_deps_in(Path::new(bridge)), Vec::<PathBuf>::new());
    }
}

/// The non-test sources under `dir` that build an engine on the unpinned clock.
fn default_deps_in(dir: &Path) -> Vec<PathBuf> {
    let mut hits = Vec::new();
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if name.starts_with("tests") {
            continue;
        }
        if path.is_dir() {
            hits.extend(default_deps_in(&path));
        } else if path.extension().is_some_and(|ext| ext == "rs")
            && std::fs::read_to_string(&path)
                .unwrap()
                .contains("EngineDeps::default(")
        {
            hits.push(path);
        }
    }
    hits
}
