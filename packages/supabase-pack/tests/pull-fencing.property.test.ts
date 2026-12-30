/**
 * Chained pulls against real Postgres while writers are driven one step at a
 * time: they write, set savepoints, roll back to them, commit and roll back,
 * and pullers page through their own cursor chains between the steps. Each
 * writer owns its primary keys, so no step waits on a row lock. Skips loudly
 * when no DB is reachable.
 */

import { beforeAll, describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { connectOrSkip } from './support/pg'
import { beginAs, createSessionPool, provisionOwnedTable, purgeBookkeeping, sequenceTop } from './support/session'
import { closeAfterAll, sqlstateOf, type TConn } from './support/transaction'

const TABLE = '_pull_chain'
const SCHEDULE_SEED = 22111
const MAX_WRITERS = 4
const MAX_PULLERS = 2
const ROWS_PER_WRITER = 3
const LOCK_NOT_AVAILABLE = '55P03'

type TStep =
  | { kind: 'begin' | 'savepoint' | 'rollback-to' | 'commit' | 'rollback'; writer: number }
  | { kind: 'insert' | 'update' | 'delete'; writer: number; row: number }
  | { kind: 'pull'; puller: number; limit: number }

type TSchedule = { writers: number; pullers: number; steps: TStep[]; endings: Array<'commit' | 'rollback'> }

/** A writer's session and one map of changes per open savepoint level: the title a row has after it, null for a delete. */
type TWriter = { conn: TConn; ids: string[]; layers: Array<Map<string, string | null>> }

/** A device: its cursor, the checkpoint its transfer started from, and the rows it holds. */
type TPuller = { user: string; cursor: string; checkpoint: bigint; replica: Map<string, unknown> }

type TRun = { writers: TWriter[]; pullers: TPuller[]; reader: TConn; committed: Map<string, string>; lockTimeouts: string[]; writes: number }

type TPage = { cursor: string; has_more: boolean; signal: unknown; rows: Array<{ pk: string; seq: string; row: { title: string } }>; tombstones: Array<{ pk: string; seq: string }> }

const { db, reachable } = await connectOrSkip('pull-fencing-property')
const { connect, closeAll } = createSessionPool()

const scheduleStep = (writers: number, pullers: number): fc.Arbitrary<TStep> => {
  const writer = fc.nat({ max: writers - 1 })
  const rowStep = fc.record({ kind: fc.constantFrom('insert' as const, 'update' as const, 'delete' as const), writer, row: fc.nat({ max: ROWS_PER_WRITER - 1 }) })
  const pull = fc.record({ kind: fc.constant('pull' as const), puller: fc.nat({ max: pullers - 1 }), limit: fc.integer({ min: 1, max: 4 }) })

  return fc.oneof(
    { weight: 2, arbitrary: fc.record({ kind: fc.constant('begin' as const), writer }) },
    { weight: 6, arbitrary: rowStep },
    { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom('savepoint' as const, 'rollback-to' as const), writer }) },
    { weight: 3, arbitrary: fc.record({ kind: fc.constant('commit' as const), writer }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('rollback' as const), writer }) },
    { weight: 4, arbitrary: pull },
  )
}

const schedule: fc.Arbitrary<TSchedule> = fc
  .record({ writers: fc.integer({ min: 2, max: MAX_WRITERS }), pullers: fc.integer({ min: 1, max: MAX_PULLERS }) })
  .chain(({ writers, pullers }) =>
    fc.record({
      writers: fc.constant(writers),
      pullers: fc.constant(pullers),
      steps: fc.array(scheduleStep(writers, pullers), { minLength: 5, maxLength: 40 }),
      endings: fc.array(fc.constantFrom('commit' as const, 'rollback' as const), { minLength: MAX_WRITERS, maxLength: MAX_WRITERS }),
    }),
  )

