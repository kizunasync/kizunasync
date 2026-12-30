//! What every bridge (`kizunasync-ffi`, `kizunasync-napi`, `kizunasync-wasm`) needs before it
//! can build an engine: the embedder's JSON config turned into an
//! [`EngineConfig`], and the store the embedder named.
//!
//! One owner for the three bridges, so a config accepted by one of them is
//! accepted identically by the others; a bridge that parsed its own would let
//! the same JSON mean two things. `kizunasync-napi`, `kizunasync-ffi` and `kizunasync-wasm` are
//! its only callers, and every embedder reaches an engine through one of them.

use crate::config::{
    AttachmentSpec, DEFAULT_ATTACHMENT_ATTEMPTS, EngineConfig, SyncMode, TableConfig, default_key,
};
use crate::error::EngineError;
use kizunasync_protocol::{ColumnValues, ConflictMode};
use kizunasync_store::LocalStore;
use serde_json::Value;
use std::collections::BTreeMap;

/// The first non-empty string among `keys`, for the `snake_case`/`camelCase`
/// pairs every embedder spells differently.
#[must_use]
pub fn first_str(v: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| v.get(*key).and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// The `database_path` the embedder spelled, read raw so every bridge refuses the
/// same values: absent or null is no path, a string is that string including the
/// empty one, and any other JSON type is a configuration error. The opener, not
/// this, decides what a given string means.
///
/// # Errors
///
/// [`EngineError::Config`] when the key holds anything but a string or null.
pub fn database_path(v: &Value) -> Result<Option<&str>, EngineError> {
    match v.get("database_path").or_else(|| v.get("databasePath")) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(path)) => Ok(Some(path)),
        Some(_) => Err(EngineError::Config("database_path must be a string".into())),
    }
}

/// Parse [`EngineConfig`] from the embedder's JSON. Every field the engine
/// cannot invent is required: a defaulted `client_id` would sync a client under
/// a made-up identity instead of failing at create time. An optional key may be
/// absent or null; present with another JSON type, it is refused rather than
/// read as absent.
///
/// The engine derives the pull scope from `bucket_params`, and an empty map is
/// the unbucketed table of `docs/sync/sync-rules-and-buckets.md`. A table with a
/// `bucket_column` starts with that column set to `""` unless the config names
/// a value, so its pull is refused with `BUCKET_UNSET` until `set_bucket`
/// fills it. A `bucket_owner` table waits for the store's owner instead, which
/// the engine fills in itself.
///
/// # Errors
///
/// [`EngineError::Config`] naming the offending field when a key is absent,
/// empty, or of the wrong JSON type, when a table's `key` is empty, holds
/// something other than a column name, repeats a column, or is not `["id"]` on
/// a table with attachment columns, and naming the table when a `bucket_owner`
/// table has no bucket column, is bucketed on a key column, or names a value
/// for its bucket column.
pub fn parse_config(v: &Value) -> Result<EngineConfig, EngineError> {
    let client_id = v
        .get("client_id")
        .and_then(|c| c.as_str())
        .filter(|id| !id.is_empty())
        .ok_or_else(|| EngineError::Config("client_id is required".into()))?;

    let mut tables = BTreeMap::new();
    match v.get("tables") {
        None | Some(Value::Null) => {}
        Some(Value::Object(obj)) => {
            for (name, cfg) in obj {
                tables.insert(name.clone(), parse_table(name, cfg)?);
            }
        }
        Some(_) => return Err(EngineError::Config("tables must be an object".into())),
    }

    Ok(EngineConfig {
        tables,
        schema_version: parse_schema_version(v)?,
        default_limit: parse_default_limit(v)?,
        attachment_attempts: parse_attachment_attempts(v)?,
        client_id: client_id.into(),
    })
}

