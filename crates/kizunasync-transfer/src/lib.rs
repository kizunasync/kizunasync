//! Transfer port: single-shot under threshold, TUS resumable above (Supabase Storage default).
//!
//! [`TransferError`] and `FakeTransfer` (test-only) are `Send + Sync`, so an
//! embedder can carry a transfer result across an await point and share a
//! fake adapter behind an `Arc` across concurrent tasks.
//!
//! # Allocation
//!
//! Allocation-conscious: hashes, paths, and HTTP buffers allocate. Not heapless.
//! An attachment is held in memory whole: an upload hands the adapter the
//! entire object as one byte slice, and a download buffers the entire object
//! before it verifies the hash and writes the file. The Storage bucket's
//! `file_size_limit` and `allowed_mime_types` settings are the controls that
//! bound the size and the type of an object.

#![forbid(unsafe_code)]

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
#[cfg(not(target_arch = "wasm32"))]
use std::fs;
#[cfg(not(target_arch = "wasm32"))]
use std::io::{Read, Write};
use std::path::Path;
#[cfg(any(test, feature = "test-support"))]
use std::sync::Mutex;
use thiserror::Error;

/// An object at or below this size uploads in one request; Supabase Storage
/// recommends the resumable path above it.
pub const DEFAULT_SINGLE_SHOT_MAX_BYTES: u64 = 6 * 1024 * 1024;

/// The chunk size a resumable upload sends. Supabase Storage accepts this one
/// value, so a TUS request built around another size is refused.
pub const TUS_CHUNK_SIZE: u64 = 6 * 1024 * 1024;

/// Everything a [`Transfer`] call can fail with.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum TransferError {
    /// The adapter refused the transfer and reported why.
    #[error("transfer failed: {0}")]
    Failed(String),
    /// A local file-store operation failed: creating the destination
    /// directory, writing the temporary file, fsyncing it, or renaming it
    /// over the destination.
    #[error("local filesystem operation failed: {detail}")]
    LocalIo {
        /// What the failing operation reported.
        detail: String,
    },
    /// The transfer lost the network mid-flight. `offset` is the last progress
    /// the server confirmed, and the session stays live, so the caller resumes
    /// it instead of sending the whole object again.
    #[error("the connection was lost after {offset} bytes")]
    Interrupted {
        /// The last progress the server confirmed.
        offset: u64,
    },
    /// A peer's download 404'd because the bytes are not on Storage yet.
    #[error("attachment not yet available")]
    NotYetAvailable,
    /// No local filesystem port on this target; bytes are host-side on wasm.
    #[error("filesystem unavailable on this target")]
    FilesystemUnavailable,
    /// The local bytes an upload was queued for are not at `path`. The queue
    /// retries within its budget, in case the host puts them back.
    #[error("local attachment bytes missing at {path}")]
    LocalBytesMissing {
        /// The sandbox path the bytes were expected at.
        path: String,
    },
    /// The call carried no authenticated session, so it never reached the host.
    #[error("no authenticated session for this transfer")]
    Unauthorized,
    /// The resumable session the upload was continuing is gone from the host; a
    /// resume has nothing to continue and the object must be sent from zero.
    #[error("the resumable upload session expired")]
    SessionExpired,
    /// The host refused the offset probe of a persisted resumable session with
    /// a client error. The session URL is unusable, so the caller drops it and
    /// the next attempt opens a new session; `status` classifies the refusal
    /// like any other HTTP answer.
    #[error("the resumable upload session was refused with HTTP {status}: {detail}")]
    SessionRefused {
        /// The status the offset probe answered with.
        status: u16,
        /// The host's own description of the refusal.
        detail: String,
    },
    /// A request ran past its deadline. A resumable session survives it, so a
    /// later attempt resumes instead of starting over.
    #[error("transfer timed out: {detail}")]
    TimedOut {
        /// Which request ran out of time.
        detail: String,
    },
    /// A URL the host handed back (a session URL or a signed download URL)
    /// that does not share the origin the adapter was configured with. The
    /// next request would go to a host the caller never configured, so the
    /// transfer is refused instead.
    #[error("the URL does not belong to the configured origin")]
    OriginMismatch,
    /// The downloaded bytes do not match the SHA-256 the caller expected, so
    /// they are refused before anything is written.
    #[error("attachment sha256 mismatch for {path}")]
    HashMismatch {
        /// The object path the refused bytes were fetched from.
        path: String,
    },
    /// The payload is larger than the adapter agreed to hold in memory.
    #[error("payload exceeds the {limit} byte limit")]
    TooLarge {
        /// The ceiling the payload would have crossed, in bytes.
        limit: u64,
    },
    /// A response that violates the transfer protocol: a header the contract
    /// requires is absent or unparsable, an offset the object cannot hold, or a
    /// status the protocol does not allow at that point in the exchange.
    #[error("transfer protocol violation: {detail}")]
    Protocol {
        /// What the response got wrong.
        detail: String,
    },
    /// A non-success HTTP status, carrying whatever the host said about it.
    #[error("transfer failed with HTTP {status}: {detail}")]
    Http {
        /// The status the host answered with.
        status: u16,
        /// The host's own description of the refusal.
        detail: String,
    },
}

