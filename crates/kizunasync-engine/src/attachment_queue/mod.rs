//! Durable attachment upload queue: enqueue → claim → transfer →
//! progress/synced|failed|orphaned|evicted.
//!
//! Bytes travel through the injected [`Transfer`] port; durable state lives in
//! `_kizunasync_attachments` via [`LocalStore`]. A kill resumes from the session in
//! `tus_url`, at the offset the server reports.

use crate::error_catalog::{
    ATTACHMENT_HASH_MISMATCH, ATTACHMENT_NOT_YET_AVAILABLE, ATTACHMENT_TRANSFER_TIMEOUT,
    ATTACHMENT_UPLOAD_EXPIRED, STORE, TRANSFER,
};
#[cfg(not(target_arch = "wasm32"))]
use crate::row_key::lowercase_uuid_text;
use crate::{EngineError, SyncEngine};
#[cfg(not(target_arch = "wasm32"))]
use kizunasync_protocol::Op;
#[cfg(not(target_arch = "wasm32"))]
use kizunasync_store::LocalMutation;
use kizunasync_store::{AttachmentEntry, AttachmentFailure, AttachmentState};
use kizunasync_transfer::TransferError;
#[cfg(not(target_arch = "wasm32"))]
use kizunasync_transfer::{atomic_write, sha256_hex};
use serde::{Deserialize, Serialize};
#[cfg(not(target_arch = "wasm32"))]
use serde_json::{Map, Value};
use std::collections::HashMap;
#[cfg(not(target_arch = "wasm32"))]
use std::fs;
#[cfg(not(target_arch = "wasm32"))]
use std::path::{Component, Path, PathBuf};

/// In-process file bytes provider for tests and host adapters (maps `local_path` → bytes).
pub trait AttachmentBytes: Send + Sync {
    /// The bytes cached at `local_path`.
    ///
    /// # Errors
    /// [`kizunasync_transfer::TransferError::LocalBytesMissing`] when nothing is at
    /// that path. The queue charges it an attempt like any other failure.
    fn read_local(&self, local_path: &str) -> Result<Vec<u8>, EngineError>;
}

/// Simple path→bytes map for unit tests.
#[derive(Default)]
#[non_exhaustive]
pub struct MapAttachmentBytes {
    /// The path-to-bytes map this provider reads.
    pub files: std::sync::Mutex<HashMap<String, Vec<u8>>>,
}

impl MapAttachmentBytes {
    /// An empty provider.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Record `bytes` at `path`, replacing whatever was there.
    pub fn insert(&self, path: impl Into<String>, bytes: Vec<u8>) {
        self.files
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(path.into(), bytes);
    }
}

impl AttachmentBytes for MapAttachmentBytes {
    fn read_local(&self, local_path: &str) -> Result<Vec<u8>, EngineError> {
        let g = self
            .files
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        g.get(local_path).cloned().ok_or_else(|| {
            EngineError::Transfer(TransferError::LocalBytesMissing {
                path: local_path.to_string(),
            })
        })
    }
}

/// Filesystem reader for real host paths.
pub struct FsAttachmentBytes;

impl AttachmentBytes for FsAttachmentBytes {
    #[cfg(not(target_arch = "wasm32"))]
    fn read_local(&self, local_path: &str) -> Result<Vec<u8>, EngineError> {
        std::fs::read(Path::new(local_path)).map_err(|_| {
            EngineError::Transfer(TransferError::LocalBytesMissing {
                path: local_path.to_string(),
            })
        })
    }

    /// Bytes are host-side on wasm; there is no local filesystem to read from.
    #[cfg(target_arch = "wasm32")]
    fn read_local(&self, _local_path: &str) -> Result<Vec<u8>, EngineError> {
        Err(EngineError::AttachmentPortsMissing)
    }
}

/// Where one attachment reference stands right now.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[non_exhaustive]
pub struct AttachmentStatus {
    /// The queue row's lifecycle state, or [`AttachmentState::Missing`] when no
    /// row carries the reference.
    pub state: AttachmentState,
    /// Bytes transferred so far.
    pub progress: i64,
    /// The last failure's message, when there was one.
    pub error: Option<String>,
    /// The sandbox path holding the bytes, when they are local.
    pub local_path: Option<String>,
    /// Whether the transfer budget stopped this reference for good. A `failed`
    /// row is retried by the next drive; a permanent one waits for the app.
    pub permanent: bool,
    /// The engine catalog code of the last recorded failure, `None` while the
    /// row records none.
    pub error_code: Option<String>,
}

/// Thin-client `from_file` result: the Storage object key plus sandbox metadata.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[non_exhaustive]
pub struct FromFileResult {
    /// The Storage object key the row's column carries.
    pub reference: String,
    /// The imported file's content hash.
    pub sha256: String,
    /// The imported file's byte length.
    pub size: i64,
    /// The media type the upload declares.
    pub media_type: String,
    /// The sandbox path holding the bytes.
    pub local_path: String,
}

