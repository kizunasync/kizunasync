/**
 * Opt-in server-side conflict journal (P:session-guarantees-and-exactly-once-effect loser-value recording). D-conflict-journal-visibility is
 * decided: push envelopes stay verdict-only; pull may attach optional
 * `conflicts` when a delivered page includes the winning changelog seq.
 * Recording still requires `_config.conflict_journal`. Each case rolls back,
 * except the one that reads `winner_seq`: the pack fills it when the pushing
 * transaction commits, so that case commits and removes what it wrote. Skips
 * loudly when no DB is reachable.
 *
 * An entry reaches only a caller whose own write to that row was applied before
 * the overwrite. The visibility cases commit, because a row's `winner_seq` exists
 * only once the winning transaction has committed.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import type { SQL } from 'bun'
import { connectOrSkip } from './support/pg'
import { beginAs, createSessionPool } from './support/session'
import { actAs, closeAfterAll, inRolledBackTxn, insertUser, type IVerdict } from './support/transaction'
import { captureTriggersSql } from './support/triggers'

const { db, reachable } = await connectOrSkip('rpc-conflict-journal')

closeAfterAll(db)

interface IJournalRow {
  column_name: string
  loser_value: unknown
  winner_mutation_id: string
  conflict_mode: string
  winner_seq: string | null
}

async function pushUpdate(
  tx: SQL,
  actorId: string,
  pk: string,
  columns: Record<string, unknown>,
): Promise<{ resp: Record<string, unknown>; verdict: IVerdict }> {
  await actAs(tx, actorId)
  const mutationId = crypto.randomUUID()
  const batch = {
    atomic: false,
    mutations: [{ mutation_id: mutationId, table: 'todos', pk, op: 'update', columns }],
  }
  const [row] = await tx`select kizunasync.push(${batch}::jsonb, null::uuid, 1) as resp`

  await tx`reset role`
  const resp = row.resp as Record<string, unknown>
  const verdict = (resp.verdicts as IVerdict[])[0] as IVerdict

  return { resp, verdict }
}

async function conflictsForPage(
  tx: SQL,
  pk: string,
  seq: string,
): Promise<unknown> {
  const page = [
    {
      pk,
      row: { title: 'overwritten' },
      seq,
      table: 'todos',
    },
  ]
  const [row] = await tx`select kizunasync._conflicts_for_page(${page}::jsonb) as conflicts`

  return row.conflicts
}

async function journalFor(tx: SQL, pk: string): Promise<IJournalRow[]> {
  return (await tx`
    select column_name, loser_value, winner_mutation_id::text, conflict_mode, winner_seq::text
      from kizunasync._conflict_journal
     where table_name = 'todos' and pk = ${pk}
     order by id`) as IJournalRow[]
}

describe.skipIf(!reachable)('kizunasync._conflict_journal (opt-in, D-conflict-journal-visibility on pull)', () => {
  test('default off: a same-column overwrite is not journalled', async () => {
    const rows = await inRolledBackTxn(db!, async (tx) => {
      const [actor] = await tx`
        insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`
      const [todo] = await tx`
        insert into public.todos (id, user_id, title, done)
        values (gen_random_uuid(), ${actor.id}, 'original', false)
        returning id`
      const { verdict } = await pushUpdate(tx, actor.id, todo.id, {
        title: 'overwritten',
      })

      expect(verdict.verdict).toBe('applied')

      return journalFor(tx, todo.id)
    })

    expect(rows).toEqual([])
  })

  test('opt-in: a same-column overwrite records the loser; push stays verdict-only; winner_seq joins the page', async () => {
    const conn = db!
    const [config] = await conn`select conflict_journal from kizunasync._config where table_name = 'todos'`
    const journalWas = config?.conflict_journal === true
    const [actor] = await conn`
      insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`
    const [todo] = await conn`
      insert into public.todos (id, user_id, title, done)
      values (gen_random_uuid(), ${actor.id}, 'original', false)
      returning id`
    let mutationId: string | null = null

    try {
      await conn`update kizunasync._config set conflict_journal = true where table_name = 'todos'`
      const { resp, verdict } = await conn.begin(async (tx) =>
        pushUpdate(tx as unknown as SQL, actor.id, todo.id, { title: 'overwritten' }),
      )

      mutationId = verdict.mutation_id
      const rows = await journalFor(conn, todo.id)
      const seq = rows[0]?.winner_seq
      const pageConflicts =
        seq === undefined || seq === null
          ? null
          : await conn.begin(async (tx) => {
              await actAs(tx as unknown as SQL, actor.id)
              await tx`reset role`

              return conflictsForPage(tx as unknown as SQL, todo.id, seq)
            })

      expect(verdict.verdict).toBe('applied')
      expect(resp).not.toHaveProperty('journal')
      expect(resp).not.toHaveProperty('conflicts')
      expect(Object.keys(resp).sort()).toEqual(['verdicts'])
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        column_name: 'title',
        loser_value: 'original',
        winner_mutation_id: verdict.mutation_id,
        conflict_mode: 'arrival',
      })
      expect(rows[0]!.winner_seq).toBeDefined()
      expect(rows[0]!.winner_seq).not.toBeNull()
      expect(pageConflicts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            column_name: 'title',
            conflict_mode: 'arrival',
            loser_value: 'original',
            pk: expect.any(String),
            table: 'todos',
            winner_mutation_id: verdict.mutation_id,
          }),
        ]),
      )
    } finally {
      await conn`update kizunasync._config set conflict_journal = ${journalWas} where table_name = 'todos'`
      await conn`delete from public.todos where id = ${todo.id}::uuid`
      await conn`delete from kizunasync._changelog where pk = ${todo.id}`
      await conn`delete from kizunasync._tombstones where pk = ${todo.id}`
      await conn`delete from kizunasync._conflict_journal where pk = ${todo.id}`

      if (mutationId !== null) {
        await conn`delete from kizunasync._verdicts where mutation_id = ${mutationId}::uuid`
      }
      await conn`delete from public.demo_write_counters where user_id = ${actor.id}::uuid`
      await conn`delete from auth.users where id = ${actor.id}::uuid`
    }
  })

  test('opt-in: an equal-value update is not an overwrite', async () => {
    const rows = await inRolledBackTxn(db!, async (tx) => {
      await tx`update kizunasync._config set conflict_journal = true where table_name = 'todos'`
      const [actor] = await tx`
        insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`
      const [todo] = await tx`
        insert into public.todos (id, user_id, title, done)
        values (gen_random_uuid(), ${actor.id}, 'same', false)
        returning id`
      const { verdict } = await pushUpdate(tx, actor.id, todo.id, {
        title: 'same',
      })

      expect(verdict.verdict).toBe('applied')

      return journalFor(tx, todo.id)
    })

    expect(rows).toEqual([])
  })

  test('opt-in: a rejected write does not journal', async () => {
    const captured = await inRolledBackTxn(db!, async (tx) => {
      await tx`update kizunasync._config set conflict_journal = true where table_name = 'todos'`
      const [actor] = await tx`
        insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`
      const [owner] = await tx`
        insert into auth.users (id, is_anonymous) values (gen_random_uuid(), false) returning id`
      const [todo] = await tx`
        insert into public.todos (id, user_id, title, done)
        values (gen_random_uuid(), ${owner.id}, 'owned', false)
        returning id`
      const { verdict } = await pushUpdate(tx, actor.id, todo.id, {
        title: 'stolen',
      })

      return { verdict, rows: await journalFor(tx, todo.id) }
    })

    expect(captured.verdict.verdict).toBe('rejected')
    expect(captured.verdict.reason).toBe('RLS_DENIED')
    expect(captured.rows).toEqual([])
  })
})

// MARK: - Who receives an overwritten value

const DRAFTS = '_journal_drafts'
const SECRET = 'the private draft'

interface IConflict {
  column_name: string
  loser_value: unknown
  pk: string
}

interface IDraft {
  pk: string
  writer: string
  reader: string
}

const writers: string[] = []
const mutationIds: string[] = []

/** One committed request as `user`. */
async function commitAs<T>(user: string, body: (tx: SQL) => Promise<T>): Promise<T> {
  return db!.begin(async (tx) => {
    await actAs(tx as unknown as SQL, user)

    return body(tx as unknown as SQL)
  }) as Promise<T>
}

