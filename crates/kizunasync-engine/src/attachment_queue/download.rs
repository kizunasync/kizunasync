#[cfg(not(target_arch = "wasm32"))]
use super::{Relocation, is_sha256, mime_for_ext, sandbox_download_path};
#[cfg(not(target_arch = "wasm32"))]
use crate::SoftBlockReason;
#[cfg(not(target_arch = "wasm32"))]
use crate::error_catalog::{ATTACHMENT_NOT_YET_AVAILABLE, ATTACHMENT_UNVERIFIED};
use crate::{EngineError, SyncEngine};
#[cfg(not(target_arch = "wasm32"))]
use kizunasync_store::{AttachmentEntry, AttachmentFailure, AttachmentState};
#[cfg(not(target_arch = "wasm32"))]
use kizunasync_transfer::{ObjectTarget, TransferError};
#[cfg(not(target_arch = "wasm32"))]
use serde_json::Value;
#[cfg(not(target_arch = "wasm32"))]
use std::fs;
use std::path::Path;

#[cfg(not(target_arch = "wasm32"))]
enum DownloadSource {
    Retained(String),
    Relocated(std::path::PathBuf),
    Missing,
    Unavailable,
}

impl SyncEngine {
    /// Lazy download: return the sandbox path when bytes are local, otherwise
    /// fetch once if a `Transfer` is attached.
    ///
    /// A row whose sandbox file is gone, after an OS purge or a wiped cache, is
    /// indistinguishable from one never fetched, so 'synced' re-drives like
    /// 'queued'/'failed' instead of answering `None` forever. Direction does not
    /// gate it: a synced UPLOAD has its bytes on Storage and is fetchable too,
    /// and re-queuing turns it INTO a download so the upload drive never sees a
    /// job whose local bytes are gone. On wasm there is no local sandbox to
    /// redrive into, so a still-missing path answers `None` without demoting the
    /// row. A soft-blocked store fetches nothing: its queue may belong to
    /// another user than the session.
    ///
    /// The bytes land under the attachment root, named by the object's SHA-256:
    /// the server's, else the one this device kept. A download with neither
    /// fails the row with `ATTACHMENT_UNVERIFIED` and fetches nothing.
    ///
    /// A `content/<sha256>` or `downloads/<sha256>` path stored under an older
    /// sandbox root is read from that digest under the current root when the
    /// bytes match. A missing file, a different hash, a symlink, or a path that
    /// steps outside the root answers `None` and leaves the row as it was.
    ///
    /// A retained file answers while a pull awaits. A miss or a path that
    /// needs repair waits for the network gate and checks the row again.
    ///
    /// # Errors
    /// [`EngineError::Store`] when the row cannot be read or updated, or
    /// [`EngineError::AttachmentPortsMissing`] when a refetch is attempted
    /// without an attachment root. A transfer that fails is journalled onto the
    /// row instead, so the call still answers `Ok`.
    pub async fn resolve_download(&self, reference: &str) -> Result<Option<String>, EngineError> {
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(entry) = self.store.get_attachment(reference)?
            && let DownloadSource::Retained(path) = self.download_source(&entry)?
        {
            return Ok(Some(path));
        }

        #[cfg(not(target_arch = "wasm32"))]
        let client = self.client_id()?;
        let _turn = self.network_gate().lock().await;
        #[cfg(not(target_arch = "wasm32"))]
        if self.client_id()? != client {
            return Ok(None);
        }
        let Some(entry) = self.store.get_attachment(reference)? else {
            return Ok(None);
        };
        #[cfg(not(target_arch = "wasm32"))]
        {
            match self.download_source(&entry)? {
                DownloadSource::Retained(path) => return Ok(Some(path)),
                DownloadSource::Unavailable => return Ok(None),
                DownloadSource::Relocated(path) => {
                    let Some(digest) = entry.sha256.as_deref() else {
                        return Ok(None);
                    };
                    if !super::content_matches(&path, digest) {
                        return Ok(None);
                    }
                    let local_path = path.to_string_lossy().into_owned();
                    self.remember_relocated_path(&entry, &local_path)?;
                    return Ok(Some(local_path));
                }
                DownloadSource::Missing => {}
            }
        }
        #[cfg(target_arch = "wasm32")]
        if let Some(path) = entry.local_path.as_ref()
            && Path::new(path).is_file()
        {
            return Ok(Some(path.clone()));
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            if !self.attachments_reach_storage()? {
                return Ok(None);
            }
            let redrivable = entry.state == AttachmentState::Synced
                || (entry.direction == "download"
                    && matches!(
                        entry.state,
                        AttachmentState::Queued | AttachmentState::Failed
                    ));
            if redrivable && self.transfer.is_some() {
                let mut entry = entry;
                if entry.state == AttachmentState::Synced {
                    // The claim gate accepts 'queued'/'failed'/'uploading' only, so a
                    // synced row has to be released back to the queue first. It also
                    // becomes a DOWNLOAD job: its object is confirmed on Storage and
                    // its local bytes are the ones that went missing, so leaving an
                    // upload behind would only feed the upload drive a job that can
                    // fail on "missing sandbox bytes" forever.
                    let now = (self.deps.now)();
                    let mut refetch = kizunasync_protocol::ColumnValues::new();
                    refetch.insert(
                        "state".into(),
                        Value::String(AttachmentState::Queued.as_str().into()),
                    );
                    entry.attempts = 0;
                    refetch.insert("attempts".into(), entry.attempts.into());
                    refetch.insert("in_flight".into(), Value::Bool(false));
                    refetch.insert("error".into(), Value::Null);
                    refetch.insert("error_code".into(), Value::Null);
                    refetch.insert("direction".into(), Value::String("download".into()));
                    self.store
                        .update_attachment(&entry.reference, &refetch, &now)?;
                }
                self.drive_one_download(&entry).await?;
                if let Some(refreshed) = self.store.get_attachment(reference)?
                    && refreshed.state == AttachmentState::Synced
                    && let DownloadSource::Retained(path) = self.download_source(&refreshed)?
                {
                    return Ok(Some(path));
                }
            }
        }
        Ok(None)
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn download_source(&self, entry: &AttachmentEntry) -> Result<DownloadSource, EngineError> {
        if matches!(
            entry.state,
            AttachmentState::Evicted
                | AttachmentState::Orphaned
                | AttachmentState::Downloading
                | AttachmentState::Missing
        ) || (self.blocks_network()?
            && self.soft_block_reason()? != Some(SoftBlockReason::ResetRequired))
        {
            return Ok(DownloadSource::Unavailable);
        }
        let Some(path) = entry.local_path.as_deref() else {
            return Ok(DownloadSource::Missing);
        };
        let source = match self.relocation(entry) {
            Relocation::Current => {
                if entry
                    .sha256
                    .as_deref()
                    .is_some_and(|hash| super::content_matches(Path::new(path), hash))
                {
                    DownloadSource::Retained(path.to_owned())
                } else {
                    DownloadSource::Unavailable
                }
            }
            Relocation::Candidate(target) => DownloadSource::Relocated(target),
            Relocation::Blocked => DownloadSource::Unavailable,
            Relocation::Absent => DownloadSource::Missing,
            Relocation::Host => {
                let path = Path::new(path);
                let retained = match self.attachment_root.as_deref() {
                    Some(root) if path.starts_with(root) => {
                        super::reachable_regular_file(root, path)
                    }
                    _ => fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file()),
                };
                if retained {
                    DownloadSource::Retained(path.to_string_lossy().into_owned())
                } else {
                    DownloadSource::Missing
                }
            }
        };
        Ok(source)
    }