impl TransferError {
    /// The HTTP status the host answered the failed request with, `None` for
    /// a failure no answer carried a status for. An adapter reports the
    /// status the host means, which Supabase Storage can carry in the body
    /// of an HTTP 400.
    #[must_use]
    pub const fn status(&self) -> Option<u16> {
        match self {
            Self::Http { status, .. } | Self::SessionRefused { status, .. } => Some(*status),
            Self::Failed(_)
            | Self::LocalIo { .. }
            | Self::Interrupted { .. }
            | Self::NotYetAvailable
            | Self::FilesystemUnavailable
            | Self::LocalBytesMissing { .. }
            | Self::Unauthorized
            | Self::SessionExpired
            | Self::TimedOut { .. }
            | Self::OriginMismatch
            | Self::HashMismatch { .. }
            | Self::TooLarge { .. }
            | Self::Protocol { .. } => None,
        }
    }
}

/// Write and sync a private file beside the destination, then publish it atomically.
///
/// # Errors
/// Returns [`TransferError::LocalIo`] on an invalid path, failed write, sync or rename.
#[cfg(not(target_arch = "wasm32"))]
pub fn atomic_write(dest: &Path, bytes: &[u8]) -> Result<(), TransferError> {
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if dest.file_name().is_none() {
        return Err(TransferError::LocalIo {
            detail: format!("atomic write target has no file name: {}", dest.display()),
        });
    }
    let failure = |error: std::io::Error| TransferError::LocalIo {
        detail: format!("write {}: {error}", dest.display()),
    };
    fs::create_dir_all(parent).map_err(failure)?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(failure)?;
    file.write_all(bytes).map_err(failure)?;
    file.as_file().sync_all().map_err(failure)?;
    file.persist(dest).map_err(|error| failure(error.error))?;
    #[cfg(unix)]
    fs::File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(failure)?;
    Ok(())
}

/// Hash a local file without buffering the entire attachment.
///
/// # Errors
/// Returns the underlying I/O error when the file cannot be opened or read.
#[cfg(not(target_arch = "wasm32"))]
pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hash = Sha256::new();
    let mut buffer = [0; 8192];
    loop {
        match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => hash.update(&buffer[..n]),
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    Ok(hex::encode(hash.finalize()))
}

/// Bytes are host-side on wasm; there is no local filesystem to write through.
///
/// # Errors
/// Always [`TransferError::FilesystemUnavailable`] on this target.
#[cfg(target_arch = "wasm32")]
pub fn atomic_write(_dest: &Path, _bytes: &[u8]) -> Result<(), TransferError> {
    Err(TransferError::FilesystemUnavailable)
}

