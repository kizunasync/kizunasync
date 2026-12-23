/**
 * A non-atomic kizunasync.push against real Postgres, over generated batches that
 * mix valid, invalid and forbidden mutations by one of two users: one verdict per
 * mutation in batch order, exactly the valid mutations stored, no server_row its
 * caller cannot read, and each user pulling exactly the rows it owns or that are
 * shared. The oracle is a Map of rows, the fault the generator planted in each
 * mutation, and the two access rules the fixture's policies state. Every push and
 * pull commits, because a pull does not see the changes of its own transaction.
 * Skips loudly (named reason) when no DB is reachable.
 */

import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { connectOrSkip } from './support/pg'
import { beginAs, purgeBookkeeping, withSession } from './support/session'
import { closeAfterAll, insertUser, type IVerdict, type TConn } from './support/transaction'
import { captureTriggersSql } from './support/triggers'

const TABLE = '_push_verdicts'
const PARENTS = '_push_verdicts_parent'
const PARENT_ID = '00000000-0000-4000-8000-ee0000000001'
const NEW_ROWS = 12

const { db, reachable } = await connectOrSkip('push-verdicts')

closeAfterAll(db)

// MARK: - Types

type TFault = 'none' | 'check' | 'not-null' | 'foreign-key' | 'unparsable' | 'other-owner' | 'foreign-row' | 'missing-row'

type TOp = 'insert' | 'update' | 'delete'

interface ISpec {
  op: TOp

  /** A seeded row (`own-*`, `their-*`) or a pk no row carries (`new-*`). */
  target: string

  fault: TFault
  shared: boolean
}

interface IRow {
  id: string
  user_id: string
  shared: boolean
  title: string
  qty: number
  parent_id: string | null
}

interface IPulled {
  cursor: string
  has_more: boolean
  rows: { pk: string; row: IRow | null; seq: string }[]
  tombstones: { pk: string; seq: string; row?: undefined }[]
}

interface ICase {
  actor: 0 | 1
  specs: ISpec[]
}

// MARK: - Oracle

const EXPECTED: Record<TFault, string> = {
  none: 'applied',
  check: 'CONSTRAINT',
  'not-null': 'CONSTRAINT',
  'foreign-key': 'CONSTRAINT',
  unparsable: 'CONSTRAINT',
  'other-owner': 'RLS_DENIED',
  'foreign-row': 'RLS_DENIED',
  'missing-row': 'RLS_DENIED',
}

const canRead = (row: IRow, userId: string): boolean => row.user_id === userId || row.shared

const sortById = (rows: Iterable<IRow>): IRow[] => [...rows].sort((a, b) => a.id.localeCompare(b.id))

// MARK: - Generator

const VALUE_FAULTS = ['none', 'check', 'not-null', 'foreign-key', 'unparsable'] as const

const fresh = fc.integer({ min: 0, max: NEW_ROWS - 1 }).map((index) => `new-${index}`)

const own = fc.constantFrom('own-shared', 'own-a', 'own-b')

const mostlyClean = fc.oneof({ weight: 3, arbitrary: fc.constant<TFault>('none') }, { weight: 2, arbitrary: fc.constantFrom<TFault>(...VALUE_FAULTS) })

const spec: fc.Arbitrary<ISpec> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ op: fc.constant<TOp>('insert'), target: fresh, fault: fc.oneof(mostlyClean, fc.constant<TFault>('other-owner')), shared: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant<TOp>('update'), target: own, fault: mostlyClean, shared: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant<TOp>('delete'), target: own, fault: fc.constant<TFault>('none'), shared: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constantFrom<TOp>('update', 'delete'), target: fc.constantFrom('their-shared', 'their-a', 'their-b'), fault: fc.constant<TFault>('foreign-row'), shared: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant<TOp>('update'), target: fresh, fault: fc.constant<TFault>('missing-row'), shared: fc.boolean() }) },
)

const batchCase: fc.Arbitrary<ICase> = fc.record({
  actor: fc.constantFrom<0 | 1>(0, 1),
  specs: fc.uniqueArray(spec, { minLength: 1, maxLength: 12, selector: (s) => s.target, size: 'max' }),
})

const clean = (op: TOp, target: string): ISpec => ({ op, target, fault: 'none', shared: false })

const faulty = (op: TOp, target: string, fault: TFault): ISpec => ({ op, target, fault, shared: true })

