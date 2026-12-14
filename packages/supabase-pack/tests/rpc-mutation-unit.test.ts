/**
 * kizunasync.push applies each mutation as one unit, against the real SQL. When a
 * mutation's verdict is `rejected`, none of its writes survive: the row, its
 * `_changelog` entries, its `_conflict_journal` entries, and its `_row_hlc` stamps
 * read back exactly as they were, and only the recorded verdict persists, with
 * its `server_row` nulled (P:verdict-completeness-transforms-and-conflict-rejection,
 * D-field-transforms).
 * An hlc-mode update writes its winning columns through the masked update, so it
 * lands on an existing row whatever that row's other columns require, and an
 * update of a missing row creates nothing.
 *
 * The pack writes a change's `_changelog` entry and fills a journal row's
 * `winner_seq` when the writing transaction commits, so every step here commits
 * the way a client's request does and the traces are read after the commit. Each
 * case builds its strict owner-only fixture table, then drops it with every
 * bookkeeping row it left. The table-shape property is the exception: each
 * combination runs in a transaction that is rolled back, so its traces are read
 * inside it and a queued change shows in `_change_pending`. Skips loudly (named
 * reason) when no DB is reachable.
 */

import { afterAll, describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import * as fc from 'fast-check'
import { DB_URL, connectOrSkip } from './support/pg'
import { inRolledBackTxn } from './support/transaction'

const FIXTURE_TABLE = '_mutation_unit_strict'
const SEED = { title: 'start', done: false, likes: 0, stock: 2 }
const STALE_HLC = '2020-01-01T00:00:00.000Z|0|00000000-0000-4000-8000-c10000000002'
const WINNING_HLC = '2024-01-01T00:00:00.000Z|0|00000000-0000-4000-8000-c10000000001'
const NEWER_THAN_WINNING_HLC = '2025-01-01T00:00:00.000Z|0|00000000-0000-4000-8000-c10000000003'
const NON_NUMERIC_INCREMENT = { title: { op: 'increment', by: 1 } }

const { db, reachable } = await connectOrSkip('rpc-mutation-unit')

afterAll(async () => {
  if (db !== null) {
    await db.end()
  }
})

// MARK: - Types

type TConn = Awaited<ReturnType<SQL['reserve']>>

type TConflictMode = 'arrival' | 'hlc'

type TColumns = Record<string, unknown>

/** The DDL of the fixture's owner and title columns. */
interface IFixtureColumns {
  owner: string
  title: string
}

interface IFixture {
  conflictMode: TConflictMode
  columns: IFixtureColumns
}

interface IVerdict {
  mutation_id: string
  verdict: 'applied' | 'rejected'
  reason?: string
  server_row?: TColumns | null
}

interface IBatchAbort {
  offender_mutation_id: string
  outcome: 'aborted'
  reason: string
}

type TPushResponse = { verdicts: IVerdict[] } | { batch: IBatchAbort }

interface IMutation {
  mutation_id: string
  table: string
  pk: string
  op: 'insert' | 'update'
  columns: TColumns
  precondition?: TColumns
  transforms?: TColumns
  hlc?: string
}

interface IUpdate {
  pk: string
  columns: TColumns
  transforms?: TColumns
  hlc?: string
}

interface IPushRequest {
  actorId: string
  atomic: boolean
  mutations: IMutation[]
}

/** Every trace a mutation on one fixture row can leave, read back as the table owner. */
interface IRowEffects {
  row: TColumns | null
  changelog: string[]
  journal: string[]
  hlc: TColumns | null
}

interface IScenario extends IFixture {
  build: (pk: string, actorId: string) => IMutation

  /** Seeds the row for another owner, so the actor's RLS hides it. */
  hidden?: boolean

  /** Per-column `_row_hlc` stamps written for the seeded row before the push. */
  stamps?: Record<string, string>

  /** Privilege statements run as the table owner before the push. */
  privileges?: string
}

interface IOutcome {
  verdict: IVerdict
  before: IRowEffects
  after: IRowEffects
  recorded: IVerdict | null
}

// MARK: - Fixture

/** The owner column has no default, so a synthesized insert tuple fails the owner-only WITH CHECK. */
const STRICT: IFixtureColumns = { owner: 'user_id uuid not null', title: 'title text' }

/** Column-level INSERT on every fixture column but `done`; a column revoke narrows nothing while the table-level grant stands. */
const WITHOUT_INSERT_ON_DONE = `
  revoke insert on public.${FIXTURE_TABLE} from authenticated;
  grant insert (id, user_id, title, likes, stock) on public.${FIXTURE_TABLE} to authenticated;
`

/**
 * A strict owner-only table, shaped like rpc-verdict's `_verdict_strict`, with the
 * conflict journal on so a column overwrite that survived would leave a journal
 * row.
 */
const provisionFixture = async (session: TConn, fixture: IFixture): Promise<void> => {
  await session.unsafe(`
    create table public.${FIXTURE_TABLE} (
      id uuid primary key,
      ${fixture.columns.owner},
      ${fixture.columns.title},
      done boolean not null default false,
      likes integer not null default 0,
      stock integer not null default 0 check (stock >= 0)
    );
    alter table public.${FIXTURE_TABLE} enable row level security;
    grant select, insert, update, delete on public.${FIXTURE_TABLE} to authenticated;
    create policy mu_all on public.${FIXTURE_TABLE} for all to authenticated
      using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
    create trigger kizunasync_track_change after insert or update on public.${FIXTURE_TABLE}
      for each row execute function kizunasync.track_change();
    create trigger kizunasync_track_delete after delete on public.${FIXTURE_TABLE}
      for each row execute function kizunasync.track_delete();
  `)
  await session`
    insert into kizunasync._config (table_name, sync_mode, bucket_column, conflict_mode, conflict_journal, min_schema_version, register_clients)
    values (${FIXTURE_TABLE}, 'read-write', 'user_id', ${fixture.conflictMode}, true, 1, false)`
}

/** Mutation ids a case pushed, so its cleanup can remove the verdicts they recorded. */
const pushedMutationIds = new Set<string>()

/** Removes the fixture table and every bookkeeping row a case left, whatever it asserted. */
const dropFixture = async (session: TConn, actorId: string | null): Promise<void> => {
  await session`rollback`.catch(() => undefined)
  await session.unsafe(`drop table if exists public.${FIXTURE_TABLE} cascade`)
  await session.unsafe('drop function if exists public._mutation_unit_boom()')
  await session`delete from kizunasync._changelog where table_name = ${FIXTURE_TABLE}`
  await session`delete from kizunasync._tombstones where table_name = ${FIXTURE_TABLE}`
  await session`delete from kizunasync._conflict_journal where table_name = ${FIXTURE_TABLE}`
  await session`delete from kizunasync._row_hlc where table_name = ${FIXTURE_TABLE}`
  await session`delete from kizunasync._config where table_name = ${FIXTURE_TABLE}`
  await session`delete from kizunasync._verdicts where mutation_id = any(${`{${[...pushedMutationIds].join(',')}}`}::uuid[])`
  pushedMutationIds.clear()

  if (actorId !== null) {
    await session`delete from auth.users where id = ${actorId}::uuid`
  }
}

/** One session: the committed fixture table, a fresh actor, then `body`, then the cleanup. */
async function inCommittedFixture<T>(fixture: IFixture, body: (session: TConn, actorId: string) => Promise<T>): Promise<T> {
  const pool = new SQL(DB_URL, { max: 1 })
  const session = await pool.reserve()
  let actorId: string | null = null

  try {
    await provisionFixture(session, fixture)
    const [actor] = await session`
      insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`

    actorId = actor.id as string

    return await body(session, actorId)
  } finally {
    await dropFixture(session, actorId)
    session.release()
    await pool.end()
  }
}

/** Inserts the SEED row owned by `ownerId` as the table owner, so the write bypasses RLS like a peer's committed change. */
const seedRow = async (session: TConn, ownerId: string): Promise<string> => {
  const pk = crypto.randomUUID()

  await session.unsafe(
    `insert into public.${FIXTURE_TABLE} (id, user_id, title, done, likes, stock) values ($1, $2, $3, $4, $5, $6)`,
    [pk, ownerId, SEED.title, SEED.done, SEED.likes, SEED.stock],
  )

  return pk
}

// MARK: - Helpers

const update = ({ pk, columns, transforms, hlc }: IUpdate): IMutation => ({
  mutation_id: crypto.randomUUID(),
  table: FIXTURE_TABLE,
  pk,
  op: 'update',
  columns,
  ...(transforms === undefined ? {} : { transforms }),
  ...(hlc === undefined ? {} : { hlc }),
})

/** Reads back every committed trace of `pk` as the table owner. */
const readEffects = async (session: TConn, pk: string): Promise<IRowEffects> => {
  const [row] = await session.unsafe(`select to_jsonb(t) as row from public.${FIXTURE_TABLE} t where t.id = $1`, [pk])
  const changelog = await session`
    select cl.seq::text as seq from kizunasync._changelog cl
     where cl.table_name = ${FIXTURE_TABLE} and cl.pk = ${pk}
     order by cl.seq`
  const journal = await session`
    select column_name from kizunasync._conflict_journal
     where table_name = ${FIXTURE_TABLE} and pk = ${pk}
     order by id`
  const [stamps] = await session`
    select column_hlc from kizunasync._row_hlc where table_name = ${FIXTURE_TABLE} and pk = ${pk}`

  return {
    row: (row?.row as TColumns | undefined) ?? null,
    changelog: changelog.map((entry: { seq: string }) => entry.seq),
    journal: journal.map((entry: { column_name: string }) => entry.column_name),
    hlc: (stamps?.column_hlc as TColumns | undefined) ?? null,
  }
}

const tombstoneCount = async (session: TConn, pk: string): Promise<number> => {
  const [row] = await session`
    select count(*)::int as n from kizunasync._tombstones where table_name = ${FIXTURE_TABLE} and pk = ${pk}`

  return Number(row?.n ?? 0)
}

const recordedVerdict = async (session: TConn, mutationId: string): Promise<IVerdict | null> => {
  const [entry] = await session`select verdict from kizunasync._verdicts where mutation_id = ${mutationId}::uuid`

  return (entry?.verdict as IVerdict | undefined) ?? null
}

/** Pushes the batch as the actor under a real JWT in its own transaction, which commits; the session is the table owner again afterwards. */
const pushAs = async (session: TConn, { actorId, atomic, mutations }: IPushRequest): Promise<TPushResponse> => {
  const claims = JSON.stringify({ sub: actorId, role: 'authenticated' })
  const batch = { atomic, mutations }

  for (const mutation of mutations) {
    pushedMutationIds.add(mutation.mutation_id)
  }
  await session`begin`
  await session`select set_config('request.jwt.claims', ${claims}, true)`
  await session`set local role authenticated`
  const [row] = await session`select kizunasync.push(${batch}::jsonb, null::uuid, 1) as resp`

  await session`commit`

  return row.resp as TPushResponse
}

const verdictsOf = (response: TPushResponse): IVerdict[] => {
  if (!('verdicts' in response)) {
    throw new Error(`rpc-mutation-unit: expected per-mutation verdicts, got ${JSON.stringify(response)}`)
  }
  return response.verdicts
}

/** Seeds one row, the actor's own unless `hidden`, pushes the mutation `build` makes for it alone, and captures its traces around the push. */
const runOnSeededRow = async (scenario: IScenario): Promise<IOutcome> =>
  inCommittedFixture(scenario, async (session, actorId) => {
    const pk = await seedRow(session, scenario.hidden === true ? crypto.randomUUID() : actorId)

    if (scenario.stamps !== undefined) {
      await session`
        insert into kizunasync._row_hlc (table_name, pk, column_hlc)
        values (${FIXTURE_TABLE}, ${pk}::uuid, ${scenario.stamps}::jsonb)`
    }
    if (scenario.privileges !== undefined) {
      await session.unsafe(scenario.privileges)
    }
    const before = await readEffects(session, pk)
    const mutation = scenario.build(pk, actorId)
    const [verdict] = verdictsOf(await pushAs(session, { actorId, atomic: false, mutations: [mutation] }))

    if (verdict === undefined) {
      throw new Error('rpc-mutation-unit: push returned no verdict')
    }
    return { verdict, before, after: await readEffects(session, pk), recorded: await recordedVerdict(session, mutation.mutation_id) }
  })

/** The rejection itself, the pre-mutation server_row, no surviving trace, and the ledger holding that verdict without its row copy. */
const expectRejectedWithoutEffect = (outcome: IOutcome, reason: string): void => {
  expect(outcome.verdict.verdict).toBe('rejected')
  expect(outcome.verdict.reason).toBe(reason)
  expect(outcome.verdict.server_row).toEqual(outcome.before.row)
  expect(outcome.after).toEqual(outcome.before)
  expect(outcome.recorded).toEqual({ ...outcome.verdict, server_row: null })
}

/** A refusal on a row the actor cannot see: no server_row, no surviving trace, and the ledger holding that verdict without its row copy. */
const expectHiddenRowDenied = (outcome: IOutcome): void => {
  expect(outcome.verdict.verdict).toBe('rejected')
  expect(outcome.verdict.reason).toBe('RLS_DENIED')
  expect(outcome.verdict.server_row ?? null).toBeNull()
  expect(outcome.after).toEqual(outcome.before)
  expect(outcome.recorded).toEqual({ ...outcome.verdict, server_row: null })
}

/** An applied hlc write: the column lands and its stamp advances to the push hlc. */
const expectHlcColumnApplied = (outcome: IOutcome): void => {
  expect(outcome.verdict.verdict).toBe('applied')
  expect(outcome.after.row?.done).toBe(true)
  expect(outcome.after.hlc).toEqual({ done: WINNING_HLC })
}

// MARK: - A rejected mutation leaves no effect

describe.skipIf(!reachable)('kizunasync.push rolls back every write of a rejected mutation', () => {
  test('hlc: a winning column with a failing transform is CONSTRAINT and the column and its stamp stay unchanged', async () => {
    const outcome = await runOnSeededRow({
      conflictMode: 'hlc',
      columns: STRICT,
      stamps: { done: STALE_HLC },
      build: (pk) => update({ pk, columns: { done: true }, transforms: NON_NUMERIC_INCREMENT, hlc: WINNING_HLC }),
    })

    expectRejectedWithoutEffect(outcome, 'CONSTRAINT')
    expect(outcome.after.row?.done).toBe(false)
    expect(outcome.after.hlc).toEqual({ done: STALE_HLC })
  })

  // The control for the case above: the same winning hlc update without the transform lands, so the rejection is what kept the column out.
  test('hlc: the same winning column without the transform applies and advances its stamp', async () => {
    const outcome = await runOnSeededRow({
      conflictMode: 'hlc',
      columns: STRICT,
      stamps: { done: STALE_HLC },
      build: (pk) => update({ pk, columns: { done: true }, hlc: WINNING_HLC }),
    })

    expectHlcColumnApplied(outcome)
  })

  test('hlc: an insert of a new pk that breaks check (stock >= 0) is CONSTRAINT and leaves no _row_hlc placeholder', async () => {
    const result = await inCommittedFixture({ conflictMode: 'hlc', columns: STRICT }, async (session, actorId) => {
      const pk = crypto.randomUUID()
      const insert: IMutation = { mutation_id: crypto.randomUUID(), table: FIXTURE_TABLE, pk, op: 'insert', columns: { title: 'new', user_id: actorId, stock: -1 }, hlc: WINNING_HLC }
      const [verdict] = verdictsOf(await pushAs(session, { actorId, atomic: false, mutations: [insert] }))

      return { verdict, effects: await readEffects(session, pk) }
    })

    expect(result.verdict?.verdict).toBe('rejected')
    expect(result.verdict?.reason).toBe('CONSTRAINT')
    expect(result.effects).toEqual({ row: null, changelog: [], journal: [], hlc: null })
  })
})

// MARK: - The hlc write path

describe.skipIf(!reachable)('kizunasync.push writes an hlc update through the masked update', () => {
  test('a SUPERSEDED hlc update carries the row as the actor renders it', async () => {
    const outcome = await runOnSeededRow({
      conflictMode: 'hlc',
      columns: STRICT,
      stamps: { done: NEWER_THAN_WINNING_HLC },
      build: (pk) => update({ pk, columns: { done: true }, hlc: WINNING_HLC }),
    })

    expectRejectedWithoutEffect(outcome, 'SUPERSEDED')
    expect(outcome.verdict.server_row).toMatchObject({ done: false, title: SEED.title })
  })

  // A hidden row's stamps never shape the answer: an older and a newer stamp both answer RLS_DENIED, so the verdict cannot tell them apart.
  for (const [label, stamp] of [['an older', STALE_HLC], ['a newer', NEWER_THAN_WINNING_HLC]] as const) {
    test(`an hlc update of a hidden row is RLS_DENIED with no row under ${label} stored stamp`, async () => {
      const outcome = await runOnSeededRow({
        conflictMode: 'hlc',
        columns: STRICT,
        hidden: true,
        stamps: { done: stamp },
        build: (pk) => update({ pk, columns: { done: true }, hlc: WINNING_HLC }),
      })

      expectHiddenRowDenied(outcome)
    })

    test(`an hlc insert over a hidden pk is RLS_DENIED with no row under ${label} stored stamp`, async () => {
      const outcome = await runOnSeededRow({
        conflictMode: 'hlc',
        columns: STRICT,
        hidden: true,
        stamps: { title: stamp, done: stamp, user_id: stamp },
        build: (pk, actorId) => ({ mutation_id: crypto.randomUUID(), table: FIXTURE_TABLE, pk, op: 'insert', columns: { title: 'claimed', done: true, user_id: actorId }, hlc: WINNING_HLC }),
      })

      expectHiddenRowDenied(outcome)
    })
  }

  test('an hlc insert still needs INSERT on its columns', async () => {
    const result = await inCommittedFixture({ conflictMode: 'hlc', columns: STRICT }, async (session, actorId) => {
      const pk = crypto.randomUUID()
      const insert: IMutation = { mutation_id: crypto.randomUUID(), table: FIXTURE_TABLE, pk, op: 'insert', columns: { title: 'new', done: true, user_id: actorId }, hlc: WINNING_HLC }

      await session.unsafe(WITHOUT_INSERT_ON_DONE)
      const [verdict] = verdictsOf(await pushAs(session, { actorId, atomic: false, mutations: [insert] }))

      return { verdict, effects: await readEffects(session, pk) }
    })

    expect(result.verdict?.verdict).toBe('rejected')
    expect(result.verdict?.reason).toBe('COLUMN_DENIED')
    expect(result.effects).toEqual({ row: null, changelog: [], journal: [], hlc: null })
  })
})

// MARK: - Applied and batched mutations

describe.skipIf(!reachable)('kizunasync.push keeps the applied and batch paths unchanged', () => {
  test('a column assign with a valid increment applies both and returns server_row', async () => {
    const outcome = await runOnSeededRow({
      conflictMode: 'arrival',
      columns: STRICT,
      build: (pk) => update({ pk, columns: { done: true }, transforms: { likes: { op: 'increment', by: 2 } } }),
    })

    expect(outcome.verdict.verdict).toBe('applied')
    expect(outcome.verdict.server_row).toMatchObject({ done: true, likes: 2 })
    expect(outcome.after.row).toMatchObject({ done: true, likes: 2 })
    expect(outcome.after.changelog.length).toBeGreaterThan(outcome.before.changelog.length)
    expect(outcome.after.journal).toEqual(['done'])
    expect(outcome.recorded).toEqual({ ...outcome.verdict, server_row: null })
  })

  test('an atomic batch holding such a mutation aborts with no trace of any member', async () => {
    const result = await inCommittedFixture({ conflictMode: 'arrival', columns: STRICT }, async (session, actorId) => {
      const pk = await seedRow(session, actorId)
      const siblingPk = crypto.randomUUID()
      const before = await readEffects(session, pk)
      const insert: IMutation = { mutation_id: crypto.randomUUID(), table: FIXTURE_TABLE, pk: siblingPk, op: 'insert', columns: { title: 'sibling', user_id: actorId } }
      const offender = update({ pk, columns: { done: true }, transforms: NON_NUMERIC_INCREMENT })
      const response = await pushAs(session, { actorId, atomic: true, mutations: [insert, offender] })

      return {
        response,
        offenderId: offender.mutation_id,
        before,
        after: await readEffects(session, pk),
        sibling: await readEffects(session, siblingPk),
        recorded: [await recordedVerdict(session, insert.mutation_id), await recordedVerdict(session, offender.mutation_id)],
      }
    })

    expect(result.response).toMatchObject({ batch: { offender_mutation_id: result.offenderId, outcome: 'aborted', reason: 'CONSTRAINT' } })
    expect(result.after).toEqual(result.before)
    expect(result.sibling).toEqual({ row: null, changelog: [], journal: [], hlc: null })
    expect(result.recorded).toEqual([null, null])
  })
})

// MARK: - Batch traces and planted faults

type TBatchKind = 'valid-column' | 'valid-increment' | 'check-increment' | 'non-numeric' | 'precondition'

interface IBatchMember {
  kind: TBatchKind
}

const batchMember = fc.constantFrom<TBatchKind>('valid-column', 'valid-increment', 'check-increment', 'non-numeric', 'precondition')

const buildBatchMember = (pk: string, kind: TBatchKind, mode: TConflictMode, index: number): IMutation => {
  const hlc = mode === 'hlc' ? `2024-06-01T00:00:00.00${index}Z|0|00000000-0000-4000-8000-c10000000001` : undefined

  if (kind === 'valid-column') {
    return update({ pk, columns: { title: `title-${index}` }, hlc })
  }
  if (kind === 'valid-increment') {
    return update({ pk, columns: { done: true }, transforms: { likes: { op: 'increment', by: 1 } }, hlc })
  }
  if (kind === 'check-increment') {
    return update({ pk, columns: { done: true }, transforms: { stock: { op: 'increment', by: -5 } }, hlc })
  }
  if (kind === 'non-numeric') {
    return update({ pk, columns: { done: true }, transforms: NON_NUMERIC_INCREMENT, hlc })
  }
  return { ...update({ pk, columns: { title: `miss-${index}` }, hlc }), precondition: { title: 'nope' } }
}

const comparableEffects = (effects: IRowEffects): IRowEffects => {
  const row = effects.row === null ? null : { ...effects.row }

  if (row !== null) {
    delete row.id
  }
  return {
    ...effects,
    changelog: effects.changelog.map(() => 'entry'),
    row,
  }
}

describe.skipIf(!reachable)('pushing a batch leaves what pushing only its applied members leaves', () => {
  test('pushing a batch leaves what pushing only its applied members leaves', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<TConflictMode>('arrival', 'hlc'),
        fc.array(batchMember, { minLength: 1, maxLength: 5 }),
        async (conflictMode, members) => {
          const result = await inCommittedFixture({ conflictMode, columns: STRICT }, async (session, actorId) => {
            const subject = await seedRow(session, actorId)
            const twin = await seedRow(session, actorId)
            const mutations = members.map((member, index) => buildBatchMember(subject, member, conflictMode, index))
            const before = await readEffects(session, subject)
            const response = await pushAs(session, { actorId, atomic: false, mutations })
            const verdicts = verdictsOf(response)
            const applied = mutations.filter((_, index) => verdicts[index]?.verdict === 'applied').map((mutation) => ({
              ...mutation,
              mutation_id: crypto.randomUUID(),
              pk: twin,
            }))

            if (applied.length > 0) {
              await pushAs(session, { actorId, atomic: false, mutations: applied })
            }
            const atomicPk = await seedRow(session, actorId)
            const atomicBefore = await readEffects(session, atomicPk)
            const atomicMutations = members.map((member, index) => buildBatchMember(atomicPk, member, conflictMode, index))
            const atomic = await pushAs(session, { actorId, atomic: true, mutations: atomicMutations })

            return {
              after: comparableEffects(await readEffects(session, subject)),
              atomic,
              atomicAfter: await readEffects(session, atomicPk),
              atomicBefore,
              before,
              twin: comparableEffects(await readEffects(session, twin)),
              verdicts,
            }
          })
          const refused = result.verdicts.some((verdict) => verdict.verdict === 'rejected')

          expect(result.after).toEqual(result.twin)

          if (refused) {
            expect(result.atomic).toMatchObject({ batch: { outcome: 'aborted' } })
            expect(result.atomicAfter).toEqual(result.atomicBefore)
          }
        },
      ),
      { examples: [['arrival', ['check-increment']]], numRuns: 30, seed: 441 },
    )
  })
})

