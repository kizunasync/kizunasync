//! Migration classification and file-ledger planning against independent oracles.

use kizunasync_cli::lint::{self, Severity};
use kizunasync_cli::pack::PackFile;
use kizunasync_cli::provision::{
    Drift, DriftReason, LedgerRow, PACK_FILE_KIND, Plan, PlanFile, hash_pack_file, plan_provision,
};
use proptest::prelude::*;

proptest! {
    #![proptest_config(ProptestConfig::with_cases(24))]

    #[test]
    fn reused_table_patterns_match_classifying_each_statement(
        suffix in "[a-z]{1,6}", meta in prop::sample::select(vec!["+", ".", "*", "?", "|", "$", "["]),
        semis in 2usize..5
    ) {
        let table = format!("tbl{suffix}");
        let archive = format!("{table}_archive");
        let quoted = format!("q{meta}{suffix}");
        let tables = [
            table.clone(),
            table.clone(),
            archive.clone(),
            quoted.clone(),
            "a-a".to_owned(),
            "x-y".to_owned(),
            "-t".to_owned(),
            "prova_è".to_owned(),
            "İstanbul".to_owned(),
            "drop".to_owned(),
            "TODOS".to_owned(),
            "TOD".to_owned(),
        ];
        let gap = ";".repeat(semis);
        let sql = format!(
            "ALTER TABLE PUBLIC.{} ADD COLUMN a int{gap}\
             alter table {archive} drop a{gap}\
             alter table \"{quoted}\" add b int{gap}\
             alter table a-a drop column n{gap}\
             alter table x-y add column z text{gap}\
             alter table -t drop column n{gap}\
             alter table prova_è drop column n{gap}\
             alter table İstanbul rename to other{gap}\
             drop table drop{gap}\
             alter table TODOS add column a text{gap}\
             alter table TOD add column b text{gap}\
             alter table {table}inside drop column n{gap}\
             alter table \"a-a\" drop column n{gap}\
             drop table {table}, TODOS{gap}\
             select * from {table}{gap}\
             -- drop table {table}\n\
             select 'drop table {table}'{gap}\
             alter table {table} add column note text;",
            table.to_uppercase()
        );
        let mut linear = Vec::new();
        for statement in lint::normalize_sql(&sql).split(';').map(str::trim).filter(|s| !s.is_empty()) {
            for name in &tables {
                if let Some(hit) = lint::classify_statement(statement, name)? {
                    linear.push(hit);
                }
            }
        }
        let reused = lint::classify_sql(&sql, &tables)?;
        prop_assert_eq!(&reused, &linear);
        prop_assert_eq!(
            reused.iter().map(|hit| hit.table.as_str()).collect::<Vec<_>>(),
            vec![
                table.as_str(),
                table.as_str(),
                archive.as_str(),
                "drop",
                quoted.as_str(),
                "a-a",
                "drop",
                "x-y",
                "drop",
                "prova_è",
                "drop",
                "İstanbul",
                "drop",
                "TODOS",
                "TOD",
                "drop",
                "a-a",
                "drop",
                table.as_str(),
                table.as_str(),
                "drop",
                "TODOS",
                table.as_str(),
                table.as_str(),
                "drop",
                table.as_str(),
                table.as_str(),
            ]
        );
    }

    #[test]
    fn a_default_cannot_mask_a_breaking_sibling(suffix in "[a-z]{1,6}", column in "col[a-z]{1,6}") {
        let table = format!("tbl{suffix}");
        for word in ["", "column "] {
            let bare = format!("add {word}{column}a int not null");
            let defaulted = format!("add {word}{column}b int not null default 0");
            let sql = [format!("add {word}{column} text"), format!("drop {word}{column}"),
                format!("{bare}, {defaulted}"), format!("{defaulted}, {bare}")]
                .map(|action| format!("alter table {table} {action}")).join(";");
            let hits = lint::classify_sql(&sql, std::slice::from_ref(&table))?;
            let breaking = ("add-column-not-null-no-default", Severity::Breaking);
            prop_assert_eq!(hits.iter().map(|h| (h.rule, h.severity)).collect::<Vec<_>>(),
                vec![("add-column", Severity::Additive), ("drop-column", Severity::Breaking), breaking, breaking]);
        }
    }

    #[test]
    fn only_file_rows_count_and_drift_is_in_file_order(
        input in prop::collection::vec(("[ -~]{0,16}", 0u8..3), 1..=6)
    ) {
        let mut pack = Vec::new();
        let mut files = Vec::new();
        let mut objects = Vec::new();
        let mut recorded = Vec::new();
        let mut partial = Vec::new();
        let mut offending = Vec::new();
        for (index, (sql, fate)) in input.into_iter().enumerate() {
            let name = format!("{index}.sql");
            let hash = hash_pack_file(&sql);
            pack.push(PackFile { name: name.clone(), sql: sql.clone() });
            files.push(PlanFile { name: name.clone(), sql, content_hash: hash.clone() });
            let row = LedgerRow {object_kind: PACK_FILE_KIND.into(), object_name: name.clone(),
                content_hash: hash, pack_version: "1".into()};
            objects.push(LedgerRow {object_kind: "function".into(), ..row.clone()});
            recorded.push(row.clone());
            match fate {
                0 => partial.push(row),
                1 => {
                    partial.push(LedgerRow {content_hash: "stale".into(), ..row});
                    offending.push(Drift {name, reason: DriftReason::HashMismatch, recorded_hash: Some("stale".into())});
                }
                _ => offending.push(Drift {name, reason: DriftReason::NotRecorded, recorded_hash: None}),
            }
        }
        pack.reverse();
        prop_assert_eq!(plan_provision(&pack, &[]), Plan::Apply {files: files.clone()});
        let unversioned = Plan::ProvisionedUnversioned {files:files.clone(), recorded_objects:objects.len()};
        prop_assert_eq!(plan_provision(&pack, &objects), unversioned.clone());
        recorded.extend_from_slice(&objects);
        let current = Plan::UpToDate {files:files.clone()};
        prop_assert_eq!(plan_provision(&pack, &recorded), current.clone());
        let expected = if partial.is_empty() {unversioned} else if offending.is_empty() {current}
            else {Plan::Drift {files, offending}};
        partial.extend(objects);
        prop_assert_eq!(plan_provision(&pack, &partial), expected);
    }
}

