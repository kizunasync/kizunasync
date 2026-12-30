/**
 * The push guard's batch-shape check against real Postgres. A mutation the
 * decision layer could not read (an id that is no uuid, an op outside the three,
 * transforms off an update or outside the closed menu, an hlc table's write with
 * no hlc) refuses the whole batch with SQLSTATE 22023 before any mutation runs,
 * rather than failing the push halfway through it. The apply primitives count
 * rows right after each statement, so an `arrayRemove` with nothing to remove
 * reports no row. Every case rolls back. Skips loudly when no DB is reachable.
 */

import { describe, expect, test } from 'bun:test'
import type { SQL } from 'bun'
import * as fc from 'fast-check'
import { connectOrSkip } from './support/pg'
import { actAs, closeAfterAll, inRolledBackTxn, sqlstateOf, type IVerdict } from './support/transaction'
import { captureTriggersSql } from './support/triggers'

const INVALID_PARAMETER_VALUE = '22023'
const PUSH_HLC = '2026-01-01T00:00:00.000Z|0|00000000-0000-4000-8000-c10000000001'

const { db, reachable } = await connectOrSkip('rpc-push-guard')

closeAfterAll(db)

// MARK: - Types

type TColumns = Record<string, unknown>

interface IFixture {
  actor: string
  todo: string
}

/** The push either answered or raised; a raise keeps its SQLSTATE and message. */
type TOutcome = { raised: false; verdicts: IVerdict[] } | { raised: true; sqlstate: string | null; message: string }

interface IMalformedCase {
  name: string
  mutation: (fx: IFixture) => TColumns
  problem: string
}

// MARK: - Helpers

const mutation = (fx: IFixture, fields: TColumns): TColumns => ({
  mutation_id: crypto.randomUUID(),
  table: 'todos',
  pk: fx.todo,
  op: 'update',
  columns: {},
  ...fields,
})

/**
 * Pushes the batch `build` returns as a fresh actor who owns one todo, inside a
 * rolled-back transaction; `prepare` runs first as the table owner and may
 * point the fixture at another todo.
 */
async function attempt(build: (fx: IFixture) => TColumns[], prepare?: (tx: SQL, fx: IFixture) => Promise<void>): Promise<TOutcome> {
  return inRolledBackTxn(db!, async (tx) => {
    const [actor] = await tx`insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`
    const [todo] = await tx`
      insert into public.todos (id, user_id, title, labels) values (gen_random_uuid(), ${actor.id}, 'guarded', '{a,b}') returning id`
    const fx: IFixture = { actor: actor.id as string, todo: todo.id as string }

    await prepare?.(tx, fx)
    await actAs(tx, fx.actor)
    const batch = { atomic: false, mutations: build(fx) }

    try {
      const [row] = await tx`select kizunasync.push(${batch}::jsonb, null::uuid, 1) as resp`

      return { raised: false, verdicts: (row.resp as { verdicts: IVerdict[] }).verdicts }
    } catch (error) {
      return { raised: true, sqlstate: sqlstateOf(error), message: error instanceof Error ? error.message : String(error) }
    }
  })
}

const toHlcTable = async (tx: SQL): Promise<void> => {
  await tx`update kizunasync._config set conflict_mode = 'hlc' where table_name = 'todos'`
}

function expectRefused(outcome: TOutcome, problem: string): void {
  expect(outcome.raised).toBe(true)

  if (outcome.raised) {
    expect(outcome.sqlstate).toBe(INVALID_PARAMETER_VALUE)
    expect(outcome.message).toContain('mutation 2')
    expect(outcome.message).toContain(problem)
  }
}

function expectAnswered(outcome: TOutcome): IVerdict[] {
  if (outcome.raised) {
    throw new Error(`rpc-push-guard: expected verdicts, the push raised ${outcome.sqlstate}: ${outcome.message}`)
  }
  return outcome.verdicts
}

// MARK: - Batch shape

