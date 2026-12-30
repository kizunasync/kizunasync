/**
 * Retention against real Postgres: what reap_tombstones, compact_changelog and
 * prune_clients delete, and on which knob. Bucket grants follow their user only,
 * never their age. Compaction also drops the conflict-journal rows whose winning
 * changelog row is gone and the changelog rows a newer tombstone supersedes, and
 * a delete clears the row's HLC state even when it bypasses push.
 *
 * Every case runs inside a rolled-back transaction, so the database is untouched:
 * the three functions are called directly (they refuse a client JWT, and these run
 * as the owner with no JWT set). Skips loudly with a named reason when no database
 * is reachable.
 */

import { describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import * as fc from 'fast-check'
import { DB_URL, connectOrSkip } from './support/pg'
import { actAs, closeAfterAll, inRolledBackTxn, insertUser } from './support/transaction'
import { attachCaptureTriggers, captureTriggersSql } from './support/triggers'

const { db, reachable } = await connectOrSkip('retention')

closeAfterAll(db)

/** Two changelog rows for one new todos pk, so the older one is superseded; returns the pk. */
async function seedSuperseded(tx: SQL): Promise<string> {
  const [first] = await tx`
    insert into kizunasync._changelog (seq, table_name, pk, op)
    values (nextval('kizunasync._change_seq'), 'todos', gen_random_uuid(), 'upsert')
    returning pk::text as pk`
  const pk = (first as { pk: string }).pk

  await tx`
    insert into kizunasync._changelog (seq, table_name, pk, op)
    values (nextval('kizunasync._change_seq'), 'todos', ${pk}::uuid, 'upsert')`

  return pk
}

// MARK: - Generated retention ages

/** An age against the table's effective retention, or a number of hours. */
type TAge = 'inside' | 'limit' | 'outside' | 'now' | 'ancient' | number

interface IReapTable {
  configured: boolean
  ttl: number | null
  tombstones: TAge[]
  changes: TAge[]
  stamps: number
}

interface IReapCase {
  defaultTtl: number
  previousAbove: boolean
  tables: IReapTable[]
}

interface ILedgerRow {
  table: string
  pk: string
  hours: number
  configured: boolean
  retention: number
}

/** A watermark no sequence value of the run reaches. */
const WATERMARK_ABOVE = 1_000_000_000_000

const days = fc.integer({ min: 1, max: 30 })

const ages = fc.array(fc.constantFrom<TAge>('inside', 'limit', 'outside', 'now', 'ancient'), { maxLength: 8, size: 'max' })

const reapCase: fc.Arbitrary<IReapCase> = fc.record({
  defaultTtl: days,
  previousAbove: fc.boolean(),
  tables: fc.array(fc.record({ configured: fc.boolean(), ttl: fc.option(days), tombstones: ages, changes: ages, stamps: fc.nat(3) }), { minLength: 1, maxLength: 5, size: 'max' }),
})

const oneTable = (defaultTtl: number, table: Partial<IReapTable>): [IReapCase] => [
  { defaultTtl, previousAbove: false, tables: [{ configured: false, ttl: null, tombstones: [], changes: [], stamps: 0, ...table }] },
]

/** A table's own TTL, the inherited default, a removed table with all three ledgers, and a tombstone exactly at the limit. */
const PINNED_REAPS: [IReapCase][] = [
  oneTable(30, { configured: true, ttl: 7, tombstones: [216, 48] }),
  oneTable(3, { configured: true, tombstones: [120, 24] }),
  oneTable(30, { tombstones: [2160], changes: [2160], stamps: 1 }),
  oneTable(1, { tombstones: [240] }),
  oneTable(5, { tombstones: ['limit', 'outside', 'inside'], changes: ['limit', 'outside'], stamps: 2 }),
]

function ageInHours(age: TAge, retention: number): number {
  if (typeof age === 'number') {
    return age
  }
  return { inside: retention * 24 - 1, limit: retention * 24, outside: retention * 24 + 1, now: 0, ancient: 10_000 * 24 }[age]
}

function layOut({ defaultTtl, tables }: IReapCase, column: 'tombstones' | 'changes' | 'stamps'): ILedgerRow[] {
  return tables.flatMap((table, index) => {
    const retention = table.configured ? (table.ttl ?? defaultTtl) : defaultTtl
    const entries: TAge[] = column === 'stamps' ? Array.from({ length: table.stamps }, () => 'now' as const) : table[column]

    return entries.map((age) => ({ table: `_reaped_${index}`, pk: crypto.randomUUID(), hours: ageInHours(age, retention), configured: table.configured, retention }))
  })
}

async function checkReap(generated: IReapCase): Promise<void> {
  const tombstones = layOut(generated, 'tombstones')
  const changes = layOut(generated, 'changes')
  const stamps = layOut(generated, 'stamps')
  const previous = generated.previousAbove ? WATERMARK_ABOVE : 0
  const configured = generated.tables.flatMap((table, index) => (table.configured ? [{ name: `_reaped_${index}`, ttl: table.ttl }] : []))
  const result = await inRolledBackTxn(db!, async (tx) => {
    await tx.unsafe(`
      set local timezone = 'UTC';
      delete from kizunasync._tombstones;
      delete from kizunasync._changelog;
      delete from kizunasync._row_hlc;
      update kizunasync._settings set tombstone_ttl_days = ${generated.defaultTtl} where id;
      update kizunasync._reap_state set reaped_seq = ${previous} where id;
    `)
    await tx`
      insert into kizunasync._config (table_name, sync_mode, tombstone_ttl_days)
      select name, 'read-write', ttl from jsonb_to_recordset(${configured}::jsonb) as c(name text, ttl int)`
    const seeded = await tx`
      insert into kizunasync._tombstones (seq, table_name, pk, deleted_at)
      select nextval('kizunasync._change_seq'), "table", pk, now() - make_interval(hours => hours)
      from jsonb_to_recordset(${tombstones}::jsonb) as r("table" text, pk text, hours int)
      returning seq::text as seq, pk`

    await tx`
      insert into kizunasync._changelog (seq, table_name, pk, op, arrived_at)
      select nextval('kizunasync._change_seq'), "table", pk, 'upsert', now() - make_interval(hours => hours)
      from jsonb_to_recordset(${changes}::jsonb) as r("table" text, pk text, hours int)`
    await tx`
      insert into kizunasync._row_hlc (table_name, pk, column_hlc)
      select "table", pk, '{}'::jsonb from jsonb_to_recordset(${stamps}::jsonb) as r("table" text, pk text)`
    await tx`select kizunasync.reap_tombstones()`
    const [left] = await tx`
      select (select coalesce(jsonb_agg(pk order by pk), '[]') from kizunasync._tombstones) as tombstones,
        (select coalesce(jsonb_agg(pk order by pk), '[]') from kizunasync._changelog) as changes,
        (select coalesce(jsonb_agg(pk order by pk), '[]') from kizunasync._row_hlc) as stamps,
        (select reaped_seq::text from kizunasync._reap_state where id) as watermark`

    return { seeded: [...seeded] as { seq: string; pk: string }[], left }
  })
  const older = new Set(tombstones.filter((row) => row.hours > row.retention * 24).map((row) => row.pk))
  const pksOf = (rows: ILedgerRow[]): string[] => rows.map((row) => row.pk).sort()

  expect(result.left).toEqual({
    tombstones: pksOf(tombstones.filter((row) => !older.has(row.pk))),
    changes: pksOf(changes.filter((row) => row.configured || row.hours <= row.retention * 24)),
    stamps: pksOf(stamps.filter((row) => row.configured)),
    watermark: String(Math.max(previous, ...result.seeded.filter((row) => older.has(row.pk)).map((row) => Number(row.seq)))),
  })
}

describe.skipIf(!reachable)('kizunasync.reap_tombstones', () => {
  test('the reaper keeps exactly the tombstones within their retention, configured table or not', async () => {
    await fc.assert(fc.asyncProperty(reapCase, checkReap), { examples: PINNED_REAPS, numRuns: 30, seed: 7107 })
  })

  test('writes reaped_at on a run that expires nothing', async () => {
    const result = await inRolledBackTxn(db!, async (tx) => {
      await tx`update kizunasync._reap_state set reaped_at = null, reaped_seq = 0 where id`
      await tx`select kizunasync.reap_tombstones()`
      const [state] = await tx`select reaped_at, reaped_seq::text as reaped_seq from kizunasync._reap_state where id`

      return state as { reaped_at: Date | null; reaped_seq: string }
    })

    expect(result.reaped_at).not.toBeNull()
    expect(Number(result.reaped_seq)).toBe(0)
  })
})

// MARK: - Generated ledgers

const COMPACT_PROBE = '_compact_probe'

interface ICompactCase {
  pks: number
  changes: { pk: number; remove: boolean }[]

  /** `position` picks a seq of the run; null is a registration still at cursor "0". */
  clients: { position: number | null; live: boolean }[]

  /** Picks the seq the reap horizon sits at; null leaves it at zero. */
  horizon: number | null
}

interface ICompactPage {
  cursor: string
  has_more: boolean
  signal: { type: string } | null
  rows: { pk: string; row: { title: string } | null; seq: string }[]
  tombstones: { pk: string; seq: string; row?: undefined }[]
}

interface IEntry {
  seq: string
  pk: string
  kind: 'change' | 'tombstone'
}

const compactCase: fc.Arbitrary<ICompactCase> = fc.record({
  pks: fc.integer({ min: 1, max: 10 }),
  changes: fc.array(fc.record({ pk: fc.nat(9), remove: fc.boolean() }), { maxLength: 60, size: 'max' }),
  clients: fc.array(fc.record({ position: fc.option(fc.nat(59), { freq: 3 }), live: fc.boolean() }), { maxLength: 8, size: 'max' }),
  horizon: fc.oneof(fc.constant(null), fc.nat(59)),
})

const written = (pk: number): ICompactCase['changes'][number] => ({ pk, remove: false })

const pinnedLedger = (clients: ICompactCase['clients']): [ICompactCase] => [
  { pks: 3, changes: [written(0), written(1), written(0), { pk: 1, remove: true }, written(1), written(2), { pk: 2, remove: true }, written(0)], clients, horizon: null },
]

/** No client, only dead ones, only ones at "0", and one live client at the lowest seq. */
const PINNED_LEDGERS: [ICompactCase][] = [
  pinnedLedger([]),
  pinnedLedger([{ position: 0, live: false }, { position: 2, live: false }]),
  pinnedLedger([{ position: null, live: true }]),
  pinnedLedger([{ position: 0, live: true }]),
]

/** The fixture table, then the generated writes and deletes, a delete of a row that is not there left out. */
function ledgerScript({ pks, changes }: ICompactCase): string {
  const ids = Array.from({ length: pks }, () => crypto.randomUUID())
  const live = new Set<string>()
  const statements = changes.flatMap(({ pk, remove }, index) => {
    const id = ids[pk % pks] as string

    if (remove) {
      return live.delete(id) ? [`delete from public.${COMPACT_PROBE} where id = '${id}'`] : []
    }
    const statement = live.has(id)
      ? `update public.${COMPACT_PROBE} set title = 'change ${index}' where id = '${id}'`
      : `insert into public.${COMPACT_PROBE} (id, title) values ('${id}', 'change ${index}')`

    live.add(id)

    return [statement]
  })

  return [
    `create table public.${COMPACT_PROBE} (id uuid primary key, title text not null)`,
    `alter table public.${COMPACT_PROBE} enable row level security`,
    `grant select on public.${COMPACT_PROBE} to authenticated`,
    `create policy compact_read on public.${COMPACT_PROBE} for select to authenticated using (true)`,
    captureTriggersSql(COMPACT_PROBE),
    `insert into kizunasync._config (table_name, sync_mode) values ('${COMPACT_PROBE}', 'read-write')`,
    ...statements,
    'set constraints kizunasync.kizunasync_stamp_transaction immediate',
    // A pull does not see its own transaction, so the stamped rows take a transaction id every snapshot sees.
    `update kizunasync._changelog set xid = '3'::xid8 where table_name = '${COMPACT_PROBE}'`,
    `update kizunasync._tombstones set xid = '3'::xid8 where table_name = '${COMPACT_PROBE}'`,
  ].join(';\n')
}

/** The replica a pull from each cursor builds, or the signal that refuses the cursor. */
async function drainFrom(tx: SQL, user: string, cursors: string[]): Promise<unknown[]> {
  const buckets = [{ table: COMPACT_PROBE, params: {} }]
  const replicas: unknown[] = []

  await actAs(tx, user)

  for (const from of cursors) {
    const replica = new Map<string, string | null>()
    let cursor = from
    let page: ICompactPage

    do {
      const [pulled] = await tx`select kizunasync.pull(${buckets}::jsonb, ${cursor}, 1, 500) as resp`

      page = pulled.resp as ICompactPage
      cursor = page.cursor

      for (const change of [...(page.rows ?? []), ...(page.tombstones ?? [])].sort((a, b) => Number(a.seq) - Number(b.seq))) {
        replica.set(change.pk, change.row?.title ?? null)
      }
    } while (page.has_more)

    replicas.push({ from, signal: page.signal?.type ?? null, rows: [...replica].sort(([a], [b]) => a.localeCompare(b)) })
  }
  await tx`reset role`
  await tx`select set_config('request.jwt.claims', '', true)`

  return replicas
}

async function readLedger(tx: SQL): Promise<IEntry[]> {
  return ([...(await tx`
    select seq::text as seq, pk, 'change' as kind from kizunasync._changelog where table_name = ${COMPACT_PROBE}
    union all
    select seq::text, pk, 'tombstone' from kizunasync._tombstones where table_name = ${COMPACT_PROBE}`)] as IEntry[]).sort((a, b) => Number(BigInt(a.seq) - BigInt(b.seq)))
}

async function checkCompaction(generated: ICompactCase): Promise<void> {
  const result = await inRolledBackTxn(db!, async (tx) => {
    await tx.unsafe(`delete from kizunasync._clients; update kizunasync._settings set client_ttl_days = 30 where id`)
    await tx.unsafe(ledgerScript(generated))
    const before = await readLedger(tx)
    const seqAt = (position: number | null): string => (position === null || before.length === 0 ? '0' : (before[position % before.length] as IEntry).seq)
    const user = await insertUser(tx)
    const clients = generated.clients.map(({ position, live }) => ({ client_id: crypto.randomUUID(), cursor: seqAt(position), days: live ? 29 : 31 }))

    await tx`
      insert into kizunasync._clients (client_id, user_id, cursor, last_seen)
      select client_id, ${user}::uuid, cursor, now() - make_interval(days => days)
      from jsonb_to_recordset(${clients}::jsonb) as c(client_id uuid, cursor text, days int)`
    await tx`insert into kizunasync._bucket_grants (user_id, table_name, bucket_value) values (${user}::uuid, ${COMPACT_PROBE}, '')`
    await tx`update kizunasync._reap_state set reaped_seq = ${seqAt(generated.horizon)}::bigint where id`
    const live = clients.filter((client) => client.days < 30)
    const cursors = [...new Set(['0', ...live.map((client) => client.cursor)])]
    const pulledBefore = await drainFrom(tx, user, cursors)

    await tx`select kizunasync.compact_changelog()`
    const pulledAfter = await drainFrom(tx, user, cursors)
    const after = await readLedger(tx)

    await tx`select kizunasync.prune_clients()`
    const kept = await tx`select client_id::text as client_id from kizunasync._clients order by 1`

    return { before, after, live, pulledBefore, pulledAfter, kept: kept.map((row: { client_id: string }) => row.client_id) }
  })
  const held = result.live.filter((client) => client.cursor !== '0').map((client) => BigInt(client.cursor))
  const lowest = held.length === 0 ? null : held.reduce((a, b) => (a < b ? a : b))
  const superseded = result.after.filter((row) => row.kind === 'change' && result.before.some((newer) => newer.pk === row.pk && BigInt(newer.seq) > BigInt(row.seq)))

  expect(result.pulledAfter).toEqual(result.pulledBefore)
  expect(superseded.filter((row) => lowest === null || BigInt(row.seq) <= lowest)).toEqual([])
  expect(result.kept).toEqual(result.live.map((client) => client.client_id).sort())
}

describe.skipIf(!reachable)('kizunasync.compact_changelog', () => {
  test('compaction frees every superseded row below the live clients and changes no replica', async () => {
    await fc.assert(fc.asyncProperty(compactCase, checkCompaction), { examples: PINNED_LEDGERS, numRuns: 25, seed: 7106 })
  })

  test('a live client holds its cursor: the superseded row stays', async () => {
    const result = await inRolledBackTxn(db!, async (tx) => {
      await tx`delete from kizunasync._clients`
      await tx`update kizunasync._reap_state set reaped_seq = 0 where id`
      const [first] = await tx`
        insert into kizunasync._changelog (seq, table_name, pk, op)
        values (nextval('kizunasync._change_seq'), 'todos', gen_random_uuid(), 'upsert')
        returning pk::text as pk, seq::text as seq`
      const pk = (first as { pk: string }).pk
      const older = (first as { seq: string }).seq

      await tx`
        insert into kizunasync._changelog (seq, table_name, pk, op)
        values (nextval('kizunasync._change_seq'), 'todos', ${pk}::uuid, 'upsert')`
      const [user] =
        await tx`insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`

      await tx`
        insert into kizunasync._clients (client_id, user_id, cursor, last_seen)
        values (gen_random_uuid(), ${(user as { id: string }).id}::uuid, ${String(Number(older) - 1)}, now())`
      await tx`select kizunasync.compact_changelog()`
      const [rows] = await tx`select count(*) as kept from kizunasync._changelog where pk = ${pk}`

      return rows as { kept: string }
    })

    expect(Number(result.kept)).toBe(2)
  })

  test('a live client parked at a continuation cursor holds no superseded row past the tombstone TTL, and still receives the newest version of every row', async () => {
    const changes = [written(0), written(1), written(0), written(1), written(2), written(0), written(2)]
    const result = await inRolledBackTxn(db!, async (tx) => {
      await tx.unsafe(`delete from kizunasync._clients; update kizunasync._settings set tombstone_ttl_days = 30 where id; update kizunasync._reap_state set reaped_seq = 0 where id`)
      await tx.unsafe(ledgerScript({ pks: 3, changes, clients: [], horizon: null }))
      await tx`update kizunasync._config set register_clients = true where table_name = ${COMPACT_PROBE}`
      const user = await insertUser(tx)
      const buckets = [{ table: COMPACT_PROBE, params: {} }]

      await actAs(tx, user)
      const [first] = await tx`select kizunasync.pull(${buckets}::jsonb, '0', 1, 1, ${crypto.randomUUID()}::uuid) as resp`

      await tx`reset role`
      await tx`select set_config('request.jwt.claims', '', true)`
      const parked = (first.resp as ICompactPage).cursor
      const [client] = await tx`select cursor from kizunasync._clients where user_id = ${user}::uuid`
      const pulledBefore = await drainFrom(tx, user, [parked])

      await tx`update kizunasync._changelog set arrived_at = now() - make_interval(days => 31) where table_name = ${COMPACT_PROBE}`
      await tx`select kizunasync.compact_changelog()`
      const left = await readLedger(tx)
      const pulledAfter = await drainFrom(tx, user, [parked])

      return { parked, delivered: (first.resp as ICompactPage).rows, stored: (client as { cursor: string }).cursor, left, pulledBefore, pulledAfter }
    })
    const [replica] = result.pulledAfter as { signal: string | null; rows: [string, string][] }[]

    expect(result.parked).toContain(':')
    expect(result.stored).toBe(result.parked)
    expect(result.left.map((entry) => entry.pk).sort()).toEqual([...new Set(result.left.map((entry) => entry.pk))].sort())
    expect(result.left).toHaveLength(3)
    expect(result.pulledAfter).toEqual(result.pulledBefore)
    expect(replica!.signal).toBeNull()
    expect([...result.delivered.map((row) => row.row!.title), ...replica!.rows.map(([, title]) => title)].sort()).toEqual(['change 3', 'change 5', 'change 6'])
  })

  test('the floor never sits below the reap horizon', async () => {
    const result = await inRolledBackTxn(db!, async (tx) => {
      await tx`delete from kizunasync._clients`
      const pk = await seedSuperseded(tx)
      const [oldest] = await tx`
        select min(seq)::text as seq from kizunasync._changelog where pk = ${pk}`
      const older = (oldest as { seq: string }).seq
      const owner = await insertUser(tx)

      await tx`
        insert into kizunasync._clients (client_id, user_id, cursor, last_seen)
        values (gen_random_uuid(), ${owner}::uuid, ${String(Number(older) - 1)}, now())`
      await tx`update kizunasync._reap_state set reaped_seq = ${older}::bigint where id`
      await tx`select kizunasync.compact_changelog()`
      const [rows] = await tx`select count(*) as kept from kizunasync._changelog where pk = ${pk}`

      return rows as { kept: string }
    })

    expect(Number(result.kept)).toBe(1)
  })

  test('a changelog row a newer tombstone supersedes goes, and a row newer than the tombstone stays', async () => {
    const result = await inRolledBackTxn(db!, async (tx) => {
      await tx`delete from kizunasync._clients`
      const [deleted] = await tx`
        insert into kizunasync._changelog (seq, table_name, pk, op)
        values (nextval('kizunasync._change_seq'), 'todos', gen_random_uuid(), 'upsert')
        returning pk::text as pk`
      const deletedPk = (deleted as { pk: string }).pk
      const [recreated] = await tx`
        insert into kizunasync._changelog (seq, table_name, pk, op)
        values (nextval('kizunasync._change_seq'), 'todos', gen_random_uuid(), 'upsert')
        returning pk::text as pk`
      const recreatedPk = (recreated as { pk: string }).pk

      await tx`
        insert into kizunasync._tombstones (seq, table_name, pk, bucket_value)
        values
          (nextval('kizunasync._change_seq'), 'todos', ${deletedPk}::uuid, ''),
          (nextval('kizunasync._change_seq'), 'todos', ${recreatedPk}::uuid, 'moved-out')`
      const [latest] = await tx`
        insert into kizunasync._changelog (seq, table_name, pk, op)
        values (nextval('kizunasync._change_seq'), 'todos', ${recreatedPk}::uuid, 'upsert')
        returning seq::text as seq`
      const [deletedCount] = await tx`select kizunasync.compact_changelog()::text as n`
      const deletedLeft = await tx`select seq from kizunasync._changelog where pk = ${deletedPk}`
      const recreatedLeft = await tx`
        select seq::text as seq from kizunasync._changelog where pk = ${recreatedPk}`
      const [tombstones] = await tx`
        select count(*) as n from kizunasync._tombstones where pk = any(${`{${deletedPk},${recreatedPk}}`}::text[])`

      return {
        compacted: Number((deletedCount as { n: string }).n),
        deletedLeft: deletedLeft.length,
        recreatedLeft: recreatedLeft.map((row) => (row as { seq: string }).seq),
        latest: (latest as { seq: string }).seq,
        tombstones: Number((tombstones as { n: string }).n),
      }
    })

    expect(result.deletedLeft).toBe(0)
    expect(result.recreatedLeft).toEqual([result.latest])
    expect(result.tombstones).toBe(2)
    expect(result.compacted).toBeGreaterThanOrEqual(2)
  })

  test('a live client below the row still holds a row a tombstone supersedes', async () => {
    const result = await inRolledBackTxn(db!, async (tx) => {
      await tx`delete from kizunasync._clients`
      await tx`update kizunasync._reap_state set reaped_seq = 0 where id`
      const [row] = await tx`
        insert into kizunasync._changelog (seq, table_name, pk, op)
        values (nextval('kizunasync._change_seq'), 'todos', gen_random_uuid(), 'upsert')
        returning pk::text as pk, seq::text as seq`
      const pk = (row as { pk: string }).pk
      const owner = await insertUser(tx)

      await tx`
        insert into kizunasync._tombstones (seq, table_name, pk, bucket_value)
        values (nextval('kizunasync._change_seq'), 'todos', ${pk}::uuid, '')`
      await tx`
        insert into kizunasync._clients (client_id, user_id, cursor, last_seen)
        values (gen_random_uuid(), ${owner}::uuid, ${String(Number((row as { seq: string }).seq) - 1)}, now())`
      await tx`select kizunasync.compact_changelog()`
      const [rows] = await tx`select count(*) as kept from kizunasync._changelog where pk = ${pk}`

      return rows as { kept: string }
    })

    expect(Number(result.kept)).toBe(1)
  })

  test('a conflict-journal row whose winning changelog row is gone goes with it', async () => {
    const result = await inRolledBackTxn(db!, async (tx) => {
      await tx`delete from kizunasync._clients`
      const [first] = await tx`
        insert into kizunasync._changelog (seq, table_name, pk, op)
        values (nextval('kizunasync._change_seq'), 'todos', gen_random_uuid(), 'upsert')
        returning pk::text as pk, seq::text as seq`
      const pk = (first as { pk: string }).pk
      const [second] = await tx`
        insert into kizunasync._changelog (seq, table_name, pk, op)
        values (nextval('kizunasync._change_seq'), 'todos', ${pk}::uuid, 'upsert')
        returning seq::text as seq`
      const [orphan] = await tx`select nextval('kizunasync._change_seq')::text as seq`
      const winners = [
        (first as { seq: string }).seq,
        (second as { seq: string }).seq,
        (orphan as { seq: string }).seq,
      ]

      for (const winner of winners) {
        await tx`
          insert into kizunasync._conflict_journal (
            table_name, pk, column_name, loser_value, winner_mutation_id, conflict_mode, winner_seq
          ) values ('todos', ${pk}::uuid, 'title', '"lost"'::jsonb, gen_random_uuid(), 'arrival', ${winner}::bigint)`
      }
      await tx`select kizunasync.compact_changelog()`
      const left = await tx`
        select cj.winner_seq::text as winner_seq from kizunasync._conflict_journal cj
        where cj.pk = ${pk} order by cj.winner_seq`

      return { left: left.map((row) => (row as { winner_seq: string }).winner_seq), kept: winners[1] }
    })

    expect(result.left).toEqual([result.kept])
  })
})

describe.skipIf(!reachable)('kizunasync.track_delete', () => {
  test('a direct delete clears the row HLC state', async () => {
    const result = await inRolledBackTxn(db!, async (tx) => {
      const owner = await insertUser(tx)
      const [todo] = await tx`
        insert into public.todos (id, user_id, title)
        values (gen_random_uuid(), ${owner}::uuid, 'stamped')
        returning id::text as id`
      const pk = (todo as { id: string }).id

      await tx`
        insert into kizunasync._row_hlc (table_name, pk, column_hlc)
        values ('todos', ${pk}::uuid, '{"title":"2026-01-01T00:00:00.000Z|0|node"}'::jsonb)`
      await tx`delete from public.todos where id = ${pk}::uuid`
      const [rows] = await tx`select count(*) as left from kizunasync._row_hlc where table_name = 'todos' and pk = ${pk}`

      return rows as { left: string }
    })

    expect(Number(result.left)).toBe(0)
  })
})

describe.skipIf(!reachable)('kizunasync.prune_clients', () => {
  test('deletes the clients past client_ttl_days and keeps the live ones', async () => {
    const result = await inRolledBackTxn(db!, async (tx) => {
      await tx`delete from kizunasync._clients`
      await tx`update kizunasync._settings set client_ttl_days = 30 where id`
      const [user] =
        await tx`insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`
      const owner = (user as { id: string }).id
      const [stale] = await tx`
        insert into kizunasync._clients (client_id, user_id, last_seen)
        values (gen_random_uuid(), ${owner}::uuid, now() - make_interval(days => 31))
        returning client_id::text as client_id`
      const [live] = await tx`
        insert into kizunasync._clients (client_id, user_id, last_seen)
        values (gen_random_uuid(), ${owner}::uuid, now() - make_interval(days => 29))
        returning client_id::text as client_id`
      const [pruned] = await tx`select kizunasync.prune_clients()::text as pruned`
      const [rows] = await tx`
        select
          count(*) filter (where client_id::text = ${(stale as { client_id: string }).client_id}) as stale_left,
          count(*) filter (where client_id::text = ${(live as { client_id: string }).client_id}) as live_left
        from kizunasync._clients`

      return {
        pruned: (pruned as { pruned: string }).pruned,
        ...(rows as { stale_left: string; live_left: string }),
      }
    })

    expect(Number(result.pruned)).toBe(1)
    expect(Number(result.stale_left)).toBe(0)
    expect(Number(result.live_left)).toBe(1)
  })

  test('deletes the bucket grants of users missing from auth.users, and keeps the rest however old', async () => {
    const result = await inRolledBackTxn(db!, async (tx) => {
      const [user] =
        await tx`insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id::text as id`
      const kept = (user as { id: string }).id
      const gone = crypto.randomUUID()

      await tx`
        insert into kizunasync._bucket_grants (user_id, table_name, bucket_value, granted_at)
        values
          (${kept}::uuid, 'todos', '', now() - make_interval(days => 3650)),
          (${gone}::uuid, 'todos', '', now())`
      await tx`select kizunasync.prune_clients()`
      const left = await tx`
        select user_id::text as user_id from kizunasync._bucket_grants
        where user_id = any(${`{${kept},${gone}}`}::uuid[])`

      return { kept, left: left.map((row) => (row as { user_id: string }).user_id) }
    })

    expect(result.left).toEqual([result.kept])
  })
})

const REAP_PROBE = '_reap_overlap'
const REAP_SEED = 44011

describe.skipIf(!reachable)('a pull overlapping a reap misses no tombstone in silence', () => {
  test('a pull overlapping a reap misses no tombstone in silence', async () => {
    await db!.unsafe(`
      drop table if exists public.${REAP_PROBE} cascade;
      create table public.${REAP_PROBE} (id text primary key, title text not null);
      alter table public.${REAP_PROBE} enable row level security;
      grant select, insert, update, delete on public.${REAP_PROBE} to authenticated;
      create policy reap_all on public.${REAP_PROBE} for all to authenticated using (true) with check (true);
    `)
    await attachCaptureTriggers(db!, REAP_PROBE)
    await db!`
      insert into kizunasync._config (table_name, sync_mode, bucket_column, min_schema_version, register_clients, tombstone_ttl_days)
      values (${REAP_PROBE}, 'read-write', null, 1, false, 1)
      on conflict (table_name) do update set tombstone_ttl_days = 1`

    try {
      const runReapCase = async (aged: boolean[], schedule: string, checkpointKind: string): Promise<void> => {
        await db!.unsafe(`delete from public.${REAP_PROBE}`)
        await db!`delete from kizunasync._changelog where table_name = ${REAP_PROBE}`
        await db!`delete from kizunasync._tombstones where table_name = ${REAP_PROBE}`
        await db!`delete from kizunasync._bucket_grants where table_name = ${REAP_PROBE}`
        const [minted] = await db!`insert into auth.users (id, is_anonymous) values (gen_random_uuid(), false) returning id::text as id`
        const user = minted.id as string
        const pks: string[] = []

        for (let i = 0; i < aged.length; i++) {
          const pk = `p${i}`

          pks.push(pk)
          await db!.unsafe(`insert into public.${REAP_PROBE} (id, title) values ($1, 'live')`, [pk])
        }
        const pullAs = async (cursor: string) => {
          const pool = new SQL(DB_URL, { max: 1 })
          const w = await pool.reserve()

          try {
            await w`begin`
            await w`select set_config('request.jwt.claims', ${JSON.stringify({ sub: user, role: 'authenticated' })}, true)`
            await w`set local role authenticated`
            const buckets = [{ table: REAP_PROBE, params: {} }]
            const [r] = await w<{ resp: { cursor: string; tombstones: Array<{ pk: string }>; signal: { type?: string } | null } }[]>`
              select kizunasync.pull(${buckets}::jsonb, ${cursor}, 1, 500) as resp`

            await w`commit`

            return r.resp
          } finally {
            w.release()
            await pool.end()
          }
        }

        const first = await pullAs('0')
        const checkpoint = first.cursor

        for (const pk of pks) {
          await db!.unsafe(`delete from public.${REAP_PROBE} where id = $1`, [pk])
        }
        for (const [index, pk] of pks.entries()) {
          if (aged[index] === true) {
            await db!`update kizunasync._tombstones set deleted_at = now() - interval '3 days' where table_name = ${REAP_PROBE} and pk = ${pk}`
          }
        }
        const tombstoneSeqs = await db!<{ pk: string; seq: string }[]>`
          select pk, seq::text as seq from kizunasync._tombstones where table_name = ${REAP_PROBE}`
        const seqByPk = new Map(tombstoneSeqs.map((tombstone) => [tombstone.pk, Number(tombstone.seq)]))
        const agedSeqs = pks.filter((_, index) => aged[index] === true).map((pk) => seqByPk.get(pk)!)
        const reapedMax = agedSeqs.length > 0 ? Math.max(...agedSeqs) : Number(checkpoint)
        const cursor =
          checkpointKind === 'below'
            ? checkpoint
            : checkpointKind === 'at'
              ? String(reapedMax)
              : String(reapedMax + 1)
        const deletedAfter = pks.filter((pk) => seqByPk.get(pk)! > Number(cursor))

        if (schedule === 'during') {
          const reaperPool = new SQL(DB_URL, { max: 1 })
          const reaper = await reaperPool.reserve()
          const pullPool = new SQL(DB_URL, { max: 1 })
          const puller = await pullPool.reserve()

          try {
            await reaper`begin`
            await reaper`lock table kizunasync._tombstones in access exclusive mode`
            const [reaperPid] = await reaper<{ pid: number }[]>`select pg_backend_pid()::int as pid`

            await puller`begin`
            await puller`select set_config('request.jwt.claims', ${JSON.stringify({ sub: user, role: 'authenticated' })}, true)`
            await puller`set local role authenticated`
            const [pullerPid] = await puller<{ pid: number }[]>`select pg_backend_pid()::int as pid`
            const buckets = [{ table: REAP_PROBE, params: {} }]
            const pending = puller<{ resp: { tombstones: Array<{ pk: string }>; signal: { type?: string } | null } }[]>`
              select kizunasync.pull(${buckets}::jsonb, ${cursor}, 1, 500) as resp`

            void pending.then(() => undefined, () => undefined)
            let blocked = false

            for (let attempt = 0; attempt < 200; attempt++) {
              const [row] = await db!<{ blocked: boolean }[]>`
                select ${reaperPid!.pid}::int = any(pg_blocking_pids(${pullerPid!.pid})) as blocked`

              if (row?.blocked === true) {
                blocked = true
                break
              }
              await Bun.sleep(20)
            }
            expect(blocked).toBe(true)
            await reaper`select kizunasync.reap_tombstones()`
            await reaper`commit`
            const [pulled] = await pending

            await puller`commit`
            const answer = pulled!.resp
            const expired = answer.signal?.type === 'CHECKPOINT_EXPIRED'
            const got = new Set(answer.tombstones.map((tombstone) => tombstone.pk))

            expect(expired || deletedAfter.every((pk) => got.has(pk))).toBe(true)
          } finally {
            await reaper`rollback`.catch(() => undefined)
            reaper.release()
            await reaperPool.end()
            await puller`rollback`.catch(() => undefined)
            puller.release()
            await pullPool.end()
          }

          return
        }
        if (schedule === 'before') {
          await db!`select kizunasync.reap_tombstones()`
        }
        const answer = await pullAs(cursor)

        if (schedule === 'after') {
          await db!`select kizunasync.reap_tombstones()`
        }
        const expired = answer.signal?.type === 'CHECKPOINT_EXPIRED'
        const got = new Set(answer.tombstones.map((tombstone) => tombstone.pk))

        expect(expired || deletedAfter.every((pk) => got.has(pk))).toBe(true)
      }

      await runReapCase([true], 'during', 'below')
      await runReapCase([true, false], 'before', 'at')
      await runReapCase([true, false], 'during', 'at')
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }),
          fc.constantFrom('before', 'during', 'after'),
          fc.constantFrom('below', 'at', 'above'),
          runReapCase,
        ),
        { seed: REAP_SEED, numRuns: 24 },
      )
    } finally {
      await db!.unsafe(`drop table if exists public.${REAP_PROBE} cascade`)
      await db!`delete from kizunasync._changelog where table_name = ${REAP_PROBE}`
      await db!`delete from kizunasync._tombstones where table_name = ${REAP_PROBE}`
      await db!`delete from kizunasync._bucket_grants where table_name = ${REAP_PROBE}`
      await db!`delete from kizunasync._config where table_name = ${REAP_PROBE}`
    }
  }, 180_000)
})
