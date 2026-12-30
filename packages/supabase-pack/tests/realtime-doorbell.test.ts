/**
 * The realtime doorbell against real Postgres: the layer the corpus can't reach.
 *
 * 0001_kizuna_init.sql enables RLS on realtime.messages with a SELECT policy
 * (receive only). The SECURITY DEFINER trackers emit via realtime.send; they do
 * not need an INSERT policy for `authenticated`. A transaction rings each
 * table's topic once however many of its rows it writes, and kizunasync:clients
 * once however many registrations it writes. The table of roles, extensions,
 * topics and commands grants the API roles select, insert, update and delete on
 * the messages inside its transaction, the first three as a Supabase project
 * does, so the policy alone decides. Each case rolls back, so the DB is
 * untouched. Skips loudly (named reason) when no DB is reachable.
 */

import { describe, expect, test } from 'bun:test'
import type { SQL } from 'bun'
import { connectOrSkip } from './support/pg'
import { actAs, closeAfterAll, inRolledBackTxn } from './support/transaction'

// Probe connectivity once up front so the skip is a loud, named reason.
const { db, reachable } = await connectOrSkip('realtime-doorbell')

closeAfterAll(db)

/**
 * Update a todo the actor owns, as that actor under a real JWT and the
 * authenticated role (so the tracker's realtime.send runs under RLS), then return
 * how many NEW kizunasync:todos doorbells landed (after − before). The delta, not the
 * absolute count, is the verdict: realtime.messages may already hold committed
 * doorbells from earlier writes, so a raw count gives a false pass. All in a
 * rolled-back txn.
 */
async function ringDeltaAfterOwnUpdate(conn: SQL): Promise<number> {
  return inRolledBackTxn(conn, async (tx) => {
    const [actor] = await tx`
      insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`

    // The fixture insert skips the capture triggers, so the update below is the first write of this transaction to ring kizunasync:todos.
    await tx`set local session_replication_role = replica`
    const [todo] = await tx`
      insert into public.todos (id, user_id, title, done)
      values (gen_random_uuid(), ${actor.id}, 'doorbell row', false)
      returning id`

    await tx`set local session_replication_role = origin`
    const doorbells = tx`
      select count(*)::int as n
      from realtime.messages
      where topic = 'kizunasync:todos' and extension = 'broadcast' and event = 'changed'`
    const [before] = await doorbells

    // Become the actor: request JWT claims populate auth.uid(), then drop to the authenticated role so the AFTER-UPDATE tracker emits the doorbell under the same RLS the real client hits.
    await actAs(tx, actor.id as string)

    await tx`update public.todos set done = true where id = ${todo.id}::uuid`

    await tx`reset role`
    const [after] = await tx`
      select count(*)::int as n
      from realtime.messages
      where topic = 'kizunasync:todos' and extension = 'broadcast' and event = 'changed'`

    return after.n - before.n
  })
}

describe.skipIf(!reachable)('the realtime doorbell rings on an owned write', () => {
  test('an UPDATE to your OWN todo lands a NEW kizunasync:todos broadcast in realtime.messages', async () => {
    const rings = await ringDeltaAfterOwnUpdate(db!)

    expect(rings).toBeGreaterThan(0)
  })

  test('authenticated may receive kizunasync broadcasts and must not send them', async () => {
    const conn = db!
    const policies = await conn<{ polname: string; cmd: string }[]>`
      select pol.polname, pol.polcmd as cmd
      from pg_policy pol
      join pg_class rel on rel.oid = pol.polrelid
      join pg_namespace nsp on nsp.oid = rel.relnamespace
      where nsp.nspname = 'realtime'
        and rel.relname = 'messages'
        and pol.polname like 'kizunasync wakeup%'`

    expect(policies.map((p) => p.polname).sort()).toEqual(['kizunasync wakeup receive'])
    expect(policies[0]?.cmd).toBe('r')

    let insertDenied = false

    try {
      await inRolledBackTxn(conn, async (tx) => {
        const [actor] = await tx`
          insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`

        await actAs(tx, actor.id as string)

        try {
          await tx`
            insert into realtime.messages (topic, extension, payload, event)
            values ('kizunasync:todos', 'broadcast', '{}'::jsonb, 'changed')`
        } catch {
          insertDenied = true
        }
        return true
      })
    } catch {
      insertDenied = true
    }
    expect(insertDenied).toBe(true)
  })
})