    #[cfg(not(target_arch = "wasm32"))]
    async fn drive_one_download(&self, entry: &AttachmentEntry) -> Result<(), EngineError> {
        let Some(transfer) = &self.transfer else {
            return Ok(());
        };
        let root = self
            .attachment_root
            .as_ref()
            .ok_or(EngineError::AttachmentPortsMissing)?;
        let now = (self.deps.now)();
        if !self.claim_for_drive(&entry.reference, AttachmentState::Downloading, &now)? {
            return Ok(());
        }

        let object = ObjectTarget {
            bucket: entry.bucket.clone(),
            path: entry.reference.clone(),
        };
        let metadata = transfer.metadata(&object).await;
        if !self.holds_transfer_claim(entry, AttachmentState::Downloading)? {
            return Ok(());
        }
        let (server_sha, media_type) = match metadata {
            Ok(Some(record)) => (Some(record.sha256), record.media_type),
            Ok(None) => (None, None),
            Err(e) => return self.record_transfer_failure(entry, &e, &now),
        };
        let Some(expected_sha) = server_sha
            .filter(|sha| is_sha256(sha))
            .or_else(|| entry.sha256.clone().filter(|sha| is_sha256(sha)))
        else {
            let unverified = EngineError::AttachmentUnverified(format!(
                "{} has no known SHA-256",
                entry.reference
            ));
            self.store.update_attachment_state(
                &entry.reference,
                AttachmentState::Failed,
                false,
                Some(AttachmentFailure {
                    message: &unverified.to_string(),
                    code: ATTACHMENT_UNVERIFIED,
                }),
                &now,
            )?;
            return Ok(());
        };

        let dest = sandbox_download_path(root, &expected_sha);
        let (file, staged) = match stage_download(root, &expected_sha) {
            Ok(file) => file.into_parts(),
            Err(error) => return self.record_transfer_failure(entry, &error, &now),
        };
        let downloaded = transfer
            .download_staged(&object, &staged, file, &expected_sha)
            .await;
        if !self.holds_transfer_claim(entry, AttachmentState::Downloading)? {
            return Ok(());
        }
        let downloaded = downloaded
            .and_then(|()| publish_verified(staged, &dest, &expected_sha, &entry.reference));
        match downloaded {
            Ok(()) => self.commit_download(entry, &dest, expected_sha, media_type)?,
            Err(TransferError::NotYetAvailable) => {
                // Queued again with the attempt charged; the code tells the app
                // the peer's bytes are still on their way.
                let done = (self.deps.now)();
                let mut waiting = kizunasync_protocol::ColumnValues::new();
                waiting.insert(
                    "state".into(),
                    Value::String(AttachmentState::Queued.as_str().into()),
                );
                waiting.insert("in_flight".into(), Value::Bool(false));
                waiting.insert("error".into(), Value::Null);
                waiting.insert(
                    "error_code".into(),
                    Value::String(ATTACHMENT_NOT_YET_AVAILABLE.into()),
                );
                self.store
                    .update_attachment(&entry.reference, &waiting, &done)?;
            }
            Err(e) => {
                let done = (self.deps.now)();
                self.record_transfer_failure(entry, &e, &done)?;
            }
        }
        Ok(())
    }

