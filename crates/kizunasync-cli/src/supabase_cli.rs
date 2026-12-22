//! The Supabase CLI verbs this binary spawns: `db push`, `migration repair`,
//! and `login`.
//!
//! Applying migrations stays CLI-mediated: that is what keeps the project's
//! migration history and its linked-project auth working the way the Supabase CLI
//! expects, and it means no service-role key is ever needed. Every READ path goes
//! over a direct Postgres connection instead ([`crate::pg`]): the Supabase CLI
//! has no read verb to wrap.
//!
//! [`build_push_args`] and [`build_repair_args`] are pure so the argv is
//! asserted without spawning anything; [`ProcessCli`] and [`run_login`] are live
//! calls and are never on a unit test's path. Login is the official browser flow
//! that writes a PAT to the keychain; we re-read it afterwards rather than
//! parsing their stdout.

use std::fmt;
use std::io::Write as _;
use std::path::Path;
use std::process::{Command, Output, Stdio};

use tempfile::TempPath;

use crate::db::{REDACTED_DB_URL, redact_db_url, split_db_url_password};
use crate::error::{Error, Result};
use crate::pg::SUPABASE_ROOT_PEM;
use crate::target_url::{self, Target};
use crate::tls_url::{self, SSLMODE, SSLROOTCERT};

/// What a spawned Supabase CLI call returned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliResult {
    /// Whether the process exited zero.
    pub ok: bool,
    /// stderr when it failed; empty on success.
    pub stderr: String,
}

/// The binary resolved from `PATH`.
const BINARY: &str = "supabase";

const DB_URL_FLAG: &str = "--db-url";

/// The mode a child reaches a database off this machine with: the chain and the
/// host name are verified, and nothing falls back to cleartext.
const VERIFY_FULL: &str = "verify-full";

/// Why a write over `--db-url` starts no child.
const PASSWORD_NOT_SEPARABLE: &str = "the supabase CLI is not started: the password cannot be taken out of the --db-url connection string. Percent-encode it in a URL, or quote it in a key-value string.";

/// Which database `supabase db push` and `supabase migration repair` address.
///
/// `Debug` is written by hand: a `DbUrl` carries the password, so it renders
/// redacted.
#[derive(Clone, PartialEq, Eq)]
pub enum PushTarget {
    /// `--linked`: the project `supabase link` recorded.
    Linked,
    /// `--local`: the local Supabase stack.
    Local,
    /// `--db-url <url>`: the database this connection string names.
    DbUrl(String),
}

impl fmt::Debug for PushTarget {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Linked => formatter.write_str("Linked"),
            Self::Local => formatter.write_str("Local"),
            Self::DbUrl(url) => formatter
                .debug_tuple("DbUrl")
                .field(&redact_db_url(url))
                .finish(),
        }
    }
}

impl PushTarget {
    /// The Supabase CLI flags that select this database, as printed. A
    /// `DbUrl` target's password never appears here: `invocation` hands it to
    /// the child through `PGPASSWORD`, never its argv. A database off this
    /// machine takes `sslmode=verify-full`.
    #[must_use]
    pub fn flag_args(&self) -> Vec<String> {
        match self {
            Self::Linked => vec!["--linked".to_owned()],
            Self::Local => vec!["--local".to_owned()],
            Self::DbUrl(url) => vec![DB_URL_FLAG.to_owned(), child_url(url, None)],
        }
    }

    /// Whether verifying this target takes Supabase's root certificate.
    pub(crate) fn needs_supabase_root(&self) -> bool {
        matches!(self, Self::DbUrl(url) if Target::read(url).is_some_and(|target| target.is_supabase_hosted()))
    }

    /// The flag alone, for status lines and prompts: never the URL.
    #[must_use]
    pub const fn describe(&self) -> &'static str {
        match self {
            Self::Linked => "--linked",
            Self::Local => "--local",
            Self::DbUrl(_) => "--db-url",
        }
    }
}

