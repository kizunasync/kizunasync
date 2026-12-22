/**
 * The commit-time stamp runs once per transaction, against live Postgres. The
 * first statement that queues a change in `_change_pending` arms the stamp: a
 * statement-level trigger records the arming in a transaction-local setting and
 * inserts one `_stamp_marker` row for the transaction, whose deferred
 * constraint trigger runs `_stamp_transaction()` at commit. That function
 * numbers every queued change in queue order under the advisory lock, writes
 * the changelog rows and tombstones, and removes the queued rows and every
 * marker it can see, so a transaction writing any number of synced rows holds
 * one pending trigger event.
 *
 * The cases cover the marker's lifetime, queue order, savepoint rollbacks that
 * undo the arming or a later change, a stamp fired early with `set
 * constraints`, a key deleted, recreated, and deleted again in one
 * transaction, a marker a disabled stamp trigger left committed, a 50,000-row
 * commit that stays linear while `_change_pending` is analyzed as empty, the
 * triggers and function settings the pack wires, and generated scripts that
 * count the stamp runs of one transaction. The fixture is one bucketed
 * table, dropped with every bookkeeping row it produced. Skips loudly when
 * Postgres is unreachable.
 */

import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { commitWithin } from './commit-watchdog'
import { connectOrSkip } from './support/pg'
import { createSessionPool, purgeBookkeeping, sequenceTop, withSession } from './support/session'
import { closeAfterAll, type TConn } from './support/transaction'
import { attachCaptureTriggers } from './support/triggers'

const PROBE = '_stamp_probe'
const OWNER = crypto.randomUUID()
const COMMIT_BUDGET_MS = 20_000

const { db, reachable } = await connectOrSkip('stamp-transaction')

// MARK: - Fixture

const { connect, closeAll } = createSessionPool()
let nextId = 1

async function provision(): Promise<void> {
  await db!.unsafe(`
    drop table if exists public.${PROBE} cascade;
    create table public.${PROBE} (id bigint primary key, owner_id text not null, title text not null);
  `)
  await attachCaptureTriggers(db!, PROBE)
  await db!`
    insert into kizunasync._config (table_name, sync_mode, bucket_column, key_columns, min_schema_version, register_clients)
    values (${PROBE}, 'read-write', 'owner_id', '{id}', 1, false)`
}

async function cleanup(): Promise<void> {
  await db!.unsafe(`drop table if exists public.${PROBE} cascade`)

  await db!`delete from kizunasync._change_pending where table_name = ${PROBE}`
  await purgeBookkeeping(db!, [PROBE])
}

beforeAll(async () => {
  if (reachable) {
    await cleanup()
    await provision()
  }
})

afterEach(closeAll)

closeAfterAll(db, cleanup)

// MARK: - Helpers

/** Fresh ids, so no case reads another case's rows. */
const ids = (count: number): number[] => Array.from({ length: count }, () => nextId++)

async function insertOn(conn: TConn, id: number): Promise<void> {
  await conn.unsafe(`insert into public.${PROBE} (id, owner_id, title) values ($1, $2, 'probe')`, [id, OWNER])
}

/** The changelog seq of each id, in the order given; null for an id with no entry. */
async function seqsOf(list: number[]): Promise<Array<string | null>> {
  const rows = await db!.unsafe(
    `select pk, max(seq)::text as seq from kizunasync._changelog where table_name = $1 and pk = any($2::text[]) group by pk`,
    [PROBE, `{${list.join(',')}}`],
  )
  const byPk = new Map((rows as { pk: string; seq: string }[]).map((row) => [row.pk, row.seq]))

  return list.map((id) => byPk.get(String(id)) ?? null)
}

async function leftovers(): Promise<{ markers: number; pending: number }> {
  const [row] = await db!`
    select (select count(*) from kizunasync._stamp_marker)::int as markers,
           (select count(*) from kizunasync._change_pending where table_name = ${PROBE})::int as pending`

  return { markers: row.markers as number, pending: row.pending as number }
}

const increasing = (seqs: Array<string | null>): boolean =>
  seqs.every((seq, index) => seq !== null && (index === 0 || BigInt(seq) > BigInt(seqs[index - 1] ?? '0')))

