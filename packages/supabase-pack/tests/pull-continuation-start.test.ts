/**
 * Continuation cursors against real Postgres. A page the limit cuts returns
 * `<start>:<position>`, where the start is the checkpoint its transfer started
 * from, and the pull gate reads that start for CHECKPOINT_EXPIRED. A paged
 * bootstrap after a reap therefore completes, a transfer from a checkpoint
 * expires as soon as a reap passes its start, and the client registry stores the
 * continuation token in a form `_cursor_high_water` still reads.
 *
 * Drives the public `kizunasync.pull` RPC on a synced table of its own,
 * registered the way `kizunasync init` registers one. The reaps age only this file's
 * tombstones, and the reap watermark is restored at the end, with the table, its
 * registration, and every bookkeeping row it produced. Skips loudly when no DB
 * is reachable.
 */

import { beforeAll, describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import * as fc from 'fast-check'
import { connectOrSkip } from './support/pg'
import { asUser, beginAs, provisionOwnedTable, purgeBookkeeping, withSession } from './support/session'
import { closeAfterAll, type TConn } from './support/transaction'

const FIXTURE_TABLE = '_pull_continuation_start'

const { db, reachable } = await connectOrSkip('pull-continuation-start')

type TRow = { pk: string; row: Record<string, unknown>; seq: string; table: string }
type TTombstone = { deleted_at: string; pk: string; seq: string; table: string }

interface IPullPage {
  cursor: string
  has_more: boolean
  rows: TRow[]
  signal: { type: string } | null
  tombstones: TTombstone[]
}

/** The reap watermark before this file ran, restored in afterAll. */
let reapStateBefore: { reaped_seq: string; reaped_at: string | null } | null = null

/** Client registry rows this file created, deleted in afterAll. */
const registeredClients: string[] = []

/**
 * The fixture table, bucketed on user_id and registering clients, readable and
 * writable by every signed-in session, plus the three capture triggers exactly as
 * `kizunasync init` attaches them. A table a crashed run left behind is dropped first.
 */
async function provisionFixture(conn: SQL): Promise<void> {
  await provisionOwnedTable(conn, { table: FIXTURE_TABLE, policy: 'pcs_all' })
  await conn`
    insert into kizunasync._config (table_name, sync_mode, bucket_column, min_schema_version, register_clients)
    values (${FIXTURE_TABLE}, 'read-write', 'user_id', 1, true)
    on conflict (table_name) do update set sync_mode = excluded.sync_mode, bucket_column = excluded.bucket_column, register_clients = true`
}

async function dropFixture(conn: SQL): Promise<void> {
  await conn.unsafe(`drop table if exists public.${FIXTURE_TABLE} cascade`)
  await purgeBookkeeping(conn, [FIXTURE_TABLE])

  if (registeredClients.length > 0) {
    await conn`delete from kizunasync._clients where client_id::text in ${conn(registeredClients)}`
  }
}

beforeAll(async () => {
  if (db === null) {
    return
  }
  const [state] = await db`select reaped_seq::text as reaped_seq, reaped_at from kizunasync._reap_state where id`

  reapStateBefore = (state as { reaped_seq: string; reaped_at: string | null } | undefined) ?? null
  await provisionFixture(db)
})

closeAfterAll(db, async () => {
  await dropFixture(db!)

  if (reapStateBefore !== null) {
    await db!`
      update kizunasync._reap_state
         set reaped_seq = ${reapStateBefore.reaped_seq}::bigint, reaped_at = ${reapStateBefore.reaped_at}
       where id`
  }
})

/** Inserts one row per title, each in its own transaction, so the seqs ascend in title order. */
async function insertRows(owner: string, titles: string[]): Promise<string[]> {
  const ids: string[] = []

  for (const title of titles) {
    const [row] = await db!.unsafe(
      `insert into public.${FIXTURE_TABLE} (id, user_id, title) values (gen_random_uuid(), $1::uuid, $2) returning id::text as id`,
      [owner, title],
    )

    ids.push(row.id as string)
  }

  return ids
}

async function changelogSeq(id: string): Promise<string> {
  const [row] = await db!`
    select max(seq)::text as seq from kizunasync._changelog where table_name = ${FIXTURE_TABLE} and pk = ${id}`

  return row.seq as string
}

/** Deletes the row, ages its tombstone past every TTL, and reaps it; returns the reap horizon that follows. */
async function deleteAndReap(id: string): Promise<string> {
  await db!.unsafe(`delete from public.${FIXTURE_TABLE} where id = $1::uuid`, [id])
  await db!`
    update kizunasync._tombstones set deleted_at = now() - interval '400 days'
     where table_name = ${FIXTURE_TABLE} and pk = ${id}`
  await db!`select kizunasync.reap_tombstones()`
  const [state] = await db!`select reaped_seq::text as reaped_seq from kizunasync._reap_state where id`

  return state.reaped_seq as string
}

async function pullAs(owner: string, input: { cursor: string; limit: number; clientId?: string }): Promise<IPullPage> {
  const buckets = [{ table: FIXTURE_TABLE, params: { user_id: owner } }]

  return asUser(owner, async (conn) => {
    const [row] = input.clientId === undefined
      ? await conn`select kizunasync.pull(${buckets}::jsonb, ${input.cursor}, 1, ${input.limit}) as resp`
      : await conn`select kizunasync.pull(${buckets}::jsonb, ${input.cursor}, 1, ${input.limit}, ${input.clientId}::uuid) as resp`

    return row.resp as IPullPage
  })
}

describe.skipIf(!reachable)('continuation cursors carry the checkpoint their transfer started from', () => {
  test('a paged bootstrap after a reap completes, and every row arrives once', async () => {
    const owner = crypto.randomUUID()
    const [one, two, three] = await insertRows(owner, ['one', 'two', 'three'])
    const [doomed] = await insertRows(owner, ['doomed'])
    const horizon = await deleteAndReap(doomed as string)
    const [four] = await insertRows(owner, ['four'])
    const first = await pullAs(owner, { cursor: '0', limit: 2 })
    const secondSeq = await changelogSeq(two as string)

    expect(BigInt(secondSeq) < BigInt(horizon), 'page one ends below the reap horizon').toBe(true)
    expect({ cursor: first.cursor, has_more: first.has_more, rows: first.rows.map((row) => row.pk) }).toEqual({
      cursor: `0:${secondSeq}`,
      has_more: true,
      rows: [one, two],
    })

    const rest = await pullAs(owner, { cursor: first.cursor, limit: 2 })

    expect(rest.signal).toBeNull()
    expect({ has_more: rest.has_more, rows: rest.rows.map((row) => row.pk), tombstones: rest.tombstones }).toEqual({
      has_more: false,
      rows: [three, four],
      tombstones: [],
    })
    expect(rest.cursor).toMatch(/^\d+$/)
    expect(BigInt(rest.cursor) >= BigInt(horizon)).toBe(true)

    const later = await pullAs(owner, { cursor: rest.cursor, limit: 2 })

    expect({ signal: later.signal, has_more: later.has_more, rows: later.rows, tombstones: later.tombstones }).toEqual({
      signal: null,
      has_more: false,
      rows: [],
      tombstones: [],
    })
  })

  test('a transfer from a checkpoint expires when a reap passes its start between two pages', async () => {
    const owner = crypto.randomUUID()

    await insertRows(owner, ['before the checkpoint'])
    const checkpoint = (await pullAs(owner, { cursor: '0', limit: 500 })).cursor
    const [first, second] = await insertRows(owner, ['after one', 'after two', 'after three'])
    const [doomed] = await insertRows(owner, ['doomed'])
    const page = await pullAs(owner, { cursor: checkpoint, limit: 2 })

    expect(checkpoint).toMatch(/^\d+$/)
    expect({ cursor: page.cursor, has_more: page.has_more, rows: page.rows.map((row) => row.pk) }).toEqual({
      cursor: `${checkpoint}:${await changelogSeq(second as string)}`,
      has_more: true,
      rows: [first, second],
    })

    const horizon = await deleteAndReap(doomed as string)

    expect(BigInt(horizon) > BigInt(checkpoint), 'the reap passes the checkpoint the transfer started from').toBe(true)
    expect(await pullAs(owner, { cursor: page.cursor, limit: 2 })).toEqual({
      cursor: page.cursor,
      has_more: false,
      rows: [],
      signal: { type: 'CHECKPOINT_EXPIRED' },
      tombstones: [],
    })
  })

  test('the client registry stores a continuation token, and _cursor_high_water reads its position', async () => {
    const owner = crypto.randomUUID()
    const clientId = crypto.randomUUID()

    registeredClients.push(clientId)
    const [, second] = await insertRows(owner, ['one', 'two', 'three'])
    const page = await pullAs(owner, { cursor: '0', limit: 2, clientId })
    const [stored] = await db!`
      select cursor, kizunasync._cursor_high_water(cursor)::text as high_water, kizunasync._cursor_start(cursor)::text as start
      from kizunasync._clients where client_id = ${clientId}::uuid`

    expect(page.has_more).toBe(true)
    expect(stored).toEqual({ cursor: page.cursor, high_water: await changelogSeq(second as string), start: '0' })
  })
})

// MARK: - A paged transfer under writes, reaps and compaction

const TRANSFER_SEED = 22081
const MAX_STEPS = 20

type TStep = { kind: 'insert' } | { kind: 'reap' } | { kind: 'compact' } | { kind: 'update'; pick: number } | { kind: 'delete'; pick: number }

/** One transfer: the rows it starts on, its page limit, where it starts from, and the steps run after each page. */
type TTransfer = { rows: number; limit: number; fromCheckpoint: boolean; gaps: TStep[][] }

/** The rows of one case's owner: what is live, what was deleted, and what a page of the transfer carried. */
type TLedger = { owner: string; live: string[]; deleted: string[]; delivered: Set<string>; fromCheckpoint: boolean; writes: number }

const step: fc.Arbitrary<TStep> = fc.oneof(
  fc.record({ kind: fc.constantFrom('insert' as const, 'reap' as const, 'compact' as const) }),
  fc.record({ kind: fc.constantFrom('update' as const, 'delete' as const), pick: fc.nat({ max: 39 }) }),
)

const transfer: fc.Arbitrary<TTransfer> = fc.record({
  rows: fc.integer({ min: 1, max: 40 }),
  limit: fc.integer({ min: 1, max: 20 }),
  fromCheckpoint: fc.boolean(),
  gaps: fc.array(fc.array(step, { maxLength: 3 }), { maxLength: MAX_STEPS }),
})

/** Limit 1 with a reap after the first page, from the bootstrap and from a checkpoint. */
const reapAfterFirstPage = [false, true].map((fromCheckpoint): [TTransfer] => [
  { rows: 3, limit: 1, fromCheckpoint, gaps: [[{ kind: 'delete', pick: 2 }, { kind: 'reap' }]] },
])

async function insertOwned(conn: TConn, ledger: TLedger, count: number): Promise<void> {
  const ids = Array.from({ length: count }, () => crypto.randomUUID())

  await conn`
    insert into public.${conn(FIXTURE_TABLE)} (id, user_id, title)
    select t.id::uuid, ${ledger.owner}::uuid, 'row ' || t.position
    from jsonb_array_elements_text(${ids}::jsonb) with ordinality as t(id, position)`
  ledger.live.push(...ids)
}

async function pullOn(conn: TConn, input: { owner: string; cursor: string; limit: number }): Promise<IPullPage> {
  const buckets = [{ table: FIXTURE_TABLE, params: { user_id: input.owner } }]

  await beginAs(conn, input.owner)
  const [row] = await conn`select kizunasync.pull(${buckets}::jsonb, ${input.cursor}, 1, ${input.limit}) as resp`

  await conn`commit`

  return row.resp as IPullPage
}

/** Ages this case's tombstones and reaps them. A transfer from '0' keeps the tombstone of a row a page already carried. */
async function reapDeleted(conn: TConn, ledger: TLedger): Promise<void> {
  const reapable = ledger.deleted.filter((id) => ledger.fromCheckpoint || !ledger.delivered.has(id))

  await conn`
    update kizunasync._tombstones set deleted_at = now() - interval '400 days'
     where table_name = ${FIXTURE_TABLE} and pk in (select jsonb_array_elements_text(${reapable}::jsonb))`
  await conn`select kizunasync.reap_tombstones()`
}

async function runStep(conn: TConn, ledger: TLedger, next: TStep): Promise<void> {
  if (next.kind === 'insert') {
    await insertOwned(conn, ledger, 1)

    return
  }
  if (next.kind === 'reap') {
    await reapDeleted(conn, ledger)

    return
  }
  if (next.kind === 'compact') {
    await conn`select kizunasync.compact_changelog()`

    return
  }
  if (ledger.live.length === 0) {
    return
  }
  const id = ledger.live[next.pick % ledger.live.length]!

  if (next.kind === 'update') {
    ledger.writes += 1
    await conn`update public.${conn(FIXTURE_TABLE)} set title = ${`write ${ledger.writes}`} where id = ${id}::uuid`

    return
  }
  await conn`delete from public.${conn(FIXTURE_TABLE)} where id = ${id}::uuid`
  ledger.live.splice(ledger.live.indexOf(id), 1)
  ledger.deleted.push(id)
}

/** The checkpoint of a device that had drained one row before the case's rows were written. */
async function takeCheckpoint(conn: TConn, ledger: TLedger): Promise<string> {
  await insertOwned(conn, ledger, 1)

  return (await pullOn(conn, { owner: ledger.owner, cursor: '0', limit: 500 })).cursor
}

/** Runs one transfer to its last page, or to the page that expires it, and returns whether it expired. */
async function runTransfer(conn: TConn, run: TTransfer): Promise<boolean> {
  const ledger: TLedger = { owner: crypto.randomUUID(), live: [], deleted: [], delivered: new Set(), fromCheckpoint: run.fromCheckpoint, writes: 0 }
  const start = run.fromCheckpoint ? await takeCheckpoint(conn, ledger) : '0'
  const replica = new Map<string, unknown>()
  let cursor = start
  let stepsRun = 0

  await insertOwned(conn, ledger, run.rows)

  for (let pages = 1; ; pages += 1) {
    const [state] = await conn`select reaped_seq::text as reaped_seq from kizunasync._reap_state where id`
    const page = await pullOn(conn, { owner: ledger.owner, cursor, limit: run.limit })
    const expired = BigInt(start) > 0n && BigInt(start) < BigInt(state.reaped_seq as string)

    expect(page.signal, `page ${pages} of a transfer from ${start}, reaped up to ${state.reaped_seq}`).toEqual(expired ? { type: 'CHECKPOINT_EXPIRED' } : null)

    if (expired) {
      return true
    }
    expect(pages).toBeLessThanOrEqual((run.rows + stepsRun) / run.limit + 2)

    for (const row of page.rows) {
      replica.set(row.pk, row.row.title)
      ledger.delivered.add(row.pk)
    }
    for (const tombstone of page.tombstones) {
      replica.delete(tombstone.pk)
    }
    if (!page.has_more) {
      break
    }
    cursor = page.cursor

    for (const next of (run.gaps[pages - 1] ?? []).slice(0, MAX_STEPS - stepsRun)) {
      await runStep(conn, ledger, next)
      stepsRun += 1
    }
  }
  if (!run.fromCheckpoint) {
    const stored = await conn`select id::text as id, title from public.${conn(FIXTURE_TABLE)} where user_id = ${ledger.owner}::uuid`

    expect(Object.fromEntries(replica)).toEqual(Object.fromEntries(stored.map((row: { id: string; title: string }) => [row.id, row.title])))
  }
  return false
}

describe.skipIf(!reachable)('a paged transfer under writes, reaps and compaction', () => {
  test('a paged first sync always ends complete, and only a passed start expires a transfer', async () => {
    const [before] = await db!`select reaped_seq::text as reaped_seq from kizunasync._reap_state where id`
    let expiries = 0

    try {
      await withSession(async (conn) => {
        await fc.assert(
          fc.asyncProperty(transfer, async (run) => {
            expiries += (await runTransfer(conn, run)) ? 1 : 0
          }),
          { seed: TRANSFER_SEED, numRuns: 25, examples: reapAfterFirstPage },
        )
      })
    } finally {
      // A watermark above every visible seq would expire the cursors later suites take from sequenceTop().
      await db!`update kizunasync._reap_state set reaped_seq = ${before.reaped_seq}::bigint where id`
    }

    expect(expiries, 'transfers that expired').toBeGreaterThan(0)
  })
})
