//! Push: candidate selection, `push_once`, and verdict/abort reconciliation.

use super::{
    MALFORMED_PUSH_RESPONSE, SyncEngine, UNKNOWN_BATCH_OFFENDER, UNKNOWN_SIGNAL,
    UNKNOWN_VERDICT_REASON, VERDICT_BIJECTION,
};
use crate::config::{EngineEvent, SoftBlockReason};
use crate::error::EngineError;
use kizunasync_protocol::{
    ColumnValues, Mutation, PushBatch, PushRequest, RejectReason, SignalType, UnreadableServerRow,
    Verdict, WireBatchOutcome, WireVerdictKind, parse_wire_member,
};
use kizunasync_store::{RejectionKind, RejectionRecord};
use std::collections::{BTreeMap, BTreeSet};

/// How many queued entries one push scans when the head is un-batched. A
/// batched head is read WHOLE instead (see [`SyncEngine::push_candidates`]), so
/// this bound can never cut an atomic group in half.
const PUSH_SCAN_LIMIT: usize = 500;

impl SyncEngine {
    /// Only a full page with one batch id can hide a continuation. Sending
    /// that prefix on its own would split an atomic group.
    pub(super) fn push_candidates(
        &self,
    ) -> Result<(Vec<kizunasync_store::OutboxEntry>, bool), EngineError> {
        let mut entries = self.store.list_outbox(PUSH_SCAN_LIMIT)?;
        let Some(head) = entries.first() else {
            return Ok((entries, false));
        };
        let atomic = head.batch_id.is_some();
        if let Some(end) = entries
            .iter()
            .position(|entry| entry.batch_id != head.batch_id)
        {
            entries.truncate(end);
        } else if entries.len() == PUSH_SCAN_LIMIT
            && let Some(id) = head.batch_id.as_deref()
        {
            return Ok((self.store.list_outbox_batch_run(head.seq, id)?, true));
        }
        Ok((entries, atomic))
    }

    /// One push request/response cycle: send the current batched head (or
    /// bounded scan) and reconcile the verdict against the store.
    ///
    /// Exactly one round per call, and no loop: draining the queue is
    /// [`Self::sync_push`], which repeats this call under its own
    /// `MAX_PUSH_ROUNDS` bound. A caller driving `push_once` itself owns that
    /// bound.
    ///
    /// Waits for the network call in flight, like every call that reaches the
    /// network.
    ///
    /// # Errors
    ///
    /// Returns [`EngineError`] when the remote call fails or the reply is
    /// malformed.
    pub async fn push_once(&self) -> Result<(), EngineError> {
        let _turn = self.network.lock().await;
        // A soft-blocked client makes no further RPC (lifecycle/002).
        if self.blocks_network()? {
            return Ok(());
        }

        let (entries, atomic) = self.push_candidates()?;
        self.push_entries(&entries, atomic).await
    }