proptest! {
    #[test]
    fn ledger_preserves_quoted_names_and_rejects_invalid_signature_characters(
        left in "[a-z]{1,10}", right in "[a-z]{1,10}", bad in prop::sample::select(vec![';', '$', '-', '/', '\''])
    ) {
        use kizunasync_cli::ledger::{ObjectKind, ProvisionRow, drop_for_row};
        let mut row = ProvisionRow {
            object_kind: ObjectKind::Config,
            object_name: format!("public.{left}'{right}"),
            object_args: None,
        };
        let rendered = drop_for_row(&row).map_err(|warning| TestCaseError::fail(warning.reason))?;
        prop_assert_eq!(rendered.sql, format!("delete from kizunasync._config where table_name = '{left}''{right}';"));
        row.object_kind = ObjectKind::Function;
        row.object_name = format!("public.{left}\"{right}");
        row.object_args = Some("text".into());
        let rendered = drop_for_row(&row).map_err(|warning| TestCaseError::fail(warning.reason))?;
        prop_assert_eq!(rendered.sql, format!("drop function if exists \"public\".\"{left}\"\"{right}\"(text) cascade;"));
        row.object_args = Some(format!("{left}{bad}{right}"));
        prop_assert!(drop_for_row(&row).is_err());
    }
}

fn kind_rank(kind: &str) -> usize {
    match kind {
        "trigger" => 0,
        "policy" => 1,
        "cron" => 2,
        "function" => 3,
        "role" => 4,
        "config" => 5,
        "pack-file" => 6,
        _ => 7,
    }
}