// MARK: - One doorbell per topic per transaction

const PROBE_TABLE = '_doorbell_probe'

const BUCKETS = [{ table: 'todos', params: {} }]

/** The `changed` broadcasts on `topic` that `tx` sees in realtime.messages. */
async function countDoorbells(tx: SQL, topic: string): Promise<number> {
  const [row] = await tx`
    select count(*)::int as n
    from realtime.messages
    where topic = ${topic} and extension = 'broadcast' and event = 'changed'`

  return (row as { n: number }).n
}

describe.skipIf(!reachable)('a transaction rings each topic once', () => {
  test('many rows of two synced tables written in one transaction land one broadcast per table', async () => {
    const rings = await inRolledBackTxn(db!, async (tx) => {
      const [actor] = await tx`
        insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`

      await tx.unsafe(`create table public.${PROBE_TABLE} (id uuid primary key default gen_random_uuid(), n integer not null)`)
      await tx`insert into kizunasync._config (table_name, sync_mode) values (${PROBE_TABLE}, 'read-write')`
      await tx.unsafe(`
        create trigger kizunasync_track_change after insert or update on public.${PROBE_TABLE}
        for each row execute function kizunasync.track_change()`)
      await tx.unsafe(`
        create trigger kizunasync_track_delete after delete on public.${PROBE_TABLE}
        for each row execute function kizunasync.track_delete()`)
      await tx.unsafe(`
        create trigger kizunasync_track_truncate before truncate on public.${PROBE_TABLE}
        for each statement execute function kizunasync.track_truncate()`)
      const todosBefore = await countDoorbells(tx, 'kizunasync:todos')
      const probeBefore = await countDoorbells(tx, `kizunasync:${PROBE_TABLE}`)
      const [first, second] = await tx`
        insert into public.todos (user_id, title)
        select ${actor.id}::uuid, 'doorbell row ' || g from generate_series(1, 3) as g
        returning id`

      await tx`update public.todos set done = true where id = ${first.id}::uuid`
      await tx`delete from public.todos where id = ${second.id}::uuid`
      await tx.unsafe(`insert into public.${PROBE_TABLE} (n) select g from generate_series(1, 4) as g`)
      await tx.unsafe(`update public.${PROBE_TABLE} set n = n + 10 where n = 2`)
      await tx.unsafe(`delete from public.${PROBE_TABLE} where n = 1`)

      return {
        todos: (await countDoorbells(tx, 'kizunasync:todos')) - todosBefore,
        probe: (await countDoorbells(tx, `kizunasync:${PROBE_TABLE}`)) - probeBefore,
      }
    })

    expect(rings).toEqual({ todos: 1, probe: 1 })
  })

  test('two registrations written in one transaction land one kizunasync:clients broadcast', async () => {
    const rings = await inRolledBackTxn(db!, async (tx) => {
      const [actor] = await tx`
        insert into auth.users (id, is_anonymous) values (gen_random_uuid(), true) returning id`
      const before = await countDoorbells(tx, 'kizunasync:clients')

      await actAs(tx, actor.id as string)
      await tx`select kizunasync.pull(${BUCKETS}::jsonb, '0', 1, 10, ${crypto.randomUUID()}::uuid)`
      await tx`select kizunasync.pull(${BUCKETS}::jsonb, '0', 1, 10, ${crypto.randomUUID()}::uuid)`
      await tx`reset role`
      const [registrations] = await tx`
        select count(*)::int as n from kizunasync._clients where user_id = ${actor.id}::uuid`

      return {
        registrations: (registrations as { n: number }).n,
        rings: (await countDoorbells(tx, 'kizunasync:clients')) - before,
      }
    })

    expect(rings).toEqual({ registrations: 2, rings: 1 })
  })
})