/// The `--db-url` value for `url`: without its password, and, for a database off
/// this machine, with `sslmode=verify-full` in place of any other and `root`,
/// when given, in place of any `sslrootcert`.
fn child_url(url: &str, root: Option<&str>) -> String {
    let stripped = split_db_url_password(url).0;
    let remote = Target::read(&stripped).is_some_and(|target| !target.is_local());
    let Some(layout) = target_url::layout(&stripped).filter(|_| remote) else {
        return stripped;
    };
    let mut added = vec![(SSLMODE, VERIFY_FULL)];
    added.extend(root.map(|root| (SSLROOTCERT, root)));

    let rewritten = target_url::rewrite(
        &stripped,
        &layout,
        |param| {
            let replaced = param.key.eq_ignore_ascii_case(SSLMODE)
                || (root.is_some() && param.key.eq_ignore_ascii_case(SSLROOTCERT));

            (!replaced).then(|| stripped[param.pair.clone()].to_owned())
        },
        &added,
    );
    if !layout.is_url {
        return rewritten;
    }

    // The supabase CLI's URL parser ends the user information at a raw `/` or `?` and the URL at a raw `#`; the driver reads the escapes as the same characters.
    let (head, tail) = rewritten.split_at(layout.host_start);
    let (scheme, user) = head.split_at(head.find("://").map_or(0, |at| at + "://".len()));
    let user = user.replace('/', "%2F").replace('?', "%3F");

    format!("{scheme}{user}{tail}").replace('#', "%23")
}

/// `supabase db push <target>` applies pending migrations to `target`,
/// resolved against `workdir` so the child agrees with this run's own
/// `--workdir`/`SUPABASE_WORKDIR` resolution instead of re-walking from its
/// own cwd. A live push carries the caller's approval because the child
/// cannot prompt while its output is captured.
#[must_use]
pub fn build_push_args(target: &PushTarget, workdir: &Path, dry_run: bool) -> Vec<String> {
    let mut args = vec![
        "db".to_owned(),
        "push".to_owned(),
        "--workdir".to_owned(),
        workdir.display().to_string(),
    ];
    args.extend(target.flag_args());
    args.push(if dry_run { "--dry-run" } else { "--yes" }.to_owned());

    args
}

/// `supabase migration repair --status reverted <target> <versions>` deletes
/// the history rows of `versions` on `target` after the caller has obtained
/// approval, with the same workdir handling as [`build_push_args`].
#[must_use]
pub fn build_repair_args(target: &PushTarget, workdir: &Path, versions: &[String]) -> Vec<String> {
    let mut args = vec![
        "migration".to_owned(),
        "repair".to_owned(),
        "--workdir".to_owned(),
        workdir.display().to_string(),
        "--status".to_owned(),
        "reverted".to_owned(),
        "--yes".to_owned(),
    ];
    args.extend(target.flag_args());
    args.extend(versions.iter().cloned());

    args
}

/// The Supabase CLI calls that change a database: injected so no test spawns
/// the binary. `workdir` is the project root this run already resolved
/// (`--workdir`/`SUPABASE_WORKDIR`/the `supabase/config.toml` walk), passed
/// on so the child never re-walks from its own cwd and disagrees.
pub trait SupabaseCli {
    /// Apply the pending migrations to `target` after the caller has obtained approval.
    fn push(&self, target: &PushTarget, workdir: &Path) -> CliResult;

    /// Mark `versions` reverted in `target`'s migration history after the caller has obtained approval.
    fn repair_reverted(
        &self,
        target: &PushTarget,
        workdir: &Path,
        versions: &[String],
    ) -> CliResult;
}

/// The production [`SupabaseCli`]: spawns `supabase` from `PATH`.
#[derive(Debug, Default, Clone, Copy)]
pub struct ProcessCli;

impl SupabaseCli for ProcessCli {
    /// The push runs supervised: Ctrl+C stops the child and leaves the run
    /// to report what it wrote ([`crate::interrupt`]).
    fn push(&self, target: &PushTarget, workdir: &Path) -> CliResult {
        let args = build_push_args(target, workdir, false);

        spawned(&args, target, output_supervised)
    }