/** One push of an update per entry, in order, inside the open transaction `tx`. */
async function pushDraftUpdates(tx: SQL, updates: { pk: string; columns: Record<string, unknown> }[]): Promise<IVerdict[]> {
  const mutations = updates.map(({ pk, columns }) => ({ mutation_id: crypto.randomUUID(), table: DRAFTS, pk, op: 'update', columns }))

  mutationIds.push(...mutations.map((mutation) => mutation.mutation_id))
  const batch = { atomic: false, mutations }
  const [row] = await tx`select kizunasync.push(${batch}::jsonb, null::uuid, 1) as resp`

  return (row.resp as { verdicts: IVerdict[] }).verdicts
}

async function commitUpdate(user: string, pk: string, columns: Record<string, unknown>): Promise<IVerdict> {
  return commitAs(user, async (tx) => (await pushDraftUpdates(tx, [{ pk, columns }]))[0] as IVerdict)
}

/** A backend waiting on a row lock shows in pg_stat_activity within a few polls; this bounds the wait at four seconds. */
const BLOCK_POLLS = 400
const BLOCK_POLL_MS = 10

/** Fails when the backend never waits on a lock, so a push that did not span the overwrite cannot pass. */
async function waitUntilBlocked(pid: number): Promise<void> {
  for (let attempt = 0; attempt < BLOCK_POLLS; attempt++) {
    const [row] = await db!`select wait_event_type from pg_stat_activity where pid = ${pid}`

    if (row?.wait_event_type === 'Lock') {
      return
    }
    await Bun.sleep(BLOCK_POLL_MS)
  }

  throw new Error(`rpc-conflict-journal: backend ${pid} never blocked on a lock`)
}