// MARK: - Cases

describe.skipIf(!reachable)('the stamp runs once per transaction', () => {
  test('one transaction holds one marker row however many changes it queues, and none survives the commit', async () => {
    const conn = await connect()
    const [a, b, c, d] = ids(4)

    await conn`begin`
    await insertOn(conn, a!)
    await insertOn(conn, b!)
    await conn.unsafe(`insert into public.${PROBE} (id, owner_id, title) values ($1, $3, 'probe'), ($2, $3, 'probe')`, [c, d, OWNER])
    const [marker] = await conn`
      select count(*)::int as n, bool_and(xid = pg_current_xact_id()) as mine,
             current_setting('kizunasync.stamp_armed', true) = pg_current_xact_id()::text as armed
        from kizunasync._stamp_marker`

    await conn`commit`

    expect(marker).toEqual({ n: 1, mine: true, armed: true })
    expect(increasing(await seqsOf([a!, b!, c!, d!]))).toBe(true)
    expect(await leftovers()).toEqual({ markers: 0, pending: 0 })
  })

  test('a savepoint rollback that undoes the arming statement lets the next change arm the stamp again', async () => {
    const conn = await connect()
    const [undone, kept] = ids(2)

    await conn`begin`
    await conn`savepoint before_first_change`
    await insertOn(conn, undone!)
    await conn`rollback to savepoint before_first_change`
    const [afterRollback] = await conn`
      select (select count(*) from kizunasync._stamp_marker)::int as markers,
             coalesce(current_setting('kizunasync.stamp_armed', true), '') as armed`

    await insertOn(conn, kept!)
    await conn`commit`

    expect(afterRollback).toEqual({ markers: 0, armed: '' })
    expect(await seqsOf([undone!, kept!])).toEqual([null, expect.any(String)])
    expect(await leftovers()).toEqual({ markers: 0, pending: 0 })
  })

  test('a stamp fired early with set constraints numbers what is queued, and a later change arms it again', async () => {
    const conn = await connect()
    const [early, late] = ids(2)

    await conn`begin`
    await insertOn(conn, early!)
    await conn`set constraints kizunasync.kizunasync_stamp_transaction immediate`
    const [mid] = await conn`
      select (select count(*) from kizunasync._changelog where table_name = ${PROBE} and pk = ${String(early)})::int as logged,
             (select count(*) from kizunasync._stamp_marker)::int as markers`

    await conn`set constraints kizunasync.kizunasync_stamp_transaction deferred`
    await insertOn(conn, late!)
    await conn`commit`

    expect(mid).toEqual({ logged: 1, markers: 0 })
    expect(increasing(await seqsOf([early!, late!]))).toBe(true)
    expect(await leftovers()).toEqual({ markers: 0, pending: 0 })
  })

})

describe.skipIf(!reachable)('the stamp clears what a disabled stamp trigger left behind', () => {
  test('the next stamp numbers a change left queued and deletes the marker left committed with it', async () => {
    const [left, next] = ids(2)

    try {
      await db!.unsafe('alter table kizunasync._stamp_marker disable trigger kizunasync_stamp_transaction')
      await db!.unsafe(`insert into public.${PROBE} (id, owner_id, title) values ($1, $2, 'left behind')`, [left, OWNER])
    } finally {
      await db!.unsafe('alter table kizunasync._stamp_marker enable trigger kizunasync_stamp_transaction')
    }

    expect(await leftovers()).toEqual({ markers: 1, pending: 1 })
    await db!.unsafe(`insert into public.${PROBE} (id, owner_id, title) values ($1, $2, 'probe')`, [next, OWNER])

    expect(await leftovers()).toEqual({ markers: 0, pending: 0 })
    expect(increasing(await seqsOf([left, next]))).toBe(true)
  })
})

