//! Rules read from the source of every crate, for what no run of the code shows.
// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::path::{Path, PathBuf};

fn crates_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

/// Every `.rs` file under `dir` with its path below `crates/`, build output aside.
fn rust_files(dir: &Path, found: &mut Vec<(String, String)>) {
    for entry in fs::read_dir(dir).expect("readable dir") {
        let entry = entry.expect("dir entry");
        let path = entry.path();
        if entry.file_type().expect("file type").is_dir() {
            if !matches!(entry.file_name().to_str(), Some("target" | "node_modules")) {
                rust_files(&path, found);
            }
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            let name = path
                .strip_prefix(crates_dir())
                .expect("a path under crates")
                .to_string_lossy()
                .replace('\\', "/");
            let text = fs::read_to_string(&path).expect("readable source file");
            found.push((format!("crates/{name}"), text));
        }
    }
}

fn all_sources() -> Vec<(String, String)> {
    let mut found = Vec::new();
    rust_files(&crates_dir(), &mut found);
    found
}

/// The library text of a source file: no test file, nothing from the test
/// module on, no comment line.
fn production_text(name: &str, text: &str) -> Option<String> {
    let in_src = name.split('/').nth(2) == Some("src");
    let is_test = name.ends_with("/tests.rs") || name.contains("/tests/");
    if !in_src || is_test {
        return None;
    }
    let library = text.split("#[cfg(test)]").next().unwrap_or_default();
    Some(
        library
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .flat_map(|line| [line, "\n"])
            .collect(),
    )
}

/// The name of the function a line opens, `None` for any other line.
fn declared_function(line: &str) -> Option<&str> {
    let (before, after) = line.split_once("fn ")?;
    let qualifiers_only = before.split_whitespace().all(|word| {
        matches!(word, "pub" | "const" | "async" | "unsafe") || word.starts_with("pub(")
    });
    let end = after.find(['(', '<'])?;
    qualifiers_only.then(|| &after[..end])
}

/// Each function with its body, delimited by the closing brace rustfmt puts at
/// the indent of the declaration.
fn functions(text: &str) -> Vec<(&str, String)> {
    let lines: Vec<&str> = text.lines().collect();
    let mut found = Vec::new();
    for (start, line) in lines.iter().enumerate() {
        let Some(name) = declared_function(line) else {
            continue;
        };
        let indent = &line[..line.len() - line.trim_start().len()];
        let closing = format!("{indent}}}");
        let rest = &lines[start..];
        let opened = rest
            .iter()
            .position(|line| line.ends_with('{') || line.ends_with("{}") || line.ends_with(';'));
        let end = match opened {
            Some(at) if rest[at].ends_with('{') => rest.iter().position(|line| *line == closing),
            other => other,
        };
        if let Some(end) = end {
            found.push((name, rest[..=end].join("\n")));
        }
    }
    found
}

#[test]
fn every_rename_is_preceded_and_followed_by_a_sync() {
    let mut renaming = 0;
    let mut renames = 0;
    let mut unsynced = Vec::new();
    for (file, text) in all_sources() {
        let Some(library) = production_text(&file, &text) else {
            continue;
        };
        for (name, body) in functions(&library) {
            let calls: Vec<usize> = [".persist(", "fs::rename("]
                .iter()
                .flat_map(|call| body.match_indices(call).map(|(at, _)| at))
                .collect();
            let (Some(&first), Some(&last)) = (calls.iter().min(), calls.iter().max()) else {
                continue;
            };
            renaming += 1;
            renames += calls.len();
            if !body[..first].contains("sync_all(") {
                unsynced.push(format!("{file} {name}: no sync before the rename"));
            }
            if !body[last..].contains("sync_all(") {
                unsynced.push(format!("{file} {name}: no sync after the rename"));
            }
        }
    }
    assert!(unsynced.is_empty(), "{unsynced:#?}");
    assert!(
        renaming >= 4 && renames >= 5,
        "the scan found {renames} renames in {renaming} functions"
    );
}

#[test]
fn no_source_uses_the_shared_temp_directory() {
    // In two parts, so that this file is not a use of it.
    let call = concat!("env::temp", "_dir()");
    let mut uses = Vec::new();
    for (file, text) in all_sources() {
        for (index, line) in text.lines().enumerate() {
            if line.contains(call) {
                uses.push(format!("{file}:{}", index + 1));
            }
        }
    }
    assert!(
        uses.is_empty(),
        "use tempfile::tempdir() instead: {uses:#?}"
    );
}