fn quote_ident(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

fn quote_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

/// The text the quoted run opening at `start` decodes to, a doubled quote
/// being one quote, and the index after its closing quote.
fn read_quoted(chars: &[char], start: usize) -> (String, usize) {
    let quote = chars.get(start).copied();
    let mut value = String::new();
    let mut i = start + 1;
    while let Some(&c) = chars.get(i) {
        if Some(c) == quote {
            if chars.get(i + 1).copied() != quote {
                return (value, i + 1);
            }
            i += 1;
        }
        value.push(c);
        i += 1;
    }
    (value, i)
}

struct DollarQuoted {
    tag: String,
    body: String,
    end: usize,
}

/// The dollar-quoted string opening at `start`, `None` when no tag opens there.
fn read_dollar(chars: &[char], start: usize) -> Option<DollarQuoted> {
    let mut i = start + 1;
    while chars
        .get(i)
        .is_some_and(|c| c.is_ascii_alphanumeric() || *c == '_')
    {
        i += 1;
    }
    if chars.get(i) != Some(&'$') {
        return None;
    }
    let tag = chars.get(start..=i)?;
    let body_start = i + 1;
    let rest = chars.get(body_start..)?;
    let length = rest.windows(tag.len()).position(|window| window == tag)?;

    Some(DollarQuoted {
        tag: tag.iter().collect(),
        body: rest.iter().take(length).collect(),
        end: body_start + length + tag.len(),
    })
}

/// `sql` with every quoted identifier, literal, and dollar-quoted body as `Q`.
fn skip_quoted(sql: &str) -> String {
    let chars: Vec<char> = sql.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while let Some(&c) = chars.get(i) {
        let end = match c {
            '"' | '\'' => Some(read_quoted(&chars, i).1),
            '$' => read_dollar(&chars, i).map(|quoted| quoted.end),
            _ => None,
        };
        out.push(if end.is_some() { 'Q' } else { c });
        i = end.unwrap_or(i + 1);
    }
    out
}

/// Whether a statement can be written from a row of `kind` named by `parts`.
fn renders(kind: &str, parts: &[String]) -> bool {
    let name = parts.join(".");
    match kind {
        "function" | "config" => parts.len() >= 2,
        "trigger" | "policy" => parts.len() >= 3,
        "role" => name.starts_with("kizunasync") && !name.contains('$'),
        "cron" => !name.contains('$'),
        "pack-file" => true,
        _ => false,
    }
}

/// The quoted text that names the object of a row in its statement.
fn quoted_name(kind: &str, parts: &[String]) -> String {
    let after = |skipped: usize| {
        parts
            .iter()
            .skip(skipped)
            .cloned()
            .collect::<Vec<_>>()
            .join(".")
    };
    let part = |index: usize| parts.get(index).map_or("", String::as_str);
    let last = parts.len().saturating_sub(1);
    match kind {
        "function" => format!("{}.{}", quote_ident(part(0)), quote_ident(&after(1))),
        "trigger" => format!(
            "{} on {}.{}",
            quote_ident(part(last)),
            quote_ident(part(0)),
            quote_ident(&parts.get(1..last).unwrap_or_default().join("."))
        ),
        "policy" => format!(
            "{} on {}.{}",
            quote_ident(&after(2)),
            quote_ident(part(0)),
            quote_ident(part(1))
        ),
        "config" => quote_literal(&after(1)),
        "role" => quote_ident(&after(0)),
        _ => quote_literal(&after(0)),
    }
}

/// Whether `sql`, its quoted text skipped, lists a second target.
fn has_a_second_target(stripped: &str) -> bool {
    let mut depth = 0_i32;
    for c in stripped.chars() {
        match c {
            '(' => depth += 1,
            ')' => depth -= 1,
            ',' if depth == 0 => return true,
            _ => {}
        }
    }
    false
}

/// A ledger row as the test states it: its kind, its dotted name in parts, and
/// the signature a function row carries.
type RowSpec = (&'static str, Vec<String>, &'static str);

/// One row of every order the plan has to keep, two functions among them.
fn a_small_ledger() -> Vec<RowSpec> {
    let row = |kind: &'static str, name: &str| -> RowSpec {
        (
            kind,
            name.split('.').map(ToOwned::to_owned).collect(),
            "text",
        )
    };
    vec![
        row("pack-file", "0001_kizuna_init.sql"),
        row("function", "kizunasync.pull"),
        row("function", "kizunasync.push"),
        row("trigger", "public.todos.kizunasync_track_change"),
        row("config", "public.todos"),
    ]
}

