//! Decoding of the pull and push replies, shared by every transport.
//!
//! A reply is parsed as one JSON value. Only when that fails is it read again row
//! by row, with each stored value held as raw text and parsed on its own: one
//! value the parser refuses (nesting past its depth limit, a number outside the
//! `f64` range) then costs that value, not the reply. A reply whose outer shape
//! does not parse either keeps the first parser's error.

use crate::error::EngineError;
use kizunasync_protocol::{
    BatchOutcome, ColumnValues, Conflict, Cursor, PullResponse, PushResponse, RowChange, RowKey,
    Seq, Signal, Tombstone, UnreadableRow, UnreadableServerRow, Uuid, Verdict,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer};
use serde_json::Value;
use serde_json::value::RawValue;

/// The reason for a value that parses but is not the object a row is.
const NOT_AN_OBJECT: &str = "not a JSON object";

/// A reply type a transport decodes.
pub trait WireReply: DeserializeOwned {
    /// `body` read row by row, or `None` when its outer shape does not parse
    /// or the type holds no stored values.
    #[must_use]
    fn decode_rows(_body: &[u8]) -> Option<Self> {
        None
    }
}

impl WireReply for Value {}

impl WireReply for PullResponse {
    fn decode_rows(body: &[u8]) -> Option<Self> {
        serde_json::from_slice::<RawPull>(body).ok().map(Self::from)
    }
}

impl WireReply for PushResponse {
    fn decode_rows(body: &[u8]) -> Option<Self> {
        serde_json::from_slice::<RawPush>(body).ok().map(Self::from)
    }
}

/// The reply `body` holds, keeping every value the parser can read.
///
/// # Errors
///
/// Returns [`EngineError::Json`] when the body does not have the reply's shape.
pub fn decode<T: WireReply>(body: &[u8]) -> Result<T, EngineError> {
    serde_json::from_slice::<Value>(body)
        .and_then(serde_json::from_value)
        .or_else(|error| T::decode_rows(body).ok_or(error))
        .map_err(EngineError::from)
}

/// One stored value, or the parser's reason for refusing it. A type mismatch is
/// named by a fixed text, because the parser's own quotes the value.
fn read<T: DeserializeOwned>(raw: &RawValue) -> Result<T, String> {
    serde_json::from_str(raw.get()).map_err(|error| {
        if error.is_data() {
            NOT_AN_OBJECT.to_owned()
        } else {
            error.to_string()
        }
    })
}

/// A field that is present, `null` included.
fn present<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Box<RawValue>>, D::Error> {
    Box::<RawValue>::deserialize(deserializer).map(Some)
}

// MARK: - Pull

#[derive(Deserialize)]
struct RawPull {
    cursor: Cursor,
    has_more: bool,
    #[serde(default)]
    rows: Vec<RawRow>,
    #[serde(default)]
    tombstones: Vec<Tombstone>,
    #[serde(default)]
    signal: Option<Signal>,
    #[serde(default)]
    conflicts: Option<Vec<RawConflict>>,
    #[serde(default)]
    unreadable: Vec<UnreadableRow>,
    #[serde(default)]
    unreadable_conflicts: Vec<UnreadableRow>,
}

#[derive(Deserialize)]
struct RawRow {
    table: String,
    pk: RowKey,
    seq: Seq,
    #[serde(default, alias = "row", deserialize_with = "present")]
    columns: Option<Box<RawValue>>,
    #[serde(default)]
    deleted: bool,
}

#[derive(Deserialize)]
struct RawConflict {
    table: String,
    pk: RowKey,
    column_name: String,
    loser_value: Box<RawValue>,
    winner_mutation_id: String,
    conflict_mode: String,
    winner_seq: Seq,
}

impl From<RawPull> for PullResponse {
    fn from(raw: RawPull) -> Self {
        let mut unreadable = raw.unreadable;
        let mut unreadable_conflicts = raw.unreadable_conflicts;
        let rows = raw
            .rows
            .into_iter()
            .filter_map(|row| {
                let (change, lost) = row.read();
                unreadable.extend(lost);
                change
            })
            .collect();
        let conflicts = raw.conflicts.map(|conflicts| {
            conflicts
                .into_iter()
                .filter_map(|conflict| {
                    conflict
                        .read()
                        .map_err(|lost| unreadable_conflicts.push(lost))
                        .ok()
                })
                .collect()
        });

        Self {
            cursor: raw.cursor,
            has_more: raw.has_more,
            rows,
            tombstones: raw.tombstones,
            signal: raw.signal,
            conflicts,
            unreadable,
            unreadable_conflicts,
        }
    }
}

