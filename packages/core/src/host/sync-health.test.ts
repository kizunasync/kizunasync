// MARK: - Sync health tracker

/**
 * Pins the derivation rules and the notification contract in isolation:
 * injected epoch clock, injected connectivity. No wall time, no real engine.
 * A UI can then tell blocked from waiting from offline.
 */

import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { createSyncHealthTracker, ESyncPhase, type ISyncHealth } from './sync-health'

type TFixture = {
  tracker: ReturnType<typeof createSyncHealthTracker>
  setNow: (ms: number) => void
  setOnline: (online: boolean) => void
}

const fixture = (): TFixture => {
  let nowMs = 1_000
  let online = true

  return {
    tracker: createSyncHealthTracker({ now: () => nowMs, isOnline: () => online }),
    setNow: (ms) => {
      nowMs = ms
    },
    setOnline: (next) => {
      online = next
    },
  }
}

describe('sync health: phase derivation', () => {
  test('a failure with no code records null rather than inventing one', () => {
    const { tracker } = fixture()

    tracker.attemptSettled(tracker.attemptStarted(), new Error('network unreachable'))
    expect(tracker.snapshot().lastError?.code).toBeNull()
  })

  test('a thrown non-Error is stringified rather than dropped', () => {
    const { tracker } = fixture()

    tracker.attemptSettled(tracker.attemptStarted(), 'socket hung up')
    expect(tracker.snapshot().lastError?.message).toBe('socket hung up')
  })

  test('armed carries the next attempt time and dispose clears it', () => {
    const { tracker } = fixture()

    tracker.armed(42_000)
    expect(tracker.snapshot().nextAttemptAt).toBe(42_000)
    tracker.armed(null)
    expect(tracker.snapshot().nextAttemptAt).toBeNull()
  })
})

describe('sync health: subscription', () => {
  test('every transition notifies with the new snapshot', () => {
    const { tracker } = fixture()
    const seen: ISyncHealth[] = []

    tracker.subscribe((health) => seen.push(health))

    tracker.armed(3_000)
    tracker.attemptSettled(tracker.attemptStarted(), null)
    expect(seen.map((health) => health.phase)).toEqual(['idle', 'syncing', 'idle'])
    expect(seen[0]?.nextAttemptAt).toBe(3_000)
  })

  test('a connectivity change publishes even though nothing else moved', () => {
    const { tracker, setOnline } = fixture()
    const seen: ISyncHealth[] = []

    tracker.subscribe((health) => seen.push(health))

    setOnline(false)
    tracker.connectivityChanged()
    expect(seen.map((health) => health.phase)).toEqual(['offline'])
  })

  test('unsubscribing stops the listener', () => {
    const { tracker } = fixture()
    let count = 0
    const stop = tracker.subscribe(() => {
      count += 1
    })

    const attempt = tracker.attemptStarted()

    stop()
    tracker.attemptSettled(attempt, null)
    expect(count).toBe(1)
  })

  test('a throwing listener is isolated from the others and from the loop', () => {
    const { tracker } = fixture()
    const seen: string[] = []

    tracker.subscribe(() => {
      throw new Error('app callback blew up')
    })
    tracker.subscribe((health) => seen.push(health.phase))

    expect(() => tracker.attemptStarted()).not.toThrow()
    expect(seen).toEqual(['syncing'])
  })

  test('a snapshot is frozen, so a listener cannot mutate shared state', () => {
    const { tracker } = fixture()
    const health = tracker.snapshot()

    expect(Object.isFrozen(health)).toBe(true)
  })
})

// MARK: - Generated sequences

type THealthAttempt = { id: number; at: number; stalled: boolean; signalled: boolean }

type THealthModel = {
  now: number
  online: boolean
  nextId: number
  attempts: THealthAttempt[]
  streak: number
  lastSuccessAt: number | null
  lastError: ISyncHealth['lastError']
  softBlockReason: ISyncHealth['softBlockReason']
  notices: number
}

type THealthInput =
  | { kind: 'start' }
  | { kind: 'settle'; id: number; ok: boolean; code: string | null }
  | { kind: 'stall' }
  | { kind: 'wake' }
  | { kind: 'signal' }
  | { kind: 'block'; reason: 'reset_required' | 'identity_changed' | null }
  | { kind: 'online'; online: boolean }

const phaseOf = (model: THealthModel): ISyncHealth['phase'] => {
  if (!model.online) {
    return ESyncPhase.offline
  }
  const oldest = model.attempts[0]

  if (oldest !== undefined) {
    return oldest.stalled ? ESyncPhase.stalled : ESyncPhase.syncing
  }
  return model.streak > 0 ? ESyncPhase.backoff : ESyncPhase.idle
}

const snapshotOf = (model: THealthModel): ISyncHealth => ({
  phase: phaseOf(model),
  consecutiveFailures: model.streak,
  nextAttemptAt: null,
  attemptStartedAt: model.attempts[0]?.at ?? null,
  lastSuccessAt: model.lastSuccessAt,
  lastError: model.lastError,
  softBlockReason: model.softBlockReason,
})

