//! What one `init` run provisions, decided once for both transports.
//!
//! The local path introspects over a Postgres connection and the
//! `--project-ref` path over the Management API's SQL endpoint, but the
//! questions, the inference, and the resulting contracts are the same, so they
//! are asked here and nowhere else.

use std::collections::HashSet;

use crate::catalog::proposals_from_catalog;
use crate::commands::table_checks::{
    keyed_choice, note_unavailable, refuse_rls_disabled, refuse_unkeyed, rekeyed_proposals,
    review_proposal_keys, warn_proposals,
};
use crate::commands::{OK, UNUSABLE};
use crate::config::{KizunaSyncConfig, ProjectSettings};
use crate::config_sql::config_from_proposals;
use crate::docs;
use crate::pack::PackFile;
use crate::prompts::{PromptError, Prompter, WizardMode};
use crate::proposals::{SchemaCatalog, TableProposal, proposals_from_rows};
use crate::provision::LedgerRow;
use crate::ui::Ui;
use crate::verify::{Expectation, ExpectedTable};
use crate::wizard::{Ladder, Reached, Step, table_choice};

use super::{InitFlags, STEP_BACK, Written, cancel_or_stop_after};

/// Everything a run decided: the tables to provision, the settings to write,
/// what to do when pg_cron turns out to be absent, and the tables whose
/// recorded key the run moves, which the migration re-keys.
pub(crate) struct Decided {
    pub(crate) proposals: Vec<TableProposal>,
    pub(crate) settings: Option<ProjectSettings>,
    pub(crate) allow_no_cron: bool,
    pub(crate) rekeyed: Vec<String>,
}

impl Decided {
    /// What the database must hold once this run applied: the pack files in
    /// `pack_files` under their hashes (`None` when there is no hash to hold
    /// the ledger to) and every decided table as `_config` records it.
    pub(crate) fn expectation(&self, pack_files: Option<Vec<PackFile>>) -> Expectation {
        let config = config_from_proposals(&self.proposals, None);

        Expectation {
            pack_files,
            tables: config
                .tables
                .iter()
                .map(|(table, table_config)| ExpectedTable::of(table, table_config))
                .collect(),
            removed: Vec::new(),
        }
    }
}

/// The live reads the wizard needs, whichever transport answers them: the
/// catalog, and the synced-table contract the project already records.
pub(crate) struct Introspection<'a> {
    pub(crate) introspect: &'a dyn Fn(&str) -> crate::error::Result<SchemaCatalog>,
    pub(crate) recorded: &'a KizunaSyncConfig,
}

/// The synced-table contract the project records: nothing while its
/// provision ledger is empty, since a database the pack was never installed
/// into has no `kizunasync._config` to read.
///
/// # Errors
/// Returns what `read` returns for a project whose ledger has rows.
pub(crate) fn recorded_contract(
    ledger: &[LedgerRow],
    read: impl FnOnce() -> crate::error::Result<KizunaSyncConfig>,
) -> crate::error::Result<KizunaSyncConfig> {
    if ledger.is_empty() {
        return Ok(KizunaSyncConfig::default());
    }

    read()
}

/// The flag path: the RLS policies `catalog` read propose the tables, each
/// keyed as `catalog` holds it, answered with the contract `recorded` holds
/// for a table it already has, the per-table flags answer their contract,
/// and the settings flags declare whatever they name.
pub(crate) fn decide_from_flags(
    flags: &InitFlags,
    catalog: &SchemaCatalog,
    recorded: &KizunaSyncConfig,
) -> Decided {
    let proposals = proposals_from_rows(&catalog.policies)
        .into_iter()
        .map(|proposal| {
            flags
                .options
                .apply(proposal.keyed_from(catalog).recorded_in(recorded))
        })
        .collect();

    Decided {
        proposals,
        settings: declared_settings(flags),
        allow_no_cron: flags.allow_no_cron,
        rekeyed: Vec::new(),
    }
}

/// The settings a run declared through flags alone. `None` keeps the
/// `_settings` statement out of the migration entirely.
pub(crate) fn declared_settings(flags: &InitFlags) -> Option<ProjectSettings> {
    let declared = flags.settings.declared();

    declared.is_any_set().then_some(declared)
}

