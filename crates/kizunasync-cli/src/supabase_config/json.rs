use std::path::Path;

use jsonc_parser::ast::{Object, Value};
use jsonc_parser::common::Ranged;
use jsonc_parser::tokens::Token;
use jsonc_parser::{CollectOptions, ParseOptions, parse_to_ast};
use toml::Spanned;

use super::{ApiSection, DbSection, ParseError, SupabaseConfig};
use crate::api_schemas::{DEFAULT_API_SCHEMAS, Patch, PatchOutcome, Unpatch, UnpatchOutcome};
use crate::constants::SCHEMA;

struct Document {
    config: SupabaseConfig,
    insertion: Insertion,
    commas: Vec<usize>,
}

struct Insertion {
    offset: usize,
    separator: &'static str,
    outcome: PatchOutcome,
}

impl Insertion {
    fn new<T: Ranged>(start: usize, items: &[T], outcome: PatchOutcome) -> Self {
        let (offset, separator) = items
            .last()
            .map_or((start + 1, ""), |item| (item.end(), ", "));

        Self {
            offset,
            separator,
            outcome,
        }
    }
}

fn field<'a>(object: &'a Object<'a>, key: &str) -> Result<Option<&'a Value<'a>>, ParseError> {
    let mut matches = object
        .properties
        .iter()
        .filter(|prop| prop.name.as_str() == key);
    let first = matches.next();
    if matches.next().is_some() {
        return Err(ParseError(format!("duplicate {key} property")));
    }

    Ok(first.map(|prop| &prop.value))
}

fn section<'a>(object: &'a Object<'a>, key: &str) -> Result<Option<&'a Object<'a>>, ParseError> {
    field(object, key)?
        .map(|value| {
            value
                .as_object()
                .ok_or_else(|| ParseError(format!("{key} must be an object")))
        })
        .transpose()
}

fn port(section: Option<&Object<'_>>) -> Result<Option<u16>, ParseError> {
    let Some(object) = section else {
        return Ok(None);
    };

    field(object, "port")?
        .map(|value| {
            value
                .as_number_lit()
                .and_then(|n| n.value.parse::<u16>().ok())
                .filter(|n| *n != 0)
                .ok_or_else(|| ParseError("port must be an integer between 1 and 65535".to_owned()))
        })
        .transpose()
}

fn read_api(root: &Object<'_>) -> Result<(ApiSection, Insertion), ParseError> {
    let Some(api) = section(root, "api")? else {
        return Ok((
            ApiSection::default(),
            Insertion::new(root.start(), &root.properties, PatchOutcome::AddedSection),
        ));
    };
    let mut result = ApiSection {
        port: port(Some(api))?,
        schemas: None,
    };
    let Some(schemas) = field(api, "schemas")? else {
        return Ok((
            result,
            Insertion::new(api.start(), &api.properties, PatchOutcome::AddedKey),
        ));
    };
    let array = schemas
        .as_array()
        .ok_or_else(|| ParseError("api.schemas must be an array".to_owned()))?;
    let mut entries = Vec::with_capacity(array.elements.len());
    for element in &array.elements {
        let name = element
            .as_string_lit()
            .ok_or_else(|| ParseError("api.schemas must contain only strings".to_owned()))?;
        entries.push(Spanned::new(
            name.start()..name.end(),
            name.value.to_string(),
        ));
    }
    result.schemas = Some(Spanned::new(array.start()..array.end(), entries));

    Ok((
        result,
        Insertion::new(array.start(), &array.elements, PatchOutcome::Inserted),
    ))
}

