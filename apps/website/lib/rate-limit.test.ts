import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import * as fc from 'fast-check'
import { consumeRateLimit, MAX_TRACKED_KEYS, rateLimitTrackedKeyCountForTests, resetRateLimitForTests } from './rate-limit'

describe('consumeRateLimit', () => {
  beforeEach(() => {
    resetRateLimitForTests()
  })

  afterEach(() => {
    setSystemTime()
  })

  test('allows requests up to the limit within the window', async () => {
    const key = 'test:within-limit'

    expect(await consumeRateLimit(key, 60_000, 3)).toBe(true)
    expect(await consumeRateLimit(key, 60_000, 3)).toBe(true)
    expect(await consumeRateLimit(key, 60_000, 3)).toBe(true)
  })

  test('rejects once the limit is exceeded within the window', async () => {
    const key = 'test:exceeds-limit'

    expect(await consumeRateLimit(key, 60_000, 2)).toBe(true)
    expect(await consumeRateLimit(key, 60_000, 2)).toBe(true)
    expect(await consumeRateLimit(key, 60_000, 2)).toBe(false)
  })

  test('keeps distinct keys in separate buckets', async () => {
    expect(await consumeRateLimit('test:key-a', 60_000, 1)).toBe(true)
    expect(await consumeRateLimit('test:key-b', 60_000, 1)).toBe(true)
    expect(await consumeRateLimit('test:key-a', 60_000, 1)).toBe(false)
  })

  test('allows again once the window has elapsed', async () => {
    const key = 'test:window-expiry'

    expect(await consumeRateLimit(key, 40, 1)).toBe(true)
    expect(await consumeRateLimit(key, 40, 1)).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 70))
    expect(await consumeRateLimit(key, 40, 1)).toBe(true)
  })

  test('resetRateLimitForTests clears every bucket', async () => {
    const key = 'test:reset'

    expect(await consumeRateLimit(key, 60_000, 1)).toBe(true)
    expect(await consumeRateLimit(key, 60_000, 1)).toBe(false)
    resetRateLimitForTests()
    expect(await consumeRateLimit(key, 60_000, 1)).toBe(true)
  })

  test('evicts a key once its own window has fully elapsed, even if nothing calls it again', async () => {
    await consumeRateLimit('test:evict-abandoned', 40, 1)
    expect(rateLimitTrackedKeyCountForTests()).toBe(1)

    await new Promise((resolve) => setTimeout(resolve, 70))
    // A call for an unrelated key still sweeps the whole map first.
    await consumeRateLimit('test:evict-trigger', 60_000, 1)

    expect(rateLimitTrackedKeyCountForTests()).toBe(1)
  })

  test('caps the number of tracked keys, dropping the oldest once the cap is reached', async () => {
    for (let index = 0; index < MAX_TRACKED_KEYS; index += 1) {
      await consumeRateLimit(`test:cap-${index}`, 60_000, 1)
    }
    expect(rateLimitTrackedKeyCountForTests()).toBe(MAX_TRACKED_KEYS)

    // One more distinct key must evict the oldest rather than grow past the cap.
    expect(await consumeRateLimit('test:cap-0', 60_000, 1)).toBe(false)
    expect(await consumeRateLimit('test:cap-overflow', 60_000, 1)).toBe(true)
    expect(rateLimitTrackedKeyCountForTests()).toBe(MAX_TRACKED_KEYS)
    // The oldest key ('test:cap-0') was dropped, so it is treated as fresh again.
    expect(await consumeRateLimit('test:cap-0', 60_000, 1)).toBe(true)
  })

  test('answers like a limiter that checks every key on every call', async () => {
    const calls = fc.array(
      fc.record({
        elapsedMs: fc.nat({ max: 60 }),
        // A caller always asks about one key with the same window.
        bucket: fc.constantFrom({ key: 'a', windowMs: 20 }, { key: 'b', windowMs: 50 }, { key: 'c', windowMs: 50 }, { key: 'd', windowMs: 100 }),
        limit: fc.integer({ min: 0, max: 3 }),
      }),
      { maxLength: 40, size: 'max' },
    )

    await fc.assert(
      fc.asyncProperty(calls, async (steps) => {
        const tracked = new Map<string, { at: number[]; windowMs: number }>()
        let now = Date.UTC(2026, 0, 1)

        resetRateLimitForTests()

        for (const { elapsedMs, bucket: { key, windowMs }, limit } of steps) {
          now += elapsedMs
          setSystemTime(new Date(now))

          for (const [trackedKey, entry] of tracked) {
            entry.at = entry.at.filter((at) => at > now - entry.windowMs)

            if (entry.at.length === 0) {
              tracked.delete(trackedKey)
            }
          }
          const recent = (tracked.get(key)?.at ?? []).filter((at) => at > now - windowMs)
          const allowed = recent.length < limit

          tracked.set(key, { at: allowed ? [...recent, now] : recent, windowMs })
          expect(await consumeRateLimit(key, windowMs, limit)).toBe(allowed)
          expect(rateLimitTrackedKeyCountForTests()).toBe(tracked.size)
        }
      }),
      { seed: 1, numRuns: 500 },
    )
  })
})
