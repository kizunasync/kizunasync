//! An atomic batch is never split by the push scan bound.
//!
//! The outbox read that feeds one push is capped, but the cap must not fall
//! INSIDE an all-or-nothing group: a batch sent as two `atomic:true` requests
//! can half-apply (P:verdict-completeness-transforms-and-conflict-rejection / D-atomic-batch-abort), and a batch dead-lettered in half leaves its
//! tail to apply on the next push, so the read that feeds one push reads a
//! batched head whole.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::support::property::drive;
use crate::support::push::engine_with;
use async_trait::async_trait;
use kizunasync_engine::{EngineError, ProtocolRemote, ScriptedRemote, SyncEngine};
use kizunasync_protocol::{Op, PullRequest, PullResponse, PushRequest, PushResponse};
use kizunasync_store::LocalMutation;
use proptest::prelude::*;
use serde_json::{Map, json};
use std::sync::Arc;

/// One over the 500-entry scan bound: a batch this size would split into a
/// 500-member request plus a 1-member one if the scan did not read a batched
/// head whole.
const OVERSIZED_BATCH: usize = 501;

/// The dead-letter budget: 5 consecutive permanent failures against the same head.
const BUDGET: usize = 5;

/// A remote whose push always fails permanently: the only classification the
/// dead-letter budget is allowed to drop.
struct PermanentlyFailingRemote;

#[async_trait]
impl ProtocolRemote for PermanentlyFailingRemote {
    async fn pull(&self, _req: PullRequest) -> Result<PullResponse, EngineError> {
        Ok(PullResponse {
            cursor: "0".into(),
            has_more: false,
            rows: vec![],
            tombstones: vec![],
            signal: None,
            conflicts: None,
            unreadable: vec![],
            unreadable_conflicts: vec![],
        })
    }

    async fn push(&self, _req: PushRequest) -> Result<PushResponse, EngineError> {
        Err(EngineError::permanent_remote("bad request"))
    }
}

fn insert_todo(engine: &SyncEngine, mutation_id: &str, pk: &str, batch_id: Option<&str>) {
    let mut columns = Map::new();
    columns.insert("owner_id".into(), json!("user-a"));
    columns.insert("title".into(), json!("hi"));
    engine
        .apply(LocalMutation {
            table: "todos".into(),
            pk: pk.into(),
            op: Op::Insert,
            columns,
            transforms: None,
            precondition: None,
            batch_id: batch_id.map(str::to_string),
            hlc: None,
            mutation_id: Some(mutation_id.into()),
        })
        .expect("apply");
}

fn fill_batch(engine: &SyncEngine, size: usize, batch_id: Option<&str>) {
    for n in 0..size {
        insert_todo(engine, &format!("m{n}"), &format!("p{n}"), batch_id);
    }
}

#[tokio::test]
async fn an_oversized_atomic_batch_goes_out_as_one_request() {
    let remote = Arc::new(ScriptedRemote::new());
    let engine = engine_with(remote.clone());
    fill_batch(&engine, OVERSIZED_BATCH, Some("B"));

    engine.push_once().await.expect("push");

    let sent = remote
        .last_push
        .lock()
        .expect("lock")
        .clone()
        .expect("sent");
    assert!(sent.batch.atomic, "a batched head pushes atomic:true");
    assert_eq!(sent.batch.mutations.len(), OVERSIZED_BATCH);
    // Every member left the queue on that one request: nothing trailed behind
    // for a second, separately-atomic push.
    assert_eq!(engine.get_outbox_depth().expect("depth"), 0);
}

/// An un-batched backlog stays bounded: only a batch may exceed the scan bound.
#[tokio::test]
async fn an_unbatched_backlog_stays_capped() {
    let remote = Arc::new(ScriptedRemote::new());
    let engine = engine_with(remote.clone());
    fill_batch(&engine, OVERSIZED_BATCH, None);

    engine.push_once().await.expect("push");

    let sent = remote
        .last_push
        .lock()
        .expect("lock")
        .clone()
        .expect("sent");
    assert!(!sent.batch.atomic);
    assert_eq!(sent.batch.mutations.len(), 500);
    assert_eq!(engine.get_outbox_depth().expect("depth"), 1);
}

#[tokio::test]
async fn an_oversized_atomic_batch_dead_letters_whole() {
    let engine = engine_with(Arc::new(PermanentlyFailingRemote));
    fill_batch(&engine, OVERSIZED_BATCH, Some("B"));

    for _ in 0..BUDGET {
        let _ = engine.sync().await;
    }

    // The whole group died together: no member survives to apply later.
    assert_eq!(engine.get_outbox_depth().expect("depth"), 0);
    assert_eq!(
        engine.list_dead_letters().expect("dead letters").len(),
        OVERSIZED_BATCH
    );
    assert_eq!(
        engine.read_all_rows("todos").expect("rows"),
        Vec::<serde_json::Map<String, serde_json::Value>>::new()
    );
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(12))]

    #[test]
    fn an_unbatched_prefix_then_an_atomic_group_leaves_in_two_pushes(
        prefix in 1usize..=5, group in 2usize..=6, salt in any::<u64>()
    ) {
        drive(async {
            let remote = Arc::new(ScriptedRemote::new());
            let engine = engine_with(remote.clone());
            let ids: Vec<_> = (0..prefix + group).map(|i| format!("{salt}-{i}")).collect();
            for (i, id) in ids.iter().enumerate() {
                insert_todo(&engine, id, id, (i >= prefix).then_some("B"));
            }
            for (atomic, expected, depth) in [(false, &ids[..prefix], group), (true, &ids[prefix..], 0)] {
                engine.push_once().await?;
                let sent = remote.last_push.lock().expect("lock").take().expect("push");
                prop_assert_eq!(sent.batch.atomic, atomic);
                let sent: Vec<_> = sent.batch.mutations.into_iter().map(|m| m.mutation_id).collect();
                prop_assert_eq!(sent.as_slice(), expected);
                prop_assert_eq!(engine.get_outbox_depth()?, depth);
            }
            Ok(())
        })?;
    }
}

#[tokio::test]
async fn an_exact_page_stops_before_a_different_batch() {
    let remote = Arc::new(ScriptedRemote::new());
    let engine = engine_with(remote.clone());
    fill_batch(&engine, OVERSIZED_BATCH - 1, Some("B"));
    insert_todo(&engine, "tail", "tail", Some("C"));
    engine.push_once().await.expect("push");
    let sent = remote.last_push.lock().expect("lock").take().expect("push");
    assert!(sent.batch.atomic);
    assert_eq!(sent.batch.mutations.len(), OVERSIZED_BATCH - 1);
    assert_eq!(engine.get_outbox_depth().expect("depth"), 1);
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(4))]

    #[test]
    fn sync_drains_multiple_unbatched_pages(extra in 1usize..=600) {
        drive(async {
            let remote = Arc::new(ScriptedRemote::new());
            let engine = engine_with(remote.clone());
            fill_batch(&engine, 500 + extra, None);
            engine.sync().await?;
            prop_assert_eq!(engine.get_outbox_depth()?, 0);
            let sent = remote.last_push.lock().expect("lock").take().expect("push");
            prop_assert!(!sent.batch.atomic);
            prop_assert_eq!(sent.batch.mutations.len(), (extra - 1) % 500 + 1);
            let last = sent.batch.mutations.last().expect("non-empty last page");
            prop_assert_eq!(&last.mutation_id, &format!("m{}", 499 + extra));
            Ok(())
        })?;
    }
}