    /// Send exactly `entries` as one push and reconcile the reply. `atomic` is
    /// what [`Self::push_candidates`] answered for the run `entries` comes from,
    /// so only an atomic batch is ever reconciled as an abort.
    ///
    /// # Errors
    ///
    /// Returns [`EngineError`] when the remote call fails or the reply is
    /// malformed.
    pub(super) async fn push_entries(
        &self,
        entries: &[kizunasync_store::OutboxEntry],
        atomic: bool,
    ) -> Result<(), EngineError> {
        if entries.is_empty() {
            return Ok(());
        }

        let mut mutations: Vec<Mutation> = Vec::with_capacity(entries.len());
        for entry in entries {
            mutations.push(Mutation {
                mutation_id: entry.mutation_id.clone(),
                table: entry.table.clone(),
                pk: entry.pk.clone(),
                op: entry.op,
                columns: entry.columns.clone(),
                precondition: entry.precondition.clone(),
                hlc: entry.hlc.clone(),
                transforms: entry.transforms.clone(),
            });
        }
        // No await separates this read from the caller's `blocks_network` check.
        let owner = self.owner_subject()?;
        let req = PushRequest {
            client_id: Some(self.client_id()?),
            schema_version: self.config.schema_version,
            batch: PushBatch { atomic, mutations },
            // The exactly-once watermark: the last mutation the server told us it
            // applied, so a retried batch is deduplicated server-side instead of
            // applied twice (`request-build.ts` sends the same field).
            last_mutation_id: self.store.last_mutation_id()?,
        };

        let resp = self.remote.push_for(owner.as_deref(), req).await?;
        match (&resp.signal, &resp.batch, &resp.verdicts) {
            (Some(signal), None, None) => return self.apply_push_signal(&signal.signal_type),
            (None, Some(batch), None) => {
                self.reconcile_abort(entries, batch, atomic, &resp.unreadable)?;
            }
            (None, None, Some(verdicts)) => {
                self.reconcile_verdicts(verdicts, entries, &resp.unreadable)?;
            }
            _ => {
                return Err(EngineError::protocol(
                    MALFORMED_PUSH_RESPONSE,
                    "push response must carry exactly one of signal, batch or verdicts",
                ));
            }
        }
        self.announce_unreadable_server_rows(&resp.unreadable, entries);
        Ok(())
    }

    fn apply_push_signal(&self, signal: &str) -> Result<(), EngineError> {
        match parse_wire_member::<SignalType>(signal) {
            Some(SignalType::ResetRequired) => {
                // The schema handshake precedes every write, so the whole outbox stays queued.
                let announcement = self
                    .store
                    .transaction(|| self.latch_soft_block(SoftBlockReason::ResetRequired))?;
                self.emit(&announcement);
                Ok(())
            }
            Some(SignalType::CheckpointExpired) | None => Err(EngineError::protocol(
                UNKNOWN_SIGNAL,
                format!("unknown push signal \"{signal}\""),
            )),
        }
    }

    /// One `ROW_UNREADABLE` per row whose server copy the reply carried and this
    /// client cannot read, once the reply is durable.
    fn announce_unreadable_server_rows(
        &self,
        unreadable: &[UnreadableServerRow],
        entries: &[kizunasync_store::OutboxEntry],
    ) {
        let reports: BTreeMap<(&str, &str), &str> = unreadable
            .iter()
            .filter_map(|lost| {
                let entry = entries
                    .iter()
                    .find(|entry| entry.mutation_id == lost.mutation_id)?;
                Some((
                    (entry.table.as_str(), entry.pk.as_str()),
                    lost.reason.as_str(),
                ))
            })
            .collect();

        for ((table, pk), reason) in reports {
            self.emit(&EngineEvent::RowUnreadable {
                table: table.to_owned(),
                pk: pk.to_owned(),
                reason: reason.to_owned(),
            });
        }
    }

