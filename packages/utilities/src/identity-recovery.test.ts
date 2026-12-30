/// <reference types="bun" />
/**
 * A client whose engine latched `identity_changed` resets and syncs once per
 * latch, unless the caller keeps queued writes and some are queued. A fake
 * client stands in; only its sync-health surface and outbox depth are under
 * test, and `reset` and `sync` are the caller's own.
 */

import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { ESoftBlockReason, ESyncPhase, type ISyncHealth, type TSoftBlockReason } from 'kizunasync'
import { resetOnIdentityChange } from './identity-recovery'

const IDLE_HEALTH: ISyncHealth = {
  phase: ESyncPhase.idle,
  consecutiveFailures: 0,
  nextAttemptAt: null,
  attemptStartedAt: null,
  lastSuccessAt: null,
  lastError: null,
  softBlockReason: null,
}

const healthBlockedBy = (reason: TSoftBlockReason | null): ISyncHealth => ({ ...IDLE_HEALTH, softBlockReason: reason })

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

// MARK: - Model

type TEvent = 'userReplaced' | 'plain' | 'repeated' | 'resetRequiredSet' | 'resetRequiredCleared' | 'tick'

/** How one `reset` or `sync` call ends: after how many ticks, and whether it fails. */
type TAttempt = { ticks: number; fails: boolean }

interface IRun {
  initial: TSoftBlockReason | null
  events: TEvent[]

  /** Consumed in call order, from the start again when they run out. */
  attempts: TAttempt[]

  keepQueuedWrites: boolean
  outboxDepth: number
}

/** Drives the watch over a fake client that keeps a latch, and answers what broke and what was called. */
const driveRecoveries = async ({ initial, events, attempts, keepQueuedWrites, outboxDepth }: IRun) => {
  const isKeeping = keepQueuedWrites && outboxDepth > 0
  const listeners = new Set<(health: ISyncHealth) => void>()
  const calls: string[] = []
  const violations: string[] = []
  const thrown: Error[] = []
  const reported: unknown[] = []
  let waiting: Array<{ ticksLeft: number; finish: () => void }> = []
  let latch = initial
  let episodes = initial === ESoftBlockReason.identityChanged ? 1 : 0
  let isRecovery = false
  let used = 0

  const perform = (name: 'reset' | 'sync', succeed: () => void): Promise<void> => {
    const { ticks, fails } = attempts[used++ % attempts.length]!

    calls.push(name)

    return new Promise((resolve, reject) => {
      const finish = (): void => {
        if (fails) {
          const failure = new Error(`${name} failed`)

          thrown.push(failure)
          reject(failure)

          return
        }
        succeed()
        resolve()
      }

      if (ticks === 0) {
        finish()

        return
      }
      waiting.push({ ticksLeft: ticks, finish })
    })
  }
  const resets = (): number => calls.filter((call) => call === 'reset').length

  // Lets the watch start whatever it is going to, and checks that an idle watch took up a latch it may clear.
  const expectRecovery = async (deliver: () => void): Promise<void> => {
    const isDue = !isRecovery && !isKeeping && latch === ESoftBlockReason.identityChanged
    const before = resets()

    deliver()
    await settle()

    if (isDue && resets() === before) {
      violations.push('a health event left the latch alone')
    }
  }
  const publish = (times = 1): Promise<void> =>
    expectRecovery(() => {
      for (let time = 0; time < times; time += 1) {
        for (const listener of listeners) {
          listener(healthBlockedBy(latch))
        }
      }
    })
  const tick = async (): Promise<void> => {
    const due = waiting.filter((attempt) => (attempt.ticksLeft -= 1) === 0)

    waiting = waiting.filter((attempt) => attempt.ticksLeft > 0)

    for (const attempt of due) {
      attempt.finish()
    }
    await settle()
  }
  const finishRecovery = async (): Promise<void> => {
    while (waiting.length > 0) {
      await tick()
    }
  }

  await expectRecovery(() => {
    resetOnIdentityChange({
      client: {
        getSyncHealth: () => healthBlockedBy(latch),
        onSyncHealth: (listener) => {
          listeners.add(listener)

          return () => {
            listeners.delete(listener)
          }
        },
        getOutboxDepth: () => {
          if (latch !== ESoftBlockReason.identityChanged) {
            violations.push(`the outbox was read under ${latch}`)
          }
          return Promise.resolve(outboxDepth)
        },
      },
      reset: () => {
        if (isRecovery) {
          violations.push('reset started during a recovery')
        }
        if (latch !== ESoftBlockReason.identityChanged) {
          violations.push(`reset started under ${latch}`)
        }
        isRecovery = true

        return perform('reset', () => {
          latch = null
        })
      },
      sync: () => {
        if (latch !== null) {
          violations.push('sync started after a reset that did not finish')
        }
        return perform('sync', () => undefined)
      },
      keepQueuedWrites,
      onRecovered: () => {
        calls.push('onRecovered')
        isRecovery = false
      },
      onFailed: (cause) => {
        reported.push(cause)
        isRecovery = false
      },
    })
  })

  for (const event of events) {
    if (event === 'tick') {
      await tick()
      continue
    }
    if (event === 'userReplaced' && latch !== ESoftBlockReason.identityChanged) {
      episodes += 1
      latch = ESoftBlockReason.identityChanged
    }
    if (event === 'resetRequiredSet') {
      latch ??= ESoftBlockReason.resetRequired
    }
    if (event === 'resetRequiredCleared' && latch === ESoftBlockReason.resetRequired) {
      latch = null
    }
    await publish(event === 'repeated' ? 2 : 1)
  }
  // An event that arrives during a recovery is dropped by design, so the run ends with one that finds the watch idle.
  await finishRecovery()
  await publish()
  await finishRecovery()

  return { isKeeping, calls, violations, thrown, reported, latch, episodes }
}

