/// <reference types="bun" />
import '../happydom'
import { describe, expect, mock, test } from 'bun:test'

// MARK: - Fake router and Supabase client

const SIGN_IN_ANSWERS = {
  session: () => Promise.resolve({ data: { session: { access_token: 'token' } }, error: null }),
  error: () => Promise.resolve({ data: { session: null }, error: new Error('refused') }),
  rejection: () => Promise.reject(new Error('unreachable')),
}

type TOutcome = keyof typeof SIGN_IN_ANSWERS

const OUTCOMES = Object.keys(SIGN_IN_ANSWERS) as TOutcome[]

const router = { refresh: () => {} }
const calls = { signIns: 0, subscriptions: 0 }
let outcome: TOutcome = 'session'

const makeChannel = () => {
  const channel = {
    on: () => channel,
    subscribe: () => {
      calls.subscriptions += 1
    },
  }

  return channel
}

process.env.NEXT_PUBLIC_INSPECTOR_SUPABASE_PUBLISHABLE_KEY = 'test-publishable-key'
mock.module('next/navigation', () => ({ useRouter: () => router }))
mock.module('@supabase/supabase-js', () => ({
  createClient: () => ({
    auth: {
      signInAnonymously: () => {
        calls.signIns += 1

        return SIGN_IN_ANSWERS[outcome]()
      },
    },
    realtime: { setAuth: () => Promise.resolve() },
    channel: makeChannel,
    removeChannel: () => Promise.resolve(),
  }),
}))

const { useDoorbellRefresh } = await import('./use-doorbell-refresh')
const { act, renderHook } = await import('@testing-library/react')

// MARK: - Tests

const flush = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setImmediate(resolve))
  })

const runRounds = async (rounds: TOutcome[]): Promise<void> => {
  const done: TOutcome[] = []
  let hook: ReturnType<typeof renderHook<ReturnType<typeof useDoorbellRefresh>, unknown>> | null = null

  for (const round of rounds) {
    const before = { ...calls }

    outcome = round
    done.push(round)

    if (hook === null) {
      hook = renderHook(() => useDoorbellRefresh(60_000))
    } else {
      act(hook.result.current.toggle)
      await flush()
      expect({ done, state: hook.result.current.doorbellState, signIns: calls.signIns }).toEqual({ done, state: 'paused', signIns: before.signIns })
      act(hook.result.current.toggle)
    }
    await flush()

    const hasSession = round === 'session'

    expect({ done, state: hook.result.current.doorbellState, signIns: calls.signIns - before.signIns, subscriptions: calls.subscriptions - before.subscriptions }).toEqual({
      done,
      state: hasSession ? 'active' : 'auth-failed',
      signIns: 1,
      subscriptions: hasSession ? 2 : 0,
    })

    if (!hasSession) {
      break
    }
  }
  hook?.unmount()
}

describe('useDoorbellRefresh', () => {
  test('the live state reads auth-failed exactly when the last sign-in failed', async () => {
    const sequences = OUTCOMES.flatMap((first) => OUTCOMES.flatMap((second) => OUTCOMES.map((third) => [first, second, third])))

    expect(sequences).toHaveLength(27)

    for (const rounds of sequences) {
      await runRounds(rounds)
    }
  })
})
