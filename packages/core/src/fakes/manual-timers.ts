export interface IManualTimers {
  setTimer: (callback: () => void, delayMs: number) => unknown
  clearTimer: (handle: unknown) => void
  armedDelays: number[]
  armed: () => number[]
  fireAll: () => void
}

export function createManualTimers(): IManualTimers {
  const pending = new Map<number, { callback: () => void; delayMs: number }>()
  const armedDelays: number[] = []
  let next = 0

  return {
    setTimer: (callback, delayMs) => {
      next += 1
      armedDelays.push(delayMs)
      pending.set(next, { callback, delayMs })

      return next
    },
    clearTimer: (handle) => {
      pending.delete(handle as number)
    },
    armedDelays,
    armed: () => [...pending.values()].map((entry) => entry.delayMs),
    fireAll: () => {
      for (const [handle, entry] of [...pending]) {
        pending.delete(handle)
        entry.callback()
      }
    },
  }
}