/// Where an upload is going and what it declares itself to be.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UploadTarget {
    /// The Storage bucket.
    pub bucket: String,
    /// The object key inside the bucket.
    pub path: String,
    /// The media type recorded with the object.
    pub content_type: String,
}

/// Storage object identity shared by confirm/download/metadata/remove.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ObjectTarget {
    /// The Storage bucket.
    pub bucket: String,
    /// The object key inside the bucket.
    pub path: String,
}

/// Integrity metadata recorded by `kizunasync.attachment_confirm`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConfirmMeta {
    /// The content hash a peer verifies its download against.
    pub sha256: String,
    /// The object's byte length.
    pub size: u64,
    /// The media type recorded with the object.
    pub content_type: String,
}

/// What the server recorded for a confirmed object.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ObjectMetadata {
    /// The content hash a download verifies against.
    pub sha256: String,
    /// The media type the uploader declared, which nothing has checked.
    pub media_type: Option<String>,
}

/// What the server answers about deleting an object from Storage.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Removal {
    /// No row needs the object.
    Allowed,
    /// The object stays, and only the local copy goes.
    Kept,
    /// The project has no way to answer.
    Unknown,
}

/// The bytes port: one adapter moves objects between the local sandbox and the
/// host's Storage.
#[async_trait]
pub trait Transfer: Send + Sync {
    /// Whether this adapter can resume an interrupted upload.
    fn supports_resumable(&self) -> bool;

    /// The largest object this adapter sends in one request.
    fn single_shot_max_bytes(&self) -> u64 {
        DEFAULT_SINGLE_SHOT_MAX_BYTES
    }

    /// Send the whole object in one request.
    ///
    /// # Errors
    /// Whatever the adapter's transport reports.
    async fn upload_single_shot(
        &self,
        target: &UploadTarget,
        bytes: &[u8],
    ) -> Result<(), TransferError>;

    /// Open a resumable session for an object of `size` bytes and answer its URL.
    ///
    /// # Errors
    /// Whatever the adapter's transport reports.
    async fn create_session(
        &self,
        _target: &UploadTarget,
        _size: u64,
    ) -> Result<String, TransferError> {
        Err(TransferError::Failed(
            "this adapter opens no upload session".into(),
        ))
    }

    /// Send the bytes the session at `url` still misses. `held` is the offset the
    /// host is known to hold, which only a session opened a moment ago has; `None`
    /// asks the host.
    ///
    /// # Errors
    /// [`TransferError::Interrupted`] with the offset a resume continues from,
    /// [`TransferError::SessionExpired`] when the host cannot continue the session
    /// with these bytes, or whatever else the transport reports.
    async fn upload_resumable(
        &self,
        _target: &UploadTarget,
        _bytes: &[u8],
        _url: &str,
        _held: Option<u64>,
    ) -> Result<(), TransferError> {
        Err(TransferError::Failed(
            "this adapter opens no upload session".into(),
        ))
    }

    /// Record the object so peers can verify downloads (`sha256`, size, content
    /// type). `table` is the synced table whose row carries the reference.
    ///
    /// # Errors
    /// Whatever the adapter's transport reports.
    async fn confirm(
        &self,
        target: &ObjectTarget,
        meta: &ConfirmMeta,
        table: &str,
    ) -> Result<(), TransferError>;

    /// Download to a local path. When `sha256` is given the adapter verifies
    /// the bytes before the atomic rename.
    ///
    /// # Errors
    /// [`TransferError::NotYetAvailable`] when the object is not on Storage yet,
    /// [`TransferError::HashMismatch`] when the bytes miss `sha256`,
    /// [`TransferError::FilesystemUnavailable`] where there is no local
    /// filesystem, or whatever the transport reports.
    async fn download(
        &self,
        target: &ObjectTarget,
        to_local_path: &str,
        sha256: Option<&str>,
    ) -> Result<(), TransferError>;

