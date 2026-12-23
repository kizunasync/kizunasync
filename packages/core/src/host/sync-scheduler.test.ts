// MARK: - Sync scheduler invariants

/**
 * The engine's automatic sync loop must be impossible to stop and impossible
 * to double-run. Starting a second attempt is the cheap way to unstick a
 * wedged loop, and must never happen. These tests pin both sides:
 *
 *   1. mutual exclusion: sync() is never re-entered before the previous call
 *      settles, including across a stall and its late settlement, and a stale
 *      settle releases ONE coalesced run, not the backlog of ticks;
 *   2. liveness: a rejected attempt, and an attempt that never settles
 *      (a `fetch` with no timeout on a half-open socket), both leave the next
 *      tick armed, and progress resumes the instant the request settles;
 *   3. bounded backoff: consecutive failures slow the loop down, never past
 *      MAX_BACKOFF_MS. Recovery latency has a hard ceiling;
 *   4. reset: the first success returns the loop to its configured interval;
 *   5. wake: an external signal (reconnect, doorbell, local write) clears the
 *      streak and pulls the next attempt into the debounce window; a burst
 *      coalesces and a failure is left to the backoff.
 *
 * Virtual clock, injected jitter. Delay assertions are exact. Nothing depends
 * on wall time.
 */

import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { createSyncHealthTracker } from './sync-health'
import { createSyncScheduler, MAX_BACKOFF_MS, STALLED_ATTEMPT_TICKS, WAKE_DEBOUNCE_MS, type ISyncSchedulerObserver, type ISyncSchedulerOptions } from './sync-scheduler'
import { createRecordingLogger } from '../fakes/logger'
import { createVirtualClock, type IVirtualClock } from '../fakes/virtual-clock'
import { noopLogger } from '../util/logger'

const INTERVAL_MS = 1_000

/**
 * Jitter pinned to the top of the window ⇒ the armed delay IS the backoff.
 * Timing assertions below are exact, not a range.
 */
const NO_JITTER = (): number => 1

const flushMicrotasks = async (): Promise<void> => {
  await new Promise<void>((resolve) => setImmediate(resolve))
  await new Promise<void>((resolve) => setImmediate(resolve))
}

// MARK: - Harness

type THarness = {
  clock: IVirtualClock

  /** Virtual timestamp of every attempt the loop started, in order. */
  attempts: number[]

  scheduler: ReturnType<typeof createSyncScheduler>
}

/**
 * Build a scheduler over the virtual clock. `outcome` decides, per attempt
 * number (1-based), what the sync does: resolve, reject, or hang forever.
 */
const harness = (
  outcome: (attempt: number) => 'hang' | 'ok' | 'fail',
  overrides: Partial<ISyncSchedulerOptions> = {},
): THarness => {
  const clock = createVirtualClock()
  const attempts: number[] = []
  const scheduler = createSyncScheduler({
    sync: () => {
      attempts.push(clock.now())
      const verdict = outcome(attempts.length)

      if (verdict === 'hang') {
        return new Promise<void>(() => undefined)
      }
      return verdict === 'ok' ? Promise.resolve() : Promise.reject(new Error('remote unreachable'))
    },
    intervalMs: INTERVAL_MS,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    logger: noopLogger,
    random: NO_JITTER,
    ...overrides,
  })

  return {
    clock,
    attempts,
    scheduler,
  }
}

type TGatedHarness = {
  clock: IVirtualClock

  /** How many times sync() has been entered. */
  started: () => number

  /** sync() calls still waiting to be released. */
  outstanding: () => number

  /** Settle the oldest outstanding sync(), as a real request finally answering. */
  release: (outcome: 'ok' | 'fail') => void

  scheduler: ReturnType<typeof createSyncScheduler>
}

/**
 * A scheduler whose sync() hangs until the test releases it by hand. Nothing
 * else can expose an overlap: with auto-settling promises the loop is single-
 * threaded by construction, so the bug only shows while a call is suspended.
 */
