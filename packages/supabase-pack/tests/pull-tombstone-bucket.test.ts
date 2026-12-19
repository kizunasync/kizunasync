/**
 * Bucket-scoped tombstones against live Postgres.
 *
 * A delete stores the OLD bucket projection on `_tombstones.bucket_snapshot`.
 * Pull reuses `_row_matches_params`: it does not replay RLS on a gone row.
 * Cross-tenant PKs stay off the wire; same-bucket replicas still drop ghosts.
 * A tombstone reaches only a caller whose earlier pull delivered a live row of
 * its bucket value, or whose insert of a readable one the server accepted, so a
 * first pull after neither carries none. A bucketed table pulled without its
 * bucket column is refused by the pull policy (KZL01) before any page is
 * assembled, so a vacuous match can never deliver a deleted pk. Skips loudly
 * when Postgres is unreachable.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import * as fc from 'fast-check'
import { DB_URL, connectOrSkip } from './support/pg'
import { attachCaptureTriggers } from './support/triggers'

const { db, reachable } = await connectOrSkip('pull-tombstone-bucket')

const WS = '_tomb_ws'
const MEMBERS = '_tomb_members'
const OPEN = '_tomb_open'
const TABLES = [WS, OPEN] as const

type TTombstone = { deleted_at: string; pk: string; seq: string; table: string }
type TPullResp = {
  cursor: string
  has_more: boolean
  rows: unknown[]
  signal: unknown
  tombstones: TTombstone[]
}

const uid = (): string => crypto.randomUUID()
const claims = (sub: string): string => JSON.stringify({ sub, role: 'authenticated' })

const mintedUsers: string[] = []

async function mintUser(): Promise<string> {
  const [u] = await db!`insert into auth.users (id, is_anonymous) values (gen_random_uuid(), false) returning id`

  mintedUsers.push(u.id as string)

  return u.id as string
}

async function asUser<T>(sub: string, fn: (w: SQL) => Promise<T>): Promise<T> {
  const pool = new SQL(DB_URL, { max: 1 })
  const w = await pool.reserve()

  try {
    await w`begin`

    try {
      await w`select set_config('request.jwt.claims', ${claims(sub)}, true)`
      await w`set local role authenticated`
      const out = await fn(w as unknown as SQL)

      await w`commit`

      return out
    } catch (error) {
      await w`rollback`.catch(() => {})

      throw error
    }
  } finally {
    w.release()
    await pool.end()
  }
}

async function pullAs(
  sub: string,
  table: string,
  params: Record<string, string> = {},
): Promise<TPullResp> {
  const buckets = [{ table, params }]

  return asUser(sub, async (w) => {
    const [r] = await w<{ resp: TPullResp }[]>`
      select kizunasync.pull(${buckets}::jsonb, '0', 1, 500) as resp`

    return r.resp
  })
}

/** Bun's SQL client carries the Postgres SQLSTATE on `errno`; `code` is its own transport tag. */
function sqlstateOf(error: unknown): string | null {
  if (!(error instanceof Error) || !('errno' in error)) {
    return null
  }
  const { errno } = error

  return typeof errno === 'string' ? errno : null
}

/** The SQLSTATE of a pull the pack refuses; fails loud when the pull is answered instead. */
async function pullSqlstate(
  sub: string,
  table: string,
  params: Record<string, string> = {},
): Promise<string | null> {
  try {
    await pullAs(sub, table, params)
  } catch (error) {
    return sqlstateOf(error)
  }
  throw new Error(`pull of "${table}" should have been refused`)
}