/** The page `user` pulls from cursor "0", narrowed to one row and its conflicts. */
async function pullDraft(user: string, pk: string): Promise<{ delivered: boolean; conflicts: IConflict[] | null }> {
  const buckets = [{ table: DRAFTS, params: {} }]

  return commitAs(user, async (tx) => {
    const [row] = await tx`select kizunasync.pull(${buckets}::jsonb, '0', 1, 500) as resp`
    const page = row.resp as { rows: { pk: string }[]; conflicts?: IConflict[] }
    const conflicts = page.conflicts?.filter((conflict) => conflict.pk === pk) ?? []

    return { delivered: page.rows.some((delivered) => delivered.pk === pk), conflicts: conflicts.length === 0 ? null : conflicts }
  })
}

/** A private draft of team A, written through push by a member of teams A and B; the reader belongs to team B alone. */
async function seedDraft(): Promise<IDraft & { teamA: string; teamB: string }> {
  const writer = await insertUser(db!, { anonymous: false })
  const reader = await insertUser(db!, { anonymous: false })
  const [teamA, teamB, pk] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]

  writers.push(writer, reader)
  await db!.unsafe(`
    insert into public.${DRAFTS}_members (user_id, team_id) values ('${writer}', '${teamA}'), ('${writer}', '${teamB}'), ('${reader}', '${teamB}');
    insert into public.${DRAFTS} (id, team_id, published, body) values ('${pk}', '${teamA}', false, '${SECRET}');
  `)

  return { pk, writer, reader, teamA, teamB }
}

