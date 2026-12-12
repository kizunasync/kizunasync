use super::{AttachmentBytes, failure_code};
use crate::{EngineError, SyncEngine};
use kizunasync_store::{AttachmentEntry, AttachmentFailure, AttachmentState};
use kizunasync_transfer::{
    ConfirmMeta, ObjectTarget, Transfer, TransferError, UploadTarget, sha256_hex,
    upload_with_policy,
};
use std::sync::Arc;

impl SyncEngine {
    /// Drive pending uploads through the transfer port with durable resume state.
    ///
    /// A transfer that fails settles into the row (`failed`, with the error text)
    /// rather than out of this call, so one bad job never halts the queue. A
    /// transfer Storage refuses for its session releases the claim without
    /// charging the attempt. Without a token that names a user, or on a
    /// soft-blocked store, nothing is claimed and the call answers 0.
    ///
    /// # Errors
    /// `ATTACHMENT_PORTS_MISSING` when no transfer port is attached, and
    /// [`EngineError::Store`] when the queue cannot be claimed or updated.
    pub async fn drive_attachment_queue(
        &self,
        bytes: Arc<dyn AttachmentBytes>,
        limit: usize,
    ) -> Result<usize, EngineError> {
        let _turn = self.network_gate().lock().await;
        self.drive_uploads(bytes, limit).await
    }

    /// The caller owns the network gate, including during crash recovery in `sync`.
    pub(crate) async fn drive_uploads(
        &self,
        bytes: Arc<dyn AttachmentBytes>,
        limit: usize,
    ) -> Result<usize, EngineError> {
        let transfer = self
            .transfer
            .as_ref()
            .ok_or(EngineError::AttachmentPortsMissing)?;
        if limit == 0 || !self.attachments_reach_storage()? {
            return Ok(0);
        }

        let pending = self.upload_page(limit)?;
        let mut completed = 0usize;
        let mut yielded = false;
        for entry in pending.iter().take(limit) {
            // A local edit can cancel, replace or remove a later job while a transfer awaits.
            if yielded && self.store.get_attachment(&entry.reference)?.as_ref() != Some(entry) {
                continue;
            }
            let now = (self.deps.now)();
            #[cfg(not(target_arch = "wasm32"))]
            if matches!(self.relocation(entry), super::Relocation::Blocked) {
                continue;
            }
            if !self.claim_for_drive(&entry.reference, AttachmentState::Uploading, &now)? {
                continue;
            }

            if !self.claimed_upload_still_live(entry, &now)? {
                continue;
            }
            if self
                .drive_claimed_upload(transfer.as_ref(), bytes.as_ref(), entry)
                .await?
            {
                completed += 1;
            }
            yielded = true;
            if !self.attachments_reach_storage()? {
                return Ok(completed);
            }
        }
        self.finish_upload_page(&pending, limit, completed)?;
        Ok(completed)
    }

    /// A late reply must not settle a replacement job or confirm under another session.
    pub(super) fn holds_transfer_claim(
        &self,
        entry: &AttachmentEntry,
        state: AttachmentState,
    ) -> Result<bool, EngineError> {
        if !self.store.holds_attachment_claim(entry, state)? {
            return Ok(false);
        }
        if self.attachments_reach_storage()? {
            return Ok(true);
        }
        self.record_transfer_failure(entry, &TransferError::Unauthorized, &(self.deps.now)())?;
        Ok(false)
    }

