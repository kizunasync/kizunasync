/**
 * Public-demo hardening fixture against real Postgres. This fixture is applied
 * only to the public kizunasync.com demo Supabase project, through the
 * Management API; it is never applied locally or by CI. This test proves it is
 * safe to apply: every case runs the example fixture 0002_example.sql (already
 * on disk) plus 0001_public_demo_hardening.sql (read from disk and executed by
 * hand) inside one rolled-back transaction, so nothing commits and the sibling
 * suite still passes after.
 *
 *   Shared board: it survives the hardening. A visitor reads every row,
 *       writes another anonymous visitor's row, and is refused mary's.
 *   Storage surface gone: the todos bucket is private, its policies and the
 *       writable helper are gone. A permissive attachment-metadata policy a
 *       demo database carries is dropped too, so the pack's owner-only
 *       policies are the only ones on the table.
 *   Accounts: samuel/david are gone; mary has no usable password.
 *   Sizes: a running project's over-limit labels and image_path are emptied,
 *       then both size checks are added, once however often the file runs.
 *   Verdict cap: one visitor records at most 1000 verdicts in a minute. A full
 *       batch of 500 passes, and the push that would go over fails whole with a
 *       SQLSTATE the client retries, so a flood of refused mutations leaves no
 *       further rows. A caller with no auth.uid() is not counted.
 *   Reaper: it drops an anonymous visitor idle for 1 hour with no todos, and
 *       any anonymous visitor idle for 6 hours. Activity is the latest of the
 *       account's creation, sign-in, token refresh, and sync, so an open tab
 *       keeps its visitor. A write as a visitor still trips the write-cap
 *       trigger with its EXECUTE revoked (Helper reach), since Postgres checks
 *       EXECUTE at trigger creation, not trigger time. The example fixture's
 *       reaper is held to its 24-hour limit by the same cases. It also drops
 *       verdicts older than six hours and verdicts of a user that no longer
 *       exists, and day-old cap counters.
 *   Helper reach: EXECUTE on the three cap trigger functions and on the reaper
 *       is revoked from anon and authenticated, and no API role reaches the
 *       verdict counter table. The anonymity probe stays
 *       executable by `authenticated` alone: the shared-board UPDATE and DELETE
 *       policies call it as the querying user.
 *
 * pg_cron is optional (the demo hardening file guards it the same way the init pack does): this suite
 * never asserts on cron.
 *
 * Every case runs inside a rolled-back txn. Seeded visitors, todos, and
 * accounts never commit; the DB is left as found. Never resets / drops /
 * truncates. Skips loudly (named reason) when no DB is reachable.
 */

import { describe, expect, test } from 'bun:test'
import type { SQL } from 'bun'
import * as fc from 'fast-check'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { exampleSection } from './support/example-sql'
import { connectOrSkip } from './support/pg'
import { becomeUser, closeAfterAll, inRolledBackTxn, inSavepoint } from './support/transaction'

const MARY_ID = '11111111-1111-4111-8111-111111111111'

const FOREIGN_ROW_ID = 'bbbbbbbb-0000-4000-8000-000000000002'

/** The permissive attachment-metadata policy the hardening file drops by name. */
const PERMISSIVE_METADATA_POLICY = 'todos attachment metadata is readable by all authenticated.'

const MANIFEST = JSON.parse(
  readFileSync(join(import.meta.dir, '../pack.manifest.json'), 'utf8'),
) as { demo: string[] }
const HARDENING = MANIFEST.demo.find((name) => name.includes('hardening'))

if (HARDENING === undefined) {
  throw new Error('pack.manifest.json demo[] has no hardening file')
}
const FIXTURE_SQL = readFileSync(
  join(import.meta.dir, '../supabase/demo', HARDENING),
  'utf8',
)

const { db, reachable } = await connectOrSkip('example-public-demo')

closeAfterAll(db)

interface IPublicDemoTxn {
  tx: SQL

  /** A fresh anonymous auth.users row, backdated by an interval literal (e.g. '2 hours') for the reaper case. */
  mintVisitor: (age?: string) => Promise<string>

  /** A fresh REGISTERED (non-mary) auth.users row. */
  mintRegistered: () => Promise<string>

  /** mary's seeded row, inserted only if 0002's seed did not land locally. */
  ensureMary: () => Promise<void>

