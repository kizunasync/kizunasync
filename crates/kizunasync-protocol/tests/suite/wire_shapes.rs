//! The keys the hand-written wire types lose are the ones `WIRE_ENUM_PARITY.md` lists, judged against the JSON schemas.

// Test assertions: an expect or panic here reports a broken test, not a runtime fault.
#![allow(clippy::expect_used, clippy::panic)]

use kizunasync_protocol::{
    BatchOutcome, Bucket, Conflict, Mutation, PullRequest, PullResponse, PushBatch, PushRequest,
    RowChange, Signal, Tombstone, Verdict,
};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::path::PathBuf;

/// `(wire type, key)` pairs.
type Gaps = BTreeSet<(String, String)>;

/// One wire type: a sample carrying every key its schema lists, where that schema is, and a pass through the Rust type.
struct Wire {
    name: &'static str,
    schema: (&'static str, &'static str),
    sample: Value,
    round_trip: fn(Value) -> serde_json::Result<Value>,
}

fn wire<T: Serialize + DeserializeOwned>(
    name: &'static str,
    schema: (&'static str, &'static str),
    sample: Value,
) -> Wire {
    Wire {
        name,
        schema,
        sample,
        round_trip: |sent| serde_json::to_value(serde_json::from_value::<T>(sent)?),
    }
}

// MARK: - Samples

const UUID: &str = "00000000-0000-4000-8000-000000000001";

/// Every key of a mutation the server knows.
fn mutation() -> Value {
    json!({"mutation_id": UUID, "table": "todos", "pk": "p1", "op": "update",
        "columns": {"title": "new"}, "precondition": {"title": "old"},
        "hlc": "2026-01-01T00:00:00.000Z|1|c1", "transforms": {"rank": {"op": "increment", "by": 1}},
        "base_hint": "h1"})
}

fn conflict() -> Value {
    json!({"table": "todos", "pk": "p1", "column_name": "title", "loser_value": "old",
        "winner_mutation_id": UUID, "conflict_mode": "arrival", "winner_seq": "7"})
}

/// A batch whose mutation leaves `base_hint` out, so the batch shows only its own shape.
fn batch() -> Value {
    let mut member = mutation();
    member
        .as_object_mut()
        .expect("a mutation")
        .remove("base_hint");
    json!({"atomic": true, "mutations": [member]})
}

fn requests() -> [Wire; 5] {
    let bucket = json!({"table": "todos", "params": {"owner_id": UUID}});
    [
        wire::<Mutation>("Mutation", ("common", "/$defs/mutation"), mutation()),
        wire::<PullRequest>(
            "PullRequest",
            ("pull-request", ""),
            json!({"client_id": UUID, "schema_version": 1, "cursor": "0", "limit": 1,
                "buckets": [bucket]}),
        ),
        wire::<Bucket>(
            "Bucket",
            ("pull-request", "/properties/buckets/items"),
            bucket,
        ),
        wire::<PushRequest>(
            "PushRequest",
            ("push-request", ""),
            json!({"client_id": UUID, "schema_version": 1, "batch": batch(), "last_mutation_id": UUID}),
        ),
        wire::<PushBatch>("PushBatch", ("push-request", "/properties/batch"), batch()),
    ]
}

