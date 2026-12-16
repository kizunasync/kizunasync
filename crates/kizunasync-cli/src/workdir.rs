//! Where the project actually lives.
//!
//! `kizunasync` gets run from wherever the developer happens to be: an `apps/web`
//! package, a nested example, a scratch directory two levels down, while the
//! files every command reads (the Supabase config and `supabase/migrations`)
//! sit at the project root. Supabase's own CLI answers that with two rules,
//! and this module is a port of them: an explicit `--workdir` or
//! `SUPABASE_WORKDIR` is used exactly as given (never walked), and otherwise
//! the root is the first ancestor of the working directory holding
//! a Supabase config file.
//!
//! Resolution happens once per invocation and travels as a [`ProjectPaths`], so
//! this is the only place in the crate that spells the `supabase/` layout.

use std::path::{Path, PathBuf};

use crate::env::Env;

/// Supabase's own override, honoured with the precedence its CLI gives it.
const WORKDIR_ENV: &str = "SUPABASE_WORKDIR";

/// The project layout a command works against.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectPaths {
    /// The project root: everything below is derived from it.
    pub root: PathBuf,
    /// `<root>/supabase`.
    pub supabase_dir: PathBuf,
    /// Supabase CLI 3.1 and later prefer JSON or JSONC over the legacy TOML file.
    pub config_file: PathBuf,
    /// `<root>/supabase/migrations`.
    pub migrations_dir: PathBuf,
}

fn select_config(dir: &Path) -> PathBuf {
    ["config.json", "config.jsonc"]
        .map(|name| dir.join(name))
        .into_iter()
        .find(|path| path.is_file())
        .unwrap_or_else(|| dir.join("config.toml"))
}

impl ProjectPaths {
    pub(crate) fn validate_config(&self) -> Result<(), String> {
        use crate::supabase_config::{filename, is_json, parse_file};

        let path = &self.config_file;
        if !is_json(path) {
            return Ok(());
        }
        if self.supabase_dir.join("config.json").is_file()
            && self.supabase_dir.join("config.jsonc").is_file()
        {
            return Err("found both supabase/config.json and supabase/config.jsonc. Keep only one before continuing.".to_owned());
        }

        let name = filename(path);
        let body = std::fs::read_to_string(path)
            .map_err(|cause| format!("could not read {name}: {cause}"))?;
        parse_file(path, &body).map_err(|cause| format!("{name} does not parse ({cause})"))?;

        Ok(())
    }

    /// Resolve the Supabase files directly under this root.
    #[must_use]
    pub fn rooted_at(root: PathBuf) -> Self {
        let supabase_dir = root.join("supabase");

        Self {
            config_file: select_config(&supabase_dir),
            migrations_dir: supabase_dir.join("migrations"),
            supabase_dir,
            root,
        }
    }

    /// Whether the root moved off the working directory: the one condition a
    /// command reports, so a walk-up or an override is never silent.
    #[must_use]
    pub fn is_relocated_from(&self, cwd: &Path) -> bool {
        self.root != cwd
    }
}

/// Resolve the project root, then the paths under it.
///
/// In order: the `--workdir` flag, then `SUPABASE_WORKDIR`, both used exactly
/// as given, resolved against `cwd` when relative and never walked up from.
/// Then the first ancestor of `cwd` (starting at `cwd` itself) holding
/// a Supabase config file, then `cwd` unchanged.
#[must_use]
pub fn resolve(cwd: &Path, env: &Env, workdir_flag: Option<&Path>) -> ProjectPaths {
    let explicit = workdir_flag
        .filter(|path| !path.as_os_str().is_empty())
        .or_else(|| env.get(WORKDIR_ENV).map(Path::new));
    if let Some(path) = explicit {
        return ProjectPaths::rooted_at(absolute(cwd, path));
    }

    let root = cwd
        .ancestors()
        .find(|ancestor| select_config(&ancestor.join("supabase")).is_file())
        .map_or_else(|| cwd.to_path_buf(), Path::to_path_buf);

    ProjectPaths::rooted_at(root)
}