  /**
   * Become a visitor: JWT claims populate auth.uid(), then drop to the
   * authenticated role so the fixture policies apply.
   */
  become: (visitorId: string) => Promise<void>

  /** Reset to the connection's own role so bookkeeping reads bypass RLS. */
  becomeSuperuser: () => Promise<void>

  /** Seed a todo bypassing RLS, as another actor's committed write would be. */
  seedTodo: (ownerId: string, title: string) => Promise<string>

  /**
   * Run one statement inside a savepoint and report its rejection instead of
   * throwing, so a refusal leaves the surrounding transaction usable and the
   * case can still read the row back.
   */
  attempt: (run: (sp: SQL) => Promise<unknown>) => Promise<TRejection>
}

/**
 * The SQLSTATE + message of a rejected statement, or null when it succeeded.
 * Bun surfaces the SQLSTATE as `errno` on PostgresError.
 */
type TRejection = { sqlstate: string; message: string } | null

async function inTxn<T>(conn: SQL, fn: (ctx: IPublicDemoTxn) => Promise<T>): Promise<T> {
  return inRolledBackTxn(conn, async (tx) => {
    // The hardening file flips the todos bucket private rather than deleting its row (Supabase guards direct deletes on Storage tables); seed it the way 0002 does so the flip has a deterministic row to act on even when 0002's own insert has not landed on this connection.
    await tx`
      insert into storage.buckets (id, name, public)
      values ('todos', 'todos', true)
      on conflict (id) do nothing`
    await tx.unsafe(FIXTURE_SQL)

    const mint = async (anonymous: boolean, age?: string): Promise<string> => {
      const [user] = await tx`
        insert into auth.users (id, is_anonymous, created_at)
        values (gen_random_uuid(), ${anonymous}, now() - ${age ?? '0 seconds'}::interval)
        returning id`

      return user.id as string
    }

    return fn({
      tx,
      mintVisitor: (age) => mint(true, age),
      mintRegistered: () => mint(false),
      ensureMary: async () => {
        await tx`
          insert into auth.users (id, is_anonymous)
          values (${MARY_ID}::uuid, false)
          on conflict (id) do nothing`
      },
      become: async (visitorId) => {
        await becomeUser(tx, visitorId)
      },
      becomeSuperuser: async () => {
        await tx`reset role`
      },
      seedTodo: async (ownerId, title) => {
        const [todo] = await tx`
          insert into public.todos (id, user_id, title, done)
          values (gen_random_uuid(), ${ownerId}, ${title}, false)
          returning id`

        return todo.id as string
      },
      attempt: async (run) => {
        try {
          await tx.savepoint(async (sp) => {
            await run(sp as unknown as SQL)
          })

          return null
        } catch (error) {
          const pg = error as { errno?: unknown; message?: unknown }

          return {
            sqlstate: typeof pg.errno === 'string' ? pg.errno : String(pg.errno),
            message: typeof pg.message === 'string' ? pg.message : String(error),
          }
        }
      },
    })
  })
}

// MARK: - Verdict cap cases

/** The engine's largest push, which is also the server's max_batch_size. */
const FULL_BATCH = 500
const VERDICT_CAP = 1000

/** One push of `size` fresh updates of mary's row, every one of them refused; returns the verdict reasons. */
async function pushRefused(tx: SQL, size: number): Promise<string[]> {
  const mutations = Array.from({ length: size }, () => ({
    mutation_id: crypto.randomUUID(), table: 'todos', pk: FOREIGN_ROW_ID, op: 'update', columns: { title: 'hijacked' },
  }))
  const batch = { atomic: false, mutations }
  const [row] = await tx<{ resp: { verdicts: { reason?: string }[] } }[]>`
    select kizunasync.push(${batch}::jsonb, null::uuid, 1) as resp`

  return row.resp.verdicts.map((verdict) => verdict.reason ?? 'applied')
}

// MARK: - Reaper cases

/** Ages in minutes; `null` is an activity the visitor never had. */
interface IAgedUser {
  anonymous: boolean
  hasTodo: boolean
  created: number
  signedIn: number | null
  refreshed: number | null
  synced: number | null
}

const HOUR = 60