fn parse_table(name: &str, cfg: &Value) -> Result<TableConfig, EngineError> {
    if !cfg.is_object() {
        return Err(EngineError::Config(format!(
            "tables.{name} must be an object"
        )));
    }

    let bucket_column = match cfg.get("bucket_column") {
        None | Some(Value::Null) => "",
        Some(Value::String(column)) => column.as_str(),
        Some(_) => {
            return Err(EngineError::Config(format!(
                "tables.{name}.bucket_column must be a string"
            )));
        }
    };
    let mut bucket_params = match cfg.get("bucket_params") {
        None | Some(Value::Null) => ColumnValues::new(),
        Some(Value::Object(params)) => params.clone(),
        Some(_) => {
            return Err(EngineError::Config(format!(
                "tables.{name}.bucket_params must be an object"
            )));
        }
    };
    if !bucket_column.is_empty() {
        bucket_params
            .entry(bucket_column)
            .or_insert_with(|| Value::String(String::new()));
    }
    let bucket_owner = match cfg.get("bucket_owner") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => {
            return Err(EngineError::Config(format!(
                "tables.{name}.bucket_owner must be a boolean"
            )));
        }
    };
    let key = parse_key(name, cfg)?;
    if bucket_owner {
        refuse_unfillable_owner_bucket(name, bucket_column, &bucket_params, &key)?;
    }
    let soft_delete_column = match cfg.get("soft_delete_column") {
        None | Some(Value::Null) => None,
        Some(Value::String(column)) => Some(column.clone()).filter(|column| !column.is_empty()),
        Some(_) => {
            return Err(EngineError::Config(format!(
                "tables.{name}.soft_delete_column must be a string"
            )));
        }
    };

    let attachments = parse_attachments(name, cfg)?;
    if !attachments.is_empty() && key != default_key() {
        return Err(EngineError::Config(format!(
            "tables.{name}.key must be [\"id\"] on a table with attachment columns, because an object path embeds the row's id"
        )));
    }

    Ok(TableConfig {
        bucket_column: bucket_column.into(),
        bucket_params,
        bucket_owner,
        attachments,
        soft_delete_column,
        sync_mode: parse_sync_mode(name, cfg)?,
        conflict_mode: parse_conflict_mode(name, cfg)?,
        key,
    })
}

/// The table's key columns, in the order the pk spells them. Absent or null is
/// `["id"]`; anything but a list of distinct, non-empty column names is
/// refused, because reading it as `id` would sync the table under a key the
/// server does not use.
fn parse_key(table: &str, cfg: &Value) -> Result<Vec<String>, EngineError> {
    let columns = match cfg.get("key") {
        None | Some(Value::Null) => return Ok(default_key()),
        Some(Value::Array(columns)) if !columns.is_empty() => columns,
        Some(_) => {
            return Err(EngineError::Config(format!(
                "tables.{table}.key must be a non-empty array of column names"
            )));
        }
    };

    let mut key: Vec<String> = Vec::with_capacity(columns.len());
    for column in columns {
        let Some(name) = column.as_str().filter(|name| !name.is_empty()) else {
            return Err(EngineError::Config(format!(
                "tables.{table}.key holds {column}, which is not a column name"
            )));
        };
        if key.iter().any(|kept| kept == name) {
            return Err(EngineError::Config(format!(
                "tables.{table}.key names \"{name}\" twice"
            )));
        }
        key.push(name.to_string());
    }
    Ok(key)
}

/// Owner buckets are filled by the engine only, so a `bucket_owner` table
/// needs a bucket column to fill, one that is not a key column, and no value
/// of its own for that column. `bucket_params` holds `""` there when the
/// config names none, and that is the only value accepted.
fn refuse_unfillable_owner_bucket(
    name: &str,
    bucket_column: &str,
    bucket_params: &ColumnValues,
    key: &[String],
) -> Result<(), EngineError> {
    if bucket_column.is_empty() {
        return Err(EngineError::Config(format!(
            "tables.{name}.bucket_owner needs a non-empty bucket_column"
        )));
    }
    if key.iter().any(|column| column == bucket_column) {
        return Err(EngineError::Config(format!(
            "tables.{name}.bucket_owner cannot fill the key column \"{bucket_column}\""
        )));
    }
    if bucket_params
        .get(bucket_column)
        .is_some_and(|value| value.as_str() != Some(""))
    {
        return Err(EngineError::Config(format!(
            "tables.{name}.bucket_params.{bucket_column} cannot be set on a bucket_owner table: the engine fills it with the store owner"
        )));
    }
    Ok(())
}

/// The app's table schema version. Absent or null is version 1; a present value
/// that is not an integer is refused, because reading it as 1 would pass the
/// server's schema gate under a version the app never declared.
fn parse_schema_version(v: &Value) -> Result<i64, EngineError> {
    match v.get("schema_version") {
        None | Some(Value::Null) => Ok(1),
        Some(value) => value
            .as_i64()
            .ok_or_else(|| EngineError::Config("schema_version must be an integer".into())),
    }
}