describe.skipIf(!reachable)('a large commit stays linear when the queue reads as empty', () => {
  test('a 50,000-row commit completes inside its commit budget after _change_pending is analyzed as empty', async () => {
    const [warmFirst] = ids(1)

    nextId += 1999

    const [first] = ids(1)
    const last = first + 49_999

    nextId = last + 1
    await db!.unsafe(`insert into public.${PROBE} (id, owner_id, title) select g, $2, 'warm' from generate_series($1::bigint, $1::bigint + 1999) g`, [warmFirst, OWNER])
    await db!.unsafe('analyze kizunasync._change_pending')

    const [stats] = await db!`select reltuples::float8 as tuples, relpages::int as pages from pg_class where oid = 'kizunasync._change_pending'::regclass`

    expect(stats.tuples, 'precondition: _change_pending is analyzed as empty').toBe(0)
    expect(stats.pages, 'precondition: _change_pending keeps pages after the stamp emptied it').toBeGreaterThan(0)

    const conn = await connect()

    const [backend] = await conn`select pg_backend_pid() as pid`

    await conn`begin`
    await conn.unsafe(`insert into public.${PROBE} (id, owner_id, title) select g, $2, 'bulk' from generate_series($1::bigint, $1::bigint + 49999) g`, [first, OWNER])
    await commitWithin({ conn, admin: db!, pid: Number(backend.pid), ms: COMMIT_BUDGET_MS })

    const [span] = await db!`
      select count(*)::int as entries, count(distinct seq)::int as distinct_seqs,
             (max(seq) - min(seq) + 1) = count(*) as contiguous
        from kizunasync._changelog
       where table_name = ${PROBE} and pk::bigint between ${first} and ${last}`

    expect(span).toEqual({ entries: 50_000, distinct_seqs: 50_000, contiguous: true })
  }, 60_000)
})

describe.skipIf(!reachable)('the pack wires the stamp once per transaction', () => {
  test('the stamp plans without nested loops, so a queue analyzed as empty cannot make a large commit quadratic', async () => {
    const [stamp] = await db!`select proconfig from pg_proc where oid = 'kizunasync._stamp_transaction()'::regprocedure`

    expect(stamp.proconfig).toEqual(['search_path=""', 'enable_nestloop=off'])
  })

  test('a statement trigger arms the stamp on _change_pending, a deferred constraint trigger runs it on _stamp_marker, and no per-change stamp remains', async () => {
    const triggers = await db!`
      select c.relname::text as table_name, t.tgname::text as trigger_name, p.proname::text as function_name,
             (t.tgtype & 1) = 1 as per_row, t.tgdeferrable as deferrable, t.tginitdeferred as initially_deferred
        from pg_trigger t
        join pg_class c on c.oid = t.tgrelid
        join pg_namespace n on n.oid = c.relnamespace
        join pg_proc p on p.oid = t.tgfoid
       where n.nspname = 'kizunasync' and not t.tgisinternal
       order by 1, 2`
    const [retired] = await db!`select to_regprocedure('kizunasync._stamp_change()') is null as gone`

    expect(triggers).toEqual([
      { table_name: '_change_pending', trigger_name: 'kizunasync_arm_stamp', function_name: '_arm_stamp', per_row: false, deferrable: false, initially_deferred: false },
      { table_name: '_stamp_marker', trigger_name: 'kizunasync_stamp_transaction', function_name: '_stamp_transaction', per_row: true, deferrable: true, initially_deferred: true },
    ])
    expect(retired.gone).toBe(true)
  })
})

// MARK: - Stamp property

const STAMP_SEED = 90421
const STAMP_KEYS = ['1', '2', '3', '4'] as const
const STAMP_BUCKETS = ['A', 'B', ''] as const

type TStampOp =
  | { kind: 'insert'; id: string; bucket: string }
  | { kind: 'update'; id: string; title: string }
  | { kind: 'move'; id: string; bucket: string }
  | { kind: 'delete'; id: string }
  | { kind: 'reinsert'; id: string; bucket: string }
  | { kind: 'savepoint'; name: string; ops: TStampOp[] }
  | { kind: 'immediate' }
  | { kind: 'deferred' }

type TLedgerChange = { kind: 'upsert' | 'delete'; pk: string; bucket: string }

type TLiveRow = { bucket: string; title: string }

