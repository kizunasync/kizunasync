//! Pattern matching and JSON containment against hand-written models.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::support::holds;
use kizunasync_query::{Filter, Row};
use proptest::prelude::*;
use serde_json::{Map, Value, json};

fn titled(title: &str) -> Row {
    Row::from_iter([("c".into(), json!(title))])
}

#[derive(Clone, Debug)]
enum Token {
    AnyRun,
    One,
    Lit(char),
}

fn tokens_of(pattern: &str) -> Vec<Token> {
    let chars: Vec<char> = pattern.chars().collect();
    let mut tokens = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '\\' && i + 1 < chars.len() {
            tokens.push(Token::Lit(chars[i + 1]));
            i += 2;
            continue;
        }
        if ch == '%' || ch == '*' {
            tokens.push(Token::AnyRun);
        } else if ch == '_' {
            tokens.push(Token::One);
        } else {
            tokens.push(Token::Lit(ch));
        }
        i += 1;
    }
    tokens
}

fn like_model(text: &str, pattern: &str, case_insensitive: bool) -> bool {
    let text: Vec<char> = if case_insensitive {
        text.chars().map(|ch| ch.to_ascii_lowercase()).collect()
    } else {
        text.chars().collect()
    };
    let pattern = if case_insensitive {
        pattern.to_ascii_lowercase()
    } else {
        pattern.to_string()
    };
    let tokens = tokens_of(&pattern);
    let n = tokens.len();
    let m = text.len();
    let mut table = vec![vec![false; m + 1]; n + 1];
    table[0][0] = true;
    for i in 1..=n {
        if matches!(tokens[i - 1], Token::AnyRun) {
            table[i][0] = table[i - 1][0];
        }
    }
    for i in 1..=n {
        for j in 1..=m {
            table[i][j] = match tokens[i - 1] {
                Token::AnyRun => table[i - 1][j] || table[i][j - 1],
                Token::One => table[i - 1][j - 1],
                Token::Lit(ch) => table[i - 1][j - 1] && text[j - 1] == ch,
            };
        }
    }
    table[n][m]
}

fn like_text() -> impl Strategy<Value = String> {
    prop::collection::vec(
        prop_oneof![
            Just('a'),
            Just('A'),
            Just('b'),
            Just('.'),
            Just('+'),
            Just('('),
            Just('%'),
            Just('_'),
            Just('*'),
            Just('\\'),
            Just('\n'),
            Just('é'),
            Just('🙂'),
        ],
        0..9,
    )
    .prop_map(|chars| chars.into_iter().collect())
}

fn like_pattern() -> impl Strategy<Value = String> {
    let token = prop_oneof![
        Just("%".to_string()),
        Just("*".to_string()),
        Just("_".to_string()),
        Just("a".to_string()),
        Just("A".to_string()),
        Just("b".to_string()),
        Just(".".to_string()),
        Just("+".to_string()),
        Just("(".to_string()),
        Just("\n".to_string()),
        Just("é".to_string()),
        Just("🙂".to_string()),
        Just("\\%".to_string()),
        Just("\\_".to_string()),
        Just("\\*".to_string()),
        Just("\\\\".to_string()),
        Just("\\a".to_string()),
    ];
    prop::collection::vec(token, 0..7).prop_map(|parts| parts.concat())
}

fn escape_like_lit(ch: char) -> String {
    if matches!(ch, '%' | '_' | '*' | '\\') {
        format!("\\{ch}")
    } else {
        ch.to_string()
    }
}

fn pattern_from_text(text: &str, choices: &[u8]) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut pattern = String::new();
    let mut i = 0;
    while i < chars.len() {
        match choices.get(i).copied().unwrap_or(0) % 3 {
            0 => pattern.push_str(&escape_like_lit(chars[i])),
            1 => pattern.push('_'),
            _ => {
                pattern.push('%');
                while i + 1 < chars.len() && choices.get(i + 1).copied().unwrap_or(0) % 3 == 2 {
                    i += 1;
                }
            }
        }
        i += 1;
    }
    pattern
}