/// Open the store the embedder named: `None` or `":memory:"` is a private
/// in-memory database, anything else is a file path.
///
/// # Errors
///
/// [`EngineError::Store`] when the database cannot be opened or migrated, so the
/// caller reads the store's own code instead of a sentence, and
/// [`EngineError::Config`] for an empty path.
pub fn open_store_at(path: Option<&str>) -> Result<LocalStore, EngineError> {
    match path {
        None | Some(":memory:") => Ok(LocalStore::open_in_memory()?),
        Some("") => Err(EngineError::Config(
            "database_path must be a non-empty path or \":memory:\"".into(),
        )),
        Some(path) => Ok(LocalStore::open_path(path)?),
    }
}

/// Same rules as [`open_store_at`], but a name opens through the async wasm32
/// VFS installer instead of the synchronous (and always-failing) wasm
/// `open_path`.
///
/// The failure keeps the [`kizunasync_store::StoreError`] rather than flattening it
/// to text: the browser is the only caller, and a pool held by another tab
/// (retry later) reads exactly like a browser with no persistent VFS at all
/// (never retry) once both are a message.
///
/// # Errors
///
/// Returns the store's error when the database cannot be opened or migrated,
/// and an unavailable-engine error for an empty path.
#[cfg(target_arch = "wasm32")]
pub async fn open_store_at_async(path: Option<&str>) -> Result<LocalStore, EngineError> {
    match path {
        None | Some(":memory:") => LocalStore::open_in_memory().map_err(EngineError::Store),
        Some("") => Err(EngineError::EngineUnavailable {
            message: "database_path must be a non-empty path or \":memory:\"".into(),
        }),
        Some(name) => LocalStore::open_path_async(name)
            .await
            .map_err(EngineError::Store),
    }
}

/// Pull page size. Absent or null means the embedder expressed no preference and
/// the request omits `limit` entirely; a present value that is not a positive
/// integer is a configuration error, never a silent default; a page of zero or
/// fewer rows would make every pull degenerate.
fn parse_default_limit(v: &Value) -> Result<Option<i64>, EngineError> {
    match v.get("default_limit").or_else(|| v.get("defaultLimit")) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => match value.as_i64() {
            Some(limit) if limit > 0 => Ok(Some(limit)),
            Some(_) => Err(EngineError::Config(
                "default_limit must be a positive integer".into(),
            )),
            None => Err(EngineError::Config(
                "default_limit must be an integer".into(),
            )),
        },
    }
}

/// Attachment budget. Absent or null is the shipped default; a present value
/// that is not an integer of one or more is a configuration error, because a
/// budget of zero would fail every attachment on its first claim and a fractional
/// one names no attempt at all.
fn parse_attachment_attempts(v: &Value) -> Result<i64, EngineError> {
    match v
        .get("attachment_attempts")
        .or_else(|| v.get("attachmentAttempts"))
    {
        None | Some(Value::Null) => Ok(DEFAULT_ATTACHMENT_ATTEMPTS),
        Some(value) => match value.as_i64() {
            Some(attempts) if attempts >= 1 => Ok(attempts),
            Some(_) => Err(EngineError::Config(
                "attachment_attempts must be 1 or more".into(),
            )),
            None => Err(EngineError::Config(
                "attachment_attempts must be an integer".into(),
            )),
        },
    }
}

/// Sync direction. The value set is closed: an unknown spelling is refused
/// rather than defaulted, because defaulting a misspelled `pull-only` to
/// `read-write` would let this device push a table the server owns.
fn parse_sync_mode(table: &str, cfg: &Value) -> Result<SyncMode, EngineError> {
    match cfg.get("sync_mode").or_else(|| cfg.get("syncMode")) {
        None | Some(Value::Null) => Ok(SyncMode::ReadWrite),
        Some(Value::String(mode)) => match mode.as_str() {
            "read-write" => Ok(SyncMode::ReadWrite),
            "pull-only" => Ok(SyncMode::PullOnly),
            other => Err(EngineError::Config(format!(
                "tables.{table}.sync_mode must be \"read-write\" or \"pull-only\", got \"{other}\""
            ))),
        },
        Some(_) => Err(EngineError::Config(format!(
            "tables.{table}.sync_mode must be a string"
        ))),
    }
}

/// Conflict-resolution mode. The value set is closed and an unknown spelling is
/// refused rather than defaulted, because reading a misspelled `hlc` as
/// `arrival` would drop the origin order the server resolves the column by.
fn parse_conflict_mode(table: &str, cfg: &Value) -> Result<ConflictMode, EngineError> {
    match cfg.get("conflict_mode").or_else(|| cfg.get("conflictMode")) {
        None | Some(Value::Null) => Ok(ConflictMode::Arrival),
        Some(Value::String(mode)) => mode.parse().map_err(|_| {
            EngineError::Config(format!(
                "tables.{table}.conflict_mode must be \"arrival\" or \"hlc\", got \"{mode}\""
            ))
        }),
        Some(_) => Err(EngineError::Config(format!(
            "tables.{table}.conflict_mode must be a string"
        ))),
    }
}