const MALFORMED: IMalformedCase[] = [
  { name: 'a mutation that is not an object', mutation: () => ['todos'] as unknown as TColumns, problem: 'is not an object' },
  { name: 'a mutation_id that is not a uuid', mutation: (fx) => mutation(fx, { mutation_id: 'not-a-uuid' }), problem: 'mutation_id' },
  { name: 'a mutation with no mutation_id', mutation: (fx) => ({ table: 'todos', pk: fx.todo, op: 'update', columns: {} }), problem: 'mutation_id' },
  { name: 'an op outside insert, update, and delete', mutation: (fx) => mutation(fx, { op: 'upsert' }), problem: 'op' },
  { name: 'a table that is not a string', mutation: (fx) => mutation(fx, { table: 42 }), problem: 'table' },
  { name: 'a pk that is not a string', mutation: (fx) => mutation(fx, { pk: 42 }), problem: 'pk' },
  { name: 'an empty pk', mutation: (fx) => mutation(fx, { pk: '' }), problem: 'pk' },
  {
    name: 'transforms on an insert',
    mutation: (fx) => mutation(fx, { op: 'insert', pk: crypto.randomUUID(), columns: { user_id: fx.actor, title: 'new' }, transforms: { likes: { op: 'increment', by: 1 } } }),
    problem: 'transforms',
  },
  { name: 'transforms on a delete', mutation: (fx) => mutation(fx, { op: 'delete', transforms: { likes: { op: 'increment', by: 1 } } }), problem: 'transforms' },
  { name: 'transforms that are not an object', mutation: (fx) => mutation(fx, { transforms: [] }), problem: 'transforms' },
  { name: 'a transform spec that is not an object', mutation: (fx) => mutation(fx, { transforms: { likes: 5 } }), problem: '"likes"' },
  { name: 'a transform op outside the menu', mutation: (fx) => mutation(fx, { transforms: { likes: { op: 'multiply', by: 2 } } }), problem: '"likes"' },
  { name: 'an increment whose by is not numeric', mutation: (fx) => mutation(fx, { transforms: { likes: { op: 'increment', by: 'lots' } } }), problem: '"likes"' },
  { name: 'an increment with no by', mutation: (fx) => mutation(fx, { transforms: { likes: { op: 'increment' } } }), problem: '"likes"' },
  { name: 'an arrayUnion with an empty values array', mutation: (fx) => mutation(fx, { transforms: { labels: { op: 'arrayUnion', values: [] } } }), problem: '"labels"' },
  { name: 'an arrayRemove with an empty values array', mutation: (fx) => mutation(fx, { transforms: { labels: { op: 'arrayRemove', values: [] } } }), problem: '"labels"' },
  { name: 'an arrayRemove whose values is not an array', mutation: (fx) => mutation(fx, { transforms: { labels: { op: 'arrayRemove', values: 'a' } } }), problem: '"labels"' },
]

describe.skipIf(!reachable)('the push guard refuses a malformed batch with 22023 before any mutation runs', () => {
  for (const entry of MALFORMED) {
    test(`${entry.name} refuses the whole batch`, async () => {
      const outcome = await attempt((fx) => [mutation(fx, { columns: { done: true } }), entry.mutation(fx)])

      expectRefused(outcome, entry.problem)
    })
  }

  test('a well-formed batch with every transform shape passes the guard and applies', async () => {
    const verdicts = expectAnswered(
      await attempt((fx) => [
        mutation(fx, { columns: { done: true }, transforms: { likes: { op: 'increment', by: 2 } } }),
        mutation(fx, { transforms: { likes: { op: 'increment', by: '3' }, version: { op: 'increment', by: -1 } } }),
        mutation(fx, { transforms: { labels: { op: 'arrayUnion', values: ['c'] } } }),
        mutation(fx, { transforms: { labels: { op: 'arrayRemove', values: ['a'] } } }),
        mutation(fx, { op: 'insert', pk: crypto.randomUUID(), columns: { user_id: fx.actor, title: 'new' }, transforms: {} }),
        mutation(fx, { op: 'delete', pk: crypto.randomUUID(), transforms: null }),
      ]),
    )

    expect(verdicts.map((verdict) => verdict.verdict)).toEqual(['applied', 'applied', 'applied', 'applied', 'applied', 'rejected'])
    expect(verdicts[5]?.reason).toBe('RLS_DENIED')
  })
})