/// The wizard over one catalog: the table list, then the [`Ladder`] steps up
/// to the plan confirmation. It outlives that question, so Backspace on it
/// reopens the step before with every answer kept.
pub(crate) struct InteractiveDecision<'a> {
    flags: &'a InitFlags,
    catalog: SchemaCatalog,
    /// The contract the project already records, which a moved key is
    /// checked against.
    recorded: KizunaSyncConfig,
    /// Every table the schema offers, as the catalog proposes it.
    offered: Vec<TableProposal>,
    /// The tables the list kept, with the per-table flags applied.
    chosen: Vec<TableProposal>,
    ladder: Ladder,
    /// What the run applied before the walk opened, which a stop names.
    written: Written,
}

impl<'a> InteractiveDecision<'a> {
    /// Read the catalog and open the walk on the table list.
    ///
    /// There is no schema question: the pack addresses `public.<table>` in
    /// every trigger and RPC, so `--schema` is the only way to name one and it
    /// accepts nothing else.
    ///
    /// `written` is what the run applied before this walk, which every stop
    /// in it names.
    ///
    /// # Errors
    /// Returns the exit code the command should stop with: `0` when the schema
    /// holds no table, `2` when the catalog cannot be read or the step cannot
    /// be drawn.
    pub(crate) fn open(
        flags: &'a InitFlags,
        introspection: &Introspection<'_>,
        written: Written,
        prompter: &mut dyn Prompter,
        ui: &mut Ui,
    ) -> Result<Self, i32> {
        let catalog = read_catalog(&flags.schema, introspection, prompter, ui)?;
        let offered: Vec<TableProposal> = proposals_from_catalog(&catalog)
            .into_iter()
            .map(|proposal| proposal.recorded_in(introspection.recorded))
            .collect();
        if offered.is_empty() {
            ui.warn(&format!(
                "  no tables found in schema \"{}\", nothing to configure.",
                flags.schema
            ));

            return Err(OK);
        }

        if let Err(error) = prompter.phase(docs::TABLES_PHASE) {
            return Err(cancel_or_stop_after(prompter, &error, written, ui));
        }

        Ok(Self {
            flags,
            catalog,
            recorded: introspection.recorded.clone(),
            offered,
            chosen: Vec::new(),
            ladder: Ladder::new(&flags.settings.declared(), Some(flags.allow_no_cron)),
            written,
        })
    }

    /// Walk from the current step to the plan confirmation: the table list,
    /// recommended vs customize, and on customize the per-table ladder, the
    /// server sections, and the pg_cron policy.
    ///
    /// # Errors
    /// Returns the exit code the command should stop with: `0` when the user
    /// cancelled or selected nothing, `2` when a question could not be asked,
    /// and [`STEP_BACK`] for Backspace on the table list.
    pub(crate) fn decide(
        &mut self,
        prompter: &mut dyn Prompter,
        ui: &mut Ui,
    ) -> Result<Decided, i32> {
        loop {
            if self.ladder.step() == Step::Tables {
                self.choose_tables(prompter, ui)?;
            }
            match self.ladder.walk(prompter, &self.chosen, &self.catalog) {
                Ok(Reached::Tables) => {}
                Ok(Reached::Confirm) => {
                    let mut decided = self.decided();
                    let reviewed = match review_proposal_keys(&decided.proposals, ui) {
                        Some(code) => Err(code),
                        None => rekeyed_proposals(&decided.proposals, &self.recorded, ui),
                    };
                    match reviewed {
                        Ok(rekeyed) => decided.rekeyed = rekeyed,
                        Err(code) => {
                            let _ = prompter.outro_cancel(self.written.outro());

                            return Err(code);
                        }
                    }
                    warn_proposals(&decided.proposals, &self.catalog.guards, ui);

                    return Ok(decided);
                }
                Err(error) => return Err(cancel_or_stop_after(prompter, &error, self.written, ui)),
            }
        }
    }

    /// Backspace on the plan confirmation: the step before it reopens on its
    /// last answer at the next [`Self::decide`].
    pub(crate) fn reopen_before_confirm(&mut self) {
        self.ladder.back();
    }

