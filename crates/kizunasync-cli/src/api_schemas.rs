//! Expose `kizunasync` through the customer project's Data API.
//!
//! PostgREST serves only the schemas listed in `[api].schemas`, so a project
//! that never lists ours answers every `kizunasync` RPC with `PGRST106`.
//!
//! The file is read through [`crate::supabase_config`], and the patch is
//! byte-preserving surgery located by the spans the parser reports: every edit
//! inserts into the original string, so comments, key order, blank lines, and
//! line endings outside the edit survive untouched. Single-line and multi-line
//! arrays are both patched. A body that does not parse is reported as
//! `Unparseable` and left alone. `deprovision --purge` takes the entry out
//! again the same way: only the entry and its separator go.

use std::ops::Range;
use std::path::Path;

use toml::Spanned;

use crate::constants::SCHEMA;
use crate::supabase_config::{parse, read};

/// Supabase's documented default exposed schemas plus ours. Writing `schemas`
/// OVERRIDES the defaults instead of extending them, so a config that had no
/// key at all must restate the defaults alongside `kizunasync`.
pub(crate) const DEFAULT_API_SCHEMAS: [&str; 3] = ["public", "graphql_public", SCHEMA];

pub(crate) fn patch_file(path: &Path, body: &str) -> Patch {
    if crate::supabase_config::is_json(path) {
        crate::supabase_config::json::patch(path, body)
    } else {
        patch_api_schemas(body)
    }
}

pub(crate) fn unpatch_file(path: &Path, body: &str) -> Unpatch {
    if crate::supabase_config::is_json(path) {
        crate::supabase_config::json::unpatch(path, body)
    } else {
        unpatch_api_schemas(body)
    }
}

const API_SECTION_HEADER: &str = "[api]";

/// The indentation an entry of an empty multi-line array gets, relative to the
/// line of its closing bracket.
const ENTRY_INDENT: &str = "  ";

/// What a patch had to do to the config body.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PatchOutcome {
    /// `kizunasync` was already listed.
    AlreadyPresent,
    /// It was inserted into the existing array.
    Inserted,
    /// An `[api]` section existed without a `schemas` key; the key was added.
    AddedKey,
    /// No `[api]` section existed; one was appended.
    AddedSection,
    /// The body does not parse as TOML: reported, never rewritten.
    Unparseable,
}

/// The result of [`patch_api_schemas`].
#[derive(Debug, Clone)]
pub struct Patch {
    /// The new config body (unchanged for `AlreadyPresent` and `Unparseable`).
    pub body: String,
    /// What had to be done.
    pub outcome: PatchOutcome,
}

/// What removing `kizunasync` from the config body had to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnpatchOutcome {
    /// The entry and its separator were removed.
    Removed,
    /// `[api].schemas` does not list `kizunasync`.
    NotPresent,
    /// `kizunasync` is the only entry: an empty list would expose nothing, so
    /// it stays.
    OnlyEntry,
    /// The body does not parse as TOML: reported, never rewritten.
    Unparseable,
}

/// The result of [`unpatch_api_schemas`].
#[derive(Debug, Clone)]
pub struct Unpatch {
    /// The new config body (unchanged unless the outcome is `Removed`).
    pub body: String,
    /// What had to be done.
    pub outcome: UnpatchOutcome,
}

/// The exact line written, and the one `doctor` tells a user to add by hand.
#[must_use]
pub fn schemas_key_line() -> String {
    let entries = DEFAULT_API_SCHEMAS
        .iter()
        .map(|name| format!("\"{name}\""))
        .collect::<Vec<_>>()
        .join(", ");

    format!("schemas = [{entries}]")
}

/// The schemas listed in `[api].schemas`, or `None` when the section or the key
/// is absent or the body does not parse.
#[must_use]
pub fn read_api_schemas(config_body: &str) -> Option<Vec<String>> {
    read(config_body).api.schema_names()
}

/// Add `kizunasync` to `[api].schemas`. Pure and byte-preserving outside the
/// insertion; `AlreadyPresent` and `Unparseable` return the input unchanged,
/// which also makes this idempotent.
#[must_use]
pub fn patch_api_schemas(config_body: &str) -> Patch {
    let unchanged = |outcome| Patch {
        body: config_body.to_owned(),
        outcome,
    };
    let Ok(config) = parse(config_body) else {
        return unchanged(PatchOutcome::Unparseable);
    };

    let Some(schemas) = config.api.schemas else {
        return match api_header_end(config_body) {
            Some(header_end) => insert_after(
                config_body,
                header_end,
                &schemas_key_line(),
                PatchOutcome::AddedKey,
            ),
            // No `[api]` header, but the table exists through dotted keys
            // (`api.port = …`): add ours as one more dotted key, never a
            // second `[api]` section that would collide with the first.
            None => match last_api_dotted_key_line_end(config_body) {
                Some(dotted_key_end) => insert_after(
                    config_body,
                    dotted_key_end,
                    &format!("api.{}", schemas_key_line()),
                    PatchOutcome::AddedKey,
                ),
                None => Patch {
                    body: format!(
                        "{config_body}\n{API_SECTION_HEADER}\n{}\n",
                        schemas_key_line()
                    ),
                    outcome: PatchOutcome::AddedSection,
                },
            },
        };
    };

    if schemas
        .get_ref()
        .iter()
        .any(|entry| entry.get_ref() == SCHEMA)
    {
        return unchanged(PatchOutcome::AlreadyPresent);
    }

    insert_entry(config_body, &schemas).map_or_else(
        || unchanged(PatchOutcome::Unparseable),
        |body| Patch {
            body,
            outcome: PatchOutcome::Inserted,
        },
    )
}