describe.skipIf(!reachable)('the push guard requires an hlc on every write to an hlc table', () => {
  test('an update with no hlc refuses the whole batch', async () => {
    const outcome = await attempt((fx) => [mutation(fx, { columns: { done: true }, hlc: PUSH_HLC }), mutation(fx, { columns: { title: 'late' } })], toHlcTable)

    expectRefused(outcome, 'hlc')
  })

  test('a delete with a null hlc refuses the whole batch', async () => {
    const outcome = await attempt((fx) => [mutation(fx, { columns: { done: true }, hlc: PUSH_HLC }), mutation(fx, { op: 'delete', hlc: null })], toHlcTable)

    expectRefused(outcome, 'hlc')
  })

  test('the same writes carrying an hlc pass the guard and apply', async () => {
    const verdicts = expectAnswered(
      await attempt((fx) => [mutation(fx, { columns: { title: 'stamped' }, hlc: PUSH_HLC }), mutation(fx, { op: 'delete', hlc: PUSH_HLC })], toHlcTable),
    )

    expect(verdicts.map((verdict) => verdict.verdict)).toEqual(['applied', 'applied'])
  })

  test('an arrival table takes a write with no hlc', async () => {
    const verdicts = expectAnswered(await attempt((fx) => [mutation(fx, { columns: { title: 'arrival' } })]))

    expect(verdicts.map((verdict) => verdict.verdict)).toEqual(['applied'])
  })
})

const HLC_GRAMMAR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\|\d{1,18}\|.+$/
const HONEST_LATER = '2026-06-01T00:00:00.000Z|0|honest-node'

const STAMPS = [
  '2020-01-01T00:00:00.000Z|0|n',
  '2020-01-01T00:00:00.000Z|1|n',
  `2020-01-01T00:00:00.000Z|${'9'.repeat(18)}|n`,
  '2020-01-01T00:00:00.000Z|0|n|pipe',
  '2020-01-01T00:00:00.000Z||n',
  '2020-01-01T00:00:00.000Z|abc|n',
  '2020-01-01T00:00:00.000Z|-1|n',
  `2020-01-01T00:00:00.000Z|${'9'.repeat(19)}|n`,
  `2020-01-01T00:00:00.000Z|${'9'.repeat(20)}|n`,
  '2020-01-01T00:00:00.000Z|0',
  '2020-01-01T00:00:00.000Z|0|',
  '2020-01-01T00:00:00Z|0|n',
  '2020-01-01T00:00:00.000+00:00|0|n',
  '',
]

describe.skipIf(!reachable)('an hlc table accepts only stamps a later write can be compared with', () => {
  test('an hlc table accepts only stamps a later write can be compared with', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...STAMPS), async (stamp) => {
        const outcome = await inRolledBackTxn(db!, async (tx) => {
          await toHlcTable(tx)
          const [actor] = await tx`insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`
          const [todo] = await tx`
            insert into public.todos (id, user_id, title, labels) values (gen_random_uuid(), ${actor.id}, 'guarded', '{a,b}') returning id`
          const fx: IFixture = { actor: actor.id as string, todo: todo.id as string }

          await actAs(tx, fx.actor)
          const firstBatch = {
            atomic: false,
            mutations: [mutation(fx, { columns: { done: true }, hlc: PUSH_HLC }), mutation(fx, { columns: { title: 'generated' }, hlc: stamp })],
          }

          try {
            const [row] = await tx`select kizunasync.push(${firstBatch}::jsonb, null::uuid, 1) as resp`
            const laterBatch = {
              atomic: false,
              mutations: [mutation(fx, { columns: { title: 'honest' }, hlc: HONEST_LATER })],
            }
            const [later] = await tx`select kizunasync.push(${laterBatch}::jsonb, null::uuid, 1) as resp`

            return {
              first: { raised: false as const, verdicts: (row.resp as { verdicts: IVerdict[] }).verdicts },
              later: (later.resp as { verdicts: IVerdict[] }).verdicts,
            }
          } catch (error) {
            return {
              first: { raised: true as const, sqlstate: sqlstateOf(error), message: error instanceof Error ? error.message : String(error) },
              later: null,
            }
          }
        })
        const accepted = HLC_GRAMMAR.test(stamp)

        if (!accepted) {
          expectRefused(outcome.first, 'hlc is not <rfc3339 milliseconds>|<counter>|<node>')

          return
        }
        expect(outcome.first.raised).toBe(false)
        expect(outcome.later?.map((verdict) => verdict.verdict)).toEqual(['applied'])
      }),
      {
        examples: STAMPS.map((stamp) => [stamp]),
        numRuns: 40,
        seed: 433,
      },
    )
  })
})

// MARK: - Row counts

