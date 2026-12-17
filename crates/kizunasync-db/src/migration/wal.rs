//! A pre-marker retry must recover the last committed WAL transaction from
//! either the live journal or the checkpointed pages, without replaying a copy
//! over a store that another writer might have changed.

use super::{appended, digest_reader, parent};
use crate::{Connection, Error, Result, Value};
use std::{
    collections::BTreeMap,
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
};
use turso_core::storage::sqlite3_ondisk::{PageSize, WalHeader, checksum_wal, read_u32};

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

fn frame_offsets(wal: &mut File, commit: &Commit) -> Result<BTreeMap<u32, u64>> {
    let page_size = u64::from(commit.page_size);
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
    Ok(offsets)
}

struct Image {
    main: File,
    wal: Option<File>,
    offsets: BTreeMap<u32, u64>,
}

impl Image {
    fn read_page(&mut self, page: u32, bytes: &mut [u8]) -> Result<bool> {
        let (file, offset) = match (&mut self.wal, self.offsets.get(&page)) {
            (Some(wal), Some(&offset)) => (wal, offset),
            _ => (&mut self.main, u64::from(page - 1) * bytes.len() as u64),
        };
        file.seek(SeekFrom::Start(offset))?;
        match file.read_exact(bytes) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => Ok(false),
            Err(error) => Err(error.into()),
        }
    }
}

// Readers resolve a committed WAL frame before the corresponding main page.
// A shorter log is safe only if the two resulting images still agree.
fn same_image(snapshot: &mut Image, current: &mut Image, commit: &Commit) -> Result<bool> {
    let mut expected = vec![0; commit.page_size as usize];
    let mut actual = vec![0; expected.len()];
    for page in 1..=commit.pages {
        if !snapshot.read_page(page, &mut expected)?
            || !current.read_page(page, &mut actual)?
            || expected != actual
        {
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
    let mut current = Image {
        main: File::open(path)?,
        wal: None,
        offsets: BTreeMap::new(),
    };
    let length = u64::from(commit.pages) * u64::from(commit.page_size);
    let main_size = current.main.metadata()?.len();
    let mut same_size = false;
    if main_size >= length && main_size.is_multiple_of(u64::from(commit.page_size)) {
        let mut header = [0; super::HEADER_LEN];
        current.main.read_exact(&mut header)?;
        same_size = super::sqlite_page_size(&header) == Some(u64::from(commit.page_size))
            && super::header_pages(&header).map_or(main_size == length, |pages| {
                pages == u64::from(commit.pages)
            });
    }
    if live.try_exists()? {
        wal.rewind()?;
        if digest_reader(File::open(&live)?.take(commit.end))?
            == digest_reader((&mut wal).take(commit.end))?
        {
            return Ok(());
        }
        let mut overlay = File::open(live)?;
        if let Some(last) = last_commit(&mut overlay)? {
            same_size = last.page_size == commit.page_size && last.pages == commit.pages;
            current.offsets = frame_offsets(&mut overlay, &last)?;
            current.wal = Some(overlay);
        }
    }
    if same_size {
        let mut snapshot = Image {
            main: File::open(saved.with_file_name("database"))?,
            offsets: frame_offsets(&mut wal, &commit)?,
            wal: Some(wal),
        };
        if same_image(&mut snapshot, &mut current, &commit)? {
            return Ok(());
        }
    }
    if main_size >= length {
        let preserved = schema_upgrade_preserved_rows(path, saved).map_err(|reason| {
            Error::Value(format!("committed WAL is incomplete or changed; could not verify the schema upgrade: {reason}"))
        })?;
        if preserved {
            return Ok(());
        }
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
    let version =
        |connection: &Connection| connection.query_row(schema, [], |row| row.get::<_, i64>(0));
    if version(&original)? == version(&current)? {
        return Ok(false);
    }
    let tables = original
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>>>()?;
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

fn recovered_copy(src: &Path, dst: &Path) -> Result<Connection> {
    std::fs::copy(src, dst)?;
    let wal = appended(src, "-wal");
    if wal.try_exists()? {
        std::fs::copy(wal, appended(dst, "-wal"))?;
    }
    let text = dst
        .to_str()
        .ok_or_else(|| Error::Value("invalid migration copy path".into()))?;
    Connection::open_without_migration(text)
}

fn same_rows(original: &Connection, current: &Connection, name: &str) -> Result<bool> {
    let table = name.replace('"', r#""""#);
    let sql = format!(r#"SELECT rowid, * FROM "{table}" ORDER BY rowid"#);
    let mut before = original.prepare(&sql)?;
    let mut after = current.prepare(&sql)?;
    // Older attachment tables can acquire an error_code column during init.
    if !after.column_names().starts_with(&before.column_names()) {
        return Ok(false);
    }
    let mut before = before.query([])?;
    let mut after = after.query([])?;
    while let Some(row) = before.next()? {
        let Some(actual) = after.next()? else {
            return Ok(false);
        };
        let mut actual = actual.values().map(Value::from);
        if !row
            .values()
            .map(Value::from)
            .all(|value| actual.next() == Some(value))
        {
            return Ok(false);
        }
    }
    Ok(after.next()?.is_none())
}