    fn choose_tables(&mut self, prompter: &mut dyn Prompter, ui: &mut Ui) -> Result<(), i32> {
        let choices: Vec<_> = self
            .offered
            .iter()
            .map(|proposal| {
                let checked = self.ladder.is_checked(&proposal.table, true);

                keyed_choice(table_choice(proposal, checked), &self.catalog)
            })
            .collect();
        note_unavailable(&choices, &self.catalog, prompter);
        let chosen = match prompter.select_tables(&choices) {
            Ok(chosen) => chosen,
            Err(PromptError::Back) => {
                self.ladder.back();

                return Err(STEP_BACK);
            }
            Err(error) => return Err(cancel_or_stop_after(prompter, &error, self.written, ui)),
        };
        let keep: HashSet<&str> = chosen.iter().map(String::as_str).collect();
        let proposals: Vec<TableProposal> = self
            .offered
            .iter()
            .filter(|proposal| keep.contains(proposal.table.as_str()))
            .cloned()
            .map(|proposal| self.flags.options.apply(proposal))
            .collect();
        if proposals.is_empty() {
            let _ = prompter.outro_cancel("No tables selected.");
            ui.log(self.written.no_tables());

            return Err(OK);
        }

        let tables = || proposals.iter().map(|proposal| proposal.table.as_str());
        if let Some(code) = refuse_unkeyed(tables(), &self.catalog, ui).or_else(|| {
            refuse_rls_disabled(
                tables(),
                &self.catalog.rls_disabled,
                self.flags.allow_no_rls,
                ui,
            )
        }) {
            let _ = prompter.outro_cancel(self.written.outro());

            return Err(code);
        }

        self.chosen = proposals;
        self.ladder.choose_tables(chosen);

        Ok(())
    }

    /// Recommended leaves every server knob to the flags; customize answered
    /// them, the pg_cron policy included.
    fn decided(&self) -> Decided {
        let (settings, allow_no_cron) = if self.ladder.mode() == WizardMode::Customize {
            (
                Some(self.ladder.settings().clone()),
                self.ladder
                    .cron_policy()
                    .unwrap_or(self.flags.allow_no_cron),
            )
        } else {
            (declared_settings(self.flags), self.flags.allow_no_cron)
        };

        Decided {
            proposals: self.ladder.proposals(&self.chosen),
            settings,
            allow_no_cron,
            rekeyed: Vec::new(),
        }
    }
}