    /// Reconcile an atomic-batch abort (P:verdict-completeness-transforms-and-conflict-rejection / D-atomic-batch-abort): the server reverted the whole
    /// batch, so the client mirrors that by reverting every sent member: the
    /// offender to the abort's authoritative `server_row` (see
    /// [`revert_target`]), every other member to its own captured pre-image (the
    /// abort names only the offender). Reverting
    /// last-applied first makes two members on the SAME pk settle on the pre-batch
    /// state. One journal row and one `BATCH_ABORTED` event: the member reverts are
    /// consequences of the offender's verdict, not verdicts of their own.
    ///
    /// Every guard runs BEFORE the first store write, so a malformed abort never
    /// clears writes the server may still hold. The reverts wipe the effect of
    /// writes queued behind the batch, so the same transaction ends with the
    /// D-outbox-rebase overlay over the reverted rows.
    fn reconcile_abort(
        &self,
        entries: &[kizunasync_store::OutboxEntry],
        abort: &kizunasync_protocol::BatchOutcome,
        request_atomic: bool,
        unreadable: &[UnreadableServerRow],
    ) -> Result<(), EngineError> {
        if !request_atomic {
            return Err(EngineError::protocol(
                MALFORMED_PUSH_RESPONSE,
                "push answered a non-atomic request with a batch abort \
                 (P:verdict-completeness-transforms-and-conflict-rejection: only atomic:true batches abort)",
            ));
        }
        if parse_wire_member::<WireBatchOutcome>(&abort.outcome) != Some(WireBatchOutcome::Aborted)
        {
            return Err(EngineError::protocol(
                MALFORMED_PUSH_RESPONSE,
                format!(
                    "push batch abort carries an unknown outcome \"{}\" (P:verdict-completeness-transforms-and-conflict-rejection closed union)",
                    abort.outcome
                ),
            ));
        }
        let reason = abort.reason.as_deref().unwrap_or_default();
        if parse_wire_member::<RejectReason>(reason).is_none() {
            return Err(EngineError::protocol(
                UNKNOWN_VERDICT_REASON,
                format!(
                    "push batch abort carries an unknown reject reason \"{reason}\" \
                     (D-rejection-reasons closed union)"
                ),
            ));
        }
        let offender_id = abort.offender_mutation_id.as_deref().unwrap_or_default();
        let Some(offender) = entries.iter().find(|e| e.mutation_id == offender_id) else {
            return Err(EngineError::protocol(
                UNKNOWN_BATCH_OFFENDER,
                format!(
                    "push batch abort's offender_mutation_id \"{offender_id}\" is not a member \
                     of the sent batch (D-atomic-batch-abort)"
                ),
            ));
        };

        // ONE transaction for the whole batch, for the same reason the verdict path
        // needs one: a member revert that lands while its outbox entry survives
        // would be replayed by the next push.
        let now = (self.deps.now)();
        self.store.transaction(|| {
            let mut reset = BTreeSet::new();
            for entry in entries.iter().rev() {
                let target = if entry.mutation_id == offender_id {
                    revert_target(abort.server_row.as_ref(), entry, unreadable)
                } else {
                    entry.pre_image.as_ref()
                };
                self.revert_row_to(&entry.table, &entry.pk, target)?;
                reset.insert((entry.table.clone(), entry.pk.clone()));
            }
            self.journal_rejection(
                offender,
                RejectionKind::BatchAborted,
                reason,
                abort.server_row.as_ref(),
            )?;
            let clear: Vec<String> = entries.iter().map(|e| e.mutation_id.clone()).collect();
            self.store.clear_outbox_ids(&clear)?;
            self.store.overlay_pending(&reset, &now)?;
            Ok::<(), EngineError>(())
        })?;
        self.emit(&EngineEvent::BatchAborted {
            offender_mutation_id: offender.mutation_id.clone(),
            reason: reason.to_string(),
        });
        self.emit_changed(entries.iter().map(|entry| entry.table.clone()).collect());
        Ok(())
    }

    /// Reconcile per-mutation verdicts IN REQUEST ORDER.
    ///
    /// I-5 bijection: exactly one verdict per sent mutation, same order AND same
    /// `mutation_id`. Both the bijection and the closed unions are checked over the
    /// WHOLE reply before anything is written, so a malformed reply never even
    /// opens a transaction; the writes that follow are then ONE transaction, so a
    /// store fault halfway leaves nothing half-applied either.
    fn reconcile_verdicts(
        &self,
        verdicts: &[Verdict],
        entries: &[kizunasync_store::OutboxEntry],
        unreadable: &[UnreadableServerRow],
    ) -> Result<(), EngineError> {
        check_verdicts(verdicts, entries)?;

        // ONE transaction for the whole batch: a store fault at verdict N must not
        // leave the reverts, the watermark and the journal of verdicts 0..N behind
        // with their outbox entries still queued: the next push would replay
        // writes that were already compensated.
        let rejected = self
            .store
            .transaction(|| self.write_verdicts(verdicts, entries, unreadable))?;

        // Announced only once the batch is durable: an event for a rolled-back
        // revert would tell the app about a loss that did not happen.
        for (mutation_id, reason) in rejected {
            self.emit(&EngineEvent::MutationRejected {
                mutation_id,
                reason,
            });
        }

        self.emit_changed(entries.iter().map(|entry| entry.table.clone()).collect());
        Ok(())
    }

