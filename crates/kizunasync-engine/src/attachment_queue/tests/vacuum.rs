//! Which files a vacuum may delete, over sandboxes with shared, moved, changed
//! and linked files. Unix only, because the cases link files.

use super::*;

/// Names 0 to 2 are the digests of these, and name 3 is no digest.
const BODIES: [&[u8]; 3] = [b"red square", b"green circle", b"blue triangle"];
const DIRECTORIES: [&str; 3] = ["content", "downloads", "other"];
const SHORT_NAME: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Base {
    Root,
    Older,
    Outside,
}

/// How a stored path spells `base/directory/name`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Shape {
    Plain,
    /// A `.` component at a separator the OS ignores it at.
    Dotted(usize),
    /// `base/directory/../directory/name`.
    Parent,
    /// `base/directory/name/x`.
    Extra,
    /// `base/name`.
    NoDirectory,
    /// `base/directory`.
    NoName,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OnDisk {
    Right,
    Changed,
    Missing,
    Linked,
}

#[derive(Debug, Clone, Copy)]
struct Held {
    state: AttachmentState,
    sha: usize,
    base: Base,
    directory: usize,
    name: usize,
    shape: Shape,
    /// The file the path names, unless it is a managed file at the root.
    file: OnDisk,
}

#[derive(Debug, Clone)]
struct Sandbox {
    rows: Vec<Held>,
    /// `content/<digest>` then `downloads/<digest>` at the root.
    current: [OnDisk; 6],
    linked_content: bool,
    linked_downloads: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Node {
    File(Vec<u8>),
    Link(PathBuf),
    Directory,
}

fn name_of(index: usize) -> String {
    BODIES.get(index).map_or_else(
        || "short.bin".into(),
        |body| kizunasync_transfer::sha256_hex(body),
    )
}

fn stored_path(temp: &Path, held: &Held) -> String {
    let base = match held.base {
        Base::Root => "root",
        Base::Older => "older",
        Base::Outside => "outside",
    };
    let base = format!("{}/{base}", temp.display());
    let directory = DIRECTORIES[held.directory];
    let name = name_of(held.name);
    let plain = format!("{base}/{directory}/{name}");
    match held.shape {
        Shape::Plain => plain,
        Shape::Dotted(at) => {
            let mut parts: Vec<&str> = plain.split('/').collect();
            parts.insert(1 + at % (parts.len() - 1), ".");
            parts.join("/")
        }
        Shape::Parent => format!("{base}/{directory}/../{directory}/{name}"),
        Shape::Extra => format!("{plain}/x"),
        Shape::NoDirectory => format!("{base}/{name}"),
        Shape::NoName => format!("{base}/{directory}"),
    }
}

/// Put a file at `path`. A path that is taken, or runs through a file, stays.
fn place(temp: &Path, path: &Path, body: &[u8], on_disk: OnDisk) {
    let Some(parent) = path.parent() else {
        return;
    };
    if on_disk == OnDisk::Missing
        || std::fs::create_dir_all(parent).is_err()
        || path.symlink_metadata().is_ok()
    {
        return;
    }
    match on_disk {
        OnDisk::Right => std::fs::write(path, body).expect("write"),
        OnDisk::Changed => std::fs::write(path, b"other bytes").expect("write"),
        OnDisk::Linked => {
            let target = temp
                .join("outside/targets")
                .join(kizunasync_transfer::sha256_hex(body));
            std::fs::create_dir_all(temp.join("outside/targets")).expect("targets");
            std::fs::write(&target, body).expect("write");
            std::os::unix::fs::symlink(target, path).expect("link");
        }
        OnDisk::Missing => {}
    }
}

fn build(temp: &Path, sandbox: &Sandbox) {
    let root = temp.join("root");
    std::fs::create_dir_all(&root).expect("root");
    for (directory, linked) in [
        ("content", sandbox.linked_content),
        ("downloads", sandbox.linked_downloads),
    ] {
        if linked {
            let target = temp.join("outside/linked").join(directory);
            std::fs::create_dir_all(&target).expect("target");
            std::os::unix::fs::symlink(target, root.join(directory)).expect("link");
        }
    }
    for (index, on_disk) in sandbox.current.iter().enumerate() {
        let path = root.join(DIRECTORIES[index / 3]).join(name_of(index % 3));
        place(temp, &path, BODIES[index % 3], *on_disk);
    }
    for held in &sandbox.rows {
        let managed = held.base == Base::Root && held.directory < 2 && held.name != SHORT_NAME;
        let file = match held.shape {
            Shape::NoName => continue,
            Shape::Plain | Shape::Dotted(_) | Shape::Parent if managed => continue,
            Shape::Plain | Shape::Dotted(_) | Shape::Parent => Path::new(&stored_path(
                temp,
                &Held {
                    shape: Shape::Plain,
                    ..*held
                },
            ))
            .to_path_buf(),
            Shape::Extra | Shape::NoDirectory => PathBuf::from(stored_path(temp, held)),
        };
        let body = BODIES[if held.name == SHORT_NAME {
            held.sha
        } else {
            held.name
        }];
        place(temp, &file, body, held.file);
    }
}

/// Every entry under `directory`, without following a link.
fn snapshot(directory: &Path, into: &mut Sorted<PathBuf, Node>) {
    for entry in std::fs::read_dir(directory).expect("read directory") {
        let path = entry.expect("entry").path();
        let kind = path.symlink_metadata().expect("metadata").file_type();
        if kind.is_dir() {
            snapshot(&path, into);
            into.insert(path, Node::Directory);
        } else if kind.is_symlink() {
            let target = std::fs::read_link(&path).expect("link target");
            into.insert(path, Node::Link(target));
        } else {
            let bytes = std::fs::read(&path).expect("read file");
            into.insert(path, Node::File(bytes));
        }
    }
}

/// The digest index of `file` when it is `root/content/<digest>` or
/// `root/downloads/<digest>`, with its directory.
fn managed_at(root: &Path, file: &Path) -> Option<(usize, usize)> {
    (0..2)
        .flat_map(|directory| (0..3).map(move |name| (directory, name)))
        .find(|(directory, name)| file == root.join(DIRECTORIES[*directory]).join(name_of(*name)))
}

/// A row names a file by its exact path, `.` aside, and names a managed file
/// by its directory and digest under whatever root the path was recorded.
fn names(temp: &Path, held: &Held, file: &Path) -> bool {
    let stored: PathBuf = Path::new(&stored_path(temp, held)).components().collect();
    stored == file
        || managed_at(&temp.join("root"), file).is_some_and(|(directory, name)| {
            stored.ends_with(Path::new(DIRECTORIES[directory]).join(name_of(name)))
        })
}

fn only_proven_files_vanish(sandbox: &Sandbox) -> TestCaseResult {
    let dir = tempfile::tempdir()?;
    let temp = dir.path();
    let root = temp.join("root");
    build(temp, sandbox);
    let engine = engine_with_attachment_column(
        LocalStore::open_in_memory()?,
        Arc::new(FakeTransfer::new()),
        root.clone(),
    );
    for (index, held) in sandbox.rows.iter().enumerate() {
        engine.put_attachment(&AttachmentEntry {
            sha256: Some(name_of(held.sha)),
            ..attachment_row(
                &format!("u1/p{index}/f.bin"),
                "upload",
                held.state,
                Some(&stored_path(temp, held)),
                b"",
            )
        })?;
    }

    for held in &sandbox.rows {
        let stored = stored_path(temp, held);
        for (directory, name) in (0..2).flat_map(|d| (0..3).map(move |n| (d, n))) {
            let current = path_is_current(
                &root,
                Path::new(&stored),
                DIRECTORIES[directory],
                &name_of(name),
            );
            let built = held.base == Base::Root
                && matches!(held.shape, Shape::Plain | Shape::Dotted(_))
                && (held.directory, held.name) == (directory, name);
            prop_assert_eq!(current, built, "{}", stored);
        }
    }

    let mut before = Sorted::new();
    snapshot(temp, &mut before);
    poll_to_end(engine.vacuum_attachments())?;
    let mut after = Sorted::new();
    snapshot(temp, &mut after);

    prop_assert!(after.keys().all(|path| before.contains_key(path)));
    for (path, node) in &before {
        if !path.starts_with(&root) {
            prop_assert_eq!(after.get(path), Some(node), "outside the root: {:?}", path);
            continue;
        }
        let managed = managed_at(&root, path);
        let naming = |evicted: bool| {
            sandbox.rows.iter().filter(move |held| {
                (held.state == AttachmentState::Evicted) == evicted && names(temp, held, path)
            })
        };
        let proves = |held: &Held| managed.is_none_or(|(_, name)| held.sha == name);
        let right = match (node, managed) {
            (Node::File(bytes), Some((_, name))) => bytes == BODIES[name],
            (Node::File(_), None) => true,
            (Node::Link(_) | Node::Directory, _) => false,
        };
        let unshared = naming(false).next().is_none();

        if after.contains_key(path) {
            prop_assert_eq!(after.get(path), Some(node), "{:?}", path);
            prop_assert!(
                !(right && unshared && naming(true).any(proves)),
                "an unshared evicted file stays: {:?}",
                path
            );
        } else {
            prop_assert!(right, "not a file the row can prove: {:?}", path);
            prop_assert!(unshared, "a live row names it: {:?}", path);
            prop_assert!(
                naming(true).any(proves),
                "no evicted row proves it: {:?}",
                path
            );
        }
    }
    Ok(())
}

fn held() -> impl Strategy<Value = Held> {
    let state = prop_oneof![
        3 => Just(AttachmentState::Evicted),
        1 => Just(AttachmentState::Queued),
        1 => Just(AttachmentState::Failed),
        1 => Just(AttachmentState::Synced),
    ];
    let shape = prop_oneof![
        5 => Just(Shape::Plain),
        1 => (0_usize..32).prop_map(Shape::Dotted),
        1 => Just(Shape::Parent),
        1 => Just(Shape::Extra),
        1 => Just(Shape::NoDirectory),
        1 => Just(Shape::NoName),
    ];
    let base = prop::sample::select(vec![Base::Root, Base::Root, Base::Older, Base::Outside]);
    (
        state,
        0_usize..3,
        base,
        0_usize..3,
        0_usize..4,
        shape,
        on_disk(),
    )
        .prop_map(|(state, sha, base, directory, name, shape, file)| Held {
            state,
            // Most rows record the digest their path names.
            sha: if name == SHORT_NAME || sha == 0 {
                sha
            } else {
                name
            },
            base,
            directory,
            name,
            shape,
            file,
        })
}

fn on_disk() -> impl Strategy<Value = OnDisk> {
    prop_oneof![
        5 => Just(OnDisk::Right),
        1 => Just(OnDisk::Changed),
        1 => Just(OnDisk::Missing),
        1 => Just(OnDisk::Linked),
    ]
}

#[test]
fn the_vacuum_deletes_only_unshared_files_it_can_prove() {
    let evicted = Held {
        state: AttachmentState::Evicted,
        sha: 0,
        base: Base::Root,
        directory: 0,
        name: 0,
        shape: Shape::Plain,
        file: OnDisk::Right,
    };
    let sandbox = |rows: Vec<Held>| Sandbox {
        rows,
        current: [OnDisk::Right; 6],
        linked_content: false,
        linked_downloads: false,
    };
    let queued = Held {
        state: AttachmentState::Queued,
        ..evicted
    };
    let older = Held {
        base: Base::Older,
        ..evicted
    };
    let extra = Held {
        shape: Shape::Extra,
        ..evicted
    };
    let host_file = Held {
        directory: 2,
        name: SHORT_NAME,
        ..evicted
    };
    let host_file_respelled = Held {
        state: AttachmentState::Queued,
        shape: Shape::Dotted(0),
        ..host_file
    };
    let other_hash = Held { sha: 1, ..evicted };
    let changed = Sandbox {
        current: [OnDisk::Changed; 6],
        ..sandbox(vec![evicted])
    };
    let linked = Sandbox {
        linked_content: true,
        ..sandbox(vec![evicted, older])
    };
    check_cases(
        64,
        vec![
            sandbox(vec![evicted]),
            sandbox(vec![evicted, queued]),
            sandbox(vec![older]),
            sandbox(vec![extra]),
            sandbox(vec![host_file, host_file_respelled]),
            sandbox(vec![evicted, other_hash]),
            changed,
            linked,
        ],
        &(
            prop::collection::vec(held(), 1..=6),
            prop::array::uniform6(on_disk()),
            prop::bool::weighted(0.15),
            prop::bool::weighted(0.15),
        )
            .prop_map(
                |(rows, current, linked_content, linked_downloads)| Sandbox {
                    rows,
                    current,
                    linked_content,
                    linked_downloads,
                },
            ),
        |sandbox| only_proven_files_vanish(&sandbox),
    );
}
