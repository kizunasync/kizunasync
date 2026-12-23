/**
 * Fencing under N concurrent in-flight writers. Extends pull-fencing-lost-write
 * from one held transaction to many: the contention the commit-ordered numbering
 * has to survive.
 *
 * K writers each hold an UPDATE open (BEGIN + UPDATE, txn not yet committed)
 * while a concurrent autocommit lands a committed write. None of the K holds a
 * sequence number yet: each one draws its number when it commits. A pull while
 * all K are open delivers the autocommit write at once, and once the K writers
 * commit, a drain from the cursor that pull returned delivers every one of their
 * writes: no stranding.
 *
 * Bounded to K=16 held connections with deterministic barriers: all K updates
 * land before the puller snapshot; the puller drains only after all K commit.
 * No timing race. Each run cleans up its own rows and ends every pool it opens.
 * Skips loudly when no DB.
 *
 * Both this file and pull-fencing-lost-write.test.ts drive the REAL
 * kizunasync.pull RPC (the public wrapper: internals like _pull_impl are
 * execute-locked to authenticated). The sqlite corpus oracle never reaches
 * this SQL.
 */

import { describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import * as fc from 'fast-check'
import { DB_URL, connectOrSkip } from './support/pg'
import { asUser, createSessionPool, provisionOwnedTable, purgeBookkeeping } from './support/session'
import { closeAfterAll, type TConn } from './support/transaction'

/**
 * A connection reserved out of a pool (bun's SQL.reserve()). Held open across a
 * writer's in-flight transaction, then committed + released in the finally.
 */
type TReserved = Awaited<ReturnType<SQL['reserve']>>

/**
 * Concurrent held-transaction writers. Kept modest: correctness under contention,
 * not a throughput soak. K+2 connections stay far below Postgres max_connections.
 */
const WRITERS = 16
/**
 * Safety cap on drain pages so a regression can never spin forever (limit 500 >
 * WRITERS ⇒ convergence is one page; the cap only bounds a broken build).
 */
const MAX_DRAIN_PAGES = 8

// Probe connectivity once up front so the skip is a loud, named reason.
const { db, reachable } = await connectOrSkip('pull-fencing-concurrent')

closeAfterAll(db)

interface IRow {
  pk: string
  seq: string
  table: string
  row: { title?: string } & Record<string, unknown>
}
interface IPullResponse {
  cursor: string
  has_more: boolean
  rows: IRow[]
}

/** Run the public kizunasync.pull RPC as the owner (RLS-visible), for the owner's todos bucket. */
async function pullImpl(owner: string, cursor: string): Promise<IPullResponse> {
  return asUser(owner, async (w) => {
    const buckets = [{ table: 'todos', params: { user_id: owner } }]
    const [r] = await w`select kizunasync.pull(${buckets}::jsonb, ${cursor}, 1, 500) as resp`

    return r.resp as IPullResponse
  })
}

describe.skipIf(!reachable)('pull fencing strands no write under many concurrent in-flight writers', () => {
  test(`${WRITERS} held writes are all delivered after they commit, and none delays the concurrent commit`, async () => {
    const conn = db!
    const owner = (await conn`insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`)[0]
    const ownerId = owner.id as string

    // K todos the client R has already synced (title '0'), plus one whose autocommit edit lands while every writer is in-flight.
    const todoIds: string[] = []
    const otherIds: string[] = []

    try {
      for (let i = 0; i < WRITERS; i++) {
        const [t] = await conn`
          insert into public.todos (id, user_id, title, done)
          values (gen_random_uuid(), ${ownerId}, '0', false) returning id`

        todoIds.push(t.id as string)
      }
      const [other] = await conn`
        insert into public.todos (id, user_id, title, done)
        values (gen_random_uuid(), ${ownerId}, 'x', false) returning id`
      const otherId = other.id as string

      otherIds.push(otherId)

      // Baseline cursor: the client has seen everything up to the last setup change.
      const [base] = await conn`select coalesce(max(seq), 0) as seq from kizunasync._changelog`
      const baseCursor = String(base.seq)

      // Each writer reserves its own connection and holds a txn open after editing its todo to a distinct title, so K writes sit in-flight at once, none of them numbered yet.
      const pools = todoIds.map(() => new SQL(DB_URL, { max: 1 }))
      let writers: TReserved[] = []
      let pull1: IPullResponse | null = null
      let committedSeq = 0n

      try {
        writers = await Promise.all(pools.map((p) => p.reserve()))
        await Promise.all(
          writers.map(async (w, i) => {
            await w`begin`
            await w`update public.todos set title = ${`w${i}`} where id = ${todoIds[i]}::uuid`
          }),
        )

        // A concurrent COMMITTED write while every writer is in-flight.
        await conn`update public.todos set title = 'edited' where id = ${otherId}::uuid`
        const [rRow] = await conn`
          select seq from kizunasync._changelog where pk = ${otherId} order by seq desc limit 1`

        committedSeq = BigInt(rRow.seq)

        // PULL #1 while all K are in-flight: the cursor the client persists.
        pull1 = await pullImpl(ownerId, baseCursor)
      } finally {
        // Commit each HELD writer connection (the ones reserved above: never re-reserve a max:1 pool whose sole connection is still checked out, that deadlocks), then release and end every pool no matter what asserted.
        await Promise.all(writers.map((w) => w`commit`.catch(() => {})))
        await Promise.all(writers.map((w) => w.release()))
        await Promise.all(pools.map((p) => p.end()))
      }

      // The concurrent commit is delivered at once, and no held write appears before it commits.
      expect(pull1!.rows.find((r) => r.pk === otherId)?.row.title).toBe('edited')
      expect(pull1!.rows.filter((r) => todoIds.includes(r.pk))).toEqual([])
      expect(BigInt(pull1!.cursor)).toBeGreaterThanOrEqual(committedSeq)

      // Drain from the persisted cursor to convergence; every committed write must land.
      const delivered = new Map<string, string>()
      let cursor = pull1!.cursor

      for (let page = 0; page < MAX_DRAIN_PAGES; page++) {
        const resp = await pullImpl(ownerId, cursor)

        for (const row of resp.rows) {
          if (typeof row.row.title === 'string') {
            delivered.set(row.pk, row.row.title)
          }
        }
        cursor = resp.cursor
        const allSeen = todoIds.every((id) => delivered.has(id))

        if (allSeen && !resp.has_more) {
          break
        }
      }

      // No write stranded: each of the K todos delivered with its own committed title.
      for (let i = 0; i < todoIds.length; i++) {
        expect(delivered.get(todoIds[i])).toBe(`w${i}`)
      }
      // And the DB itself converged to those values (sanity vs. the delivered snapshot).
      const rows = (await conn`
        select id, title from public.todos where user_id = ${ownerId}::uuid`) as {
        id: string
        title: string
      }[]
      const byId = new Map(rows.map((r) => [r.id, r.title]))

      for (let i = 0; i < todoIds.length; i++) {
        expect(byId.get(todoIds[i])).toBe(`w${i}`)
      }
    } finally {
      // Cleanup: leave the DB as found whatever asserted. changelog/tombstones are keyed by pk (no user_id), so drop those per pk; the rest scope by owner.
      await conn`delete from public.todos where user_id = ${ownerId}::uuid`

      for (const pk of [...todoIds, ...otherIds]) {
        await conn`delete from kizunasync._changelog where pk = ${pk}`
        await conn`delete from kizunasync._tombstones where pk = ${pk}`
      }
      await conn`delete from kizunasync._clients where user_id = ${ownerId}::uuid`
      await conn`delete from kizunasync._bucket_grants where user_id = ${ownerId}::uuid`
      await conn`delete from auth.users where id = ${ownerId}::uuid`
    }
  }, 30_000)
})

// MARK: - Commit order under any interleaving

const ORDER_TABLE = '_pull_commit_order'
const ORDER_SEED = 22091
const WRITER_COUNT = 3
const ROW_COUNT = 6

type TScheduleStep =
  | { kind: 'begin' | 'immediate' | 'commit' | 'rollback'; writer: number }
  | { kind: 'write' | 'savepoint'; writer: number; row: number; remove: boolean }
  | { kind: 'read' }

/** A writer's session and, while a statement of it waits on a lock, what to do once it returns. */
type TWriter = { conn: TConn; pid: number; open: boolean; immediate: boolean; wrote: boolean; waiting: { done: Promise<Error | null>; finish: () => void } | null }

/** The ledger entries one statement saw, and the highest seq in either ledger at that moment. */
type TRead = { highest: bigint; entries: Array<{ ledger: string; key: string; seq: bigint }> }

type TRun = { writers: TWriter[]; control: TConn; holders: Map<number, number>; ids: string[]; reads: TRead[]; committedPastStamp: number; writes: number }

const writerIndex = fc.nat({ max: WRITER_COUNT - 1 })

const rowWrite = fc.record({ writer: writerIndex, row: fc.nat({ max: ROW_COUNT - 1 }), remove: fc.boolean() })

const scheduleStep: fc.Arbitrary<TScheduleStep> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('begin' as const), writer: writerIndex }) },
  { weight: 4, arbitrary: rowWrite.map((write) => ({ kind: 'write' as const, ...write })) },
  { weight: 1, arbitrary: rowWrite.map((write) => ({ kind: 'savepoint' as const, ...write })) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('immediate' as const), writer: writerIndex }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('commit' as const), writer: writerIndex }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('rollback' as const), writer: writerIndex }) },
  { weight: 3, arbitrary: fc.constant({ kind: 'read' as const }) },
)

