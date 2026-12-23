//! A value the JSON parser refuses (nesting past its depth limit, a number
//! outside the `f64` range) costs the one row that carries it over HTTP: the
//! rest of the page applies and the cursor moves.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use kizunasync_engine::{EngineDeps, ProtocolRemote, SyncEngine, bridge};
use kizunasync_protocol::Op;
use kizunasync_remote_http::{FakeTransport, HttpProtocolRemote, RemoteConfig, json_response};
use kizunasync_store::LocalMutation;
use serde_json::{Map, Value, json};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, PoisonError};

fn nested(levels: usize) -> String {
    format!("{}{}", "[".repeat(levels), "]".repeat(levels))
}

fn row(pk: &str, title: &str, extra: &str) -> String {
    format!(
        r#"{{"table":"todos","pk":"{pk}","seq":"1","columns":{{"id":"{pk}","title":"{title}","extra":{extra}}}}}"#
    )
}

fn page(cursor: &str, rows: &[String]) -> String {
    format!(
        r#"{{"cursor":"{cursor}","has_more":false,"rows":[{}]}}"#,
        rows.join(",")
    )
}

fn titles(engine: &SyncEngine) -> Vec<String> {
    let mut titles: Vec<String> = engine
        .read_all_rows("todos")
        .expect("rows")
        .iter()
        .map(|row| {
            format!(
                "{}={}",
                row["id"].as_str().expect("id"),
                row["title"].as_str().expect("title")
            )
        })
        .collect();
    titles.sort();
    titles
}

const REFUSED_LEVELS: [usize; 2] = [200, 5_000];

/// The values a server can store and this parser refuses.
fn refused_values() -> impl Iterator<Item = String> {
    REFUSED_LEVELS
        .into_iter()
        .map(nested)
        .chain(["1e400".to_owned()])
}

struct Harness {
    engine: SyncEngine,
    transport: Arc<FakeTransport>,
    events: Arc<Mutex<Vec<Value>>>,
}

/// A queued write of `p1`'s title under the mutation id `m-1`.
fn write(op: Op) -> LocalMutation {
    let mut columns = Map::new();
    if matches!(op, Op::Insert) {
        columns.insert("id".into(), json!("p1"));
    }
    columns.insert("title".into(), json!("local"));
    LocalMutation {
        table: "todos".into(),
        pk: "p1".into(),
        op,
        columns,
        transforms: None,
        precondition: None,
        batch_id: None,
        mutation_id: Some("m-1".into()),
        hlc: None,
    }
}

/// A push reply refusing `m-1` with a server row that holds `value`.
fn refusal(value: &str) -> String {
    format!(
        r#"{{"verdicts":[{{"mutation_id":"m-1","verdict":"rejected","reason":"PRECONDITION","server_row":{{"id":"p1","title":"server","extra":{value}}}}}]}}"#
    )
}

/// An engine over the HTTP remote whose transport answers with `bodies` in order.
fn harness(bodies: impl IntoIterator<Item = String>) -> Harness {
    let bodies = Mutex::new(bodies.into_iter().collect::<VecDeque<_>>());
    let transport = Arc::new(FakeTransport::new(move |_| {
        let body = bodies
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .pop_front()
            .expect("a queued reply");
        Ok(json_response(200, &body))
    }));
    let remote = Arc::new(HttpProtocolRemote::with_transport(
        RemoteConfig::new("https://abc.supabase.co", "pub-key").with_access_token("user-jwt"),
        transport.clone(),
    ));
    let engine = SyncEngine::new(
        bridge::open_store_at(None).expect("store"),
        bridge::parse_config(&json!({
            "client_id": "c1",
            "schema_version": 1,
            "tables": { "todos": {} },
        }))
        .expect("config"),
        remote as Arc<dyn ProtocolRemote>,
        EngineDeps::default(),
    );
    let events = Arc::new(Mutex::new(Vec::<Value>::new()));
    let sink = Arc::clone(&events);
    drop(engine.subscribe(Arc::new(move |event| {
        sink.lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(serde_json::to_value(&event).expect("event json"));
    })));

    Harness {
        engine,
        transport,
        events,
    }
}

