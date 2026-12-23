//! A value this client's JSON parser refuses (nesting past its depth limit, a
//! number outside the `f64` range) costs the one row, verdict or conflict that
//! carries it: the rest of the reply applies and the cursor moves.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use async_trait::async_trait;
use kizunasync_engine::{
    EngineConfig, EngineDeps, EngineError, ProtocolRemote, SyncEngine, bridge, remote_envelope,
};
use kizunasync_protocol::{Op, PullRequest, PullResponse, PushRequest, PushResponse};
use kizunasync_store::LocalMutation;
use proptest::prelude::*;
use serde_json::{Map, Value, json};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, PoisonError};
use tokio::runtime::Builder;

// MARK: - Remote

/// Answers each call with the next queued envelope text, decoded as the Node and
/// browser hosts decode it.
#[derive(Default)]
struct EnvelopeRemote {
    pulls: Mutex<VecDeque<String>>,
    pushes: Mutex<VecDeque<String>>,
    cursors: Mutex<Vec<String>>,
}

fn next(queue: &Mutex<VecDeque<String>>) -> String {
    queue
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .pop_front()
        .expect("a queued reply")
}

fn queue(queue: &Mutex<VecDeque<String>>, data: &str) {
    queue
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .push_back(format!(r#"{{"ok":true,"data":{data}}}"#));
}

#[async_trait]
impl ProtocolRemote for EnvelopeRemote {
    async fn pull(&self, req: PullRequest) -> Result<PullResponse, EngineError> {
        self.cursors
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(req.cursor);
        remote_envelope::parse(&next(&self.pulls), "pull")
    }

    async fn push(&self, _req: PushRequest) -> Result<PushResponse, EngineError> {
        remote_envelope::parse(&next(&self.pushes), "push")
    }
}

// MARK: - Engine

fn config() -> EngineConfig {
    bridge::parse_config(&json!({
        "client_id": "c1",
        "schema_version": 1,
        "tables": { "todos": {} },
    }))
    .expect("config")
}

struct Harness {
    engine: SyncEngine,
    remote: Arc<EnvelopeRemote>,
    events: Arc<Mutex<Vec<Value>>>,
}

fn harness() -> Harness {
    let remote = Arc::new(EnvelopeRemote::default());
    let ids = Mutex::new(0u32);
    let engine = SyncEngine::new(
        bridge::open_store_at(None).expect("store"),
        config(),
        Arc::clone(&remote) as Arc<dyn ProtocolRemote>,
        EngineDeps {
            now: Box::new(|| "2024-01-01T00:00:00.000Z".into()),
            now_millis: Box::new(|| 1_704_067_200_000),
            uuid: Box::new(move || {
                let mut n = ids.lock().unwrap_or_else(PoisonError::into_inner);
                *n += 1;
                format!("m-{n}")
            }),
        },
    );

    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    drop(engine.subscribe(Arc::new(move |event| {
        sink.lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(serde_json::to_value(&event).expect("event json"));
    })));

    Harness {
        engine,
        remote,
        events,
    }
}

impl Harness {
    fn answer_pull(&self, data: &str) {
        queue(&self.remote.pulls, data);
    }

    fn answer_push(&self, data: &str) {
        queue(&self.remote.pushes, data);
    }

    /// The `(table, pk)` of every unreadable-row event so far.
    fn unreadable(&self) -> Vec<(String, String)> {
        self.events
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .filter(|event| event["type"] == "ROW_UNREADABLE")
            .map(|event| {
                assert_ne!(event["reason"].as_str().expect("reason"), "");
                (
                    event["table"].as_str().expect("table").to_owned(),
                    event["pk"].as_str().expect("pk").to_owned(),
                )
            })
            .collect()
    }

    fn titles(&self) -> Vec<(String, String)> {
        let mut titles: Vec<(String, String)> = self
            .engine
            .read_all_rows("todos")
            .expect("rows")
            .iter()
            .map(|row| {
                (
                    row["id"].as_str().expect("id").to_owned(),
                    row["title"].as_str().expect("title").to_owned(),
                )
            })
            .collect();
        titles.sort();
        titles
    }

    fn cursor(&self) -> String {
        self.engine.get_checkpoint().expect("cursor")
    }
}

// MARK: - Wire text

fn nested(levels: usize) -> String {
    format!("{}{}", "[".repeat(levels), "]".repeat(levels))
}

/// The values a server can store and this parser refuses.
fn refused_values() -> [String; 3] {
    [nested(200), nested(5_000), "1e400".to_owned()]
}

fn row(pk: &str, title: &str) -> String {
    format!(
        r#"{{"table":"todos","pk":"{pk}","seq":"1","columns":{{"id":"{pk}","title":"{title}"}}}}"#
    )
}

fn row_holding(pk: &str, value: &str) -> String {
    format!(
        r#"{{"table":"todos","pk":"{pk}","seq":"1","columns":{{"id":"{pk}","title":"unreadable","extra":{value}}}}}"#
    )
}

fn deletion_holding(pk: &str, value: &str) -> String {
    format!(
        r#"{{"table":"todos","pk":"{pk}","seq":"2","deleted":true,"columns":{{"id":"{pk}","extra":{value}}}}}"#
    )
}

fn page(cursor: &str, rows: &[String]) -> String {
    format!(
        r#"{{"cursor":"{cursor}","has_more":false,"rows":[{}]}}"#,
        rows.join(",")
    )
}

fn owned(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs
        .iter()
        .map(|(a, b)| ((*a).to_owned(), (*b).to_owned()))
        .collect()
}

// MARK: - Pull

#[tokio::test]
async fn one_unreadable_row_leaves_the_rest_of_the_page_and_the_cursor_moving() {
    for value in refused_values() {
        let h = harness();
        h.answer_pull(&page(
            "10",
            &[
                row("p1", "one"),
                row_holding("p2", &value),
                row("p3", "three"),
            ],
        ));
        h.answer_pull(&page("11", &[row("p4", "four")]));

        h.engine.pull_once().await.expect("first pull");
        assert_eq!(h.titles(), owned(&[("p1", "one"), ("p3", "three")]));
        assert_eq!(h.cursor(), "10");
        assert_eq!(h.unreadable(), owned(&[("todos", "p2")]));

        h.engine.pull_once().await.expect("second pull");
        assert_eq!(h.cursor(), "11");
        assert_eq!(*h.remote.cursors.lock().unwrap(), vec!["0", "10"]);
    }
}

#[tokio::test]
async fn an_older_copy_of_an_unreadable_row_survives_also_through_a_rehydration() {
    for value in refused_values() {
        let h = harness();
        h.answer_pull(&page(
            "10",
            &[row("p1", "old"), row("p2", "old"), row("p3", "old")],
        ));
        h.answer_pull(&page(
            "20",
            &[
                row("p1", "new"),
                row_holding("p2", &value),
                row("p3", "new"),
            ],
        ));
        h.answer_pull(r#"{"cursor":"0","has_more":false,"signal":{"type":"CHECKPOINT_EXPIRED"}}"#);
        h.answer_pull(&page(
            "30",
            &[row("p1", "snapshot"), row_holding("p2", &value)],
        ));

        h.engine.pull_once().await.expect("seed");
        h.engine.pull_once().await.expect("update");
        assert_eq!(
            h.titles(),
            owned(&[("p1", "new"), ("p2", "old"), ("p3", "new")])
        );

        h.engine.pull_once().await.expect("expired");
        h.engine.pull_once().await.expect("snapshot");
        assert_eq!(h.titles(), owned(&[("p1", "snapshot"), ("p2", "old")]));
        assert_eq!(h.cursor(), "30");
    }
}

#[tokio::test]
async fn a_row_at_the_depth_limit_never_wedges_a_multi_page_checkpoint() {
    for levels in 118..=130 {
        let h = harness();
        let deep = row_holding("p1", &nested(levels));
        h.answer_pull(&format!(
            r#"{{"cursor":"5","has_more":true,"rows":[{deep},{}]}}"#,
            row_holding("p9", "1e400"),
        ));
        h.answer_pull(&page("10", &[row("p2", "two")]));

        h.engine.pull_once().await.expect("first page");
        h.engine.pull_once().await.expect("last page");

        assert_eq!(h.cursor(), "10", "{levels} levels");
        let applied = h.titles().iter().any(|(pk, _)| pk == "p1");
        let reported = h.unreadable().iter().any(|(_, pk)| pk == "p1");
        assert_ne!(applied, reported, "{levels} levels");
    }
}

#[tokio::test]
async fn an_unreadable_conflict_is_dropped_and_its_row_reported() {
    let h = harness();
    h.answer_pull(&format!(
        r#"{{"cursor":"10","has_more":false,"rows":[{}],"conflicts":[{{"table":"todos","pk":"p1","column_name":"title","loser_value":{},"winner_mutation_id":"w","conflict_mode":"arrival","winner_seq":"1"}}]}}"#,
        row("p1", "one"),
        nested(200),
    ));

    h.engine.pull_once().await.expect("pull");

    assert_eq!(h.titles(), owned(&[("p1", "one")]));
    assert_eq!(h.engine.list_overwrites(true).expect("overwrites").len(), 0);
    assert_eq!(h.unreadable(), owned(&[("todos", "p1")]));
}

// MARK: - Push

fn insert(pk: &str, batch_id: Option<&str>) -> LocalMutation {
    let mut columns = Map::new();
    columns.insert("id".into(), json!(pk));
    columns.insert("title".into(), json!("local"));
    LocalMutation {
        table: "todos".into(),
        pk: pk.into(),
        op: Op::Insert,
        columns,
        transforms: None,
        precondition: None,
        batch_id: batch_id.map(str::to_owned),
        mutation_id: None,
        hlc: None,
    }
}

fn update_title(pk: &str) -> LocalMutation {
    let mut columns = Map::new();
    columns.insert("title".into(), json!("local"));
    LocalMutation {
        op: Op::Update,
        columns,
        ..insert(pk, None)
    }
}

/// The id of the queued write on `pk`, read from the outbox.
fn queued_id(engine: &SyncEngine, pk: &str) -> String {
    engine
        .list_outbox(100)
        .expect("outbox")
        .into_iter()
        .find(|entry| entry.pk == pk)
        .expect("entry")
        .mutation_id
}

#[tokio::test]
async fn an_unreadable_server_row_counts_as_absent_in_a_verdict() {
    for (verdict, kept) in [("applied", true), ("rejected", false)] {
        for value in refused_values() {
            let h = harness();
            h.engine.apply(insert("p1", None)).expect("apply");
            let id = queued_id(&h.engine, "p1");
            h.answer_push(&format!(
                r#"{{"verdicts":[{{"mutation_id":"{id}","verdict":"{verdict}","reason":"PRECONDITION","server_row":{{"id":"p1","title":"server","extra":{value}}}}}]}}"#
            ));

            h.engine.push_once().await.expect("push");

            assert_eq!(h.engine.get_outbox_depth().expect("depth"), 0);
            assert_eq!(h.titles().len(), usize::from(kept), "{verdict}");
            assert_eq!(h.unreadable(), owned(&[("todos", "p1")]));
        }
    }
}

/// A rejected verdict for `id` whose server row holds `value`.
fn rejected(id: &str, value: &str) -> String {
    format!(
        r#"{{"mutation_id":"{id}","verdict":"rejected","reason":"PRECONDITION","server_row":{{"id":"p1","title":"server","extra":{value}}}}}"#
    )
}

/// A device that pulled `p1` and queued one update of its title per entry of `titles`.
async fn pulled_then_updated(titles: &[&str]) -> Harness {
    let h = harness();
    h.answer_pull(&page("10", &[row("p1", "pulled")]));
    h.engine.pull_once().await.expect("pull");
    for title in titles {
        let mut update = update_title("p1");
        update.columns.insert("title".into(), json!(title));
        h.engine.apply(update).expect("apply");
    }
    h
}

#[tokio::test]
async fn a_refused_update_with_an_unreadable_server_row_keeps_the_pulled_copy() {
    for value in refused_values() {
        let h = pulled_then_updated(&["local"]).await;
        let id = queued_id(&h.engine, "p1");
        h.answer_push(&format!(r#"{{"verdicts":[{}]}}"#, rejected(&id, &value)));

        h.engine.push_once().await.expect("push");

        assert_eq!(h.engine.get_outbox_depth().expect("depth"), 0);
        assert_eq!(h.titles(), owned(&[("p1", "pulled")]));
        assert_eq!(h.unreadable(), owned(&[("todos", "p1")]));

        h.answer_pull(&page("12", &[row("p1", "readable")]));
        h.engine.pull_once().await.expect("next change");
        assert_eq!(h.titles(), owned(&[("p1", "readable")]));
    }
}

#[tokio::test]
async fn two_refused_updates_of_one_row_settle_on_the_pulled_copy() {
    let h = pulled_then_updated(&["first", "second"]).await;
    let verdicts: Vec<String> = h
        .engine
        .list_outbox(100)
        .expect("outbox")
        .iter()
        .map(|entry| rejected(&entry.mutation_id, &nested(200)))
        .collect();
    h.answer_push(&format!(r#"{{"verdicts":[{}]}}"#, verdicts.join(",")));

    h.engine.push_once().await.expect("push");

    assert_eq!(h.engine.get_outbox_depth().expect("depth"), 0);
    assert_eq!(h.titles(), owned(&[("p1", "pulled")]));
    assert_eq!(h.unreadable(), owned(&[("todos", "p1")]));
}

#[tokio::test]
async fn an_aborted_offender_with_an_unreadable_server_row_keeps_the_pulled_copy() {
    let h = harness();
    h.answer_pull(&page("10", &[row("p1", "pulled")]));
    h.engine.pull_once().await.expect("pull");
    let mut update = update_title("p1");
    update.batch_id = Some("b".into());
    h.engine.apply(update).expect("apply");
    let offender = queued_id(&h.engine, "p1");
    h.answer_push(&format!(
        r#"{{"batch":{{"outcome":"aborted","offender_mutation_id":"{offender}","reason":"CONSTRAINT","server_row":{{"extra":{}}}}}}}"#,
        nested(200),
    ));

    h.engine.push_once().await.expect("push");

    assert_eq!(h.engine.get_outbox_depth().expect("depth"), 0);
    assert_eq!(h.titles(), owned(&[("p1", "pulled")]));
}

#[tokio::test]
async fn an_unreadable_deletion_is_applied_and_reported() {
    for value in refused_values() {
        let h = harness();
        h.answer_pull(&page("10", &[row("p1", "one"), row("p2", "two")]));
        h.answer_pull(&page("11", &[deletion_holding("p2", &value)]));

        h.engine.pull_once().await.expect("seed");
        h.engine.pull_once().await.expect("deletion");

        assert_eq!(h.titles(), owned(&[("p1", "one")]));
        assert_eq!(h.cursor(), "11");
        assert_eq!(h.unreadable(), owned(&[("todos", "p2")]));
    }
}

#[tokio::test]
async fn an_unreadable_server_row_counts_as_absent_in_a_batch_abort() {
    let h = harness();
    h.engine.apply(insert("p1", Some("b"))).expect("apply");
    h.engine.apply(insert("p2", Some("b"))).expect("apply");
    let offender = queued_id(&h.engine, "p1");
    h.answer_push(&format!(
        r#"{{"batch":{{"outcome":"aborted","offender_mutation_id":"{offender}","reason":"CONSTRAINT","server_row":{{"extra":{}}}}}}}"#,
        nested(200),
    ));

    h.engine.push_once().await.expect("push");

    assert_eq!(h.engine.get_outbox_depth().expect("depth"), 0);
    assert_eq!(h.titles(), owned(&[]));
    assert_eq!(h.unreadable(), owned(&[("todos", "p1")]));
}

// MARK: - Properties

/// What a device holds after seeding `count` rows and pulling one page.
fn after_page(count: usize, page_rows: &[String]) -> (Vec<(String, String)>, String) {
    let h = harness();
    let seed: Vec<String> = (0..count).map(|i| row(&format!("p{i}"), "old")).collect();
    h.answer_pull(&page("10", &seed));
    h.answer_pull(&page("20", page_rows));

    Builder::new_current_thread()
        .build()
        .expect("runtime")
        .block_on(async {
            h.engine.pull_once().await.expect("seed");
            h.engine.pull_once().await.expect("page");
        });

    (h.titles(), h.cursor())
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    #[test]
    fn readable_rows_apply_as_they_would_without_the_unreadable_ones(
        drawn in prop::collection::vec(prop::option::of(0..3usize), 1..8),
    ) {
        let values = refused_values();
        let all: Vec<String> = drawn
            .iter()
            .enumerate()
            .map(|(i, refused)| match refused {
                Some(kind) => row_holding(&format!("p{i}"), &values[*kind]),
                None => row(&format!("p{i}"), "new"),
            })
            .collect();
        let readable: Vec<String> = drawn
            .iter()
            .enumerate()
            .filter(|(_, refused)| refused.is_none())
            .map(|(i, _)| row(&format!("p{i}"), "new"))
            .collect();

        prop_assert_eq!(
            after_page(drawn.len(), &all),
            after_page(drawn.len(), &readable)
        );
    }
}
