//! Live reads over a connection string, for `init` and `sync`.
//!
//! Both commands introspect the developer's Postgres to propose synced tables,
//! and `sync` reads the synced set the project already carries. The reads go
//! through [`SchemaSource`] so tests inject fakes and production reads of one
//! database share its [`crate::pg::PgApplier`], so they share a connection
//! while they follow each other within five seconds.

use std::cell::RefCell;
use std::rc::Rc;

use crate::applier::Applier;
use crate::config::{KizunaSyncConfig, load_config_from_db};
use crate::error::Result;
use crate::migration_history::{AppliedMigration, read_applied_migrations};
use crate::pg::PgApplier;
use crate::proposals::{SchemaCatalog, introspect_catalog};
use crate::provision::{LedgerRow, read_ledger_rows};
use crate::server_facts::{ServerFacts, read_server_facts};
use crate::verify::{Expectation, read_provisioning_gaps};

pub use crate::proposals::{SchemaCatalog as Catalog, proposals_from_catalog};

/// A read that owns everything it needs, so it can run on a thread of its own
/// that the caller stops waiting for.
pub type OwnedRead<T> = Box<dyn FnOnce() -> Result<T> + Send>;

/// Everything `init` and `sync` ask of a live database.
pub trait SchemaSource {
    /// Prove the connection answers, and say which server it reached.
    ///
    /// # Errors
    /// Returns [`Error::Db`](crate::error::Error::Db) when the database is
    /// unreachable or refuses the connection, and
    /// [`Error::Boundary`](crate::error::Error::Boundary) when the facts read
    /// does not carry the columns it selected.
    fn probe(&self, url: &str) -> Result<ServerFacts>;

    /// Base tables, policies, and columns in one schema.
    ///
    /// # Errors
    /// Returns [`Error::Db`](crate::error::Error::Db) when the schema name is
    /// not a valid identifier, when a query cannot run, or when a row does not
    /// carry the columns the read expects.
    fn introspect(&self, url: &str, schema: &str) -> Result<SchemaCatalog>;

    /// The synced-table contract this project already carries.
    ///
    /// # Errors
    /// Returns [`Error::Config`](crate::error::Error::Config) when
    /// `kizunasync._config` cannot be read.
    fn read_config(&self, url: &str) -> Result<KizunaSyncConfig>;

    /// Whether `pg_cron` is installed, which decides whether the pack's three
    /// retention jobs can be scheduled at all.
    ///
    /// # Errors
    /// Returns [`Error::Db`](crate::error::Error::Db) when the catalog cannot
    /// be read.
    fn pg_cron_present(&self, url: &str) -> Result<bool>;

    /// The migrations the database's migration history records, each version
    /// with its recorded name, empty when the Supabase CLI never pushed to it.
    ///
    /// # Errors
    /// Returns [`Error::Db`](crate::error::Error::Db) when the history cannot
    /// be read, and [`Error::Boundary`](crate::error::Error::Boundary) when a
    /// row does not carry the columns the read expects.
    fn applied_migrations(&self, url: &str) -> Result<Vec<AppliedMigration>>;

    /// [`Self::applied_migrations`] as an [`OwnedRead`]. The default reads at
    /// once, on the calling thread, which suits a source that answers from
    /// memory; a source that reads over the network returns the read itself.
    fn applied_migrations_owned(&self, url: &str) -> OwnedRead<Vec<AppliedMigration>> {
        let applied = self.applied_migrations(url);

        Box::new(move || applied)
    }

    /// The provision ledger's rows, which the pack is planned against; empty
    /// when the ledger does not exist yet.
    ///
    /// # Errors
    /// Returns [`Error::Db`](crate::error::Error::Db) when the ledger cannot
    /// be read, and [`Error::Provision`](crate::error::Error::Provision) when a
    /// ledger row does not carry the columns the read expects.
    fn ledger_rows(&self, url: &str) -> Result<Vec<LedgerRow>>;

    /// The applier that writes to this database, for a re-apply of the pack.
    /// Production returns a [`PgApplier`] whose scripts each get a connection
    /// of their own; tests hand back a fake.
    fn pack_applier(&self, url: &str) -> Box<dyn Applier + '_>;

    /// What the database lacks against `expected` once a run's migrations
    /// applied ([`crate::verify::provisioning_gaps`]), empty when it holds
    /// everything.
    ///
    /// # Errors
    /// Returns the transport's own failure, or a boundary error when a row
    /// does not carry the columns the pack defines.
    fn provisioning_gaps(&self, url: &str, expected: &Expectation) -> Result<Vec<String>>;
}