fn replies() -> [Wire; 7] {
    let reply = json!({"cursor": "7", "has_more": false, "rows": [], "tombstones": [],
        "signal": {"type": "RESET_REQUIRED"}, "conflicts": [conflict()]});
    [
        wire::<RowChange>(
            "RowChange",
            ("common", "/$defs/row_change"),
            json!({"table": "todos", "pk": "p1", "seq": "7", "row": {"title": "t"}}),
        ),
        wire::<Tombstone>(
            "Tombstone",
            ("common", "/$defs/tombstone"),
            json!({"table": "todos", "pk": "p1", "seq": "7", "deleted_at": "2026-01-01T00:00:01.000Z"}),
        ),
        wire::<Conflict>(
            "Conflict",
            ("pull-response", "/properties/conflicts/items"),
            conflict(),
        ),
        // `rows` and `tombstones` stay empty: the two row types have their own samples.
        wire::<PullResponse>("PullResponse", ("pull-response", ""), reply),
        wire::<Verdict>(
            "Verdict",
            ("common", "/$defs/verdict"),
            json!({"mutation_id": UUID, "verdict": "rejected", "reason": "RLS_DENIED",
                "server_row": {"title": "t"}}),
        ),
        wire::<BatchOutcome>(
            "BatchOutcome",
            ("push-response", "/oneOf/1/properties/batch"),
            json!({"outcome": "aborted", "offender_mutation_id": UUID, "reason": "CONSTRAINT",
                "server_row": {"title": "t"}}),
        ),
        wire::<Signal>(
            "Signal",
            ("common", "/$defs/signal"),
            json!({"type": "CHECKPOINT_EXPIRED"}),
        ),
    ]
}

// MARK: - Oracle

fn read_from_crate(relative: &str) -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(relative);
    std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("read {}: {error}", path.display()))
}

/// The keys a schema node lists, and those every object it allows must carry.
fn listed_and_required((file, pointer): (&str, &str)) -> (BTreeSet<String>, BTreeSet<String>) {
    let raw = read_from_crate(&format!(
        "../../packages/protocol/schemas/{file}.schema.json"
    ));
    let schema: Value = serde_json::from_str(&raw).expect("schema json");
    let node = schema.pointer(pointer).expect("schema node");
    let arms = node["oneOf"]
        .as_array()
        .map_or_else(|| vec![node], |arms| arms.iter().collect());

    let mut listed = BTreeSet::new();
    let mut required: Option<BTreeSet<String>> = None;
    for arm in arms {
        let Some(properties) = arm["properties"].as_object() else {
            continue;
        };
        listed.extend(properties.keys().cloned());
        let demanded: BTreeSet<String> = arm["required"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|key| key.as_str().map(str::to_string))
            .collect();
        required = Some(match required {
            Some(shared) => &shared & &demanded,
            None => demanded,
        });
    }
    (listed, required.unwrap_or_default())
}

/// The type and the keys each bullet of "Known hand-written shape gaps" names.
fn documented_gaps() -> Gaps {
    let document = read_from_crate("WIRE_ENUM_PARITY.md");
    let (_, section) = document
        .split_once("## Known hand-written shape gaps\n")
        .expect("the gaps section");
    section
        .lines()
        .take_while(|line| !line.starts_with("## "))
        .filter_map(|line| line.strip_prefix("- "))
        .flat_map(|bullet| {
            let mut names = bullet.split('`').skip(1).step_by(2);
            let wire_type = names.next().expect("a type name");
            names.map(move |key| (wire_type.to_string(), key.to_string()))
        })
        .collect()
}

#[test]
fn the_shape_gaps_are_the_ones_the_parity_document_lists() {
    let mut lost = Gaps::new();
    for wire in requests().into_iter().chain(replies()) {
        let (listed, required) = listed_and_required(wire.schema);
        let sent = wire.sample.as_object().expect("an object sample");
        let carried: BTreeSet<String> = sent.keys().cloned().collect();
        assert_eq!(carried, listed, "{}: the sample's keys", wire.name);

        let written = (wire.round_trip)(wire.sample.clone())
            .unwrap_or_else(|error| panic!("{}: {error}", wire.name));
        let written = written.as_object().expect("an object");
        lost.extend(
            sent.keys()
                .chain(written.keys())
                .filter(|key| sent.get(*key) != written.get(*key))
                .map(|key| (wire.name.to_string(), key.clone())),
        );

        for key in listed.difference(&required) {
            let mut without = sent.clone();
            without.remove(key);
            if let Err(error) = (wire.round_trip)(Value::Object(without)) {
                panic!("{} without `{key}`: {error}", wire.name);
            }
        }
    }

    assert_eq!(lost, documented_gaps());
}