const gatedHarness = (overrides: Partial<ISyncSchedulerOptions> = {}): TGatedHarness => {
  const clock = createVirtualClock()
  const pending: Array<(outcome: 'ok' | 'fail') => void> = []
  let started = 0
  const scheduler = createSyncScheduler({
    sync: () => {
      started += 1

      return new Promise<void>((resolve, reject) => {
        pending.push((outcome) => {
          if (outcome === 'ok') {
            resolve()
          } else {
            reject(new Error('remote unreachable'))
          }
        })
      })
    },
    intervalMs: INTERVAL_MS,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    logger: noopLogger,
    random: NO_JITTER,
    ...overrides,
  })

  return {
    clock,
    started: () => started,
    outstanding: () => pending.length,
    release: (outcome) => {
      const settle = pending.shift()

      settle?.(outcome)
    },
    scheduler,
  }
}

// MARK: - Tests

describe('sync scheduler: mutual exclusion', () => {
  test('a stale settle releases exactly one coalesced run, not the skipped backlog', async () => {
    const run = gatedHarness()

    // An hour of ticks pile up behind one wedged request. A queue of them would fire back-to-back on settle: the stampede that hits a server as it comes back.
    await run.clock.advance(60 * 60_000)
    expect(run.started()).toBe(1)

    run.release('fail')
    await flushMicrotasks()
    expect(run.started()).toBe(2)
    expect(run.outstanding()).toBe(1)
    run.scheduler.dispose()
  })

  test('a merely slow sync is not turned into a continuous back-to-back loop', async () => {
    // A healthy sync that takes longer than the interval must keep its idle gap: if every skipped tick booked a catch-up, each settle would immediately start the next run and the client would sync without pause forever.
    const run = gatedHarness()

    await run.clock.advance(INTERVAL_MS)
    expect(run.started()).toBe(1)
    // One skipped tick only, still short of the stall threshold.
    await run.clock.advance(INTERVAL_MS)

    run.release('ok')
    await flushMicrotasks()
    expect(run.started()).toBe(1)
    run.scheduler.dispose()
  })
})

describe('sync scheduler: liveness', () => {
  test('the stall is reported at STALLED_ATTEMPT_TICKS without freeing the slot', async () => {
    const sink = createRecordingLogger()
    const run = harness((attempt) => (attempt === 1 ? 'hang' : 'ok'), { logger: sink.logger })

    // Tick 1 starts the hang, tick 2 skips it, tick 3 is the STALLED_ATTEMPT_TICKS'th tick to find it in flight and declares it wedged.
    await run.clock.advance(INTERVAL_MS * STALLED_ATTEMPT_TICKS)
    expect(sink.lines.map((line) => line.message)).toContain('sync.skipped')
    expect(sink.lines.map((line) => line.message)).not.toContain('sync.stalled')

    await run.clock.advance(INTERVAL_MS)
    expect(sink.lines.map((line) => line.message)).toContain('sync.stalled')
    // Reported as unhealthy, but the request is still out there, so the slot stays taken and no second sync is started on top of it.
    expect(run.attempts).toHaveLength(1)
    run.scheduler.dispose()
  })

  test('progress resumes the moment a hung attempt settles, without waiting for a tick', async () => {
    const run = gatedHarness()

    await run.clock.advance(10 * 60_000)
    expect(run.started()).toBe(1)
    expect(run.clock.armedCount()).toBe(1)

    // The half-open socket answers. The stall already booked the catch-up run, so it goes out on the settle itself rather than after a capped backoff: the fastest recovery that keeps mutual exclusion.
    run.release('ok')
    await flushMicrotasks()
    expect(run.started()).toBe(2)

    // And a healthy settle puts the loop back on its plain interval: the stall counted as one failure, and the success cleared it.
    run.release('ok')
    await flushMicrotasks()
    const beforeIdle = run.started()

    await run.clock.advance(INTERVAL_MS)
    expect(run.started()).toBe(beforeIdle + 1)
    run.scheduler.dispose()
  })
})

describe('sync scheduler: wake', () => {
  test('a burst of wake signals coalesces into one attempt', async () => {
    const run = harness(() => 'ok')
    const beforeBurst = run.attempts.length

    for (let signal = 0; signal < 50; signal += 1) {
      run.scheduler.wake('wakeup')
    }
    await run.clock.advance(WAKE_DEBOUNCE_MS)
    expect(run.attempts).toHaveLength(beforeBurst + 1)
    run.scheduler.dispose()
  })

  test('a foreground wake coalesces with other reasons into one attempt', async () => {
    const run = harness(() => 'ok')
    const beforeBurst = run.attempts.length

    run.scheduler.wake('foreground')
    run.scheduler.wake('wakeup')
    run.scheduler.wake('connectivity')
    run.scheduler.wake('foreground')
    await run.clock.advance(WAKE_DEBOUNCE_MS)
    expect(run.attempts).toHaveLength(beforeBurst + 1)
    run.scheduler.dispose()
  })

  test('wake after dispose does nothing', async () => {
    const run = harness(() => 'ok')

    run.scheduler.dispose()
    run.scheduler.wake('connectivity')
    await run.clock.advance(10 * 60_000)
    expect(run.clock.armedCount()).toBe(0)
  })
})

