/**
 * What a device ends up holding against real Postgres: committed inserts,
 * edits, bucket moves and deletes, with pulls between them, on one bucketed
 * table read under a permissive policy or under team membership. The oracle is
 * a list of rows and the teams each key has ever had, compared by plain string
 * equality. Skips loudly when no DB is reachable.
 */

import { beforeAll, describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { connectOrSkip } from './support/pg'
import { beginAs, purgeBookkeeping, sequenceTop, withSession } from './support/session'
import { closeAfterAll, sqlstateOf, type TConn } from './support/transaction'
import { attachCaptureTriggers } from './support/triggers'

const TABLE = '_scope_rows'
const MEMBERS = '_scope_members'
const SCOPE_SEED = 22121
const ROW_POOL = 6
const MAX_CLIENTS = 4
const MAX_USERS = 2
/** The team values of a case, by index: the empty string, null, and up to two names of its own. */
const EMPTY_TEAM = 0
const NULL_TEAM = 1

const KINDS = ['a', 'b'] as const

type TKind = (typeof KINDS)[number]

type TOp =
  | { op: 'insert' | 'move'; row: number; team: number }
  | { op: 'title' | 'delete'; row: number }
  | { op: 'pull'; client: number; limit: number }

/** A device: its user, the teams it asks for by index, and the `kind` param it sends when it sends one. */
type TClientPlan = { user: number; teams: number[]; kind: TKind | null }

type TCase = { member: boolean; names: number; clients: TClientPlan[]; memberships: number[][]; kinds: TKind[]; ops: TOp[] }

type TStored = { team: string | null; kind: TKind; title: string }

type TClient = { user: string; teams: string[]; kind: TKind | null; cursor: string; replica: Map<string, TStored> }

type TRun = { writer: TConn; reader: TConn; teams: Array<string | null>; ids: string[]; kinds: TKind[]; live: Map<string, TStored>; everIn: Map<string, Set<string | null>>; clients: TClient[]; writes: number }

type TPage = { cursor: string; has_more: boolean; signal: unknown; rows: Array<{ pk: string; row: TStored }>; tombstones: Array<{ pk: string }> }

const { db, reachable } = await connectOrSkip('pull-scope')

// MARK: - Generator

/** A string team: the empty one or one of the case's `names` names. */
const askedTeam = (names: number): fc.Arbitrary<number> => fc.constantFrom(EMPTY_TEAM, ...Array.from({ length: names }, (_, index) => NULL_TEAM + 1 + index))

const scopeOp = (names: number, clients: number): fc.Arbitrary<TOp> => {
  const row = fc.nat({ max: ROW_POOL - 1 })
  const team = fc.nat({ max: NULL_TEAM + names })

  return fc.oneof(
    { weight: 4, arbitrary: fc.record({ op: fc.constant('insert' as const), row, team }) },
    { weight: 1, arbitrary: fc.record({ op: fc.constant('title' as const), row }) },
    { weight: 3, arbitrary: fc.record({ op: fc.constant('move' as const), row, team }) },
    { weight: 3, arbitrary: fc.record({ op: fc.constant('delete' as const), row }) },
    { weight: 5, arbitrary: fc.record({ op: fc.constant('pull' as const), client: fc.nat({ max: clients - 1 }), limit: fc.integer({ min: 1, max: 5 }) }) },
  )
}

const scopeCase: fc.Arbitrary<TCase> = fc
  .record({ names: fc.integer({ min: 0, max: 2 }), users: fc.integer({ min: 1, max: MAX_USERS }) })
  .chain(({ names, users }) => {
    const teams = fc.uniqueArray(askedTeam(names), { minLength: 1, maxLength: 1 + names })
    const client = fc.record({ user: fc.nat({ max: users - 1 }), teams, kind: fc.option(fc.constantFrom(...KINDS)) })

    return fc.array(client, { minLength: 2, maxLength: MAX_CLIENTS }).chain((clients) =>
      fc.record({
        member: fc.boolean(),
        names: fc.constant(names),
        clients: fc.constant(clients),
        memberships: fc.array(fc.uniqueArray(askedTeam(names), { maxLength: 1 + names }), { minLength: users, maxLength: users }),
        kinds: fc.array(fc.constantFrom(...KINDS), { minLength: ROW_POOL, maxLength: ROW_POOL }),
        ops: fc.array(scopeOp(names, clients.length), { minLength: 1, maxLength: 25 }),
      }),
    )
  })

const pulls = (client: number): TOp => ({ op: 'pull', client, limit: 5 })

const pinned = (input: Partial<TCase> & Pick<TCase, 'clients' | 'ops'>): [TCase] => [
  { member: false, names: 2, memberships: [[2]], kinds: ['a', 'b', 'a', 'a', 'a', 'a'], ...input },
]

const PINNED: Array<[TCase]> = [
  // One user's two devices ask for different teams, and a row of the first device's team is deleted.
  pinned({
    clients: [{ user: 0, teams: [2], kind: null }, { user: 0, teams: [3], kind: null }],
    ops: [{ op: 'insert', row: 0, team: 2 }, pulls(0), { op: 'delete', row: 0 }, pulls(1), pulls(0)],
  }),
  // A row moves to a team nobody asks for, then is deleted, under membership.
  pinned({
    member: true,
    clients: [{ user: 0, teams: [2], kind: null }, { user: 0, teams: [EMPTY_TEAM], kind: null }],
    ops: [{ op: 'insert', row: 0, team: 2 }, pulls(0), { op: 'move', row: 0, team: 3 }, { op: 'delete', row: 0 }],
  }),
  // A row with a null team is deleted while a device that holds the empty string asks for it.
  pinned({
    clients: [{ user: 0, teams: [EMPTY_TEAM], kind: null }, { user: 0, teams: [2], kind: null }],
    ops: [{ op: 'insert', row: 0, team: EMPTY_TEAM }, pulls(0), { op: 'insert', row: 2, team: NULL_TEAM }, { op: 'delete', row: 2 }, pulls(0)],
  }),
  // A device that names a kind, with a row of the other kind in its team.
  pinned({
    clients: [{ user: 0, teams: [2], kind: 'a' }, { user: 0, teams: [2], kind: null }],
    ops: [{ op: 'insert', row: 1, team: 2 }, { op: 'insert', row: 0, team: 2 }, pulls(0)],
  }),
]

// MARK: - Fixture

async function provision(): Promise<void> {
  const conn = db!

  await conn.unsafe(`
    drop table if exists public.${TABLE} cascade;
    drop table if exists public.${MEMBERS} cascade;
    create table public.${MEMBERS} (user_id uuid not null, team text not null, primary key (user_id, team));
    alter table public.${MEMBERS} enable row level security;
    revoke all on public.${MEMBERS} from anon, authenticated;
    create or replace function public._scope_is_member(p_team text) returns boolean
      language sql security definer set search_path = '' stable as $$
      select exists (select 1 from public.${MEMBERS} m where m.user_id = (select auth.uid()) and m.team = p_team) $$;
    grant execute on function public._scope_is_member(text) to authenticated;
    create table public.${TABLE} (id uuid primary key, team text, kind text not null, title text not null);
    alter table public.${TABLE} enable row level security;
    grant select on public.${TABLE} to authenticated;
    create policy scope_read on public.${TABLE} for select to authenticated using (true);
  `)
  await attachCaptureTriggers(conn, TABLE)
  await conn`
    insert into kizunasync._config (table_name, sync_mode, bucket_column, min_schema_version, register_clients)
    values (${TABLE}, 'read-write', 'team', 1, false)
    on conflict (table_name) do update set bucket_column = excluded.bucket_column`
}

beforeAll(async () => {
  if (reachable) {
    await provision()
  }
})

closeAfterAll(db, async () => {
  await db!.unsafe(`drop table if exists public.${TABLE} cascade`)
  await db!.unsafe(`drop table if exists public.${MEMBERS} cascade`)
  await db!.unsafe('drop function if exists public._scope_is_member(text)')
  await purgeBookkeeping(db!, [TABLE])
})

// MARK: - A case

const bucketsOf = (client: TClient, params: (team: string) => Record<string, string>): Array<{ table: string; params: Record<string, string> }> =>
  client.teams.map((team) => ({ table: TABLE, params: params(team) }))

const kindParam = (client: TClient): Record<string, string> => (client.kind === null ? {} : { kind: client.kind })

/** One page applied to the device: its rows, then the tombstones no row of the page supersedes. */
async function pullPage(run: TRun, client: TClient, limit: number): Promise<boolean> {
  const buckets = bucketsOf(client, (team) => ({ team, ...kindParam(client) }))

  await beginAs(run.reader, client.user)
  const [answer] = await run.reader`select kizunasync.pull(${buckets}::jsonb, ${client.cursor}, 1, ${limit}) as resp`

  await run.reader`commit`
  const page = answer.resp as TPage
  const rowPks = new Set(page.rows.map((row) => row.pk))

  expect(page.signal).toBeNull()

  for (const row of page.rows) {
    client.replica.set(row.pk, { team: row.row.team, kind: row.row.kind, title: row.row.title })
  }
  for (const { pk } of page.tombstones) {
    expect(client.teams.some((team) => run.everIn.get(pk)?.has(team)), `a tombstone of ${pk}, never in ${JSON.stringify(client.teams)}`).toBe(true)

    if (!rowPks.has(pk)) {
      client.replica.delete(pk)
    }
  }
  client.cursor = page.cursor

  return page.has_more
}

async function store(run: TRun, id: string, row: TStored): Promise<void> {
  await run.writer`
    insert into public.${run.writer(TABLE)} (id, team, kind, title) values (${id}::uuid, ${row.team}, ${row.kind}, ${row.title})
    on conflict (id) do update set team = excluded.team, title = excluded.title`
  run.live.set(id, row)
  run.everIn.set(id, (run.everIn.get(id) ?? new Set()).add(row.team))
}

/** One committed write. An insert needs a free key, every other write a live row. */
async function write(run: TRun, next: Exclude<TOp, { op: 'pull' }>): Promise<void> {
  const id = run.ids[next.row]!
  const row = run.live.get(id)

  if ((row === undefined) !== (next.op === 'insert')) {
    return
  }
  if (next.op === 'delete') {
    await run.writer`delete from public.${run.writer(TABLE)} where id = ${id}::uuid`
    run.live.delete(id)

    return
  }
  run.writes += 1
  const title = `write ${run.writes}`

  if (next.op === 'insert') {
    await store(run, id, { team: run.teams[next.team]!, kind: run.kinds[next.row]!, title })
  } else if (next.op === 'move') {
    await store(run, id, { ...row!, team: run.teams[next.team]! })
  } else {
    await store(run, id, { ...row!, title })
  }
}

/** The policy, the members, and the devices of one case, each starting at the newest seq. */
async function setUp(sessions: { writer: TConn; reader: TConn }, input: TCase): Promise<TRun> {
  const tag = crypto.randomUUID()
  const teams = ['', null, ...Array.from({ length: input.names }, (_, index) => `${tag}-${index}`)]
  const users = input.memberships.map(() => crypto.randomUUID())
  const members = users.flatMap((user, index) => input.memberships[index]!.map((team) => ({ user_id: user, team: teams[team]! })))

  await sessions.writer.unsafe(`alter policy scope_read on public.${TABLE} using (${input.member ? 'public._scope_is_member(team)' : 'true'})`)

  if (members.length > 0) {
    await sessions.writer`insert into public.${sessions.writer(MEMBERS)} ${sessions.writer(members)}`
  }
  // A row written first lifts the newest seq above any reaped one, so the cursors taken next never start expired.
  await sessions.writer`insert into public.${sessions.writer(TABLE)} (id, team, kind, title) values (gen_random_uuid(), ${tag}, 'a', 'before the case')`
  const top = await sequenceTop(db!)

  return {
    ...sessions,
    teams,
    ids: Array.from({ length: ROW_POOL }, () => crypto.randomUUID()),
    kinds: input.kinds,
    live: new Map(),
    everIn: new Map(),
    clients: input.clients.map((plan) => ({ user: users[plan.user]!, teams: plan.teams.map((team) => teams[team]!), kind: plan.kind, cursor: top, replica: new Map() })),
    writes: 0,
  }
}

/** The live rows the device asked for that the policy shows its user. */
function expectedRows(run: TRun, input: TCase, index: number): Record<string, TStored> {
  const client = run.clients[index]!
  const joined = input.memberships[input.clients[index]!.user]!.map((team) => run.teams[team])

  return Object.fromEntries(
    [...run.live].filter(([, row]) => client.teams.includes(row.team!) && (client.kind === null || row.kind === client.kind) && (!input.member || joined.includes(row.team))),
  )
}

/** The SQLSTATE of a pull whose params leave the bucket column out, or null when it was answered. */
async function refusalWithoutTeam(run: TRun, client: TClient, params: Record<string, string>): Promise<string | null> {
  await beginAs(run.reader, client.user)

  try {
    await run.reader`select kizunasync.pull(${bucketsOf(client, () => params)}::jsonb, ${client.cursor}, 1, 5)`

    return null
  } catch (error) {
    return sqlstateOf(error)
  } finally {
    await run.reader`rollback`
  }
}

async function runCase(sessions: { writer: TConn; reader: TConn }, input: TCase): Promise<void> {
  const run = await setUp(sessions, input)

  for (const next of input.ops) {
    if (next.op === 'pull') {
      await pullPage(run, run.clients[next.client]!, next.limit)
    } else {
      await write(run, next)
    }
  }
  for (const [index, client] of run.clients.entries()) {
    let hasMore = true

    while (hasMore) {
      hasMore = await pullPage(run, client, 5)
    }
    expect(Object.fromEntries(client.replica), `device ${index}`).toEqual(expectedRows(run, input, index))
  }
  for (const client of run.clients) {
    for (const params of [{}, kindParam(client)]) {
      expect(await refusalWithoutTeam(run, client, params)).toBe('KZL01')
    }
  }
}

describe.skipIf(!reachable)('a device holds the rows of its own buckets', () => {
  test('after any sequence of writes, bucket moves, deletes and pulls, each replica equals the visible rows of its own buckets', async () => {
    await withSession(async (writer) => {
      await withSession(async (reader) => {
        await fc.assert(
          fc.asyncProperty(scopeCase, async (input) => runCase({ writer, reader }, input)),
          { seed: SCOPE_SEED, numRuns: 20, examples: PINNED },
        )
      })
    })
  })
})