// MARK: - Who may read and write a wakeup

const ROLES = ['anon', 'authenticated'] as const

const EXTENSIONS = ['broadcast', 'presence', 'postgres_changes'] as const

const TOPICS = ['kizunasync:todos', 'kizunasync:clients', 'kizunasync:', 'kizunasync', 'KIZUNASYNC:todos', 'ksync:todos', 'xkizunasync:todos', '']

const COMMANDS = ['select', 'insert', 'update', 'delete'] as const

const CELLS = ROLES.flatMap((role) => EXTENSIONS.flatMap((extension) => TOPICS.flatMap((topic) => COMMANDS.map((command) => ({ role, extension, topic, command })))))

/** Seeds one message, runs the command on the topic as the role, and undoes both, so no cell reads another's message. */
const PROBE_FUNCTION = `
  create function pg_temp.probe_wakeup(p_role text, p_extension text, p_topic text, p_command text) returns text language plpgsql as $$
  declare
    v_id      uuid := gen_random_uuid();
    v_rows    bigint;
    v_outcome text;
  begin
    begin
      insert into realtime.messages (id, topic, extension, payload, event) values (v_id, p_topic, p_extension, '{}'::jsonb, 'seeded');
      perform set_config('realtime.topic', p_topic, true);
      execute format('set local role %I', p_role);
      begin
        if p_command = 'select' then
          perform 1 from realtime.messages where id = v_id;
        elsif p_command = 'insert' then
          insert into realtime.messages (topic, extension, payload, event) values (p_topic, p_extension, '{}'::jsonb, 'sent');
        elsif p_command = 'update' then
          update realtime.messages set event = 'rewritten' where id = v_id;
        else
          delete from realtime.messages where id = v_id;
        end if;
        get diagnostics v_rows = row_count;
        v_outcome := v_rows || ' rows';
      exception when insufficient_privilege then
        v_outcome := 'refused';
      end;
      raise exception using errcode = 'UNDO1';
    exception when sqlstate 'UNDO1' then
      null;
    end;
    return v_outcome;
  end $$
`

describe.skipIf(!reachable)('only a signed-in client receives a wakeup and no client sends one', () => {
  test('the wakeup policy lets authenticated read kizunasync broadcasts and lets no API role write any message', async () => {
    const outcomes = await inRolledBackTxn(db!, async (tx) => {
      await tx.unsafe('grant usage on schema realtime to anon, authenticated; grant select, insert, update, delete on realtime.messages to anon, authenticated')
      await tx.unsafe(PROBE_FUNCTION)
      const rows = await tx`
        select pg_temp.probe_wakeup(c.role, c.extension, c.topic, c.command) as outcome
        from jsonb_array_elements(${CELLS}::jsonb) with ordinality as e(cell, ord),
          jsonb_to_record(e.cell) as c(role text, extension text, topic text, command text)
        order by e.ord`

      return rows.map((row: { outcome: string }) => row.outcome)
    })
    const answered = CELLS.map((cell, index) => ({ ...cell, outcome: cell.command !== 'select' && outcomes[index] === '0 rows' ? 'refused' : outcomes[index] }))

    expect(answered).toEqual(CELLS.map((cell) => {
      const receives = cell.role === 'authenticated' && cell.extension === 'broadcast' && cell.topic.startsWith('kizunasync:')

      if (cell.command !== 'select') {
        return { ...cell, outcome: 'refused' }
      }
      return { ...cell, outcome: receives ? '1 rows' : '0 rows' }
    }))
  })
})