type TFault =
  | 'none'
  | 'increment'
  | 'not-null'
  | 'check'
  | 'fk'
  | 'unique'
  | 'bad-int'
  | 'out-of-range'
  | 'too-long'
  | 'trigger'
  | 'identity'
  | 'text-increment'
  | 'check-increment'

const FAULTS: TFault[] = ['not-null', 'check', 'fk', 'unique', 'bad-int', 'out-of-range', 'too-long', 'trigger', 'identity', 'text-increment', 'check-increment']

interface IFaultRow {
  fault: TFault
  op: 'insert' | 'update'
}

const faultRow = fc.record({
  fault: fc.constantFrom<TFault>('none', 'increment', ...FAULTS),
  op: fc.constantFrom<'insert' | 'update'>('insert', 'update'),
}).map((row) => (
  row.fault === 'increment' || row.fault === 'text-increment' || row.fault === 'check-increment' ? { ...row, op: 'update' as const } : row
))

const isAppliedFault = (fault: TFault): boolean => fault === 'none' || fault === 'increment'

const faultHlc = (mode: TConflictMode, index: number): string | undefined =>
  mode === 'hlc' ? `2024-07-01T00:00:00.${String(index).padStart(3, '0')}Z|0|00000000-0000-4000-8000-c10000000001` : undefined

