/**
 * Attaches the three capture triggers a synced table carries: insert/update,
 * delete, and truncate. Tests that provision a table by hand use this so a
 * fixture cannot omit the statement trigger that records a TRUNCATE.
 */

import type { SQL } from 'bun'

/** The statements that drop-then-create the three capture triggers on `public.<table>`. */
export function captureTriggersSql(table: string): string {
  return `
    drop trigger if exists kizunasync_track_change on public.${table};
    drop trigger if exists kizunasync_track_delete on public.${table};
    drop trigger if exists kizunasync_track_truncate on public.${table};
    create trigger kizunasync_track_change after insert or update on public.${table}
      for each row execute function kizunasync.track_change();
    create trigger kizunasync_track_delete after delete on public.${table}
      for each row execute function kizunasync.track_delete();
    create trigger kizunasync_track_truncate before truncate on public.${table}
      for each statement execute function kizunasync.track_truncate();
  `
}

/** Drop-then-create the three capture triggers on `public.<table>`. */
export async function attachCaptureTriggers(db: SQL, table: string): Promise<void> {
  await db.unsafe(captureTriggersSql(table))
}