fn regex_escape_lit(text: &str) -> String {
    let mut out = String::new();
    for ch in text.chars() {
        if matches!(
            ch,
            '.' | '+' | '*' | '?' | '(' | ')' | '[' | ']' | '{' | '}' | '^' | '$' | '|' | '\\'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(4000))]

    #[test]
    fn like_matches_a_hand_written_matcher_across_line_breaks(
        text in like_text(),
        raw_pattern in like_pattern(),
        from_text in any::<bool>(),
        ascii_only in any::<bool>(),
        choices in prop::collection::vec(0u8..3, 0..9),
    ) {
        let pattern = if from_text {
            pattern_from_text(&text, &choices)
        } else {
            raw_pattern
        };
        let row = titled(&text);
        let like = Filter::Like { column: "c".into(), pattern: pattern.clone() };
        prop_assert_eq!(holds(&row, like.clone()), like_model(&text, &pattern, false));
        let negated = holds(&row, Filter::Not { filter: Box::new(like) });
        prop_assert_eq!(negated, !like_model(&text, &pattern, false));
        if ascii_only && text.is_ascii() && pattern.is_ascii() {
            let ilike = Filter::Ilike { column: "c".into(), pattern: pattern.clone() };
            prop_assert_eq!(holds(&row, ilike), like_model(&text, &pattern, true));
        }
        let chars: Vec<char> = text.chars().collect();
        if chars.len() >= 3 {
            let x = chars[0].to_string();
            let y = chars[2].to_string();
            let regex = format!("{}.{}", regex_escape_lit(&x), regex_escape_lit(&y));
            let matched = holds(
                &row,
                Filter::RegexMatch {
                    column: "c".into(),
                    pattern: regex,
                },
            );
            let want = chars
                .windows(3)
                .any(|window| window[0] == chars[0] && window[2] == chars[2]);
            prop_assert_eq!(matched, want);
        }
    }
}

#[derive(Clone, Debug)]
enum Node {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Text(String),
    Array(Vec<Node>),
    Object(Vec<(String, Node)>),
}

impl Node {
    fn to_value(&self) -> Value {
        match self {
            Self::Null => Value::Null,
            Self::Bool(flag) => json!(flag),
            Self::Int(n) => json!(n),
            Self::Float(n) => json!(n),
            Self::Text(text) => json!(text),
            Self::Array(items) => Value::Array(items.iter().map(Self::to_value).collect()),
            Self::Object(entries) => {
                let mut map = Map::new();
                for (key, value) in entries {
                    map.insert(key.clone(), value.to_value());
                }
                Value::Object(map)
            }
        }
    }
}

fn scalar_node() -> impl Strategy<Value = Node> {
    prop_oneof![
        Just(Node::Null),
        Just(Node::Bool(true)),
        Just(Node::Int(0)),
        Just(Node::Int(1)),
        Just(Node::Float(1.0)),
        Just(Node::Int(2)),
        Just(Node::Text("a".into())),
        Just(Node::Text(String::new())),
    ]
}

fn node_strategy() -> impl Strategy<Value = Node> {
    scalar_node().prop_recursive(2, 16, 4, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 0..5).prop_map(Node::Array),
            prop::collection::vec(
                (
                    prop_oneof![Just("k".to_string()), Just("n".to_string())],
                    inner
                ),
                0..4,
            )
            .prop_map(|entries| {
                let mut seen = Vec::new();
                for (key, value) in entries {
                    if !seen.iter().any(|(held, _)| held == &key) {
                        seen.push((key, value));
                    }
                }
                Node::Object(seen)
            }),
        ]
    })
}

fn numbers_equal(left: f64, right: f64) -> bool {
    left.total_cmp(&right).is_eq()
}

#[expect(
    clippy::cast_precision_loss,
    reason = "the generated integers are 0, 1 and 2, which f64 holds exactly"
)]
fn int_as_float(value: i64) -> f64 {
    value as f64
}

fn model_equal(left: &Node, right: &Node) -> bool {
    match (left, right) {
        (Node::Null, Node::Null) => true,
        (Node::Bool(a), Node::Bool(b)) => a == b,
        (Node::Int(a), Node::Int(b)) => a == b,
        (Node::Float(a), Node::Float(b)) => numbers_equal(*a, *b),
        (Node::Int(a), Node::Float(b)) | (Node::Float(b), Node::Int(a)) => {
            numbers_equal(int_as_float(*a), *b)
        }
        (Node::Text(a), Node::Text(b)) => a == b,
        (Node::Array(a), Node::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(x, y)| model_equal(x, y))
        }
        (Node::Object(a), Node::Object(b)) => {
            a.len() == b.len()
                && a.iter().all(|(key, value)| {
                    b.iter()
                        .any(|(other, held)| other == key && model_equal(value, held))
                })
        }
        _ => false,
    }
}