fn absolute(cwd: &Path, path: &Path) -> PathBuf {
    if path.is_absolute() {
        return path.to_path_buf();
    }

    cwd.join(path)
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    /// A project root: the marker the walk looks for, and nothing else.
    fn mark(root: &Path) {
        std::fs::create_dir_all(root.join("supabase")).unwrap();
        std::fs::write(root.join("supabase").join("config.toml"), "[db]\n").unwrap();
    }

    #[test]
    fn the_nearest_json_project_wins_over_an_ancestor_toml_project() {
        for name in ["config.jsonc", "config.json"] {
            let outer = tempfile::tempdir().unwrap();
            mark(outer.path());
            let inner = outer.path().join("workspace");
            let cwd = inner.join("apps/web");
            std::fs::create_dir_all(&cwd).unwrap();
            std::fs::create_dir_all(inner.join("supabase")).unwrap();
            let config = inner.join("supabase").join(name);
            std::fs::write(&config, "{}").unwrap();

            let paths = resolve(&cwd, &Env::default(), None);

            assert_eq!(paths.root, inner);
            assert_eq!(paths.config_file, config);
        }
    }

    #[test]
    fn an_explicit_root_prefers_the_json_config_over_legacy_toml() {
        for name in ["config.json", "config.jsonc"] {
            let root = tempfile::tempdir().unwrap();
            mark(root.path());
            let config = root.path().join("supabase").join(name);
            std::fs::write(&config, "{}").unwrap();

            let paths = resolve(root.path(), &Env::default(), Some(root.path()));

            assert_eq!(paths.config_file, config);
        }
    }

    #[test]
    fn the_flag_wins_over_the_environment() {
        let dir = tempfile::tempdir().unwrap();
        let flag = dir.path().join("from-flag");
        let env = Env::from_pairs(&[(WORKDIR_ENV, "/from-env")]);
        let paths = resolve(dir.path(), &env, Some(&flag));

        assert_eq!(paths.root, flag);
    }

    #[test]
    fn an_override_is_used_as_given_and_never_walked() {
        let dir = tempfile::tempdir().unwrap();
        mark(dir.path());
        let nested = dir.path().join("apps").join("web");
        std::fs::create_dir_all(&nested).unwrap();
        let env = Env::from_pairs(&[(WORKDIR_ENV, &nested.display().to_string())]);
        let paths = resolve(dir.path(), &env, None);

        assert_eq!(paths.root, nested);
        assert_eq!(
            paths.config_file,
            nested.join("supabase").join("config.toml")
        );
    }

    #[test]
    fn a_relative_override_is_resolved_against_the_working_directory() {
        let dir = tempfile::tempdir().unwrap();
        let env = Env::from_pairs(&[(WORKDIR_ENV, "..")]);

        assert_eq!(resolve(dir.path(), &env, None).root, dir.path().join(".."));
        assert_eq!(
            resolve(dir.path(), &Env::default(), Some(Path::new("nested"))).root,
            dir.path().join("nested")
        );
    }

    #[test]
    fn the_walk_stops_at_the_first_ancestor_holding_the_marker() {
        let dir = tempfile::tempdir().unwrap();
        mark(dir.path());
        let nested = dir.path().join("apps").join("web").join("src");
        std::fs::create_dir_all(&nested).unwrap();
        let paths = resolve(&nested, &Env::default(), None);

        assert_eq!(paths.root, dir.path());
        assert_eq!(paths.supabase_dir, dir.path().join("supabase"));
        assert_eq!(
            paths.migrations_dir,
            dir.path().join("supabase").join("migrations")
        );
        assert!(paths.is_relocated_from(&nested));
    }

    #[test]
    fn the_nearest_marker_wins_over_a_higher_one() {
        let dir = tempfile::tempdir().unwrap();
        mark(dir.path());
        let inner = dir.path().join("apps").join("web");
        mark(&inner);

        assert_eq!(resolve(&inner, &Env::default(), None).root, inner);
    }

    #[test]
    fn no_marker_anywhere_leaves_the_root_at_the_working_directory() {
        let dir = tempfile::tempdir().unwrap();
        let paths = resolve(dir.path(), &Env::default(), None);

        assert_eq!(paths.root, dir.path());
        assert!(!paths.is_relocated_from(dir.path()));
    }
}
