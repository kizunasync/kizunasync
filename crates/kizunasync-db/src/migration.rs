mod wal;

use crate::{Error, Result};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions, TryLockError},
    io::{Read, Write},
    path::{Path, PathBuf},
};

// This on-disk signature must still recognize stores committed by the first Turso release.
const MARKER: &[u8] = b"kizunasync turso 0.8.3; schema initialized\n";
const HEADER_LEN: usize = 100;

const FILES: [(&str, &str); 4] = [
    ("", "database"),
    ("-wal", "database-wal"),
    ("-shm", "database-shm"),
    ("-journal", "database-journal"),
];

fn hot_journal(path: &Path) -> Result<bool> {
    let mut journal = match File::open(appended(path, "-journal")) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    let mut header = [0; 8];
    let size = journal.read(&mut header)?;
    Ok(header[..size].iter().any(|byte| *byte != 0))
}

fn parent(path: &Path) -> &Path {
    path.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

fn initialized(marker: &Path) -> Result<bool> {
    let metadata = match fs::symlink_metadata(marker) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    if metadata.is_file() && metadata.len() == MARKER.len() as u64 {
        let mut bytes = [0; MARKER.len()];
        File::open(marker)?.read_exact(&mut bytes)?;
        if bytes == MARKER {
            return Ok(true);
        }
    }
    Err(Error::Value(
        "invalid Turso migration marker; inspect the preserved database before retrying".into(),
    ))
}

fn image_error(detail: &str) -> Error {
    Error::Value(format!(
        "committed database image is {detail}; inspect the preserved database before retrying"
    ))
}

fn committed_image(path: &Path) -> Result<()> {
    let mut file = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => File::open(path)?,
        Ok(_) => return Err(image_error("invalid")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(image_error("missing"));
        }
        Err(error) => return Err(error.into()),
    };
    let size = file.metadata()?.len();
    if size == 0 {
        return Err(image_error("zero-length"));
    }

    let mut header = [0; HEADER_LEN];
    if let Err(error) = file.read_exact(&mut header) {
        if error.kind() == std::io::ErrorKind::UnexpectedEof {
            return Err(image_error("truncated"));
        }
        return Err(error.into());
    }
    if &header[..16] != b"SQLite format 3\0" {
        return Err(image_error("invalid"));
    }
    if sqlite_header_truncated(&header, size) {
        return Err(image_error("truncated"));
    }

    Ok(())
}

fn sqlite_header_truncated(header: &[u8; HEADER_LEN], size: u64) -> bool {
    let Some(page) = sqlite_page_size(header) else {
        return true;
    };
    if size < page || !size.is_multiple_of(page) {
        return true;
    }

    header_pages(header).is_some_and(|pages| size < page.saturating_mul(pages))
}

// SQLite's page count is authoritative only when both change counters agree.
fn header_pages(header: &[u8; HEADER_LEN]) -> Option<u64> {
    if header[24..28] != header[92..96] {
        return None;
    }
    let pages = u32::from_be_bytes([header[28], header[29], header[30], header[31]]);
    (pages != 0).then_some(u64::from(pages))
}

fn vacant(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => Ok(metadata.len() == 0),
        Ok(_) => Err(image_error("invalid")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(true),
        Err(error) => Err(error.into()),
    }
}

fn no_pages(path: &Path) -> Result<bool> {
    Ok(vacant(path)? && vacant(&appended(path, "-wal"))?)
}

