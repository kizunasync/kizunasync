use super::LocalStore;
use crate::error::StoreError;
use crate::mapping::{OUTBOX_SELECT, map_outbox};
use crate::transaction::TransactionScope;
use crate::types::OutboxEntry;
use kizunasync_db::params;

impl LocalStore {
    /// How many outbox entries are queued and not currently in flight.
    ///
    /// # Errors
    ///
    /// [`StoreError::Sqlite`] when the count cannot be read.
    pub fn outbox_depth(&self) -> Result<usize, StoreError> {
        self.memory.queued(|| self.count_outbox())
    }

    fn count_outbox(&self) -> Result<usize, StoreError> {
        let n: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM _kizunasync_outbox WHERE in_flight = 0",
            [],
            |r| r.get(0),
        )?;
        // `COUNT(*)` is never negative, so the saturation is unreachable.
        Ok(usize::try_from(n).unwrap_or(0))
    }

    /// Read the first page, total depth and inspector metadata at one commit.
    /// The callback reads this store's metadata inside the same transaction.
    ///
    /// # Errors
    /// Returns transaction, page, count or callback errors.
    pub fn outbox_snapshot<M, E>(
        &self,
        limit: usize,
        metadata: impl FnOnce() -> Result<M, E>,
    ) -> Result<(Vec<OutboxEntry>, usize, M), E>
    where
        E: From<StoreError>,
    {
        let scope = TransactionScope::deferred(&self.conn, &self.memory)?;
        let page = self.list_outbox(limit)?;
        let state = metadata()?;
        // Another handle may have advanced the live cache beyond this snapshot.
        let depth = if page.len() < limit {
            page.len()
        } else {
            self.count_outbox()?
        };
        scope.commit()?;
        Ok((page, depth, state))
    }

    /// For each queued key, whether a row existed immediately before its first
    /// pending write. Later pre-images include the device's own edits.
    ///
    /// # Errors
    /// [`StoreError::Sqlite`] when the queued keys cannot be read.
    pub fn pending_row_bases(&self) -> Result<Vec<(String, String, bool)>, StoreError> {
        let mut statement = self.conn.prepare(
            "SELECT table_name, pk, pre_image_json IS NOT NULL FROM _kizunasync_outbox
             WHERE seq IN (
                 SELECT MIN(seq) FROM _kizunasync_outbox WHERE in_flight = 0 GROUP BY table_name, pk
             )",
        )?;
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        Ok(rows.collect::<Result<_, kizunasync_db::Error>>()?)
    }

    /// The oldest `limit` queued entries in FIFO order.
    ///
    /// # Errors
    ///
    /// [`StoreError::Sqlite`] on a read failure, [`StoreError::Json`] when a
    /// stored payload is not valid JSON, and
    /// [`StoreError::UnknownVocabulary`] when a row's `op` is outside the
    /// closed union.
    pub fn list_outbox(&self, limit: usize) -> Result<Vec<OutboxEntry>, StoreError> {
        let mut stmt = self
            .conn
            .prepare(&format!("{OUTBOX_SELECT} ORDER BY seq ASC LIMIT ?1"))?;
        let mut rows = stmt.query(params![i64::try_from(limit).unwrap_or(i64::MAX)])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(map_outbox(&row)?);
        }
        Ok(out)
    }

    /// The queued writes to the row under `pk`, oldest first.
    ///
    /// # Errors
    ///
    /// The faults [`Self::list_outbox`] reports.
    pub fn list_outbox_of(&self, table: &str, pk: &str) -> Result<Vec<OutboxEntry>, StoreError> {
        let mut stmt = self.conn.prepare(&format!(
            "{OUTBOX_SELECT} AND table_name = ?1 AND pk = ?2 ORDER BY seq ASC"
        ))?;
        let mut rows = stmt.query(params![table, pk])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(map_outbox(&row)?);
        }
        Ok(out)
    }

    /// The maximal CONSECUTIVE run of queued entries from `from_seq` that share
    /// `batch_id`: the whole atomic group, with no cap.
    ///
    /// [`Self::list_outbox`]'s bound would truncate a group larger than the
    /// caller's page, and a batch sent as two `atomic:true` requests is not
    /// all-or-nothing (P:verdict-completeness-transforms-and-conflict-rejection / D-atomic-batch-abort). The run stops at the first entry
    /// carrying a different `batch_id`, so a later re-use of the same id is a
    /// separate group, exactly as the FIFO scan treats it.
    ///
    /// # Errors
    ///
    /// [`StoreError::Sqlite`] on a read failure, [`StoreError::Json`] when a
    /// stored payload is not valid JSON, and
    /// [`StoreError::UnknownVocabulary`] when a row's `op` is outside the
    /// closed union.
    pub fn list_outbox_batch_run(
        &self,
        from_seq: i64,
        batch_id: &str,
    ) -> Result<Vec<OutboxEntry>, StoreError> {
        let mut stmt = self
            .conn
            .prepare(&format!("{OUTBOX_SELECT} AND seq >= ?1 ORDER BY seq ASC"))?;
        let mut rows = stmt.query(params![from_seq])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let entry = map_outbox(&row)?;
            if entry.batch_id.as_deref() != Some(batch_id) {
                break;
            }
            out.push(entry);
        }
        Ok(out)
    }

    /// Delete every outbox entry whose `mutation_id` is in `ids`: the
    /// exactly-once clear after a confirmed push.
    ///
    /// # Errors
    ///
    /// [`StoreError::Sqlite`] when a delete fails.
    pub fn clear_outbox_ids(&self, ids: &[String]) -> Result<(), StoreError> {
        for id in ids {
            let removed = self.conn.execute(
                "DELETE FROM _kizunasync_outbox WHERE mutation_id = ?1",
                params![id],
            )?;
            self.memory.dequeued(removed);
        }
        Ok(())
    }
}