#[cfg(not(target_arch = "wasm32"))]
fn ext_for_mime(mime: &str) -> &'static str {
    match mime {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/heic" => "heic",
        "application/pdf" => "pdf",
        _ => "bin",
    }
}

/// The media type a reference's extension names, `None` for one outside the
/// list: the reverse of [`ext_for_mime`].
#[cfg(not(target_arch = "wasm32"))]
fn mime_for_ext(reference: &str) -> Option<&'static str> {
    let (_, ext) = reference.rsplit_once('.')?;
    match ext.to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "heic" => Some("image/heic"),
        "pdf" => Some("application/pdf"),
        _ => None,
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn sandbox_content_path(root: &Path, sha256: &str) -> PathBuf {
    root.join("content").join(sha256)
}

/// Where a download of the object whose content hash is `sha256` lands: the
/// hash alone names the file, never the reference a peer chose.
#[cfg(not(target_arch = "wasm32"))]
pub(super) fn sandbox_download_path(root: &Path, sha256: &str) -> PathBuf {
    root.join("downloads").join(sha256)
}

/// Where a stored path may be used, judged from the trusted root without
/// reading a payload and without following a symlink under that root.
#[cfg(not(target_arch = "wasm32"))]
enum Relocation {
    /// Not an engine-managed sandbox path. The host adapter keeps it.
    Host,
    /// A regular file already at the current root, reached through real directories.
    Current,
    /// A regular file under the current root for a path recorded elsewhere.
    /// The bytes are not hashed yet.
    Candidate(PathBuf),
    /// The managed file at the current root is absent, and its directory is real.
    Absent,
    /// A symlink, an escape, or a moved path with nothing safe under the current root.
    Blocked,
}

/// What one upload drive may do with a row. Metadata only: the payload is read later.
#[cfg(not(target_arch = "wasm32"))]
enum UploadSource {
    /// Read `path` once. `verify` hashes that payload before it is sent or adopted.
    Read { path: String, verify: bool },
    /// Do not claim and do not read.
    Skip,
}

/// A managed file under the trusted root, after each component was checked.
#[cfg(not(target_arch = "wasm32"))]
enum ManagedEntry {
    File(PathBuf),
    /// The directory or the leaf is a symlink, or is not the expected type.
    Unsafe,
    /// A real parent is missing the next component. Nothing was followed.
    Missing,
}

/// The managed directory and digest at the end of `path`: `content/<sha256>`
/// or `downloads/<sha256>`. Any other shape belongs to the host adapter.
#[cfg(not(target_arch = "wasm32"))]
fn managed_tail(path: &Path) -> Option<(&'static str, &str)> {
    let digest = path.file_name()?.to_str()?;
    if !is_sha256(digest) {
        return None;
    }

    let directory = match path.parent()?.file_name()?.to_str()? {
        "content" => "content",
        "downloads" => "downloads",
        _ => return None,
    };
    Some((directory, digest))
}

/// Whether `stored` is exactly `root/<directory>/<digest>`, with no `..`.
#[cfg(not(target_arch = "wasm32"))]
fn path_is_current(root: &Path, stored: &Path, directory: &str, digest: &str) -> bool {
    let Ok(relative) = stored.strip_prefix(root) else {
        return false;
    };
    let mut parts = relative.components();
    matches!(
        (parts.next(), parts.next(), parts.next()),
        (
            Some(Component::Normal(dir)),
            Some(Component::Normal(file)),
            None
        ) if dir == std::ffi::OsStr::new(directory) && file == std::ffi::OsStr::new(digest)
    )
}

/// Whether `path` lexically steps out of its own prefix.
#[cfg(not(target_arch = "wasm32"))]
fn lexical_parent(path: &Path) -> bool {
    path.components()
        .any(|component| matches!(component, Component::ParentDir))
}

