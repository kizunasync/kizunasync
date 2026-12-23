/**
 * Postgres suites that must leave the database as they found it run each case
 * inside a transaction that always rolls back. Role switches, SQLSTATE reads,
 * and connection teardown live here so a leftover role or a committed write
 * cannot leak into a later file. Bun runs a file's root-level hooks in the
 * run-wide root scope, so `closeAfterAll` takes a suite's cleanup as an
 * argument: a separate hook could run after the connection has closed.
 */

import { afterAll } from 'bun:test'
import type { SQL, TransactionSQL } from 'bun'

export type TConn = Awaited<ReturnType<SQL['reserve']>>

export interface IVerdict {
  mutation_id: string
  verdict: 'applied' | 'rejected'
  reason?: string
  server_row?: Record<string, unknown> | null
}

class Rollback extends Error {}

/** Ends `db` after `cleanup`, and does nothing when the suite never connected. */
export function closeAfterAll(db: SQL | null, cleanup?: () => Promise<void>): void {
  afterAll(async () => {
    if (db === null) {
      return
    }
    if (cleanup !== undefined) {
      await cleanup()
    }
    await db.end()
  })
}

/** Run `body` in a transaction that always rolls back, returning what it captured. */
export async function inRolledBackTxn<T>(conn: SQL, body: (tx: TransactionSQL) => Promise<T>): Promise<T> {
  let captured: T | undefined

  try {
    await conn.begin(async (tx) => {
      captured = await body(tx)

      throw new Rollback()
    })
  } catch (error) {
    if (!(error instanceof Rollback)) {
      throw error
    }
  }
  if (captured === undefined) {
    throw new Error('the transaction captured no result')
  }
  return captured
}

/** Runs `body` inside a savepoint of the open transaction on `conn`, and rolls back whatever it wrote. */
export async function inSavepoint<T>(conn: SQL | TConn, body: () => Promise<T>): Promise<T> {
  await conn`savepoint kz_case`

  try {
    return await body()
  } finally {
    await conn`rollback to savepoint kz_case`
    await conn`release savepoint kz_case`
  }
}

/** Sets the request JWT to `sub` and drops to the authenticated role. */
export async function actAs(tx: SQL | TConn, sub: string): Promise<void> {
  await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub, role: 'authenticated' })}, true)`
  await tx`set local role authenticated`
}

/** Resets the role, then acts as `sub`. */
export async function becomeUser(tx: SQL | TConn, sub: string): Promise<void> {
  await tx`reset role`
  await actAs(tx, sub)
}

/** A fresh auth.users row: anonymous unless `options.anonymous` is false. */
export async function insertUser(tx: SQL, options?: { anonymous?: boolean }): Promise<string> {
  const anonymous = options?.anonymous ?? true
  const [user] = await tx`
    insert into auth.users (id, is_anonymous) values (gen_random_uuid(), ${anonymous})
    returning id::text as id`

  return (user as { id: string }).id
}

/** Bun's SQL client carries the Postgres SQLSTATE on `errno`. */
export function sqlstateOf(error: unknown): string | null {
  if (!(error instanceof Error) || !('errno' in error)) {
    return null
  }

  return typeof error.errno === 'string' ? error.errno : null
}
