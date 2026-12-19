/**
 * A project provisioned with only the insert and delete capture triggers
 * receives the truncate trigger when the pack runs again. The second apply
 * records one ledger row for that trigger, a TRUNCATE is captured, and a third
 * apply changes nothing.
 */

import { afterAll, describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectOrSkip } from './support/pg'

const PACK = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../supabase/migrations/0001_kizuna_init.sql'), 'utf8')
const PROBE = '_trunc_upgrade'
const { db, reachable } = await connectOrSkip('truncate-upgrade')

afterAll(async () => {
  if (db !== null) {
    if (reachable) {
      await db.unsafe(`drop table if exists public.${PROBE} cascade`)
      await db`delete from kizunasync._changelog where table_name = ${PROBE}`
      await db`delete from kizunasync._tombstones where table_name = ${PROBE}`
      await db`delete from kizunasync._config where table_name = ${PROBE}`
      await db`delete from kizunasync._provisions where object_name like ${`public.${PROBE}.%`}`
    }
    await db.end()
  }
})

describe.skipIf(!reachable)('re-applying the pack attaches the truncate trigger to a table that already syncs', () => {
  test('a database provisioned with only the two older triggers captures a TRUNCATE after the pack runs again, holds one ledger row, and a third run changes nothing', async () => {
    await db!.unsafe(`
      drop table if exists public.${PROBE} cascade;
      create table public.${PROBE} (id text primary key, title text not null);
    `)
    await db!`
      insert into kizunasync._config (table_name, sync_mode, bucket_column, min_schema_version, register_clients)
      values (${PROBE}, 'read-write', null, 1, false)`
    await db!.unsafe(`
      create trigger kizunasync_track_change after insert or update on public.${PROBE}
        for each row execute function kizunasync.track_change();
      create trigger kizunasync_track_delete after delete on public.${PROBE}
        for each row execute function kizunasync.track_delete();
    `)
    await db!`
      insert into kizunasync._provisions (object_kind, object_name, content_hash, pack_version)
      values
        ('trigger', ${`public.${PROBE}.kizunasync_track_change`}, md5('track_change'), '0.3.0-alpha.1'),
        ('trigger', ${`public.${PROBE}.kizunasync_track_delete`}, md5('track_delete'), '0.3.0-alpha.1')
      on conflict (object_kind, object_name) do nothing`

    await db!.unsafe(PACK)
    await db!.unsafe(`insert into public.${PROBE} (id, title) values ('t1', 'gone')`)
    await db!.unsafe(`truncate public.${PROBE}`)
    const tombstones = await db!`select pk from kizunasync._tombstones where table_name = ${PROBE}`
    const triggers = await db!`
      select t.tgname::text as name
        from pg_trigger t
        join pg_class c on c.oid = t.tgrelid
       where c.relname = ${PROBE} and t.tgname = 'kizunasync_track_truncate' and not t.tgisinternal`
    const ledger = await db!`
      select object_name from kizunasync._provisions
       where object_kind = 'trigger' and object_name = ${`public.${PROBE}.kizunasync_track_truncate`}`

    expect(tombstones.map((row) => row.pk)).toEqual(['t1'])
    expect(triggers).toHaveLength(1)
    expect(ledger).toHaveLength(1)

    const before = await db!`
      select object_kind, object_name, content_hash, pack_version
        from kizunasync._provisions
       order by object_kind, object_name`

    await db!.unsafe(PACK)
    const after = await db!`
      select object_kind, object_name, content_hash, pack_version
        from kizunasync._provisions
       order by object_kind, object_name`
    const triggersAgain = await db!`
      select t.tgname::text as name
        from pg_trigger t
        join pg_class c on c.oid = t.tgrelid
       where c.relname = ${PROBE} and t.tgname = 'kizunasync_track_truncate' and not t.tgisinternal`

    expect(after).toEqual(before)
    expect(triggersAgain).toHaveLength(1)
  })
})
