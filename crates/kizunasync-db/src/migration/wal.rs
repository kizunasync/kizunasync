//! A pre-marker retry must recover the last committed WAL transaction from
//! either the live journal or the checkpointed pages, without replaying a copy
//! over a store that another writer might have changed.

use super::{appended, digest_reader, parent};
use crate::{Error, Result, wait};
use std::{
    collections::BTreeMap,
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
};
use turso::core::storage::sqlite3_ondisk::{PageSize, WalHeader, checksum_wal, read_u32};

const HEADER: usize = 32;
const FRAME: usize = 24;

struct Commit {
    end: u64,
    pages: u32,
    page_size: u32,
}

fn last_commit(file: &mut File) -> Result<Option<Commit>> {
    let size = file.metadata()?.len();
    if size <= HEADER as u64 {
        return Ok(None);
    }
    let mut bytes = [0; HEADER];
    file.read_exact(&mut bytes)?;
    let header = WalHeader {
        magic: read_u32(&bytes, 0),
        page_size: read_u32(&bytes, 8),
        ..WalHeader::default()
    };
    let native = cfg!(target_endian = "big") == (header.magic & 1 != 0);
    let mut sum = checksum_wal(&bytes[..24], &header, (0, 0), native);
    if !matches!(header.magic, 0x377f_0682 | 0x377f_0683)
        || PageSize::new(header.page_size).is_none()
        || sum != (read_u32(&bytes, 24), read_u32(&bytes, 28))
    {
        return Err(Error::Value("invalid migration WAL header".into()));
    }

    let mut frame = vec![0; FRAME + header.page_size as usize];
    let mut end = HEADER as u64;
    let mut commit = None;
    // Match Turso recovery: stale salts, a torn frame or a partial final
    // transaction cannot extend the committed prefix.
    while size - end >= frame.len() as u64 {
        file.read_exact(&mut frame)?;
        if read_u32(&frame, 0) == 0 || frame[8..16] != bytes[16..24] {
            break;
        }
        sum = checksum_wal(&frame[..8], &header, sum, native);
        sum = checksum_wal(&frame[FRAME..], &header, sum, native);
        if sum != (read_u32(&frame, 16), read_u32(&frame, 20)) {
            break;
        }
        end += frame.len() as u64;
        let pages = read_u32(&frame, 4);
        if pages != 0 {
            commit = Some(Commit {
                end,
                pages,
                page_size: header.page_size,
            });
        }
    }
    Ok(commit)
}

fn checkpointed(wal: &mut File, main: &mut File, commit: &Commit) -> Result<bool> {
    let page_size = u64::from(commit.page_size);
    if main.metadata()?.len() < page_size * u64::from(commit.pages) {
        return Ok(false);
    }
    // Only the last committed version of each surviving page reaches the main file.
    let mut offsets = BTreeMap::new();
    let mut offset = HEADER as u64;
    while offset < commit.end {
        wal.seek(SeekFrom::Start(offset))?;
        let mut number = [0; 4];
        wal.read_exact(&mut number)?;
        let page = u32::from_be_bytes(number);
        if (1..=commit.pages).contains(&page) {
            offsets.insert(page, offset + FRAME as u64);
        }
        offset += FRAME as u64 + page_size;
    }
    let mut expected = vec![0; commit.page_size as usize];
    let mut actual = vec![0; expected.len()];
    for (page, position) in offsets {
        wal.seek(SeekFrom::Start(position))?;
        wal.read_exact(&mut expected)?;
        main.seek(SeekFrom::Start(u64::from(page - 1) * page_size))?;
        main.read_exact(&mut actual)?;
        if expected != actual {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(super) fn verify(path: &Path, saved: &Path) -> Result<()> {
    let mut wal = File::open(saved)?;
    let Some(commit) = last_commit(&mut wal)? else {
        return Ok(());
    };
    let live = appended(path, "-wal");
    let mut overlay = false;
    if live.try_exists()? {
        wal.rewind()?;
        if digest_reader(File::open(&live)?.take(commit.end))?
            == digest_reader((&mut wal).take(commit.end))?
        {
            return Ok(());
        }
        // A prior commit in a shortened WAL can shadow newer pages in the main file.
        overlay = last_commit(&mut File::open(&live)?)?.is_some();
    }
    if !overlay && checkpointed(&mut wal, &mut File::open(path)?, &commit)? {
        return Ok(());
    }
    if File::open(path)?.metadata()?.len() >= u64::from(commit.pages) * u64::from(commit.page_size)
        && schema_upgrade_preserved_rows(path, saved).map_err(|reason| Error::Value(format!("committed WAL is incomplete or changed; could not verify the schema upgrade: {reason}")))? {
        return Ok(());
    }
    Err(Error::Value(
        "committed WAL is incomplete or changed; inspect the preserved database before retrying"
            .into(),
    ))
}

// An index build can checkpoint a new schema page before marker publication.
// Opening private copies lets Turso resolve both WAL overlays without modifying
// either the backup or the live database on a failed retry.
fn schema_upgrade_preserved_rows(path: &Path, saved: &Path) -> Result<bool> {
    let mut scratch = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        scratch.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let scratch = scratch.tempdir_in(parent(path))?;
    let original = recovered_copy(
        &saved.with_file_name("database"),
        &scratch.path().join("before"),
    )?;
    let current = recovered_copy(path, &scratch.path().join("after"))?;
    let schema = "PRAGMA schema_version";
    if wait(wait(original.query(schema, ()))?.next())?
        == wait(wait(current.query(schema, ()))?.next())?
    {
        return Ok(false);
    }
    let mut tables = Vec::new();
    {
        let mut names =
            wait(original.query("SELECT name FROM sqlite_schema WHERE type = 'table'", ()))?;
        while let Some(row) = wait(names.next())? {
            tables.push(row.get::<String>(0)?);
        }
    }
    if !tables.iter().any(|name| name == "_kizunasync_outbox") {
        return Ok(false);
    }
    for name in tables {
        if !same_rows(&original, &current, &name)? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn recovered_copy(src: &Path, dst: &Path) -> Result<turso::Connection> {
    std::fs::copy(src, dst)?;
    let wal = appended(src, "-wal");
    if wal.try_exists()? {
        std::fs::copy(wal, appended(dst, "-wal"))?;
    }
    let text = dst
        .to_str()
        .ok_or_else(|| Error::Value("invalid migration copy path".into()))?;
    let db = wait(turso::Builder::new_local(text).build())?;
    Ok(db.connect()?)
}

fn same_rows(
    original: &turso::Connection,
    current: &turso::Connection,
    name: &str,
) -> Result<bool> {
    let table = name.replace('"', r#""""#);
    let sql = format!(r#"SELECT rowid, * FROM "{table}" ORDER BY rowid"#);
    let mut before = wait(original.query(&sql, ()))?;
    let mut after = wait(current.query(&sql, ()))?;
    // Older attachment tables can acquire an error_code column during init.
    if !after.column_names().starts_with(&before.column_names()) {
        return Ok(false);
    }
    while let Some(row) = wait(before.next())? {
        let Some(actual) = wait(after.next())? else {
            return Ok(false);
        };
        for index in 0..row.column_count() {
            if row.get_value(index)? != actual.get_value(index)? {
                return Ok(false);
            }
        }
    }
    Ok(wait(after.next())?.is_none())
}
