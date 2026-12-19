/**
 * Seeding the changelog of a table whose rows predate its provisioning, against
 * live Postgres. `kizunasync._seed_changelog(table)` logs one upsert, labeled
 * with the row's bucket value, for every row of a configured table that has no
 * changelog entry, numbered under the stamp's advisory lock, which it holds to
 * commit, so a bootstrap pull delivers rows that were inserted before the
 * triggers existed. A second call, in the same transaction or a later one, logs
 * nothing.
 *
 * The fixture is a bucketed and an unbucketed table, each given rows before it
 * is configured, then provisioned in one transaction the way a migration does
 * it: the `_config` row, the three capture triggers, and the seed. Both tables are
 * dropped with every bookkeeping row they produced. Skips loudly when Postgres
 * is unreachable.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as fc from 'fast-check'
import { DB_URL, connectOrSkip } from './support/pg'
import { attachCaptureTriggers } from './support/triggers'

const TEAMS = '_seed_teams'
const OPEN = '_seed_open'
const TABLES = [TEAMS, OPEN] as const
const EXAMPLE = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../supabase/migrations/0002_example.sql'),
  'utf8',
)

const { db, reachable } = await connectOrSkip('seed-changelog')

// MARK: - Types

type TBucket = { table: string; params: Record<string, string> }
type TRow = { pk: string; row: Record<string, unknown>; seq: string; table: string }
type TPullResp = { cursor: string; has_more: boolean; rows: TRow[]; signal: unknown; tombstones: unknown[] }
type TEntry = { pk: string; seq: string; bucket_value: string | null; xid: string }

// MARK: - Fixture

const uid = (): string => crypto.randomUUID()
const claims = (sub: string): string => JSON.stringify({ sub, role: 'authenticated' })
const TEAM_A = uid()
const TEAM_B = uid()
const teamA = [uid(), uid(), uid()]
const teamB = [uid(), uid()]
const open = [uid(), uid()]
const provisioned = { teams: '', teamsAgain: '', open: '', xid: '', top: '' }

async function createTables(): Promise<void> {
  await db!.unsafe(`
    drop table if exists public.${TEAMS} cascade;
    drop table if exists public.${OPEN} cascade;
    create table public.${TEAMS} (
      id uuid primary key,
      team_id uuid not null,
      title text not null
    );
    alter table public.${TEAMS} enable row level security;
    grant select, insert, update, delete on public.${TEAMS} to authenticated;
    create policy s_all on public.${TEAMS} for all to authenticated using (true) with check (true);

    create table public.${OPEN} (
      id uuid primary key,
      title text not null
    );
    alter table public.${OPEN} enable row level security;
    grant select, insert, update, delete on public.${OPEN} to authenticated;
    create policy o_all on public.${OPEN} for all to authenticated using (true) with check (true);
  `)
}

async function insertUnsynced(): Promise<void> {
  for (const pk of teamA) {
    await db!.unsafe(`insert into public.${TEAMS} (id, team_id, title) values ($1, $2, 'before')`, [pk, TEAM_A])
  }
  for (const pk of teamB) {
    await db!.unsafe(`insert into public.${TEAMS} (id, team_id, title) values ($1, $2, 'before')`, [pk, TEAM_B])
  }
  for (const pk of open) {
    await db!.unsafe(`insert into public.${OPEN} (id, title) values ($1, 'before')`, [pk])
  }
}

/** One transaction, as a provisioning migration runs: config, triggers, then the seed, called twice on the bucketed table. */
async function provision(): Promise<void> {
  const [top] = await db!`select coalesce(max(seq), 0)::text as seq from kizunasync._changelog`

  provisioned.top = top.seq as string
  await db!.begin(async (tx) => {
    await tx`
      insert into kizunasync._config (table_name, sync_mode, bucket_column, min_schema_version, register_clients)
      values (${TEAMS}, 'read-write', 'team_id', 1, false), (${OPEN}, 'read-write', null, 1, false)
      on conflict (table_name) do update
        set sync_mode = excluded.sync_mode, bucket_column = excluded.bucket_column`

    for (const table of TABLES) {
      await attachCaptureTriggers(tx as unknown as SQL, table)
    }
    const [teams] = await tx`select kizunasync._seed_changelog(${TEAMS})::text as queued`
    const [teamsAgain] = await tx`select kizunasync._seed_changelog(${TEAMS})::text as queued`
    const [opened] = await tx`select kizunasync._seed_changelog(${OPEN})::text as queued`
    const [xid] = await tx`select pg_current_xact_id()::text as xid`

    provisioned.teams = teams.queued as string
    provisioned.teamsAgain = teamsAgain.queued as string
    provisioned.open = opened.queued as string
    provisioned.xid = xid.xid as string
  })
}

