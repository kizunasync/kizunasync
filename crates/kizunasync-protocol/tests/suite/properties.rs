//! Cursor construction, encoding and parsing must agree on canonical tokens.

use kizunasync_protocol::{
    BatchOutcome, Bucket, ColumnValues, Conflict, CursorToken, Mutation, Op, PullRequest,
    PullResponse, PushBatch, PushRequest, PushResponse, RowChange, Signal, Tombstone, Verdict,
};
use proptest::prelude::*;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value as Json;

fn check_cursor(start: Option<u64>, mark: u64, holes: &[u64]) -> Result<(), TestCaseError> {
    let mut wire = start.map_or_else(|| mark.to_string(), |s| format!("{s}:{mark}"));
    if !holes.is_empty() {
        wire.push('~');
        wire.push_str(
            &holes
                .iter()
                .map(u64::to_string)
                .collect::<Vec<_>>()
                .join("."),
        );
    }
    let built = match start {
        None => CursorToken::new(mark, holes.to_vec()),
        Some(s) => CursorToken::continuation(s, mark, holes.to_vec()),
    };
    let accepted =
        holes.windows(2).all(|w| w[0] < w[1]) && holes.iter().all(|h| (1..mark).contains(h));
    let parsed = CursorToken::parse(&wire);
    prop_assert_eq!(built.is_ok(), accepted);
    prop_assert_eq!(parsed.is_ok(), accepted);
    if accepted {
        let token = parsed?;
        prop_assert_eq!(token.start(), start);
        prop_assert_eq!(token.high_water(), mark);
        prop_assert_eq!(token.holes(), holes);
        prop_assert_eq!(built?, token);
        prop_assert_eq!(CursorToken::parse(&wire)?.encode(), wire);
    }
    Ok(())
}

proptest! {
    #[test]
    fn constructors_match_hole_windows_and_round_trip(
        mark in any::<u64>(), start in any::<u64>(),
        holes in prop::collection::vec(any::<u64>(), 0..=8),
    ) {
        check_cursor(None, mark, &holes)?;
        check_cursor(Some(start), mark, &holes)?;
    }

    #[test]
    fn continuations_round_trip_and_reject_corruptions(
        start in any::<u64>(),
        holes in prop::collection::btree_set(1u64..u64::MAX - 1, 1..=8)
    ) {
        let holes: Vec<_> = holes.into_iter().collect();
        let last = holes.last().copied().unwrap_or_default();
        let mark = last + 1;
        for origin in [None, Some(start), Some(mark + 1)] {
            check_cursor(origin, mark, &holes)?;
        }
        let wire = CursorToken::continuation(start, mark, holes)?.encode();
        for broken in [format!("0{wire}"), format!("+{wire}"), format!("-{wire}"), format!("{wire}:"),
            format!("{wire}."), format!("{wire}.{mark}"), format!("{wire}.{last}"), format!("{mark}~")] {
            prop_assert!(CursorToken::parse(&broken).is_err(), "accepted {}", broken);
        }
    }
}

// MARK: - Every short string

const ALPHABET: [char; 8] = ['0', '1', '9', ':', '~', '.', '+', ' '];
const LARGEST_SEQ: &str = "18446744073709551615";

/// `left < right` for two canonical decimal strings: the shorter is smaller, and equal lengths compare as text.
fn is_below(left: &str, right: &str) -> bool {
    (left.len(), left) < (right.len(), right)
}

/// Takes one canonical decimal off the front of `rest`, refusing a value past the 64 bits a seq has.
fn take_decimal<'a>(rest: &mut &'a str) -> Option<&'a str> {
    let end = rest
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(rest.len());
    let (digits, tail) = rest.split_at(end);
    let canonical = digits == "0" || digits.starts_with(|c| ('1'..='9').contains(&c));
    if !canonical || is_below(LARGEST_SEQ, digits) {
        return None;
    }
    *rest = tail;
    Some(digits)
}

/// The `cursor` pattern of `common.schema.json`, with every hole above the one before it and below the mark.
fn read_cursor(text: &str) -> Option<()> {
    let mut rest = text;
    let mut mark = take_decimal(&mut rest)?;
    if let Some(tail) = rest.strip_prefix(':') {
        rest = tail;
        mark = take_decimal(&mut rest)?;
    }
    if let Some(tail) = rest.strip_prefix('~') {
        rest = tail;
        let mut previous = "0";
        loop {
            let hole = take_decimal(&mut rest)?;
            if !(is_below(previous, hole) && is_below(hole, mark)) {
                return None;
            }
            previous = hole;
            let Some(tail) = rest.strip_prefix('.') else {
                break;
            };
            rest = tail;
        }
    }
    rest.is_empty().then_some(())
}