    /// Fetch into the queue's empty, private file at `path`. The queue keeps
    /// the path, checks the bytes, syncs them and publishes them only if the job
    /// is still current.
    /// Path-based adapters can keep implementing just [`Self::download`].
    ///
    /// # Errors
    /// Returns the download error or [`TransferError::LocalIo`] for an invalid path.
    #[cfg(not(target_arch = "wasm32"))]
    async fn download_staged(
        &self,
        target: &ObjectTarget,
        path: &Path,
        staged: fs::File,
        sha256: &str,
    ) -> Result<(), TransferError> {
        // Windows cannot replace a destination that still has an open handle.
        drop(staged);
        let path = path.to_str().ok_or_else(|| TransferError::LocalIo {
            detail: "download path is not UTF-8".into(),
        })?;
        self.download(target, path, Some(sha256)).await
    }

    /// What the server recorded for an object, or `None` if it has no record yet.
    ///
    /// # Errors
    /// Whatever the adapter's transport reports.
    async fn metadata(
        &self,
        _target: &ObjectTarget,
    ) -> Result<Option<ObjectMetadata>, TransferError> {
        Ok(None)
    }

    /// Whether the object may be deleted from Storage, asked just before
    /// [`Self::remove`]. An adapter with no one to ask answers
    /// [`Removal::Allowed`].
    ///
    /// # Errors
    /// Whatever the adapter's transport reports.
    async fn removable(&self, _target: &ObjectTarget) -> Result<Removal, TransferError> {
        Ok(Removal::Allowed)
    }

    /// Best-effort delete of a Storage object plus the confirm-row vacuum.
    ///
    /// # Errors
    /// Whatever the adapter's transport reports.
    async fn remove(&self, target: &ObjectTarget) -> Result<(), TransferError>;

    /// Replace the user JWT used on the next Storage/RPC call. Default no-op.
    fn set_access_token(&self, _token: Option<String>) {}
}

/// Whether an object of `size` takes the resumable path: only when the adapter
/// supports it and the object is larger than one request carries.
#[must_use]
pub const fn should_use_resumable(size: u64, max_single: u64, supports: bool) -> bool {
    supports && size > max_single
}

/// The lowercase hex sha256 of `bytes`, the form the confirm row records.
#[must_use]
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// One value of every [`TransferError`] variant, for the tests that decide
/// something per variant. The match names them all, so a new variant does not
/// compile until it is listed here.
#[cfg(any(test, feature = "test-support"))]
#[must_use]
pub fn every_transfer_error() -> Vec<TransferError> {
    use TransferError as E;

    let text = || "x".to_string();
    let after = |error: &TransferError| match error {
        E::Failed(_) => Some(E::LocalIo { detail: text() }),
        E::LocalIo { .. } => Some(E::Interrupted { offset: 1 }),
        E::Interrupted { .. } => Some(E::NotYetAvailable),
        E::NotYetAvailable => Some(E::FilesystemUnavailable),
        E::FilesystemUnavailable => Some(E::LocalBytesMissing { path: text() }),
        E::LocalBytesMissing { .. } => Some(E::Unauthorized),
        E::Unauthorized => Some(E::SessionExpired),
        E::SessionExpired => Some(E::SessionRefused {
            status: 404,
            detail: text(),
        }),
        E::SessionRefused { .. } => Some(E::TimedOut { detail: text() }),
        E::TimedOut { .. } => Some(E::OriginMismatch),
        E::OriginMismatch => Some(E::HashMismatch { path: text() }),
        E::HashMismatch { .. } => Some(E::TooLarge { limit: 1 }),
        E::TooLarge { .. } => Some(E::Protocol { detail: text() }),
        E::Protocol { .. } => Some(E::Http {
            status: 503,
            detail: text(),
        }),
        E::Http { .. } => None,
    };
    std::iter::successors(Some(E::Failed(text())), after).collect()
}