async function cleanup(): Promise<void> {
  await db!.unsafe(`drop table if exists public.${TEAMS} cascade`)
  await db!.unsafe(`drop table if exists public.${OPEN} cascade`)

  for (const table of TABLES) {
    await db!`delete from kizunasync._changelog where table_name = ${table}`
    await db!`delete from kizunasync._tombstones where table_name = ${table}`
    await db!`delete from kizunasync._bucket_grants where table_name = ${table}`
    await db!`delete from kizunasync._config where table_name = ${table}`
  }
}

beforeAll(async () => {
  if (reachable) {
    await createTables()
    await insertUnsynced()
    await provision()
  }
})

afterAll(async () => {
  if (db !== null) {
    await cleanup()
    await db.end()
  }
})

// MARK: - Helpers

async function entriesOf(table: string): Promise<TEntry[]> {
  return db!<TEntry[]>`
    select cl.pk::text as pk, cl.seq::text as seq, cl.bucket_value, cl.xid::text as xid
    from kizunasync._changelog cl where cl.table_name = ${table} order by cl.seq`
}

/** A bootstrap pull under a fresh caller's JWT, rolled back so it leaves no grant behind. */
async function bootstrap(buckets: TBucket[]): Promise<TPullResp> {
  const pool = new SQL(DB_URL, { max: 1 })
  const w = await pool.reserve()

  try {
    await w`begin`
    await w`select set_config('request.jwt.claims', ${claims(uid())}, true)`
    await w`set local role authenticated`
    const [r] = await w<{ resp: TPullResp }[]>`select kizunasync.pull(${buckets}::jsonb, '0', 1, 500) as resp`

    await w`rollback`

    return r.resp
  } finally {
    w.release()
    await pool.end()
  }
}

const pksOf = (page: TPullResp, table: string): string[] =>
  page.rows.filter((row) => row.table === table).map((row) => row.pk).sort()

// MARK: - Seeding

describe.skipIf(!reachable)('kizunasync._seed_changelog', () => {
  test('rows inserted before provisioning arrive on a bootstrap pull', async () => {
    const page = await bootstrap([
      { table: TEAMS, params: { team_id: TEAM_A } },
      { table: OPEN, params: {} },
    ])

    expect(page.signal).toBeNull()
    expect(page.has_more).toBe(false)
    expect(pksOf(page, TEAMS)).toEqual([...teamA].sort())
    expect(pksOf(page, OPEN)).toEqual([...open].sort())
    expect(page.rows.find((row) => row.pk === teamA[0])?.row).toEqual({ id: teamA[0], team_id: TEAM_A, title: 'before' })
  })

  test('each seeded row is one upsert labeled with its bucket value, numbered by the provisioning transaction', async () => {
    const teams = await entriesOf(TEAMS)
    const opened = await entriesOf(OPEN)
    const labelOf = new Map(teams.map((entry) => [entry.pk, entry.bucket_value]))

    expect(provisioned.teams).toBe(String(teamA.length + teamB.length))
    expect(provisioned.open).toBe(String(open.length))
    expect(teams.map((entry) => entry.pk).sort()).toEqual([...teamA, ...teamB].sort())
    expect(opened.map((entry) => entry.pk).sort()).toEqual([...open].sort())

    for (const pk of teamA) {
      expect(labelOf.get(pk)).toBe(TEAM_A)
    }
    for (const pk of teamB) {
      expect(labelOf.get(pk)).toBe(TEAM_B)
    }
    expect(opened.every((entry) => entry.bucket_value === null)).toBe(true)
    expect([...teams, ...opened].every((entry) => entry.xid === provisioned.xid)).toBe(true)
    expect([...teams, ...opened].every((entry) => BigInt(entry.seq) > BigInt(provisioned.top))).toBe(true)
  })

  test('a second call in the same transaction logs nothing', () => {
    expect(provisioned.teamsAgain).toBe('0')
  })

  test('a later call logs nothing, and a row the triggers already logged is not seeded again', async () => {
    const written = uid()

    await db!.unsafe(`insert into public.${TEAMS} (id, team_id, title) values ($1, $2, 'after')`, [written, TEAM_B])
    const [again] = await db!`select kizunasync._seed_changelog(${TEAMS})::text as queued`
    const [openAgain] = await db!`select kizunasync._seed_changelog(${OPEN})::text as queued`
    const entries = await entriesOf(TEAMS)

    expect(again.queued).toBe('0')
    expect(openAgain.queued).toBe('0')
    expect(entries.filter((entry) => entry.pk === written)).toHaveLength(1)
    expect(entries).toHaveLength(teamA.length + teamB.length + 1)
  })

  test('a table with no _config row is refused with 0A000', async () => {
    let failure: { sqlstate: unknown; message: string } | null = null

    try {
      await db!`select kizunasync._seed_changelog('_seed_not_configured')`
    } catch (error) {
      failure = {
        sqlstate: error instanceof Error && 'errno' in error ? error.errno : undefined,
        message: error instanceof Error ? error.message : String(error),
      }
    }
    expect(failure?.sqlstate).toBe('0A000')
    expect(failure?.message).toContain('_seed_not_configured')
  })

  test('a call carrying a client JWT is refused with 42501', async () => {
    let sqlstate: unknown = null

    try {
      await db!.begin(async (tx) => {
        await tx`select set_config('request.jwt.claims', ${claims(uid())}, true)`
        await tx`select kizunasync._seed_changelog(${OPEN})`
      })
    } catch (error) {
      sqlstate = error instanceof Error && 'errno' in error ? error.errno : undefined
    }
    expect(sqlstate).toBe('42501')
  })
})

