//! The envelope a host-side remote resolves with, and its mapping back to an
//! [`EngineError`].
//!
//! Shared by every bridge whose transport lives outside Rust (`kizunasync-napi`,
//! `kizunasync-wasm`): the host adapter owns the transport, its auth and its retry
//! classification, and encodes the outcome here. One parser, so the two hosts
//! cannot classify the same reply differently.

use crate::error::EngineError;
use crate::remote_reply::WireReply;
use serde::Deserialize;
use serde_json::value::RawValue;

/// What the host bridge resolves with. It NEVER rejects: an adapter that threw
/// would lose the `retryable` classification the dead-letter budget depends on,
/// so the bridge catches and encodes it here instead.
#[derive(Deserialize)]
struct RemoteEnvelope<T> {
    ok: bool,
    #[serde(default = "Option::default")]
    data: Option<T>,
    #[serde(default)]
    message: Option<String>,
    /// Absent ⇒ transient. Only an adapter that explicitly marked a fault
    /// PERMANENT may feed the budget that drops a queued write.
    #[serde(default)]
    retryable: Option<bool>,
    /// The adapter's transport code (`AUTH_SESSION_MISSING`, a PostgREST/SQLSTATE
    /// code, …), carried through to the bridge error envelope as-is.
    #[serde(default)]
    code: Option<String>,
}

/// Decode one envelope into the response the engine asked for. A stored value
/// the parser refuses costs that value alone: see [`crate::remote_reply`].
///
/// # Errors
///
/// Returns [`EngineError::Json`] for an unparseable envelope, the envelope's own
/// fault (retryable unless the adapter marked it permanent) for `ok: false`, and
/// a retryable remote error for an `ok: true` envelope that carries no data.
pub fn parse<T: WireReply>(raw: &str, operation: &str) -> Result<T, EngineError> {
    let envelope: RemoteEnvelope<T> =
        serde_json::from_str(raw).or_else(|error| parse_rows(raw).ok_or(error))?;
    if !envelope.ok {
        return Err(into_remote_error(envelope, operation));
    }

    envelope
        .data
        .ok_or_else(|| EngineError::remote(format!("{operation}: bridge resolved ok with no data")))
}

/// The envelope with its data read row by row, or `None` when the outer shape
/// does not parse.
fn parse_rows<T: WireReply>(raw: &str) -> Option<RemoteEnvelope<T>> {
    let outer: RemoteEnvelope<Box<RawValue>> = serde_json::from_str(raw).ok()?;
    let data = match outer.data {
        Some(data) => Some(T::decode_rows(data.get().as_bytes())?),
        None => None,
    };

    Some(RemoteEnvelope {
        ok: outer.ok,
        data,
        message: outer.message,
        retryable: outer.retryable,
        code: outer.code,
    })
}