const faultMutation = (row: IFaultRow, pk: string, actorId: string, mode: TConflictMode, index: number, uniqueSeed: string): IMutation => {
  const hlc = faultHlc(mode, index)
  const base = { mutation_id: crypto.randomUUID(), table: FIXTURE_TABLE, pk, ...(hlc === undefined ? {} : { hlc }) }

  if (row.op === 'insert') {
    const columns: TColumns = { title: `ins-${index}`, user_id: actorId, stock: 1 }

    if (row.fault === 'not-null') {
      columns.title = null
    }
    if (row.fault === 'check') {
      columns.stock = -1
    }
    if (row.fault === 'fk') {
      columns.parent = crypto.randomUUID()
    }
    if (row.fault === 'unique') {
      columns.code = uniqueSeed
    }
    if (row.fault === 'bad-int') {
      columns.qty = 'nope'
    }
    if (row.fault === 'out-of-range') {
      columns.qty = '2147483648'
    }
    if (row.fault === 'too-long') {
      columns.label = 'toolong'
    }
    if (row.fault === 'trigger') {
      columns.title = 'boom'
    }
    if (row.fault === 'identity') {
      columns.ident = 7
    }
    return { ...base, op: 'insert', columns }
  }
  if (row.fault === 'none') {
    return { ...base, op: 'update', columns: { title: `upd-${index}` } }
  }
  if (row.fault === 'increment') {
    return { ...base, op: 'update', columns: {}, transforms: { likes: { op: 'increment', by: 2 } } }
  }
  if (row.fault === 'text-increment') {
    return { ...base, op: 'update', columns: { done: true }, transforms: { title: { op: 'increment', by: 1 } } }
  }
  if (row.fault === 'check-increment') {
    return { ...base, op: 'update', columns: { done: true }, transforms: { stock: { op: 'increment', by: -9 } } }
  }
  if (row.fault === 'not-null') {
    return { ...base, op: 'update', columns: { title: null } }
  }
  if (row.fault === 'check') {
    return { ...base, op: 'update', columns: { stock: -1 } }
  }
  if (row.fault === 'fk') {
    return { ...base, op: 'update', columns: { parent: crypto.randomUUID() } }
  }
  if (row.fault === 'unique') {
    return { ...base, op: 'update', columns: { code: uniqueSeed } }
  }
  if (row.fault === 'bad-int') {
    return { ...base, op: 'update', columns: { qty: 'nope' } }
  }
  if (row.fault === 'out-of-range') {
    return { ...base, op: 'update', columns: { qty: 2147483648 } }
  }
  if (row.fault === 'too-long') {
    return { ...base, op: 'update', columns: { label: 'toolong' } }
  }
  if (row.fault === 'trigger') {
    return { ...base, op: 'update', columns: { title: 'boom' } }
  }
  return { ...base, op: 'update', columns: { ident: 3 } }
}

