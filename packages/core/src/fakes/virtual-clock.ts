export interface IVirtualClock {
  setTimer: (callback: () => void, delayMs: number) => unknown
  clearTimer: (handle: unknown) => void

  /** Fires every timer due within the window, in time order, letting callbacks re-arm, and settles after each one so a finished attempt's continuation runs before the next timer. */
  advance: (ms: number) => Promise<void>

  /** The same without settling, for code whose timer path is fully synchronous. */
  advanceNow: (ms: number) => void

  now: () => number
  armedCount: () => number
}

const settleTwoTurns = async (): Promise<void> => {
  await new Promise<void>((resolve) => setImmediate(resolve))
  await new Promise<void>((resolve) => setImmediate(resolve))
}

export function createVirtualClock(options?: { settle?: () => Promise<void> }): IVirtualClock {
  const pending = new Map<number, { at: number; callback: () => void }>()
  const settle = options?.settle ?? settleTwoTurns
  let nowMs = 0
  let nextHandle = 0
  const takeDue = (throughMs: number): (() => void) | null => {
    let dueHandle: number | null = null
    let dueAt = Number.POSITIVE_INFINITY

    for (const [handle, entry] of pending) {
      if (entry.at <= throughMs && entry.at < dueAt) {
        dueHandle = handle
        dueAt = entry.at
      }
    }

    if (dueHandle === null) {
      return null
    }
    const entry = pending.get(dueHandle)

    if (entry === undefined) {
      return null
    }
    pending.delete(dueHandle)
    nowMs = entry.at

    return entry.callback
  }

  return {
    setTimer: (callback, delayMs) => {
      nextHandle += 1
      pending.set(nextHandle, { at: nowMs + delayMs, callback })

      return nextHandle
    },
    clearTimer: (handle) => {
      pending.delete(handle as number)
    },
    advance: async (ms) => {
      const target = nowMs + ms

      for (;;) {
        const callback = takeDue(target)

        if (callback === null) {
          break
        }
        callback()
        await settle()
      }
      nowMs = target
    },
    advanceNow: (ms) => {
      const target = nowMs + ms

      for (;;) {
        const callback = takeDue(target)

        if (callback === null) {
          break
        }
        callback()
      }
      nowMs = target
    },
    now: () => nowMs,
    armedCount: () => pending.size,
  }
}