/** A minute under and a minute over each idle limit, drawn more often than any other age. */
const ageArb = fc.oneof(
  { weight: 2, arbitrary: fc.integer({ min: 0, max: 48 * HOUR }) },
  { weight: 3, arbitrary: fc.constantFrom(HOUR - 1, HOUR + 1, 6 * HOUR - 1, 6 * HOUR + 1, 24 * HOUR - 1, 24 * HOUR + 1) },
)
const laterArb = fc.option(ageArb, { nil: null, freq: 2 })
const userArb: fc.Arbitrary<IAgedUser> = fc.record({
  anonymous: fc.oneof({ weight: 5, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
  hasTodo: fc.boolean(),
  created: ageArb,
  signedIn: laterArb,
  refreshed: laterArb,
  synced: laterArb,
})
const usersArb = fc.array(userArb, { minLength: 10, maxLength: 30, size: 'max' })

const smallestAge = (user: IAgedUser): number => Math.min(user.created, ...[user.signedIn, user.refreshed, user.synced].filter((age) => age !== null))

/** Writes the users and their activity, runs the installed reaper, and reads who is left and what it returned. */
async function reap(tx: SQL, users: IAgedUser[]): Promise<{ survivors: number[]; removed: number }> {
  const rows = users.map((user, index) => ({ ...user, index, id: crypto.randomUUID() }))

  // Whatever the database already holds and the reaper takes goes first, so the second count is of these users alone.
  await tx`select public.reap_demo_visitors()`
  await tx`
    insert into auth.users (id, is_anonymous, created_at, last_sign_in_at)
    select u.id, u.anonymous, now() - make_interval(mins => u.created), now() - make_interval(mins => u."signedIn")
    from jsonb_to_recordset(${rows}::jsonb) as u (id uuid, anonymous boolean, created int, "signedIn" int)`
  await tx`
    insert into public.todos (id, user_id, title, done)
    select gen_random_uuid(), u.id, 'seeded', false
    from jsonb_to_recordset(${rows}::jsonb) as u (id uuid, "hasTodo" boolean)
    where u."hasTodo"`
  await tx`
    insert into auth.refresh_tokens (user_id, revoked, created_at, updated_at)
    select u.id, false, now() - make_interval(mins => u.refreshed), now() - make_interval(mins => u.refreshed)
    from jsonb_to_recordset(${rows}::jsonb) as u (id text, refreshed int)
    where u.refreshed is not null`
  await tx`
    insert into kizunasync._clients (client_id, user_id, last_seen)
    select gen_random_uuid(), u.id, now() - make_interval(mins => u.synced)
    from jsonb_to_recordset(${rows}::jsonb) as u (id uuid, synced int)
    where u.synced is not null`
  const [reaped] = await tx`select public.reap_demo_visitors() as removed`
  const left = await tx`
    select u.index
    from jsonb_to_recordset(${rows}::jsonb) as u (id uuid, index int)
    where exists (select 1 from auth.users a where a.id = u.id)
    order by u.index`

  return { survivors: left.map((row: { index: number }) => row.index), removed: reaped.removed as number }
}

/** Installs one reaper in a rolled-back transaction and holds it to `limitOf` for every generated population. */
async function checkReaper(conn: SQL, install: string, limitOf: (user: IAgedUser) => number): Promise<void> {
  await inRolledBackTxn(conn, async (tx) => {
    await tx.unsafe(install)
    await fc.assert(
      fc.asyncProperty(usersArb, async (users) => {
        const outcome = await inSavepoint(tx, () => reap(tx, users))
        const expected = users.flatMap((user, index) => (!user.anonymous || smallestAge(user) <= limitOf(user) ? [index] : []))

        expect(outcome).toEqual({ survivors: expected, removed: users.length - expected.length })
      }),
      { seed: 9021, numRuns: 20 },
    )

    return true
  })
}

describe.skipIf(!reachable)('demo fixture: public-demo hardening', () => {
  // MARK: - Shared board

  test("a visitor sees its own todo, the seeded demo owner's, and another registered user's", async () => {
    const seen = await inTxn(db!, async (ctx) => {
      await ctx.ensureMary()
      const visitor = await ctx.mintVisitor()
      const otherRegistered = await ctx.mintRegistered()
      const mine = await ctx.seedTodo(visitor, "visitor's todo")
      const marys = await ctx.seedTodo(MARY_ID, "mary's todo")
      const theirs = await ctx.seedTodo(otherRegistered, "other registrant's todo")

      await ctx.become(visitor)
      const [count] = await ctx.tx`
        select
          count(*) filter (where id = ${mine}::uuid)::int as own,
          count(*) filter (where id = ${marys}::uuid)::int as mary_row,
          count(*) filter (where id = ${theirs}::uuid)::int as foreign_row
        from public.todos`

      return {
        own: count.own as number,
        maryRow: count.mary_row as number,
        foreignRow: count.foreign_row as number,
      }
    })

    expect(seen).toEqual({ own: 1, maryRow: 1, foreignRow: 1 })
  })

  test("a visitor can update another anonymous visitor's todo", async () => {
    const outcome = await inTxn(db!, async (ctx) => {
      const author = await ctx.mintVisitor()
      const peer = await ctx.mintVisitor()
      const theirs = await ctx.seedTodo(author, 'before the peer edit')

      await ctx.become(peer)
      const rejection = await ctx.attempt(
        (sp) => sp`update public.todos set title = 'edited by a peer' where id = ${theirs}::uuid`,
      )

      await ctx.becomeSuperuser()
      const [row] = await ctx.tx`select title from public.todos where id = ${theirs}::uuid`

      return { rejection, title: row.title as string }
    })

    expect(outcome.rejection).toBeNull()
    expect(outcome.title).toBe('edited by a peer')
  })

  // The demo's RLS-refusal story on the public project: mary's row is readable by everyone and writable by nobody else, so the client has something real to be refused on.
  test("a visitor cannot update the seeded demo owner's todo", async () => {
    const title = await inTxn(db!, async (ctx) => {
      await ctx.ensureMary()
      const visitor = await ctx.mintVisitor()
      const hers = await ctx.seedTodo(MARY_ID, "mary's row")

      await ctx.become(visitor)
      await ctx.attempt((sp) => sp`update public.todos set title = 'hijacked' where id = ${hers}::uuid`)

      await ctx.becomeSuperuser()
      const [row] = await ctx.tx`select title from public.todos where id = ${hers}::uuid`

      return row.title as string
    })

    expect(title).toBe("mary's row")
  })

  // MARK: - Storage surface gone

  test('the todos bucket is private with no storage policies or writable helper', async () => {
    const state = await inTxn(db!, async (ctx) => {
      await ctx.becomeSuperuser()
      const [bucket] = await ctx.tx`select public from storage.buckets where id = 'todos'`
      const [objectPolicies] = await ctx.tx`
        select count(*)::int as n from pg_policies
        where schemaname = 'storage' and tablename = 'objects' and policyname like '%todo%'`
      const [attachmentPolicies] = await ctx.tx`
        select count(*)::int as n from pg_policies
        where schemaname = 'kizunasync' and tablename = 'attachments'
          and policyname = ${PERMISSIVE_METADATA_POLICY}`
      const [fn] = await ctx.tx`
        select count(*)::int as n from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'todo_image_writable'`

      return {
        bucketPublic: bucket.public as boolean,
        objectPolicies: objectPolicies.n as number,
        attachmentPolicies: attachmentPolicies.n as number,
        writableFn: fn.n as number,
      }
    })

    expect(state).toEqual({ bucketPublic: false, objectPolicies: 0, attachmentPolicies: 0, writableFn: 0 })
  })

  test('the hardening drops a permissive attachment-metadata policy a demo database carries', async () => {
    const policies = await inTxn(db!, async (ctx) => {
      await ctx.becomeSuperuser()
      await ctx.tx.unsafe(
        `create policy "${PERMISSIVE_METADATA_POLICY}" on kizunasync.attachments for select to authenticated using (true)`,
      )
      await ctx.tx.unsafe(FIXTURE_SQL)
      const rows = await ctx.tx`
        select policyname::text as name from pg_policies
        where schemaname = 'kizunasync' and tablename = 'attachments'
        order by policyname`

      return rows.map((row: { name: string }) => row.name)
    })

    expect(policies).toEqual([
      'Attachments are updatable by their owner.',
      'Attachments are visible to their owner.',
      'Attachments are writable by their owner.',
    ])
  })

  // MARK: - Accounts

  test('mary has no usable password and samuel/david are gone', async () => {
    const state = await inTxn(db!, async (ctx) => {
      await ctx.ensureMary()
      await ctx.becomeSuperuser()
      const [mary] = await ctx.tx`
        select encrypted_password is null as no_password
        from auth.users where id = ${MARY_ID}::uuid`
      const [others] = await ctx.tx`
        select count(*)::int as n from auth.users
        where email in ('samuel@kizunasync.local', 'david@kizunasync.local')`

      return { maryNoPassword: mary.no_password as boolean, othersRemaining: others.n as number }
    })

    expect(state).toEqual({ maryNoPassword: true, othersRemaining: 0 })
  })

  test("mary's foreign row is seeded once, and re-applying the hardening file keeps it single", async () => {
    const rows = await inTxn(db!, async (ctx) => {
      await ctx.becomeSuperuser()
      const read = () => ctx.tx`
        select user_id, title from public.todos
        where id = ${FOREIGN_ROW_ID}::uuid`
      const afterFirst = await read()

      await ctx.tx.unsafe(FIXTURE_SQL)

      return { afterFirst, afterSecond: await read() }
    })
    const expected = [{ user_id: MARY_ID, title: "Mary's row: you may read it, not write it" }]

    expect(rows.afterFirst).toEqual(expected)
    expect(rows.afterSecond).toEqual(expected)
  })

  // MARK: - Sizes

  test('the hardening empties over-limit labels and image paths, adds both size checks, and a second run changes nothing', async () => {
    const state = await inTxn(db!, async (ctx) => {
      await ctx.becomeSuperuser()
      const visitor = await ctx.mintVisitor()

      await ctx.tx`alter table public.todos drop constraint if exists todos_labels_size`
      await ctx.tx`alter table public.todos drop constraint if exists todos_image_path_length`
      await ctx.tx`
        insert into public.todos (id, user_id, title, labels, image_path)
        values
          (gen_random_uuid(), ${visitor}, 'big labels', array[repeat('a', 4096)], 'kept/path'),
          (gen_random_uuid(), ${visitor}, 'big path', array['kept'], repeat('p', 4096))`
      const read = async () => {
        const rows = await ctx.tx`
          select title, labels::text as labels, image_path from public.todos where user_id = ${visitor}::uuid order by title`
        const checks = await ctx.tx`
          select conname::text as name from pg_constraint
          where conrelid = 'public.todos'::regclass and conname in ('todos_labels_size', 'todos_image_path_length')
          order by conname`

        return {
          rows: rows.map((row: { title: string; labels: string; image_path: string | null }) => ({ ...row })),
          checks: checks.map((row: { name: string }) => row.name),
        }
      }

      await ctx.tx.unsafe(FIXTURE_SQL)
      const afterFirst = await read()

      await ctx.tx.unsafe(FIXTURE_SQL)

      return { afterFirst, afterSecond: await read() }
    })
    const expected = {
      rows: [
        { title: 'big labels', labels: '{}', image_path: 'kept/path' },
        { title: 'big path', labels: '{kept}', image_path: null },
      ],
      checks: ['todos_image_path_length', 'todos_labels_size'],
    }

    expect(state.afterFirst).toEqual(expected)
    expect(state.afterSecond).toEqual(expected)
  })

  // MARK: - Verdict cap

  test('two full batches of refused mutations pass and the next mutation fails the push with a retryable SQLSTATE', async () => {
    const state = await inTxn(db!, async (ctx) => {
      await ctx.ensureMary()
      const flooder = await ctx.mintVisitor()
      const peer = await ctx.mintVisitor()

      // now() is the transaction timestamp, so every push below lands in the same minute.
      await ctx.become(flooder)
      const first = await pushRefused(ctx.tx, FULL_BATCH)
      const second = await pushRefused(ctx.tx, FULL_BATCH)
      const over = await ctx.attempt((sp) => pushRefused(sp, 1))
      const flood = await ctx.attempt((sp) => pushRefused(sp, FULL_BATCH))

      await ctx.become(peer)
      const peerPush = await pushRefused(ctx.tx, 1)

      await ctx.becomeSuperuser()
      const [ledger] = await ctx.tx`select count(*)::int as n from kizunasync._verdicts where user_id = ${flooder}::uuid`

      return { batches: [...first, ...second], over, flood, peerPush, recorded: ledger.n as number }
    })
    const refusal = { sqlstate: '53400', message: expect.stringContaining('demo cap: 1000 pushed mutations per minute') }

    expect(state.batches).toEqual(Array.from({ length: VERDICT_CAP }, () => 'RLS_DENIED'))
    expect(state.over).toEqual(refusal)
    expect(state.flood).toEqual(refusal)
    expect(state.peerPush).toEqual(['RLS_DENIED'])
    expect(state.recorded).toBe(VERDICT_CAP)
  })

  test('a verdict recorded with no signed-in user is not counted', async () => {
    const recorded = await inTxn(db!, async (ctx) => {
      await ctx.becomeSuperuser()
      const [before] = await ctx.tx`select count(*)::int as n from kizunasync._verdicts`

      await ctx.tx`
        insert into kizunasync._verdicts (mutation_id, verdict)
        select gen_random_uuid(), '{}'::jsonb from generate_series(1, ${VERDICT_CAP + 1}::int)`
      const [after] = await ctx.tx`select count(*)::int as n from kizunasync._verdicts`

      return (after.n as number) - (before.n as number)
    })

    expect(recorded).toBe(VERDICT_CAP + 1)
  })

  // MARK: - Reaper

  test('reap_demo_visitors drops old verdicts and the verdicts of a removed visitor, keeps recent ones, and drops day-old counters', async () => {
    const state = await inTxn(db!, async (ctx) => {
      await ctx.becomeSuperuser()
      const gone = await ctx.mintVisitor('2 hours')
      const visitor = await ctx.mintVisitor()
      const registered = await ctx.mintRegistered()
      const verdicts = [
        { label: 'removed visitor, recent', user_id: gone, hours: 0 },
        { label: 'live visitor, recent', user_id: visitor, hours: 5 },
        { label: 'live visitor, old', user_id: visitor, hours: 7 },
        { label: 'registered user, recent', user_id: registered, hours: 0 },
        { label: 'absent user, recent', user_id: crypto.randomUUID(), hours: 0 },
        { label: 'no user, recent', user_id: null, hours: 0 },
        { label: 'no user, old', user_id: null, hours: 7 },
      ]

      await ctx.tx`
        insert into kizunasync._verdicts (mutation_id, verdict, user_id, table_name, recorded_at)
        select gen_random_uuid(), '{}'::jsonb, v.user_id, v.label, now() - make_interval(hours => v.hours)
        from jsonb_to_recordset(${verdicts}::jsonb) as v (label text, user_id uuid, hours int)`
      await ctx.tx`
        insert into public.demo_verdict_counters (user_id, minute, count)
        values (${visitor}, now() - interval '2 days', 1), (${visitor}, date_trunc('minute', now()), 1)`
      await ctx.tx`select public.reap_demo_visitors()`
      const left = await ctx.tx`
        select table_name as label from kizunasync._verdicts
        where table_name in (select v.label from jsonb_to_recordset(${verdicts}::jsonb) as v (label text))
        order by table_name`
      const [counters] = await ctx.tx`
        select count(*)::int as n from public.demo_verdict_counters where user_id = ${visitor}::uuid`
      const [users] = await ctx.tx`
        select count(*)::int as n from auth.users where id in (${gone}::uuid, ${visitor}::uuid, ${registered}::uuid)`

      return {
        left: left.map((row: { label: string }) => row.label),
        counters: counters.n as number,
        users: users.n as number,
      }
    })

    expect(state).toEqual({
      left: ['live visitor, recent', 'no user, recent', 'registered user, recent'],
      counters: 1,
      users: 2,
    })
  })

  test('reap_demo_visitors drops a todo-less visitor idle for 1h and every visitor idle for 6h, and the write-cap trigger still fires for authenticated', async () => {
    const state = await inTxn(db!, async (ctx) => {
      const idleEmpty = await ctx.mintVisitor('2 hours')
      const idleWithTodo = await ctx.mintVisitor('2 hours')

      await ctx.seedTodo(idleWithTodo, 'keeps its owner alive')
      const idleAncient = await ctx.mintVisitor('7 hours')

      await ctx.seedTodo(idleAncient, 'idle too long regardless')

      const freshVisitor = await ctx.mintVisitor()

      await ctx.become(freshVisitor)
      await ctx.seedTodo(freshVisitor, 'trips the write cap trigger')

      await ctx.becomeSuperuser()
      await ctx.tx`select public.reap_demo_visitors()`
      const [remaining] = await ctx.tx`
        select
          count(*) filter (where id = ${idleEmpty}::uuid)::int as idle_empty,
          count(*) filter (where id = ${idleWithTodo}::uuid)::int as idle_with_todo,
          count(*) filter (where id = ${idleAncient}::uuid)::int as idle_ancient
        from auth.users`
      const [counter] = await ctx.tx`
        select count(*)::int as n from public.demo_write_counters where user_id = ${freshVisitor}::uuid`

      return {
        idleEmpty: remaining.idle_empty as number,
        idleWithTodo: remaining.idle_with_todo as number,
        idleAncient: remaining.idle_ancient as number,
        writeCapFired: counter.n as number,
      }
    })

    expect(state).toEqual({ idleEmpty: 0, idleWithTodo: 1, idleAncient: 0, writeCapFired: 1 })
  })

  test('the reaper keeps every visitor with recent activity and every registered user, whatever the other timestamps say', async () => {
    await checkReaper(db!, FIXTURE_SQL, (user) => (user.hasTodo ? 6 * HOUR : HOUR))
    await checkReaper(db!, exampleSection("Reaper: a visitor's rows die with the visitor", 'Reaper schedule'), () => 24 * HOUR)
  })

  // MARK: - Helper reach

  test('both cap trigger functions are unreachable while the anonymity probe stays executable', async () => {
    const state = await inTxn(db!, async (ctx) => {
      await ctx.becomeSuperuser()
      const [grants] = await ctx.tx`
        select
          has_function_privilege('anon', 'public.todo_owner_is_anonymous(uuid)', 'execute') as probe_anon,
          has_function_privilege('authenticated', 'public.todo_owner_is_anonymous(uuid)', 'execute') as probe_authenticated,
          has_function_privilege('authenticated', 'public.todos_enforce_row_cap()', 'execute') as row_cap_authenticated,
          has_function_privilege('authenticated', 'public.todos_enforce_write_cap()', 'execute') as write_cap_authenticated`

      return {
        probeAnon: grants.probe_anon as boolean,
        probeAuthenticated: grants.probe_authenticated as boolean,
        rowCapAuthenticated: grants.row_cap_authenticated as boolean,
        writeCapAuthenticated: grants.write_cap_authenticated as boolean,
      }
    })

    expect(state).toEqual({
      probeAnon: false,
      probeAuthenticated: true,
      rowCapAuthenticated: false,
      writeCapAuthenticated: false,
    })
  })

  test('the verdict cap runs as its definer and no API role reaches its function or its counter table', async () => {
    const state = await inTxn(db!, async (ctx) => {
      await ctx.becomeSuperuser()
      await ctx.tx`grant all on public.demo_verdict_counters to anon, authenticated, service_role`
      await ctx.tx.unsafe(FIXTURE_SQL)
      const [fn] = await ctx.tx`
        select
          p.prosecdef as definer,
          p.proconfig as config,
          has_function_privilege('public', p.oid, 'execute') as public,
          has_function_privilege('anon', p.oid, 'execute') as anon,
          has_function_privilege('authenticated', p.oid, 'execute') as authenticated
        from pg_proc p
        where p.oid = 'public.verdicts_enforce_cap()'::regprocedure`
      const grants = await ctx.tx`
        select grantee from information_schema.role_table_grants
        where table_schema = 'public' and table_name = 'demo_verdict_counters'
          and grantee in ('PUBLIC', 'anon', 'authenticated', 'service_role')`
      const [table] = await ctx.tx`
        select relrowsecurity as rls from pg_class where oid = 'public.demo_verdict_counters'::regclass`

      return { fn: { ...fn }, grants: grants.length, rls: table.rls as boolean }
    })

    expect(state).toEqual({
      fn: { definer: true, config: ['search_path=""'], public: false, anon: false, authenticated: false },
      grants: 0,
      rls: true,
    })
  })

  // Supabase's default privileges grant EXECUTE on a new function in `public` to each API role by name, which a revoke from PUBLIC leaves in place; the explicit grant stands in for that entry before the hardening file runs again.
  test('the reaper is executable by no API role, even with an explicit EXECUTE grant in place', async () => {
    const state = await inTxn(db!, async (ctx) => {
      await ctx.becomeSuperuser()
      await ctx.tx`grant execute on function public.reap_demo_visitors() to anon, authenticated`
      await ctx.tx.unsafe(FIXTURE_SQL)
      const [grants] = await ctx.tx`
        select
          has_function_privilege('anon', 'public.reap_demo_visitors()', 'execute') as reaper_anon,
          has_function_privilege('authenticated', 'public.reap_demo_visitors()', 'execute') as reaper_authenticated`

      return { reaperAnon: grants.reaper_anon as boolean, reaperAuthenticated: grants.reaper_authenticated as boolean }
    })

    expect(state).toEqual({ reaperAnon: false, reaperAuthenticated: false })
  })
})
