//! Guards a pushed write gets past.
//!
//! A push and a pull reach a synced table as `kizunasync_rls`, so a trigger or
//! a policy that tests `current_user`, `current_role`, or `user` for the role
//! of a signed-in caller does not see it under that name. A trigger or policy
//! text that names one of the three and never `kizunasync_rls` is a finding.
//! The read is of the text itself: a check inside a function it calls is out
//! of sight (@docs/sync/server-side-validation.md).

use crate::proposals::{GuardKind, GuardRow, SyncMode};

/// The role a pushed write and a pulled row run as, which settles a text that
/// names it, a comment included.
const PUSH_ROLE: &str = "kizunasync_rls";

/// What a finding needs.
pub(crate) const GUARD_HINT: &str = "Add 'kizunasync_rls' to the roles the guard names, for example current_user in ('authenticated', 'anon', 'kizunasync_rls'). The check reads the trigger or policy itself, not the functions it calls.";

/// One sentence per trigger or policy of `table`, synced `sync`, that a pushed
/// write gets past. A `pull-only` table takes no push, so only its policies
/// count.
pub(crate) fn guard_findings(table: &str, sync: &str, guards: &[GuardRow]) -> Vec<String> {
    let takes_a_push = sync != SyncMode::PullOnly.as_str();

    guards
        .iter()
        .filter(|guard| guard.table == table)
        .filter_map(|guard| {
            let kind = match guard.kind {
                GuardKind::Trigger if takes_a_push => "trigger",
                GuardKind::Trigger => return None,
                GuardKind::ReadPolicy | GuardKind::WritePolicy => "policy",
            };
            let open = [&guard.source, &guard.condition]
                .into_iter()
                .flatten()
                .any(|text| gets_past(text));

            open.then(|| {
                format!(
                    "{kind} \"{}\" on {table} tests current_user, which is {PUSH_ROLE} for a pushed write",
                    guard.name
                )
            })
        })
        .collect()
}

/// Whether `text` tests the caller's role and never names [`PUSH_ROLE`].
fn gets_past(text: &str) -> bool {
    !text.to_ascii_lowercase().contains(PUSH_ROLE) && names_the_role(text)
}

/// Whether the code of `text` names `current_user` or `current_role`, or
/// compares a bare `user`.
fn names_the_role(text: &str) -> bool {
    let tokens = tokenize(text);

    tokens.iter().enumerate().any(|(at, token)| match *token {
        Token::Word(word) if word.eq_ignore_ascii_case("user") => is_compared(&tokens, at),
        Token::Word(word) | Token::Quoted(word) => {
            word.eq_ignore_ascii_case("current_user") || word.eq_ignore_ascii_case("current_role")
        }
        Token::Operator(_) | Token::Dot | Token::Other => false,
    })
}