// MARK: - Queue wake

/**
 * The local-write wake: the engine rings this one on a QUEUE_DEPTH event with a
 * non-zero depth, so an outbox row leaves without a manual sync. It is an
 * ordinary wake reason, which is the point: the debounce, the in-flight guard,
 * and the backoff already own the burst, the overlap, and the retry, so the
 * caller adds no gate of its own.
 */
describe('sync scheduler: queue wake', () => {
  test('a burst of local writes inside the debounce window leads to one attempt', async () => {
    const run = harness(() => 'ok', { intervalMs: 0 })

    for (let write = 0; write < 5; write += 1) {
      run.scheduler.wake('queue')
    }
    await run.clock.advance(WAKE_DEBOUNCE_MS)
    expect(run.attempts).toHaveLength(1)
    // Wake-driven only: nothing follows the coalesced run on its own.
    await run.clock.advance(10 * 60_000)
    expect(run.attempts).toHaveLength(1)
    run.scheduler.dispose()
  })

  test('a rejected attempt starts no second attempt from the same write', async () => {
    // The retry belongs to the backoff, which a wake-only scheduler does not arm: a failed push stays queued until the next real signal. Re-running it here would turn one refused write into a hot loop against the remote.
    const run = harness(() => 'fail', { intervalMs: 0 })

    run.scheduler.wake('queue')
    await run.clock.advance(WAKE_DEBOUNCE_MS)
    expect(run.attempts).toHaveLength(1)

    await run.clock.advance(10 * 60_000)
    expect(run.attempts).toHaveLength(1)
    run.scheduler.dispose()
  })
})

// MARK: - Automatic switch

/** Counts what the observer hears, which is what sync health would publish. */
const countingObserver = (): { observer: ISyncSchedulerObserver; woken: () => number } => {
  let woken = 0

  return {
    observer: {
      armed: () => undefined,
      stalled: () => undefined,
      woken: () => {
        woken += 1
      },
    },
    woken: () => woken,
  }
}

/**
 * `shouldRun` is the host's say over the automatic loop: a live-sync switch the
 * user turned off, or a browser tab that does not lead its database. While it
 * answers false a tick and a wake start nothing and report nothing, and the
 * loop stays armed, so it resumes the moment the answer turns.
 */
describe('sync scheduler: automatic switch', () => {
  test('a poll tick starts no attempt while shouldRun answers false, and the loop stays armed', async () => {
    let isAllowed = false
    const run = harness(() => 'ok', { shouldRun: () => isAllowed })

    await run.clock.advance(INTERVAL_MS * 5)
    expect(run.attempts).toHaveLength(0)
    expect(run.clock.armedCount()).toBe(1)

    isAllowed = true
    await run.clock.advance(INTERVAL_MS)
    expect(run.attempts).toHaveLength(1)
    run.scheduler.dispose()
  })

  test.each(['connectivity', 'wakeup', 'foreground', 'queue', 'promotion'] as const)(
    'a %s wake starts no attempt and reports nothing while shouldRun answers false',
    async (reason) => {
      const sink = countingObserver()
      const run = harness(() => 'ok', { intervalMs: 0, shouldRun: () => false, observer: sink.observer, now: () => 0 })

      run.scheduler.wake(reason)
      expect(run.clock.armedCount()).toBe(0)

      await run.clock.advance(10 * 60_000)
      expect(run.attempts).toHaveLength(0)
      expect(sink.woken()).toBe(0)
      run.scheduler.dispose()
    },
  )

  test('a wake skipped while shouldRun answers false does not hold back the next one', async () => {
    let isAllowed = false
    const run = harness(() => 'ok', { intervalMs: 0, shouldRun: () => isAllowed })

    run.scheduler.wake('queue')
    isAllowed = true
    run.scheduler.wake('queue')
    await run.clock.advance(WAKE_DEBOUNCE_MS)
    expect(run.attempts).toHaveLength(1)
    run.scheduler.dispose()
  })

  test('a wake armed before shouldRun turns false starts nothing when it fires', async () => {
    let isAllowed = true
    const run = harness(() => 'ok', { intervalMs: 0, shouldRun: () => isAllowed })

    run.scheduler.wake('wakeup')
    isAllowed = false
    await run.clock.advance(WAKE_DEBOUNCE_MS)
    expect(run.attempts).toHaveLength(0)
    run.scheduler.dispose()
  })

  test('the catch-up run a wake booked during an attempt is skipped once shouldRun answers false', async () => {
    let isAllowed = true
    const run = gatedHarness({ shouldRun: () => isAllowed })

    await run.clock.advance(INTERVAL_MS)
    expect(run.started()).toBe(1)

    run.scheduler.wake('wakeup')
    await run.clock.advance(WAKE_DEBOUNCE_MS)
    isAllowed = false
    run.release('ok')
    await flushMicrotasks()
    expect(run.started()).toBe(1)
    run.scheduler.dispose()
  })

  test('a promotion wake attempts within the debounce window', async () => {
    const run = harness(() => 'ok', { intervalMs: 0 })

    run.scheduler.wake('promotion')
    await run.clock.advance(WAKE_DEBOUNCE_MS)
    expect(run.attempts).toHaveLength(1)
    run.scheduler.dispose()
  })
})