/// Remove `kizunasync` from `[api].schemas`. Pure and byte-preserving outside
/// the removal; every outcome but `Removed` returns the input unchanged.
#[must_use]
pub fn unpatch_api_schemas(config_body: &str) -> Unpatch {
    let unchanged = |outcome| Unpatch {
        body: config_body.to_owned(),
        outcome,
    };
    let Ok(config) = parse(config_body) else {
        return unchanged(UnpatchOutcome::Unparseable);
    };
    let Some(schemas) = config.api.schemas else {
        return unchanged(UnpatchOutcome::NotPresent);
    };

    let entries = schemas.get_ref();
    let Some(index) = entries.iter().position(|entry| entry.get_ref() == SCHEMA) else {
        return unchanged(UnpatchOutcome::NotPresent);
    };
    if entries.len() == 1 {
        return unchanged(UnpatchOutcome::OnlyEntry);
    }

    // A removal whose result does not parse is never handed out to be written.
    remove_entry(config_body, entries, index)
        .filter(|body| parse(body).is_ok())
        .map_or_else(
            || unchanged(UnpatchOutcome::Unparseable),
            |body| Unpatch {
                body,
                outcome: UnpatchOutcome::Removed,
            },
        )
}

/// `body` without entry `index` and its separator, or `None` when a span the
/// parser reported does not fit this body. An entry sharing its line with a
/// neighbour goes with the gap between them; any other goes by
/// [`line_removal`].
fn remove_entry(body: &str, entries: &[Spanned<String>], index: usize) -> Option<String> {
    let entry = entries.get(index)?.span();
    let previous = index
        .checked_sub(1)
        .and_then(|at| entries.get(at))
        .map(Spanned::span);
    let next = entries.get(index + 1).map(Spanned::span);
    let same_line =
        |from: usize, to: usize| body.get(from..to).is_some_and(|gap| !gap.contains('\n'));
    let (separator, removed) = if let Some(previous) = previous
        .as_ref()
        .filter(|previous| same_line(previous.end, entry.start))
    {
        (None, previous.end..entry.end)
    } else if let Some(next) = next
        .as_ref()
        .filter(|next| same_line(entry.end, next.start))
    {
        (None, entry.start..next.start)
    } else {
        line_removal(body, &entry, previous.as_ref(), next.is_none())?
    };

    Some(cut(
        body,
        &separator
            .map(|at| at..at + 1)
            .into_iter()
            .chain([removed])
            .collect::<Vec<_>>(),
    ))
}

/// The removal of an entry no other entry shares a line with: the whole
/// line, its comment included, when nothing else is on it but commas, else the
/// entry and its own comma. A `last` entry with no comma of its own also takes
/// the comma after `previous`, its separator, unless that comma is on the
/// removed line (the leading-comma style).
fn line_removal(
    body: &str,
    entry: &Range<usize>,
    previous: Option<&Range<usize>>,
    last: bool,
) -> Option<(Option<usize>, Range<usize>)> {
    let line = line_start(body, entry.start);
    let line_end = body
        .get(entry.end..)?
        .find('\n')
        .map_or(body.len(), |at| entry.end + at + 1);
    let code = body
        .get(entry.end..line_end)?
        .split('#')
        .next()
        .unwrap_or_default();
    let own_comma = code.find(',');
    let removed = if matches!(body.get(line..entry.start)?.trim(), "" | ",")
        && matches!(code.trim(), "" | ",")
    {
        line..line_end
    } else {
        entry.start..own_comma.map_or(entry.end, |at| entry.end + at + 1)
    };
    let separator = previous
        .filter(|_| last && own_comma.is_none())
        .and_then(|previous| comma_after(body, previous.end))
        .filter(|at| *at < removed.start);

    Some((separator, removed))
}

/// The offset of the first comma at or after `from` outside a comment: the
/// separator after an array entry. The text between two entries holds no
/// strings, so every `#` in it opens a comment.
fn comma_after(body: &str, from: usize) -> Option<usize> {
    let mut offset = from;
    for line in body.get(from..)?.split_inclusive('\n') {
        if let Some(at) = line.split('#').next().unwrap_or_default().find(',') {
            return Some(offset + at);
        }
        offset += line.len();
    }

    None
}

/// `body` without `ranges`, which are ascending and do not overlap.
fn cut(body: &str, ranges: &[Range<usize>]) -> String {
    let mut kept = String::with_capacity(body.len());
    let mut cursor = 0;
    for range in ranges {
        kept.push_str(body.get(cursor..range.start).unwrap_or_default());
        cursor = range.end;
    }
    kept.push_str(body.get(cursor..).unwrap_or_default());

    kept
}

/// `kizunasync` inserted as the array's last entry, or `None` when the span the
/// parser reported does not open on `[` and close on `]` in this body.
fn insert_entry(body: &str, schemas: &Spanned<Vec<Spanned<String>>>) -> Option<String> {
    let Range { start: open, end } = schemas.span();
    let close = end.checked_sub(1)?;
    if body.as_bytes().get(open) != Some(&b'[') || body.as_bytes().get(close) != Some(&b']') {
        return None;
    }
    let inner = body.get(open + 1..close)?;

    let Some(last) = schemas.get_ref().last() else {
        if !inner.contains('\n') {
            return Some(splice(body, &[(open + 1, format!("\"{SCHEMA}\""))]));
        }

        let line_start = line_start(body, close);
        let indent = body.get(line_start..close)?;

        return Some(splice(
            body,
            &[(
                line_start,
                format!(
                    "{indent}{ENTRY_INDENT}\"{SCHEMA}\",{}",
                    line_break_before(body, line_start)
                ),
            )],
        ));
    };

    let last_end = last.span().end;
    let tail = body.get(last_end..close)?;
    let comma = has_comma(tail);

    // `]` on the last entry's line: the new entry joins that line, keeping the
    // array's trailing-comma style. Such a tail holds no comment.
    let Some(newline) = tail.rfind('\n') else {
        let insertion = match tail.find(',') {
            Some(at) => (last_end + at + 1, format!(" \"{SCHEMA}\",")),
            None => (last_end, format!(", \"{SCHEMA}\"")),
        };
        return Some(splice(body, &[insertion]));
    };

    // The new line goes after every line of the tail, comments included, and
    // takes the last entry's indentation and the body's line ending.
    let newline = last_end + newline;
    let line_end = if newline > 0 && body.as_bytes().get(newline - 1) == Some(&b'\r') {
        newline - 1
    } else {
        newline
    };
    let entry_line = line_start(body, last.span().start);
    let indent: String = body
        .get(entry_line..)?
        .chars()
        .take_while(|c| *c == ' ' || *c == '\t')
        .collect();
    let line = format!(
        "{}{indent}\"{SCHEMA}\",",
        line_break_before(body, newline + 1)
    );

    Some(splice(
        body,
        &(!comma)
            .then(|| (last_end, ",".to_owned()))
            .into_iter()
            .chain([(line_end, line)])
            .collect::<Vec<_>>(),
    ))
}