impl RawRow {
    /// The change to apply, and what of it this client cannot read. A deletion
    /// needs no columns, so it applies although its columns are refused.
    fn read(self) -> (Option<RowChange>, Option<UnreadableRow>) {
        let parsed = self.columns.as_deref().map(read::<ColumnValues>);
        let (columns, reason) = match parsed.transpose() {
            Ok(columns) => (Some(columns.unwrap_or_default()), None),
            Err(reason) => (self.deleted.then(ColumnValues::new), Some(reason)),
        };
        let lost = reason.map(|reason| UnreadableRow {
            table: self.table.clone(),
            pk: self.pk.clone(),
            seq: self.seq.clone(),
            reason,
        });
        let change = columns.map(|columns| RowChange {
            table: self.table,
            pk: self.pk,
            seq: self.seq,
            columns,
            deleted: self.deleted,
        });

        (change, lost)
    }
}

impl RawConflict {
    fn read(self) -> Result<Conflict, UnreadableRow> {
        match read(&self.loser_value) {
            Ok(loser_value) => Ok(Conflict {
                table: self.table,
                pk: self.pk,
                column_name: self.column_name,
                loser_value,
                winner_mutation_id: self.winner_mutation_id,
                conflict_mode: self.conflict_mode,
                winner_seq: self.winner_seq,
            }),
            Err(reason) => Err(UnreadableRow {
                table: self.table,
                pk: self.pk,
                seq: self.winner_seq,
                reason,
            }),
        }
    }
}

// MARK: - Push

#[derive(Deserialize)]
struct RawPush {
    #[serde(default)]
    verdicts: Option<Vec<RawVerdict>>,
    #[serde(default)]
    signal: Option<Signal>,
    #[serde(default)]
    batch: Option<RawBatch>,
    #[serde(default)]
    unreadable: Vec<UnreadableServerRow>,
}

#[derive(Deserialize)]
struct RawVerdict {
    mutation_id: Uuid,
    verdict: String,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    server_row: Option<Box<RawValue>>,
}

#[derive(Deserialize)]
struct RawBatch {
    outcome: String,
    #[serde(default)]
    offender_mutation_id: Option<Uuid>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    server_row: Option<Box<RawValue>>,
}

/// The server row of one verdict or abort: an unreadable one is left out of it
/// and listed under the mutation it answered.
fn server_row(
    raw: Option<&RawValue>,
    mutation_id: &str,
    unreadable: &mut Vec<UnreadableServerRow>,
) -> Option<ColumnValues> {
    read(raw?)
        .map_err(|reason| {
            unreadable.push(UnreadableServerRow {
                mutation_id: mutation_id.to_owned(),
                reason,
            });
        })
        .ok()
}

impl From<RawPush> for PushResponse {
    fn from(raw: RawPush) -> Self {
        let mut unreadable = raw.unreadable;
        let verdicts = raw.verdicts.map(|verdicts| {
            verdicts
                .into_iter()
                .map(|verdict| Verdict {
                    server_row: server_row(
                        verdict.server_row.as_deref(),
                        &verdict.mutation_id,
                        &mut unreadable,
                    ),
                    mutation_id: verdict.mutation_id,
                    verdict: verdict.verdict,
                    reason: verdict.reason,
                })
                .collect()
        });
        let batch = raw.batch.map(|batch| BatchOutcome {
            server_row: server_row(
                batch.server_row.as_deref(),
                batch.offender_mutation_id.as_deref().unwrap_or_default(),
                &mut unreadable,
            ),
            outcome: batch.outcome,
            offender_mutation_id: batch.offender_mutation_id,
            reason: batch.reason,
        });

        Self {
            verdicts,
            signal: raw.signal,
            batch,
            unreadable,
        }
    }
}