describe.skipIf(!reachable)('the conflict journal gives an overwritten value only to a user who had written the row', () => {
  const { connect, closeAll } = createSessionPool()

  afterEach(closeAll)

  beforeAll(async () => {
    await db!.unsafe(`
      drop table if exists public.${DRAFTS}, public.${DRAFTS}_members cascade;
      create table public.${DRAFTS}_members (user_id uuid not null, team_id uuid not null);
      create table public.${DRAFTS} (id uuid primary key, team_id uuid not null, published boolean not null, body text);
      alter table public.${DRAFTS} enable row level security;
      grant select, insert, update, delete on public.${DRAFTS} to authenticated;
      grant select on public.${DRAFTS}_members to authenticated;
      create policy drafts_all on public.${DRAFTS} for all to authenticated
        using (published or team_id in (select m.team_id from public.${DRAFTS}_members m where m.user_id = (select auth.uid())))
        with check (published or team_id in (select m.team_id from public.${DRAFTS}_members m where m.user_id = (select auth.uid())));
      ${captureTriggersSql(DRAFTS)}
    `)
    await db!`
      insert into kizunasync._config (table_name, sync_mode, bucket_column, min_schema_version, register_clients, conflict_journal)
      values (${DRAFTS}, 'read-write', null, 1, false, true)`
  })

  afterAll(async () => {
    await db!.unsafe(`drop table if exists public.${DRAFTS}, public.${DRAFTS}_members cascade`)

    for (const table of ['_config', '_changelog', '_tombstones', '_conflict_journal', '_bucket_grants']) {
      await db!.unsafe(`delete from kizunasync.${table} where table_name = '${DRAFTS}'`)
    }
    for (const mutationId of mutationIds) {
      await db!`delete from kizunasync._verdicts where mutation_id = ${mutationId}::uuid`
    }
    for (const user of writers) {
      await db!`delete from auth.users where id = ${user}::uuid`
    }
  })

  test('a draft published by the write that replaces its body gives a new reader no conflicts', async () => {
    const { pk, writer, reader } = await seedDraft()
    const verdict = await commitUpdate(writer, pk, { published: true, body: 'the public text' })
    const page = await pullDraft(reader, pk)

    expect(verdict.verdict).toBe('applied')
    expect(page).toEqual({ delivered: true, conflicts: null })
  })

  test('a row moved to another team by the write that replaces its body gives the new team no conflicts', async () => {
    const { pk, writer, reader, teamB } = await seedDraft()
    const verdict = await commitUpdate(writer, pk, { team_id: teamB, body: 'the public text' })
    const page = await pullDraft(reader, pk)

    expect(verdict.verdict).toBe('applied')
    expect(page).toEqual({ delivered: true, conflicts: null })
  })

  test('a reader whose only write to the row is a later no-op update still gets no conflicts', async () => {
    const { pk, writer, reader } = await seedDraft()

    await commitUpdate(writer, pk, { published: true, body: 'the public text' })
    const noop = await commitUpdate(reader, pk, { body: 'the public text' })
    const page = await pullDraft(reader, pk)

    expect(noop.verdict).toBe('applied')
    expect(page).toEqual({ delivered: true, conflicts: null })
  })

  test('a push opened before the overwrite, whose no-op applies after it, still gets no conflicts', async () => {
    const { pk, writer, reader, teamB } = await seedDraft()
    const held = crypto.randomUUID()

    await db!.unsafe(`insert into public.${DRAFTS} (id, team_id, published, body) values ('${held}', '${teamB}', false, 'held')`)
    const holder = await connect()
    const pusher = await connect()

    await beginAs(holder, reader)
    await holder.unsafe(`select id from public.${DRAFTS} where id = '${held}' for update`)
    await beginAs(pusher, reader)
    const [backend] = await pusher`select pg_backend_pid() as pid`
    const pushing = pushDraftUpdates(pusher as unknown as SQL, [
      { pk: held, columns: { body: 'held again' } },
      { pk, columns: { body: 'the public text' } },
    ])

    await waitUntilBlocked(Number(backend.pid))
    await commitUpdate(writer, pk, { published: true, body: 'the public text' })
    await holder`commit`
    const verdicts = await pushing

    await pusher`commit`
    const page = await pullDraft(reader, pk)

    expect(verdicts.map((verdict) => verdict.verdict)).toEqual(['applied', 'applied'])
    expect(page).toEqual({ delivered: true, conflicts: null })
  }, 30_000)

  test('the user whose applied write was overwritten gets the entry', async () => {
    const { pk, writer, reader } = await seedDraft()

    await commitUpdate(writer, pk, { published: true })
    await commitUpdate(reader, pk, { body: 'the reader text' })
    await commitUpdate(writer, pk, { body: 'the final text' })
    const page = await pullDraft(reader, pk)

    expect(page.conflicts).toEqual([expect.objectContaining({ column_name: 'body', loser_value: 'the reader text', pk })])
  })
})