function cloneLive(live: Map<string, TLiveRow>): Map<string, TLiveRow> {
  return new Map([...live.entries()].map(([pk, row]) => [pk, { ...row }]))
}

function applyStampOp(live: Map<string, TLiveRow>, op: TStampOp, changes: TLedgerChange[]): void {
  if (op.kind === 'insert' || op.kind === 'reinsert') {
    if (!live.has(op.id)) {
      live.set(op.id, { bucket: op.bucket, title: 'probe' })
      changes.push({ kind: 'upsert', pk: op.id, bucket: op.bucket })
    }

    return
  }
  if (op.kind === 'update') {
    const row = live.get(op.id)

    if (row !== undefined && row.title !== op.title) {
      row.title = op.title
      changes.push({ kind: 'upsert', pk: op.id, bucket: row.bucket })
    }

    return
  }
  if (op.kind === 'move') {
    const row = live.get(op.id)

    if (row !== undefined && row.bucket !== op.bucket) {
      changes.push({ kind: 'delete', pk: op.id, bucket: row.bucket })
      row.bucket = op.bucket
      changes.push({ kind: 'upsert', pk: op.id, bucket: op.bucket })
    }

    return
  }
  if (op.kind === 'delete') {
    const row = live.get(op.id)

    if (row !== undefined) {
      changes.push({ kind: 'delete', pk: op.id, bucket: row.bucket })
      live.delete(op.id)
    }
  }
}

function expandStampOps(ops: TStampOp[], live: Map<string, TLiveRow>): TLedgerChange[] {
  const changes: TLedgerChange[] = []
  const frames: Array<{ live: Map<string, TLiveRow>; changes: TLedgerChange[] }> = []

  const walk = (list: TStampOp[]): void => {
    for (const op of list) {
      if (op.kind === 'savepoint') {
        frames.push({ live: cloneLive(live), changes: [...changes] })
        walk(op.ops)
        const frame = frames.pop()

        if (frame !== undefined) {
          live.clear()

          for (const [pk, row] of frame.live) {
            live.set(pk, row)
          }
          changes.length = 0
          changes.push(...frame.changes)
        }
        continue
      }
      if (op.kind === 'immediate' || op.kind === 'deferred') {
        continue
      }
      applyStampOp(live, op, changes)
    }
  }

  walk(ops)

  const kept: TLedgerChange[] = []
  const newestDelete = new Map<string, number>()

  for (const [index, change] of changes.entries()) {
    if (change.kind === 'delete') {
      newestDelete.set(`${change.pk}\0${change.bucket}`, index)
    }
  }
  for (const [index, change] of changes.entries()) {
    if (change.kind === 'delete' && newestDelete.get(`${change.pk}\0${change.bucket}`) !== index) {
      continue
    }
    kept.push(change)
  }

  return kept
}

async function runStampOp(conn: TConn, op: TStampOp): Promise<void> {
  if (op.kind === 'insert' || op.kind === 'reinsert') {
    await conn.unsafe(`insert into public.${PROBE} (id, owner_id, title) values ($1, $2, 'probe') on conflict (id) do nothing`, [op.id, op.bucket])

    return
  }
  if (op.kind === 'update') {
    await conn.unsafe(`update public.${PROBE} set title = $2 where id = $1`, [op.id, op.title])

    return
  }
  if (op.kind === 'move') {
    await conn.unsafe(`update public.${PROBE} set owner_id = $2 where id = $1`, [op.id, op.bucket])

    return
  }
  if (op.kind === 'delete') {
    await conn.unsafe(`delete from public.${PROBE} where id = $1`, [op.id])

    return
  }
  if (op.kind === 'immediate') {
    await conn`set constraints all immediate`

    return
  }
  if (op.kind === 'deferred') {
    await conn`set constraints all deferred`

    return
  }
  await conn.unsafe(`savepoint ${op.name}`)

  for (const inner of op.ops) {
    await runStampOp(conn, inner)
  }
  await conn.unsafe(`rollback to savepoint ${op.name}`)
}