describe('the example migration', () => {
  test('0002_example.sql seeds public.todos after it attaches the capture triggers', () => {
    const seed = EXAMPLE.indexOf("select kizunasync._seed_changelog('todos');")

    expect(seed).toBeGreaterThan(-1)
    expect(seed).toBeGreaterThan(EXAMPLE.indexOf('create trigger kizunasync_track_change'))
    expect(seed).toBeGreaterThan(EXAMPLE.indexOf('create trigger kizunasync_track_delete'))
    expect(seed).toBeGreaterThan(EXAMPLE.indexOf('create trigger kizunasync_track_truncate'))
  })
})

const READD = '_seed_readd'
const READD_SEED = 33011

type TReaddRow = { id: string; team_id: string; title: string }

const shapeReaddRow = ({ id, team_id, title }: TReaddRow): TReaddRow => ({ id, team_id, title })
const compareReaddRows = (left: TReaddRow, right: TReaddRow): number => left.id.localeCompare(right.id)

async function provisionReadd(bucket: string): Promise<void> {
  await db!`
    insert into kizunasync._config (table_name, sync_mode, bucket_column, min_schema_version, register_clients)
    values (${READD}, 'read-write', ${bucket}, 1, false)`
  await attachCaptureTriggers(db!, READD)
  await db!`select kizunasync._seed_changelog(${READD})`
}

async function removeReadd(): Promise<void> {
  await db!.unsafe(`
    drop trigger if exists kizunasync_track_change on public.${READD};
    drop trigger if exists kizunasync_track_delete on public.${READD};
    drop trigger if exists kizunasync_track_truncate on public.${READD};
    delete from kizunasync._config where table_name = '${READD}';
  `)
}