/// In-memory fake for tests: can interrupt once at a configured offset.
#[cfg(any(test, feature = "test-support"))]
pub struct FakeTransfer {
    /// Whether [`Transfer::supports_resumable`] answers `true`.
    pub support_resumable: bool,
    /// The single-shot threshold this fake reports.
    pub max_single: u64,
    /// The offset the next resumable upload interrupts at, consumed once.
    pub interrupt_at: Mutex<Option<u64>>,
    /// The bytes the last upload delivered.
    pub uploaded: Mutex<Vec<u8>>,
    /// The offset each TUS session has reached.
    pub tus_sessions: Mutex<std::collections::HashMap<String, u64>>,
    /// Every confirm this fake recorded, with the table it named.
    pub confirmed: Mutex<Vec<(ObjectTarget, ConfirmMeta, String)>>,
    /// Every download this fake recorded, as target and destination path.
    pub downloaded: Mutex<Vec<(ObjectTarget, String)>>,
    /// Every object this fake was asked to delete.
    pub removed: Mutex<Vec<ObjectTarget>>,
    /// The last token [`Transfer::set_access_token`] was given.
    pub access_token: Mutex<Option<String>>,
    fail_confirm: Mutex<bool>,
}

#[cfg(any(test, feature = "test-support"))]
impl FakeTransfer {
    /// A fake that supports resumable uploads and never interrupts.
    #[must_use]
    pub fn new() -> Self {
        Self {
            support_resumable: true,
            max_single: DEFAULT_SINGLE_SHOT_MAX_BYTES,
            interrupt_at: Mutex::new(None),
            uploaded: Mutex::new(Vec::new()),
            tus_sessions: Mutex::new(std::collections::HashMap::new()),
            confirmed: Mutex::new(Vec::new()),
            downloaded: Mutex::new(Vec::new()),
            removed: Mutex::new(Vec::new()),
            access_token: Mutex::new(None),
            fail_confirm: Mutex::new(false),
        }
    }

    /// Interrupt the next resumable upload once it reaches `offset`.
    pub fn interrupt_once_at(&self, offset: u64) {
        *self
            .interrupt_at
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(offset);
    }

    /// Refuse the next confirm exactly once.
    pub fn fail_next_confirm(&self) {
        *self
            .fail_confirm
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = true;
    }

    /// Record `bytes` as fully delivered and mark `key`'s session complete.
    fn record_complete_upload(&self, key: &str, bytes: &[u8]) {
        self.tus_sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(key.to_string(), bytes.len() as u64);
        let mut uploaded = self
            .uploaded
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        uploaded.clear();
        uploaded.extend_from_slice(bytes);
    }
}

#[cfg(any(test, feature = "test-support"))]
impl Default for FakeTransfer {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(any(test, feature = "test-support"))]
#[async_trait]
impl Transfer for FakeTransfer {
    fn supports_resumable(&self) -> bool {
        self.support_resumable
    }

    fn single_shot_max_bytes(&self) -> u64 {
        self.max_single
    }

    async fn upload_single_shot(
        &self,
        _target: &UploadTarget,
        bytes: &[u8],
    ) -> Result<(), TransferError> {
        let mut u = self
            .uploaded
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        u.clear();
        u.extend_from_slice(bytes);
        Ok(())
    }

    async fn create_session(
        &self,
        target: &UploadTarget,
        _size: u64,
    ) -> Result<String, TransferError> {
        let url = format!("tus://{}/{}", target.bucket, target.path);
        self.tus_sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(url.clone(), 0);
        Ok(url)
    }