const stampLeaf = fc.oneof(
  fc.record({ kind: fc.constant('insert' as const), id: fc.constantFrom(...STAMP_KEYS), bucket: fc.constantFrom(...STAMP_BUCKETS) }),
  fc.record({ kind: fc.constant('update' as const), id: fc.constantFrom(...STAMP_KEYS), title: fc.constantFrom('a', 'b') }),
  fc.record({ kind: fc.constant('move' as const), id: fc.constantFrom(...STAMP_KEYS), bucket: fc.constantFrom(...STAMP_BUCKETS) }),
  fc.record({ kind: fc.constant('delete' as const), id: fc.constantFrom(...STAMP_KEYS) }),
  fc.record({ kind: fc.constant('reinsert' as const), id: fc.constantFrom(...STAMP_KEYS), bucket: fc.constantFrom(...STAMP_BUCKETS) }),
  fc.constant({ kind: 'immediate' as const }),
  fc.constant({ kind: 'deferred' as const }),
)

const stampHistory = fc.array(
  fc.oneof(
    stampLeaf,
    fc.record({
      kind: fc.constant('savepoint' as const),
      name: fc.constantFrom('s1', 's2'),
      ops: fc.array(stampLeaf, { minLength: 1, maxLength: 3 }),
    }),
  ),
  { minLength: 1, maxLength: 12 },
)

const requiredStampHistories: TStampOp[][] = [
  [
    { kind: 'insert', id: '1', bucket: 'A' },
    { kind: 'delete', id: '1' },
    { kind: 'reinsert', id: '1', bucket: 'A' },
    { kind: 'delete', id: '1' },
  ],
  [
    { kind: 'insert', id: '2', bucket: 'A' },
    { kind: 'move', id: '2', bucket: 'B' },
    { kind: 'update', id: '2', title: 'moved' },
  ],
  [{ kind: 'savepoint', name: 's1', ops: [{ kind: 'delete', id: '3' }] }],
  [
    { kind: 'move', id: '4', bucket: '' },
    { kind: 'savepoint', name: 's2', ops: [{ kind: 'delete', id: '1' }, { kind: 'immediate' }] },
    { kind: 'update', id: '2', title: 'after' },
  ],
]

async function checkStampHistory(history: TStampOp[]): Promise<void> {
  await db!.unsafe(`delete from public.${PROBE}`)
  await db!`delete from kizunasync._changelog where table_name = ${PROBE}`
  await db!`delete from kizunasync._tombstones where table_name = ${PROBE}`
  const live = new Map<string, TLiveRow>()

  await withSession(async (conn) => {
    await conn`begin`

    for (const id of STAMP_KEYS) {
      await conn.unsafe(`insert into public.${PROBE} (id, owner_id, title) values ($1, 'A', 'seed')`, [id])
      live.set(id, { bucket: 'A', title: 'seed' })
    }
    await conn`commit`
  })

  const base = BigInt(await sequenceTop(db!))

  await withSession(async (conn) => {
    await conn`begin`

    for (const op of history) {
      await runStampOp(conn, op)
    }
    await conn`commit`
  })

  const expected = expandStampOps(history, live)
  const added = await db!`
    select s.pk, s.kind, s.bucket
      from (
        select seq, pk, 'upsert' as kind, coalesce(bucket_value, '') as bucket
          from kizunasync._changelog
         where table_name = ${PROBE} and seq > ${base.toString()}
        union all
        select seq, pk, 'delete' as kind, bucket_value as bucket
          from kizunasync._tombstones
         where table_name = ${PROBE} and seq > ${base.toString()}
      ) s
     order by s.seq`
  const actual = (added as Array<{ kind: string; pk: string; bucket: string }>).map((row) => ({
    kind: row.kind,
    pk: row.pk,
    bucket: row.bucket,
  }))

  expect(actual).toEqual(expected)
  expect(await leftovers()).toEqual({ markers: 0, pending: 0 })
}

describe.skipIf(!reachable)('every transaction leaves the ledger its queue describes, whatever it rolled back or stamped early', () => {
  test('every transaction leaves the ledger its queue describes, whatever it rolled back or stamped early', async () => {
    for (const history of requiredStampHistories) {
      await checkStampHistory(history)
    }
    await fc.assert(
      fc.asyncProperty(stampHistory, async (history) => {
        await checkStampHistory(history)
      }),
      { seed: STAMP_SEED, numRuns: 120 },
    )
  }, 120_000)
})

