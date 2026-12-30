/**
 * For Postgres suites that hold sessions of their own: opening and closing one,
 * acting as a user on it, creating an owned table, minting a team member,
 * reading the newest sequence and clearing a table's bookkeeping. Every session is a separate client limited
 * to one connection, so it has its own backend and its own transaction.
 */

import { SQL } from 'bun'
import { DB_URL } from './pg'
import { actAs, insertUser, type TConn } from './transaction'
import { captureTriggersSql } from './triggers'

type TSession = { readonly pool: SQL; readonly conn: TConn }

const BOOKKEEPING = ['_changelog', '_tombstones', '_bucket_grants', '_row_hlc', '_config'] as const

async function openSession(): Promise<TSession> {
  const pool = new SQL(DB_URL, { max: 1 })
  const conn = await pool.reserve()

  return { pool, conn }
}

async function closeSession({ pool, conn }: TSession): Promise<void> {
  conn.release()
  await pool.end()
}

/** Runs `body` on a session of its own, closed whatever the body does. */
export async function withSession<T>(body: (conn: TConn) => Promise<T>): Promise<T> {
  const session = await openSession()

  try {
    return await body(session.conn)
  } finally {
    await closeSession(session)
  }
}

/** Sessions a case holds open together. `closeAll` rolls each one back first, since an open writer blocks whatever cleans up after it. */
export function createSessionPool(): { connect: () => Promise<TConn>; closeAll: () => Promise<void> } {
  const sessions: TSession[] = []

  return {
    connect: async () => {
      const session = await openSession()

      sessions.push(session)

      return session.conn
    },
    closeAll: async () => {
      for (const session of sessions.splice(0)) {
        await session.conn`rollback`.catch(() => undefined)
        await closeSession(session)
      }
    },
  }
}

/** Opens a transaction as `sub`: claims and role are transaction-local, and in autocommit they revert with their own statement. */
export async function beginAs(conn: TConn, sub: string): Promise<void> {
  await conn`begin`
  await actAs(conn, sub)
}

/** Runs `body` as `sub` in one transaction on a session of its own, which `end` closes; `setup` runs first, as the connecting role. */
export async function asUser<T>(sub: string, body: (conn: SQL) => Promise<T>, options?: { end?: 'commit' | 'rollback'; setup?: (conn: SQL) => Promise<void> }): Promise<T> {
  return withSession(async (conn) => {
    await conn`begin`

    try {
      await options?.setup?.(conn as unknown as SQL)
      await actAs(conn, sub)
      const out = await body(conn as unknown as SQL)

      await (options?.end === 'rollback' ? conn`rollback` : conn`commit`)

      return out
    } catch (error) {
      await conn`rollback`.catch(() => undefined)

      throw error
    }
  })
}

/** A new user, not anonymous, with a membership row in `public.<table>` for each of `teams`; resolves to the user's id. */
export async function mintMember(db: SQL, table: string, ...teams: string[]): Promise<string> {
  const id = await insertUser(db, { anonymous: false })

  for (const team of teams) {
    await db.unsafe(`insert into public.${table} (user_id, team_id) values ($1, $2)`, [id, team])
  }

  return id
}

/** The highest seq on either ledger: a cursor at or above every reap horizon, below every change written next. */
export async function sequenceTop(db: SQL): Promise<string> {
  const [top] = await db`
    select coalesce(max(seq), 0)::text as seq
    from (select seq from kizunasync._changelog union all select seq from kizunasync._tombstones) s`

  return top.seq as string
}

/**
 * Drops and recreates `public.<table>` as `(id, user_id, title)`, open to every
 * signed-in session under `policy`, whose `with check` is `check`, with the three
 * capture triggers. The caller registers it in `_config`.
 */
export async function provisionOwnedTable(conn: SQL, options: { table: string; policy: string; check?: string }): Promise<void> {
  const { table, policy, check = 'true' } = options

  await conn.unsafe(`
    drop table if exists public.${table} cascade;
    create table public.${table} (
      id uuid primary key,
      user_id uuid not null,
      title text not null
    );
    alter table public.${table} enable row level security;
    grant select, insert, update, delete on public.${table} to authenticated;
    create policy ${policy} on public.${table} for all to authenticated
      using (true) with check (${check});
    ${captureTriggersSql(table)}
  `)
}

/** Deletes what the pack recorded for `tables`, their `_config` rows included. */
export async function purgeBookkeeping(db: SQL, tables: readonly string[]): Promise<void> {
  for (const table of tables) {
    for (const ledger of BOOKKEEPING) {
      await db.unsafe(`delete from kizunasync.${ledger} where table_name = $1`, [table])
    }
  }
}