/** A fault first, between two valid mutations and last; then batches in which every mutation is faulty. */
const PINNED: [ICase][] = [
  [{ actor: 0, specs: [faulty('insert', 'new-0', 'check'), clean('insert', 'new-1'), faulty('update', 'own-a', 'foreign-key'), clean('update', 'own-b'), clean('delete', 'own-shared'), faulty('update', 'their-a', 'foreign-row')] }],
  [{ actor: 1, specs: [faulty('update', 'own-a', 'not-null'), faulty('update', 'own-b', 'unparsable'), faulty('insert', 'new-0', 'other-owner'), faulty('update', 'their-shared', 'foreign-row'), faulty('delete', 'their-a', 'foreign-row'), faulty('update', 'new-1', 'missing-row')] }],
  [{ actor: 0, specs: [faulty('insert', 'new-0', 'not-null'), faulty('insert', 'new-1', 'foreign-key'), faulty('insert', 'new-2', 'unparsable'), faulty('update', 'own-shared', 'check'), faulty('delete', 'their-shared', 'foreign-row')] }],
]

// MARK: - Mutation

/** The columns a mutation writes, with the value its planted fault breaks. */
function writeColumns(planted: ISpec, index: number, owners: { actor: string; other: string }): Record<string, unknown> {
  if (planted.op === 'delete') {
    return {}
  }
  const written = { title: `title-${index}`, shared: planted.shared }
  const inserted = planted.op === 'insert'
    ? { ...written, user_id: planted.fault === 'other-owner' ? owners.other : owners.actor, qty: 1, parent_id: PARENT_ID }
    : written
  const broken: Partial<Record<TFault, Record<string, unknown>>> = {
    check: { qty: -1 },
    'not-null': { title: null },
    'foreign-key': { parent_id: crypto.randomUUID() },
    unparsable: { qty: 'many' },
  }

  return { ...inserted, ...broken[planted.fault] }
}

// MARK: - Database

const users: string[] = []

const pushedMutationIds: string[] = []

async function provision(conn: TConn): Promise<void> {
  await conn.unsafe(`
    drop table if exists public.${TABLE}, public.${PARENTS} cascade;
    create table public.${PARENTS} (id uuid primary key);
    insert into public.${PARENTS} values ('${PARENT_ID}');
    create table public.${TABLE} (
      id uuid primary key,
      user_id uuid not null,
      shared boolean not null default false,
      title text not null,
      qty integer not null default 0 check (qty >= 0),
      parent_id uuid references public.${PARENTS} (id)
    );
    alter table public.${TABLE} enable row level security;
    grant select, insert, update, delete on public.${TABLE} to authenticated;
    create policy pv_select on public.${TABLE} for select to authenticated using (user_id = (select auth.uid()) or shared);
    create policy pv_insert on public.${TABLE} for insert to authenticated with check (user_id = (select auth.uid()));
    create policy pv_update on public.${TABLE} for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
    create policy pv_delete on public.${TABLE} for delete to authenticated using (user_id = (select auth.uid()));
    ${captureTriggersSql(TABLE)}
  `)
  await conn`
    insert into kizunasync._config (table_name, sync_mode, bucket_column, conflict_mode, min_schema_version, register_clients)
    values (${TABLE}, 'read-write', ${null}, 'arrival', 1, false)`
  users.push(await insertUser(conn as never, { anonymous: true }), await insertUser(conn as never, { anonymous: false }))
}

async function teardown(conn: TConn): Promise<void> {
  await conn`rollback`.catch(() => undefined)
  await conn.unsafe(`drop table if exists public.${TABLE}, public.${PARENTS} cascade`)
  await purgeBookkeeping(conn as never, [TABLE])
  await conn`delete from kizunasync._verdicts where mutation_id = any(${`{${pushedMutationIds.join(',')}}`}::uuid[])`
  await conn`delete from auth.users where id = any(${`{${users.join(',')}}`}::uuid[])`
}

/** Empties the fixture with its triggers off, then commits the six seeded rows with them on. */
async function seed(conn: TConn, actor: string, other: string): Promise<{ pks: Map<string, string>; rows: Map<string, IRow> }> {
  await conn.unsafe(`
    begin;
    set local session_replication_role = replica;
    delete from public.${TABLE};
    delete from kizunasync._changelog where table_name = '${TABLE}';
    delete from kizunasync._tombstones where table_name = '${TABLE}';
    delete from kizunasync._bucket_grants where table_name = '${TABLE}';
    commit;
  `)
  const pks = new Map<string, string>()
  const rows = new Map<string, IRow>()

  for (const [prefix, owner] of [['own', actor], ['their', other]] as const) {
    for (const slot of ['shared', 'a', 'b']) {
      const id = crypto.randomUUID()

      pks.set(`${prefix}-${slot}`, id)
      rows.set(id, { id, user_id: owner, shared: slot === 'shared', title: `${prefix}-${slot}`, qty: 0, parent_id: null })
    }
  }
  await conn`
    insert into public._push_verdicts
    select * from jsonb_populate_recordset(null::public._push_verdicts, ${[...rows.values()]}::jsonb)`

  return { pks, rows }
}