// MARK: - One stamp per transaction

type TStep =
  | { kind: 'insert'; count: number }
  | { kind: 'update' | 'delete' | 're-create' | 'rollback' | 'release'; pick: number }
  | { kind: 'savepoint' }

interface IQueued {
  pk: string
  kind: 'upsert' | 'delete'

  /** The script statement that queued it: the rows of one statement may be numbered in any order. */
  statement: number
}

interface ISavepoint {
  name: string
  queued: number
  live: Set<string>
  deleted: Set<string>
}

interface IScript {
  sql: string[]
  queued: IQueued[]
}

const pick = fc.nat(29)

const step: fc.Arbitrary<TStep> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('insert' as const), count: fc.integer({ min: 1, max: 20 }) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constantFrom('update' as const, 'delete' as const, 're-create' as const), pick }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('savepoint' as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom('rollback' as const, 'release' as const), pick }) },
)

const script = fc.array(step, { minLength: 1, maxLength: 30, size: 'max' })

/** A rollback past the arming statement; a script that leaves nothing; a multi-row insert; one key deleted twice; an insert, an undone one and another. */
const PINNED_SCRIPTS: [TStep[]][] = [
  [[{ kind: 'savepoint' }, { kind: 'insert', count: 1 }, { kind: 'rollback', pick: 0 }, { kind: 'insert', count: 1 }]],
  [[{ kind: 'savepoint' }, { kind: 'delete', pick: 0 }, { kind: 'insert', count: 3 }, { kind: 'rollback', pick: 0 }, { kind: 'release', pick: 0 }]],
  [[{ kind: 'insert', count: 20 }]],
  [[{ kind: 'delete', pick: 0 }, { kind: 're-create', pick: 0 }, { kind: 'delete', pick: 1 }]],
  [[{ kind: 'insert', count: 1 }, { kind: 'savepoint' }, { kind: 'insert', count: 1 }, { kind: 'rollback', pick: 0 }, { kind: 'insert', count: 1 }]],
]

const insertRows = (pks: string[]): string => `insert into public.${PROBE} (id, owner_id, title) values ${pks.map((pk) => `(${pk}, '${OWNER}', 'probe')`).join(', ')}`

/** Turns the steps into statements and the changes they leave queued, over a stack of savepoints. A step with no row or savepoint to act on is skipped. */
function writeScript(steps: TStep[], seeded: string[]): IScript {
  const written: IScript = { sql: [], queued: [] }
  const savepoints: ISavepoint[] = []
  let live = new Set(seeded)
  let deleted = new Set<string>()

  for (const [statement, planned] of steps.entries()) {
    const queue = (pk: string, kind: IQueued['kind']): number => written.queued.push({ pk, kind, statement })

    if (planned.kind === 'insert') {
      const pks = ids(planned.count).map(String)

      written.sql.push(insertRows(pks))

      for (const pk of pks) {
        live.add(pk)
        queue(pk, 'upsert')
      }
    } else if (planned.kind === 'savepoint') {
      const name = `step_${statement}`

      savepoints.push({ name, queued: written.queued.length, live: new Set(live), deleted: new Set(deleted) })
      written.sql.push(`savepoint ${name}`)
    } else if (planned.kind === 'rollback' || planned.kind === 'release') {
      const at = planned.pick % Math.max(savepoints.length, 1)
      const target = savepoints[at]

      if (target === undefined) {
        continue
      }
      if (planned.kind === 'release') {
        savepoints.length = at
        written.sql.push(`release savepoint ${target.name}`)
        continue
      }
      savepoints.length = at + 1
      written.queued.length = target.queued
      live = new Set(target.live)
      deleted = new Set(target.deleted)
      written.sql.push(`rollback to savepoint ${target.name}`)
    } else {
      const candidates = [...(planned.kind === 're-create' ? deleted : live)]
      const pk = candidates[planned.pick % Math.max(candidates.length, 1)]

      if (pk === undefined) {
        continue
      }
      if (planned.kind === 'update') {
        written.sql.push(`update public.${PROBE} set title = 'step ${statement}' where id = ${pk}`)
        queue(pk, 'upsert')
      } else if (planned.kind === 'delete') {
        written.sql.push(`delete from public.${PROBE} where id = ${pk}`)
        live.delete(pk)
        deleted.add(pk)
        queue(pk, 'delete')
      } else {
        written.sql.push(insertRows([pk]))
        deleted.delete(pk)
        live.add(pk)
        queue(pk, 'upsert')
      }
    }
  }

  return written
}