const applyHealth = (model: THealthModel, input: THealthInput): void => {
  model.now += 1

  if (input.kind === 'start') {
    model.attempts.push({ id: model.nextId, at: model.now, stalled: false, signalled: false })
    model.nextId += 1
    model.notices += 1

    return
  }
  if (input.kind === 'settle') {
    const index = model.attempts.findIndex((attempt) => attempt.id === input.id)

    if (index < 0) {
      return
    }
    const [settled] = model.attempts.splice(index, 1)

    if (settled === undefined) {
      return
    }
    if (input.ok) {
      model.lastSuccessAt = model.now
      model.streak = 0

      if (!settled.signalled && !model.attempts.some((attempt) => attempt.signalled)) {
        model.lastError = null
      }
    } else {
      model.streak += 1
      model.lastError = { code: input.code, message: input.code ?? 'failed', at: model.now }
    }
    model.notices += 1

    return
  }
  if (input.kind === 'stall') {
    const oldest = model.attempts[0]

    if (oldest === undefined || oldest.stalled) {
      return
    }
    oldest.stalled = true
    model.streak += 1
    model.notices += 1

    return
  }
  if (input.kind === 'wake') {
    model.streak = 0
    model.notices += 1

    return
  }
  if (input.kind === 'signal') {
    const oldest = model.attempts[0]

    if (oldest !== undefined) {
      oldest.signalled = true
    }
    model.lastError = { code: 'RESET_REQUIRED', message: 'blocked', at: model.now }
    model.notices += 1

    return
  }
  if (input.kind === 'block') {
    if (model.softBlockReason === input.reason) {
      return
    }
    model.softBlockReason = input.reason
    model.notices += 1

    return
  }
  model.online = input.online
  model.notices += 1
}

describe('sync health: generated sequences', () => {
  test('any sequence of tracker inputs yields the snapshot and the notifications of a small model', async () => {
    const input = fc.oneof(
      fc.constant<THealthInput>({ kind: 'start' }),
      fc.record({
        kind: fc.constant<'settle'>('settle'),
        id: fc.integer({ min: 1, max: 10 }),
        ok: fc.boolean(),
        code: fc.constantFrom<string | null>('AUTH_SESSION_TIMEOUT', null),
      }),
      fc.constant<THealthInput>({ kind: 'stall' }),
      fc.constant<THealthInput>({ kind: 'wake' }),
      fc.constant<THealthInput>({ kind: 'signal' }),
      fc.constantFrom<THealthInput>(
        { kind: 'block', reason: 'reset_required' },
        { kind: 'block', reason: 'identity_changed' },
        { kind: 'block', reason: null },
      ),
      fc.constantFrom<THealthInput>({ kind: 'online', online: false }, { kind: 'online', online: true }),
    )

    await fc.assert(
      fc.property(fc.array(input, { minLength: 1, maxLength: 40 }), (inputs) => {
        let nowMs = 1_000
        let online = true
        const tracker = createSyncHealthTracker({ now: () => nowMs, isOnline: () => online })
        const seen: ISyncHealth[] = []
        const issued: number[] = []
        const model: THealthModel = {
          now: 1_000,
          online: true,
          nextId: 1,
          attempts: [],
          streak: 0,
          lastSuccessAt: null,
          lastError: null,
          softBlockReason: null,
          notices: 0,
        }

        tracker.subscribe((health) => seen.push(health))

        for (const step of inputs) {
          nowMs += 1
          online = step.kind === 'online' ? step.online : online

          if (step.kind === 'start') {
            issued.push(tracker.attemptStarted())
          } else if (step.kind === 'settle') {
            const error = step.ok ? null : Object.assign(new Error(step.code ?? 'failed'), step.code === null ? {} : { code: step.code })

            tracker.attemptSettled(step.id, error)
          } else if (step.kind === 'stall') {
            tracker.stalled()
          } else if (step.kind === 'wake') {
            tracker.woken()
          } else if (step.kind === 'signal') {
            tracker.signalled({ code: 'RESET_REQUIRED', message: 'blocked' })
          } else if (step.kind === 'block') {
            tracker.softBlockChanged(step.reason)
          } else {
            tracker.connectivityChanged()
          }
          applyHealth(model, step)
          const health = tracker.snapshot()

          expect(health).toEqual(snapshotOf(model))
          expect(seen).toHaveLength(model.notices)
          expect(issued).toEqual(issued.map((_, index) => index + 1))
          expect(health.phase === ESyncPhase.backoff).toBe(model.online && model.attempts.length === 0 && model.streak > 0)
          expect(seen.at(-1)?.phase ?? health.phase).toBe(health.phase)
        }
      }),
      { seed: 14, numRuns: 2_000 },
    )
  })
})