/** Runs one statement of the RPC surface as `sub` in a transaction that commits. */
async function commitAs<T>(conn: TConn, sub: string, body: () => Promise<T>): Promise<T> {
  await beginAs(conn, sub)

  try {
    const out = await body()

    await conn`commit`

    return out
  } catch (error) {
    await conn`rollback`

    throw error
  }
}

/** The replica `userId` builds by pulling the fixture from "0" until the last page. */
async function pullReplica(conn: TConn, userId: string): Promise<IRow[]> {
  const replica = new Map<string, IRow>()
  const buckets = [{ table: TABLE, params: {} }]
  let cursor = '0'
  let page: IPulled

  do {
    page = await commitAs(conn, userId, async () => {
      const [pulled] = await conn`select kizunasync.pull(${buckets}::jsonb, ${cursor}, 1, 500) as resp`

      return pulled.resp as IPulled
    })
    cursor = page.cursor

    for (const change of [...page.rows, ...page.tombstones].sort((a, b) => Number(a.seq) - Number(b.seq))) {
      if (change.row) {
        replica.set(change.pk, change.row)
      } else {
        replica.delete(change.pk)
      }
    }
  } while (page.has_more)

  return sortById(replica.values())
}

// MARK: - Property

async function checkBatch(conn: TConn, { actor, specs }: ICase): Promise<void> {
  const actorId = users[actor] as string
  const otherId = users[1 - actor] as string
  const { pks, rows: model } = await seed(conn, actorId, otherId)
  const seeded = new Map(model)
  const mutations = specs.map((planted, index) => {
    const pk = pks.get(planted.target) ?? crypto.randomUUID()

    return { mutation_id: crypto.randomUUID(), table: TABLE, pk, op: planted.op, columns: writeColumns(planted, index, { actor: actorId, other: otherId }) }
  })

  pushedMutationIds.push(...mutations.map((mutation) => mutation.mutation_id))
  const verdicts = await commitAs(conn, actorId, async () => {
    const [pushed] = await conn`select kizunasync.push(${{ atomic: false, mutations }}::jsonb, null::uuid, 1) as resp`

    return (pushed.resp as { verdicts: IVerdict[] }).verdicts
  })

  expect(verdicts.map((verdict) => verdict.mutation_id)).toEqual(mutations.map((mutation) => mutation.mutation_id))
  expect(verdicts.map((verdict) => verdict.reason ?? verdict.verdict)).toEqual(specs.map((planted) => EXPECTED[planted.fault]))

  for (const [index, mutation] of mutations.entries()) {
    const shown = verdicts[index]?.server_row ?? null

    if (shown !== null) {
      const stored = seeded.get(mutation.pk)

      expect(stored !== undefined && canRead(stored, actorId) ? stored : null).toEqual(shown as unknown as IRow)
    }
    if (specs[index]?.fault !== 'none') {
      continue
    }
    if (mutation.op === 'delete') {
      model.delete(mutation.pk)
    } else {
      model.set(mutation.pk, { ...(model.get(mutation.pk) ?? { id: mutation.pk }), ...mutation.columns } as IRow)
    }
  }

  expect(sortById(await conn<IRow[]>`select * from public._push_verdicts`)).toEqual(sortById(model.values()))

  for (const userId of users) {
    expect(await pullReplica(conn, userId)).toEqual(sortById([...model.values()].filter((row) => canRead(row, userId))))
  }
}

describe.skipIf(!reachable)('kizunasync.push answers every mutation of a mixed batch and RLS decides what lands and what returns', () => {
  test('a batch mixing valid, invalid and forbidden mutations gets one verdict each and leaves exactly the valid ones applied', async () => {
    await withSession(async (conn) => {
      try {
        await provision(conn)
        await fc.assert(
          fc.asyncProperty(batchCase, (generated) => checkBatch(conn, generated)),
          { examples: PINNED, numRuns: 25, seed: 7101 },
        )
      } finally {
        await teardown(conn)
      }
    })
  })
})