/** A writes first, B writes and commits, a pull runs, then A commits; and a delete of a delivered row that commits after a later write was pulled. Nothing after either rewrites the late row. */
const lateCommits: Array<[TSchedule]> = [
  [
    {
      writers: 2,
      pullers: 1,
      endings: ['commit', 'commit', 'commit', 'commit'],
      steps: [
        { kind: 'insert', writer: 0, row: 0 },
        { kind: 'insert', writer: 1, row: 0 },
        { kind: 'commit', writer: 1 },
        { kind: 'pull', puller: 0, limit: 1 },
        { kind: 'commit', writer: 0 },
      ],
    },
  ],
  [
    {
      writers: 2,
      pullers: 1,
      endings: ['commit', 'commit', 'commit', 'commit'],
      steps: [
        { kind: 'insert', writer: 0, row: 0 },
        { kind: 'commit', writer: 0 },
        { kind: 'pull', puller: 0, limit: 4 },
        { kind: 'delete', writer: 0, row: 0 },
        { kind: 'insert', writer: 1, row: 0 },
        { kind: 'commit', writer: 1 },
        { kind: 'pull', puller: 0, limit: 1 },
        { kind: 'commit', writer: 0 },
      ],
    },
  ],
]

const positionOf = (cursor: string): bigint => BigInt(cursor.slice(cursor.indexOf(':') + 1))

async function pullPage(run: TRun, puller: TPuller, limit: number): Promise<boolean> {
  await beginAs(run.reader, puller.user)
  const [answer] = await run.reader`select kizunasync.pull(${[{ table: TABLE }]}::jsonb, ${puller.cursor}, 1, ${limit}) as resp`

  await run.reader`commit`
  const page = answer.resp as TPage
  const delivered = [...page.rows, ...page.tombstones]

  expect(page.signal).toBeNull()
  expect(delivered.filter((entry) => BigInt(entry.seq) <= puller.checkpoint), `at or below the checkpoint ${puller.checkpoint}`).toEqual([])
  expect(positionOf(page.cursor) >= positionOf(puller.cursor), `the cursor went from ${puller.cursor} back to ${page.cursor}`).toBe(true)

  for (const row of page.rows) {
    puller.replica.set(row.pk, row.row.title)
  }
  for (const tombstone of page.tombstones) {
    puller.replica.delete(tombstone.pk)
  }
  puller.cursor = page.cursor

  if (!page.has_more) {
    puller.checkpoint = positionOf(page.cursor)
  }
  return page.has_more
}

/** The title `id` has as this writer sees it, undefined when it sees no row. */
function seenBy(run: TRun, writer: TWriter, id: string): string | undefined {
  const layer = writer.layers.findLast((changes) => changes.has(id))

  if (layer === undefined) {
    return run.committed.get(id)
  }
  return layer.get(id) ?? undefined
}

/** Runs one statement of a writer; a lock timeout is recorded and drops the transaction. */
async function attempt(run: TRun, writer: TWriter, statement: string): Promise<boolean> {
  try {
    await writer.conn.unsafe(statement)

    return true
  } catch (error) {
    if (sqlstateOf(error) !== LOCK_NOT_AVAILABLE) {
      throw error
    }
    run.lockTimeouts.push(statement)
    await writer.conn`rollback`
    writer.layers.length = 0

    return false
  }
}

async function begin(run: TRun, writer: TWriter): Promise<void> {
  if (writer.layers.length === 0 && (await attempt(run, writer, 'begin'))) {
    writer.layers.push(new Map())
  }
}

async function change(run: TRun, writer: TWriter, next: { kind: 'insert' | 'update' | 'delete'; row: number }): Promise<void> {
  const id = writer.ids[next.row]!

  // An insert needs the key free and the other two need the row, so each statement changes something.
  if ((seenBy(run, writer, id) === undefined) !== (next.kind === 'insert')) {
    return
  }
  await begin(run, writer)
  run.writes += 1
  const title = `write ${run.writes}`
  const statements = {
    insert: `insert into public.${TABLE} (id, user_id, title) values ('${id}', '${id}', '${title}')`,
    update: `update public.${TABLE} set title = '${title}' where id = '${id}'`,
    delete: `delete from public.${TABLE} where id = '${id}'`,
  }

  if (await attempt(run, writer, statements[next.kind])) {
    writer.layers.at(-1)!.set(id, next.kind === 'delete' ? null : title)
  }
}

async function endTransaction(run: TRun, writer: TWriter, verb: 'commit' | 'rollback'): Promise<void> {
  if (writer.layers.length === 0 || !(await attempt(run, writer, verb))) {
    return
  }
  if (verb === 'commit') {
    for (const [id, title] of writer.layers.flatMap((changes) => [...changes])) {
      if (title === null) {
        run.committed.delete(id)
      } else {
        run.committed.set(id, title)
      }
    }
  }
  writer.layers.length = 0
}