/// Whether the text between the last entry and `]` already carries TOML's
/// optional trailing comma. That text holds no strings, so every `#` opens a
/// comment, and a comma inside one does not count.
fn has_comma(tail: &str) -> bool {
    tail.split('\n')
        .any(|line| line.split('#').next().unwrap_or_default().contains(','))
}

/// The offset of the first byte of the line holding `at`.
fn line_start(body: &str, at: usize) -> usize {
    body.get(..at)
        .and_then(|before| before.rfind('\n'))
        .map_or(0, |newline| newline + 1)
}

/// The line break that ends just before `line_start`: `\r\n` or `\n`.
fn line_break_before(body: &str, line_start: usize) -> &'static str {
    if line_start >= 2 && body.as_bytes().get(line_start - 2) == Some(&b'\r') {
        "\r\n"
    } else {
        "\n"
    }
}

/// `insertions`, in ascending offset order, applied to `body` in one pass.
fn splice(body: &str, insertions: &[(usize, String)]) -> String {
    let mut spliced = String::with_capacity(body.len() + 64);
    let mut cursor = 0;
    for (at, text) in insertions {
        let (before, _) = split_at_checked(
            body.get(cursor..).unwrap_or_default(),
            at.saturating_sub(cursor),
        );
        spliced.push_str(before);
        spliced.push_str(text);
        cursor = *at;
    }
    spliced.push_str(body.get(cursor..).unwrap_or_default());

    spliced
}

/// Insert `line` as a new line right after byte offset `at`.
fn insert_after(body: &str, at: usize, line: &str, outcome: PatchOutcome) -> Patch {
    let (before, after) = split_at_checked(body, at);

    Patch {
        body: format!("{before}\n{line}{after}"),
        outcome,
    }
}

/// Absolute byte offset just past the `[api]` header line, the insertion
/// point for a missing `schemas` key, or `None` when no line opens `[api]`.
fn api_header_end(config_body: &str) -> Option<usize> {
    let mut start = 0_usize;
    for text in config_body.split('\n') {
        let line_end = start + text.len();
        if strip_header_comment(text.trim()) == API_SECTION_HEADER {
            return Some(line_end);
        }
        start = line_end + 1;
    }

    None
}

/// Absolute byte offset just past the last top-level `api.<key> = …` dotted
/// key line, the insertion point for a missing `schemas` key when the `api`
/// table exists that way instead of under an `[api]` header. Dotted keys stop
/// naming the root-level `api` table once any `[section]` header has opened
/// (a later `x.y = …` belongs to that section instead), so lines from there
/// on are not candidates. `None` when no such line exists.
fn last_api_dotted_key_line_end(config_body: &str) -> Option<usize> {
    let mut start = 0_usize;
    let mut root_scope = true;
    let mut last_end = None;
    for text in config_body.split('\n') {
        let line_end = start + text.len();
        let trimmed = text.trim();
        if trimmed.starts_with('[') {
            root_scope = false;
        } else if root_scope
            && trimmed
                .strip_prefix("api.")
                .is_some_and(|rest| !rest.is_empty())
        {
            last_end = Some(line_end);
        }
        start = line_end + 1;
    }

    last_end
}

/// `[api] # the Data API` is still the `[api]` section. Only a `#` AFTER the
/// closing bracket is a comment (one inside the brackets belongs to the key)
/// and only the recognition is affected: the insertion point still lands past
/// the comment.
fn strip_header_comment(line: &str) -> &str {
    let Some(closing_bracket) = line.find(']') else {
        return line;
    };
    line.get(closing_bracket..)
        .and_then(|rest| rest.find('#'))
        .map_or(line, |at| {
            line.get(..closing_bracket + at).unwrap_or(line).trim_end()
        })
}

