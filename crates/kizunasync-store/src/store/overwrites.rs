use super::LocalStore;
use crate::error::StoreError;
use crate::types::{NewOverwrite, OverwriteRecord};
use kizunasync_db::params;

const OVERWRITE_SELECT: &str = "SELECT id, table_name, pk, column_name, loser_value,
    winner_mutation_id, conflict_mode, winner_seq, at, dismissed
    FROM _kizunasync_overwrites";

impl LocalStore {
    /// Journals one overwrite the pull just committed, so a surface can show
    /// what a peer replaced (D-conflict-journal-visibility). Not keyed by our
    /// `mutation_id`: the winner is a peer's push.
    ///
    /// A row already stored for the same table, primary key, column, winning
    /// mutation, and winning sequence is left as it is, including when that
    /// row was dismissed.
    ///
    /// # Errors
    ///
    /// [`StoreError::Json`] when `loser_value` cannot be encoded, or
    /// [`StoreError::Sqlite`] when the row cannot be written.
    pub fn record_overwrite(&self, overwrite: &NewOverwrite<'_>) -> Result<(), StoreError> {
        self.record_overwrite_if_new(overwrite)?;
        Ok(())
    }

    /// Inserts `overwrite` when no journal row matches its table, primary key,
    /// column, winning mutation, and winning sequence. Dismissed rows match.
    /// Returns the number of rows inserted.
    ///
    /// # Errors
    ///
    /// [`StoreError::Json`] when `loser_value` cannot be encoded, or
    /// [`StoreError::Sqlite`] when the row cannot be written.
    pub fn record_overwrite_if_new(
        &self,
        overwrite: &NewOverwrite<'_>,
    ) -> Result<usize, StoreError> {
        let loser_value = serde_json::to_string(overwrite.loser_value)?;
        // `winner_seq` is nullable, so `IS` matches two absent sequences.
        let inserted = self.conn.execute(
            "INSERT INTO _kizunasync_overwrites(
                table_name, pk, column_name, loser_value, winner_mutation_id,
                conflict_mode, winner_seq, at
             ) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
             WHERE NOT EXISTS (
                SELECT 1 FROM _kizunasync_overwrites
                WHERE table_name = ?1 AND pk = ?2 AND column_name = ?3
                  AND winner_mutation_id = ?5 AND winner_seq IS ?7
             )",
            params![
                overwrite.table,
                overwrite.pk,
                overwrite.column,
                loser_value,
                overwrite.winner_mutation_id,
                overwrite.conflict_mode,
                overwrite.winner_seq,
                overwrite.at,
            ],
        )?;
        Ok(inserted)
    }

    /// Newest first: the order a "what did a peer overwrite" surface shows.
    /// Dismissed entries are excluded unless `include_dismissed` is set, the
    /// same rule [`Self::list_rejections`] follows.
    ///
    /// # Errors
    ///
    /// [`StoreError::Json`] when a stored `loser_value` will not decode, or
    /// [`StoreError::Sqlite`] when the query fails.
    pub fn list_overwrites(
        &self,
        include_dismissed: bool,
    ) -> Result<Vec<OverwriteRecord>, StoreError> {
        let filter = if include_dismissed {
            ""
        } else {
            " WHERE dismissed = 0"
        };
        let sql = format!("{OVERWRITE_SELECT}{filter} ORDER BY at DESC, id DESC");
        let mut stmt = self.conn.prepare(&sql)?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(OverwriteRecord {
                id: row.get(0)?,
                table: row.get(1)?,
                pk: row.get(2)?,
                column: row.get(3)?,
                loser_value: serde_json::from_str(row.text(4)?)?,
                winner_mutation_id: row.get(5)?,
                conflict_mode: row.get(6)?,
                winner_seq: row.get(7)?,
                at: row.get(8)?,
                dismissed: row.get::<_, i64>(9)? != 0,
            });
        }
        Ok(out)
    }

    /// Acknowledge one journalled overwrite. Returns `false` when no row matched.
    ///
    /// # Errors
    ///
    /// [`StoreError::Sqlite`] when the update fails.
    pub fn dismiss_overwrite(&self, id: i64) -> Result<bool, StoreError> {
        let n = self.conn.execute(
            "UPDATE _kizunasync_overwrites SET dismissed = 1 WHERE id = ?1",
            params![id],
        )?;
        Ok(n == 1)
    }
}
