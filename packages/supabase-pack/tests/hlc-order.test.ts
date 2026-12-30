/**
 * Server HLC comparison against real Postgres. `_compare_hlc` is the tuple
 * order (instant, counter as a number, node bytes), so the greatest stamp
 * wins whatever order the writes arrive in. Every case rolls back. Skips
 * loudly when no DB is reachable.
 */

import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { connectOrSkip } from './support/pg'
import { actAs, closeAfterAll, inRolledBackTxn } from './support/transaction'

const { db, reachable } = await connectOrSkip('hlc-order')

closeAfterAll(db)

const INSTANTS = ['2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.001Z', '2020-01-01T00:00:00.002Z'] as const
const COUNTERS = ['0', '9', '10', '99', '100', '2147483648', '9223372036854775807'] as const
const NODES = ['a', 'B', 'b', 'client-1', 'client-10'] as const

interface IStamp {
  counter: string
  iso: string
  node: string
  wire: string
}

const stampOf = ({ counter, iso, node }: { counter: string; iso: string; node: string }): IStamp => ({
  counter,
  iso,
  node,
  wire: `${iso}|${counter}|${node}`,
})

const compareStamp = (left: IStamp, right: IStamp): number => {
  const leftMs = Date.parse(left.iso)
  const rightMs = Date.parse(right.iso)

  if (leftMs !== rightMs) {
    return leftMs < rightMs ? -1 : 1
  }
  const leftCounter = BigInt(left.counter)
  const rightCounter = BigInt(right.counter)

  if (leftCounter !== rightCounter) {
    return leftCounter < rightCounter ? -1 : 1
  }
  return Buffer.compare(Buffer.from(left.node), Buffer.from(right.node))
}

const stampArb = fc.record({
  counter: fc.constantFrom(...COUNTERS),
  iso: fc.constantFrom(...INSTANTS),
  node: fc.constantFrom(...NODES),
}).map(stampOf)

describe.skipIf(!reachable)('the server orders stamps as (instant, counter, node) and the greatest one wins in any arrival order', () => {
  test('the server orders stamps as (instant, counter, node) and the greatest one wins in any arrival order', async () => {
    const [stamps] = await fc.sample(fc.uniqueArray(stampArb, { minLength: 40, maxLength: 40, selector: (stamp) => stamp.wire }), { numRuns: 1, seed: 421 })

    if (stamps === undefined || stamps.length !== 40) {
      throw new Error('hlc-order: expected 40 distinct stamps')
    }
    const pairs = stamps.flatMap((left) => stamps.map((right) => ({ left, right })))

    expect(pairs).toHaveLength(1600)

    const compared = await inRolledBackTxn(db!, async (tx) => {
      const left = `{${pairs.map((pair) => `"${pair.left.wire}"`).join(',')}}`
      const right = `{${pairs.map((pair) => `"${pair.right.wire}"`).join(',')}}`
      const rows = await tx`
        select kizunasync._compare_hlc(pair.a, pair.b) as cmp
          from unnest(${left}::text[], ${right}::text[]) as pair(a, b)`

      return rows.map((row: { cmp: number }) => Number(row.cmp))
    })

    expect(compared).toEqual(pairs.map((pair) => compareStamp(pair.left, pair.right)))

    const pushable = stamps.filter((stamp) => stamp.counter.length <= 18)

    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray(pushable, { minLength: 6, maxLength: 6 }).chain((chosen) =>
          fc.shuffledSubarray(chosen, { minLength: 6, maxLength: 6 }).map((second) => ({ chosen, second })),
        ),
        async ({ chosen, second }) => {
          const pushWinner = chosen.reduce((best, stamp) => (compareStamp(stamp, best) > 0 ? stamp : best))
          const pushOrders = [chosen, second]

          for (const order of pushOrders) {
            const stored = await inRolledBackTxn(db!, async (tx) => {
              await tx`update kizunasync._config set conflict_mode = 'hlc' where table_name = 'todos'`
              const [actor] = await tx`insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`
              const [todo] = await tx`
                insert into public.todos (id, user_id, title, done)
                values (gen_random_uuid(), ${actor.id}, 'original', false)
                returning id`

              for (const stamp of order) {
                await actAs(tx, actor.id as string)
                const batch = {
                  atomic: false,
                  mutations: [{ mutation_id: crypto.randomUUID(), table: 'todos', pk: todo.id, op: 'update', columns: { title: stamp.wire }, hlc: stamp.wire }],
                }

                await tx`select kizunasync.push(${batch}::jsonb, null::uuid, 1) as resp`
                await tx`reset role`
              }
              const [row] = await tx`select title from public.todos where id = ${todo.id}::uuid`
              const [hlc] = await tx`select column_hlc ->> 'title' as hlc from kizunasync._row_hlc where table_name = 'todos' and pk = ${todo.id}`

              return { hlc: hlc?.hlc as string | undefined, title: row?.title as string | undefined }
            })

            expect(stored.title).toBe(pushWinner.wire)
            expect(stored.hlc).toBe(pushWinner.wire)
          }
        },
      ),
      { numRuns: 8, seed: 421 },
    )
  })
})