describe.skipIf(!reachable)('the apply primitives count rows right after each statement', () => {
  test('an arrayRemove with no values reports no row, rather than the count of its column-type lookup', async () => {
    const affected = await inRolledBackTxn(db!, async (tx) => {
      await tx`select set_config('kizunasync.rpc', '1', true)`
      const [row] = await tx`select kizunasync._apply_array_remove('todos', gen_random_uuid()::text, 'labels', '[]'::jsonb) as n`

      return row.n as number
    })

    expect(affected).toBe(0)
  })

  // The demo lets any visitor edit an anonymous visitor's todo and a todo keeps its owner, so the batch targets a todo a registered user owns.
  test('an arrayRemove on a todo the caller may not update is RLS_DENIED', async () => {
    const outcome = await attempt(
      (fx) => [mutation(fx, { columns: { done: true } }), mutation(fx, { transforms: { labels: { op: 'arrayRemove', values: ['a'] } } })],
      async (tx, fx) => {
        const [owner] = await tx`insert into auth.users (id, is_anonymous) values (gen_random_uuid(), false) returning id`
        const [todo] = await tx`
          insert into public.todos (id, user_id, title, labels) values (gen_random_uuid(), ${owner.id}, 'guarded', '{a,b}') returning id`

        fx.todo = todo.id as string
      },
    )
    const verdicts = expectAnswered(outcome)

    expect(verdicts.map((verdict) => verdict.reason)).toEqual(['RLS_DENIED', 'RLS_DENIED'])
  })
})

// MARK: - Row key length

const KEY_TABLE = '_guard_long_key'

/** A key of `bytes` bytes of UTF-8 that no index compression shortens. */
function buildKey(bytes: number): string {
  let key = ''

  while (key.length < bytes) {
    key += crypto.randomUUID()
  }
  return key.slice(0, bytes)
}

/** Pushes one insert keyed `pk` into a table keyed by one text column, inside a rolled-back transaction. */
async function insertKeyed(pk: string): Promise<TOutcome> {
  return inRolledBackTxn(db!, async (tx) => {
    await tx.unsafe(`
      create table public.${KEY_TABLE} (id text primary key, title text);
      alter table public.${KEY_TABLE} enable row level security;
      grant select, insert, update, delete on public.${KEY_TABLE} to authenticated;
      create policy guard_key_all on public.${KEY_TABLE} for all to authenticated using (true) with check (true);
      ${captureTriggersSql(KEY_TABLE)}
    `)
    await tx`
      insert into kizunasync._config (table_name, sync_mode, bucket_column, min_schema_version, register_clients)
      values (${KEY_TABLE}, 'read-write', null, 1, false)`
    const [actor] = await tx`insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`
    const batch = { atomic: false, mutations: [{ mutation_id: crypto.randomUUID(), table: KEY_TABLE, pk, op: 'insert', columns: { title: 'keyed' } }] }

    await actAs(tx, actor.id as string)

    try {
      const [row] = await tx`select kizunasync.push(${batch}::jsonb, null::uuid, 1) as resp`

      return { raised: false, verdicts: (row.resp as { verdicts: IVerdict[] }).verdicts }
    } catch (error) {
      return { raised: true, sqlstate: sqlstateOf(error), message: error instanceof Error ? error.message : String(error) }
    }
  })
}

describe.skipIf(!reachable)('the push guard limits a row key to 2600 bytes', () => {
  const accepted: [string, string][] = [
    ['2600 ASCII bytes', buildKey(2600)],
    ['2600 bytes in 1300 two-byte characters', 'é'.repeat(1300)],
  ]
  const refused: [string, string][] = [
    ['2601 ASCII bytes', buildKey(2601)],
    ['2601 bytes in 1301 characters', `${'é'.repeat(1300)}a`],
  ]

  for (const [name, pk] of accepted) {
    test(`a key of ${name} is applied`, async () => {
      const outcome = await insertKeyed(pk)

      expect(outcome).toEqual({ raised: false, verdicts: [expect.objectContaining({ verdict: 'applied' })] })
    })
  }
  for (const [name, pk] of refused) {
    test(`a key of ${name} refuses the batch`, async () => {
      const outcome = await insertKeyed(pk)

      expect(outcome).toEqual({
        raised: true,
        sqlstate: INVALID_PARAMETER_VALUE,
        message: expect.stringContaining('mutation 1 of the batch is malformed: pk is longer than 2600 bytes'),
      })
    })
  }
})
