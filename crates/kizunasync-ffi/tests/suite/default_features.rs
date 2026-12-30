//! No engine crate links an HTTP client by default: `kizunasync-ffi` gets one from its `http` feature alone.

// Test assertions: an expect or panic here reports a broken test, not a runtime fault.
#![allow(clippy::expect_used)]

use std::collections::BTreeSet;
use std::process::Command;

const ENGINE_CRATES: [&str; 9] = [
    "kizunasync-protocol",
    "kizunasync-query",
    "kizunasync-store",
    "kizunasync-db",
    "kizunasync-transfer",
    "kizunasync-engine",
    "kizunasync-ffi",
    "kizunasync-napi",
    "kizunasync-wasm",
];
const HTTP_CLIENT: [&str; 3] = ["reqwest", "hyper", "rustls"];

/// The names of the crates `package` links, as Cargo resolves them. Nothing is compiled.
fn linked(package: &str, features: &[&str]) -> BTreeSet<String> {
    let output = Command::new(env!("CARGO"))
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .args(["tree", "--package", package, "--edges", "normal"])
        .args(["--locked", "--prefix", "none"])
        .args(features)
        .output()
        .expect("cargo tree runs");
    assert!(
        output.status.success(),
        "{package}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| line.split_whitespace().next())
        .map(str::to_string)
        .collect()
}

#[test]
fn default_features_link_no_http_client() {
    std::thread::scope(|scope| {
        let defaults =
            ENGINE_CRATES.map(|package| (package, scope.spawn(move || linked(package, &[]))));
        let live = linked("kizunasync-ffi", &["--features", "http"]);
        assert!(
            live.contains("reqwest"),
            "the check cannot see an HTTP client"
        );

        for (package, tree) in defaults {
            let tree = tree.join().expect("cargo tree thread");
            assert!(tree.contains(package), "{package}: {tree:?}");
            let found: Vec<&str> = HTTP_CLIENT
                .into_iter()
                .filter(|client| tree.contains(*client))
                .collect();
            assert!(found.is_empty(), "{package} links {found:?} by default");
        }
    });
}