#[tokio::test]
async fn one_unreadable_row_leaves_the_rest_of_the_page_and_the_cursor_moving() {
    for value in refused_values() {
        let Harness {
            engine,
            transport,
            events,
        } = harness([
            page("10", &[row("p1", "old", "1"), row("p2", "old", "1")]),
            page(
                "20",
                &[
                    row("p1", "new", "1"),
                    row("p2", "new", &value),
                    row("p3", "new", "1"),
                ],
            ),
            page("30", &[row("p4", "new", "1")]),
        ]);

        engine.pull_once().await.expect("seed");
        engine
            .pull_once()
            .await
            .expect("page with one unreadable row");

        assert_eq!(titles(&engine), ["p1=new", "p2=old", "p3=new"]);
        assert_eq!(engine.get_checkpoint().expect("cursor"), "20");
        let reported: Vec<Value> = events
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .filter(|event| event["type"] == "ROW_UNREADABLE")
            .cloned()
            .collect();
        assert_eq!(reported.len(), 1);
        assert_eq!(reported[0]["table"], "todos");
        assert_eq!(reported[0]["pk"], "p2");

        engine.pull_once().await.expect("next pull");
        assert_eq!(engine.get_checkpoint().expect("cursor"), "30");
        let last: Value = serde_json::from_slice(&transport.requests()[2].body).expect("body");
        assert_eq!(last["cursor"], "20");
    }
}

#[tokio::test]
async fn an_older_copy_of_an_unreadable_row_survives_also_through_a_rehydration() {
    for value in refused_values() {
        let Harness { engine, .. } = harness([
            page(
                "10",
                &[
                    row("p1", "old", "1"),
                    row("p2", "old", "1"),
                    row("p3", "old", "1"),
                ],
            ),
            r#"{"cursor":"0","has_more":false,"signal":{"type":"CHECKPOINT_EXPIRED"}}"#.to_owned(),
            page("30", &[row("p1", "new", "1"), row("p2", "new", &value)]),
        ]);

        engine.pull_once().await.expect("seed");
        engine.pull_once().await.expect("expired");
        engine.pull_once().await.expect("snapshot");

        assert_eq!(titles(&engine), ["p1=new", "p2=old"]);
        assert_eq!(engine.get_checkpoint().expect("cursor"), "30");
    }
}

#[tokio::test]
async fn a_refused_update_with_an_unreadable_server_row_keeps_the_pulled_copy() {
    for value in refused_values() {
        let Harness { engine, .. } = harness([
            page("10", &[row("p1", "pulled", "1")]),
            refusal(&value),
            page("20", &[row("p1", "readable", "1")]),
        ]);
        engine.pull_once().await.expect("pull");
        engine.apply(write(Op::Update)).expect("apply");

        engine.push_once().await.expect("push");
        assert_eq!(engine.get_outbox_depth().expect("depth"), 0);
        assert_eq!(titles(&engine), ["p1=pulled"]);

        engine.pull_once().await.expect("next change");
        assert_eq!(titles(&engine), ["p1=readable"]);
    }
}

#[tokio::test]
async fn a_refused_insert_with_an_unreadable_server_row_leaves_no_row() {
    for value in refused_values() {
        let Harness { engine, events, .. } = harness([refusal(&value)]);
        engine.apply(write(Op::Insert)).expect("apply");

        engine.push_once().await.expect("push");

        assert_eq!(engine.get_outbox_depth().expect("depth"), 0);
        assert_eq!(titles(&engine), Vec::<String>::new());
        assert!(
            events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .iter()
                .any(|event| event["type"] == "ROW_UNREADABLE" && event["pk"] == "p1")
        );
    }
}

#[tokio::test]
async fn an_unreadable_deletion_is_applied() {
    for value in refused_values() {
        let deletion = format!(
            r#"{{"table":"todos","pk":"p2","seq":"2","deleted":true,"columns":{{"id":"p2","extra":{value}}}}}"#
        );
        let Harness { engine, events, .. } = harness([
            page("10", &[row("p1", "one", "1"), row("p2", "two", "1")]),
            page("20", &[deletion]),
        ]);

        engine.pull_once().await.expect("seed");
        engine.pull_once().await.expect("deletion");

        assert_eq!(titles(&engine), ["p1=one"]);
        assert_eq!(engine.get_checkpoint().expect("cursor"), "20");
        assert!(
            events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .iter()
                .any(|event| event["type"] == "ROW_UNREADABLE" && event["pk"] == "p2")
        );
    }
}
