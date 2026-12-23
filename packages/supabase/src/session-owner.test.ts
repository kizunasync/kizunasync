// MARK: - The owner of a request

/**
 * A write queued by one user never leaves under another user's session. The
 * account changes while the engine's request waits in the page, between the
 * check the engine made and the session read of the RPC remote.
 */

import { describe, expect, test } from 'bun:test'
import type { SupabaseClient } from '@supabase/supabase-js'
import { defineConfig, type IKizunaSync } from '@kizunasync/core'
import { EMPTY_PULL, MEMORY_STORE } from '@kizunasync/core/fakes'
import { createSupabaseKizunaSync, type ISupabaseKizunaSyncOptions } from './create-supabase-kizunasync'

const CONFIG = defineConfig({ realtimeWakeups: false, tables: { todos: { sync: 'read-write' } } })

const tokenOf = (sub: string): string => `h.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.s`
const subjectOf = (token: string): string => (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { sub: string }).sub

const USER_A = tokenOf('user-a')
const USER_B = tokenOf('user-b')

type TListener = (event: string, session: { access_token: string } | null) => void

/** One RPC as it left the device. */
type TSent = { fn: string; as: string; authorization: string | null }

/** Settles every callback queued so far. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * An auth whose next session reads are scripted, over a PostgREST fake that
 * sends each RPC as supabase-js does: under the `Authorization` header already
 * set, else under the session current at send time.
 */
const createFakeSupabase = () => {
  const listeners: TListener[] = []
  const sent: TSent[] = []
  const state = {
    token: USER_A as string | null,
    reads: [] as Array<() => Promise<string | null> | string | null>,
    anonymousSignIns: 0,
  }
  const sessionOf = (token: string | null) => (token === null ? null : { access_token: token, user: { id: subjectOf(token) } })

  const rpc = (fn: string, args: { batch?: { mutations: Array<{ mutation_id: string }> } }) => {
    let authorization: string | null = null
    const send = () => {
      const token = authorization === null ? state.token : authorization.replace('Bearer ', '')

      sent.push({ fn, as: token === null ? 'anon' : subjectOf(token), authorization })
      const data = fn === 'push' ? { verdicts: args.batch!.mutations.map((mutation) => ({ mutation_id: mutation.mutation_id, verdict: 'applied' })) } : EMPTY_PULL

      return Promise.resolve({ data, error: null })
    }
    const builder = {
      setHeader: (name: string, value: string) => {
        if (name === 'Authorization') {
          authorization = value
        }
        return builder
      },
      abortSignal: () => send(),
      then: (resolve: (result: unknown) => unknown, reject: (reason: unknown) => unknown) => send().then(resolve, reject),
    }

    return builder
  }

  const client = {
    supabaseUrl: 'https://abc.supabase.co',
    supabaseKey: 'pub-key',
    auth: {
      getSession: async () => {
        const read = state.reads.shift()
        const token = read === undefined ? state.token : await read()

        return { data: { session: sessionOf(token) } }
      },
      refreshSession: async () => ({ data: { session: null }, error: { name: 'AuthSessionMissingError', message: 'no session' } }),
      signInAnonymously: async () => {
        state.anonymousSignIns += 1
        state.token = tokenOf('anonymous')

        return { data: { user: { id: 'anonymous' } }, error: null }
      },
      onAuthStateChange: (listener: TListener) => {
        listeners.push(listener)

        return { data: { subscription: { unsubscribe: () => undefined } } }
      },
    },
    schema: () => ({ rpc }),
  } as unknown as SupabaseClient

  // The session changes, and with `announce` the auth listener says so.
  const become = (token: string | null, announce = false): string | null => {
    state.token = token

    if (announce) {
      for (const listener of listeners) {
        listener(token === null ? 'SIGNED_OUT' : 'SIGNED_IN', token === null ? null : { access_token: token })
      }
    }
    return token
  }

  // The gate's read answers user A; the read after it is `next`.
  const afterTheGate = (next: () => Promise<string | null> | string | null): void => {
    state.reads.push(() => USER_A, next)
  }

  return { client, state, sent, become, afterTheGate }
}