fn judge(text: &str) {
    let parsed = CursorToken::parse(text);
    assert_eq!(parsed.is_ok(), read_cursor(text).is_some(), "{text:?}");
    if let Ok(token) = parsed {
        assert_eq!(token.encode(), text);
    }
}

#[test]
fn every_short_string_is_judged_by_the_grammar_alone() {
    let mut judged = 0_usize;
    let mut text = String::new();
    for length in 0..=6_u32 {
        for index in 0..ALPHABET.len().pow(length) {
            text.clear();
            text.extend((0..length).map(|place| ALPHABET[(index >> (3 * place)) & 7]));
            judge(&text);
            judged += 1;
        }
    }
    assert_eq!(judged, 299_593);

    for edge in [LARGEST_SEQ, "18446744073709551616", "99999999999999999999"] {
        for text in [
            edge.to_string(),
            format!("{edge}:9"),
            format!("1:{edge}"),
            format!("{edge}~1"),
            format!("9~{edge}"),
            format!("{LARGEST_SEQ}~{edge}"),
        ] {
            judge(&text);
        }
    }
}

// MARK: - Wire messages

fn text() -> impl Strategy<Value = String> {
    prop::collection::vec(
        prop_oneof![
            Just('"'),
            Just('\\'),
            Just('\0'),
            Just('\n'),
            Just('\u{1F600}'),
            any::<char>()
        ],
        0..8,
    )
    .prop_map(|characters| characters.into_iter().collect())
}

fn finite() -> impl Strategy<Value = f64> {
    prop_oneof![
        Just(-0.0),
        Just(f64::MAX),
        Just(f64::MIN_POSITIVE),
        Just(f64::from_bits(1)),
        Just(212.918_907_267_134_59),
        prop::num::f64::NORMAL | prop::num::f64::SUBNORMAL | prop::num::f64::ZERO,
    ]
}

fn scalar() -> impl Strategy<Value = Json> {
    prop_oneof![
        Just(Json::Null),
        any::<bool>().prop_map(Json::from),
        prop_oneof![Just(i64::MIN), Just(i64::MAX), any::<i64>()].prop_map(Json::from),
        prop_oneof![Just(u64::MAX), any::<u64>()].prop_map(Json::from),
        finite().prop_map(Json::from),
        text().prop_map(Json::from),
    ]
}

fn json() -> impl Strategy<Value = Json> {
    prop_oneof![
        4 => scalar(),
        1 => prop::collection::vec(scalar(), 0..=4).prop_map(Json::from),
    ]
}

fn columns() -> impl Strategy<Value = ColumnValues> {
    prop::collection::vec((text(), json()), 0..=4).prop_map(|members| members.into_iter().collect())
}

fn mutation() -> impl Strategy<Value = Mutation> {
    (
        (text(), text(), text()),
        prop_oneof![Just(Op::Delete), Just(Op::Insert), Just(Op::Update)],
        columns(),
        prop::option::of(columns()),
        prop::option::of(text()),
        prop::option::of(columns()),
    )
        .prop_map(
            |((mutation_id, table, pk), op, columns, precondition, hlc, transforms)| Mutation {
                mutation_id,
                table,
                pk,
                op,
                columns,
                precondition,
                hlc,
                transforms,
            },
        )
}

fn signal() -> impl Strategy<Value = Option<Signal>> {
    prop::option::of(text().prop_map(|signal_type| Signal { signal_type }))
}

fn push_request() -> impl Strategy<Value = PushRequest> {
    (
        prop::option::of(text()),
        any::<i64>(),
        any::<bool>(),
        prop::collection::vec(mutation(), 0..=4),
        prop::option::of(text()),
    )
        .prop_map(
            |(client_id, schema_version, atomic, mutations, last_mutation_id)| PushRequest {
                client_id,
                schema_version,
                batch: PushBatch { atomic, mutations },
                last_mutation_id,
            },
        )
}

fn push_response() -> impl Strategy<Value = PushResponse> {
    let verdict = (
        text(),
        text(),
        prop::option::of(text()),
        prop::option::of(columns()),
    )
        .prop_map(|(mutation_id, verdict, reason, server_row)| Verdict {
            mutation_id,
            verdict,
            reason,
            server_row,
        });
    let outcome = (
        text(),
        prop::option::of(text()),
        prop::option::of(text()),
        prop::option::of(columns()),
    )
        .prop_map(
            |(outcome, offender_mutation_id, reason, server_row)| BatchOutcome {
                outcome,
                offender_mutation_id,
                reason,
                server_row,
            },
        );
    (
        prop::option::of(prop::collection::vec(verdict, 0..=4)),
        signal(),
        prop::option::of(outcome),
    )
        .prop_map(|(verdicts, signal, batch)| PushResponse {
            verdicts,
            signal,
            batch,
            unreadable: vec![],
        })
}