async function provision(): Promise<void> {
  const conn = db!

  await conn.unsafe(`
    create table if not exists public.${MEMBERS} (
      user_id uuid not null,
      workspace_id uuid not null,
      primary key (user_id, workspace_id)
    );
    alter table public.${MEMBERS} enable row level security;
    revoke all on public.${MEMBERS} from anon, authenticated;

    create or replace function public._tomb_is_member(p_ws uuid) returns boolean
      language sql security definer set search_path = '' stable as $$
      select exists (
        select 1 from public.${MEMBERS} m
        where m.user_id = (select auth.uid()) and m.workspace_id = p_ws
      ) $$;
    grant execute on function public._tomb_is_member(uuid) to authenticated;

    create table if not exists public.${WS} (
      id uuid primary key,
      workspace_id uuid not null,
      title text
    );
    alter table public.${WS} enable row level security;
    grant select, insert, update, delete on public.${WS} to authenticated;
    drop policy if exists w_all on public.${WS};
    create policy w_all on public.${WS} for all to authenticated
      using (public._tomb_is_member(workspace_id))
      with check (public._tomb_is_member(workspace_id));

    create table if not exists public.${OPEN} (
      id uuid primary key,
      title text
    );
    alter table public.${OPEN} enable row level security;
    grant select, insert, update, delete on public.${OPEN} to authenticated;
    drop policy if exists o_all on public.${OPEN};
    create policy o_all on public.${OPEN} for all to authenticated using (true) with check (true);
  `)

  for (const table of TABLES) {
    await attachCaptureTriggers(conn, table)
  }
  await conn`
    insert into kizunasync._config (table_name, sync_mode, bucket_column, min_schema_version, register_clients)
    values
      (${WS}, 'read-write', 'workspace_id', 1, false),
      (${OPEN}, 'read-write', null, 1, false)
    on conflict (table_name) do update
      set sync_mode = excluded.sync_mode, bucket_column = excluded.bucket_column`
}

async function cleanup(): Promise<void> {
  const conn = db!

  await conn.unsafe(`drop table if exists public.${WS} cascade`)
  await conn.unsafe(`drop table if exists public.${OPEN} cascade`)
  await conn.unsafe(`drop table if exists public.${MEMBERS} cascade`)
  await conn.unsafe(`drop function if exists public._tomb_is_member(uuid)`)

  for (const table of TABLES) {
    await conn`delete from kizunasync._changelog where table_name = ${table}`
    await conn`delete from kizunasync._tombstones where table_name = ${table}`
    await conn`delete from kizunasync._bucket_grants where table_name = ${table}`
    await conn`delete from kizunasync._config where table_name = ${table}`
  }
  if (mintedUsers.length > 0) {
    await conn`delete from auth.users where id::text in ${conn(mintedUsers)}`
  }
}

beforeAll(async () => {
  if (reachable) {
    await provision()
  }
})

afterAll(async () => {
  if (db !== null) {
    await cleanup()
    await db.end()
  }
})

function tombPks(page: TPullResp, table: string): string[] {
  return page.tombstones.filter((t) => t.table === table).map((t) => t.pk)
}