fn nonempty(path: &Path) -> Result<bool> {
    match path.metadata() {
        Ok(metadata) => Ok(metadata.len() > 0),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn directory(path: &Path) -> Result<bool> {
    match path.metadata() {
        Ok(metadata) => Ok(metadata.is_dir()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn prior_evidence(path: &Path) -> Result<bool> {
    if nonempty(&appended(path, "-wal"))?
        || nonempty(&appended(path, "-shm"))?
        || nonempty(&appended(path, "-journal"))?
        || nonempty(&appended(path, ".kizunasync-turso-v1.tmp"))?
        || directory(&appended(path, ".kizunasync-pre-turso"))?
    {
        return Ok(true);
    }
    staged_snapshot(path)
}

fn staged_snapshot(path: &Path) -> Result<bool> {
    for stage in staged_entries(path)? {
        if stage.file_type()?.is_dir() {
            return Ok(true);
        }
    }
    Ok(false)
}

/** The entries beside `path` that carry the name of one of its snapshot staging directories. */
fn staged_entries(path: &Path) -> Result<Vec<fs::DirEntry>> {
    let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
        return Ok(Vec::new());
    };
    let entries = match fs::read_dir(parent(path)) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let mut staged = Vec::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        if name
            .to_str()
            .is_some_and(|name| temporary_stage_name(name, file_name))
        {
            staged.push(entry);
        }
    }
    Ok(staged)
}

/** A regular file under a copy's name is not a copy, so it stays. `remove_dir_all` removes a link itself and never follows it. */
fn remove_copy(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => Ok(()),
        Ok(_) => Ok(fs::remove_dir_all(path)?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn temporary_stage_name(name: &str, file_name: &str) -> bool {
    let Some(rest) = name.strip_prefix(file_name) else {
        return false;
    };
    let Some(rest) = rest.strip_prefix(".kizunasync-pre-turso.") else {
        return false;
    };
    let Some(body) = rest.strip_suffix(".tmp") else {
        return false;
    };
    let Some((pid, stamp)) = body.split_once('.') else {
        return false;
    };
    !pid.is_empty()
        && !stamp.is_empty()
        && pid.bytes().all(|byte| byte.is_ascii_digit())
        && stamp.bytes().all(|byte| byte.is_ascii_digit())
}

fn absent_main(path: &Path) -> Result<()> {
    if !prior_evidence(path)? {
        return Ok(());
    }
    match path.metadata() {
        Ok(metadata) if metadata.len() == 0 => Err(image_error("zero-length")),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(image_error("missing")),
        Err(error) => Err(error.into()),
    }
}

fn sqlite_page_size(header: &[u8; HEADER_LEN]) -> Option<u64> {
    let raw = u16::from_be_bytes([header[16], header[17]]);
    let page = if raw == 1 { 65_536 } else { u64::from(raw) };
    (page >= 512 && page.is_power_of_two()).then_some(page)
}

pub(crate) struct Migration {
    database: PathBuf,
    marker: PathBuf,
    lock: Option<File>,
}

fn appended(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    name.into()
}

fn digest(path: &Path) -> Result<String> {
    digest_reader(File::open(path)?)
}

fn digest_reader(mut reader: impl Read) -> Result<String> {
    let mut hash = Sha256::new();
    let mut buffer = [0; 8192];
    loop {
        let size = reader.read(&mut buffer)?;
        if size == 0 {
            break;
        }
        hash.update(&buffer[..size]);
    }
    Ok(hex::encode(hash.finalize()))
}

impl Migration {
    pub(crate) fn needs_verification(&self) -> bool {
        self.lock.is_some()
    }
    pub(crate) fn prepare(path: &Path) -> Result<Self> {
        let marker = appended(path, ".kizunasync-turso-v1");
        // Check before Turso can create a replacement, without checkpointing a live WAL.
        if initialized(&marker)? && !hot_journal(path)? {
            committed_image(path)?;
            return Ok(Self {
                database: path.to_path_buf(),
                marker,
                lock: None,
            });
        }

        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(appended(path, ".kizunasync-turso.lock"))?;
        match lock.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => {
                return Err(Error::Busy("another client is opening the database".into()));
            }
            Err(TryLockError::Error(error)) => return Err(Error::Io(error)),
        }
        let migration = Self {
            database: path.to_path_buf(),
            marker,
            lock: Some(lock),
        };
        if hot_journal(path)? {
            preserve(path)?;
            return Err(Error::Value("unfinished SQLite rollback journal; recover this database with the previous app before upgrading to Turso".into()));
        }
        // A previous lock holder may have published the marker.
        if initialized(&migration.marker)? {
            committed_image(path)?;
            return Ok(migration);
        }
        if vacant(path)? {
            absent_main(path)?;
        } else {
            preserve(path)?;
        }
        Ok(migration)
    }

    /** Delete the snapshot and its leftover staging directories. The marker stays, and without a valid one nothing is deleted. */
    pub(crate) fn discard_snapshot(&self) -> Result<()> {
        if !initialized(&self.marker)? {
            return Ok(());
        }
        remove_copy(&appended(&self.database, ".kizunasync-pre-turso"))?;
        for stage in staged_entries(&self.database)? {
            remove_copy(&stage.path())?;
        }
        Ok(())
    }

    pub(crate) fn finish(&self) -> Result<()> {
        // A first open that never wrote a page must stay eligible for initialization.
        if !initialized(&self.marker)? && !no_pages(&self.database)? {
            let temporary = appended(&self.marker, ".tmp");
            if fs::symlink_metadata(&temporary).is_ok_and(|meta| !meta.is_file()) {
                return Err(Error::Value(
                    "invalid temporary Turso migration marker".into(),
                ));
            }
            // A stale staging name may be hard-linked to the database or another replica.
            let mut marker = tempfile::NamedTempFile::new_in(parent(&self.marker))?;
            marker.write_all(MARKER)?;
            marker.as_file().sync_all()?;
            marker.persist(&temporary).map_err(|error| error.error)?;
            fs::rename(temporary, &self.marker)?;
            #[cfg(unix)]
            File::open(parent(&self.marker))?.sync_all()?;
        }
        if let Some(lock) = &self.lock {
            lock.unlock()?;
        }
        Ok(())
    }
}

fn preserve(path: &Path) -> Result<()> {
    let destination = appended(path, ".kizunasync-pre-turso");
    if destination.exists() {
        return verify_snapshot(&destination, Some(path));
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| Error::Value(error.to_string()))?
        .as_nanos();
    let stage = appended(
        path,
        &format!(".kizunasync-pre-turso.{}.{stamp}.tmp", std::process::id()),
    );
    fs::create_dir(&stage)?;
    let result =
        (|| {
            let mut manifest = serde_json::Map::new();
            for (suffix, filename) in FILES {
                let source = appended(path, suffix);
                let metadata = match source.metadata() {
                    Ok(metadata) => metadata,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(error) => return Err(error.into()),
                };
                let target = stage.join(filename);
                fs::copy(&source, &target)?;
                // FlushFileBuffers needs a writable handle on Windows.
                OpenOptions::new().write(true).open(&target)?.sync_all()?;
                let checksum = digest(&target)?;
                let after = source.metadata()?;
                if metadata.len() != after.len()
                    || metadata.modified()? != after.modified()?
                    || checksum != digest(&source)?
                {
                    return Err(Error::Value(
                        "database changed during migration backup; close all other database users"
                            .into(),
                    ));
                }
                manifest.insert(filename.into(), checksum.into());
            }
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(stage.join("manifest.json"))?;
            // Recheck the entire set, including files that appeared while copying.
            for (suffix, filename) in FILES {
                let source = appended(path, suffix);
                match manifest.get(filename) {
                    Some(expected) if expected.as_str() == Some(digest(&source)?.as_str()) => {}
                    None if !source.exists() => {}
                    _ => return Err(Error::Value(
                        "database changed during migration backup; close all other database users"
                            .into(),
                    )),
                }
            }
            serde_json::to_writer(&mut file, &manifest)
                .map_err(|error| Error::Value(error.to_string()))?;
            file.sync_all()?;
            // Windows refuses to rename a directory that holds an open file.
            drop(file);
            verify_snapshot(&stage, None)?;
            #[cfg(unix)]
            File::open(&stage)?.sync_all()?;
            fs::rename(&stage, &destination)?;
            #[cfg(unix)]
            File::open(parent(path))?.sync_all()?;
            Ok(())
        })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&stage);
    }
    result
}

fn verify_snapshot(directory: &Path, retry: Option<&Path>) -> Result<()> {
    let manifest: BTreeMap<String, String> =
        serde_json::from_reader(File::open(directory.join("manifest.json"))?)
            .map_err(|error| Error::Value(format!("invalid migration backup: {error}")))?;
    if !manifest.contains_key("database") {
        return Err(Error::Value("migration backup has no database".into()));
    }
    for (name, expected) in &manifest {
        if !matches!(
            name.as_str(),
            "database" | "database-wal" | "database-shm" | "database-journal"
        ) || digest(&directory.join(name))? != *expected
        {
            return Err(Error::Value("migration backup checksum mismatch".into()));
        }
    }
    if let Some(path) = retry
        && manifest.contains_key("database-wal")
    {
        wal::verify(path, &directory.join("database-wal"))?;
    }
    Ok(())
}

#[cfg(kani)]
mod proofs {
    use super::{HEADER_LEN, sqlite_header_truncated, sqlite_page_size};

    #[kani::proof]
    fn sqlite_header_length() {
        let header: [u8; HEADER_LEN] = kani::any();
        let size: u64 = kani::any();
        let raw = u16::from_be_bytes([header[16], header[17]]);
        let page = match raw {
            1 => 65_536,
            512 | 1024 | 2048 | 4096 | 8192 | 16384 | 32768 => u64::from(raw),
            _ => {
                assert!(sqlite_page_size(&header).is_none());
                assert!(sqlite_header_truncated(&header, size));
                return;
            }
        };
        assert_eq!(sqlite_page_size(&header), Some(page));
        let pages = u32::from_be_bytes([header[28], header[29], header[30], header[31]]);
        let authoritative = header[24..28] == header[92..96];
        let complete = size >= page
            && size & (page - 1) == 0
            && (!authoritative || size >= page * u64::from(pages));
        assert_eq!(sqlite_header_truncated(&header, size), !complete);
    }
}

#[cfg(test)]
mod properties {
    // Test assertions: an unwrap here reports a broken test, not a runtime fault.
    #![allow(clippy::unwrap_used)]

    use super::{
        HEADER_LEN, MARKER, Migration, appended, sqlite_header_truncated, temporary_stage_name,
    };
    use proptest::prelude::*;
    use std::fs;

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(32))]

        #[test]
        fn a_discard_removes_its_own_copies_and_nothing_beside_them(
            stem in "[a-z0-9_-]{1,12}", pid in any::<u32>(), stamp in any::<u64>(),
        ) {
            let dir = tempfile::tempdir().unwrap();
            let database = dir.path().join(format!("{stem}.db"));
            let marker = appended(&database, ".kizunasync-turso-v1");
            fs::write(&marker, MARKER).unwrap();
            let neighbour = dir.path().join(format!("{stem}x.db"));
            let copies = |path: &std::path::Path| {
                [
                    appended(path, ".kizunasync-pre-turso"),
                    appended(path, &format!(".kizunasync-pre-turso.{pid}.{stamp}.tmp")),
                ]
            };
            let regular = appended(&database, &format!(".kizunasync-pre-turso.{stamp}.{pid}.tmp"));
            fs::write(&regular, b"kept").unwrap();
            for copy in copies(&database).iter().chain(&copies(&neighbour)) {
                if copy != &regular {
                    fs::create_dir(copy).unwrap();
                }
            }

            Migration { database: database.clone(), marker: marker.clone(), lock: None }
                .discard_snapshot()
                .unwrap();

            for copy in copies(&database) {
                prop_assert_eq!(copy.exists(), copy == regular);
            }
            for copy in copies(&neighbour) {
                prop_assert!(copy.is_dir());
            }
            prop_assert!(regular.is_file());
            prop_assert!(marker.is_file());
        }
    }

    proptest! {
        #[test]
        fn temporary_stage_name_requires_two_ascii_numbers(
            stem in "[a-zA-Z0-9.+_-]{1,16}", pid in any::<u32>(), stamp in any::<u64>(),
        ) {
            let file = format!("[{stem}].db");
            let stage = |body: &str| format!("{file}.kizunasync-pre-turso.{body}.tmp");
            let valid = stage(&format!("{pid}.{stamp}"));
            prop_assert!(temporary_stage_name(&valid, &file));
            let other = format!("{file}x");
            let extra = format!("{valid}x");
            prop_assert!(!temporary_stage_name(&valid, &other));
            prop_assert!(!temporary_stage_name(&extra, &file));
            for bad in [format!(".{stamp}"), format!("{pid}."), format!("+{pid}.{stamp}"),
                format!("{pid}.-{stamp}"), format!("１.{stamp}"), format!("{pid}.١")] {
                prop_assert!(!temporary_stage_name(&stage(&bad), &file));
            }
        }

        #[test]
        fn only_matching_counters_make_a_page_count_authoritative(
            exponent in 9u8..=16, counter in any::<u32>(), declared in any::<u32>(),
            noise in prop::collection::vec(any::<u8>(), HEADER_LEN), size in any::<u64>()
        ) {
            let page = 1u64 << exponent;
            let raw = if exponent == 16 { 1u16 } else { 1u16 << exponent };
            let mut header = [0; HEADER_LEN];
            header.copy_from_slice(&noise);
            header[..16].copy_from_slice(b"SQLite format 3\0");
            header[16..18].copy_from_slice(&raw.to_be_bytes());
            header[24..28].copy_from_slice(&counter.to_be_bytes());
            header[28..32].copy_from_slice(&declared.to_be_bytes());
            for other in [counter, !counter] {
                header[92..96].copy_from_slice(&other.to_be_bytes());
                let end = page * u64::from(declared);
                for len in [page - 1, page, end, end.saturating_sub(page), size] {
                    let complete = len > 0 && len.is_multiple_of(page)
                        && (counter != other || len / page >= u64::from(declared));
                    prop_assert_eq!(sqlite_header_truncated(&header, len), !complete);
                }
            }
        }
    }
}