    fn repair_reverted(
        &self,
        target: &PushTarget,
        workdir: &Path,
        versions: &[String],
    ) -> CliResult {
        let args = build_repair_args(target, workdir, versions);

        spawned(&args, target, Command::output)
    }
}

/// What running `args` against `target` came back with, `run` spawning the child.
fn spawned(
    args: &[String],
    target: &PushTarget,
    run: impl FnOnce(&mut Command) -> std::io::Result<Output>,
) -> CliResult {
    match invocation(args, target) {
        Ok(mut child) => captured(args, run(&mut child.command)),
        Err(cause) => CliResult {
            ok: false,
            stderr: cause.to_string(),
        },
    }
}

/// A write's command, and the certificate file it names, which is deleted when
/// this is dropped, once the child ended.
struct Invocation {
    command: Command,
    _root: Option<TempPath>,
}

/// The command for the printed `args`. A `--db-url` database off this machine
/// is verified in full: by its URL, by `PGSSLMODE` for a CLI that rebuilds the
/// URL, and against the root `PGSSLROOTCERT` names, which is the embedded one
/// when its hosts are Supabase's and the string's `sslrootcert` otherwise.
///
/// # Errors
/// Returns [`Error::Cli`] when the password cannot be taken out of the string, or
/// the certificate file cannot be written, and [`Error::Db`] when the
/// `sslrootcert` of another host is listed twice or badly percent-encoded.
fn invocation(args: &[String], target: &PushTarget) -> Result<Invocation> {
    let PushTarget::DbUrl(url) = target else {
        return Ok(Invocation {
            command: command_for(args, None),
            _root: None,
        });
    };
    let (stripped, password) = split_db_url_password(url);
    if stripped == REDACTED_DB_URL {
        return Err(Error::Cli(PASSWORD_NOT_SEPARABLE.into()));
    }

    let database = Target::read(&stripped);
    let root = database
        .as_ref()
        .filter(|database| database.is_supabase_hosted())
        .map(|_| supabase_root())
        .transpose()?;
    let root_path = root
        .as_deref()
        .map(|path| {
            path.to_str()
                .ok_or_else(|| Error::Cli("the temporary directory is not UTF-8".into()))
        })
        .transpose()?;

    let mut args = args.to_vec();
    if let Some(flag) = args.iter().position(|arg| arg == DB_URL_FLAG)
        && let Some(value) = args.get_mut(flag + 1)
    {
        *value = child_url(url, root_path);
    }
    let mut command = command_for(&args, password.as_deref());
    let remote = database.is_some_and(|database| !database.is_local());
    if remote {
        command.env("PGSSLMODE", VERIFY_FULL);
    }
    if let Some(path) = root_path {
        command.env("PGSSLROOTCERT", path);
    } else if remote && let Some(path) = tls_url::root_cert(&stripped)? {
        command.env("PGSSLROOTCERT", path);
    }

    Ok(Invocation {
        command,
        _root: root,
    })
}

/// Supabase's root certificate in a file only this user can read.
fn supabase_root() -> Result<TempPath> {
    tempfile::Builder::new()
        .prefix("kizunasync-root-")
        .suffix(".pem")
        .tempfile()
        .and_then(|mut file| {
            file.write_all(SUPABASE_ROOT_PEM.as_bytes())?;

            Ok(file.into_temp_path())
        })
        .map_err(|cause| {
            Error::Cli(format!(
                "could not write Supabase's root certificate to a temporary file: {cause}"
            ))
        })
}

/// The binary with `args`. `pgpassword`, when given, reaches the child
/// through `PGPASSWORD` rather than `args`.
fn command_for(args: &[String], pgpassword: Option<&str>) -> Command {
    let mut command = Command::new(BINARY);
    command.args(args);
    if let Some(password) = pgpassword {
        command.env("PGPASSWORD", password);
    }

    command
}

