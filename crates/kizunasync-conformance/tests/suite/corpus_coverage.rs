//! The corpus run covers the manifest: what it replays and skips is counted from the JSON files alone.

// Test assertions: an expect or panic here reports a broken test, not a runtime fault.
#![allow(clippy::expect_used, clippy::panic)]

use kizunasync_conformance::run_all_non_blocked;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

fn read_json(path: &Path) -> Value {
    let raw = std::fs::read_to_string(path)
        .unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
    serde_json::from_str(&raw).unwrap_or_else(|error| panic!("parse {}: {error}", path.display()))
}

/// The manifest cases that owe a replay: decided, and blocked on nothing.
fn due(manifest: &Value) -> Vec<&Value> {
    manifest["cases"]
        .as_array()
        .expect("cases")
        .iter()
        .filter(|case| case["status"] != "open-decision")
        .filter(|case| case["blocked_on"].as_array().is_none_or(Vec::is_empty))
        .collect()
}

/// The pulls of a transcript that name other buckets than the ones its client holds.
fn foreign_pulls(transcript: &Value) -> usize {
    let user = &transcript["context"]["user_id"];
    let held: Vec<Value> = transcript["context"]["server"]["tables"]
        .as_object()
        .expect("tables")
        .iter()
        .map(|(table, shape)| {
            let column = shape["bucket_column"].as_str().expect("bucket column");
            let params = Map::from_iter([(column.to_string(), user.clone())]);
            json!({"table": table, "params": params})
        })
        .collect();

    transcript["steps"]
        .as_array()
        .expect("steps")
        .iter()
        .filter(|step| step["kind"] == "rpc" && step["rpc"] == "pull")
        .filter_map(|step| step["request"]["buckets"].as_array())
        .filter(|sent| sent.len() != held.len() || !held.iter().all(|bucket| sent.contains(bucket)))
        .count()
}

/// Writes `manifest` under a scratch root, with one decided case stripped of its transcript file.
fn root_with_a_case_without_file(manifest: &Value, protocol: &Path) -> PathBuf {
    let mut copy = manifest.clone();
    let cases = copy["cases"].as_array_mut().expect("cases");
    for case in cases.iter_mut() {
        if let Some(file) = case["file"].as_str() {
            case["file"] = json!(protocol.join(file).to_str().expect("utf8 path"));
        }
    }
    cases
        .iter_mut()
        .find(|case| case["status"] == "decided")
        .and_then(Value::as_object_mut)
        .expect("a decided case")
        .remove("file");

    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("corpus-without-a-file-{}", std::process::id()));
    let cases_dir = root.join("packages/protocol/cases");
    std::fs::create_dir_all(&cases_dir).expect("scratch root");
    std::fs::write(cases_dir.join("manifest.json"), copy.to_string()).expect("scratch manifest");
    root
}

#[tokio::test]
async fn every_decided_case_runs_and_none_is_skipped() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let protocol = root.join("packages/protocol");
    let manifest = read_json(&protocol.join("cases/manifest.json"));
    let due = due(&manifest);
    let probes: Vec<(&str, usize)> = due
        .iter()
        .filter_map(|case| {
            let file = case["file"].as_str().expect("a transcript file");
            let skipped = foreign_pulls(&read_json(&protocol.join(file)));
            (skipped > 0).then(|| (case["id"].as_str().expect("case id"), skipped))
        })
        .collect();
    assert_eq!(probes, [("tombstones/003-bucket-scoped-delete", 1)]);

    let summary = run_all_non_blocked(&root).await.expect("the corpus runs");
    assert_eq!(summary.failed, 0, "{:?}", summary.failures);
    assert_eq!(summary.passed, due.len());
    assert_eq!(summary.skipped_steps, 1);

    let short_root = root_with_a_case_without_file(&manifest, &protocol);
    let outcome = run_all_non_blocked(&short_root).await;
    std::fs::remove_dir_all(&short_root).expect("scratch cleanup");
    // A refusal is enough. A run that answers must count one case short.
    if let Ok(summary) = outcome {
        assert_eq!(summary.passed, due.len() - 1, "{:?}", summary.failures);
    }
}