/// Up to 20 rows whose names are distinct, each part ending in its position.
fn random_ledger() -> impl Strategy<Value = Vec<RowSpec>> {
    let part = prop::collection::vec(
        prop::sample::select(vec!["a", "b", "c", "\"", "'", " ", "$", ";"]),
        1..=3,
    );
    let row = (
        prop::sample::select(vec![
            "trigger",
            "policy",
            "cron",
            "function",
            "role",
            "config",
            "pack-file",
            "gremlin",
        ]),
        prop::collection::vec(part, 1..=4),
        prop::sample::select(vec![
            "text",
            "p_x text, numeric(10,2)",
            "text[]",
            "p_now timestamptz",
        ]),
        any::<bool>(),
    );

    prop::collection::vec(row, 0..=20).prop_map(|rows| {
        rows.into_iter()
            .enumerate()
            .map(|(index, (kind, parts, args, pack_role))| {
                let mut names: Vec<String> = parts
                    .iter()
                    .enumerate()
                    .map(|(position, fragments)| {
                        format!("{}#{index}#{position}#", fragments.concat())
                    })
                    .collect();
                if kind == "role"
                    && pack_role
                    && let Some(first) = names.first_mut()
                {
                    first.insert_str(0, "kizunasync_");
                }
                (kind, names, args)
            })
            .collect()
    })
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn a_drop_plan_covers_each_row_once_in_reverse_dependency_order(
        rows in prop_oneof![Just(a_small_ledger()).prop_shuffle(), random_ledger()]
    ) {
        use kizunasync_cli::ledger::{ObjectKind, ProvisionRow, build_drop_plan};

        let ledger: Vec<ProvisionRow> = rows
            .iter()
            .map(|(kind, parts, args)| ProvisionRow {
                object_kind: ObjectKind::parse(kind),
                object_name: parts.join("."),
                object_args: (*kind == "function").then(|| (*args).to_owned()),
            })
            .collect();
        let plan = build_drop_plan(&ledger);

        let mut planned: Vec<String> = plan
            .statements
            .iter()
            .map(|statement| format!("{:?}", statement.row))
            .chain(plan.warnings.iter().map(|warning| format!("{:?}", warning.row)))
            .collect();
        let mut recorded: Vec<String> = ledger.iter().map(|row| format!("{row:?}")).collect();
        planned.sort();
        recorded.sort();
        prop_assert_eq!(planned, recorded);
        let renderable = rows.iter().filter(|(kind, parts, _)| renders(kind, parts)).count();
        prop_assert_eq!(plan.statements.len(), renderable, "{:?}", plan.warnings);

        let mut last_rank = 0;
        let mut last_index = ledger.len();
        for statement in &plan.statements {
            let found = ledger.iter().position(|row| row == &statement.row);
            let Some(index) = found else {
                return Err(TestCaseError::fail("a statement names no ledger row"));
            };
            let rank = kind_rank(statement.row.object_kind.as_str());
            prop_assert!(rank >= last_rank, "{}", statement.sql);
            if rank == last_rank {
                prop_assert!(index < last_index, "the oldest of a kind drops first");
            }
            last_rank = rank;
            last_index = index;

            for (position, (kind, parts, _)) in rows.iter().enumerate() {
                if renders(kind, parts) {
                    prop_assert_eq!(
                        statement.sql.contains(&quoted_name(kind, parts)),
                        position == index,
                        "{}",
                        statement.sql
                    );
                }
            }
            let stripped = skip_quoted(&statement.sql).to_ascii_lowercase();
            let verbs = stripped
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .filter(|word| matches!(*word, "drop" | "delete" | "do"))
                .count();
            prop_assert_eq!(verbs, 1, "{}", statement.sql);
            prop_assert!(!has_a_second_target(&stripped), "two targets: {}", statement.sql);
        }
    }
}