/** Half the schedules open with a writer that numbered a change early and is still open. */
const schedule: fc.Arbitrary<TScheduleStep[]> = fc.tuple(fc.boolean(), fc.array(scheduleStep, { minLength: 6, maxLength: 14 })).map(([early, steps]): TScheduleStep[] =>
  early ? [{ kind: 'immediate', writer: 0 }, { kind: 'write', writer: 0, row: 0, remove: false }, ...steps.slice(0, 12)] : steps,
)

/** A writer numbers early, another commits past it, and a read falls before the first commits. */
const commitPastEarlyStamp: [TScheduleStep[]] = [
  [
    { kind: 'immediate', writer: 0 },
    { kind: 'write', writer: 0, row: 0, remove: false },
    { kind: 'write', writer: 1, row: 1, remove: false },
    { kind: 'commit', writer: 1 },
    { kind: 'read' },
    { kind: 'commit', writer: 0 },
  ],
]

/** A savepoint write waits for its number while it holds its row, and the writer it waits for writes that row next. */
const writeToRowOfWaitingSavepoint: [TScheduleStep[]] = [
  [
    { kind: 'immediate', writer: 0 },
    { kind: 'write', writer: 0, row: 0, remove: false },
    { kind: 'immediate', writer: 1 },
    { kind: 'savepoint', writer: 1, row: 2, remove: false },
    { kind: 'write', writer: 0, row: 2, remove: false },
  ],
]