fn parse_attachments(
    table: &str,
    cfg: &Value,
) -> Result<BTreeMap<String, AttachmentSpec>, EngineError> {
    let obj = match cfg.get("attachments") {
        None | Some(Value::Null) => return Ok(BTreeMap::new()),
        Some(Value::Object(obj)) => obj,
        Some(_) => {
            return Err(EngineError::Config(format!(
                "tables.{table}.attachments must be an object"
            )));
        }
    };

    let mut attachments = BTreeMap::new();
    for (column, spec) in obj {
        let map = spec.as_object().ok_or_else(|| {
            EngineError::Config(format!(
                "tables.{table}.attachments.{column} must be an object"
            ))
        })?;
        let bucket = map
            .get("storage_bucket")
            .or_else(|| map.get("storageBucket"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                EngineError::Config(format!(
                    "tables.{table}.attachments.{column}.storage_bucket is required"
                ))
            })?;
        let owner = map
            .get("owner_column")
            .or_else(|| map.get("ownerColumn"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                EngineError::Config(format!(
                    "tables.{table}.attachments.{column}.owner_column is required"
                ))
            })?;
        attachments.insert(
            column.clone(),
            AttachmentSpec {
                storage_bucket: bucket.into(),
                owner_column: owner.into(),
            },
        );
    }
    Ok(attachments)
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::{database_path, open_store_at, parse_config};
    use crate::error::EngineError;
    use crate::error_catalog::CONFIG_INVALID;
    use serde_json::{Value, json};

    /// An owner bucket is the engine's to fill, so the flag is refused on a
    /// table with no bucket column, on one bucketed on the primary key, and
    /// next to a value the config already names for that column. The refusal
    /// names the table, and the column when there is one.
    #[test]
    fn an_owner_bucket_the_engine_cannot_fill_is_refused() {
        let parse =
            |todos: Value| parse_config(&json!({ "client_id": "u", "tables": { "todos": todos } }));

        for (todos, named) in [
            (json!({ "bucket_owner": true }), "tables.todos"),
            (
                json!({ "bucket_owner": true, "bucket_column": "" }),
                "tables.todos",
            ),
            (
                json!({ "bucket_owner": true, "bucket_column": null }),
                "tables.todos",
            ),
            (
                json!({ "bucket_owner": true, "bucket_column": "id" }),
                "tables.todos",
            ),
            (
                json!({
                    "bucket_owner": true,
                    "bucket_column": "owner_id",
                    "bucket_params": { "owner_id": "u1" },
                }),
                "tables.todos.bucket_params.owner_id",
            ),
            (
                json!({
                    "bucket_owner": true,
                    "bucket_column": "owner_id",
                    "bucket_params": { "owner_id": null },
                }),
                "tables.todos.bucket_params.owner_id",
            ),
        ] {
            let refused = parse(todos.clone()).unwrap_err();
            let EngineError::Config(message) = &refused else {
                panic!("{todos} was not refused as a config fault: {refused}");
            };
            assert!(message.contains(named), "{message} does not name {named}");
            assert_eq!(refused.code(), CONFIG_INVALID);
        }
    }

    /// The value the parser leaves unset, and a key that is not the bucket
    /// column, are no configured owner value. Without the flag, every shape
    /// stays legal.
    #[test]
    fn an_owner_bucket_left_to_the_engine_is_accepted() {
        let config = parse_config(&json!({
            "client_id": "u",
            "tables": {
                "todos": {
                    "bucket_owner": true,
                    "bucket_column": "owner_id",
                    "bucket_params": { "owner_id": "", "lane": "l1" },
                },
                "boards": { "bucket_owner": false, "bucket_column": "id" },
                "cards": {
                    "bucket_owner": false,
                    "bucket_column": "team_id",
                    "bucket_params": { "team_id": "t1" },
                },
            },
        }))
        .expect("config");

        assert!(config.tables["todos"].bucket_owner);
        assert_eq!(
            Value::Object(config.tables["todos"].bucket_params.clone()),
            json!({ "owner_id": "", "lane": "l1" })
        );
        assert!(!config.tables["boards"].bucket_owner);
        assert!(!config.tables["cards"].bucket_owner);
    }

    /// A key names at least one column, each a non-empty string, none twice.
    /// Anything else is refused rather than read as `id`, which would sync the
    /// table under a key the server does not use.
    #[test]
    fn a_malformed_key_is_config_invalid_naming_the_table() {
        for key in [
            json!([]),
            json!("id"),
            json!({ "id": true }),
            json!(["hall", 1]),
            json!(["hall", null]),
            json!(["hall", ""]),
            json!(["hall", "seat", "hall"]),
        ] {
            let refused = parse_config(&json!({
                "client_id": "u",
                "tables": { "seats": { "key": key.clone() } },
            }))
            .unwrap_err();
            let EngineError::Config(message) = &refused else {
                panic!("{key} was not refused as a config fault: {refused}");
            };
            assert!(message.contains("tables.seats.key"), "{message}");
            assert_eq!(refused.code(), CONFIG_INVALID);
        }
    }

    /// Attachment object paths embed the row's `id`, so a table with an
    /// attachment column keeps the `id` key, spelled out or left to the default.
    #[test]
    fn an_attachment_table_keeps_the_id_key() {
        let attachments = json!({ "photo": { "storage_bucket": "b", "owner_column": "owner_id" } });
        for key in [Value::Null, json!(["id"])] {
            let config = parse_config(&json!({
                "client_id": "u",
                "tables": { "todos": { "attachments": attachments.clone(), "key": key } },
            }))
            .expect("config");
            assert_eq!(config.tables["todos"].key, ["id"]);
        }

        for key in [json!(["slug"]), json!(["id", "n"])] {
            let refused = parse_config(&json!({
                "client_id": "u",
                "tables": { "todos": { "attachments": attachments.clone(), "key": key.clone() } },
            }))
            .unwrap_err();
            let EngineError::Config(message) = &refused else {
                panic!("{key} was not refused as a config fault: {refused}");
            };
            assert!(message.contains("tables.todos.key"), "{message}");
            assert_eq!(refused.code(), CONFIG_INVALID);
        }
    }

    /// An owner bucket the engine fills can be no key column, whichever column
    /// the key names: the key is immutable and the owner fill writes it.
    #[test]
    fn an_owner_bucket_on_a_key_column_is_refused() {
        let refused = parse_config(&json!({
            "client_id": "u",
            "tables": {
                "seats": {
                    "bucket_owner": true,
                    "bucket_column": "owner_id",
                    "key": ["owner_id", "seat"],
                },
            },
        }))
        .unwrap_err();
        let EngineError::Config(message) = &refused else {
            panic!("not a config fault: {refused}");
        };
        assert!(message.contains("tables.seats"), "{message}");
        assert!(message.contains("owner_id"), "{message}");

        let config = parse_config(&json!({
            "client_id": "u",
            "tables": {
                "seats": {
                    "bucket_owner": true,
                    "bucket_column": "id",
                    "key": ["hall", "seat"],
                },
            },
        }))
        .expect("an id column outside the key is an ordinary column");
        assert!(config.tables["seats"].bucket_owner);
    }

    // MARK: - Properties

    use crate::config::{EngineConfig, TableConfig};
    use crate::engine::tests::check_cases;
    use proptest::prelude::*;
    use proptest::sample::select;
    use proptest::test_runner::TestCaseResult;

    /// One config key as the doc comments and the reference pages state it.
    struct Key {
        name: &'static str,
        /// The `camelCase` spelling, where the parser reads one.
        alias: Option<&'static str>,
        /// Whether the key belongs to one table rather than to the config.
        per_table: bool,
        /// The JSON type and range the key accepts.
        accepts: fn(&Value) -> bool,
        /// The parsed field when the key is absent or null; `None` for a required key.
        absent: Option<&'static str>,
    }

    fn row(
        name: &'static str,
        alias: Option<&'static str>,
        per_table: bool,
        accepts: fn(&Value) -> bool,
        absent: Option<&'static str>,
    ) -> Key {
        Key {
            name,
            alias,
            per_table,
            accepts,
            absent,
        }
    }

    fn is_name(value: &Value) -> bool {
        value.as_str().is_some_and(|text| !text.is_empty())
    }

    fn is_column_list(value: &Value) -> bool {
        value.as_array().is_some_and(|columns| {
            let distinct: std::collections::BTreeSet<&str> =
                columns.iter().filter_map(Value::as_str).collect();
            !columns.is_empty() && columns.iter().all(is_name) && distinct.len() == columns.len()
        })
    }

    fn is_attachment_map(value: &Value) -> bool {
        value.as_object().is_some_and(|columns| {
            columns.values().all(|spec| {
                let named = |snake: &str, camel: &str| {
                    spec.get(snake)
                        .or_else(|| spec.get(camel))
                        .is_some_and(is_name)
                };
                spec.is_object()
                    && named("storage_bucket", "storageBucket")
                    && named("owner_column", "ownerColumn")
            })
        })
    }

    fn keys() -> Vec<Key> {
        let text: fn(&Value) -> bool = Value::is_string;
        vec![
            row("client_id", None, false, is_name, None),
            row(
                "tables",
                None,
                false,
                |v| {
                    v.as_object()
                        .is_some_and(|t| t.values().all(Value::is_object))
                },
                Some("{}"),
            ),
            row("schema_version", None, false, Value::is_i64, Some("1")),
            row(
                "default_limit",
                Some("defaultLimit"),
                false,
                |v| v.as_i64().is_some_and(|limit| limit > 0),
                Some("null"),
            ),
            row(
                "attachment_attempts",
                Some("attachmentAttempts"),
                false,
                |v| v.as_i64().is_some_and(|attempts| attempts >= 1),
                Some("5"),
            ),
            row(
                "database_path",
                Some("databasePath"),
                false,
                text,
                Some("null"),
            ),
            row("bucket_column", None, true, text, Some(r#""""#)),
            row("bucket_params", None, true, Value::is_object, Some("{}")),
            row("bucket_owner", None, true, Value::is_boolean, Some("false")),
            row("soft_delete_column", None, true, text, Some("null")),
            row("key", None, true, is_column_list, Some(r#"["id"]"#)),
            row("attachments", None, true, is_attachment_map, Some("{}")),
            row(
                "sync_mode",
                Some("syncMode"),
                true,
                |v| matches!(v.as_str(), Some("read-write" | "pull-only")),
                Some(r#""read-write""#),
            ),
            row(
                "conflict_mode",
                Some("conflictMode"),
                true,
                |v| matches!(v.as_str(), Some("arrival" | "hlc")),
                Some(r#""arrival""#),
            ),
        ]
    }

    /// Every field of a parsed config. The patterns name each field, so a new
    /// one has to be listed here, and then needs its row in [`keys`].
    fn snapshot(config: &EngineConfig) -> Value {
        let EngineConfig {
            tables,
            schema_version,
            default_limit,
            attachment_attempts,
            client_id,
        } = config;
        let tables: serde_json::Map<String, Value> = tables
            .iter()
            .map(|(name, table)| (name.clone(), table_snapshot(table)))
            .collect();
        json!({
            "tables": tables,
            "schema_version": schema_version,
            "default_limit": default_limit,
            "attachment_attempts": attachment_attempts,
            "client_id": client_id,
        })
    }

    fn table_snapshot(table: &TableConfig) -> Value {
        let TableConfig {
            bucket_column,
            bucket_params,
            bucket_owner,
            attachments,
            soft_delete_column,
            sync_mode,
            conflict_mode,
            key,
        } = table;
        json!({
            "bucket_column": bucket_column,
            "bucket_params": bucket_params,
            "bucket_owner": bucket_owner,
            "attachments": attachments,
            "soft_delete_column": soft_delete_column,
            "sync_mode": sync_mode,
            "conflict_mode": conflict_mode,
            "key": key,
        })
    }

    /// The parsed field an accepted `value` of `key` reads as. An empty `soft_delete_column` names no column, so it reads as absent.
    fn field_of(key: &str, value: &Value) -> Value {
        match key {
            "soft_delete_column" if value == "" => Value::Null,
            "tables" => value
                .as_object()
                .into_iter()
                .flatten()
                .map(|(name, _)| (name.clone(), default_table("")))
                .collect::<serde_json::Map<_, _>>()
                .into(),
            "attachments" => value
                .as_object()
                .into_iter()
                .flatten()
                .map(|(column, spec)| {
                    let named = |snake: &str, camel: &str| {
                        spec.get(snake).or_else(|| spec.get(camel)).cloned()
                    };
                    let spec = json!({
                        "storage_bucket": named("storage_bucket", "storageBucket"),
                        "owner_column": named("owner_column", "ownerColumn"),
                    });
                    (column.clone(), spec)
                })
                .collect::<serde_json::Map<_, _>>()
                .into(),
            _ => value.clone(),
        }
    }

    /// A table that names nothing but its bucket column, `""` for none.
    fn default_table(bucket_column: &str) -> Value {
        let mut bucket_params = serde_json::Map::new();
        if !bucket_column.is_empty() {
            bucket_params.insert(bucket_column.into(), json!(""));
        }
        json!({
            "bucket_column": bucket_column,
            "bucket_params": bucket_params,
            "bucket_owner": false,
            "attachments": {},
            "soft_delete_column": null,
            "sync_mode": "read-write",
            "conflict_mode": "arrival",
            "key": ["id"],
        })
    }

    /// The config the base input parses to, with `field` in the place of `key`.
    fn expected_config(key: &Key, field: Value) -> Value {
        let mut expected = json!({
            "tables": { "items": default_table("owner_id") },
            "schema_version": 1,
            "default_limit": null,
            "attachment_attempts": 5,
            "client_id": "u",
        });
        if !key.per_table {
            expected[key.name] = field;
            return expected;
        }

        let table = &mut expected["tables"]["items"];
        table[key.name] = field;
        if key.name == "bucket_column" {
            let column = table["bucket_column"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            table["bucket_params"] = default_table(&column)["bucket_params"].clone();
        }
        if key.name == "bucket_params"
            && let Some(params) = table["bucket_params"].as_object_mut()
        {
            params.entry("owner_id").or_insert_with(|| json!(""));
        }
        expected
    }

    /// One key of a valid config replaced by `value`, or removed for `None`.
    fn check_config_key((name, value, camel): (&str, Option<Value>, bool)) -> TestCaseResult {
        let keys = keys();
        let Some(key) = keys.iter().find(|key| key.name == name) else {
            return Err(TestCaseError::fail(format!("{name} has no row")));
        };
        let mut input = json!({
            "client_id": "u",
            "tables": { "items": { "bucket_column": "owner_id" } },
        });
        let holder = if key.per_table {
            &mut input["tables"]["items"]
        } else {
            &mut input
        };
        let object = holder.as_object_mut().unwrap();
        object.remove(key.name);
        if let Some(value) = &value {
            let spelled = key.alias.filter(|_| camel).unwrap_or(key.name);
            object.insert(spelled.into(), value.clone());
        }

        let given = value.filter(|value| !value.is_null());
        let accepted = given
            .as_ref()
            .map_or(key.absent.is_some(), |value| (key.accepts)(value));
        let field = match &given {
            None => serde_json::from_str(key.absent.unwrap_or("null")).unwrap(),
            Some(value) => field_of(key.name, value),
        };
        let (read, expected) = if key.name == "database_path" {
            (database_path(&input).map(|path| json!(path)), field)
        } else {
            let read = parse_config(&input).map(|config| snapshot(&config));
            (read, expected_config(key, field))
        };

        match read {
            Ok(read) => {
                prop_assert!(accepted, "{input} was accepted as {read}");
                prop_assert_eq!(read, expected, "{}", input);
            }
            Err(refused) => {
                prop_assert!(!accepted, "{input} was refused: {refused}");
                prop_assert_config_invalid(&refused)?;
            }
        }
        if key.name == "database_path" && given.is_some_and(|path| path == "") {
            match open_store_at(Some("")) {
                Ok(_) => return Err(TestCaseError::fail("an empty path opened a store")),
                Err(refused) => prop_assert_config_invalid(&refused)?,
            }
        }
        Ok(())
    }

    fn prop_assert_config_invalid(refused: &EngineError) -> TestCaseResult {
        prop_assert!(matches!(refused, EngineError::Config(_)), "{refused}");
        prop_assert_eq!(refused.code(), CONFIG_INVALID);
        prop_assert!(!refused.is_budget_exempt());
        Ok(())
    }

    fn config_value() -> impl Strategy<Value = Value> {
        let integers = prop_oneof![select(vec![-1, 0, 1, i64::MIN, i64::MAX]), any::<i64>(),];
        let words = select(vec![
            "",
            ":memory:",
            "owner_id",
            "id",
            "read-write",
            "pull-only",
            "arrival",
            "hlc",
        ]);
        let structured = select(vec![
            json!([]),
            json!(["id"]),
            json!(["hall", "seat"]),
            json!(["id", "id"]),
            json!([""]),
            json!([1]),
            json!({}),
            json!({ "owner_id": "t1" }),
            json!({ "lane": "l1" }),
            json!({ "items": {} }),
            json!({ "items": {}, "notes": {} }),
            json!({ "items": 5 }),
            json!({ "items": null }),
            json!({ "photo": { "storage_bucket": "b", "owner_column": "o" } }),
            json!({ "photo": { "storageBucket": "b", "ownerColumn": "o" } }),
            json!({ "photo": { "storage_bucket": "", "owner_column": "o" } }),
            json!({ "photo": { "storage_bucket": "b" } }),
            json!({ "photo": 5 }),
        ]);
        prop_oneof![
            1 => Just(Value::Null),
            1 => any::<bool>().prop_map(Value::from),
            2 => integers.prop_map(Value::from),
            1 => any::<i32>().prop_map(|n| json!(f64::from(n) + 0.5)),
            2 => words.prop_map(Value::from),
            1 => any::<String>().prop_map(Value::from),
            3 => structured,
        ]
    }

    fn pinned_config_keys() -> Vec<(&'static str, Option<Value>, bool)> {
        let absent = [
            "client_id",
            "database_path",
            "default_limit",
            "attachment_attempts",
            "bucket_column",
            "bucket_params",
            "bucket_owner",
            "schema_version",
            "sync_mode",
            "attachments",
            "key",
        ];
        let written = [
            ("client_id", json!("")),
            ("database_path", json!(5)),
            ("database_path", json!(false)),
            ("database_path", json!("")),
            ("database_path", json!(null)),
            ("default_limit", json!(0)),
            ("default_limit", json!(-5)),
            ("default_limit", json!("50")),
            ("default_limit", json!(50)),
            ("default_limit", json!(null)),
            ("attachment_attempts", json!(0)),
            ("attachment_attempts", json!(2)),
            ("bucket_column", json!(5)),
            ("bucket_column", json!(123)),
            ("bucket_column", json!("")),
            ("bucket_column", json!("team_id")),
            ("bucket_column", json!("id")),
            ("bucket_column", json!(null)),
            ("tables", json!(5)),
            ("tables", json!(["items"])),
            ("tables", json!({ "items": 5 })),
            ("tables", json!(null)),
            ("attachments", json!([])),
            ("attachments", json!(null)),
            ("bucket_params", json!("u1")),
            ("bucket_params", json!(null)),
            ("bucket_params", json!({ "owner_id": "t1" })),
            ("bucket_params", json!({ "lane": "l1" })),
            ("soft_delete_column", json!(true)),
            ("soft_delete_column", json!(null)),
            ("soft_delete_column", json!("")),
            ("soft_delete_column", json!("deleted_at")),
            ("schema_version", json!("2")),
            ("schema_version", json!(1.5)),
            ("schema_version", json!(null)),
            ("bucket_owner", json!(true)),
            ("bucket_owner", json!(false)),
            ("bucket_owner", json!(null)),
            ("bucket_owner", json!("true")),
            ("bucket_owner", json!(1)),
            ("bucket_owner", json!({})),
            ("bucket_owner", json!([true])),
            ("key", json!(null)),
            ("key", json!(["seat", "hall"])),
            ("key", json!(["slug"])),
            ("key", json!(["id"])),
            ("sync_mode", json!("pull-only")),
        ];
        let camel = [
            ("database_path", json!("kizunasync.db")),
            ("default_limit", json!(25)),
            ("attachment_attempts", json!(9)),
            ("sync_mode", json!("bidirectional")),
            ("sync_mode", json!("pull-only")),
            ("conflict_mode", json!("hlc")),
        ];

        absent
            .into_iter()
            .map(|name| (name, None, false))
            .chain(written.into_iter().map(|(name, v)| (name, Some(v), false)))
            .chain(camel.into_iter().map(|(name, v)| (name, Some(v), true)))
            .collect()
    }

    #[test]
    fn a_config_value_is_kept_or_refused_as_config_invalid() {
        let keys = keys();
        let base = json!({ "client_id": "u", "tables": { "items": {} } });
        let fields = snapshot(&parse_config(&base).expect("config"));
        for (per_table, fields) in [(false, &fields), (true, &fields["tables"]["items"])] {
            for field in fields.as_object().unwrap().keys() {
                assert!(
                    keys.iter()
                        .any(|key| key.name == field && key.per_table == per_table),
                    "{field} has no row"
                );
            }
        }

        let names: Vec<&str> = keys.iter().map(|key| key.name).collect();
        let replaced = (
            select(names),
            proptest::option::weighted(0.9, config_value()),
            any::<bool>(),
        );
        check_cases(512, pinned_config_keys(), &replaced, check_config_key);
    }
}
