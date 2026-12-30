/**
 * arrayUnion and arrayRemove against real Postgres. Union appends only the
 * members the array lacks and keeps every member it already held, duplicates
 * included; remove drops every matching member. The same cells and values run
 * on a column named `e`. Every case rolls back. Skips loudly when no DB is
 * reachable.
 */

import { describe, expect, test } from 'bun:test'
import { connectOrSkip } from './support/pg'
import { closeAfterAll, inRolledBackTxn } from './support/transaction'

const { db, reachable } = await connectOrSkip('array-transforms')

closeAfterAll(db)

const ALPHABET = ['a', 'b', ''] as const
const TABLE = '_array_cases'

type TCell = string[] | null

const cells = (): TCell[] => {
  const out: TCell[] = [null, []]

  const walk = (prefix: string[], length: number): void => {
    if (prefix.length === length) {
      out.push([...prefix])

      return
    }
    for (const member of ALPHABET) {
      walk([...prefix, member], length)
    }
  }

  for (const length of [1, 2, 3]) {
    walk([], length)
  }
  return out
}

const lists = (): string[][] => {
  const out: string[][] = []

  const walk = (prefix: string[], length: number): void => {
    if (prefix.length === length) {
      out.push([...prefix])

      return
    }
    for (const member of ALPHABET) {
      walk([...prefix, member], length)
    }
  }

  for (const length of [1, 2, 3]) {
    walk([], length)
  }
  return out
}

const unionModel = (cell: TCell, values: string[]): string[] => {
  const next = cell === null ? [] : [...cell]

  for (const value of values) {
    if (!next.includes(value)) {
      next.push(value)
    }
  }
  return next
}

const removeModel = (cell: TCell, values: string[]): string[] => {
  const held = cell === null ? [] : cell

  return held.filter((member) => !values.includes(member))
}

const CASES = cells().flatMap((cell) => lists().flatMap((values) => [
  { cell, op: 'arrayUnion' as const, values },
  { cell, op: 'arrayRemove' as const, values },
]))

async function runColumn(column: 'labels' | 'e'): Promise<void> {
  const stored = await inRolledBackTxn(db!, async (tx) => {
    await tx`select set_config('kizunasync.rpc', '1', true)`
    await tx.unsafe(`
      create table public.${TABLE} (
        id integer primary key,
        labels text[],
        e text[],
        op text not null,
        vals jsonb not null
      )`)
    await tx.unsafe(`grant select, insert, update, delete on public.${TABLE} to kizunasync_rls`)
    await tx.unsafe(`grant select, insert, update, delete on public.${TABLE} to authenticated`)
    await tx`
      insert into kizunasync._config (table_name, sync_mode, bucket_column, conflict_mode, conflict_journal, min_schema_version, register_clients, key_columns)
      values (${TABLE}, 'read-write', null, 'arrival', false, 1, false, '{id}')`
    const payload = JSON.stringify(CASES.map((entry, index) => ({
      cell: entry.cell,
      id: index,
      op: entry.op,
      values: entry.values,
    })))

    await tx.unsafe(
      `insert into public.${TABLE} (id, ${column}, op, vals)
       select
         (c->>'id')::integer,
         case
           when jsonb_typeof(c->'cell') = 'null' then null
           else array(select jsonb_array_elements_text(c->'cell'))
         end,
         c->>'op',
         c->'values'
       from jsonb_array_elements($1::text::jsonb) as c`,
      [payload],
    )
    await tx.unsafe(
      `select case
         when c.op = 'arrayUnion' then kizunasync._apply_array_union($1, c.id::text, $2, c.vals)
         else kizunasync._apply_array_remove($1, c.id::text, $2, c.vals)
       end
       from public.${TABLE} as c
       order by c.id`,
      [TABLE, column],
    )
    const rows = await tx.unsafe(`select id, ${column} as cell from public.${TABLE} order by id`)

    return rows.map((row: { cell: string[] | null; id: number }) => {
      const entry = CASES[row.id]

      if (entry === undefined) {
        throw new Error(`array-transforms: missing case ${row.id}`)
      }
      return {
        expected: entry.op === 'arrayUnion' ? unionModel(entry.cell, entry.values) : removeModel(entry.cell, entry.values),
        got: row.cell ?? null,
      }
    })
  })

  expect(CASES).toHaveLength(3198)
  expect(stored.map((entry) => entry.got)).toEqual(stored.map((entry) => entry.expected))
}

describe.skipIf(!reachable)('arrayUnion and arrayRemove leave the array the documented rule names, duplicates included', () => {
  test('arrayUnion and arrayRemove leave the array the documented rule names, duplicates included', async () => {
    await runColumn('labels')
    await runColumn('e')
  })
})
