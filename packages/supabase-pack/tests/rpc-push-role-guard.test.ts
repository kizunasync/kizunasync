/**
 * A guard of a project that names `current_user`, against real Postgres. A push
 * runs the project's triggers as `kizunasync_rls`, so a guard that lists
 * `authenticated` and `anon` alone refuses a direct write and lets the same
 * change through a push. Listing `kizunasync_rls` too refuses both. Every case
 * rolls back. Skips loudly when no DB is reachable.
 */

import { describe, expect, test } from 'bun:test'
import type { SQL } from 'bun'
import { connectOrSkip } from './support/pg'
import { actAs, closeAfterAll, inRolledBackTxn, insertUser, sqlstateOf, type IVerdict } from './support/transaction'
import { captureTriggersSql } from './support/triggers'

const { db, reachable } = await connectOrSkip('rpc-push-role-guard')

closeAfterAll(db)

const TABLE = '_role_guard'

interface IAnswers {
  direct: string | null
  pushed: string
  plan: string
}

/** A table whose trigger refuses a plan change by `roles`, holding one row of a new user. */
async function seedGuarded(tx: SQL, roles: string): Promise<{ user: string; pk: string }> {
  await tx.unsafe(`
    create table public.${TABLE} (id uuid primary key, plan text not null);
    alter table public.${TABLE} enable row level security;
    grant select, insert, update, delete on public.${TABLE} to authenticated;
    create policy role_guard_all on public.${TABLE} for all to authenticated using (true) with check (true);
    create function public.${TABLE}_refuse() returns trigger language plpgsql set search_path = '' as $$
    begin
      if current_user in (${roles}) and new.plan is distinct from old.plan then
        raise exception 'the plan is set by the server';
      end if;
      return new;
    end $$;
    create trigger ${TABLE}_refuse before update on public.${TABLE} for each row execute function public.${TABLE}_refuse();
    ${captureTriggersSql(TABLE)}
  `)
  await tx`
    insert into kizunasync._config (table_name, sync_mode, bucket_column, min_schema_version, register_clients)
    values (${TABLE}, 'read-write', null, 1, false)`
  const user = await insertUser(tx)
  const pk = crypto.randomUUID()

  await tx.unsafe(`insert into public.${TABLE} (id, plan) values ($1, 'free')`, [pk])

  return { user, pk }
}

/** A direct update of the plan and then the same change pushed, both as the signed-in user. */
async function writePlan(roles: string): Promise<IAnswers> {
  return inRolledBackTxn(db!, async (tx) => {
    const { user, pk } = await seedGuarded(tx, roles)
    const batch = { atomic: false, mutations: [{ mutation_id: crypto.randomUUID(), table: TABLE, pk, op: 'update', columns: { plan: 'paid' } }] }

    await actAs(tx, user)
    let direct: string | null = null

    try {
      await tx.savepoint((sp) => sp.unsafe(`update public.${TABLE} set plan = 'paid' where id = $1`, [pk]))
    } catch (error) {
      direct = sqlstateOf(error)
    }
    const [row] = await tx`select kizunasync.push(${batch}::jsonb, null::uuid, 1) as resp`

    await tx`reset role`
    const [stored] = await tx.unsafe(`select plan from public.${TABLE} where id = $1`, [pk])

    return { direct, pushed: (row.resp as { verdicts: IVerdict[] }).verdicts[0]!.verdict, plan: (stored as { plan: string }).plan }
  })
}

describe.skipIf(!reachable)('a guard that names current_user', () => {
  test('naming authenticated and anon alone refuses a direct write and lets the push apply it', async () => {
    const answers = await writePlan(`'authenticated', 'anon'`)

    expect(answers).toEqual({ direct: 'P0001', pushed: 'applied', plan: 'paid' })
  })

  test('naming kizunasync_rls too refuses the direct write and the push', async () => {
    const answers = await writePlan(`'authenticated', 'anon', 'kizunasync_rls'`)

    expect(answers).toEqual({ direct: 'P0001', pushed: 'rejected', plan: 'free' })
  })
})