fn document(path: &Path, body: &str) -> Result<Document, ParseError> {
    let jsonc = path.extension().is_some_and(|ext| ext == "jsonc");
    // The parser also accepts JSON5 by default. Supabase supports comments and trailing commas only in JSONC.
    let options = ParseOptions {
        allow_comments: jsonc,
        allow_trailing_commas: jsonc,
        allow_loose_object_property_names: false,
        allow_missing_commas: false,
        allow_single_quoted_strings: false,
        allow_hexadecimal_numbers: false,
        allow_unary_plus_numbers: false,
        allow_bare_decimal_point_numbers: false,
        allow_non_finite_numbers: false,
        allow_extended_string_escapes: false,
    };
    let collect = CollectOptions {
        tokens: true,
        ..Default::default()
    };
    let parsed = parse_to_ast(body, &collect, &options).map_err(|err| {
        ParseError(format!(
            "invalid JSON at line {}, column {}",
            err.line_display(),
            err.column_display()
        ))
    })?;
    let Some(Value::Object(root)) = parsed.value else {
        return Err(ParseError(
            "expected an object at the project root".to_owned(),
        ));
    };
    let db = DbSection {
        port: port(section(&root, "db")?)?,
    };
    let (api, insertion) = read_api(&root)?;
    let commas = parsed
        .tokens
        .into_iter()
        .flatten()
        .filter(|item| matches!(item.token, Token::Comma))
        .map(|item| item.start())
        .collect();

    Ok(Document {
        config: SupabaseConfig { db, api },
        insertion,
        commas,
    })
}

pub(super) fn parse(path: &Path, body: &str) -> Result<SupabaseConfig, ParseError> {
    Ok(document(path, body)?.config)
}