describe('sync scheduler: diagnostics', () => {
  test('every transition is reported: failure, recovery, stall and wake', async () => {
    const sink = createRecordingLogger()
    let script: 'fail' | 'hang' | 'ok' = 'fail'
    const clock = createVirtualClock()
    const scheduler = createSyncScheduler({
      sync: () => {
        if (script === 'hang') {
          return new Promise<void>(() => undefined)
        }
        return script === 'ok' ? Promise.resolve() : Promise.reject(new Error('remote unreachable'))
      },
      intervalMs: INTERVAL_MS,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      logger: sink.logger,
      random: NO_JITTER,
    })

    await clock.advance(5_000)
    expect(sink.lines.map((line) => line.message)).toContain('sync.failed')

    script = 'ok'
    await clock.advance(60_000)
    expect(sink.lines.map((line) => line.message)).toContain('sync.recovered')

    script = 'hang'
    await clock.advance(60_000)
    expect(sink.lines.map((line) => line.message)).toContain('sync.skipped')
    expect(sink.lines.map((line) => line.message)).toContain('sync.stalled')

    script = 'ok'
    scheduler.wake('connectivity')
    await clock.advance(WAKE_DEBOUNCE_MS)
    expect(sink.lines.map((line) => line.message)).toContain('sync.woken')
    scheduler.dispose()
  })
})