/// `root/directory/digest` without following a symlink in either component.
/// `lstat` of the leaf is skipped when `directory` itself is a symlink, because
/// that call would resolve the link and stat a file outside the sandbox.
#[cfg(not(target_arch = "wasm32"))]
fn managed_entry(root: &Path, directory: &str, digest: &str) -> ManagedEntry {
    let directory_path = root.join(directory);
    match fs::symlink_metadata(&directory_path) {
        Ok(meta) if meta.file_type().is_dir() => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return ManagedEntry::Missing,
        _ => return ManagedEntry::Unsafe,
    }

    let file_path = directory_path.join(digest);
    match fs::symlink_metadata(&file_path) {
        Ok(meta) if meta.file_type().is_file() => ManagedEntry::File(file_path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => ManagedEntry::Missing,
        _ => ManagedEntry::Unsafe,
    }
}

/// Whether every component of `path` below `root` is a real directory until the
/// leaf, which is a regular file. A symlink at any component refuses the path
/// before the next component is looked up.
#[cfg(not(target_arch = "wasm32"))]
fn reachable_regular_file(root: &Path, path: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(root) else {
        return false;
    };
    let mut cursor = root.to_path_buf();
    let mut parts = relative.components().peekable();
    if parts.peek().is_none() {
        return false;
    }

    while let Some(component) = parts.next() {
        let Component::Normal(name) = component else {
            return false;
        };
        cursor.push(name);
        let Ok(meta) = fs::symlink_metadata(&cursor) else {
            return false;
        };
        if meta.file_type().is_symlink() {
            return false;
        }
        let last = parts.peek().is_none();
        if last {
            return meta.file_type().is_file();
        }
        if !meta.file_type().is_dir() {
            return false;
        }
    }
    false
}

#[cfg(not(target_arch = "wasm32"))]
fn content_matches(path: &Path, digest: &str) -> bool {
    kizunasync_transfer::sha256_file(path).is_ok_and(|hash| hash == digest)
}

#[cfg(not(target_arch = "wasm32"))]
fn import_content(root: &Path, digest: &str, bytes: &[u8]) -> Result<PathBuf, EngineError> {
    let sandbox = sandbox_content_path(root, digest);
    match managed_entry(root, "content", digest) {
        ManagedEntry::Unsafe => {
            return Err(EngineError::Transfer(TransferError::LocalIo {
                detail: format!(
                    "attachment content directory is not a real directory under {}",
                    root.display()
                ),
            }));
        }
        ManagedEntry::File(path) if !content_matches(&path, digest) => {
            return Err(EngineError::Transfer(TransferError::HashMismatch {
                path: path.display().to_string(),
            }));
        }
        ManagedEntry::File(_) => {}
        ManagedEntry::Missing => atomic_write(&sandbox, bytes)?,
    }

    Ok(sandbox)
}

/// Delete `path` only when a component walk from `root` reached a regular file.
#[cfg(not(target_arch = "wasm32"))]
fn remove_sandbox_file(root: &Path, path: &Path) {
    if reachable_regular_file(root, path) {
        let _ = fs::remove_file(path);
    }
}

/// The file a vacuum may delete for `stored`. A managed path from another root
/// deletes the verified file under `root` and never the old location. A symlink
/// directory deletes nothing, including the file it would point at.
#[cfg(not(target_arch = "wasm32"))]
fn sandbox_file_to_release(root: &Path, stored: &Path, trusted: Option<&str>) -> Option<PathBuf> {
    if let Some((directory, digest)) = managed_tail(stored) {
        return match managed_entry(root, directory, digest) {
            ManagedEntry::File(path)
                if trusted == Some(digest) && content_matches(&path, digest) =>
            {
                Some(path)
            }
            ManagedEntry::File(_) | ManagedEntry::Unsafe | ManagedEntry::Missing => None,
        };
    }
    reachable_regular_file(root, stored).then(|| stored.to_path_buf())
}

/// Whether `text` is a uuid in its hyphenated form (8-4-4-4-12 hex digits):
/// the only shape an import accepts for the owner and primary key its
/// reference is built from.
#[cfg(not(target_arch = "wasm32"))]
fn is_uuid(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

/// Whether `text` is a SHA-256 digest in the lowercase hex every host
/// records, and so safe to name a file after.
#[cfg(not(target_arch = "wasm32"))]
pub(super) fn is_sha256(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Whether Storage refused the transfer for its session: no token to send,
/// or a 401. The claim is released uncharged, because the next session can
/// succeed where this one could not.
pub(super) const fn refused_the_session(error: &TransferError) -> bool {
    matches!(error, TransferError::Unauthorized) || matches!(error.status(), Some(401))
}

/// Whether the host refused the transfer with a client error no retry can
/// change, the way tus-js-client classifies one: every 4xx except 401 (the
/// session), 403 (a policy that can clear once the row is pushed), 409 and
/// 423. The row stops for good.
fn ends_for_good(error: &TransferError) -> bool {
    match error.status() {
        Some(401 | 403 | 409 | 423) | None => false,
        Some(status) => (400..500).contains(&status),
    }
}

/// The engine catalog code a failed transfer records beside its message.
pub(super) const fn failure_code(error: &TransferError) -> &'static str {
    match error {
        TransferError::SessionExpired | TransferError::SessionRefused { .. } => {
            ATTACHMENT_UPLOAD_EXPIRED
        }
        TransferError::TimedOut { .. } => ATTACHMENT_TRANSFER_TIMEOUT,
        TransferError::NotYetAvailable => ATTACHMENT_NOT_YET_AVAILABLE,
        TransferError::HashMismatch { .. } => ATTACHMENT_HASH_MISMATCH,
        TransferError::LocalIo { .. }
        | TransferError::LocalBytesMissing { .. }
        | TransferError::FilesystemUnavailable => STORE,
        _ => TRANSFER,
    }
}

/// Whether `error` ends the resumable session the row persisted: the host
/// lost it or refused it, so resuming it again can only fail the same way.
const fn ends_the_session(error: &TransferError) -> bool {
    matches!(
        error,
        TransferError::SessionExpired | TransferError::SessionRefused { .. }
    )
}

/// The text a failed transfer leaves on its row. A condition the engine
/// catalog names starts with its code, the one the `TypeScript` adapters set
/// on the same condition, so an app reads one vocabulary on every host.
fn failure_text(reference: &str, error: &TransferError) -> String {
    let detail = format!("{reference}: {error}");
    match error {
        TransferError::SessionExpired | TransferError::SessionRefused { .. } => {
            EngineError::AttachmentUploadExpired(detail).to_string()
        }
        TransferError::TimedOut { .. } => {
            EngineError::AttachmentTransferTimeout(detail).to_string()
        }
        TransferError::NotYetAvailable => {
            EngineError::AttachmentNotYetAvailable(detail).to_string()
        }
        TransferError::HashMismatch { .. } => {
            EngineError::AttachmentHashMismatch(detail).to_string()
        }
        _ => error.to_string(),
    }
}

/// One durable upload job. Deserializable so the host / NAPI edges stay pure type mapping.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnqueueUpload {
    /// The Storage object key this job uploads to.
    pub reference: String,
    /// The transfer session identifier a resume continues.
    pub upload_id: String,
    /// The owning row's table.
    pub table: String,
    /// The owning row's primary key.
    pub pk: String,
    /// The owning row's column that carries the reference.
    pub column: String,
    /// The Storage bucket.
    pub bucket: String,
    /// The owner column's value, which scopes the object key.
    pub owner: String,
    /// The sandbox path holding the bytes to send.
    pub local_path: String,
    /// The object's byte length.
    pub size: i64,
    /// The content hash, when the caller already computed it.
    #[serde(default)]
    pub sha256: Option<String>,
    /// The media type, when the caller knows it.
    #[serde(default)]
    pub content_type: Option<String>,
}

impl SyncEngine {
    /// Enqueue a durable upload job (does not start transfer until [`Self::drive_attachment_queue`]).
    ///
    /// # Errors
    /// [`EngineError::Store`] when the job cannot be written.
    pub fn enqueue_upload(&self, job: EnqueueUpload) -> Result<(), EngineError> {
        let now = (self.deps.now)();
        self.store.enqueue_attachment(&AttachmentEntry {
            reference: job.reference,
            upload_id: job.upload_id,
            table: job.table,
            pk: job.pk,
            column: job.column,
            bucket: job.bucket,
            owner: job.owner,
            sha256: job.sha256,
            content_type: job.content_type,
            size: Some(job.size),
            local_path: Some(job.local_path),
            direction: "upload".into(),
            state: AttachmentState::Queued,
            in_flight: false,
            fingerprint: None,
            progress: 0,
            attempts: 0,
            permanent: false,
            chunk_offset: 0,
            tus_url: None,
            error: None,
            created_at: now.clone(),
            updated_at: now,
            error_code: None,
        })?;
        Ok(())
    }

    // MARK: - The embedder-driven queue
    //
    // An embedder that owns the byte ports, the `TypeScript` attachment queue
    // behind `IFileStore` / `ITransfer`, drives the transfer itself and needs
    // only the durable rows. These are deliberately thin: the store stays the
    // single writer of `_kizunasync_attachments` on every bridge, so a client cannot
    // end up with two queues disagreeing about what is in flight.

    /// Insert or re-enqueue one job. A re-enqueue of a known ref is a FRESH job
    /// (see [`kizunasync_store::LocalStore::put_attachment`]).
    ///
    /// # Errors
    /// [`EngineError::Store`] when the row cannot be written.
    pub fn put_attachment(&self, entry: &AttachmentEntry) -> Result<(), EngineError> {
        Ok(self.store.put_attachment(entry)?)
    }

    /// One queue row, or `None` when no row carries `reference`.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the row cannot be read.
    pub fn get_attachment(&self, reference: &str) -> Result<Option<AttachmentEntry>, EngineError> {
        Ok(self.store.get_attachment(reference)?)
    }

    /// Every drainable job for one direction. Unbounded on purpose: the caller
    /// walks the whole queue per drive, and a cap here would silently strand the
    /// tail of a large backlog.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the rows cannot be read.
    pub fn pending_attachments(
        &self,
        direction: &str,
    ) -> Result<Vec<AttachmentEntry>, EngineError> {
        Ok(self.store.list_pending_attachments(direction, usize::MAX)?)
    }

    /// Claim a job for the embedder's transfer; `false` when another driver holds
    /// it, the row is gone, or the transfer budget just stopped it.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the claim cannot be written.
    pub fn claim_attachment(
        &self,
        reference: &str,
        state: AttachmentState,
    ) -> Result<bool, EngineError> {
        self.claim_attachment_for_embedder(reference, state, None)
    }

    /// Claim like [`Self::claim_attachment`]. `repair_upload_id` repairs a synced
    /// row with that upload id into a fresh download; `None` keeps the plain claim.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the claim cannot be written.
    pub(crate) fn claim_attachment_for_embedder(
        &self,
        reference: &str,
        state: AttachmentState,
        repair_upload_id: Option<&str>,
    ) -> Result<bool, EngineError> {
        let now = (self.deps.now)();
        let claimed = match repair_upload_id {
            Some(id) if state == AttachmentState::Downloading => {
                self.store.claim_synced_repair(reference, &now, id)?
            }
            Some(_) => return Ok(false),
            None => self
                .store
                .claim_attachment_without_attempt(reference, state, &now)?,
        };
        self.keep_claim_within_budget(reference, claimed, &now)
    }

    /// Whether a landed claim survives the transfer budget. A row that has
    /// already consumed the configured attempts is stopped here instead of
    /// driven: the object no attempt will move otherwise keeps every later drive
    /// busy re-sending it, and the app has no way to see that it never will.
    ///
    /// Takes the claim's own answer so the budget is charged once, at the one
    /// moment a transfer is about to start.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the permanent failure cannot be written.
    pub(super) fn keep_claim_within_budget(
        &self,
        reference: &str,
        claimed: Option<i64>,
        now: &str,
    ) -> Result<bool, EngineError> {
        let Some(consumed) = claimed else {
            return Ok(false);
        };
        if consumed < self.config.attachment_attempts {
            return Ok(true);
        }
        self.store
            .fail_attachment_permanently(reference, consumed, now)?;
        Ok(false)
    }

    /// Whether this engine's own queue may reach Storage now: the host set a
    /// token that names a user, and the store is not soft-blocked. A blocked
    /// store's queue may belong to another user than the session.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the owner or the block cannot be read or
    /// written.
    pub(super) fn attachments_reach_storage(&self) -> Result<bool, EngineError> {
        Ok(self.has_session() && !self.blocks_network()?)
    }

    /// Settle a claimed transfer that `error` ended: a refused session
    /// releases the claim and refunds the attempt it charged, a client error
    /// no retry can change stops the row for good, and anything else fails
    /// it for the next drive. A failure records its message and its catalog
    /// code. A resumable session the host lost or refused is dropped first,
    /// so the next attempt opens a new one.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the row cannot be written.
    pub(super) fn record_transfer_failure(
        &self,
        entry: &AttachmentEntry,
        error: &TransferError,
        now: &str,
    ) -> Result<(), EngineError> {
        if let TransferError::Interrupted { offset } = error {
            let confirmed = i64::try_from(*offset).unwrap_or(i64::MAX);
            self.store
                .record_upload_progress(&entry.reference, confirmed, None, now)?;
        }
        if ends_the_session(error) {
            self.store.drop_attachment_session(&entry.reference, now)?;
        }
        if refused_the_session(error) {
            let mut release = kizunasync_protocol::ColumnValues::new();
            release.insert(
                "state".into(),
                serde_json::Value::String(AttachmentState::Queued.as_str().into()),
            );
            release.insert("in_flight".into(), serde_json::Value::Bool(false));
            release.insert("attempts".into(), entry.attempts.into());
            release.insert("error".into(), serde_json::Value::Null);
            release.insert("error_code".into(), serde_json::Value::Null);
            return Ok(self
                .store
                .update_attachment(&entry.reference, &release, now)?);
        }

        let message = failure_text(&entry.reference, error);
        if !ends_for_good(error) {
            let failure = AttachmentFailure {
                message: &message,
                code: failure_code(error),
            };
            return Ok(self.store.update_attachment_state(
                &entry.reference,
                AttachmentState::Failed,
                false,
                Some(failure),
                now,
            )?);
        }

        let mut stop = kizunasync_protocol::ColumnValues::new();
        stop.insert(
            "state".into(),
            serde_json::Value::String(AttachmentState::Failed.as_str().into()),
        );
        stop.insert("in_flight".into(), serde_json::Value::Bool(false));
        stop.insert("permanent".into(), serde_json::Value::Bool(true));
        stop.insert("error".into(), serde_json::Value::String(message));
        stop.insert(
            "error_code".into(),
            serde_json::Value::String(failure_code(error).into()),
        );
        Ok(self.store.update_attachment(&entry.reference, &stop, now)?)
    }

    /// Fail a claimed row on a local file-system fault: `STORE`, retried by
    /// the next drive.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the row cannot be written.
    pub(super) fn record_local_failure(
        &self,
        reference: &str,
        message: &str,
        now: &str,
    ) -> Result<(), EngineError> {
        let failure = AttachmentFailure {
            message,
            code: STORE,
        };
        Ok(self.store.update_attachment_state(
            reference,
            AttachmentState::Failed,
            false,
            Some(failure),
            now,
        )?)
    }

    /// Claim one job for THIS engine's own drive loop, charging it an attempt,
    /// under the same budget the embedder-driven claim answers to.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the claim cannot be written.
    pub(super) fn claim_for_drive(
        &self,
        reference: &str,
        next_state: AttachmentState,
        now: &str,
    ) -> Result<bool, EngineError> {
        let claimed = self.store.claim_attachment(reference, next_state, now)?;
        self.keep_claim_within_budget(reference, claimed, now)
    }

    /// Hand one stopped reference back to the queue: the budget is forgiven and
    /// the next drive picks the row up again. A `synced`, `orphaned` or
    /// `evicted` row has no transfer to retry and stays as it is. `false` when
    /// no row carries the reference.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the row cannot be written.
    pub fn retry_attachment(&self, reference: &str) -> Result<bool, EngineError> {
        let now = (self.deps.now)();
        Ok(self.store.retry_attachment(reference, &now)?)
    }

    /// Stop one transfer at the app's request. A row that was retryable stays so,
    /// a row stopped for good waits for a retry, and canceling costs no attempt.
    /// A `synced`, `orphaned` or `evicted` row has no transfer to stop and stays
    /// as it is. `false` when no row carries the reference.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the row cannot be written.
    pub fn cancel_attachment(&self, reference: &str) -> Result<bool, EngineError> {
        let now = (self.deps.now)();
        // An engine with its own transfer port charged the attempt at the claim.
        Ok(self
            .store
            .cancel_attachment(reference, self.transfer.is_some(), &now)?)
    }

    /// Forget one reference entirely and answer the sandbox path whose bytes the
    /// host still has to delete (this engine owns no file port on every target).
    ///
    /// # Errors
    /// [`EngineError::Store`] when the row cannot be read or deleted.
    pub fn remove_attachment(&self, reference: &str) -> Result<Option<String>, EngineError> {
        Ok(self.store.remove_attachment(reference)?)
    }

    /// Apply `patch` to one queue row and stamp it now.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the row cannot be written.
    pub fn patch_attachment(
        &self,
        reference: &str,
        patch: &kizunasync_protocol::ColumnValues,
    ) -> Result<(), EngineError> {
        let now = (self.deps.now)();
        Ok(self.store.update_attachment(reference, patch, &now)?)
    }

    /// Hand one queue row to the vacuum under the same owner rule as server
    /// evidence: a reference whose owner segment is the user the store
    /// belongs to is orphaned, so the vacuum removes its Storage object. Any
    /// other reference, and every reference of a store that records no user,
    /// is evicted: the vacuum deletes its cached bytes and never asks Storage.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the owner cannot be read or the row cannot
    /// be written.
    pub fn orphan_attachment(&self, reference: &str) -> Result<(), EngineError> {
        let now = (self.deps.now)();
        let subject = self.owner_subject()?;
        self.orphan_or_evict(subject.as_deref(), reference, &now)
    }

    /// Delete one queue row outright.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the row cannot be deleted.
    pub fn purge_attachment(&self, reference: &str) -> Result<(), EngineError> {
        Ok(self.store.purge_attachment(reference)?)
    }

    /// The rows the vacuum works on, oldest first: every orphaned row, and
    /// every evicted row that still caches its bytes, each with its state. A
    /// row whose reference a local row or a queued write names is left out.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the rows or the queued writes cannot be
    /// read.
    pub fn orphaned_attachments(&self) -> Result<Vec<AttachmentEntry>, EngineError> {
        let named = self.named_attachments()?;
        let mut orphans = self.store.list_orphaned_attachments()?;
        orphans.retain(|entry| !named.contains(&entry.reference));
        Ok(orphans)
    }

    /// Crash recovery, run once by an embedder's queue opening an existing
    /// database: rows a dead process left claimed become drainable again. The
    /// engine's own clock stamps them, exactly as every sibling method does.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the rows cannot be written.
    pub fn recover_in_flight_attachments(&self) -> Result<(), EngineError> {
        let now = (self.deps.now)();
        Ok(self.store.recover_in_flight_attachments(&now)?)
    }

    /// Live rows sharing one sandbox path: the shared-bytes guard the embedder's
    /// vacuum consults before deleting a content-addressed file.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the rows cannot be read.
    pub fn count_live_attachments_at_local_path(
        &self,
        local_path: &str,
        excluding_reference: Option<&str>,
    ) -> Result<u64, EngineError> {
        Ok(self
            .store
            .count_live_attachments_at_local_path(local_path, excluding_reference)?)
    }

    /// Every sandbox path a live row still references, which is the file set a
    /// reset has to delete.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the rows cannot be read.
    pub fn attachment_local_paths(&self) -> Result<Vec<String>, EngineError> {
        Ok(self.store.attachment_local_paths()?)
    }

    /// The current status of `reference`, or `None` when no row carries it.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the row cannot be read.
    pub fn attachment_status(
        &self,
        reference: &str,
    ) -> Result<Option<AttachmentStatus>, EngineError> {
        Ok(self
            .store
            .get_attachment(reference)?
            .map(|e| AttachmentStatus {
                state: e.state,
                progress: e.progress,
                error: e.error,
                local_path: e.local_path,
                permanent: e.permanent,
                error_code: e.error_code,
            }))
    }

    /// Where `entry`'s stored path can be used. Metadata only: a moved file is
    /// not hashed here, and a symlink under the root is not opened.
    #[cfg(not(target_arch = "wasm32"))]
    fn relocation(&self, entry: &AttachmentEntry) -> Relocation {
        let Some(stored) = entry.local_path.as_deref() else {
            return Relocation::Host;
        };
        let stored_path = Path::new(stored);
        let Some((directory, digest)) = managed_tail(stored_path) else {
            return if lexical_parent(stored_path) {
                Relocation::Blocked
            } else {
                Relocation::Host
            };
        };
        let Some(root) = self.attachment_root.as_deref() else {
            return Relocation::Blocked;
        };

        let current =
            path_is_current(root, stored_path, directory, digest) && !lexical_parent(stored_path);
        if entry.sha256.as_deref() != Some(digest) {
            return Relocation::Blocked;
        }
        match managed_entry(root, directory, digest) {
            ManagedEntry::Missing if current => Relocation::Absent,
            ManagedEntry::Missing | ManagedEntry::Unsafe => Relocation::Blocked,
            ManagedEntry::File(_) if current => Relocation::Current,
            ManagedEntry::File(path) => Relocation::Candidate(path),
        }
    }

    /// The single path an upload may read, and whether that payload must match
    /// the row's digest before it is kept or sent.
    #[cfg(not(target_arch = "wasm32"))]
    fn upload_source(&self, entry: &AttachmentEntry) -> UploadSource {
        let Some(stored) = entry.local_path.as_deref() else {
            return UploadSource::Read {
                path: String::new(),
                verify: false,
            };
        };
        match self.relocation(entry) {
            Relocation::Current => UploadSource::Read {
                path: stored.to_string(),
                verify: true,
            },
            Relocation::Host | Relocation::Absent => UploadSource::Read {
                path: stored.to_string(),
                verify: false,
            },
            Relocation::Candidate(path) => UploadSource::Read {
                path: path.to_string_lossy().into_owned(),
                verify: true,
            },
            Relocation::Blocked => UploadSource::Skip,
        }
    }

    /// Record `local_path` as the sandbox file now that its bytes matched.
    /// Every other column, including the resumable session, stays.
    #[cfg(not(target_arch = "wasm32"))]
    fn remember_relocated_path(
        &self,
        entry: &AttachmentEntry,
        local_path: &str,
    ) -> Result<(), EngineError> {
        if entry.local_path.as_deref() == Some(local_path) {
            return Ok(());
        }

        let mut patch = kizunasync_protocol::ColumnValues::new();
        patch.insert("local_path".into(), Value::String(local_path.to_string()));
        let now = (self.deps.now)();
        Ok(self
            .store
            .update_attachment(&entry.reference, &patch, &now)?)
    }

    /// Put back the queue row a claim changed, after a relocated read that
    /// must not upload and must not fail the job. The stored path is not in
    /// the patch, so a rejected candidate cannot replace it.
    #[cfg(not(target_arch = "wasm32"))]
    fn restore_claim_snapshot(
        &self,
        entry: &AttachmentEntry,
        now: &str,
    ) -> Result<(), EngineError> {
        let mut patch = kizunasync_protocol::ColumnValues::new();
        patch.insert(
            "state".into(),
            serde_json::Value::String(entry.state.as_str().into()),
        );
        patch.insert("in_flight".into(), serde_json::Value::Bool(false));
        patch.insert(
            "attempts".into(),
            serde_json::Value::Number(entry.attempts.into()),
        );
        patch.insert(
            "error".into(),
            match &entry.error {
                Some(error) => serde_json::Value::String(error.clone()),
                None => serde_json::Value::Null,
            },
        );
        patch.insert(
            "error_code".into(),
            match &entry.error_code {
                Some(code) => serde_json::Value::String(code.clone()),
                None => serde_json::Value::Null,
            },
        );
        Ok(self
            .store
            .update_attachment(&entry.reference, &patch, now)?)
    }

    /// Whether a queue row besides `entry` still keeps the file `target`, so
    /// deleting it would strand that row: by the same path, `.` components
    /// aside, or as the same managed file recorded under any root.
    #[cfg(not(target_arch = "wasm32"))]
    fn sandbox_file_is_shared(
        &self,
        target: &Path,
        entry: &AttachmentEntry,
    ) -> Result<bool, EngineError> {
        let managed = managed_tail(target);
        let kept = self.store.kept_attachment_paths(&entry.reference)?;

        Ok(kept
            .iter()
            .map(Path::new)
            .any(|path| path == target || (managed.is_some() && managed_tail(path) == managed)))
    }

    /// Import a host-picked filesystem path into the content-addressed sandbox,
    /// enqueue the upload, then apply the ref onto the row column.
    ///
    /// The target row must already exist (the JS `ATTACHMENT_ROW_GONE` rule).
    /// The reference is `owner/pk/upload.ext`, so the row's owner and primary
    /// key must be uuids: any other text could add path segments to the
    /// Storage key. A uuid pk in any case names the row a write stored under
    /// the lowercase form. Bytes never cross `UniFFI`: the picker stays on the
    /// host.
    ///
    /// # Errors
    /// [`EngineError::Transfer`] when the source file cannot be read or the
    /// sandbox copy cannot be written, `ATTACHMENT_PORTS_MISSING` when no
    /// sandbox root is configured, [`EngineError::UnknownTable`] for a table or
    /// column the config does not declare, [`EngineError::LocalConstraint`] for
    /// an owner or primary key that is not a uuid, and [`EngineError::Store`]
    /// for the enqueue and the apply.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn from_file(
        &self,
        table: &str,
        column: &str,
        pk: &str,
        source_path: &str,
        media_type: Option<&str>,
    ) -> Result<FromFileResult, EngineError> {
        let root = self
            .attachment_root
            .as_ref()
            .ok_or(EngineError::AttachmentPortsMissing)?;
        let pk = lowercase_uuid_text(pk);
        let pk = pk.as_str();
        let spec = self
            .table_config(table)?
            .attachments
            .get(column)
            .cloned()
            .ok_or_else(|| {
                EngineError::LocalConstraint(format!(
                    "column \"{column}\" is not an attachment on \"{table}\""
                ))
            })?;

        let row = self
            .store
            .read(table, pk)?
            .ok_or_else(|| EngineError::AttachmentRowGone(format!("{table}/{pk}")))?;
        let owner = row
            .columns
            .get(&spec.owner_column)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                EngineError::AttachmentOwnerMissing(format!("{table}.{0}", spec.owner_column))
            })?;

        let bytes = fs::read(source_path).map_err(|_| {
            EngineError::Transfer(TransferError::LocalBytesMissing {
                path: source_path.to_string(),
            })
        })?;
        if !is_uuid(owner) || !is_uuid(pk) {
            return Err(EngineError::LocalConstraint(format!(
                "an attachment reference needs a uuid owner and primary key, not \"{owner}\" and \"{pk}\""
            )));
        }
        let sha256 = sha256_hex(&bytes);
        let size = i64::try_from(bytes.len()).unwrap_or(i64::MAX);
        let media_type = media_type
            .filter(|s| !s.is_empty())
            .unwrap_or("application/octet-stream")
            .to_string();
        let sandbox = import_content(root, &sha256, &bytes)?;
        let local_path = sandbox.to_string_lossy().into_owned();
        let upload_id = (self.deps.uuid)();
        let reference = format!("{owner}/{pk}/{upload_id}.{}", ext_for_mime(&media_type));
        self.enqueue_upload(EnqueueUpload {
            reference: reference.clone(),
            upload_id,
            table: table.to_string(),
            pk: pk.to_string(),
            column: column.to_string(),
            bucket: spec.storage_bucket,
            owner: owner.to_string(),
            local_path: local_path.clone(),
            size,
            sha256: Some(sha256.clone()),
            content_type: Some(media_type.clone()),
        })?;

        let mut columns = Map::new();
        columns.insert(column.to_string(), Value::String(reference.clone()));
        if let Err(err) = self.apply(LocalMutation {
            table: table.to_string(),
            pk: pk.to_string(),
            op: Op::Update,
            columns,
            transforms: None,
            precondition: None,
            batch_id: None,
            hlc: None,
            mutation_id: None,
        }) {
            // The enqueue comes first by contract (the third arm of
            // `claimed_upload_still_live`), so a failed apply leaves a job whose
            // ref no row will ever carry, which would claim and release forever.
            // No server ever saw the ref, so the job is evicted: the vacuum
            // deletes its bytes and Storage is never asked. A failure to evict
            // must not mask the apply error the caller has to see.
            let failed_at = (self.deps.now)();
            let _ = self.store.mark_attachment_evicted(&reference, &failed_at);
            return Err(err);
        }
        Ok(FromFileResult {
            reference,
            sha256,
            size,
            media_type,
            local_path,
        })
    }

    /// Bytes are host-side on wasm; there is no local filesystem to import from.
    ///
    /// # Errors
    /// Always `ATTACHMENT_PORTS_MISSING`.
    #[cfg(target_arch = "wasm32")]
    pub fn from_file(
        &self,
        _table: &str,
        _column: &str,
        _pk: &str,
        _source_path: &str,
        _media_type: Option<&str>,
    ) -> Result<FromFileResult, EngineError> {
        Err(EngineError::AttachmentPortsMissing)
    }
}

mod download;
mod drive;
mod garbage;
mod vacuum;

pub(crate) use garbage::name_refs;

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests;