    /// The verdicts' store writes, in request order, answering the rejected
    /// `(mutation_id, reason)` pairs. Runs inside [`Self::reconcile_verdicts`]'s
    /// transaction: never call it outside one.
    ///
    /// A server row installed by an applied verdict and a compensating revert
    /// both reset their row, wiping any queued write on it, so the batch ends
    /// with the D-outbox-rebase overlay over every reset row. A write the
    /// server applied without returning its row is laid back only when an
    /// EARLIER verdict of this batch reset that row: a server row that resets
    /// it later in the batch was rendered with the write already applied.
    ///
    /// Every applied write is remembered as pushed, so a later pull does not
    /// journal a conflict this device's own write won
    /// (D-conflict-journal-visibility).
    ///
    /// The verdicts are server evidence for the attachment refs they settle:
    /// the refs an applied write removed or replaced, and the refs a rejected
    /// write introduced that its server row does not carry
    /// ([`SyncEngine::settle_dropped_refs`]).
    fn write_verdicts(
        &self,
        verdicts: &[Verdict],
        entries: &[kizunasync_store::OutboxEntry],
        unreadable: &[UnreadableServerRow],
    ) -> Result<Vec<(String, String)>, EngineError> {
        let now = (self.deps.now)();
        let mut reset = BTreeSet::new();
        let mut rejected = Vec::new();
        let mut applied = Vec::new();
        let mut dropped = BTreeSet::new();
        for (verdict, entry) in verdicts.iter().zip(entries) {
            let row = (entry.table.clone(), entry.pk.clone());
            if verdict.verdict == "applied" {
                self.refs_an_applied_write_dropped(entry, &mut dropped);
                match &verdict.server_row {
                    Some(server_row) => {
                        self.store
                            .put_server_row(&entry.table, &entry.pk, server_row, "0")?;
                        reset.insert(row);
                    }
                    None if reset.contains(&row) => {
                        self.store.overlay_entry(entry, &now)?;
                    }
                    None => {}
                }
                self.store.set_last_mutation_id(&entry.mutation_id)?;
                applied.push(entry.mutation_id.as_str());
                continue;
            }
            let reason = verdict.reason.as_deref().unwrap_or_default();
            self.refs_a_rejected_write_introduced(entry, verdict.server_row.as_ref(), &mut dropped);
            // Compensating revert (P:verdict-completeness-transforms-and-conflict-rejection): a server_row map ⇒ set the local row;
            // null ⇒ the row is invoker-invisible or deleted ⇒ delete + shadow.
            let target = revert_target(verdict.server_row.as_ref(), entry, unreadable);
            // The pre-image of a later write holds the earlier ones, so a row this batch already reset is not taken back to it.
            if !(is_unreadable(entry, unreadable) && reset.contains(&row)) {
                self.revert_row_to(&entry.table, &entry.pk, target)?;
            }
            reset.insert(row);
            let kind = if reason == "SUPERSEDED" {
                RejectionKind::Superseded
            } else {
                RejectionKind::Rejected
            };
            self.journal_rejection(entry, kind, reason, verdict.server_row.as_ref())?;
            rejected.push((entry.mutation_id.clone(), reason.to_string()));
        }

        self.store.record_pushed(&applied, &now)?;
        let clear: Vec<String> = entries.iter().map(|e| e.mutation_id.clone()).collect();
        self.store.clear_outbox_ids(&clear)?;
        self.store.overlay_pending(&reset, &now)?;
        self.settle_dropped_refs(&dropped, &BTreeSet::new(), &now)?;
        Ok(rejected)
    }