pub(crate) fn patch(path: &Path, body: &str) -> Patch {
    let unchanged = |outcome| Patch {
        body: body.to_owned(),
        outcome,
    };
    let Ok(doc) = document(path, body) else {
        return unchanged(PatchOutcome::Unparseable);
    };
    let mut expected = doc.config.api.schema_names().unwrap_or_default();
    if expected.iter().any(|name| name == SCHEMA) {
        return unchanged(PatchOutcome::AlreadyPresent);
    }

    let Insertion {
        offset,
        separator,
        outcome,
    } = doc.insertion;
    let value = if outcome == PatchOutcome::Inserted {
        expected.push(SCHEMA.to_owned());
        format!(r#""{SCHEMA}""#)
    } else {
        expected = DEFAULT_API_SCHEMAS.map(str::to_owned).to_vec();
        let key = format!(r#""schemas": {}"#, serde_json::json!(expected));
        if outcome == PatchOutcome::AddedSection {
            format!(r#""api": {{{key}}}"#)
        } else {
            key
        }
    };
    let mut updated = body.to_owned();
    updated.insert_str(offset, &format!("{separator}{value}"));
    if parse(path, &updated)
        .ok()
        .and_then(|c| c.api.schema_names())
        != Some(expected)
    {
        return unchanged(PatchOutcome::Unparseable);
    }

    Patch {
        body: updated,
        outcome,
    }
}

pub(crate) fn unpatch(path: &Path, body: &str) -> Unpatch {
    let unchanged = |outcome| Unpatch {
        body: body.to_owned(),
        outcome,
    };
    let Ok(doc) = document(path, body) else {
        return unchanged(UnpatchOutcome::Unparseable);
    };
    let Some(schemas) = doc.config.api.schemas else {
        return unchanged(UnpatchOutcome::NotPresent);
    };
    let entries = schemas.get_ref();
    if !entries.iter().any(|entry| entry.get_ref() == SCHEMA) {
        return unchanged(UnpatchOutcome::NotPresent);
    }
    let Some(first_kept) = entries.iter().position(|entry| entry.get_ref() != SCHEMA) else {
        return unchanged(UnpatchOutcome::OnlyEntry);
    };

    // Leading removals take their following comma. Later ones take the preceding
    // comma, so adjacent duplicates never remove the same separator twice.
    let mut updated = String::with_capacity(body.len());
    let mut cursor = 0;
    let mut commas = doc.commas.iter().copied();
    for (index, entry) in entries.iter().enumerate() {
        if entry.get_ref() != SCHEMA {
            continue;
        }
        let span = entry.span();
        let leading = index < first_kept;
        let gap = if leading {
            span.end..entries[index + 1].span().start
        } else {
            entries[index - 1].span().end..span.start
        };
        let Some(comma) = commas.find(|at| gap.contains(at)) else {
            return unchanged(UnpatchOutcome::Unparseable);
        };
        if leading {
            updated.push_str(&body[cursor..span.start]);
            updated.push_str(&body[span.end..comma]);
            cursor = comma + 1;
        } else {
            updated.push_str(&body[cursor..comma]);
            updated.push_str(&body[comma + 1..span.start]);
            cursor = span.end;
        }
    }
    updated.push_str(&body[cursor..]);
    let expected: Vec<_> = entries
        .iter()
        .filter(|e| e.get_ref() != SCHEMA)
        .map(|e| e.get_ref().clone())
        .collect();
    if parse(path, &updated)
        .ok()
        .and_then(|c| c.api.schema_names())
        != Some(expected)
    {
        return unchanged(UnpatchOutcome::Unparseable);
    }

    Unpatch {
        body: updated,
        outcome: UnpatchOutcome::Removed,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn json() -> &'static Path {
        Path::new("config.json")
    }

    fn jsonc() -> &'static Path {
        Path::new("config.jsonc")
    }

    fn assert_removed(path: &Path, body: &str, expected: &str, names: &[&str]) {
        let result = unpatch(path, body);
        assert_eq!(result.outcome, UnpatchOutcome::Removed, "{body}");
        assert_eq!(result.body, expected, "{body}");
        assert_eq!(
            parse(path, &result.body)
                .unwrap()
                .api
                .schema_names()
                .unwrap(),
            names.iter().copied().map(str::to_owned).collect::<Vec<_>>(),
            "{body}"
        );
        let again = unpatch(path, &result.body);
        assert_eq!(again.outcome, UnpatchOutcome::NotPresent, "{body}");
        assert_eq!(again.body, result.body, "{body}");
    }

    #[test]
    fn ports_and_spans_match_the_original_utf8_file() {
        let body = r#"{"project_id":"絆","db":{"port":50102},"api":{"port":50101,"schemas":["résumé","x,y"]}}"#;
        let config = parse(Path::new("config.json"), body).unwrap();
        assert_eq!(config.db.port, Some(50102));
        assert_eq!(config.api.port, Some(50101));
        let schemas = config.api.schemas.unwrap();
        assert_eq!(&body[schemas.span()], r#"["résumé","x,y"]"#);
        assert_eq!(&body[schemas.get_ref()[1].span()], r#""x,y""#);
    }

    #[test]
    fn only_jsonc_allows_comments_and_trailing_commas() {
        for body in [
            r#"{"db":{},}"#,
            "{/* note */}",
            "{// note\n}",
            r#"{"api":{"schemas":["a",]}}"#,
        ] {
            assert!(parse(jsonc(), body).is_ok(), "{body}");
            assert!(parse(Path::new("config.json"), body).is_err(), "{body}");
        }
    }

    #[test]
    fn invalid_or_ambiguous_inputs_remain_byte_identical() {
        for body in [
            "",
            "[]",
            "{",
            "{api: {}}",
            "{'db':{}}",
            r#"{"api":{} "db":{}}"#,
            r#"{"api": null}"#,
            r#"{"api":{},"a\u0070i":{}}"#,
            r#"{"api":{"schemas":[],"schemas":["hidden"]}}"#,
            r#"{"db":{"port":54322,"port":54323}}"#,
            r#"{"db":{"port":"54322"}}"#,
            r#"{"api":{"port":0}}"#,
            r#"{"db":{"port":65536}}"#,
            r#"{"db":{"port":1.9}}"#,
            r#"{"api":{"schemas":"public"}}"#,
            r#"{"api":{"schemas":["public", 2]}}"#,
        ] {
            assert!(parse(jsonc(), body).is_err(), "{body}");
            let add = patch(jsonc(), body);
            assert_eq!(add.outcome, PatchOutcome::Unparseable, "{body}");
            assert_eq!(add.body, body);
            let remove = unpatch(jsonc(), body);
            assert_eq!(remove.outcome, UnpatchOutcome::Unparseable, "{body}");
            assert_eq!(remove.body, body);
        }
    }

    #[test]
    fn defaults_apply_only_when_the_key_is_absent() {
        for (body, outcome) in [
            ("{}", PatchOutcome::AddedSection),
            (
                r#"{"db":{"port":54322}, /* keep me */}"#,
                PatchOutcome::AddedSection,
            ),
            (r#"{"api":{}}"#, PatchOutcome::AddedKey),
            (r#"{"api":{"port":54321,}}"#, PatchOutcome::AddedKey),
            (r#"{"api":{"schemas":[]}}"#, PatchOutcome::Inserted),
        ] {
            let result = patch(jsonc(), body);
            assert_eq!(result.outcome, outcome, "{body}");
            let names = parse(jsonc(), &result.body)
                .unwrap()
                .api
                .schema_names()
                .unwrap();
            if outcome == PatchOutcome::Inserted {
                assert_eq!(names, [SCHEMA]);
            } else {
                assert_eq!(names, DEFAULT_API_SCHEMAS);
            }
            assert_eq!(patch(jsonc(), &result.body).body, result.body);
        }
    }

    #[test]
    fn insertion_preserves_comments_line_endings_and_existing_keys() {
        let body = "{\r\n  \"api\":{\"schemas\":[\"絆\", // keep, \r\n ]},\r\n  \"site\":\"https://example.invalid\",\r\n}\r\n";
        let result = patch(jsonc(), body);
        assert_eq!(result.outcome, PatchOutcome::Inserted);
        assert_eq!(result.body, body.replace("\"絆\"", r#""絆", "kizunasync""#));
        assert_eq!(
            patch(jsonc(), &result.body).outcome,
            PatchOutcome::AlreadyPresent
        );
    }

    #[test]
    fn removal_uses_separator_tokens_and_preserves_other_schemas_and_comments() {
        for input in [
            r#""kizunasync" /* , */, "p,q", "other""#,
            r#""p,q", /* , */ "kizunasync", "other","#,
            r#""p,q", "other", /* , */ "kizun\u0061sync","#,
        ] {
            let body = format!(r#"{{"api":{{"schemas":[{input}]}}}}"#);
            let result = unpatch(jsonc(), &body);
            assert_eq!(result.outcome, UnpatchOutcome::Removed, "{body}");
            assert!(result.body.contains("/* , */"));
            assert_eq!(
                parse(jsonc(), &result.body)
                    .unwrap()
                    .api
                    .schema_names()
                    .unwrap(),
                ["p,q", "other"]
            );
            assert_eq!(
                unpatch(jsonc(), &result.body).outcome,
                UnpatchOutcome::NotPresent
            );
        }
    }

    #[test]
    fn removal_returns_the_same_body_when_the_target_is_absent_or_alone() {
        for (items, expected) in [
            (r#""kizunasync""#, UnpatchOutcome::OnlyEntry),
            (r#""kizunasync","kizunasync""#, UnpatchOutcome::OnlyEntry),
            (r#""public""#, UnpatchOutcome::NotPresent),
        ] {
            let body = format!(r#"{{"api":{{"schemas":[{items}]}}}}"#);
            let result = unpatch(jsonc(), &body);
            assert_eq!(result.outcome, expected, "{body}");
            assert_eq!(result.body, body, "{body}");
            let again = unpatch(jsonc(), &result.body);
            assert_eq!(again.outcome, expected, "{body}");
            assert_eq!(again.body, body, "{body}");
        }
    }

    #[test]
    fn removal_drops_every_copy_of_the_target_schema() {
        for (body, expected, names) in [
            (
                r#"{"api":{"schemas":["public", "kizunasync", "kizunasync"]}}"#,
                r#"{"api":{"schemas":["public"  ]}}"#,
                &["public"][..],
            ),
            (
                r#"{"api":{"schemas":["kizunasync","kizunasync","public"]}}"#,
                r#"{"api":{"schemas":["public"]}}"#,
                &["public"][..],
            ),
            (
                r#"{"api":{"schemas":["kizunasync","public","kizunasync"]}}"#,
                r#"{"api":{"schemas":["public"]}}"#,
                &["public"][..],
            ),
            (
                r#"{"api":{"schemas":["public","other","kizunasync"]}}"#,
                r#"{"api":{"schemas":["public","other"]}}"#,
                &["public", "other"][..],
            ),
        ] {
            assert_removed(json(), body, expected, names);
        }
    }

    #[test]
    fn removal_keeps_jsonc_comments_trailing_commas_and_unrelated_values() {
        let body = r#"{"api":{"port":54321,"schemas":["public", /* keep kizunasync, */ "kizunasync", "kizunasync", /* both */],"extra":["kizunasync"]}}"#;
        let expected = r#"{"api":{"port":54321,"schemas":["public" /* keep kizunasync, */  , /* both */],"extra":["kizunasync"]}}"#;
        assert_removed(jsonc(), body, expected, &["public"]);
    }
}