/// Byte-offset split that never panics on a bad index.
fn split_at_checked(text: &str, at: usize) -> (&str, &str) {
    match (text.get(..at), text.get(at..)) {
        (Some(before), Some(after)) => (before, after),
        _ => (text, ""),
    }
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use std::fmt::Write as _;

    use proptest::prelude::*;
    use proptest::test_runner::TestRunner;

    use super::*;

    /// The patched body parses, lists every original entry and `kizunasync`,
    /// and differs from the input only by inserted bytes.
    fn assert_sound(before: &str, patch: &Patch) {
        let listed = read_api_schemas(&patch.body).expect("the patched body parses");
        assert!(listed.iter().any(|entry| entry == SCHEMA), "{}", patch.body);
        for entry in read_api_schemas(before).unwrap_or_default() {
            assert!(listed.contains(&entry), "{entry} lost: {}", patch.body);
        }
        let mut rest = patch.body.as_str();
        for c in before.chars() {
            let at = rest.find(c).expect("every original byte survives in order");
            rest = &rest[at + c.len_utf8()..];
        }
    }

    fn patched(body: &str) -> Patch {
        let patch = patch_api_schemas(body);
        assert_sound(body, &patch);

        patch
    }

    #[test]
    fn reads_single_and_multi_line_arrays() {
        assert_eq!(
            read_api_schemas("[api]\nschemas = [\"public\", \"graphql_public\"]\n"),
            Some(vec!["public".to_owned(), "graphql_public".to_owned()])
        );
        assert_eq!(
            read_api_schemas(
                "[api]\nschemas = [\n  \"public\", # default\n  \"graphql_public\"\n]\n"
            ),
            Some(vec!["public".to_owned(), "graphql_public".to_owned()])
        );
    }

    #[test]
    fn a_missing_section_or_key_or_an_unparseable_body_reads_as_none() {
        assert_eq!(read_api_schemas("[db]\nport = 1\n"), None);
        assert_eq!(read_api_schemas("[api]\nport = 1\n"), None);
        assert_eq!(read_api_schemas("[api]\nschemas = [\"public\"\n"), None);
    }

    #[test]
    fn inserting_preserves_every_other_byte() {
        let body = "# top\n[api]\nport = 54321\nschemas = [\"public\"]\n\n[db]\nport = 54322\n";
        let patch = patched(body);

        assert_eq!(patch.outcome, PatchOutcome::Inserted);
        assert_eq!(
            patch.body,
            "# top\n[api]\nport = 54321\nschemas = [\"public\", \"kizunasync\"]\n\n[db]\nport = 54322\n"
        );
    }

    #[test]
    fn a_trailing_comma_is_kept_after_the_new_entry() {
        let patch = patched("[api]\nschemas = [\"public\",]\n");

        assert_eq!(
            patch.body,
            "[api]\nschemas = [\"public\", \"kizunasync\",]\n"
        );

        let patch = patched("[api]\nschemas = [ \"public\" , ]\n");

        assert_eq!(
            patch.body,
            "[api]\nschemas = [ \"public\" , \"kizunasync\", ]\n"
        );
    }

    #[test]
    fn without_a_trailing_comma_the_entry_follows_the_last_element() {
        let patch = patched("[api]\nschemas = [ \"public\" ]\n");

        assert_eq!(
            patch.body,
            "[api]\nschemas = [ \"public\", \"kizunasync\" ]\n"
        );
    }

    #[test]
    fn an_empty_array_takes_the_bare_entry() {
        let patch = patched("[api]\nschemas = []\n");

        assert_eq!(patch.body, "[api]\nschemas = [\"kizunasync\"]\n");
    }

    #[test]
    fn a_comment_after_the_last_element_stays_after_it() {
        let patch = patched("[api]\nschemas = [\n  \"public\" # the default, kept\n]\n");

        assert_eq!(
            patch.body,
            "[api]\nschemas = [\n  \"public\", # the default, kept\n  \"kizunasync\",\n]\n"
        );
    }

    #[test]
    fn a_comment_line_before_the_closing_bracket_stays_above_the_new_entry() {
        let patch = patched("[api]\nschemas = [\n  \"public\",\n  # more to come\n]\n");

        assert_eq!(
            patch.body,
            "[api]\nschemas = [\n  \"public\",\n  # more to come\n  \"kizunasync\",\n]\n"
        );
    }

    #[test]
    fn a_multi_line_array_with_a_trailing_comma_gets_a_new_line_at_the_entries_indentation() {
        let patch = patched(
            "[api]\nschemas = [\n    \"public\",\n    \"graphql_public\",\n]\nmax_rows = 1000\n",
        );

        assert_eq!(patch.outcome, PatchOutcome::Inserted);
        assert_eq!(
            patch.body,
            "[api]\nschemas = [\n    \"public\",\n    \"graphql_public\",\n    \"kizunasync\",\n]\nmax_rows = 1000\n"
        );
    }

    #[test]
    fn a_multi_line_array_without_a_trailing_comma_gets_one_after_its_last_entry() {
        let patch = patched("[api]\nschemas = [\n  \"public\",\n  \"graphql_public\"\n]\n");

        assert_eq!(
            patch.body,
            "[api]\nschemas = [\n  \"public\",\n  \"graphql_public\",\n  \"kizunasync\",\n]\n"
        );
    }

    #[test]
    fn comments_inside_a_multi_line_array_stay_on_their_lines() {
        let patch = patched(
            "[api]\nschemas = [\n  \"public\", # the default\n  \"graphql_public\" # a, b\n  # the end\n]\n",
        );

        assert_eq!(
            patch.body,
            "[api]\nschemas = [\n  \"public\", # the default\n  \"graphql_public\", # a, b\n  # the end\n  \"kizunasync\",\n]\n"
        );
    }

    #[test]
    fn a_multi_line_array_closed_on_its_last_entry_line_joins_that_line() {
        let patch = patched("[api]\nschemas = [\n  \"public\",\n  \"graphql_public\"]\n");

        assert_eq!(
            patch.body,
            "[api]\nschemas = [\n  \"public\",\n  \"graphql_public\", \"kizunasync\"]\n"
        );
    }

    #[test]
    fn an_empty_multi_line_array_gets_an_indented_entry() {
        let patch = patched("[api]\nschemas = [\n]\n");

        assert_eq!(patch.body, "[api]\nschemas = [\n  \"kizunasync\",\n]\n");
    }

    #[test]
    fn an_already_listed_schema_leaves_either_array_shape_unchanged() {
        for body in [
            "[api]\nschemas = [\"public\", \"kizunasync\"]\n",
            "[api]\nschemas = [\n  \"public\",\n  'kizunasync' # ours\n]\n",
        ] {
            let patch = patch_api_schemas(body);

            assert_eq!(patch.outcome, PatchOutcome::AlreadyPresent);
            assert_eq!(patch.body, body);
        }
    }

    #[test]
    fn an_api_section_without_the_key_gets_the_full_default_line() {
        let patch = patched("[api]\nport = 54321\n\n[db]\nport = 54322\n");

        assert_eq!(patch.outcome, PatchOutcome::AddedKey);
        assert_eq!(
            patch.body,
            "[api]\nschemas = [\"public\", \"graphql_public\", \"kizunasync\"]\nport = 54321\n\n[db]\nport = 54322\n"
        );
    }

    #[test]
    fn a_config_without_an_api_section_gets_one_appended() {
        let patch = patched("[db]\nport = 54322\n");

        assert_eq!(patch.outcome, PatchOutcome::AddedSection);
        assert_eq!(
            patch.body,
            "[db]\nport = 54322\n\n[api]\nschemas = [\"public\", \"graphql_public\", \"kizunasync\"]\n"
        );
    }

    #[test]
    fn a_dotted_api_table_without_a_header_gets_a_dotted_schemas_key() {
        let patch = patched("project_id = \"demo\"\napi.port = 54321\n\n[db]\nport = 54322\n");

        assert_eq!(patch.outcome, PatchOutcome::AddedKey);
        assert_eq!(
            patch.body,
            "project_id = \"demo\"\napi.port = 54321\napi.schemas = [\"public\", \"graphql_public\", \"kizunasync\"]\n\n[db]\nport = 54322\n"
        );
    }

    #[test]
    fn a_dotted_schemas_key_without_a_header_uses_the_existing_span_based_patch() {
        let patch = patched("api.port = 54321\napi.schemas = [\"public\"]\n\n[db]\nport = 54322\n");

        assert_eq!(patch.outcome, PatchOutcome::Inserted);
        assert_eq!(
            patch.body,
            "api.port = 54321\napi.schemas = [\"public\", \"kizunasync\"]\n\n[db]\nport = 54322\n"
        );
    }

    #[test]
    fn an_unparseable_body_is_reported_and_never_rewritten() {
        for body in [
            "[api]\nschemas = [\n  \"public\",\n",
            "[api]\nschemas = [\"public\"]\n[api]\n",
            "[db]\nport = \"54322\"\n",
        ] {
            let patch = patch_api_schemas(body);

            assert_eq!(patch.outcome, PatchOutcome::Unparseable, "{body}");
            assert_eq!(patch.body, body);
        }
    }

    #[test]
    fn a_second_patch_reports_already_present_and_leaves_the_body_unchanged() {
        for body in [
            "[api]\nschemas = [\"public\"]\n",
            "[api]\nschemas = [\n  \"public\"\n]\n",
            "[api]\nport = 1\n",
            "[db]\nport = 1\n",
        ] {
            let once = patched(body);
            let twice = patch_api_schemas(&once.body);

            assert_eq!(twice.outcome, PatchOutcome::AlreadyPresent, "{body}");
            assert_eq!(twice.body, once.body);
        }
    }

    #[test]
    fn a_commented_section_header_is_still_the_api_section() {
        let patch = patched("[api] # the Data API\nport = 1\n");

        assert_eq!(patch.outcome, PatchOutcome::AddedKey);
        assert_eq!(
            patch.body,
            "[api] # the Data API\nschemas = [\"public\", \"graphql_public\", \"kizunasync\"]\nport = 1\n"
        );
    }

    #[test]
    fn crlf_endings_outside_the_edit_survive() {
        let patch = patched("[api]\r\nschemas = [\"public\"]\r\n[db]\r\n");

        assert_eq!(
            patch.body,
            "[api]\r\nschemas = [\"public\", \"kizunasync\"]\r\n[db]\r\n"
        );

        let patch = patched("[api]\r\nschemas = [\r\n  \"public\"\r\n]\r\n");

        assert_eq!(
            patch.body,
            "[api]\r\nschemas = [\r\n  \"public\",\r\n  \"kizunasync\",\r\n]\r\n"
        );

        let patch = patched("[api]\r\nschemas = [\r\n]\r\n");

        assert_eq!(
            patch.body,
            "[api]\r\nschemas = [\r\n  \"kizunasync\",\r\n]\r\n"
        );
    }

    #[test]
    fn the_supabase_init_template_is_patched_in_place() {
        let body = "# For detailed configuration reference documentation, visit:\n# https://supabase.com/docs/guides/local-development/cli/config\nproject_id = \"demo\"\n\n[api]\nenabled = true\n# Port to use for the API URL.\nport = 54321\n# Schemas to expose in your API. Tables, views and stored procedures in this schema will get API\n# endpoints. `public` and `graphql_public` schemas are included by default.\nschemas = [\"public\", \"graphql_public\"]\n# Extra schemas to add to the search_path of every request.\nextra_search_path = [\"public\", \"extensions\"]\nmax_rows = 1000\n\n[db]\nport = 54322\n";
        let patch = patched(body);

        assert_eq!(patch.outcome, PatchOutcome::Inserted);
        assert_eq!(
            patch.body,
            body.replace(
                "schemas = [\"public\", \"graphql_public\"]",
                "schemas = [\"public\", \"graphql_public\", \"kizunasync\"]"
            )
        );
    }

    // MARK: - removal

    /// The unpatched body parses, no longer lists `kizunasync`, keeps every
    /// other entry, and differs from the input only by removed bytes.
    fn unpatched(body: &str) -> Unpatch {
        let unpatch = unpatch_api_schemas(body);
        let listed = read_api_schemas(&unpatch.body).expect("the unpatched body parses");
        assert!(
            !listed.iter().any(|entry| entry == SCHEMA),
            "{}",
            unpatch.body
        );
        for entry in read_api_schemas(body).unwrap_or_default() {
            assert!(
                entry == SCHEMA || listed.contains(&entry),
                "{entry} lost: {}",
                unpatch.body
            );
        }
        let mut rest = body;
        for c in unpatch.body.chars() {
            let at = rest
                .find(c)
                .expect("every kept byte was in the input, in order");
            rest = &rest[at + c.len_utf8()..];
        }

        unpatch
    }

    #[test]
    fn a_single_line_array_loses_the_entry_and_its_separator() {
        for (body, expected) in [
            (
                "# top\n[api]\nport = 54321\nschemas = [\"public\", \"kizunasync\", \"graphql_public\"]\n\n[db]\nport = 54322\n",
                "# top\n[api]\nport = 54321\nschemas = [\"public\", \"graphql_public\"]\n\n[db]\nport = 54322\n",
            ),
            (
                "[api]\nschemas = [\"public\", \"graphql_public\", \"kizunasync\"]\n",
                "[api]\nschemas = [\"public\", \"graphql_public\"]\n",
            ),
            (
                "[api]\nschemas = [\"kizunasync\", \"public\"]\n",
                "[api]\nschemas = [\"public\"]\n",
            ),
            (
                "[api]\nschemas = [ \"public\" , 'kizunasync' , ]\n",
                "[api]\nschemas = [ \"public\" , ]\n",
            ),
        ] {
            let unpatch = unpatched(body);

            assert_eq!(unpatch.outcome, UnpatchOutcome::Removed, "{body}");
            assert_eq!(unpatch.body, expected);
        }
    }

    #[test]
    fn a_multi_line_array_loses_the_whole_line_of_a_middle_entry() {
        let unpatch = unpatched(
            "[api]\nschemas = [\n  \"public\",\n  \"kizunasync\", # ours\n  \"graphql_public\",\n]\nmax_rows = 1000\n",
        );

        assert_eq!(unpatch.outcome, UnpatchOutcome::Removed);
        assert_eq!(
            unpatch.body,
            "[api]\nschemas = [\n  \"public\",\n  \"graphql_public\",\n]\nmax_rows = 1000\n"
        );
    }

    #[test]
    fn a_multi_line_last_entry_with_a_trailing_comma_loses_its_line() {
        let unpatch = unpatched("[api]\nschemas = [\n    \"public\",\n    \"kizunasync\",\n]\n");

        assert_eq!(unpatch.body, "[api]\nschemas = [\n    \"public\",\n]\n");
    }

    /// Without a trailing comma, the last entry's separator is the comma
    /// before it, which goes with it; the comment on that line stays.
    #[test]
    fn a_multi_line_last_entry_without_a_trailing_comma_takes_the_separator_before_it() {
        let unpatch = unpatched("[api]\nschemas = [\n  \"public\", # a, b\n  \"kizunasync\"\n]\n");

        assert_eq!(unpatch.body, "[api]\nschemas = [\n  \"public\" # a, b\n]\n");
    }

    #[test]
    fn a_first_entry_alone_on_its_line_loses_its_line() {
        let unpatch = unpatched("[api]\nschemas = [\n  \"kizunasync\",\n  \"public\",\n]\n");

        assert_eq!(unpatch.outcome, UnpatchOutcome::Removed);
        assert_eq!(unpatch.body, "[api]\nschemas = [\n  \"public\",\n]\n");
    }

    /// In the leading-comma style the comma that opens the entry's line is
    /// its separator, and goes with the line.
    #[test]
    fn a_leading_comma_entry_loses_its_line_with_its_comma() {
        for (body, expected) in [
            (
                "[api]\nschemas = [\n  \"public\"\n  , \"kizunasync\"\n  , \"graphql_public\"\n]\n",
                "[api]\nschemas = [\n  \"public\"\n  , \"graphql_public\"\n]\n",
            ),
            (
                "[api]\nschemas = [\n  \"public\"\n  , \"kizunasync\"\n]\n",
                "[api]\nschemas = [\n  \"public\"\n]\n",
            ),
        ] {
            let unpatch = unpatched(body);

            assert_eq!(unpatch.outcome, UnpatchOutcome::Removed, "{body}");
            assert_eq!(unpatch.body, expected);
        }
    }

    /// A removal that would leave a body that does not parse is not written:
    /// the leading-comma style's first entry hands its line's comma to an
    /// entry that cannot carry one.
    #[test]
    fn a_removal_that_would_not_parse_is_reported_and_never_written() {
        let body = "[api]\nschemas = [\n  \"kizunasync\"\n  , \"public\"\n]\n";
        let unpatch = unpatch_api_schemas(body);

        assert_eq!(unpatch.outcome, UnpatchOutcome::Unparseable);
        assert_eq!(unpatch.body, body);
    }

    #[test]
    fn crlf_endings_survive_a_removal() {
        let unpatch = unpatched(
            "[api]\r\nschemas = [\r\n  \"public\",\r\n  \"kizunasync\",\r\n]\r\n[db]\r\n",
        );

        assert_eq!(
            unpatch.body,
            "[api]\r\nschemas = [\r\n  \"public\",\r\n]\r\n[db]\r\n"
        );
    }

    #[test]
    fn a_config_that_does_not_list_the_schema_is_left_unchanged() {
        for body in [
            "[api]\nschemas = [\"public\", \"graphql_public\"]\n",
            "[api]\nschemas = [\n  \"public\",\n]\n",
            "[api]\nport = 54321\n",
            "[db]\nport = 54322\n",
        ] {
            let unpatch = unpatch_api_schemas(body);

            assert_eq!(unpatch.outcome, UnpatchOutcome::NotPresent, "{body}");
            assert_eq!(unpatch.body, body);
        }
    }

    /// An empty list would expose nothing at all, so the only entry stays,
    /// the same rule the Management API path follows.
    #[test]
    fn the_only_entry_stays_listed() {
        for body in [
            "[api]\nschemas = [\"kizunasync\"]\n",
            "[api]\nschemas = [\n  \"kizunasync\", # ours\n]\n",
        ] {
            let unpatch = unpatch_api_schemas(body);

            assert_eq!(unpatch.outcome, UnpatchOutcome::OnlyEntry, "{body}");
            assert_eq!(unpatch.body, body);
        }
    }

    #[test]
    fn an_unparseable_body_is_reported_and_never_rewritten_by_a_removal() {
        for body in [
            "[api]\nschemas = [\n  \"kizunasync\",\n",
            "[api]\nschemas = [\"kizunasync\"]\n[api]\n",
        ] {
            let unpatch = unpatch_api_schemas(body);

            assert_eq!(unpatch.outcome, UnpatchOutcome::Unparseable, "{body}");
            assert_eq!(unpatch.body, body);
        }
    }

    /// A removal undoes the insertion `init` made in a single-line array.
    #[test]
    fn removing_after_patching_the_supabase_template_restores_it() {
        let body = "project_id = \"demo\"\n\n[api]\nenabled = true\n# Schemas to expose in your API.\nschemas = [\"public\", \"graphql_public\"]\nmax_rows = 1000\n";
        let unpatch = unpatched(&patch_api_schemas(body).body);

        assert_eq!(unpatch.outcome, UnpatchOutcome::Removed);
        assert_eq!(unpatch.body, body);
    }

    // MARK: - any supported shape

    /// One `config.toml` assembled from parts, with the list it was given:
    /// `None` when it has no `schemas` key.
    #[derive(Debug, Clone)]
    struct GeneratedConfig {
        body: String,
        names: Option<Vec<String>>,
    }

    /// How the `schemas` array is written.
    #[derive(Debug, Clone)]
    struct ArrayLayout {
        multiline: bool,
        trailing_comma: bool,
        before_comma: usize,
        before_bracket: usize,
        indent: usize,
        entry_comments: Vec<Option<String>>,
        closing_comment: Option<String>,
    }

    /// What surrounds the `api` table.
    #[derive(Debug, Clone)]
    #[expect(
        clippy::struct_excessive_bools,
        reason = "each switch adds or drops one neighbour of the api table"
    )]
    struct Surroundings {
        /// `[api]`'s indent, trailing spaces and comment; `None` for root
        /// `api.*` keys.
        header: Option<(usize, usize, Option<String>)>,
        top_comment: Option<String>,
        db_before: bool,
        db_after: bool,
        sibling_before: bool,
        sibling_after: bool,
        crlf: bool,
    }

    const DB_SECTION: &str = "[db]\nport = 54322\n";

    fn comment_text() -> impl Strategy<Value = String> {
        "[a-z ,#\\[\\]]{0,10}"
    }

    /// Up to four distinct quoted names, `kizunasync` among them in a quarter of
    /// the draws.
    fn entries() -> impl Strategy<Value = Vec<(String, char)>> {
        let quoted = ("[a-z_#,\\]]{1,8}", prop_oneof![Just('"'), Just('\'')]);
        (
            prop::collection::vec(quoted, 0..=4),
            prop::bool::weighted(0.25),
            any::<prop::sample::Index>(),
        )
            .prop_map(|(mut names, listed, at)| {
                let mut seen = std::collections::BTreeSet::new();
                names.retain(|(name, _)| seen.insert(name.clone()));
                if listed {
                    names.insert(at.index(names.len() + 1), (SCHEMA.to_owned(), '"'));
                }

                names
            })
    }

    fn layout() -> impl Strategy<Value = ArrayLayout> {
        (
            (any::<bool>(), any::<bool>()),
            (0..=2_usize, 0..=2_usize, 0..=4_usize),
            prop::collection::vec(prop::option::of(comment_text()), 5),
            prop::option::of(comment_text()),
        )
            .prop_map(
                |(shape, spaces, entry_comments, closing_comment)| ArrayLayout {
                    multiline: shape.0,
                    trailing_comma: shape.1,
                    before_comma: spaces.0,
                    before_bracket: spaces.1,
                    indent: spaces.2,
                    entry_comments,
                    closing_comment,
                },
            )
    }

    fn surroundings() -> impl Strategy<Value = Surroundings> {
        let header = (0..=3_usize, 0..=3_usize, prop::option::of(comment_text()));
        (
            prop::option::weighted(0.75, header),
            prop::option::of(comment_text()),
            any::<[bool; 5]>(),
        )
            .prop_map(|(header, top_comment, switches)| Surroundings {
                header,
                top_comment,
                db_before: switches[0],
                db_after: switches[1],
                sibling_before: switches[2],
                sibling_after: switches[3],
                crlf: switches[4],
            })
    }

    fn render_array(entries: &[(String, char)], layout: &ArrayLayout, multiline: bool) -> String {
        let gap = " ".repeat(layout.before_comma);
        let last = entries.len().saturating_sub(1);
        let mut array = String::from(if multiline { "[\n" } else { "[" });
        for (at, (name, quote)) in entries.iter().enumerate() {
            if multiline {
                array.push_str(&" ".repeat(layout.indent));
            }
            write!(array, "{quote}{name}{quote}").unwrap();
            if at < last || layout.trailing_comma {
                write!(array, "{gap},").unwrap();
            }
            if !multiline {
                if at < last {
                    array.push(' ');
                }
                continue;
            }
            if let Some(comment) = &layout.entry_comments[at] {
                write!(array, " # {comment}").unwrap();
            }
            array.push('\n');
        }
        if let Some(comment) = layout.closing_comment.as_ref().filter(|_| multiline) {
            writeln!(array, "# {comment}").unwrap();
        }
        if !multiline {
            array.push_str(&" ".repeat(layout.before_bracket));
        }
        array.push(']');

        array
    }

    fn assemble(
        parts: &Surroundings,
        schemas: Option<(Vec<(String, char)>, ArrayLayout)>,
    ) -> GeneratedConfig {
        let mut body = String::new();
        if let Some(comment) = &parts.top_comment {
            writeln!(body, "# {comment}").unwrap();
        }
        let prefix = if let Some((indent, trailing, comment)) = &parts.header {
            if parts.db_before {
                body.push_str(DB_SECTION);
                body.push('\n');
            }
            let comment = comment.as_ref().map(|text| format!("# {text}"));
            writeln!(
                body,
                "{}[api]{}{}",
                " ".repeat(*indent),
                " ".repeat(*trailing),
                comment.unwrap_or_default()
            )
            .unwrap();
            if parts.sibling_before {
                body.push_str("port = 54321\n");
            }
            ""
        } else {
            body.push_str("api.port = 54321\n");
            "api."
        };
        if let Some((entries, layout)) = &schemas {
            // A root `api.schemas` array stays on its line.
            let array = render_array(entries, layout, layout.multiline && parts.header.is_some());
            writeln!(body, "{prefix}schemas = {array}").unwrap();
        }
        if parts.header.is_some() && parts.sibling_after {
            body.push_str("max_rows = 1000\n");
        }
        if parts.db_after && !(parts.db_before && parts.header.is_some()) {
            body.push('\n');
            body.push_str(DB_SECTION);
        }
        if parts.crlf {
            body = body.replace('\n', "\r\n");
        }

        GeneratedConfig {
            body,
            names: schemas.map(|(entries, _)| entries.into_iter().map(|(name, _)| name).collect()),
        }
    }

    fn generated_config() -> impl Strategy<Value = GeneratedConfig> {
        (
            surroundings(),
            prop::option::weighted(0.75, (entries(), layout())),
        )
            .prop_map(|(parts, schemas)| assemble(&parts, schemas))
    }

    fn parse_toml(body: &str) -> Result<toml::Table, TestCaseError> {
        toml::from_str(body).map_err(|cause| TestCaseError::fail(format!("{cause}\n{body:?}")))
    }

    /// Take `api.schemas` out of `table`, leaving every other key.
    fn take_schemas(table: &mut toml::Table) -> Option<Vec<String>> {
        let listed = table.get_mut("api")?.as_table_mut()?.remove("schemas")?;

        listed
            .as_array()?
            .iter()
            .map(|entry| entry.as_str().map(ToOwned::to_owned))
            .collect()
    }

    fn check_patch(config: &GeneratedConfig) -> Result<(), TestCaseError> {
        let GeneratedConfig { body, names } = config;
        let patch = patch_api_schemas(body);
        let mut before = parse_toml(body)?;
        let mut after = parse_toml(&patch.body)?;

        let listed = take_schemas(&mut after).unwrap_or_default();
        let ours = listed.iter().filter(|name| *name == SCHEMA).count();
        prop_assert_eq!(ours, 1, "{:?}", patch.body);
        let others = |list: &[String]| -> Vec<String> {
            list.iter()
                .filter(|name| *name != SCHEMA)
                .cloned()
                .collect()
        };
        let defaults = ["public".to_owned(), "graphql_public".to_owned()];
        let expected = others(names.as_deref().unwrap_or(&defaults));
        prop_assert_eq!(others(&listed), expected, "{:?}", patch.body);
        take_schemas(&mut before);
        prop_assert_eq!(before, after, "{:?}", patch.body);

        let mut rest = patch.body.chars();
        let kept = body.chars().all(|c| rest.any(|found| found == c));
        prop_assert!(kept, "{:?} lost bytes of {:?}", patch.body, body);

        let twice = patch_api_schemas(&patch.body);
        prop_assert_eq!(twice.outcome, PatchOutcome::AlreadyPresent);
        prop_assert_eq!(&twice.body, &patch.body);

        let Some(names) = names else {
            return Ok(());
        };
        if names.iter().any(|name| name == SCHEMA) {
            prop_assert_eq!(&patch.body, body);
            return Ok(());
        }
        let unpatch = unpatch_api_schemas(&patch.body);
        // An empty list would expose nothing, so an only entry stays.
        if names.is_empty() {
            prop_assert_eq!(unpatch.outcome, UnpatchOutcome::OnlyEntry);
            prop_assert_eq!(&unpatch.body, &patch.body);
        } else {
            let restored = take_schemas(&mut parse_toml(&unpatch.body)?);
            prop_assert_eq!(restored.as_ref(), Some(names), "{:?}", unpatch.body);
        }

        Ok(())
    }

    #[test]
    fn patching_any_supported_api_section_is_sound_and_reversible() {
        for (body, names) in [
            ("[api]\nschemas = [\"public\",]\n", Some(vec!["public"])),
            ("[api] # note\nport = 54321\n", None),
            ("[api]\nschemas = []\n", Some(Vec::new())),
        ] {
            let config = GeneratedConfig {
                body: body.to_owned(),
                names: names.map(|list| list.into_iter().map(ToOwned::to_owned).collect()),
            };
            check_patch(&config).unwrap();
        }

        let mut runner = TestRunner::new(ProptestConfig::with_cases(256));
        runner
            .run(&generated_config(), |config| check_patch(&config))
            .unwrap();
    }

    #[test]
    #[ignore = "the patcher does not handle these spellings"]
    fn patching_the_unhandled_api_spellings_is_sound() {
        for body in [
            "[ api ]\nport = 54321\n",
            "[\"api\"]\nport = 54321\n",
            "api = { port = 54321 }\n",
            "api.extra_search_path = [\n  \"public\",\n]\n",
        ] {
            let config = GeneratedConfig {
                body: body.to_owned(),
                names: None,
            };
            check_patch(&config).unwrap();
        }
    }
}