fn closes_before_the_last(args: &str) -> bool {
    let wrapped = format!("({args})");
    let chars: Vec<char> = wrapped.chars().collect();
    let mut depth = 0_i32;
    let mut quoted = false;
    for (index, c) in chars.iter().enumerate() {
        match c {
            '"' => quoted = !quoted,
            '(' if !quoted => depth += 1,
            ')' if !quoted => {
                depth -= 1;
                if depth < 0 {
                    return true;
                }
                if depth == 0 && index + 1 != chars.len() {
                    return true;
                }
            }
            _ => {}
        }
    }
    depth != 0 || quoted
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    #[test]
    fn a_signature_stays_one_argument_list(
        signature in prop_oneof![
            Just("text), public.notify(text".to_owned()),
            "[a, .\"()\\[\\] ]{0,30}",
        ]
    ) {
        use kizunasync_cli::ledger::{ObjectKind, ProvisionRow, drop_for_row};

        let row = ProvisionRow {
            object_kind: ObjectKind::Function,
            object_name: "kizunasync.f".to_owned(),
            object_args: Some(signature.clone()),
        };
        if drop_for_row(&row).is_ok() {
            prop_assert!(!closes_before_the_last(&signature), "{signature}");
        }
    }
}

#[test]
fn every_pack_signature_is_accepted() -> kizunasync_cli::error::Result<()> {
    use kizunasync_cli::ledger::{ObjectKind, ProvisionRow, drop_for_row};
    use kizunasync_cli::pack::read_pack_files;

    let pack_dir =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/supabase-pack");
    let mut accepted = 0_usize;
    for file in read_pack_files(&pack_dir)? {
        for line in file.sql.lines() {
            let trimmed = line.trim();
            let Some(rest) = trimmed.strip_prefix("('function', '") else {
                continue;
            };
            let name = rest.split('\'').next().unwrap_or_default();
            let object_args = if trimmed.contains(", null)") {
                None
            } else {
                Some(trimmed.rsplit('\'').nth(1).unwrap_or_default().to_owned())
            };
            let row = ProvisionRow {
                object_kind: ObjectKind::Function,
                object_name: name.to_owned(),
                object_args,
            };
            let refusal = drop_for_row(&row).err().map(|warning| warning.reason);
            assert_eq!(refusal, None, "{name}");
            accepted += 1;
        }
    }
    assert!(accepted > 0, "the pack seeds no function row");

    Ok(())
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn a_trigger_row_drops_from_the_table_it_names(
        table in prop_oneof![
            Just("a.b".to_owned()),
            Just(".a".to_owned()),
            Just("a.".to_owned()),
            Just("a..b".to_owned()),
            "[A-Za-z.\" ]{1,20}",
        ],
        trigger in prop::sample::select(vec!["kizunasync_track_change", "kizunasync_track_delete"]),
    ) {
        use kizunasync_cli::config_sql::{change_trigger_name, delete_trigger_name};
        use kizunasync_cli::ledger::{ObjectKind, ProvisionRow, drop_for_row, required_relation};

        let object_name = if trigger == "kizunasync_track_change" {
            change_trigger_name(&table)
        } else {
            delete_trigger_name(&table)
        };
        let row = ProvisionRow {
            object_kind: ObjectKind::Trigger,
            object_name,
            object_args: None,
        };
        let expected_sql = format!(
            "drop trigger if exists {} on \"public\".{};",
            quote_ident(trigger),
            quote_ident(&table)
        );
        let expected_relation = format!("\"public\".{}", quote_ident(&table));
        let statement = drop_for_row(&row).map_err(|warning| TestCaseError::fail(warning.reason))?;
        prop_assert_eq!(statement.sql, expected_sql);
        prop_assert_eq!(required_relation(&row), Some(expected_relation));
    }
}

