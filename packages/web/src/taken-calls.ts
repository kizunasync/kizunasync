/**
 * A leading tab records the follower calls its worker was given. A follower
 * re-posts a call it has heard no `accepted` for, so the same id can arrive
 * twice; the record lets the leader refuse an id it already ran. Follower ids
 * are `<tag>:<counter>` with a counter that only goes up, so the record keeps
 * per tag the counters as ranges `{ first, last }` and a tab that leads for
 * days holds a few numbers per follower instead of one id per call.
 */

export interface ITakenCalls {
  /** Whether the call was recorded. */
  has(id: string): boolean

  /** Records a call. False, and nothing changes, when it was recorded before. */
  take(id: string): boolean
}

type TRange = { first: number; last: number }

function insertCounter(ranges: TRange[], counter: number): boolean {
  if (ranges.some((range) => counter >= range.first && counter <= range.last)) {
    return false
  }
  const before = ranges.find((range) => range.last === counter - 1)

  if (before !== undefined) {
    before.last = counter
  } else {
    ranges.push({ first: counter, last: counter })
  }

  return true
}

/** How many ranges one tag holds after these counters are taken in the given order. */
export function countTakenRanges(counters: readonly number[]): number {
  const ranges: TRange[] = []

  for (const counter of counters) {
    insertCounter(ranges, counter)
  }

  return ranges.length
}

function readCallId(id: string): { tag: string; counter: number } | null {
  const split = id.lastIndexOf(':')
  const suffix = split < 0 ? '' : id.slice(split + 1)
  const counter = Number(suffix)

  if (!/^-?\d+$/.test(suffix) || !Number.isSafeInteger(counter)) {
    return null
  }

  return { tag: id.slice(0, split), counter }
}

export function createTakenCalls(): ITakenCalls {
  const byTag = new Map<string, TRange[]>()
  const calls = {
    has: (id: string): boolean => {
      const parsed = readCallId(id)

      if (parsed === null) {
        return false
      }

      return (byTag.get(parsed.tag) ?? []).some((range) => parsed.counter >= range.first && parsed.counter <= range.last)
    },
    take: (id: string): boolean => {
      const parsed = readCallId(id)

      if (parsed === null) {
        return true
      }
      const ranges = byTag.get(parsed.tag) ?? []

      if (!insertCounter(ranges, parsed.counter)) {
        return false
      }
      byTag.set(parsed.tag, ranges)

      return true
    },
  }

  return calls
}