const byStatement = (entries: { pk: string; kind: string; statement: number }[]): string[] => entries.map((entry) => `${entry.statement} ${entry.pk} ${entry.kind}`).sort()

/** Runs one script in a rolled-back transaction, with a test-only trigger counting the deletes the stamp makes on its marker table. */
async function checkScript(conn: TConn, steps: TStep[], seeded: string[]): Promise<void> {
  const { sql, queued } = writeScript(steps, seeded)

  await conn`begin`

  try {
    await conn.unsafe(`
      create function public._stamp_probe_count() returns trigger language plpgsql as $$
      begin
        perform set_config('stamp_probe.runs', (coalesce(nullif(current_setting('stamp_probe.runs', true), ''), '0')::int + 1)::text, true);
        return null;
      end $$;
      create trigger stamp_probe_count after delete on kizunasync._stamp_marker for each statement execute function public._stamp_probe_count();
    `)

    if (sql.length > 0) {
      await conn.unsafe(sql.join(';\n'))
    }
    // Nothing draws a number before the stamp, so the first change it numbers takes the next one.
    const [sequence] = await conn`select (case when is_called then last_value else last_value - 1 end)::text as last from kizunasync._change_seq`

    await conn`set constraints kizunasync.kizunasync_stamp_transaction immediate`
    const [after] = await conn`
      select coalesce(nullif(current_setting('stamp_probe.runs', true), ''), '0')::int as runs,
        (select count(*) from kizunasync._change_pending)::int as pending,
        (select count(*) from kizunasync._stamp_marker)::int as markers`
    const ledger = await conn`
      select seq::text as seq, pk, 'upsert' as kind from kizunasync._changelog where table_name = ${PROBE} and seq > ${sequence.last}::bigint
      union all
      select seq::text, pk, 'delete' from kizunasync._tombstones where table_name = ${PROBE} and seq > ${sequence.last}::bigint
      order by 1`
    const numbered = queued.map((change, index) => ({ ...change, seq: BigInt(sequence.last as string) + BigInt(index + 1) }))
    const newestDelete = new Map(numbered.filter((change) => change.kind === 'delete').map((change) => [change.pk, change.seq]))
    const surviving = numbered.filter((change) => change.kind === 'upsert' || newestDelete.get(change.pk) === change.seq)
    const statementOf = new Map(numbered.map((change) => [String(change.seq), change.statement]))
    const rows = [...ledger] as { seq: string; pk: string; kind: string }[]

    expect(after).toEqual({ runs: queued.length > 0 ? 1 : 0, pending: 0, markers: 0 })
    expect(rows.map((row) => BigInt(row.seq)).sort((a, b) => Number(a - b))).toEqual(surviving.map((change) => change.seq))
    expect(byStatement(rows.map((row) => ({ ...row, statement: statementOf.get(row.seq) ?? -1 })))).toEqual(byStatement(surviving))
  } finally {
    await conn`rollback`
  }
}

describe.skipIf(!reachable)('a transaction stamps once whatever it rolled back', () => {
  test('one stamp per transaction numbers exactly the surviving changes, in order', async () => {
    const seeded = ids(2).map(String)
    const conn = await connect()

    await conn.unsafe(insertRows(seeded))
    await fc.assert(
      fc.asyncProperty(script, (steps) => checkScript(conn, steps, seeded)),
      { examples: PINNED_SCRIPTS, numRuns: 40, seed: 7105 },
    )
  })
})