fn model_contains(haystack: &Node, needle: &Node) -> bool {
    match needle {
        Node::Array(items) => match haystack {
            Node::Array(held) => items
                .iter()
                .all(|item| held.iter().any(|cell| model_equal(cell, item))),
            _ => false,
        },
        Node::Object(entries) => match haystack {
            Node::Object(held) => entries.iter().all(|(key, value)| {
                held.iter().any(|(other, cell)| {
                    other == key
                        && if matches!(value, Node::Array(_) | Node::Object(_)) {
                            model_contains(cell, value)
                        } else {
                            model_equal(cell, value)
                        }
                })
            }),
            _ => false,
        },
        _ => model_equal(haystack, needle),
    }
}

fn respell(node: &Node) -> Node {
    match node {
        Node::Int(n) => Node::Float(int_as_float(*n)),
        Node::Array(items) => Node::Array(items.iter().map(respell).collect()),
        Node::Object(entries) => Node::Object(
            entries
                .iter()
                .map(|(key, value)| (key.clone(), respell(value)))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn subset_of(node: &Node, take: &[bool]) -> Node {
    match node {
        Node::Array(items) => Node::Array(
            items
                .iter()
                .enumerate()
                .filter(|(i, _)| take.get(*i).copied().unwrap_or(false))
                .map(|(_, item)| item.clone())
                .collect(),
        ),
        Node::Object(entries) => Node::Object(
            entries
                .iter()
                .enumerate()
                .filter(|(i, _)| take.get(*i).copied().unwrap_or(false))
                .map(|(_, entry)| entry.clone())
                .collect(),
        ),
        other => other.clone(),
    }
}

fn as_cell(node: &Node, as_text: bool) -> Value {
    let value = node.to_value();
    if as_text && (value.is_array() || value.is_object()) {
        json!(value.to_string())
    } else {
        value
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(3000))]

    #[test]
    fn containment_and_overlap_match_an_element_model(
        cell in node_strategy(),
        needle in node_strategy(),
        as_text in any::<bool>(),
        subset in any::<bool>(),
        take in prop::collection::vec(any::<bool>(), 0..5),
    ) {
        let needle = if subset {
            respell(&subset_of(&cell, &take))
        } else {
            needle
        };
        if needle.to_value().is_null() || cell.to_value().is_null() {
            return Ok(());
        }
        let row = Row::from_iter([("c".into(), as_cell(&cell, as_text))]);
        let contains = Filter::Contains { column: "c".into(), value: needle.to_value() };
        let contained = Filter::ContainedBy { column: "c".into(), value: needle.to_value() };
        prop_assert_eq!(
            holds(&row, contains.clone()),
            model_contains(&cell, &needle)
        );
        let swapped_row = Row::from_iter([("c".into(), needle.to_value())]);
        if !as_text {
            prop_assert_eq!(
                holds(&row, contained),
                holds(&swapped_row, Filter::Contains { column: "c".into(), value: cell.to_value() })
            );
        }
        if let (Node::Array(left), Node::Array(right)) = (&cell, &needle) {
            let overlap = holds(&row, Filter::Overlaps { column: "c".into(), value: needle.to_value() });
            let shared = left.iter().any(|item| right.iter().any(|other| model_equal(item, other)));
            prop_assert_eq!(overlap, shared);
            let reverse = holds(
                &Row::from_iter([("c".into(), needle.to_value())]),
                Filter::Overlaps { column: "c".into(), value: cell.to_value() },
            );
            prop_assert_eq!(overlap, reverse);
            if left.is_empty() || right.is_empty() {
                prop_assert!(!overlap);
            }
        }
        let reflexive = holds(
            &Row::from_iter([("c".into(), cell.to_value())]),
            Filter::Contains {
                column: "c".into(),
                value: cell.to_value(),
            },
        ) || cell.to_value().is_null();
        prop_assert!(reflexive);
        let known = holds(&row, contains.clone());
        let negated = holds(&row, Filter::Not { filter: Box::new(contains) });
        prop_assert_eq!(negated, !known);
    }
}