describe.skipIf(!reachable)('pull tombstones are bucket-scoped', () => {
  test('a workspace delete is delivered to a member who received the row, and withheld from a first pull and another bucket', async () => {
    const alice = await mintUser()
    const bob = await mintUser()
    const carol = await mintUser()
    const wsA = uid()
    const wsB = uid()

    await db!.unsafe(`insert into public.${MEMBERS} (user_id, workspace_id) values ($1, $2), ($3, $4), ($5, $2)`, [
      alice,
      wsA,
      bob,
      wsB,
      carol,
    ])
    const pk = uid()

    await db!.unsafe(`insert into public.${WS} (id, workspace_id, title) values ($1, $2, 'gone')`, [pk, wsA])
    expect((await pullAs(alice, WS, { workspace_id: wsA })).rows).toHaveLength(1)
    await db!.unsafe(`delete from public.${WS} where id = $1`, [pk])

    const [stored] = await db!<{ bucket_snapshot: Record<string, string> }[]>`
      select bucket_snapshot from kizunasync._tombstones
      where table_name = ${WS} and pk = ${pk}`

    expect(stored.bucket_snapshot).toEqual({ workspace_id: wsA })

    const alicePage = await pullAs(alice, WS, { workspace_id: wsA })
    const bobPage = await pullAs(bob, WS, { workspace_id: wsB })
    const aliceOtherBucket = await pullAs(alice, WS, { workspace_id: wsB })
    const carolFirstPage = await pullAs(carol, WS, { workspace_id: wsA })

    expect(tombPks(alicePage, WS)).toContain(pk)
    expect(tombPks(bobPage, WS)).not.toContain(pk)
    expect(tombPks(aliceOtherBucket, WS)).not.toContain(pk)
    expect(tombPks(carolFirstPage, WS)).not.toContain(pk)
    expect(await pullSqlstate(alice, WS)).toBe('KZL01')

    const delivered = alicePage.tombstones.find((t) => t.pk === pk)

    expect(delivered).toBeDefined()
    expect(Object.keys(delivered!).sort()).toEqual(['deleted_at', 'pk', 'seq', 'table'])
    expect(delivered).not.toHaveProperty('bucket_snapshot')

    expect(bobPage.signal).toBeNull()
    expect(bobPage.cursor).toBe(alicePage.cursor)
    expect(Number(alicePage.cursor)).toBeGreaterThanOrEqual(Number(delivered!.seq))
  })

  test('a re-delete under a new bucket keeps the old bucket tombstone beside the new one', async () => {
    const alice = await mintUser()
    const wsA = uid()
    const wsB = uid()

    await db!.unsafe(`insert into public.${MEMBERS} (user_id, workspace_id) values ($1, $2), ($1, $3)`, [
      alice,
      wsA,
      wsB,
    ])
    const pk = uid()

    await db!.unsafe(`insert into public.${WS} (id, workspace_id, title) values ($1, $2, 'first')`, [pk, wsA])
    await pullAs(alice, WS, { workspace_id: wsA })
    await db!.unsafe(`delete from public.${WS} where id = $1`, [pk])
    await db!.unsafe(`insert into public.${WS} (id, workspace_id, title) values ($1, $2, 'second')`, [pk, wsB])
    await pullAs(alice, WS, { workspace_id: wsB })
    await db!.unsafe(`delete from public.${WS} where id = $1`, [pk])

    const stored = await db!<{ bucket_value: string; bucket_snapshot: Record<string, string> }[]>`
      select bucket_value, bucket_snapshot from kizunasync._tombstones
      where table_name = ${WS} and pk = ${pk}
      order by seq`

    expect(stored).toEqual([
      { bucket_value: wsA, bucket_snapshot: { workspace_id: wsA } },
      { bucket_value: wsB, bucket_snapshot: { workspace_id: wsB } },
    ])

    expect(tombPks(await pullAs(alice, WS, { workspace_id: wsB }), WS)).toContain(pk)
    expect(tombPks(await pullAs(alice, WS, { workspace_id: wsA }), WS)).toContain(pk)
  })

  test('an unbucketed table stays table-scoped', async () => {
    const alice = await mintUser()
    const bob = await mintUser()
    const pk = uid()

    await db!.unsafe(`insert into public.${OPEN} (id, title) values ($1, 'shared-gone')`, [pk])
    await pullAs(alice, OPEN)
    await pullAs(bob, OPEN)
    await db!.unsafe(`delete from public.${OPEN} where id = $1`, [pk])

    expect(tombPks(await pullAs(alice, OPEN), OPEN)).toContain(pk)
    expect(tombPks(await pullAs(bob, OPEN), OPEN)).toContain(pk)
  })

  test('a leftover empty snapshot on a bucketed table is withheld', async () => {
    const alice = await mintUser()
    const wsA = uid()

    await db!.unsafe(`insert into public.${MEMBERS} (user_id, workspace_id) values ($1, $2)`, [
      alice,
      wsA,
    ])
    const pk = uid()

    await db!`
      insert into kizunasync._tombstones (seq, table_name, pk, bucket_snapshot)
      values (nextval('kizunasync._change_seq'), ${WS}, ${pk}::uuid, '{}'::jsonb)`
    expect(tombPks(await pullAs(alice, WS, { workspace_id: wsA }), WS)).not.toContain(pk)
  })

  test('empty params on a bucketed table are refused with KZL01', async () => {
    const alice = await mintUser()
    const wsA = uid()

    await db!.unsafe(`insert into public.${MEMBERS} (user_id, workspace_id) values ($1, $2)`, [
      alice,
      wsA,
    ])
    const pk = uid()

    await db!.unsafe(`insert into public.${WS} (id, workspace_id, title) values ($1, $2, 'gone')`, [
      pk,
      wsA,
    ])
    await pullAs(alice, WS, { workspace_id: wsA })
    await db!.unsafe(`delete from public.${WS} where id = $1`, [pk])
    expect(await pullSqlstate(alice, WS)).toBe('KZL01')
    expect(tombPks(await pullAs(alice, WS, { workspace_id: wsA }), WS)).toContain(pk)
  })
})

// MARK: - Replica properties

const PROP = '_tomb_prop'
const PROP_KEYS = ['k1', 'k2', 'k3', 'k4'] as const
const PROP_BUCKETS = ['A', 'B', ''] as const
const SHIFTED_KEYS = [...PROP_KEYS, ...PROP_KEYS.map((key) => `${key}_s`)]
const HIDDEN_BUCKET = 'C'
const PAGE_SEED = 22031
const SQL_SEED = 22041
const DISJOINT_SEED = 22051

