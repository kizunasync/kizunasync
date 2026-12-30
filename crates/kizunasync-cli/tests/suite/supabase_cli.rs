//! The command lines `kizunasync` spawns, read by the argument parser of the Supabase CLI version this repository pins.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::path::Path;
use std::process::{Command, Stdio};

use kizunasync_cli::supabase_cli::{PushTarget, build_push_args, build_repair_args};

/// What the CLI prints for a command line it cannot parse.
const REFUSALS: [&str; 2] = ["Unknown subcommand", "Unrecognized flag"];

/// The `supabase` version `packages/supabase-pack` declares.
fn pinned_version() -> String {
    let manifest =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/supabase-pack/package.json");
    let manifest: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(manifest).unwrap()).unwrap();

    manifest["devDependencies"]["supabase"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// stdout and stderr of one `supabase` run that can reach no database and no network: an empty `HOME` and a proxy nothing listens on.
fn supabase(home: &Path, args: &[String]) -> std::io::Result<String> {
    let output = Command::new("supabase")
        .args(args)
        .current_dir(home)
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("HOME", home)
        .env("HTTPS_PROXY", "http://127.0.0.1:1")
        .env("HTTP_PROXY", "http://127.0.0.1:1")
        .env("DO_NOT_TRACK", "1")
        .stdin(Stdio::null())
        .output()?;

    Ok(format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    ))
}

fn words(line: &[&str]) -> Vec<String> {
    line.iter().map(|word| (*word).to_owned()).collect()
}

#[test]
fn the_supabase_cli_accepts_every_command_line_we_spawn() {
    let home = tempfile::tempdir().unwrap();
    let pinned = pinned_version();
    let found = supabase(home.path(), &words(&["--version"]));
    if !found
        .as_ref()
        .is_ok_and(|output| output.lines().any(|line| line.trim() == pinned))
    {
        eprintln!("[supabase-cli] SKIPPED: no supabase {pinned} on PATH ({found:?})");

        return;
    }
    let workdir = home.path().join("project");
    std::fs::create_dir_all(workdir.join("supabase")).unwrap();
    std::fs::write(workdir.join("supabase/config.toml"), "[db]\nport = 1\n").unwrap();

    let targets = [
        PushTarget::Linked,
        PushTarget::Local,
        PushTarget::DbUrl("postgresql://postgres:postgres@127.0.0.1:1/postgres".to_owned()),
    ];
    let versions = ["20260101000000", "20260101000001", "20260101000002"].map(str::to_owned);
    let mut spawned = vec![words(&["login", "--help"])];
    for target in &targets {
        for dry_run in [false, true] {
            spawned.push(build_push_args(target, &workdir, dry_run));
        }
        for count in [0, 1, 3] {
            spawned.push(build_repair_args(target, &workdir, &versions[..count]));
        }
    }
    // Two lines the CLI cannot parse, so a change in its wording fails here.
    let refused = [words(&["db", "execute"]), words(&["db", "push", "--bogus"])];
    let lines = spawned
        .iter()
        .map(|line| (line, false))
        .chain(refused.iter().map(|line| (line, true)));

    std::thread::scope(|scope| {
        let runs: Vec<_> = lines
            .map(|(line, unparsable)| {
                let run = scope.spawn(|| supabase(home.path(), line).unwrap());

                (line, unparsable, run)
            })
            .collect();
        for (line, unparsable, run) in runs {
            let output = run.join().unwrap();

            assert_eq!(
                REFUSALS.iter().any(|refusal| output.contains(refusal)),
                unparsable,
                "supabase {}:\n{output}",
                line.join(" ")
            );
        }
    });
}