    /// Settle `entry` synced on the verified file at `dest`. Its content type is
    /// the one the server records, else the one the row already holds, else
    /// the one its reference's extension names.
    #[cfg(not(target_arch = "wasm32"))]
    fn commit_download(
        &self,
        entry: &AttachmentEntry,
        dest: &Path,
        sha256: String,
        media_type: Option<String>,
    ) -> Result<(), EngineError> {
        let done = (self.deps.now)();
        let content_type = media_type
            .filter(|named| !named.is_empty())
            .or_else(|| entry.content_type.clone())
            .or_else(|| mime_for_ext(&entry.reference).map(str::to_owned));
        let mut patch = kizunasync_protocol::ColumnValues::new();
        patch.insert(
            "state".into(),
            Value::String(AttachmentState::Synced.as_str().into()),
        );
        patch.insert(
            "local_path".into(),
            Value::String(dest.to_string_lossy().into_owned()),
        );
        patch.insert("sha256".into(), Value::String(sha256));
        patch.insert(
            "content_type".into(),
            content_type.map_or(Value::Null, Value::String),
        );
        patch.insert("in_flight".into(), Value::Bool(false));
        patch.insert("error".into(), Value::Null);
        patch.insert("error_code".into(), Value::Null);
        Ok(self
            .store
            .update_attachment(&entry.reference, &patch, &done)?)
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn local_failure(error: &std::io::Error) -> TransferError {
    TransferError::LocalIo {
        detail: error.to_string(),
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn stage_download(root: &Path, digest: &str) -> Result<tempfile::NamedTempFile, TransferError> {
    if matches!(
        super::managed_entry(root, "downloads", digest),
        super::ManagedEntry::Unsafe
    ) {
        return Err(TransferError::LocalIo {
            detail: "cannot create download dir safely under the attachment root".into(),
        });
    }
    let downloads = root.join("downloads");
    fs::create_dir_all(&downloads).map_err(|error| local_failure(&error))?;
    tempfile::NamedTempFile::new_in(downloads).map_err(|error| local_failure(&error))
}

#[cfg(not(target_arch = "wasm32"))]
fn publish_verified(
    staged: tempfile::TempPath,
    dest: &Path,
    hash: &str,
    reference: &str,
) -> Result<(), TransferError> {
    // An adapter can return success after a partial write. Keep shared cache entries intact.
    if !fs::symlink_metadata(&staged)
        .map_err(|error| local_failure(&error))?
        .is_file()
        || !super::content_matches(&staged, hash)
    {
        return Err(TransferError::HashMismatch {
            path: reference.into(),
        });
    }
    fs::OpenOptions::new()
        .write(true)
        .open(&staged)
        .and_then(|file| file.sync_all())
        .map_err(|error| local_failure(&error))?;
    staged
        .persist(dest)
        .map_err(|error| local_failure(&error.error))?;
    #[cfg(unix)]
    if let Some(parent) = dest.parent() {
        fs::File::open(parent)
            .and_then(|dir| dir.sync_all())
            .map_err(|error| local_failure(&error))?;
    }
    Ok(())
}