type TPropRow = { id: string; b: string | null; v: string }
type TReplica = Map<string, TPropRow>
type TPropUser = { id: string; buckets: string[]; cursor: string; replica: TReplica; seen: Set<string>; received: Set<string> }

type TPullPage = {
  cursor: string
  has_more: boolean
  rows: Array<{ pk: string; row: TPropRow; seq: string; table: string }>
  signal: { type?: string } | null
  tombstones: Array<{ pk: string; seq: string; table: string }>
}

async function provisionProp(bucketed: boolean): Promise<void> {
  await db!.unsafe(`
    drop table if exists public.${PROP} cascade;
    create table public.${PROP} (id text primary key, b text, v text not null);
    alter table public.${PROP} enable row level security;
    grant select, insert, update, delete on public.${PROP} to authenticated;
    drop policy if exists p_all on public.${PROP};
    create policy p_all on public.${PROP} for all to authenticated using (true) with check (true);
  `)
  await attachCaptureTriggers(db!, PROP)
  await db!`
    insert into kizunasync._config (table_name, sync_mode, bucket_column, min_schema_version, register_clients)
    values (${PROP}, 'read-write', ${bucketed ? 'b' : null}, 1, false)
    on conflict (table_name) do update set bucket_column = excluded.bucket_column`
}

async function cleanupProp(): Promise<void> {
  await db!.unsafe(`drop table if exists public.${PROP} cascade`)
  await db!`delete from kizunasync._changelog where table_name = ${PROP}`
  await db!`delete from kizunasync._tombstones where table_name = ${PROP}`
  await db!`delete from kizunasync._bucket_grants where table_name = ${PROP}`
  await db!`delete from kizunasync._row_hlc where table_name = ${PROP}`
  await db!`delete from kizunasync._config where table_name = ${PROP}`
}

async function pullProp(user: TPropUser, limit: number): Promise<TPullPage> {
  const buckets = user.buckets.map((value) => ({ table: PROP, params: { b: value } }))

  return asUser(user.id, async (w) => {
    const [r] = await w<{ resp: TPullPage }[]>`
      select kizunasync.pull(${buckets}::jsonb, ${user.cursor}, 1, ${limit}) as resp`

    return r.resp
  })
}

function applyPage(user: TPropUser, page: TPullPage): void {
  for (const row of page.rows) {
    user.replica.set(row.pk, { id: row.pk, b: row.row.b, v: row.row.v })
    user.seen.add(row.pk)

    if (row.row.b !== null) {
      user.received.add(row.row.b)
    }
  }
  for (const tombstone of page.tombstones) {
    user.replica.delete(tombstone.pk)
  }
  user.cursor = page.cursor
}

async function drainUser(user: TPropUser, limit: number, inspect?: (page: TPullPage) => void): Promise<void> {
  for (let page = 0; page < 40; page++) {
    const response = await pullProp(user, limit)

    expect(response.signal).toBeNull()
    inspect?.(response)
    applyPage(user, response)

    if (!response.has_more) {
      return
    }
  }
  throw new Error('drain did not finish')
}

async function tableFor(buckets: string[]): Promise<TPropRow[]> {
  const rows = (await db!.unsafe(`select id, b, v from public.${PROP} order by id`)) as TPropRow[]

  return rows.filter((row) => row.b !== null && buckets.includes(row.b)).map((row) => ({ id: row.id, b: row.b, v: row.v }))
}

function replicaRows(replica: TReplica): TPropRow[] {
  return [...replica.values()].sort((left, right) => left.id.localeCompare(right.id))
}

async function mintPropUsers(): Promise<TPropUser[]> {
  const specs = [['A'], [''], ['A', 'B']]
  const users: TPropUser[] = []

  for (const buckets of specs) {
    users.push({ id: await mintUser(), buckets, cursor: '0', replica: new Map(), seen: new Set(), received: new Set() })
  }

  return users
}

type THistWrite =
  | { kind: 'upsert'; id: string; b: string | null; v: string }
  | { kind: 'move'; id: string; b: string | null }
  | { kind: 'delete'; id: string }
  | { kind: 'savepoint'; ops: THistWrite[] }
  | { kind: 'stamp' }
  | { kind: 'rekey'; id: string; next: string }
  | { kind: 'shift' }
  | { kind: 'truncate' }