    /// The single compensating-revert primitive (P:verdict-completeness-transforms-and-conflict-rejection): install `target` as the
    /// local row, or delete it + write the no-resurrection shadow when there is no
    /// target.
    fn revert_row_to(
        &self,
        table: &str,
        pk: &str,
        target: Option<&ColumnValues>,
    ) -> Result<(), EngineError> {
        match target {
            None => self.store.revert_row(table, pk, None)?,
            Some(row) => {
                self.store.put_server_row(table, pk, row, "0")?;
            }
        }
        Ok(())
    }

    /// Durable trace of a lost write. `MUTATION_REJECTED` / `BATCH_ABORTED` are
    /// fire-and-forget, so the journal row is what an app reads afterwards to
    /// explain the loss.
    fn journal_rejection(
        &self,
        entry: &kizunasync_store::OutboxEntry,
        kind: RejectionKind,
        reason: &str,
        server_row: Option<&ColumnValues>,
    ) -> Result<(), EngineError> {
        self.store.insert_rejection(&RejectionRecord {
            mutation_id: entry.mutation_id.clone(),
            table: entry.table.clone(),
            pk: entry.pk.clone(),
            kind,
            reason: reason.to_string(),
            changed_columns: entry.columns.keys().cloned().collect(),
            columns: Some(entry.columns.clone()),
            server_row: server_row.cloned(),
            at: (self.deps.now_millis)(),
            dismissed: false,
        })?;
        Ok(())
    }
}

/// Whether the reply answered `entry` with a server row this client cannot read.
fn is_unreadable(
    entry: &kizunasync_store::OutboxEntry,
    unreadable: &[UnreadableServerRow],
) -> bool {
    unreadable
        .iter()
        .any(|lost| lost.mutation_id == entry.mutation_id)
}

/// Where a refused write's row goes back to: the server's row, or the write's
/// own pre-image when the server row cannot be read, which says nothing about
/// whether the row is still there.
fn revert_target<'a>(
    server_row: Option<&'a ColumnValues>,
    entry: &'a kizunasync_store::OutboxEntry,
    unreadable: &[UnreadableServerRow],
) -> Option<&'a ColumnValues> {
    if is_unreadable(entry, unreadable) {
        entry.pre_image.as_ref()
    } else {
        server_row
    }
}

/// The I-5 bijection and the closed unions of a verdict reply, checked over the
/// WHOLE reply before anything is written.
fn check_verdicts(
    verdicts: &[Verdict],
    entries: &[kizunasync_store::OutboxEntry],
) -> Result<(), EngineError> {
    if verdicts.len() != entries.len() {
        return Err(EngineError::protocol(
            VERDICT_BIJECTION,
            format!(
                "push returned {} verdicts for {} mutations (I-5)",
                verdicts.len(),
                entries.len()
            ),
        ));
    }
    for (index, (verdict, entry)) in verdicts.iter().zip(entries).enumerate() {
        if verdict.mutation_id != entry.mutation_id {
            return Err(EngineError::protocol(
                VERDICT_BIJECTION,
                format!(
                    "push verdict {index} mutation_id \"{}\" != outbox \"{}\" \
                     (I-5 bijection broken)",
                    verdict.mutation_id, entry.mutation_id
                ),
            ));
        }
        match parse_wire_member::<WireVerdictKind>(verdict.verdict.as_str()) {
            Some(WireVerdictKind::Applied) => {}
            Some(WireVerdictKind::Rejected) => {
                let reason = verdict.reason.as_deref().unwrap_or_default();
                if parse_wire_member::<RejectReason>(reason).is_none() {
                    return Err(EngineError::protocol(
                        UNKNOWN_VERDICT_REASON,
                        format!(
                            "push verdict carries an unknown reject reason \"{reason}\" \
                             (D-rejection-reasons closed union)"
                        ),
                    ));
                }
            }
            None => {
                return Err(EngineError::protocol(
                    UNKNOWN_VERDICT_REASON,
                    format!(
                        "push verdict carries an unknown verdict kind \"{}\"",
                        verdict.verdict
                    ),
                ));
            }
        }
    }
    Ok(())
}
