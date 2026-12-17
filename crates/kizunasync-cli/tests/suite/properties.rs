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