    async fn upload_resumable(
        &self,
        _target: &UploadTarget,
        bytes: &[u8],
        url: &str,
        _held: Option<u64>,
    ) -> Result<(), TransferError> {
        // A session this fake never opened is one an earlier process did.
        let offset = *self
            .tus_sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .entry(url.to_string())
            .or_insert(0);

        let mut interrupt = self
            .interrupt_at
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(at) = interrupt.filter(|&at| offset < at && at < bytes.len() as u64) else {
            self.record_complete_upload(url, bytes);
            return Ok(());
        };

        self.tus_sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(url.to_string(), at);
        let mut uploaded = self
            .uploaded
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        uploaded.clear();
        uploaded.extend_from_slice(&bytes[..usize::try_from(at).unwrap_or(bytes.len())]);
        drop(uploaded);
        *interrupt = None;
        Err(TransferError::Interrupted { offset: at })
    }

    async fn confirm(
        &self,
        target: &ObjectTarget,
        meta: &ConfirmMeta,
        table: &str,
    ) -> Result<(), TransferError> {
        let mut fail = self
            .fail_confirm
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *fail {
            *fail = false;
            return Err(TransferError::Failed("confirm refused".into()));
        }
        drop(fail);
        self.confirmed
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push((target.clone(), meta.clone(), table.to_string()));
        Ok(())
    }

    async fn download(
        &self,
        target: &ObjectTarget,
        to_local_path: &str,
        _sha256: Option<&str>,
    ) -> Result<(), TransferError> {
        self.downloaded
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push((target.clone(), to_local_path.to_string()));
        Ok(())
    }

    async fn remove(&self, target: &ObjectTarget) -> Result<(), TransferError> {
        self.removed
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(target.clone());
        Ok(())
    }

    fn set_access_token(&self, token: Option<String>) {
        *self
            .access_token
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            token.filter(|value| !value.is_empty());
    }
}

/// One resumed attempt per interruption that made progress; beyond this the
/// caller decides.
const MAX_RESUME_INTERRUPTS: u32 = 64;

