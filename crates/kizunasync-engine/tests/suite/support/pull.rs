//! Pull pages and the bucket parameters those pages carry.

use kizunasync_protocol::{PullResponse, RowChange};
use serde_json::{Map, Value, json};

pub fn params(pairs: &[(&str, &str)]) -> Map<String, Value> {
    pairs
        .iter()
        .map(|(key, value)| ((*key).to_string(), json!(value)))
        .collect()
}

pub fn page(cursor: &str, has_more: bool, rows: &[(&str, &str)]) -> PullResponse {
    PullResponse {
        cursor: cursor.into(),
        has_more,
        rows: rows
            .iter()
            .map(|(pk, owner)| RowChange {
                table: "todos".into(),
                pk: (*pk).into(),
                seq: cursor.into(),
                columns: params(&[("owner_id", owner)]),
                deleted: false,
            })
            .collect(),
        tombstones: vec![],
        signal: None,
        conflicts: None,
        unreadable: vec![],
        unreadable_conflicts: vec![],
    }
}