/// Whether the `user` at `at` is compared: alone it also spells `to user` and
/// `auth.user`, so no `.` may touch it and a comparison stands beside it.
fn is_compared(tokens: &[Token<'_>], at: usize) -> bool {
    let before = at.checked_sub(1).and_then(|previous| tokens.get(previous));
    let after = tokens.get(at + 1..).unwrap_or_default();
    if before == Some(&Token::Dot) || after.first() == Some(&Token::Dot) {
        return false;
    }

    before.copied().is_some_and(Token::is_comparison)
        || match after {
            [next, rest @ ..] => {
                next.is_comparison()
                    || next.is_keyword("not")
                        && rest
                            .first()
                            .is_some_and(|token| token.is_keyword("in") || token.is_keyword("like"))
            }
            [] => false,
        }
}

// MARK: - the tokens of a guard text

/// One lexical unit, as far as the rule tells them apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Token<'a> {
    /// An unquoted identifier, a keyword, or a number.
    Word(&'a str),
    /// A quoted identifier, without its quotes.
    Quoted(&'a str),
    Operator(&'a str),
    Dot,
    /// A string literal or a punctuation mark.
    Other,
}

impl Token<'_> {
    fn is_keyword(&self, keyword: &str) -> bool {
        matches!(self, Self::Word(word) if word.eq_ignore_ascii_case(keyword))
    }

    fn is_comparison(self) -> bool {
        matches!(self, Self::Operator("=" | "<>" | "!=" | "~" | "~~" | "!~~"))
            || ["in", "any", "like"]
                .iter()
                .any(|keyword| self.is_keyword(keyword))
    }
}

/// The tokens of `text`, comments and blanks left out. A string literal, a
/// dollar-quoted one included, is one [`Token::Other`]: its words are data.
fn tokenize(text: &str) -> Vec<Token<'_>> {
    let mut tokens = Vec::new();
    let mut rest = text;
    while let Some(first) = rest.chars().next() {
        let (token, length) = lex(rest, first);
        tokens.extend(token);
        rest = rest.get(length..).unwrap_or_default();
    }

    tokens
}

/// The token `rest` opens with, `None` for a blank or a comment, and how many
/// bytes it spans, never none. `first` is the first character of `rest`.
fn lex(rest: &str, first: char) -> (Option<Token<'_>>, usize) {
    let single = first.len_utf8();

    match first {
        '-' if rest.starts_with("--") => (None, rest.find('\n').unwrap_or(rest.len())),
        '/' if rest.starts_with("/*") => (None, comment_length(rest)),
        '\'' => (Some(Token::Other), literal_length(rest, false)),
        'e' | 'E' if rest.get(1..).is_some_and(|tail| tail.starts_with('\'')) => {
            let literal = rest.get(1..).unwrap_or_default();

            (Some(Token::Other), 1 + literal_length(literal, true))
        }
        '"' => lex_quoted(rest),
        '$' => (Some(Token::Other), dollar_length(rest).unwrap_or(single)),
        '.' => (Some(Token::Dot), single),
        _ if first.is_whitespace() => (None, single),
        _ if is_word_character(first) => {
            let length = rest
                .find(|character| !is_word_character(character) && character != '$')
                .unwrap_or(rest.len());

            (rest.get(..length).map(Token::Word), length)
        }
        _ if is_operator_character(first) => {
            let length = operator_length(rest);

            (rest.get(..length).map(Token::Operator), length)
        }
        _ => (Some(Token::Other), single),
    }
}

fn is_word_character(character: char) -> bool {
    character.is_alphanumeric() || character == '_'
}

fn is_operator_character(character: char) -> bool {
    "+-*/<>=~!@#%^&|`?:".contains(character)
}

/// The length of the operator `rest` opens with, which a comment ends.
fn operator_length(rest: &str) -> usize {
    rest.char_indices()
        .skip(1)
        .find(|&(at, character)| {
            let tail = rest.get(at..).unwrap_or_default();

            !is_operator_character(character) || tail.starts_with("--") || tail.starts_with("/*")
        })
        .map_or(rest.len(), |(at, _)| at)
}

/// The length of the block comment `rest` opens with: Postgres nests them.
fn comment_length(rest: &str) -> usize {
    let bytes = rest.as_bytes();
    let mut depth = 0_usize;
    let mut at = 0;
    while at < bytes.len() {
        match bytes.get(at..at + 2) {
            Some(b"/*") => {
                depth += 1;
                at += 2;
            }
            Some(b"*/") => {
                depth -= 1;
                at += 2;
                if depth == 0 {
                    return at;
                }
            }
            _ => at += 1,
        }
    }

    bytes.len()
}

/// The length of the string literal `rest` opens with, a doubled quote staying
/// inside it, and in an `e''` literal a backslash taking the next byte along.
fn literal_length(rest: &str, escapes: bool) -> usize {
    let bytes = rest.as_bytes();
    let mut at = 1;
    while let Some(&byte) = bytes.get(at) {
        match byte {
            b'\\' if escapes => at += 2,
            b'\'' if bytes.get(at + 1) == Some(&b'\'') => at += 2,
            b'\'' => return at + 1,
            _ => at += 1,
        }
    }

    bytes.len()
}

fn lex_quoted(rest: &str) -> (Option<Token<'_>>, usize) {
    let inner = rest.get(1..).unwrap_or_default();
    let end = inner.find('"').unwrap_or(inner.len());
    let length = (end + 2).min(rest.len());

    (inner.get(..end).map(Token::Quoted), length)
}

/// The length of the dollar-quoted string `rest` opens with, `None` when the
/// `$` opens none, as in the parameter `$1`.
fn dollar_length(rest: &str) -> Option<usize> {
    let tag_length = rest.get(1..)?.find('$')?;
    let tag = rest.get(1..=tag_length)?;
    if tag.starts_with(|character: char| character.is_ascii_digit())
        || !tag.chars().all(is_word_character)
    {
        return None;
    }

    let delimiter = rest.get(..tag_length + 2)?;
    let body = rest.get(delimiter.len()..)?;
    let length = body
        .find(delimiter)
        .map_or(rest.len(), |end| end + 2 * delimiter.len());

    Some(length)
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use proptest::prelude::*;

    use super::*;

    fn guard(kind: GuardKind, source: Option<&str>, condition: Option<&str>) -> GuardRow {
        GuardRow {
            table: "accounts".to_owned(),
            kind,
            name: "protect".to_owned(),
            source: source.map(ToOwned::to_owned),
            condition: condition.map(ToOwned::to_owned),
        }
    }

    fn is_reported(text: &str) -> bool {
        !guard_findings(
            "accounts",
            "read-write",
            &[guard(GuardKind::Trigger, Some(text), None)],
        )
        .is_empty()
    }

    #[test]
    fn a_text_that_tests_the_callers_role_is_reported() {
        for text in [
            "if current_user in ('authenticated', 'anon') then raise exception 'no'; end if;",
            "IF CURRENT_USER = 'authenticated' THEN",
            "(CURRENT_ROLE = 'authenticated'::name)",
            "if user = 'authenticated' then",
            "if 'authenticated' <> user then",
            "if user != 'authenticated' then",
            "if user in ('authenticated') then",
            "if user not in ('postgres') then",
            "if 'x' in user then",
            "(USER = ANY (ARRAY['authenticated'::name, 'anon'::name]))",
            "if user like 'auth%' then",
            "if user not like 'postgres%' then",
            "(USER ~~ 'auth%'::text)",
            "(USER !~~ 'auth%'::text)",
            "if user ~ '^auth' then",
            "if \"current_user\" = 'authenticated' then",
            "if current_user/* role */= 'authenticated' then",
            "if x = $1 and current_user = 'authenticated' then",
            "if a = e'it\\'s' and current_user = 'authenticated' then",
        ] {
            assert!(is_reported(text), "{text}");
        }
    }

    #[test]
    fn a_word_outside_the_code_or_inside_a_longer_name_is_not_reported() {
        for text in [
            "-- current_user is checked elsewhere\nreturn new;",
            "/* current_user /* nested current_role */ user = 1 */ return new;",
            "raise exception 'current_user = %', new.id;",
            "raise exception 'it''s current_role';",
            "raise exception e'\\' current_user';",
            "execute $q$ select current_user $q$;",
            "execute $$ select user = 'x' $$;",
            "if new.user_id = auth.uid() then",
            "if user_id = 'x' then",
            "select id from auth.users where id = new.id",
            "if new.user = 'x' then",
            "if user.id = 'x' then",
            "if \"user\" = 'x' then",
            "select my_current_user, current_user_id from t",
            "v_owner := user;",
            "grant select on t to user;",
            "if session_user = 'x' then",
        ] {
            assert!(!is_reported(text), "{text}");
        }
    }

    #[test]
    fn a_text_that_names_the_push_role_is_settled() {
        for text in [
            "if current_user in ('authenticated', 'kizunasync_rls') then",
            "-- reviewed for kizunasync_rls\nif current_user = 'authenticated' then",
            "(CURRENT_USER = ANY (ARRAY['authenticated'::name, 'KIZUNASYNC_RLS'::name]))",
        ] {
            assert!(!is_reported(text), "{text}");
        }
    }

    #[test]
    fn each_text_of_a_guard_is_settled_on_its_own() {
        let settled = "current_user = 'kizunasync_rls'";
        let open = "current_user = 'authenticated'";
        for (source, condition) in [(settled, open), (open, settled), (open, open)] {
            let guards = [guard(GuardKind::WritePolicy, Some(source), Some(condition))];

            assert_eq!(
                guard_findings("accounts", "read-write", &guards).len(),
                1,
                "{source} / {condition}"
            );
        }
    }

    #[test]
    fn a_finding_names_the_kind_the_guard_and_the_table() {
        let text = Some("current_user = 'authenticated'");
        let guards = [
            guard(GuardKind::Trigger, text, None),
            guard(GuardKind::ReadPolicy, text, None),
            guard(GuardKind::WritePolicy, None, text),
        ];

        assert_eq!(
            guard_findings("accounts", "read-write", &guards),
            [
                "trigger \"protect\" on accounts tests current_user, which is kizunasync_rls for a pushed write",
                "policy \"protect\" on accounts tests current_user, which is kizunasync_rls for a pushed write",
                "policy \"protect\" on accounts tests current_user, which is kizunasync_rls for a pushed write",
            ]
        );
        assert_eq!(guard_findings("todos", "read-write", &guards), [""; 0]);
    }

    #[test]
    fn a_pull_only_table_counts_its_policies_alone() {
        let text = Some("current_user = 'authenticated'");
        let guards = [
            guard(GuardKind::Trigger, text, None),
            guard(GuardKind::ReadPolicy, text, None),
        ];

        let findings = guard_findings("accounts", SyncMode::PullOnly.as_str(), &guards);

        assert_eq!(findings.len(), 1, "{findings:?}");
        assert!(findings[0].starts_with("policy "), "{findings:?}");
    }

    const WORDS: [&str; 3] = ["current_user", "current_role", "user"];

    /// A guard that compares `operand` with a role name, in one of the shapes a
    /// trigger or a policy writes it.
    fn compared(operand: &str) -> impl Strategy<Value = String> + use<> {
        let operand = operand.to_owned();

        (0..4_usize).prop_map(move |shape| match shape {
            0 => format!("if {operand} = 'authenticated' then"),
            1 => format!("if 'authenticated' <> {operand} then"),
            2 => format!("if {operand} not in ('anon') then"),
            _ => format!("({operand} = ANY (ARRAY['anon'::name]))"),
        })
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(256))]

        #[test]
        fn an_identifier_that_contains_a_word_is_never_reported(
            text in (0..3_usize, "([a-z_][a-z0-9_]{0,5})?", "[a-z0-9_]{0,6}")
                .prop_filter("the identifier is longer than the word", |(_, before, after)| {
                    !before.is_empty() || !after.is_empty()
                })
                .prop_flat_map(|(word, before, after)| {
                    compared(&format!("{before}{}{after}", WORDS[word]))
                }),
        ) {
            prop_assert!(!is_reported(&text), "{}", text);
        }

        #[test]
        fn a_word_in_any_letter_case_is_reported(
            text in (0..3_usize, prop::collection::vec(any::<bool>(), 12))
                .prop_flat_map(|(word, upper)| {
                    let cased: String = WORDS[word]
                        .chars()
                        .zip(upper)
                        .map(|(letter, raise)| {
                            if raise { letter.to_ascii_uppercase() } else { letter }
                        })
                        .collect();

                    compared(&cased)
                }),
        ) {
            prop_assert!(is_reported(&text), "{}", text);
        }

        #[test]
        fn a_word_inside_a_comment_or_a_literal_is_never_reported(
            text in (0..3_usize, 0..5_usize).prop_map(|(word, wrapper)| {
                let inner = format!("{} = 'authenticated'", WORDS[word]);
                match wrapper {
                    0 => format!("-- {inner}\nreturn new;"),
                    1 => format!("/* {inner} */ return new;"),
                    2 => format!("raise notice '{}';", inner.replace('\'', "''")),
                    3 => format!("execute $body$ {inner} $body$;"),
                    _ => format!("execute $$ {inner} $$;"),
                }
            }),
        ) {
            prop_assert!(!is_reported(&text), "{}", text);
        }

        #[test]
        fn any_text_is_read_to_its_end(text in "\\PC{0,48}") {
            let _ = is_reported(&text);
        }
    }
}