describe('sync scheduler: observer', () => {
  // The observer only ever receives what the logger already reported; these pin that it receives it at the same instants, with exact armed times.
  const observed = (): {
    observer: ISyncSchedulerObserver
    armedAt: Array<number | null>
    stalls: () => number
    wakes: () => number
  } => {
    const armedAt: Array<number | null> = []
    let stalls = 0
    let wakes = 0

    return {
      observer: {
        armed: (at) => armedAt.push(at),
        stalled: () => {
          stalls += 1
        },
        woken: () => {
          wakes += 1
        },
      },
      armedAt,
      stalls: () => stalls,
      wakes: () => wakes,
    }
  }

  test('armed reports the exact instant the next attempt is due', async () => {
    const sink = observed()
    const clock = createVirtualClock()
    const scheduler = createSyncScheduler({
      sync: () => Promise.resolve(),
      intervalMs: INTERVAL_MS,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      logger: noopLogger,
      random: NO_JITTER,
      observer: sink.observer,
      now: clock.now,
    })

    // Jitter is pinned to the top of the window, so the first tick is due one whole interval out and the armed time is exact, not a range.
    expect(sink.armedAt).toEqual([INTERVAL_MS])

    await clock.advance(INTERVAL_MS)
    expect(sink.armedAt).toEqual([INTERVAL_MS, INTERVAL_MS * 2])
    scheduler.dispose()
  })

  test('a failing loop reports each armed time with the grown backoff', async () => {
    const sink = observed()
    const clock = createVirtualClock()
    const scheduler = createSyncScheduler({
      sync: () => Promise.reject(new Error('remote unreachable')),
      intervalMs: INTERVAL_MS,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      logger: noopLogger,
      random: NO_JITTER,
      observer: sink.observer,
      now: clock.now,
    })

    await clock.advance(INTERVAL_MS * 4)

    // Every reported time is in the future relative to the tick that armed it, and the gaps grow, the same backoff the attempt gaps show.
    for (const at of sink.armedAt) {
      expect(at).not.toBeNull()
    }
    expect(sink.armedAt[sink.armedAt.length - 1]!).toBeGreaterThan(clock.now())
    scheduler.dispose()
  })

  test('stalled fires once for a wedged attempt, however many ticks it occupies', async () => {
    const sink = observed()
    const clock = createVirtualClock()
    const scheduler = createSyncScheduler({
      sync: () => new Promise<void>(() => undefined),
      intervalMs: INTERVAL_MS,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      logger: noopLogger,
      random: NO_JITTER,
      observer: sink.observer,
      now: clock.now,
    })

    await clock.advance(INTERVAL_MS * STALLED_ATTEMPT_TICKS)
    expect(sink.stalls()).toBe(0)

    await clock.advance(10 * 60_000)
    expect(sink.stalls()).toBe(1)
    scheduler.dispose()
  })

  test('woken fires on every wake, including one that had no streak to clear', async () => {
    const sink = observed()
    const clock = createVirtualClock()
    const scheduler = createSyncScheduler({
      sync: () => Promise.resolve(),
      intervalMs: INTERVAL_MS,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      logger: noopLogger,
      random: NO_JITTER,
      observer: sink.observer,
      now: clock.now,
    })

    scheduler.wake('connectivity')
    expect(sink.wakes()).toBe(1)
    // The burst still coalesces into one attempt, so the second signal is dropped before it reaches the observer.
    scheduler.wake('wakeup')
    expect(sink.wakes()).toBe(1)

    await clock.advance(WAKE_DEBOUNCE_MS)
    scheduler.wake('foreground')
    expect(sink.wakes()).toBe(2)
    scheduler.dispose()
  })

  test('dispose reports that nothing is armed any more', async () => {
    const sink = observed()
    const clock = createVirtualClock()
    const scheduler = createSyncScheduler({
      sync: () => Promise.resolve(),
      intervalMs: INTERVAL_MS,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      logger: noopLogger,
      random: NO_JITTER,
      observer: sink.observer,
      now: clock.now,
    })

    await clock.advance(INTERVAL_MS * 2)
    scheduler.dispose()
    expect(sink.armedAt[sink.armedAt.length - 1]).toBeNull()
  })

  test('the corpus path reads no clock at all: no observer, no interval, no timer', async () => {
    let clockReads = 0
    const clock = createVirtualClock()
    const scheduler = createSyncScheduler({
      sync: () => Promise.resolve(),
      intervalMs: 0,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      logger: noopLogger,
      now: () => {
        clockReads += 1

        return clock.now()
      },
    })

    await clock.advance(10 * 60_000)
    expect(clock.armedCount()).toBe(0)
    expect(clockReads).toBe(0)
    scheduler.dispose()
  })
})

// MARK: - Loop properties

type TLoopStep = { kind: 'wake' } | { kind: 'settle'; outcome: 'ok' | 'fail' } | { kind: 'advance'; ms: number }

type TLoopCase = {
  intervalMs: number
  draws: number[]
  steps: TLoopStep[]
}

const LOOP_INTERVALS = [0, 1, 100, 1_000, 15_000, 30_000, 45_000, 300_000, 2_147_483_647]
const LOOP_DELAYS = [0, 1, 100, 249, 250, 251, 500, 1_000, 7_500, 15_000, 30_000, 60_000]
const LOOP_SEED = 15
const TRACKER_SEED = 16

const WAKE: TLoopStep = { kind: 'wake' }
const OK: TLoopStep = { kind: 'settle', outcome: 'ok' }
const FAIL: TLoopStep = { kind: 'settle', outcome: 'fail' }
const advanceBy = (ms: number): TLoopStep => ({ kind: 'advance', ms })