/// Rebuild the typed engine error from a failed envelope.
fn into_remote_error<T>(envelope: RemoteEnvelope<T>, operation: &str) -> EngineError {
    let message = envelope
        .message
        .unwrap_or_else(|| format!("{operation} failed"));
    match envelope.retryable {
        Some(false) => EngineError::permanent_remote(message),
        None | Some(true) => EngineError::remote(message),
    }
    .with_code(envelope.code)
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::parse;
    use crate::EngineError;
    use crate::engine::tests::check_cases;
    use kizunasync_protocol::PullResponse;
    use proptest::prelude::*;
    use proptest::sample::select;
    use proptest::test_runner::TestCaseResult;
    use serde_json::{Map, Value, json};

    /// The members of `text` when it is an envelope as declared: `ok` a boolean,
    /// each other member absent, null, or of its own type.
    fn envelope_of(text: &str) -> Option<Map<String, Value>> {
        let Ok(Value::Object(members)) = serde_json::from_str(text) else {
            return None;
        };
        let typed = |name: &str, is: fn(&Value) -> bool| {
            members.get(name).is_none_or(|v| v.is_null() || is(v))
        };
        let declared = members.get("ok").is_some_and(Value::is_boolean)
            && typed("message", Value::is_string)
            && typed("code", Value::is_string)
            && typed("retryable", Value::is_boolean)
            && typed("data", |data| {
                data["cursor"].is_string() && data["has_more"].is_boolean()
            });
        declared.then_some(members)
    }

    fn check_envelope(text: &str) -> TestCaseResult {
        let envelope = envelope_of(text);
        let member = |name: &str| envelope.as_ref().and_then(|members| members.get(name));
        let said = |name: &str| member(name).and_then(Value::as_str);
        let ok = member("ok").and_then(Value::as_bool);
        let permanent = ok == Some(false) && member("retryable") == Some(&json!(false));
        let data = member("data").filter(|data| !data.is_null());
        let answered = (ok == Some(true)).then_some(data).flatten();

        match (parse::<PullResponse>(text, "pull"), answered) {
            (Ok(response), Some(data)) => {
                let written: PullResponse = serde_json::from_value(data.clone()).unwrap();
                prop_assert_eq!(response, written);
            }
            (Ok(response), None) => prop_assert!(false, "{text} answered {response:?}"),
            (Err(refused), answered) => {
                prop_assert!(answered.is_none(), "{text} was refused: {refused}");
                prop_assert_eq!(!refused.is_budget_exempt(), permanent, "{}", text);
                if envelope.is_none() {
                    return Ok(());
                }
                let EngineError::Remote { message, code, .. } = &refused else {
                    return Err(TestCaseError::fail(format!("{text}: {refused}")));
                };
                if ok == Some(false) {
                    prop_assert_eq!(code.as_deref(), said("code"));
                    if let Some(said) = said("message") {
                        prop_assert_eq!(message, said);
                    }
                } else {
                    prop_assert_eq!(code, &None);
                    prop_assert_eq!(message, "pull: bridge resolved ok with no data");
                }
            }
        }
        Ok(())
    }

    /// One envelope member: absent, or one of `values`.
    fn member(values: Vec<Value>) -> impl Strategy<Value = Option<Value>> {
        proptest::option::of(select(values))
    }

    fn envelope_text() -> impl Strategy<Value = String> {
        let said = || {
            prop_oneof![
                Just(None),
                Just(Some(Value::Null)),
                any::<String>().prop_map(|text| Some(Value::from(text))),
            ]
        };
        let data = member(vec![
            json!({ "cursor": "7", "has_more": false }),
            json!({ "cursor": "0", "has_more": true }),
            Value::Null,
            json!(5),
            json!("x"),
            json!({ "has_more": false }),
        ]);
        let written = (
            member(vec![json!(true), json!(false), json!("true")]),
            member(vec![
                json!(true),
                json!(false),
                Value::Null,
                json!("false"),
                json!(0),
            ]),
            said(),
            said(),
            data,
        )
            .prop_map(|(ok, retryable, code, message, data)| {
                let members: Map<String, Value> = [
                    ("ok", ok),
                    ("retryable", retryable),
                    ("code", code),
                    ("message", message),
                    ("data", data),
                ]
                .into_iter()
                .filter_map(|(name, value)| Some((name.to_string(), value?)))
                .collect();
                Value::Object(members).to_string()
            });
        // A JSON array is read member by member and no host sends one.
        let arbitrary = any::<String>().prop_filter("not an array", |text| {
            !matches!(serde_json::from_str(text), Ok(Value::Array(_)))
        });
        prop_oneof![4 => written, 1 => arbitrary]
    }

    #[test]
    fn only_an_explicit_permanent_flag_spends_the_retry_budget() {
        let pinned = [
            r#"{"ok":false,"message":"refused","retryable":false}"#,
            r#"{"ok":false,"message":"no session","retryable":true,"code":"AUTH_SESSION_MISSING"}"#,
            r#"{"ok":false,"message":"duplicate key","retryable":false,"code":"23505"}"#,
            r#"{"ok":false,"message":"boom","retryable":true}"#,
            r#"{"ok":false,"retryable":false,"data":5}"#,
            r#"{"ok":true}"#,
            r#"{"ok":true,"code":"X","message":"m"}"#,
            r#"{"ok":true,"data":{"cursor":"7","has_more":false}}"#,
            "",
        ];
        let pinned = pinned.map(String::from).to_vec();
        check_cases(512, pinned, &envelope_text(), |text| check_envelope(&text));
    }
}