/// `command`'s output, captured the way [`Command::output`] captures it, with
/// the child registered so Ctrl+C stops it rather than the run.
fn output_supervised(command: &mut Command) -> std::io::Result<Output> {
    let child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;

    crate::interrupt::supervised(child.id(), || child.wait_with_output())
}

/// Success, or stderr, from a spawn that ran `args`.
fn captured(args: &[String], output: std::io::Result<Output>) -> CliResult {
    match finished(args, output) {
        Ok(()) => CliResult {
            ok: true,
            stderr: String::new(),
        },
        Err(cause) => CliResult {
            ok: false,
            stderr: cause.to_string(),
        },
    }
}

/// What a spawn that ran `args` came back with.
///
/// # Errors
/// Returns [`Error::Cli`] when the binary could not be spawned: naming the
/// install as the likely cause, or when it exited non-zero, carrying its own
/// stderr rather than a rewording of it. Both the echoed argv and the child's
/// own stderr are redacted: a database password never appears in either. A
/// `--db-url` already carries none (its password travels through
/// `PGPASSWORD` instead), but the child's own messages can still quote a
/// conninfo string or a URL of their own.
fn finished(args: &[String], output: std::io::Result<Output>) -> Result<()> {
    let output = output.map_err(|cause| {
        Error::Cli(format!(
            "failed to spawn the supabase CLI: is it installed and on PATH? ({cause})"
        ))
    })?;
    if output.status.success() {
        return Ok(());
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    if stderr.is_empty() {
        let shown = args
            .iter()
            .map(|arg| redact_db_url(arg))
            .collect::<Vec<_>>()
            .join(" ");
        return Err(Error::Cli(format!(
            "{BINARY} {shown} exited with {}",
            output.status
        )));
    }

    Err(Error::Cli(redact_db_url(&stderr)))
}

/// Open the official browser login and wait until it stores a token.
///
/// This is Supabase's own flow (`supabase login`): ECDH session, dashboard
/// page, token written to the OS keychain. We do not reimplement that
/// protocol: the dashboard page is branded for their CLI, and the poll
/// endpoint is not a public contract. After this returns Ok, the token
/// ladder's keyring / file rungs can see it.
///
/// stdin/stdout/stderr are inherited so a device-code prompt still works.
/// `workdir` is passed through like every other spawn ([`SupabaseCli`]),
/// though login writes to the OS keychain rather than a project.
/// Never called from a unit test; production wires it through
/// [`crate::commands::init::InitPorts::browser_login`].
///
/// # Errors
/// Returns [`Error::Cli`] when the binary could not be spawned or exited
/// non-zero.
pub fn run_login(workdir: &Path) -> Result<()> {
    let status = Command::new(BINARY)
        .arg("login")
        .arg("--workdir")
        .arg(workdir)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
        .map_err(|cause| {
            Error::Cli(format!(
                "failed to spawn `supabase login`: is the Supabase CLI installed and on PATH? ({cause})"
            ))
        })?;
    if status.success() {
        return Ok(());
    }

    Err(Error::Cli(format!("`supabase login` exited with {status}")))
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
pub(crate) mod fake {
    use std::cell::RefCell;
    use std::path::{Path, PathBuf};

    use super::{CliResult, PushTarget, SupabaseCli};

    /// A call that succeeds.
    pub(crate) fn pushed() -> CliResult {
        CliResult {
            ok: true,
            stderr: String::new(),
        }
    }

    /// A call that fails, printing `stderr`.
    pub(crate) fn failed(stderr: &str) -> CliResult {
        CliResult {
            ok: false,
            stderr: stderr.to_owned(),
        }
    }

    /// Every call succeeds and nothing is recorded.
    pub(crate) struct NoopCli;

    impl SupabaseCli for NoopCli {
        fn push(&self, _target: &PushTarget, _workdir: &Path) -> CliResult {
            pushed()
        }

        fn repair_reverted(
            &self,
            _target: &PushTarget,
            _workdir: &Path,
            _versions: &[String],
        ) -> CliResult {
            pushed()
        }
    }

    /// For every path that must never spawn the Supabase CLI: reaching it
    /// fails loudly instead of silently applying anything.
    pub(crate) struct UnreachableCli;

    impl SupabaseCli for UnreachableCli {
        fn push(&self, _target: &PushTarget, _workdir: &Path) -> CliResult {
            panic!("supabase db push must not be reached on this path")
        }

        fn repair_reverted(
            &self,
            _target: &PushTarget,
            _workdir: &Path,
            _versions: &[String],
        ) -> CliResult {
            panic!("supabase migration repair must not be reached on this path")
        }
    }

    /// Records every call and answers with the scripted results.
    pub(crate) struct RecordingCli {
        pub(crate) pushes: RefCell<Vec<PushTarget>>,
        /// The `workdir` each push in [`Self::pushes`] was given, same index.
        pub(crate) push_workdirs: RefCell<Vec<PathBuf>>,
        pub(crate) repairs: RefCell<Vec<(PushTarget, Vec<String>)>>,
        /// The `workdir` each repair in [`Self::repairs`] was given, same index.
        pub(crate) repair_workdirs: RefCell<Vec<PathBuf>>,
        /// One answer per push, in order; the last one answers every later push.
        push_results: RefCell<Vec<CliResult>>,
        pub(crate) repair_result: CliResult,
        /// A file read at every push, so a test sees what it held then.
        snapshot: Option<PathBuf>,
        /// What [`Self::snapshot`] held at each push, same index.
        pub(crate) snapshots: RefCell<Vec<String>>,
    }

    impl RecordingCli {
        /// Both calls succeed.
        pub(crate) fn new() -> Self {
            Self::answering(pushed(), pushed())
        }

        /// Both calls answer with the given results.
        pub(crate) fn answering(push_result: CliResult, repair_result: CliResult) -> Self {
            Self {
                pushes: RefCell::new(Vec::new()),
                push_workdirs: RefCell::new(Vec::new()),
                repairs: RefCell::new(Vec::new()),
                repair_workdirs: RefCell::new(Vec::new()),
                push_results: RefCell::new(vec![push_result]),
                repair_result,
                snapshot: None,
                snapshots: RefCell::new(Vec::new()),
            }
        }

        /// Read `path` at every push into [`Self::snapshots`].
        pub(crate) fn snapshotting(self, path: &Path) -> Self {
            Self {
                snapshot: Some(path.to_path_buf()),
                ..self
            }
        }

        /// Pushes answer `results` in order, the last one repeating; every
        /// repair succeeds.
        pub(crate) fn pushing(results: Vec<CliResult>) -> Self {
            Self {
                push_results: RefCell::new(results),
                ..Self::new()
            }
        }
    }

    impl SupabaseCli for RecordingCli {
        fn push(&self, target: &PushTarget, workdir: &Path) -> CliResult {
            self.pushes.borrow_mut().push(target.clone());
            self.push_workdirs.borrow_mut().push(workdir.to_path_buf());
            if let Some(path) = &self.snapshot {
                self.snapshots
                    .borrow_mut()
                    .push(std::fs::read_to_string(path).unwrap_or_default());
            }
            let mut results = self.push_results.borrow_mut();
            if results.len() > 1 {
                return results.remove(0);
            }

            results.first().cloned().unwrap_or_else(pushed)
        }

        fn repair_reverted(
            &self,
            target: &PushTarget,
            workdir: &Path,
            versions: &[String],
        ) -> CliResult {
            self.repairs
                .borrow_mut()
                .push((target.clone(), versions.to_vec()));
            self.repair_workdirs
                .borrow_mut()
                .push(workdir.to_path_buf());

            self.repair_result.clone()
        }
    }
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use std::path::Path;

    use proptest::prelude::*;

    use super::*;
    use crate::target_url::test_support::{Secret, connection};

    const URL: &str = "postgresql://postgres:s3cr3t@db.example:5432/postgres";

    const BARE_URL: &str = "postgresql://postgres@db.example:5432/postgres";

    /// A target as generated, with what its command lines must say about it.
    #[derive(Debug, Clone)]
    struct Generated {
        target: PushTarget,
        flags: Vec<String>,
        password: Option<String>,
        secrets: Vec<String>,
    }

    fn percent_encode(value: &str) -> String {
        value
            .bytes()
            .map(|byte| {
                if byte.is_ascii_alphanumeric() {
                    char::from(byte).to_string()
                } else {
                    format!("%{byte:02X}")
                }
            })
            .collect()
    }

    fn database(password: String, in_the_query: bool) -> Generated {
        let encoded = percent_encode(&password);
        let url = if in_the_query {
            format!("{BARE_URL}?sslmode=require&password={encoded}")
        } else {
            format!("postgresql://postgres:{encoded}@db.example:5432/postgres")
        };
        let bare = format!("{BARE_URL}?sslmode=verify-full");

        Generated {
            target: PushTarget::DbUrl(url),
            flags: vec!["--db-url".to_owned(), bare],
            secrets: vec![password.clone(), encoded],
            password: Some(password),
        }
    }

    fn generated_target() -> impl Strategy<Value = Generated> {
        let keyed = |target: PushTarget, flag: &str| Generated {
            target,
            flags: vec![flag.to_owned()],
            password: None,
            secrets: Vec::new(),
        };
        let password = prop_oneof![
            8 => "[A-Za-z0-9@:/%& ]{12,24}",
            1 => Just("s3cr3t".to_owned()),
        ];

        prop_oneof![
            1 => Just(keyed(PushTarget::Linked, "--linked")),
            1 => Just(keyed(PushTarget::Local, "--local")),
            4 => (password, any::<bool>())
                .prop_map(|(password, in_the_query)| database(password, in_the_query)),
        ]
    }

    fn command_line(head: &[&str], tail: &[&[String]]) -> Vec<String> {
        head.iter()
            .map(|word| (*word).to_owned())
            .chain(tail.iter().flat_map(|part| part.iter().cloned()))
            .collect()
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(256))]

        #[test]
        fn a_supabase_write_is_approved_and_never_shows_its_password(
            generated in generated_target(),
            dry_run in any::<bool>(),
            versions in proptest::collection::vec("[0-9]{14}", 1..=4),
            workdir in "/srv/my apps/[a-z ]{0,8}x",
        ) {
            let push = build_push_args(&generated.target, Path::new(&workdir), dry_run);
            let repair = build_repair_args(&generated.target, Path::new(&workdir), &versions);
            let approval = [if dry_run { "--dry-run" } else { "--yes" }.to_owned()];
            let directory = [workdir.clone()];

            prop_assert_eq!(
                &push,
                &command_line(&["db", "push", "--workdir"], &[&directory, &generated.flags, &approval])
            );
            let status = ["--status", "reverted", "--yes"].map(str::to_owned);
            prop_assert_eq!(
                &repair,
                &command_line(
                    &["migration", "repair", "--workdir"],
                    &[&directory, &status, &generated.flags, &versions]
                )
            );
            for argument in push.iter().chain(&repair) {
                for secret in &generated.secrets {
                    prop_assert!(!argument.contains(secret.as_str()), "{}", argument);
                }
            }
            let prepared = invocation(&push, &generated.target).unwrap();
            let (_, envs) = child(&prepared);
            prop_assert_eq!(env(&envs, "PGPASSWORD"), generated.password.as_deref());
        }
    }

    /// The argument after `--db-url`, and the environment the child is given.
    fn child(invocation: &Invocation) -> (String, Vec<(String, String)>) {
        let args: Vec<String> = invocation
            .command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        let url = args
            .iter()
            .position(|arg| arg == "--db-url")
            .map(|flag| args[flag + 1].clone())
            .unwrap_or_default();
        let envs = invocation
            .command
            .get_envs()
            .filter_map(|(key, value)| {
                Some((
                    key.to_string_lossy().into_owned(),
                    value?.to_string_lossy().into_owned(),
                ))
            })
            .collect();

        (url, envs)
    }

    fn env<'a>(envs: &'a [(String, String)], key: &str) -> Option<&'a str> {
        envs.iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.as_str())
    }

    fn prepared(url: &str) -> Invocation {
        let target = PushTarget::DbUrl(url.to_owned());
        let args = build_push_args(&target, Path::new("/srv/app"), false);

        invocation(&args, &target).unwrap()
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(256))]

        #[test]
        fn no_child_argument_carries_the_password_of_any_connection_string(
            connection in connection(),
        ) {
            let prepared = prepared(&connection.text);
            let (url, envs) = child(&prepared);
            let remote = Target::read(&connection.text).is_some_and(|database| !database.is_local());

            for argument in prepared.command.get_args() {
                let argument = argument.to_string_lossy();
                prop_assert!(!Secret::shows(&argument), "{} -> {}", connection.text, argument);
            }
            prop_assert_eq!(env(&envs, "PGPASSWORD"), Some(connection.secret.password.as_str()));
            prop_assert_eq!(env(&envs, "PGSSLMODE"), remote.then_some("verify-full"), "{}", url);
            let given = target_url::parse(&connection.text);
            let kept = target_url::parse(&url);
            prop_assert_eq!(
                kept.as_ref().map(|config| (config.get_hosts(), config.get_ports(), config.get_user(), config.get_dbname())),
                given.as_ref().map(|config| (config.get_hosts(), config.get_ports(), config.get_user(), config.get_dbname())),
                "{}", url
            );
        }
    }

    #[test]
    fn a_database_off_this_machine_is_verified_in_full_whatever_the_string_asks() {
        for (url, bare, root) in [
            (
                "postgresql://u:pw@db.example:5432/postgres",
                "postgresql://u@db.example:5432/postgres?sslmode=verify-full",
                None,
            ),
            (
                "postgresql://u@db.example/postgres?sslmode=require&sslrootcert=%2Fca.pem",
                "postgresql://u@db.example/postgres?sslrootcert=%2Fca.pem&sslmode=verify-full",
                Some("/ca.pem"),
            ),
            (
                "postgresql://u@db.example/postgres?sslm%6Fde=prefer&connect_timeout=5",
                "postgresql://u@db.example/postgres?connect_timeout=5&sslmode=verify-full",
                None,
            ),
            (
                "host=db.example user=u sslmode = 'require' password=pw",
                "host=db.example user=u sslmode=verify-full",
                None,
            ),
            (
                "postgresql://u:pw@db.example/postgres?sslmode=require&application_name=ci#42",
                "postgresql://u@db.example/postgres?application_name=ci%2342&sslmode=verify-full",
                None,
            ),
            (
                "postgresql://u:pw@db.example/my#db",
                "postgresql://u@db.example/my%23db?sslmode=verify-full",
                None,
            ),
            (
                "postgresql://u:pw@db.example/postgres?sslrootcert=/certs/ca#1.pem",
                "postgresql://u@db.example/postgres?sslrootcert=/certs/ca%231.pem&sslmode=verify-full",
                Some("/certs/ca#1.pem"),
            ),
            (
                "postgresql://a/b:pw@db.example/postgres",
                "postgresql://a%2Fb@db.example/postgres?sslmode=verify-full",
                None,
            ),
            (
                "postgresql://a?b:pw@db.example/postgres",
                "postgresql://a%3Fb@db.example/postgres?sslmode=verify-full",
                None,
            ),
        ] {
            let prepared = prepared(url);
            let (child_url, envs) = child(&prepared);

            assert!(!child_url.contains('#'), "{child_url}");
            assert!(child_url.ends_with("sslmode=verify-full"), "{child_url}");
            assert_eq!(child_url, bare, "{url}");
            assert_eq!(PushTarget::DbUrl(url.to_owned()).flag_args()[1], bare);
            assert_eq!(env(&envs, "PGSSLMODE"), Some("verify-full"), "{url}");
            assert_eq!(env(&envs, "PGSSLROOTCERT"), root, "{url}");
        }
    }

    #[test]
    fn a_database_on_this_machine_keeps_its_own_tls_settings() {
        for url in [
            "postgresql://postgres@127.0.0.1:54322/postgres?sslmode=disable",
            "postgresql://postgres@localhost/postgres",
            "host=/var/run/postgresql user=postgres sslmode=disable",
        ] {
            let (child_url, envs) = child(&prepared(url));

            assert_eq!(child_url, url);
            assert_eq!(env(&envs, "PGSSLMODE"), None, "{url}");
            assert_eq!(env(&envs, "PGSSLROOTCERT"), None, "{url}");
        }
    }

    #[test]
    fn a_supabase_database_is_verified_against_a_private_copy_of_its_root() {
        for url in [
            "postgresql://postgres:pw@db.abcdefghijklmnopqrst.supabase.co:5432/postgres?sslrootcert=own.pem",
            "host=aws-0.pooler.supabase.com user=postgres.abcdefghijklmnopqrst password=pw sslrootcert=own.pem",
        ] {
            let prepared = prepared(url);
            let (child_url, envs) = child(&prepared);
            let root = env(&envs, "PGSSLROOTCERT").unwrap().to_owned();
            let written = target_url::layout(&child_url).unwrap();
            let named: Vec<String> = written
                .params
                .iter()
                .filter(|param| param.key == "sslrootcert")
                .map(|param| {
                    if written.is_url {
                        crate::tls_url::percent_decode(&param.value).unwrap()
                    } else {
                        param.value.clone()
                    }
                })
                .collect();

            assert_eq!(named, [root.as_str()], "{child_url}");
            assert_eq!(std::fs::read_to_string(&root).unwrap(), SUPABASE_ROOT_PEM);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;

                let mode = std::fs::metadata(&root).unwrap().permissions().mode();
                assert_eq!(mode & 0o777, 0o600);
            }
            let printed = PushTarget::DbUrl(url.to_owned()).flag_args()[1].clone();
            assert!(printed.contains("sslmode=verify-full"), "{printed}");
            assert!(!printed.contains(&root), "{printed}");

            drop(prepared);
            assert!(!Path::new(&root).exists(), "{root}");
        }
    }

    #[test]
    fn a_password_that_cannot_be_taken_out_starts_no_child() {
        for url in [
            "postgresql://u:p@ss@db.example/postgres",
            "host=db.example = password=pw",
        ] {
            let target = PushTarget::DbUrl(url.to_owned());
            let args = build_push_args(&target, Path::new("/srv/app"), false);
            let Err(Error::Cli(message)) = invocation(&args, &target) else {
                panic!("{url} must start no child");
            };

            assert_eq!(message, PASSWORD_NOT_SEPARABLE);
            assert_eq!(target.flag_args()[1], REDACTED_DB_URL, "{url}");
        }
    }

    #[test]
    fn describe_names_the_flag_never_the_url() {
        assert_eq!(PushTarget::Linked.describe(), "--linked");
        assert_eq!(PushTarget::Local.describe(), "--local");
        assert_eq!(PushTarget::DbUrl(URL.to_owned()).describe(), "--db-url");
    }

    #[test]
    fn a_db_url_target_never_debug_prints_its_password() {
        let rendered = format!("{:?}", PushTarget::DbUrl(URL.to_owned()));

        assert!(!rendered.contains("s3cr3t"), "{rendered}");
        assert!(rendered.contains("db.example"), "{rendered}");
        assert_eq!(format!("{:?}", PushTarget::Local), "Local");
    }

    #[test]
    fn pgpassword_carries_the_decoded_password_for_a_db_url_target_only() {
        for (target, password) in [
            (PushTarget::DbUrl(URL.to_owned()), Some("s3cr3t")),
            (PushTarget::Linked, None),
            (PushTarget::Local, None),
            (
                PushTarget::DbUrl("postgresql://user@host/db".to_owned()),
                None,
            ),
        ] {
            let args = build_push_args(&target, Path::new("/srv/app"), false);
            let (_, envs) = child(&invocation(&args, &target).unwrap());

            assert_eq!(env(&envs, "PGPASSWORD"), password, "{target:?}");
        }
    }
}