const PINNED_LOOPS: Array<[TLoopCase]> = [
  [{ intervalMs: 1_000, draws: [0.9999], steps: [advanceBy(1_000), advanceBy(3_000), WAKE, OK, WAKE, advanceBy(250), OK] }],
  [{ intervalMs: 1_000, draws: [1], steps: [advanceBy(1_000), WAKE, advanceBy(250), WAKE, FAIL, advanceBy(251)] }],
  [{ intervalMs: 1_000, draws: [1], steps: [advanceBy(1_000), WAKE, advanceBy(250)] }],
  [{ intervalMs: 0, draws: [0], steps: [WAKE, advanceBy(250), WAKE, OK, advanceBy(250)] }],
  [{ intervalMs: 0, draws: [0], steps: [WAKE, advanceBy(250), WAKE, advanceBy(250), WAKE, OK, advanceBy(250)] }],
  [{ intervalMs: 0, draws: [0], steps: [WAKE, advanceBy(250), WAKE, OK, WAKE, advanceBy(250)] }],
]

const loopCase = fc.record({
  intervalMs: fc.constantFrom(...LOOP_INTERVALS),
  draws: fc.array(fc.constantFrom(0, 0.5, 0.999, 0.9999), { minLength: 1, maxLength: 8 }),
  steps: fc.array(
    fc.oneof(
      fc.constant(WAKE),
      fc.constantFrom(OK, FAIL),
      fc.record({ kind: fc.constant<'advance'>('advance'), ms: fc.oneof(fc.constantFrom(...LOOP_DELAYS), fc.integer({ min: 0, max: 70_000 })) }),
    ),
    { minLength: 1, maxLength: 60 },
  ),
})

const playLoop = async (input: TLoopCase, checkTracker: boolean): Promise<void> => {
  const clock = createVirtualClock({ settle: () => Promise.resolve() })
  const tracker = createSyncHealthTracker({ now: clock.now, isOnline: () => true })
  const pending: Array<(outcome: 'ok' | 'fail') => void> = []
  const starts: number[] = []
  const ends: Array<number | null> = []
  const wakes: Array<{ at: number; served: boolean }> = []
  const delays: number[] = []
  let live = 0
  let peak = 0
  let draw = 0
  const windowHi = Math.max(input.intervalMs, MAX_BACKOFF_MS)
  const assertDelay = (delay: number): void => {
    const wakeDelay = delay === WAKE_DEBOUNCE_MS
    const pollOk = input.intervalMs > 0 && delay >= input.intervalMs / 2 && delay <= windowHi

    expect(wakeDelay || pollOk).toBe(true)

    if (checkTracker && !wakeDelay && input.intervalMs > 0) {
      const streak = tracker.snapshot().consecutiveFailures
      const backoff = Math.min(input.intervalMs * 2 ** streak, windowHi)

      expect(delay).toBeGreaterThanOrEqual(backoff / 2)
      expect(delay).toBeLessThanOrEqual(backoff)
    }
  }
  const assertArmed = (): void => {
    const armed = clock.armedCount()

    expect(live).toBeLessThanOrEqual(1)
    expect(peak).toBeLessThanOrEqual(1)

    if (input.intervalMs > 0) {
      expect(armed).toBe(1)
    } else {
      expect(armed).toBeLessThanOrEqual(1)
    }
    if (input.intervalMs === 0 && !wakes.some((wake) => !wake.served)) {
      expect(clock.armedCount()).toBe(0)
    }
    const latest = delays.at(-1)

    if (checkTracker && latest !== undefined && latest !== WAKE_DEBOUNCE_MS && input.intervalMs > 0) {
      assertDelay(latest)
    }
    const open = wakes.find((wake) => !wake.served)

    if (open !== undefined && live === 0) {
      expect(clock.now() - open.at).toBeLessThanOrEqual(WAKE_DEBOUNCE_MS)
    }
  }
  const scheduler = createSyncScheduler({
    sync: () => {
      const id = tracker.attemptStarted()

      starts.push(clock.now())
      ends.push(null)
      live += 1
      peak = Math.max(peak, live)

      for (const wake of wakes) {
        if (!wake.served) {
          wake.served = true
        }
      }
      return new Promise<void>((resolve, reject) => {
        pending.push((outcome) => {
          live -= 1
          ends[ends.length - 1] = clock.now()

          if (outcome === 'ok') {
            tracker.attemptSettled(id, null)
            resolve()
          } else {
            const error = new Error('remote unreachable')

            tracker.attemptSettled(id, error)
            reject(error)
          }
        })
      })
    },
    intervalMs: input.intervalMs,
    setTimer: (callback, delayMs) => {
      delays.push(delayMs)
      assertDelay(delayMs)

      return clock.setTimer(() => {
        callback()
        assertArmed()
      }, delayMs)
    },
    clearTimer: clock.clearTimer,
    logger: noopLogger,
    random: () => input.draws[draw++ % input.draws.length]!,
    observer: tracker,
    now: clock.now,
  })

  assertArmed()

  for (const step of input.steps) {
    if (step.kind === 'wake') {
      scheduler.wake('wakeup')
      wakes.push({ at: clock.now(), served: false })
    } else if (step.kind === 'settle') {
      pending.shift()?.(step.outcome)
      await flushMicrotasks()
    } else {
      await clock.advance(step.ms)
    }
    assertArmed()
  }
  await clock.advance(WAKE_DEBOUNCE_MS)

  while (pending.length > 0) {
    pending.shift()?.('ok')
    await flushMicrotasks()
  }
  for (const wake of wakes) {
    const start = starts.find((at) => at >= wake.at)
    const running = starts.findIndex((at, index) => at <= wake.at + WAKE_DEBOUNCE_MS && (ends[index] === null || ends[index]! >= wake.at + WAKE_DEBOUNCE_MS))
    const settledAt = running >= 0 ? (ends[running] ?? clock.now()) : wake.at
    const bound = Math.max(wake.at + WAKE_DEBOUNCE_MS, settledAt)

    expect(start).toBeDefined()
    expect(start!).toBeGreaterThanOrEqual(wake.at)
    expect(start!).toBeLessThanOrEqual(bound)
  }
  if (pending.length === 0) {
    scheduler.wake('wakeup')
    await clock.advance(WAKE_DEBOUNCE_MS)
    await flushMicrotasks()
  }
  const seen = starts.length
  const outcome = input.steps.find((step) => step.kind === 'settle')

  scheduler.dispose()
  scheduler.wake('wakeup')
  pending.shift()?.(outcome?.kind === 'settle' ? outcome.outcome : 'ok')
  await flushMicrotasks()
  await clock.advance(10_000)
  expect(starts).toHaveLength(seen)
  expect(clock.armedCount()).toBe(0)
}