const expectedAppliedRow = (row: IFaultRow, before: TColumns | null, pk: string, actorId: string, index: number): TColumns => {
  if (row.op === 'insert') {
    return {
      code: null,
      done: false,
      id: pk,
      label: null,
      likes: 0,
      parent: null,
      qty: null,
      stock: 1,
      title: `ins-${index}`,
      user_id: actorId,
    }
  }
  const next = { ...(before ?? {}) }

  if (row.fault === 'increment') {
    next.likes = Number(next.likes) + 2

    return next
  }
  next.title = `upd-${index}`

  return next
}

describe.skipIf(!reachable)('a refused mutation leaves no trace and never stops its siblings', () => {
  test('a refused mutation leaves no trace and never stops its siblings', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<TConflictMode>('arrival', 'hlc'),
        fc.array(faultRow, { minLength: 1, maxLength: 10 }),
        async (conflictMode, rows) => {
          await inCommittedFixture({ conflictMode, columns: STRICT }, async (session, actorId) => {
            await session.unsafe(`
              alter table public.${FIXTURE_TABLE} alter column title set not null;
              alter table public.${FIXTURE_TABLE} add column if not exists code text unique;
              alter table public.${FIXTURE_TABLE} add column if not exists parent uuid references public.${FIXTURE_TABLE}(id);
              alter table public.${FIXTURE_TABLE} add column if not exists qty integer;
              alter table public.${FIXTURE_TABLE} add column if not exists label varchar(4);
              alter table public.${FIXTURE_TABLE} add column if not exists ident integer generated always as identity;
              create or replace function public._mutation_unit_boom() returns trigger language plpgsql as $$
              begin
                if new.title = 'boom' then
                  raise exception 'boom';
                end if;
                return new;
              end $$;
              drop trigger if exists mutation_unit_boom on public.${FIXTURE_TABLE};
              create trigger mutation_unit_boom before insert or update on public.${FIXTURE_TABLE}
                for each row execute function public._mutation_unit_boom();
            `)
            const uniqueSeed = `u-${actorId.slice(0, 8)}`
            const holder = await seedRow(session, actorId)

            await session.unsafe(`update public.${FIXTURE_TABLE} set code = $1 where id = $2`, [uniqueSeed, holder])
            const prepared = []

            for (const [index, row] of rows.entries()) {
              const pk = row.op === 'update' ? await seedRow(session, actorId) : crypto.randomUUID()
              const before = await readEffects(session, pk)
              const tombstones = await tombstoneCount(session, pk)
              const mutation = faultMutation(row, pk, actorId, conflictMode, index, uniqueSeed)

              prepared.push({ before, mutation, pk, row, tombstones })
            }
            const response = await pushAs(session, { actorId, atomic: false, mutations: prepared.map((entry) => entry.mutation) })
            const verdicts = verdictsOf(response)

            expect(verdicts).toHaveLength(prepared.length)

            for (const [index, entry] of prepared.entries()) {
              const verdict = verdicts[index]
              const after = await readEffects(session, entry.pk)

              if (isAppliedFault(entry.row.fault)) {
                const expected = expectedAppliedRow(entry.row, entry.before.row, entry.pk, actorId, index)
                const got = after.row === null ? null : { ...after.row }

                expect(verdict?.verdict).toBe('applied')

                if (got !== null && entry.row.op === 'insert') {
                  delete got.ident
                }
                expect(got).toEqual(expected)
              } else {
                expect(verdict?.verdict).toBe('rejected')
                expect(verdict?.reason).toBe('CONSTRAINT')
                expect(verdict?.server_row ?? null).toEqual(entry.before.row)
                expect(after.row).toEqual(entry.before.row)
                expect(after.changelog).toEqual(entry.before.changelog)
                expect(after.journal).toEqual(entry.before.journal)
                expect(after.hlc).toEqual(entry.before.hlc)
                expect(await tombstoneCount(session, entry.pk)).toBe(entry.tombstones)
              }
            }
          })
        },
      ),
      {
        examples: [
          ['arrival', [
            { fault: 'check', op: 'update' },
            { fault: 'none', op: 'update' },
            { fault: 'trigger', op: 'insert' },
            { fault: 'increment', op: 'update' },
            { fault: 'not-null', op: 'update' },
          ]],
          ['hlc', [
            { fault: 'check', op: 'update' },
            { fault: 'none', op: 'update' },
            { fault: 'trigger', op: 'insert' },
            { fault: 'increment', op: 'update' },
            { fault: 'not-null', op: 'update' },
          ]],
          ['arrival', [
            { fault: 'check-increment', op: 'update' },
            { fault: 'none', op: 'update' },
            { fault: 'text-increment', op: 'update' },
          ]],
          ['hlc', [
            { fault: 'check-increment', op: 'update' },
            { fault: 'none', op: 'update' },
            { fault: 'text-increment', op: 'update' },
          ]],
        ],
        numRuns: 60,
        seed: 442,
      },
    )
  })
})