/** A client that holds one unsent write of user A. */
const openWithQueuedWrite = async (options: Partial<ISupabaseKizunaSyncOptions> = {}) => {
  const supabase = createFakeSupabase()
  const kizunasync = createSupabaseKizunaSync({
    supabase: supabase.client,
    driver: MEMORY_STORE,
    config: CONFIG,
    pollIntervalMs: 0,
    inspector: false,
    shouldSyncAutomatically: () => false,
    foreground: { subscribe: () => () => undefined },
    ...options,
  })

  await kizunasync.from('todos').insert({ id: 'todo-a', title: 'written by user A' })
  await settle()

  return { supabase, kizunasync }
}

const close = async (kizunasync: IKizunaSync): Promise<void> => {
  await kizunasync.getCheckpoint()
  kizunasync.dispose()
}

const ROUNDS = [
  { name: 'push', run: (kizunasync: IKizunaSync) => kizunasync.pushOnce() },
  { name: 'pull', run: (kizunasync: IKizunaSync) => kizunasync.pullOnce() },
] as const

describe.each(ROUNDS)('a $name of a store that belongs to user A', ({ run }) => {
  test('carries the token it was compared with', async () => {
    const { supabase, kizunasync } = await openWithQueuedWrite()

    await run(kizunasync)

    expect(supabase.sent.map(({ as, authorization }) => [as, authorization])).toEqual([['user-a', `Bearer ${USER_A}`]])
    await close(kizunasync)
  })

  test('is not sent when the account switches before the session read', async () => {
    const { supabase, kizunasync } = await openWithQueuedWrite()

    supabase.afterTheGate(() => supabase.become(USER_B))

    await expect(run(kizunasync)).rejects.toMatchObject({ code: 'AUTH_SESSION_MISSING', message: expect.stringContaining('another user') })
    await settle()

    expect(supabase.sent).toEqual([])
    expect((await kizunasync.getCheckpoint()).softBlockReason).toBe('identity_changed')
    expect(await kizunasync.getOutboxDepth()).toBe(1)
    await close(kizunasync)
  })

  test('is not sent when the auth event reaches the engine before the session read', async () => {
    const { supabase, kizunasync } = await openWithQueuedWrite()

    supabase.afterTheGate(async () => {
      supabase.become(USER_B, true)
      await settle()

      return USER_B
    })

    await expect(run(kizunasync)).rejects.toMatchObject({ code: 'AUTH_SESSION_MISSING' })
    expect(supabase.sent).toEqual([])
    await close(kizunasync)
  })

  test('signs nobody in anonymously when the user signs out mid-round', async () => {
    const { supabase, kizunasync } = await openWithQueuedWrite({ anonymousSignIn: true })

    supabase.afterTheGate(() => supabase.become(null, true))

    await expect(run(kizunasync)).rejects.toMatchObject({ code: 'AUTH_SESSION_MISSING' })
    expect(supabase.state.anonymousSignIns).toBe(0)
    expect(supabase.sent).toEqual([])
    await close(kizunasync)
  })

  test('lets a reset() queued behind it finish', async () => {
    const { supabase, kizunasync } = await openWithQueuedWrite()
    const read = Promise.withResolvers<string | null>()
    let isReading = false

    supabase.afterTheGate(() => {
      isReading = true

      return read.promise
    })
    const round = run(kizunasync).then(
      () => 'sent',
      () => 'refused',
    )

    while (!isReading) {
      await settle()
    }
    const reset = kizunasync.reset()

    await settle()
    read.resolve(supabase.become(USER_B))

    expect(await round).toBe('refused')
    await reset
    expect(supabase.sent).toEqual([])
    await close(kizunasync)
  })
})