async function rememberHeld(conn: SQL, users: TPropUser[], held: Map<string, Set<string>>): Promise<void> {
  const rows = (await conn.unsafe(`select id, b from public.${PROP}`)) as Array<{ b: string | null; id: string }>

  for (const user of users) {
    for (const row of rows) {
      if (row.b !== null && user.buckets.includes(row.b)) {
        held.get(user.id)!.add(row.id)
      }
    }
  }
}

async function runWrite(conn: SQL, op: THistWrite, remember?: () => Promise<void>): Promise<void> {
  if (op.kind === 'upsert') {
    await conn.unsafe(
      `insert into public.${PROP} (id, b, v) values ($1, $2, $3)
       on conflict (id) do update set b = excluded.b, v = excluded.v`,
      [op.id, op.b, op.v],
    )
    await remember?.()

    return
  }
  if (op.kind === 'move') {
    await conn.unsafe(`update public.${PROP} set b = $2 where id = $1`, [op.id, op.b])
    await remember?.()

    return
  }
  if (op.kind === 'delete') {
    await conn.unsafe(`delete from public.${PROP} where id = $1`, [op.id])
    await remember?.()

    return
  }
  if (op.kind === 'stamp') {
    await conn`set constraints all immediate`
    await conn`set constraints all deferred`

    return
  }
  if (op.kind === 'rekey') {
    const taken = await conn.unsafe(`select 1 from public.${PROP} where id = $1`, [op.next])

    if (taken.length === 0) {
      await conn.unsafe(`update public.${PROP} set id = $2 where id = $1`, [op.id, op.next])
    }
    await remember?.()

    return
  }
  if (op.kind === 'shift') {
    // The primary key is checked row by row, so a shift onto a key the table holds is skipped.
    await conn.unsafe(
      `update public.${PROP} set id = id || '_s'
       where not exists (select 1 from public.${PROP} a join public.${PROP} b on b.id = a.id || '_s')`,
    )
    await remember?.()

    return
  }
  if (op.kind === 'truncate') {
    await conn.unsafe(`truncate public.${PROP}`)
    await remember?.()

    return
  }
  await conn`savepoint hist`

  for (const inner of op.ops) {
    await runWrite(conn, inner, remember)
  }
  await conn`rollback to savepoint hist`
  await remember?.()
}

async function commitWrites(
  ops: THistWrite[],
  track?: { held: Map<string, Set<string>>; users: TPropUser[] },
): Promise<void> {
  const pool = new SQL(DB_URL, { max: 1 })
  const conn = await pool.reserve()

  try {
    await conn`begin`
    const writer = conn as unknown as SQL
    const remember =
      track === undefined
        ? undefined
        : async () => {
            await rememberHeld(writer, track.users, track.held)
          }

    for (const op of ops) {
      await runWrite(writer, op, remember)
    }
    await conn`commit`
  } finally {
    conn.release()
    await pool.end()
  }
}

const writeLeaf = (allowNull: boolean, ids: readonly string[] = PROP_KEYS) =>
  fc.oneof(
    fc.record({
      kind: fc.constant('upsert' as const),
      id: fc.constantFrom(...PROP_KEYS),
      b: allowNull ? fc.constantFrom('A', 'B', '', null) : fc.constantFrom(...PROP_BUCKETS),
      v: fc.constantFrom('x', 'y'),
    }),
    fc.record({
      kind: fc.constant('move' as const),
      id: fc.constantFrom(...ids),
      b: allowNull ? fc.constantFrom('A', 'B', '', null) : fc.constantFrom(...PROP_BUCKETS),
    }),
    fc.record({ kind: fc.constant('delete' as const), id: fc.constantFrom(...ids) }),
    fc.constant({ kind: 'stamp' as const }),
  )

const bucketWrite = fc.oneof(
  writeLeaf(false),
  fc.record({ kind: fc.constant('savepoint' as const), ops: fc.array(writeLeaf(false), { minLength: 1, maxLength: 2 }) }),
)

const bucketHistory = fc.array(
  fc.oneof(
    fc.record({ kind: fc.constant('tx' as const), ops: fc.array(bucketWrite, { minLength: 1, maxLength: 3 }) }),
    fc.record({
      kind: fc.constant('pull' as const),
      user: fc.integer({ min: 0, max: 2 }),
      limit: fc.integer({ min: 1, max: 4 }),
    }),
  ),
  { minLength: 14, maxLength: 14 },
)