describe.skipIf(!reachable)('a table synced again expires the checkpoints taken before it left', () => {
  test('a table synced again expires the checkpoints taken before it left', async () => {
    await db!.unsafe(`
      drop table if exists public.${READD} cascade;
      create table public.${READD} (id text primary key, team_id text not null, title text not null);
      alter table public.${READD} enable row level security;
      grant select, insert, update, delete on public.${READD} to authenticated;
      create policy r_all on public.${READD} for all to authenticated using (true) with check (true);
    `)

    try {
      const [freshHorizon] = await db!`select reaped_seq::text as seq from kizunasync._reap_state where id`
      const beforeAdd = freshHorizon.seq as string

      await provisionReadd('team_id')
      const [afterFirst] = await db!`select reaped_seq::text as seq from kizunasync._reap_state where id`

      expect(afterFirst.seq).toBe(beforeAdd)
      const [second] = await db!`select kizunasync._seed_changelog(${READD})::text as queued`
      const [afterSecond] = await db!`select reaped_seq::text as seq from kizunasync._reap_state where id`

      expect(second.queued).toBe('0')
      expect(afterSecond.seq).toBe(afterFirst.seq)

      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 1, max: 5 }),
          fc.array(fc.constantFrom('update', 'delete', 'insert', 'move'), { minLength: 0, maxLength: 6 }),
          fc.boolean(),
          fc.boolean(),
          fc.integer({ min: 0, max: 4 }),
          async (count, unsynced, reap, otherBucket, after) => {
            await db!.unsafe(`delete from public.${READD}`)
            await db!`delete from kizunasync._changelog where table_name = ${READD}`
            await db!`delete from kizunasync._tombstones where table_name = ${READD}`
            await db!`delete from kizunasync._config where table_name = ${READD}`
            await db!.unsafe(`drop trigger if exists kizunasync_track_change on public.${READD}`)
            await db!.unsafe(`drop trigger if exists kizunasync_track_delete on public.${READD}`)
            await db!.unsafe(`drop trigger if exists kizunasync_track_truncate on public.${READD}`)
            await provisionReadd('team_id')

            for (let i = 0; i < count; i++) {
              await db!.unsafe(`insert into public.${READD} (id, team_id, title) values ($1, 'A', 'v0')`, [`r${i}`])
            }
            const user = uid()
            const pool = new SQL(DB_URL, { max: 1 })
            const w = await pool.reserve()
            let first: TPullResp

            try {
              await w`begin`
              await w`select set_config('request.jwt.claims', ${claims(user)}, true)`
              await w`set local role authenticated`
              const buckets = [{ table: READD, params: { team_id: 'A' } }]
              const [r] = await w<{ resp: TPullResp }[]>`select kizunasync.pull(${buckets}::jsonb, '0', 1, 500) as resp`

              await w`commit`
              first = r.resp
            } finally {
              w.release()
              await pool.end()
            }
            const checkpoint = first.cursor

            await removeReadd()

            for (const [index, op] of unsynced.entries()) {
              if (op === 'insert') {
                await db!.unsafe(`insert into public.${READD} (id, team_id, title) values ($1, 'A', 'new') on conflict do nothing`, [`n${index}`])
              } else if (op === 'update') {
                await db!.unsafe(`update public.${READD} set title = 'v1' where id = 'r0'`)
              } else if (op === 'delete') {
                await db!.unsafe(`delete from public.${READD} where id = 'r1'`)
              } else {
                await db!.unsafe(`update public.${READD} set team_id = 'B' where id = 'r0'`)
              }
            }
            if (reap) {
              await db!`delete from kizunasync._changelog where table_name = ${READD}`
            }
            await provisionReadd(otherBucket ? 'title' : 'team_id')
            const [horizon] = await db!`select reaped_seq::text as seq from kizunasync._reap_state where id`
            const [again] = await db!`select kizunasync._seed_changelog(${READD})::text as queued`
            const [horizonAgain] = await db!`select reaped_seq::text as seq from kizunasync._reap_state where id`

            expect(again.queued).toBe('0')
            expect(horizonAgain.seq).toBe(horizon.seq)

            for (let i = 0; i < after; i++) {
              await db!.unsafe(`update public.${READD} set title = 'after' where id = 'r0'`)
            }
            const expiredPool = new SQL(DB_URL, { max: 1 })
            const expiredConn = await expiredPool.reserve()
            let expired: TPullResp

            try {
              await expiredConn`begin`
              await expiredConn`select set_config('request.jwt.claims', ${claims(user)}, true)`
              await expiredConn`set local role authenticated`
              const buckets = [{ table: READD, params: otherBucket ? { title: 'v0' } : { team_id: 'A' } }]
              const [r] = await expiredConn<{ resp: TPullResp }[]>`select kizunasync.pull(${buckets}::jsonb, ${checkpoint}, 1, 500) as resp`

              await expiredConn`rollback`
              expired = r.resp
            } finally {
              expiredConn.release()
              await expiredPool.end()
            }
            if (BigInt(checkpoint) > 0n) {
              expect(expired.signal).toEqual({ type: 'CHECKPOINT_EXPIRED' })
            }
            const boot = await bootstrap([{ table: READD, params: otherBucket ? { title: 'v0' } : { team_id: 'A' } }])
            const table = await db!.unsafe(`select id, team_id, title from public.${READD}`)
            const rows = table as TReaddRow[]
            const visible = rows.filter((row) => (otherBucket ? row.title === 'v0' : row.team_id === 'A')).map(shapeReaddRow)
            const delivered = boot.rows.filter((row) => row.table === READD).map((row) => shapeReaddRow(row.row as TReaddRow))

            expect(delivered.sort(compareReaddRows)).toEqual(visible.sort(compareReaddRows))
          },
        ),
        { seed: READD_SEED, numRuns: 40 },
      )
    } finally {
      await db!.unsafe(`drop table if exists public.${READD} cascade`)
      await db!`delete from kizunasync._changelog where table_name = ${READD}`
      await db!`delete from kizunasync._tombstones where table_name = ${READD}`
      await db!`delete from kizunasync._bucket_grants where table_name = ${READD}`
      await db!`delete from kizunasync._config where table_name = ${READD}`
    }
  }, 180_000)
})