/// `sql` as `(kind, decoded text)` tokens under the Postgres lexical rules with
/// `standard_conforming_strings` on. A dollar-quoted body is tokenised again.
fn tokenize_sql(sql: &str) -> Vec<(&'static str, String)> {
    let chars: Vec<char> = sql.chars().collect();
    let starts_comment = |i: usize| chars.get(i) == Some(&'-') && chars.get(i + 1) == Some(&'-');
    let mut tokens = Vec::new();
    let mut i = 0;
    while let Some(&c) = chars.get(i) {
        if c.is_whitespace() {
            i += 1;
        } else if starts_comment(i) {
            while chars.get(i).is_some_and(|c| *c != '\n') {
                i += 1;
            }
            tokens.push(("comment", String::new()));
        } else if c == '\'' || c == '"' {
            let (value, end) = read_quoted(&chars, i);
            tokens.push((if c == '"' { "ident" } else { "literal" }, value));
            i = end;
        } else if let Some(quoted) = read_dollar(&chars, i).filter(|_| c == '$') {
            tokens.push(("dollar", quoted.tag.clone()));
            tokens.extend(tokenize_sql(&quoted.body));
            tokens.push(("dollar", quoted.tag));
            i = quoted.end;
        } else if c == ';' {
            tokens.push(("semi", String::new()));
            i += 1;
        } else {
            let start = i;
            i += 1;
            while chars.get(i).is_some_and(|c| {
                !c.is_whitespace() && !matches!(c, '\'' | '"' | ';' | '$') && !starts_comment(i)
            }) {
                i += 1;
            }
            tokens.push(("word", chars.iter().skip(start).take(i - start).collect()));
        }
    }
    tokens
}

/// The elements of a `text[]` literal as Postgres reads them, `None` for a
/// bare `null`; `None` for a literal that is not an array.
fn array_elements(literal: &str) -> Option<Vec<Option<String>>> {
    let inner = literal.strip_prefix('{')?.strip_suffix('}')?;
    let mut elements = Vec::new();
    let mut element = String::new();
    let (mut quoted, mut was_quoted) = (false, false);
    let mut chars = inner.chars();
    let finish = |element: &mut String, was_quoted: bool| {
        let value = std::mem::take(element);
        (was_quoted || !value.eq_ignore_ascii_case("null")).then_some(value)
    };
    while let Some(c) = chars.next() {
        match c {
            '\\' => element.extend(chars.next()),
            '"' => {
                quoted = !quoted;
                was_quoted = true;
            }
            ',' if !quoted => {
                elements.push(finish(&mut element, was_quoted));
                was_quoted = false;
            }
            _ => element.push(c),
        }
    }
    elements.push(finish(&mut element, was_quoted));

    Some(elements)
}

/// The name the hostile one is rendered beside; no generated name spells it.
const PLAIN: &str = "plain_name_0";