const directSqlWrite = fc.oneof(
  writeLeaf(true, SHIFTED_KEYS),
  fc.record({ kind: fc.constant('savepoint' as const), ops: fc.array(writeLeaf(true, SHIFTED_KEYS), { minLength: 1, maxLength: 2 }) }),
  fc.record({ kind: fc.constant('rekey' as const), id: fc.constantFrom(...SHIFTED_KEYS), next: fc.constantFrom('n1', 'n2', 'n3', 'n4') }),
  fc.constant({ kind: 'shift' as const }),
  fc.constant({ kind: 'truncate' as const }),
)

const directSqlHistory = fc.array(
  fc.oneof(
    fc.record({ kind: fc.constant('tx' as const), ops: fc.array(directSqlWrite, { minLength: 1, maxLength: 3 }) }),
    fc.record({
      kind: fc.constant('pull' as const),
      user: fc.integer({ min: 0, max: 2 }),
      limit: fc.integer({ min: 1, max: 4 }),
    }),
  ),
  { minLength: 14, maxLength: 14 },
)

async function resetProp(): Promise<void> {
  await db!.unsafe(`delete from public.${PROP}`)
  await db!`delete from kizunasync._changelog where table_name = ${PROP}`
  await db!`delete from kizunasync._tombstones where table_name = ${PROP}`
  await db!`delete from kizunasync._bucket_grants where table_name = ${PROP}`
  await db!`delete from kizunasync._row_hlc where table_name = ${PROP}`
}

/** Gives every key the table holds a ledger entry, so a write that removes a key has one to clear. */
async function seedLedger(): Promise<void> {
  await db!.unsafe(`insert into kizunasync._row_hlc (table_name, pk) select $1, id from public.${PROP} on conflict do nothing`, [PROP])
}

async function runReplicaHistory(
  history: Array<{ kind: 'tx'; ops: THistWrite[] } | { kind: 'pull'; user: number; limit: number }>,
  users: TPropUser[],
): Promise<void> {
  const held = new Map<string, Set<string>>()

  for (const user of users) {
    held.set(user.id, new Set())
  }
  for (const step of history) {
    if (step.kind === 'tx') {
      await commitWrites(step.ops, { held, users })
      await seedLedger()
      continue
    }
    const user = users[step.user]!
    const page = await pullProp(user, step.limit)

    expect(page.signal).toBeNull()
    const pageValues = new Set(page.rows.map((row) => row.row.b).filter((value): value is string => value !== null))

    for (const tombstone of page.tombstones) {
      expect(user.seen.has(tombstone.pk) || held.get(user.id)!.has(tombstone.pk)).toBe(true)
      const labels = (await db!.unsafe(
        `select bucket_value from kizunasync._tombstones where table_name = $1 and pk = $2`,
        [PROP, tombstone.pk],
      )) as Array<{ bucket_value: string }>

      expect(labels.some((label) => user.received.has(label.bucket_value) || pageValues.has(label.bucket_value))).toBe(true)
    }
    applyPage(user, page)
  }
  for (const user of users) {
    await drainUser(user, 4)
    expect(replicaRows(user.replica)).toEqual(await tableFor(user.buckets))
  }
}

describe.skipIf(!reachable)('a replica that pulls at random moments ends with exactly its buckets, and learns no other key', () => {
  test('a replica that pulls at random moments ends with exactly its buckets, and learns no other key', async () => {
    await provisionProp(true)

    try {
      await fc.assert(
        fc.asyncProperty(bucketHistory, async (history) => {
          await resetProp()
          await runReplicaHistory(history, await mintPropUsers())
        }),
        { seed: PAGE_SEED, numRuns: 60 },
      )
    } finally {
      await cleanupProp()
    }
  }, 180_000)
})