async function readLedgers(control: TConn): Promise<TRead> {
  const rows = await control`
    with entries as (
      select 'changelog' as ledger, pk as key, seq, table_name from kizunasync._changelog
      union all
      select 'tombstones', pk || '/' || bucket_value, seq, table_name from kizunasync._tombstones
    )
    select e.ledger, e.key, e.seq::text as seq, e.table_name = ${ORDER_TABLE} as own, (select max(seq) from entries)::text as highest
    from entries e`

  return {
    highest: BigInt((rows[0]?.highest as string | undefined) ?? '0'),
    entries: rows.filter((row: { own: boolean }) => row.own).map((row: { ledger: string; key: string; seq: string }) => ({ ledger: row.ledger, key: row.key, seq: BigInt(row.seq) })),
  }
}

/** Waits until the writer's statement returns or blocks on a lock; true once it returned. */
async function settle(run: TRun, writer: TWriter): Promise<boolean> {
  for (;;) {
    const failure = await Promise.race([writer.waiting!.done, Bun.sleep(1).then(() => undefined)])

    if (failure !== undefined) {
      writer.waiting!.finish()
      writer.waiting = null

      if (failure !== null) {
        throw failure
      }
      return true
    }
    const [row] = await run.control`select cardinality(pg_blocking_pids(${writer.pid}::int)) > 0 as blocked`

    if (row.blocked === true) {
      return false
    }
  }
}