type TUnnamed = 'nullable' | 'not-null-default' | 'not-null' | 'check'

describe.skipIf(!reachable)('an update behaves as an update on every table shape, in both conflict modes', () => {
  test('an update behaves as an update on every table shape, in both conflict modes', async () => {
    const unnamed: TUnnamed[] = ['nullable', 'not-null-default', 'not-null', 'check']
    const flags = [false, true]

    for (const shape of unnamed) {
      for (const insertPolicy of flags) {
        for (const insertGrant of flags) {
          for (const exists of flags) {
            const outcomes = []

            for (const conflictMode of ['arrival', 'hlc'] as const) {
              const outcome = await inRolledBackTxn(db!, async (tx) => {
                const extra =
                  shape === 'nullable' ? 'note text'
                    : shape === 'not-null-default' ? "note text not null default 'kept'"
                      : shape === 'not-null' ? 'note text not null'
                        : 'note text check (note is not null)'

                await tx.unsafe(`
                  create table public.${FIXTURE_TABLE} (
                    id uuid primary key,
                    user_id uuid not null default auth.uid(),
                    title text,
                    done boolean not null default false,
                    likes integer not null default 0,
                    stock integer not null default 0 check (stock >= 0),
                    ${extra}
                  );
                  alter table public.${FIXTURE_TABLE} enable row level security;
                  grant select, insert, update, delete on public.${FIXTURE_TABLE} to authenticated;
                  create policy mu_select on public.${FIXTURE_TABLE} for select to authenticated using (user_id = (select auth.uid()));
                  create policy mu_update on public.${FIXTURE_TABLE} for update to authenticated
                    using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
                  create policy mu_delete on public.${FIXTURE_TABLE} for delete to authenticated using (user_id = (select auth.uid()));
                `)

                if (insertPolicy) {
                  await tx.unsafe(`create policy mu_insert on public.${FIXTURE_TABLE} for insert to authenticated with check (user_id = (select auth.uid()))`)
                } else {
                  await tx.unsafe(`create policy mu_insert on public.${FIXTURE_TABLE} for insert to authenticated with check (false)`)
                }
                if (!insertGrant) {
                  await tx.unsafe(`
                    revoke insert on public.${FIXTURE_TABLE} from authenticated;
                    grant insert (id, user_id, note, done, likes, stock) on public.${FIXTURE_TABLE} to authenticated;
                  `)
                }
                await tx.unsafe(`
                  create trigger kizunasync_track_change after insert or update on public.${FIXTURE_TABLE}
                    for each row execute function kizunasync.track_change();
                  create trigger kizunasync_track_delete after delete on public.${FIXTURE_TABLE}
                    for each row execute function kizunasync.track_delete();
                `)
                await tx`
                  insert into kizunasync._config (table_name, sync_mode, bucket_column, conflict_mode, conflict_journal, min_schema_version, register_clients)
                  values (${FIXTURE_TABLE}, 'read-write', 'user_id', ${conflictMode}, true, 1, false)`
                const [actor] = await tx`insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`
                const pk = crypto.randomUUID()

                if (exists) {
                  await tx.unsafe(
                    `insert into public.${FIXTURE_TABLE} (id, user_id, title, note, done, likes, stock) values ($1, $2, 'start', 'kept', false, 0, 2)`,
                    [pk, actor.id],
                  )
                }
                const claims = JSON.stringify({ sub: actor.id, role: 'authenticated' })
                const mutation = {
                  mutation_id: crypto.randomUUID(),
                  table: FIXTURE_TABLE,
                  pk,
                  op: 'update',
                  columns: { title: 'changed' },
                  ...(conflictMode === 'hlc' ? { hlc: WINNING_HLC } : {}),
                }

                await tx`select set_config('request.jwt.claims', ${claims}, true)`
                await tx`set local role authenticated`
                const [pushed] = await tx`select kizunasync.push(${{ atomic: false, mutations: [mutation] }}::jsonb, null::uuid, 1) as resp`

                await tx`reset role`
                const rows = await tx.unsafe(`select title, note, done, likes, stock from public.${FIXTURE_TABLE}`)
                const [stamp] = await tx`select column_hlc from kizunasync._row_hlc where table_name = ${FIXTURE_TABLE} and pk = ${pk}`
                const [changelog] = await tx`select count(*)::int as n from kizunasync._changelog where table_name = ${FIXTURE_TABLE} and pk = ${pk}`
                const [pending] = await tx`select count(*)::int as n from kizunasync._change_pending where table_name = ${FIXTURE_TABLE} and pk = ${pk}`
                const [journal] = await tx`select count(*)::int as n from kizunasync._conflict_journal where table_name = ${FIXTURE_TABLE} and pk = ${pk}`

                return {
                  changelog: Number(changelog?.n ?? 0),
                  journal: Number(journal?.n ?? 0),
                  pending: Number(pending?.n ?? 0),
                  rows,
                  stamp: (stamp?.column_hlc as TColumns | undefined) ?? null,
                  verdict: (pushed.resp as { verdicts: IVerdict[] }).verdicts[0],
                }
              })

              outcomes.push(outcome)
            }
            const [arrival, hlc] = outcomes

            expect(arrival?.verdict?.verdict).toBe(hlc?.verdict?.verdict)
            expect(arrival?.verdict?.reason).toBe(hlc?.verdict?.reason)
            expect(arrival?.rows).toEqual(hlc?.rows)

            if (exists) {
              expect(arrival?.verdict?.verdict).toBe('applied')
              expect(arrival?.rows).toEqual([{ title: 'changed', note: 'kept', done: false, likes: 0, stock: 2 }])
              expect(hlc?.stamp).toEqual({ title: WINNING_HLC })
            } else {
              expect(arrival?.verdict?.verdict).toBe('rejected')
              expect(arrival?.verdict?.reason).toBe('RLS_DENIED')
              expect(arrival?.rows).toEqual([])
              expect(arrival?.verdict?.server_row ?? null).toBe(null)
              expect(hlc?.verdict?.server_row ?? null).toBe(null)
              expect(arrival?.stamp).toBe(null)
              expect(hlc?.stamp).toBe(null)
              expect(arrival?.changelog).toBe(0)
              expect(hlc?.changelog).toBe(0)
              expect(arrival?.pending).toBe(0)
              expect(hlc?.pending).toBe(0)
              expect(arrival?.journal).toBe(0)
              expect(hlc?.journal).toBe(0)
            }
          }
        }
      }
    }
  })
})