/// Production reads: the reads of one database share its applier, so they
/// share a connection too.
#[derive(Default)]
pub struct PgSchemaSource {
    applier: RefCell<Option<(String, Rc<PgApplier>)>>,
}

impl PgSchemaSource {
    fn applier(&self, url: &str) -> Rc<PgApplier> {
        let mut held = self.applier.borrow_mut();
        if let Some((bound, applier)) = held.as_ref()
            && bound == url
        {
            return Rc::clone(applier);
        }

        let applier = Rc::new(PgApplier::new(url));
        *held = Some((url.to_owned(), Rc::clone(&applier)));

        applier
    }
}

impl SchemaSource for PgSchemaSource {
    fn probe(&self, url: &str) -> Result<ServerFacts> {
        read_server_facts(&*self.applier(url))
    }

    fn introspect(&self, url: &str, schema: &str) -> Result<SchemaCatalog> {
        introspect_catalog(&*self.applier(url), schema)
    }

    fn read_config(&self, url: &str) -> Result<KizunaSyncConfig> {
        load_config_from_db(&*self.applier(url) as &dyn Applier)
    }

    fn pg_cron_present(&self, url: &str) -> Result<bool> {
        crate::provision::read_pg_cron_present(&*self.applier(url))
    }

    fn applied_migrations(&self, url: &str) -> Result<Vec<AppliedMigration>> {
        read_applied_migrations(&*self.applier(url))
    }

    fn applied_migrations_owned(&self, url: &str) -> OwnedRead<Vec<AppliedMigration>> {
        let applier = PgApplier::new(url);

        Box::new(move || read_applied_migrations(&applier))
    }

    fn ledger_rows(&self, url: &str) -> Result<Vec<LedgerRow>> {
        read_ledger_rows(&*self.applier(url))
    }

    fn pack_applier(&self, url: &str) -> Box<dyn Applier + '_> {
        Box::new(PgApplier::new(url))
    }

    fn provisioning_gaps(&self, url: &str, expected: &Expectation) -> Result<Vec<String>> {
        read_provisioning_gaps(&*self.applier(url), expected)
    }
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
pub(crate) mod fake {
    use std::cell::RefCell;
    use std::collections::VecDeque;

    use super::{AppliedMigration, Applier, Expectation, KizunaSyncConfig, LedgerRow};
    use super::{Result, SchemaCatalog, SchemaSource, ServerFacts, load_config_from_db};
    use crate::applier::fake::FakeApplier;
    use crate::error::Error;
    use crate::migration_history::fake::recorded;
    use crate::proposals::{GuardRow, PolicyRow, PrimaryKey};
    use crate::row::Row;

    /// What every fake connection test answers.
    pub(crate) fn facts() -> ServerFacts {
        ServerFacts {
            version: "17.4".to_owned(),
            database: "postgres".to_owned(),
            user: "postgres".to_owned(),
        }
    }

    /// `tables`, each keyed by a uuid `id`, with an owner-keyed RLS policy on
    /// `todos`.
    pub(crate) fn catalog(tables: &[&str]) -> SchemaCatalog {
        SchemaCatalog {
            tables: tables.iter().map(|&table| table.to_owned()).collect(),
            policies: vec![PolicyRow {
                table: "todos".to_owned(),
                qual: "(auth.uid() = user_id)".to_owned(),
            }],
            ..Default::default()
        }
        .keyed_by_uuid_id()
    }

    /// A database that answers from memory. Until a builder says otherwise it
    /// answers every probe, has `pg_cron`, an empty migration history and
    /// ledger, nothing synced, and no provisioning gap.
    pub(crate) struct FakeSource {
        probe_errors: RefCell<VecDeque<String>>,
        catalog: SchemaCatalog,
        /// Answers the config read, and is the applier a re-apply of the pack
        /// is sent through unless [`Self::with_applier`] set another, so a test
        /// reads back what it was sent.
        pub(crate) config: FakeApplier,
        applier: Option<FakeApplier>,
        history: RefCell<Vec<std::result::Result<Vec<AppliedMigration>, String>>>,
        ledger: Vec<LedgerRow>,
        /// What the database lacks once a run's migrations applied.
        pub(crate) gaps: Vec<String>,
        pg_cron: bool,
    }

    impl FakeSource {
        /// A database whose schema reads as `catalog`.
        pub(crate) fn new(catalog: SchemaCatalog) -> Self {
            Self {
                probe_errors: RefCell::new(VecDeque::new()),
                catalog,
                config: FakeApplier::new(),
                applier: None,
                history: RefCell::new(vec![Ok(Vec::new())]),
                ledger: Vec::new(),
                gaps: Vec::new(),
                pg_cron: true,
            }
        }