const run = fc.record<IRun>({
  initial: fc.constantFrom(null, ESoftBlockReason.identityChanged, ESoftBlockReason.resetRequired),
  events: fc.array(fc.constantFrom<TEvent>('userReplaced', 'plain', 'repeated', 'resetRequiredSet', 'resetRequiredCleared', 'tick'), { minLength: 1, maxLength: 30, size: 'max' }),
  attempts: fc.array(fc.record({ ticks: fc.constantFrom(0, 1, 2, 3), fails: fc.constantFrom(false, false, false, false, true) }), { minLength: 1, maxLength: 8, size: 'max' }),
  keepQueuedWrites: fc.boolean(),
  outboxDepth: fc.constantFrom(0, 1, 2),
})

/** An initial latch with events repeated while its reset runs, and a `reset_required` block that is never anything else. */
const PINNED: Array<[IRun]> = [
  [{ initial: ESoftBlockReason.identityChanged, events: ['repeated', 'plain', 'repeated'], attempts: [{ ticks: 3, fails: false }], keepQueuedWrites: false, outboxDepth: 0 }],
  [{ initial: ESoftBlockReason.resetRequired, events: ['plain', 'repeated', 'tick'], attempts: [{ ticks: 0, fails: false }], keepQueuedWrites: false, outboxDepth: 0 }],
]

// MARK: - Tests

describe('resetOnIdentityChange', () => {
  test('any sequence of health events resets once per identity change, one at a time, and never for another block reason', async () => {
    await fc.assert(
      fc.asyncProperty(run, async (generated) => {
        const { isKeeping, calls, violations, thrown, reported, latch, episodes } = await driveRecoveries(generated)

        expect(violations).toEqual([])
        expect(reported).toEqual(thrown)

        if (isKeeping) {
          expect(calls).toEqual([])
        } else if (thrown.length === 0) {
          expect(latch).not.toBe(ESoftBlockReason.identityChanged)
          expect(calls).toEqual(Array.from({ length: episodes }, () => ['reset', 'sync', 'onRecovered']).flat())
        }
      }),
      { seed: 20_417, numRuns: 200, examples: PINNED },
    )
  })

  test('the returned function stops the watch', async () => {
    const listeners = new Set<(health: ISyncHealth) => void>()
    const calls: string[] = []
    const call = (name: string) => (): Promise<void> => {
      calls.push(name)

      return Promise.resolve()
    }
    const unsubscribe = resetOnIdentityChange({
      client: {
        getSyncHealth: () => healthBlockedBy(null),
        onSyncHealth: (listener) => {
          listeners.add(listener)

          return () => {
            listeners.delete(listener)
          }
        },
        getOutboxDepth: () => Promise.resolve(0),
      },
      reset: call('reset'),
      sync: call('sync'),
      keepQueuedWrites: false,
      onRecovered: () => {
        calls.push('onRecovered')
      },
      onFailed: (cause) => {
        calls.push(`onFailed ${String(cause)}`)
      },
    })

    unsubscribe()

    for (const listener of listeners) {
      listener(healthBlockedBy(ESoftBlockReason.identityChanged))
    }
    await settle()

    expect(listeners.size).toBe(0)
    expect(calls).toEqual([])
  })
})