/// Drive an upload to completion. A resumable upload continues `session` while
/// the host still holds it, and opens a new one otherwise. `opened` receives the
/// URL of each new session before a byte is sent to it: a caller that stores it
/// there resumes after a kill at any point.
///
/// # Errors
/// Whatever the adapter or `opened` reports. An interrupt that did not move past
/// the previous one is handed back instead of retried, and so is the last one past
/// a fixed budget: a session that is stuck, or that keeps losing the connection,
/// must not hold this call open.
pub async fn upload_with_policy<T, F>(
    transfer: &T,
    target: &UploadTarget,
    bytes: &[u8],
    mut session: Option<String>,
    opened: F,
) -> Result<(), TransferError>
where
    T: Transfer + ?Sized,
    F: Fn(&str) -> Result<(), TransferError>,
{
    let size = bytes.len() as u64;
    if !should_use_resumable(
        size,
        transfer.single_shot_max_bytes(),
        transfer.supports_resumable(),
    ) {
        return transfer.upload_single_shot(target, bytes).await;
    }

    let mut replaced = false;
    let mut furthest = 0;
    let mut resumes = 0;
    loop {
        let (url, held) = if let Some(url) = session.take() {
            (url, None)
        } else {
            let url = transfer.create_session(target, size).await?;
            opened(&url)?;
            (url, Some(0))
        };
        match transfer.upload_resumable(target, bytes, &url, held).await {
            Err(TransferError::Interrupted { offset })
                if offset > furthest && resumes < MAX_RESUME_INTERRUPTS =>
            {
                furthest = offset;
                resumes += 1;
                session = Some(url);
            }
            // The host dropped the session: one new session per call.
            Err(TransferError::SessionExpired) if !replaced => {
                replaced = true;
                furthest = 0;
            }
            settled => return settled,
        }
    }
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use proptest::prelude::{any, prop_oneof};
    use proptest::sample::Index;

    #[tokio::test]
    async fn confirm_and_download_are_recorded() {
        let fake = FakeTransfer::new();
        let target = ObjectTarget {
            bucket: "media".into(),
            path: "u1/p1.png".into(),
        };
        let meta = ConfirmMeta {
            sha256: "abc".into(),
            size: 3,
            content_type: "image/png".into(),
        };
        fake.confirm(&target, &meta, "items").await.unwrap();
        fake.download(&target, "/tmp/p1.png", Some("abc"))
            .await
            .unwrap();
        fake.set_access_token(Some("jwt-1".into()));
        assert_eq!(
            fake.confirmed.lock().unwrap().as_slice(),
            &[(target.clone(), meta, "items".to_string())]
        );
        assert_eq!(
            fake.downloaded.lock().unwrap().as_slice(),
            &[(target, "/tmp/p1.png".into())]
        );
        assert_eq!(fake.access_token.lock().unwrap().as_deref(), Some("jwt-1"));
    }

    #[test]
    #[cfg(unix)]
    fn atomic_write_leaves_an_existing_temp_symlink_and_its_target_alone() {
        let dir = tempfile::tempdir().unwrap();
        let external = dir.path().join("unrelated");
        fs::write(&external, b"original").unwrap();
        std::os::unix::fs::symlink(&external, dir.path().join("object.tmp")).unwrap();
        let target = dir.path().join("object");
        atomic_write(&target, b"new").unwrap();
        assert_eq!(fs::read(external).unwrap(), b"original");
        assert!(dir.path().join("object.tmp").is_symlink());
        assert_eq!(fs::read(target).unwrap(), b"new");
    }

    #[test]
    fn file_hash_covers_empty_files_and_partial_blocks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("drawing");
        for size in [0, 55, 56, 64, 65, 8191, 8192, 8193, 262_144] {
            let bytes = vec![0x5a; size];
            fs::write(&path, &bytes).unwrap();
            assert_eq!(sha256_file(&path).unwrap(), sha256_hex(&bytes));
        }
        assert_eq!(
            sha256_file(&path).unwrap(),
            "81d0141af58569f91edf2d036b67a6b82c062d1829fd93aec50ed96b4773d225"
        );
    }

    #[test]
    fn atomic_write_never_shares_a_temp_file_across_extensions() {
        let dir = tempfile::tempdir().expect("temp dir");
        let png = dir.path().join("x.png");
        let pdf = dir.path().join("x.pdf");

        atomic_write(&png, b"png-bytes").expect("png");
        atomic_write(&pdf, b"pdf-bytes").expect("pdf");

        assert_eq!(std::fs::read(&png).expect("read png"), b"png-bytes");
        assert_eq!(std::fs::read(&pdf).expect("read pdf"), b"pdf-bytes");
        assert!(!dir.path().join("x.tmp").exists());
        assert!(!dir.path().join("x.png.tmp").exists());
        assert!(!dir.path().join("x.pdf.tmp").exists());
    }

    #[tokio::test]
    async fn confirm_can_fail_once() {
        let fake = FakeTransfer::new();
        fake.fail_next_confirm();
        let target = ObjectTarget {
            bucket: "media".into(),
            path: "u1/p1.png".into(),
        };
        let meta = ConfirmMeta {
            sha256: "abc".into(),
            size: 3,
            content_type: "image/png".into(),
        };
        assert!(fake.confirm(&target, &meta, "items").await.is_err());
        fake.confirm(&target, &meta, "items").await.unwrap();
        assert_eq!(fake.confirmed.lock().unwrap().len(), 1);
    }

    fn assert_send_sync<T: Send + Sync>() {}

    #[test]
    fn transfer_error_is_send_and_sync() {
        assert_send_sync::<TransferError>();
    }

    #[test]
    fn fake_transfer_is_send_and_sync() {
        assert_send_sync::<FakeTransfer>();
    }

    /// Only a failure the host answered names a status: the queue keys the
    /// session refusal and the permanent client errors on it.
    #[test]
    fn a_failure_the_host_answered_carries_its_status() {
        let answered = [
            TransferError::Http {
                status: 403,
                detail: "refused".into(),
            },
            TransferError::SessionRefused {
                status: 400,
                detail: "tus HEAD refused".into(),
            },
        ];
        let unanswered = [
            TransferError::NotYetAvailable,
            TransferError::Unauthorized,
            TransferError::SessionExpired,
            TransferError::Failed("network down".into()),
            TransferError::HashMismatch {
                path: "u1/p1.bin".into(),
            },
        ];

        assert_eq!(answered.map(|error| error.status()), [Some(403), Some(400)]);
        for error in unanswered {
            assert_eq!(error.status(), None, "{error}");
        }
    }

    // MARK: - Whole files under concurrency

    fn payload(length: usize, seed: u64) -> Vec<u8> {
        (0..length as u64)
            .map(|index| {
                let mixed = seed.wrapping_add(index).wrapping_mul(0x9E37_79B9_7F4A_7C15);
                mixed.to_le_bytes()[7]
            })
            .collect()
    }

    fn write_together(dest: &Path, payloads: &[Vec<u8>]) -> Vec<Result<(), TransferError>> {
        let barrier = std::sync::Barrier::new(payloads.len());
        std::thread::scope(|scope| {
            let writers: Vec<_> = payloads
                .iter()
                .map(|bytes| {
                    scope.spawn(|| {
                        barrier.wait();
                        atomic_write(dest, bytes)
                    })
                })
                .collect();
            writers
                .into_iter()
                .map(|writer| writer.join().unwrap())
                .collect()
        })
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig::with_cases(48))]

        #[test]
        fn atomic_write_publishes_whole_files_under_concurrency(
            name in "[a-z]{1,8}(\\.(png|bin|tar|gz)){0,3}",
            old in proptest::option::weighted(0.7, (1_usize..=65_536, any::<u64>())),
            pool in proptest::collection::vec((0_usize..=65_536, any::<u64>()), 1..=3),
            picks in prop_oneof![
                2 => proptest::collection::vec(any::<Index>(), 1),
                3 => proptest::collection::vec(any::<Index>(), 2..=6),
            ],
        ) {
            let directory = tempfile::tempdir()?;
            let dest = directory.path().join(&name);
            let sentinels = [
                directory.path().join(format!("{name}.tmp")),
                dest.with_extension("tmp"),
            ];
            for sentinel in &sentinels {
                fs::write(sentinel, b"sentinel")?;
            }
            let old = old.map(|(length, seed)| payload(length, seed));
            if let Some(old) = &old {
                fs::write(&dest, old)?;
            }
            #[cfg(unix)]
            let opened = old.as_ref().map(|_| fs::File::open(&dest)).transpose()?;
            let payloads: Vec<Vec<u8>> = picks
                .iter()
                .map(|pick| {
                    let (length, seed) = *pick.get(&pool);
                    payload(length, seed)
                })
                .collect();

            let written = write_together(&dest, &payloads);

            #[cfg(unix)]
            if let (Some(mut opened), Some(old)) = (opened, &old) {
                let mut held = Vec::new();
                opened.read_to_end(&mut held)?;
                proptest::prop_assert!(&held == old, "the open handle reads {} other bytes", held.len());
            }
            for result in written {
                proptest::prop_assert_eq!(result, Ok(()));
            }
            let published = fs::read(&dest)?;
            proptest::prop_assert!(payloads.contains(&published), "{} bytes of no payload", published.len());
            for sentinel in &sentinels {
                proptest::prop_assert_eq!(fs::read(sentinel).ok(), Some(b"sentinel".to_vec()));
            }
            let mut held: Vec<_> = fs::read_dir(directory.path())?
                .map(|entry| entry.map(|entry| entry.path()))
                .collect::<Result<_, _>>()?;
            held.sort();
            let mut expected: Vec<_> = sentinels.iter().chain([&dest]).cloned().collect();
            expected.sort();
            expected.dedup();
            proptest::prop_assert_eq!(held, expected);
        }
    }
}