/// The schema's tables, columns, and policies, read behind the spinner the
/// wizard shows for the one step that is not instant.
fn read_catalog(
    schema: &str,
    introspection: &Introspection<'_>,
    prompter: &mut dyn Prompter,
    ui: &mut Ui,
) -> Result<SchemaCatalog, i32> {
    prompter.start_spin("Reading tables and RLS…");
    match (introspection.introspect)(schema) {
        Ok(catalog) => {
            prompter.stop_spin("Catalog ready");

            Ok(catalog)
        }
        Err(cause) => {
            prompter.stop_spin("Introspection failed");
            ui.error(&format!("  introspection failed:\n    {cause}"));

            Err(UNUSABLE)
        }
    }
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use proptest::prelude::*;

    use super::*;
    use crate::commands::sync::TableOptions;
    use crate::config::{BucketSpec, TableConfig};
    use crate::config_sql::ResolvedTableConfig;
    use crate::proposals::{ConflictMode, PolicyRow, SyncMode};

    fn flags_with(options: TableOptions) -> InitFlags {
        InitFlags {
            dry_run: false,
            yes: true,
            local_only: false,
            schema: "public".to_owned(),
            project_ref: None,
            db_url: None,
            access_token: None,
            options,
            settings: crate::commands::sync::SettingsOptions::default(),
            allow_no_cron: false,
            allow_no_rls: false,
        }
    }

    fn catalog(qual: &str) -> SchemaCatalog {
        SchemaCatalog {
            tables: vec!["todos".to_owned()],
            policies: vec![PolicyRow {
                table: "todos".to_owned(),
                qual: qual.to_owned(),
            }],
            ..Default::default()
        }
        .keyed_by_uuid_id()
    }

    fn recorded_table(config: TableConfig) -> KizunaSyncConfig {
        KizunaSyncConfig {
            tables: std::collections::BTreeMap::from([("todos".to_owned(), config)]),
            settings: None,
        }
    }

    /// Any contract `_config` can hold for the table: its bucket none, the
    /// column the policy names as its owner, or another one.
    fn recorded_contracts() -> impl Strategy<Value = TableConfig> {
        (
            prop::sample::select(vec!["pull-only", "read-write"]),
            prop::sample::select(vec![None, Some("user_id"), Some("team_id")]),
            prop::sample::select(vec!["arrival", "hlc"]),
            any::<(bool, bool)>(),
            prop::option::of(Just("deleted_at".to_owned())),
            1_i64..4,
            prop::option::of(1_i64..30),
        )
            .prop_map(
                |(sync, bucket, conflict, switches, soft_delete, version, ttl)| TableConfig {
                    sync: sync.to_owned(),
                    bucket: bucket.map(|column| BucketSpec {
                        column: column.to_owned(),
                    }),
                    conflict: Some(conflict.to_owned()),
                    conflict_journal: Some(switches.0),
                    soft_delete,
                    register_clients: Some(switches.1),
                    min_schema_version: version,
                    tombstone_ttl_days: ttl,
                    key_columns: vec!["id".to_owned()],
                },
            )
    }

    /// Any set of per-table flags, none among them.
    fn per_table_flags() -> impl Strategy<Value = TableOptions> {
        (
            prop::option::of(prop::sample::select(vec![
                SyncMode::PullOnly,
                SyncMode::ReadWrite,
            ])),
            prop::option::of(prop::sample::select(vec!["user_id", "team_id"])),
            prop::option::of(prop::sample::select(vec![
                ConflictMode::Arrival,
                ConflictMode::Hlc,
            ])),
            any::<bool>(),
            prop::option::of(any::<bool>()),
            prop::option::of(1_i64..6),
            prop::option::of(1_i64..30),
            prop::option::of(Just("gone_at".to_owned())),
        )
            .prop_map(
                |(sync, bucket, conflict, journal, clients, version, ttl, soft_delete)| {
                    TableOptions {
                        sync,
                        bucket_column: bucket.map(ToOwned::to_owned),
                        conflict,
                        conflict_journal: journal,
                        register_clients: clients,
                        min_schema_version: version,
                        tombstone_ttl_days: ttl,
                        soft_delete,
                    }
                },
            )
    }

    /// `live` with the options a flag names replaced.
    fn expected_after(live: &TableConfig, options: &TableOptions) -> TableConfig {
        let mut expected = live.clone();
        if let Some(mode) = options.sync {
            mode.as_str().clone_into(&mut expected.sync);
        }
        if let Some(column) = options.bucket_column.clone() {
            expected.bucket = Some(BucketSpec { column });
        }
        if let Some(mode) = options.conflict {
            expected.conflict = Some(mode.as_str().to_owned());
        }
        expected.conflict_journal = Some(options.conflict_journal || live.conflict_journal());
        expected.register_clients = options.register_clients.or(live.register_clients);
        expected.min_schema_version = options
            .min_schema_version
            .unwrap_or(live.min_schema_version);
        expected.tombstone_ttl_days = options.tombstone_ttl_days.or(live.tombstone_ttl_days);
        expected.soft_delete = options.soft_delete.clone().or(expected.soft_delete);

        expected
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(256))]

        #[test]
        fn a_re_run_changes_only_what_a_flag_names(
            live in recorded_contracts(),
            options in per_table_flags(),
        ) {
            let decided = decide_from_flags(
                &flags_with(options.clone()),
                &catalog("(auth.uid() = user_id)"),
                &recorded_table(live.clone()),
            );
            let resolved = ResolvedTableConfig::from_proposal(&decided.proposals[0]).as_table_config();
            let expected = expected_after(&live, &options);

            prop_assert_eq!(&resolved.sync, &expected.sync);
            prop_assert_eq!(resolved.bucket_column(), expected.bucket_column());
            prop_assert_eq!(resolved.conflict(), expected.conflict());
            prop_assert_eq!(resolved.conflict_journal(), expected.conflict_journal());
            prop_assert_eq!(resolved.register_clients(), expected.register_clients());
            prop_assert_eq!(resolved.min_schema_version, expected.min_schema_version);
            prop_assert_eq!(resolved.tombstone_ttl_days, expected.tombstone_ttl_days);
            prop_assert_eq!(&resolved.soft_delete, &expected.soft_delete);
        }
    }

    #[test]
    fn an_answer_that_takes_the_bucket_column_away_is_refused_with_both_commands() {
        let recorded = recorded_table(TableConfig {
            sync: "read-write".to_owned(),
            bucket: Some(BucketSpec {
                column: "user_id".to_owned(),
            }),
            conflict: None,
            conflict_journal: None,
            soft_delete: None,
            register_clients: None,
            min_schema_version: 1,
            tombstone_ttl_days: None,
            key_columns: vec!["id".to_owned()],
        });
        let unbucketed = proposals_from_catalog(&catalog("true"));
        let (mut ui, capture) = Ui::capture();

        let refused =
            crate::commands::table_checks::rekeyed_proposals(&unbucketed, &recorded, &mut ui);

        assert_eq!(refused.err(), Some(crate::commands::UNUSABLE));
        assert!(
            capture.stderr().contains(
                "refusing to take the bucket column user_id from todos: every label its changelog carries names it. Run `kizunasync sync --remove todos`, then `kizunasync sync --add todos --min-schema-version 2`, which records its rows again."
            ),
            "{}",
            capture.stderr()
        );
    }
}
