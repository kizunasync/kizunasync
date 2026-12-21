// MARK: - The push and pull RPCs over SQL, with a faulty network
// Calls the pack's functions as a signed-in user. With `faults`, some requests
// never leave, and some pushes commit but their reply never arrives.

import { appendFileSync } from 'node:fs'
import { SQL } from 'bun'
import type { IProtocolRemote, TPullResponse, TPushResponse } from '@kizunasync/core'
import { DB_URL } from './pg'

const DROPPED = 0.1
const REPLY_LOST = 0.2
const REPLY_SLOW = 0.2

const lost = (what: string): Error => Object.assign(new Error(what), { retryable: true })

export function sqlRemote(input: { user: string; faults: boolean }): IProtocolRemote {
  const db = new SQL(DB_URL, { max: 1 })
  let queue: Promise<unknown> = Promise.resolve()

  // One connection, one transaction at a time.
  const asUser = <T>(body: (tx: SQL) => Promise<T>): Promise<T> => {
    const run = queue.then(() =>
      db.begin(async (tx) => {
        const claims = JSON.stringify({ sub: input.user, role: 'authenticated' })

        await tx`select set_config('request.jwt.claims', ${claims}, true)`
        await tx`set local role authenticated`

        return body(tx as unknown as SQL)
      }),
    )

    queue = run.catch(() => undefined)

    return run as Promise<T>
  }

  return {
    pull: async (request) => {
      if (input.faults && Math.random() < DROPPED) {
        throw lost('request dropped')
      }
      return asUser(async (tx) => {
        const [row] = await tx`
          select kizunasync.pull(${request.buckets}::jsonb, ${request.cursor}, ${request.schema_version},
            ${request.limit ?? 500}, ${request.client_id ?? null}::uuid) as resp`

        return row.resp as TPullResponse
      })
    },
    push: async (request) => {
      const fault = input.faults ? Math.random() : 1

      if (fault < DROPPED) {
        throw lost('request dropped')
      }
      const response = await asUser(async (tx) => {
        const [row] = await tx`
          select kizunasync.push(${request.batch}::jsonb, ${request.last_mutation_id ?? null}::uuid,
            ${request.schema_version}, ${request.client_id ?? null}::uuid) as resp`

        return row.resp as TPushResponse
      })

      // The transaction above is committed from here on.
      if (fault < DROPPED + REPLY_LOST) {
        if (process.env.KZ_FAULT_LOG !== undefined) {
          appendFileSync(process.env.KZ_FAULT_LOG, 'reply-lost\n')
        }
        throw lost('reply lost after commit')
      }
      if (fault < DROPPED + REPLY_LOST + REPLY_SLOW) {
        await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 250))
      }
      return response
    },
  }
}
