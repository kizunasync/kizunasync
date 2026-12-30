/**
 * Replaces `setTimeout` and `clearTimeout` so a tab history can run minutes of
 * budgets without waiting on the wall clock. The timer queue is the one
 * `createVirtualClock` already keeps; this helper only installs it on the
 * globals the transports call, then restores those globals.
 */

import { createVirtualClock } from '@kizunasync/core/fakes'

export function installVirtualClock(): {
  now(): number
  advance(ms: number): Promise<void>
  restore(): void
} {
  const clock = createVirtualClock()
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout

  globalThis.setTimeout = ((callback: TimerHandler, delay?: number) => {
    return clock.setTimer(typeof callback === 'function' ? () => callback() : () => undefined, delay ?? 0)
  }) as typeof setTimeout
  globalThis.clearTimeout = ((handle?: unknown) => {
    clock.clearTimer(handle)
  }) as typeof clearTimeout

  return {
    now: () => clock.now(),
    advance: async (ms) => {
      await new Promise<void>((resolve) => {
        setImmediate(resolve)
      })
      await clock.advance(ms)
    },
    restore: () => {
      globalThis.setTimeout = originalSetTimeout
      globalThis.clearTimeout = originalClearTimeout
    },
  }
}