async function savepointStep(run: TRun, writer: TWriter, kind: 'savepoint' | 'rollback-to'): Promise<void> {
  const depth = writer.layers.length

  if (kind === 'savepoint' && depth > 0) {
    if (await attempt(run, writer, `savepoint s${depth}`)) {
      writer.layers.push(new Map())
    }
  } else if (kind === 'rollback-to' && depth > 1 && (await attempt(run, writer, `rollback to savepoint s${depth - 1}; release savepoint s${depth - 1}`))) {
    writer.layers.pop()
  }
}

async function runStep(run: TRun, next: TStep): Promise<void> {
  if (next.kind === 'pull') {
    await pullPage(run, run.pullers[next.puller]!, next.limit)

    return
  }
  const writer = run.writers[next.writer]!

  if (next.kind === 'insert' || next.kind === 'update' || next.kind === 'delete') {
    await change(run, writer, next)
  } else if (next.kind === 'begin') {
    await begin(run, writer)
  } else if (next.kind === 'commit' || next.kind === 'rollback') {
    await endTransaction(run, writer, next.kind)
  } else {
    await savepointStep(run, writer, next.kind)
  }
}

/** Fresh keys and devices, the schedule, every transaction ended, and every device drained. */
async function runSchedule(sessions: { reader: TConn; writers: TConn[] }, input: TSchedule): Promise<void> {
  // A row written first lifts the newest seq above any reaped one, so the cursors taken next never start expired.
  const spare = crypto.randomUUID()

  await db!`insert into public.${db!(TABLE)} (id, user_id, title) values (${spare}::uuid, ${spare}::uuid, 'before the case')`
  const top = await sequenceTop(db!)
  const run: TRun = {
    reader: sessions.reader,
    writers: sessions.writers.slice(0, input.writers).map((conn) => ({ conn, ids: Array.from({ length: ROWS_PER_WRITER }, () => crypto.randomUUID()), layers: [] })),
    pullers: Array.from({ length: input.pullers }, () => ({ user: crypto.randomUUID(), cursor: top, checkpoint: BigInt(top), replica: new Map() })),
    committed: new Map(),
    lockTimeouts: [],
    writes: 0,
  }

  try {
    for (const next of input.steps) {
      await runStep(run, next)
    }
    for (const [index, writer] of run.writers.entries()) {
      await endTransaction(run, writer, input.endings[index]!)
    }
    for (const puller of run.pullers) {
      let hasMore = true

      while (hasMore) {
        hasMore = await pullPage(run, puller, 4)
      }
      expect(Object.fromEntries(puller.replica)).toEqual(Object.fromEntries(run.committed))
    }
    expect(run.lockTimeouts).toEqual([])
  } finally {
    for (const writer of run.writers) {
      await endTransaction(run, writer, 'rollback')
    }
  }
}

beforeAll(async () => {
  if (db === null) {
    return
  }
  await provisionOwnedTable(db, { table: TABLE, policy: 'pch_all' })
  await db`
    insert into kizunasync._config (table_name, sync_mode, bucket_column, min_schema_version, register_clients)
    values (${TABLE}, 'read-write', null, 1, false)
    on conflict (table_name) do nothing`
})

closeAfterAll(db, async () => {
  await db!.unsafe(`drop table if exists public.${TABLE} cascade`)
  await purgeBookkeeping(db!, [TABLE])
})

describe.skipIf(!reachable)('chained pulls under open, committing and rolling back writers', () => {
  test('no interleaving of open, committing and rolling back writers makes a chained pull skip a committed change', async () => {
    try {
      const reader = await connect()
      const writers: TConn[] = []

      for (let index = 0; index < MAX_WRITERS; index += 1) {
        const conn = await connect()

        await conn`set lock_timeout to '500ms'`
        writers.push(conn)
      }
      await fc.assert(
        fc.asyncProperty(schedule, async (input) => runSchedule({ reader, writers }, input)),
        { seed: SCHEDULE_SEED, numRuns: 20, examples: lateCommits },
      )
    } finally {
      await closeAll()
    }
  })
})