fn pull_request() -> impl Strategy<Value = PullRequest> {
    let bucket = (text(), columns()).prop_map(|(table, params)| Bucket { table, params });
    (
        prop::option::of(text()),
        any::<i64>(),
        text(),
        prop::option::of(any::<i64>()),
        prop::collection::vec(bucket, 0..=4),
    )
        .prop_map(
            |(client_id, schema_version, cursor, limit, buckets)| PullRequest {
                client_id,
                schema_version,
                cursor,
                limit,
                buckets,
            },
        )
}

fn row_change() -> impl Strategy<Value = RowChange> {
    (text(), text(), text(), columns(), any::<bool>()).prop_map(
        |(table, pk, seq, columns, deleted)| RowChange {
            table,
            pk,
            seq,
            columns,
            deleted,
        },
    )
}

fn pull_response() -> impl Strategy<Value = PullResponse> {
    let tombstone =
        (text(), text(), text()).prop_map(|(table, pk, seq)| Tombstone { table, pk, seq });
    let conflict = ((text(), text(), text()), json(), text(), text(), text()).prop_map(
        |((table, pk, column_name), loser_value, winner_mutation_id, conflict_mode, winner_seq)| {
            Conflict {
                table,
                pk,
                column_name,
                loser_value,
                winner_mutation_id,
                conflict_mode,
                winner_seq,
            }
        },
    );
    (
        text(),
        any::<bool>(),
        prop::collection::vec(row_change(), 0..=4),
        prop::collection::vec(tombstone, 0..=4),
        signal(),
        prop::option::of(prop::collection::vec(conflict, 0..=4)),
    )
        .prop_map(
            |(cursor, has_more, rows, tombstones, signal, conflicts)| PullResponse {
                cursor,
                has_more,
                rows,
                tombstones,
                signal,
                conflicts,
                unreadable: vec![],
                unreadable_conflicts: vec![],
            },
        )
}

/// The bits of every float in `value`, in document order: `==` cannot tell `-0.0` from `0.0`.
fn float_bits(value: &Json, bits: &mut Vec<u64>) {
    match value {
        Json::Number(number) if number.is_f64() => {
            bits.extend(number.as_f64().map(f64::to_bits));
        }
        Json::Array(members) => members.iter().for_each(|member| float_bits(member, bits)),
        Json::Object(members) => members.values().for_each(|member| float_bits(member, bits)),
        Json::Null | Json::Bool(_) | Json::Number(_) | Json::String(_) => {}
    }
}

fn check_round_trip<T>(message: &T) -> Result<(), TestCaseError>
where
    T: Serialize + DeserializeOwned + PartialEq + std::fmt::Debug,
{
    let wire = serde_json::to_string(message).map_err(|error| fail(&error))?;
    let decoded: T = serde_json::from_str(&wire).map_err(|error| fail(&error))?;
    prop_assert_eq!(&decoded, message);
    prop_assert_eq!(
        &serde_json::to_string(&decoded).map_err(|error| fail(&error))?,
        &wire
    );

    let mut sent = Vec::new();
    let mut received = Vec::new();
    float_bits(
        &serde_json::to_value(message).map_err(|error| fail(&error))?,
        &mut sent,
    );
    float_bits(
        &serde_json::to_value(&decoded).map_err(|error| fail(&error))?,
        &mut received,
    );
    prop_assert_eq!(received, sent);
    Ok(())
}

fn fail(error: &serde_json::Error) -> TestCaseError {
    TestCaseError::fail(error.to_string())
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    #[test]
    fn wire_messages_survive_a_round_trip(
        pull in pull_request(),
        pulled in pull_response(),
        push in push_request(),
        pushed in push_response(),
        row in row_change(),
    ) {
        check_round_trip(&pull)?;
        check_round_trip(&pulled)?;
        check_round_trip(&push)?;
        check_round_trip(&pushed)?;

        let sent = serde_json::to_value(&push).map_err(|error| fail(&error))?;
        prop_assert!(sent.get("last_mutation_id").is_some());

        let mut spelled_row = serde_json::to_value(&row).map_err(|error| fail(&error))?;
        if let Some(members) = spelled_row.as_object_mut()
            && let Some(columns) = members.remove("columns")
        {
            members.insert("row".into(), columns);
        }
        let decoded: RowChange = serde_json::from_value(spelled_row).map_err(|error| fail(&error))?;
        prop_assert_eq!(decoded, row);
    }
}