        /// The first probes fail with `messages`, in order; every later one
        /// answers.
        pub(crate) fn failing_probes(self, messages: &[&str]) -> Self {
            let errors = messages.iter().map(|&message| message.to_owned()).collect();

            Self {
                probe_errors: RefCell::new(errors),
                ..self
            }
        }

        /// The same database, its config reads answered by `config`.
        pub(crate) fn with_config(self, config: FakeApplier) -> Self {
            Self { config, ..self }
        }

        /// The same database, a re-apply of the pack sent through `applier`
        /// instead of the one that answers its config reads.
        pub(crate) fn with_applier(self, applier: FakeApplier) -> Self {
            Self {
                applier: Some(applier),
                ..self
            }
        }

        /// The applier a re-apply of the pack is sent through.
        pub(crate) fn applier(&self) -> &FakeApplier {
            self.applier.as_ref().unwrap_or(&self.config)
        }

        /// The same database, without `pg_cron`.
        pub(crate) fn without_pg_cron(self) -> Self {
            Self {
                pg_cron: false,
                ..self
            }
        }

        /// The same database, whose provision ledger holds `ledger`.
        pub(crate) fn with_ledger(self, ledger: Vec<LedgerRow>) -> Self {
            Self { ledger, ..self }
        }

        /// The same database, whose catalog reports `tables` with row level
        /// security disabled.
        pub(crate) fn with_rls_disabled(mut self, tables: &[&str]) -> Self {
            self.catalog.rls_disabled = tables.iter().map(|&table| table.to_owned()).collect();

            self
        }

        /// The same database, whose catalog holds `guards`.
        pub(crate) fn with_guards(mut self, guards: Vec<GuardRow>) -> Self {
            self.catalog.guards = guards;

            self
        }

        /// The same database, whose catalog keys `table` by `key` instead.
        pub(crate) fn with_key(mut self, table: &str, key: Option<PrimaryKey>) -> Self {
            self.catalog.primary_keys.remove(table);
            if let Some(key) = key {
                self.catalog.primary_keys.insert(table.to_owned(), key);
            }

            self
        }

        /// The same database, its migration history recording `entries`, each
        /// written as [`recorded`] reads it.
        pub(crate) fn with_history(self, entries: &[&str]) -> Self {
            self.with_history_reads(&[Ok(entries)])
        }

        /// The same database, whose migration history answers `reads` in
        /// order, the last one repeating. An `Err` is a read that fails with
        /// that cause.
        pub(crate) fn with_history_reads(
            self,
            reads: &[std::result::Result<&[&str], &str>],
        ) -> Self {
            let reads = reads
                .iter()
                .map(|read| match read {
                    Ok(entries) => Ok(recorded(entries)),
                    Err(cause) => Err((*cause).to_owned()),
                })
                .collect();

            Self {
                history: RefCell::new(reads),
                ..self
            }
        }
    }

    impl SchemaSource for FakeSource {
        fn probe(&self, _url: &str) -> Result<ServerFacts> {
            self.probe_errors
                .borrow_mut()
                .pop_front()
                .map_or_else(|| Ok(facts()), |message| Err(Error::Db(message)))
        }

        fn introspect(&self, _url: &str, _schema: &str) -> Result<SchemaCatalog> {
            Ok(self.catalog.clone())
        }

        fn read_config(&self, _url: &str) -> Result<KizunaSyncConfig> {
            load_config_from_db(&self.config)
        }

        fn pg_cron_present(&self, _url: &str) -> Result<bool> {
            Ok(self.pg_cron)
        }

        fn applied_migrations(&self, _url: &str) -> Result<Vec<AppliedMigration>> {
            let mut history = self.history.borrow_mut();
            let read = if history.len() > 1 {
                history.remove(0)
            } else {
                history[0].clone()
            };

            read.map_err(Error::Db)
        }

        fn ledger_rows(&self, _url: &str) -> Result<Vec<LedgerRow>> {
            Ok(self.ledger.clone())
        }

        fn pack_applier(&self, _url: &str) -> Box<dyn Applier + '_> {
            Box::new(Lent(self.applier()))
        }

        fn provisioning_gaps(&self, _url: &str, _expected: &Expectation) -> Result<Vec<String>> {
            Ok(self.gaps.clone())
        }
    }

    /// The fake's applier, lent to the pack gate.
    struct Lent<'a>(&'a FakeApplier);

    impl Applier for Lent<'_> {
        fn run_query(&self, sql: &str) -> Result<Vec<Row>> {
            self.0.run_query(sql)
        }
    }
}