/** Sends one statement, then collects every waiting statement a released lock let through. */
async function send(run: TRun, writer: TWriter, statement: string, finish: () => void = () => undefined): Promise<void> {
  writer.waiting = { done: writer.conn.unsafe(statement).then(() => null, (error: Error) => error), finish }
  await settle(run, writer)
  let released = true

  while (released) {
    released = false

    for (const other of run.writers) {
      released = (other.waiting !== null && (await settle(run, other))) || released
    }
  }
}

function rowStatement(run: TRun, row: number, remove: boolean): string {
  run.writes += 1

  if (remove) {
    return `delete from public.${ORDER_TABLE} where id = '${run.ids[row]}'`
  }
  return `insert into public.${ORDER_TABLE} (id, user_id, title) values ('${run.ids[row]}', '${run.ids[row]}', 'write ${run.writes}')
    on conflict (id) do update set title = excluded.title`
}

async function begin(run: TRun, writer: TWriter): Promise<void> {
  if (!writer.open) {
    writer.open = true
    await send(run, writer, 'begin')
  }
}

/** Commits or rolls back, and frees the writer's rows once the server has answered. */
async function end(run: TRun, index: number, verb: 'commit' | 'rollback'): Promise<void> {
  const writer = run.writers[index]!

  if (!writer.open || writer.waiting !== null) {
    return
  }
  if (verb === 'commit' && run.writers.some((other) => other !== writer && other.open && other.immediate && other.wrote)) {
    run.committedPastStamp += 1
  }
  await send(run, writer, verb, () => {
    Object.assign(writer, { open: false, immediate: false, wrote: false })

    for (const [row, holder] of run.holders) {
      if (holder === index) {
        run.holders.delete(row)
      }
    }
  })
}

/** Ends every open transaction; a waiting one ends on a later pass, once its lock is released. */
async function endAll(run: TRun, verb: 'commit' | 'rollback'): Promise<void> {
  while (run.writers.some((writer) => writer.open)) {
    for (let index = 0; index < run.writers.length; index += 1) {
      const writer = run.writers[index]!

      if (writer.waiting !== null) {
        await settle(run, writer)
      }
      await end(run, index, verb)
    }
  }
}

/** One write, plain or inside a savepoint that rolls back. A row has one open writer, so no statement waits on a row lock. */
async function write(run: TRun, next: { kind: 'write' | 'savepoint'; writer: number; row: number; remove: boolean }): Promise<void> {
  const writer = run.writers[next.writer]!
  const holder = run.holders.get(next.row)

  if (writer.waiting !== null || (holder !== undefined && holder !== next.writer)) {
    return
  }
  await begin(run, writer)
  const statement = rowStatement(run, next.row, next.remove)

  run.holders.set(next.row, next.writer)

  if (next.kind === 'savepoint') {
    await send(run, writer, `savepoint s; ${statement}; rollback to savepoint s; release savepoint s`)

    return
  }
  writer.wrote = true
  await send(run, writer, statement)
}