/// Every statement the CLI writes that carries a table, column, or policy
/// name, with `name` in all three places.
fn statements_naming(name: &str, with_trigger: bool) -> Vec<String> {
    use kizunasync_cli::commands::deprovision::{
        PurgeRequest, SchemaCounts, SchemaPolicy, render_deprovision_migration,
        render_down_migration,
    };
    use kizunasync_cli::config::{BucketSpec, TableConfig};
    use kizunasync_cli::config_sql::{
        DeclaredTableConfig, ResolvedTableConfig, qualified_table, rekey_changelog_sql,
        relabel_changelog_sql, table_provision_sql, table_update_sql_for,
    };
    use kizunasync_cli::ledger::{ObjectKind, ProvisionRow, drop_for_row, required_relation};
    use kizunasync_cli::proposals::{Bucket, ConflictMode, SyncMode};
    use kizunasync_cli::sync_delta::{DeltaInput, DeltaTable, DeltaUpdate, render_sync_delta_sql};

    let columns = vec![name.to_owned(), "id".to_owned()];
    let config = TableConfig {
        sync: "read-write".to_owned(),
        bucket: Some(BucketSpec {
            column: name.to_owned(),
        }),
        conflict: Some("arrival".to_owned()),
        conflict_journal: Some(false),
        soft_delete: Some(name.to_owned()),
        register_clients: Some(false),
        min_schema_version: 1,
        tombstone_ttl_days: None,
        key_columns: columns.clone(),
    };
    let declared = DeclaredTableConfig {
        sync: Some(SyncMode::PullOnly),
        bucket_column: Some(name.to_owned()),
        soft_delete_column: Some(name.to_owned()),
        key_columns: Some(columns.clone()),
        ..DeclaredTableConfig::default()
    };
    let delta = render_sync_delta_sql(&DeltaInput {
        added: vec![DeltaTable {
            table: name.to_owned(),
            config: ResolvedTableConfig {
                sync: SyncMode::ReadWrite,
                conflict: ConflictMode::Arrival,
                conflict_journal: false,
                register_clients: false,
                min_schema_version: 1,
                tombstone_ttl_days: None,
                bucket: Some(Bucket::ByColumn(name.to_owned())),
                soft_delete: Some(name.to_owned()),
                key_columns: columns,
            },
        }],
        updated: vec![DeltaUpdate {
            table: name.to_owned(),
            declared: declared.clone(),
            relabel: true,
        }],
        removed: vec![name.to_owned()],
        ..DeltaInput::default()
    });

    let row = |object_kind: ObjectKind, object_name: String| ProvisionRow {
        object_kind,
        object_name,
        object_args: None,
    };
    let mut rows = vec![
        row(ObjectKind::Policy, format!("public.t.{name}")),
        row(ObjectKind::Config, format!("public.{name}")),
    ];
    if with_trigger {
        rows.push(row(
            ObjectKind::Trigger,
            format!("public.{name}.kizunasync_track_change"),
        ));
    }
    let purge = PurgeRequest {
        expected: "local".to_owned(),
        typed: None,
        counts: SchemaCounts {
            policies: vec![SchemaPolicy {
                table: name.to_owned(),
                name: name.to_owned(),
            }],
            ..SchemaCounts::default()
        },
    };

    let mut statements = vec![
        table_provision_sql(name, &config),
        table_update_sql_for(name, &declared).unwrap_or_default(),
        relabel_changelog_sql(name),
        rekey_changelog_sql(name),
        qualified_table(name),
        delta,
        render_down_migration(&rows, Some(&purge)),
        render_deprovision_migration(&rows, Some(&purge)),
    ];
    for ledger_row in &rows {
        statements.extend(drop_for_row(ledger_row).ok().map(|statement| statement.sql));
        statements.extend(required_relation(ledger_row));
    }
    statements
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn generated_sql_keeps_hostile_names_inside_their_quotes(
        name in prop_oneof![
            Just("a\"b".to_owned()),
            Just("a'b".to_owned()),
            Just("a;b".to_owned()),
            Just("a--b".to_owned()),
            Just("a$$b".to_owned()),
            Just("a$kizunasync$b".to_owned()),
            Just("null".to_owned()),
            Just("my.table".to_owned()),
            Just("ab\\".to_owned()),
            Just("a.".to_owned()),
            "[A-Za-z \"';\\\\\\-\\.\\$,\\{\\}é]{1,24}",
        ],
    ) {
        // A trigger row splits at its last dot, so its table takes none here.
        let with_trigger = !name.contains('.');
        let hostile = statements_naming(&name, with_trigger);
        let plain = statements_naming(PLAIN, with_trigger);
        prop_assert_eq!(hostile.len(), plain.len());

        for (sql, plain_sql) in hostile.iter().zip(&plain) {
            let tokens = tokenize_sql(sql);
            let plain_tokens = tokenize_sql(plain_sql);
            prop_assert_eq!(tokens.len(), plain_tokens.len(), "{}", sql);
            for ((kind, value), (plain_kind, plain_value)) in tokens.iter().zip(&plain_tokens) {
                prop_assert_eq!(kind, plain_kind, "{}", sql);
                if let Some(elements) = array_elements(plain_value) {
                    let expected: Vec<Option<String>> = elements
                        .into_iter()
                        .map(|element| {
                            element.map(|element| {
                                if element == PLAIN { name.clone() } else { element }
                            })
                        })
                        .collect();
                    prop_assert_eq!(array_elements(value), Some(expected), "{}", sql);
                } else if *kind != "dollar" {
                    prop_assert!(*kind != "word" || !plain_value.contains(PLAIN), "{}", sql);
                    let expected = plain_value
                        .replace(&quote_ident(PLAIN), &quote_ident(&name))
                        .replace(PLAIN, &name);
                    prop_assert_eq!(value, &expected, "{}", sql);
                }
            }
        }
    }
}