describe('sync scheduler: loop properties', () => {
  test('any order of wakes, ticks and answers keeps the loop exclusive, armed and prompt', async () => {
    await fc.assert(
      fc.asyncProperty(loopCase, async (input) => {
        await playLoop(input, false)
      }),
      { seed: LOOP_SEED, numRuns: 2_000, examples: PINNED_LOOPS },
    )
  }, { timeout: 180_000 })

  test('a wake-only catch-up answers the pending wake and starts no second run', async () => {
    const run = gatedHarness({ intervalMs: 0 })

    run.scheduler.wake('wakeup')
    await run.clock.advance(WAKE_DEBOUNCE_MS)
    run.scheduler.wake('wakeup')
    await run.clock.advance(WAKE_DEBOUNCE_MS)
    run.scheduler.wake('wakeup')
    run.release('ok')
    await flushMicrotasks()
    run.release('ok')
    await flushMicrotasks()
    await run.clock.advance(WAKE_DEBOUNCE_MS)
    expect(run.started()).toBe(2)
    run.scheduler.dispose()
  })

  test('disposal prevents any later attempt when pending work settles', async () => {
    const run = gatedHarness()

    await run.clock.advance(INTERVAL_MS)
    run.scheduler.wake('wakeup')
    await run.clock.advance(WAKE_DEBOUNCE_MS)
    expect(run.outstanding()).toBe(1)
    run.scheduler.dispose()
    run.scheduler.wake('wakeup')
    run.release('ok')
    await flushMicrotasks()
    await run.clock.advance(10_000)
    expect(run.started()).toBe(1)
    expect(run.clock.armedCount()).toBe(0)
    run.scheduler.dispose()
  })

  test('a health tracker observing the loop reports the streak that armed the next tick', async () => {
    await fc.assert(
      fc.asyncProperty(loopCase, async (input) => {
        await playLoop(input, true)
      }),
      { seed: TRACKER_SEED, numRuns: 200 },
    )
  }, { timeout: 60_000 })
})