async function runStep(run: TRun, next: TScheduleStep): Promise<void> {
  if (next.kind === 'read') {
    run.reads.push(await readLedgers(run.control))

    return
  }
  if (next.kind === 'write' || next.kind === 'savepoint') {
    await write(run, next)

    return
  }
  if (next.kind === 'commit' || next.kind === 'rollback') {
    await end(run, next.writer, next.kind)

    return
  }
  const writer = run.writers[next.writer]!

  if (writer.waiting !== null) {
    return
  }
  await begin(run, writer)

  if (next.kind === 'immediate') {
    writer.immediate = true
    await send(run, writer, 'set constraints all immediate')
  }
}

/** Every entry at the end that a read did not see, numbered at or below what that read saw. A re-numbered tombstone the read held is not counted. */
function landedBelow(reads: TRead[], last: TRead): Array<{ ledger: string; key: string; seq: bigint; highest: bigint }> {
  return reads.flatMap((read) =>
    last.entries
      .filter((entry) => !read.entries.some((seen) => seen.ledger === entry.ledger && seen.seq === entry.seq))
      .filter((entry) => !(entry.ledger === 'tombstones' && read.entries.some((seen) => seen.ledger === entry.ledger && seen.key === entry.key && seen.seq < entry.seq)))
      .filter((entry) => entry.seq <= read.highest)
      .map((entry) => ({ ...entry, highest: read.highest })),
  )
}

/** Runs one schedule on fresh rows, ends every transaction, and returns how often a commit passed an open early stamp. */
async function runSchedule(sessions: { writers: TWriter[]; control: TConn }, steps: TScheduleStep[]): Promise<number> {
  const run: TRun = { ...sessions, holders: new Map(), ids: Array.from({ length: ROW_COUNT }, () => crypto.randomUUID()), reads: [], committedPastStamp: 0, writes: 0 }

  for (let row = 0; row < ROW_COUNT; row += 1) {
    await run.control.unsafe(rowStatement(run, row, false))
  }
  try {
    for (const next of steps) {
      await runStep(run, next)
    }
    await endAll(run, 'commit')
  } finally {
    await endAll(run, 'rollback')
  }
  expect(landedBelow(run.reads, await readLedgers(run.control))).toEqual([])

  return run.committedPastStamp
}

describe.skipIf(!reachable)('commit order under any interleaving of writers', () => {
  test('no commit lands at or below a number an earlier snapshot saw, whatever the interleaving', async () => {
    const { connect, closeAll } = createSessionPool()
    let pastStamp = 0

    try {
      const control = await connect()

      await provisionOwnedTable(control as unknown as SQL, { table: ORDER_TABLE, policy: 'pco_all' })
      await control`
        insert into kizunasync._config (table_name, sync_mode, bucket_column, min_schema_version, register_clients)
        values (${ORDER_TABLE}, 'read-write', null, 1, false)
        on conflict (table_name) do nothing`
      const writers: TWriter[] = []

      for (let index = 0; index < WRITER_COUNT; index += 1) {
        const conn = await connect()
        const [backend] = await conn`select pg_backend_pid() as pid`

        writers.push({ conn, pid: Number(backend.pid), open: false, immediate: false, wrote: false, waiting: null })
      }
      await fc.assert(
        fc.asyncProperty(schedule, async (steps) => {
          pastStamp += (await runSchedule({ writers, control }, steps)) > 0 ? 1 : 0
        }),
        { seed: ORDER_SEED, numRuns: 40, examples: [commitPastEarlyStamp, writeToRowOfWaitingSavepoint] },
      )
    } finally {
      await closeAll()
      await db!.unsafe(`drop table if exists public.${ORDER_TABLE} cascade`)
      await purgeBookkeeping(db!, [ORDER_TABLE])
    }

    expect(pastStamp, 'schedules that commit past an open early stamp').toBeGreaterThanOrEqual(10)
  })
})