    // One claimed upload is one linear transaction: read the bytes, send them,
    // confirm them, and record what each step left durable. Splitting it would
    // hand the pieces the same locals back as arguments.
    #[expect(clippy::too_many_lines)]
    async fn drive_claimed_upload(
        &self,
        transfer: &dyn Transfer,
        bytes: &dyn AttachmentBytes,
        entry: &AttachmentEntry,
    ) -> Result<bool, EngineError> {
        let now = (self.deps.now)();
        #[cfg(target_arch = "wasm32")]
        let local_path = {
            let Some(local_path) = entry.local_path.clone() else {
                self.record_local_failure(&entry.reference, "missing sandbox bytes", &now)?;
                return Ok(false);
            };
            local_path
        };
        #[cfg(not(target_arch = "wasm32"))]
        let (local_path, verify) = match self.upload_source(entry) {
            super::UploadSource::Skip => {
                if entry.local_path.is_none() {
                    self.record_local_failure(&entry.reference, "missing sandbox bytes", &now)?;
                } else {
                    self.restore_claim_snapshot(entry, &now)?;
                }
                return Ok(false);
            }
            super::UploadSource::Read { path, verify } => {
                if entry.local_path.is_none() {
                    self.record_local_failure(&entry.reference, "missing sandbox bytes", &now)?;
                    return Ok(false);
                }
                (path, verify)
            }
        };

        let payload = match bytes.read_local(&local_path) {
            Ok(b) => b,
            Err(e) => {
                #[cfg(not(target_arch = "wasm32"))]
                if verify {
                    self.restore_claim_snapshot(entry, &now)?;
                    return Ok(false);
                }
                let code = match &e {
                    EngineError::Transfer(error) => failure_code(error).to_string(),
                    other => other.code(),
                };
                self.store.update_attachment_state(
                    &entry.reference,
                    AttachmentState::Failed,
                    false,
                    Some(AttachmentFailure {
                        message: &e.to_string(),
                        code: &code,
                    }),
                    &now,
                )?;
                return Ok(false);
            }
        };
        #[cfg(not(target_arch = "wasm32"))]
        if verify {
            let digest = sha256_hex(&payload);
            if entry.sha256.as_deref() != Some(digest.as_str()) {
                self.restore_claim_snapshot(entry, &now)?;
                return Ok(false);
            }
            self.remember_relocated_path(entry, &local_path)?;
        }

        let target = UploadTarget {
            bucket: entry.bucket.clone(),
            path: entry.reference.clone(),
            content_type: entry
                .content_type
                .clone()
                .unwrap_or_else(|| "application/octet-stream".into()),
        };
        let start = u64::try_from(entry.chunk_offset).unwrap_or(0);
        let tus = entry.tus_url.clone();

        let uploaded = upload_with_policy(transfer, &target, &payload, start, tus).await;
        if !self.holds_transfer_claim(entry, AttachmentState::Uploading)? {
            return Ok(false);
        }
        match uploaded {
            Ok(progress) => {
                let done_now = (self.deps.now)();
                let uploaded = i64::try_from(progress.bytes_uploaded).unwrap_or(i64::MAX);
                // The claim survives this write: the bytes are up but nothing is
                // durable until `confirm` settles, so a kill in that window must
                // still be a row crash recovery can see.
                self.store.upsert_attachment_progress(
                    &entry.reference,
                    uploaded,
                    uploaded,
                    progress.tus_url.as_deref(),
                    AttachmentState::Uploading,
                    true,
                    &done_now,
                )?;

                let sha256 = entry.sha256.clone().unwrap_or_else(|| sha256_hex(&payload));
                let content_type = entry
                    .content_type
                    .clone()
                    .unwrap_or_else(|| "application/octet-stream".into());
                // A row that never recorded a positive size confirms the length
                // of the bytes actually sent, never 0.
                let size = entry
                    .size
                    .filter(|declared| *declared > 0)
                    .and_then(|declared| u64::try_from(declared).ok())
                    .unwrap_or(payload.len() as u64);
                let object = ObjectTarget {
                    bucket: entry.bucket.clone(),
                    path: entry.reference.clone(),
                };
                let meta = ConfirmMeta {
                    sha256,
                    size,
                    content_type,
                };

                let confirmed = transfer.confirm(&object, &meta, &entry.table).await;
                if !self.holds_transfer_claim(entry, AttachmentState::Uploading)? {
                    return Ok(false);
                }
                match confirmed {
                    Ok(()) => {
                        self.store.upsert_attachment_progress(
                            &entry.reference,
                            uploaded,
                            uploaded,
                            progress.tus_url.as_deref(),
                            AttachmentState::Synced,
                            false,
                            &done_now,
                        )?;
                        Ok(true)
                    }
                    Err(e) => {
                        self.record_transfer_failure(entry, &e, &done_now)?;
                        Ok(false)
                    }
                }
            }
            Err(e) => {
                let fail_now = (self.deps.now)();
                // Persist the interrupted transfer's own resume state: the offset
                // the server confirmed and its live session URL. A `None` URL
                // leaves the stored one in place (the SQL COALESCE), so a fresh
                // session is never invented for a row that already has one.
                if let kizunasync_transfer::TransferError::Interrupted { offset, tus_url } = &e {
                    let at = i64::try_from(*offset).unwrap_or(i64::MAX);
                    self.store.upsert_attachment_progress(
                        &entry.reference,
                        at,
                        at,
                        tus_url.as_deref(),
                        AttachmentState::Failed,
                        false,
                        &fail_now,
                    )?;
                } else {
                    self.record_transfer_failure(entry, &e, &fail_now)?;
                }
                Ok(false)
            }
        }
    }
}