describe.skipIf(!reachable)('a replica converges through key changes, truncates, and buckets that go null', () => {
  test('a replica converges through key changes, truncates, and buckets that go null', async () => {
    await provisionProp(true)

    try {
      const required: Array<{ kind: 'tx'; ops: THistWrite[] } | { kind: 'pull'; user: number; limit: number }>[] = [
        [
          { kind: 'tx', ops: [{ kind: 'upsert', id: 'k1', b: '', v: 'x' }] },
          { kind: 'pull', user: 1, limit: 4 },
          { kind: 'tx', ops: [{ kind: 'move', id: 'k1', b: null }] },
          { kind: 'tx', ops: [{ kind: 'move', id: 'k1', b: 'A' }] },
          { kind: 'pull', user: 1, limit: 4 },
          ...Array.from({ length: 10 }, () => ({ kind: 'pull' as const, user: 1, limit: 4 })),
        ],
        [
          { kind: 'tx', ops: [{ kind: 'upsert', id: 'k2', b: null, v: 'y' }] },
          { kind: 'tx', ops: [{ kind: 'delete', id: 'k2' }] },
          ...Array.from({ length: 12 }, () => ({ kind: 'pull' as const, user: 0, limit: 4 })),
        ],
      ]

      for (const history of required) {
        await resetProp()
        await runReplicaHistory(history, await mintPropUsers())
        const leftover = await db!.unsafe(
          `select pk from kizunasync._row_hlc h where h.table_name = $1 and not exists (select 1 from public.${PROP} t where t.id = h.pk)`,
          [PROP],
        )

        expect(leftover).toHaveLength(0)
      }
      await fc.assert(
        fc.asyncProperty(directSqlHistory, async (history) => {
          await resetProp()
          await runReplicaHistory(history, await mintPropUsers())
          const leftover = await db!.unsafe(
            `select pk from kizunasync._row_hlc h where h.table_name = $1 and not exists (select 1 from public.${PROP} t where t.id = h.pk)`,
            [PROP],
          )

          expect(leftover).toHaveLength(0)
        }),
        { seed: SQL_SEED, numRuns: 60 },
      )
    } finally {
      await cleanupProp()
    }
  }, 180_000)
})

describe.skipIf(!reachable)('a page never delivers a row and its tombstone together', () => {
  test('a page never delivers a row and its tombstone together', async () => {
    await provisionProp(true)

    try {
      const history = fc.array(
        fc.oneof(
          fc.record({ kind: fc.constant('upsert' as const), id: fc.constantFrom(...PROP_KEYS), b: fc.constantFrom('A', 'B', 'C'), v: fc.constantFrom('x', 'y') }),
          fc.record({ kind: fc.constant('move' as const), id: fc.constantFrom(...PROP_KEYS), b: fc.constantFrom('A', 'B', 'C') }),
          fc.record({ kind: fc.constant('delete' as const), id: fc.constantFrom(...PROP_KEYS) }),
        ),
        { minLength: 3, maxLength: 15 },
      )
      // Every run of the property starts with a held row that moves between two requested values after the halfway drain.
      const movedBetweenRequested: [THistWrite[], number, boolean, boolean, boolean] = [
        [
          { kind: 'upsert', id: 'k1', b: 'A', v: 'x' },
          { kind: 'upsert', id: 'k2', b: 'A', v: 'x' },
          { kind: 'move', id: 'k1', b: 'B' },
        ],
        500,
        true,
        false,
        true,
      ]

      await db!.unsafe(`
        drop policy p_all on public.${PROP};
        create policy p_all on public.${PROP} for select to authenticated using (b is distinct from '${HIDDEN_BUCKET}');
      `)
      await fc.assert(
        fc.asyncProperty(history, fc.constantFrom(1, 2, 3, 500), fc.boolean(), fc.boolean(), fc.boolean(), async (ops, limit, both, hidden, halfway) => {
          await resetProp()
          const user: TPropUser = {
            id: await mintUser(),
            buckets: [...(both ? ['A', 'B'] : ['A']), ...(hidden ? [HIDDEN_BUCKET] : [])],
            cursor: '0',
            replica: new Map(),
            seen: new Set(),
            received: new Set(),
          }
          const half = Math.ceil(ops.length / 2)
          const expectDisjoint = (page: TPullPage): void => {
            const rowPks = new Set(page.rows.map((row) => row.pk))

            expect(page.tombstones.filter((tombstone) => rowPks.has(tombstone.pk))).toEqual([])
          }

          for (const op of ops.slice(0, half)) {
            await commitWrites([op])
          }
          if (halfway) {
            await drainUser(user, limit, expectDisjoint)
          }
          for (const op of ops.slice(half)) {
            await commitWrites([op])
          }
          await drainUser(user, limit, expectDisjoint)
          expect(replicaRows(user.replica)).toEqual(await tableFor(user.buckets.filter((value) => value !== HIDDEN_BUCKET)))
        }),
        { seed: DISJOINT_SEED, numRuns: 25, examples: [movedBetweenRequested] },
      )
    } finally {
      await cleanupProp()
    }
  }, 120_000)
})
