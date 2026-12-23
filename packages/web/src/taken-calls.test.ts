/// <reference types="bun" />

import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { countTakenRanges, createTakenCalls } from './taken-calls'

const SEED = 1
const RUNS = 400

const tags = ['a', 'b', 'c', 'd'] as const

const wellFormedId = fc.tuple(fc.constantFrom(...tags), fc.integer({ min: 1, max: 60 })).map(([tag, counter]) => `${tag}:${counter}`)

const otherShape = fc.oneof(
  fc.constant(''),
  fc.constant('nocolon'),
  fc.constant('tag:'),
  fc.constant('tag:1.5'),
  fc.constant('tag:NaN'),
  fc.string({ maxLength: 12 }).filter((value) => !/^.+:\d+$/.test(value)),
)

describe('taken calls', () => {
  test('a call is taken once, whatever order the ids arrive in', async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.oneof(wellFormedId, wellFormedId, otherShape), { minLength: 1, maxLength: 80 }),
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 1, max: 40 }),
        (ids, start, length) => {
          const taken = createTakenCalls()
          const seen = new Set<string>()

          for (const id of ids) {
            const split = id.lastIndexOf(':')
            const suffix = split < 0 ? '' : id.slice(split + 1)
            const wellFormed = /^-?\d+$/.test(suffix) && Number.isSafeInteger(Number(suffix))
            const first = !seen.has(id)
            const answered = taken.take(id)

            if (wellFormed) {
              expect(answered).toBe(first)

              if (first) {
                seen.add(id)
              }
              expect(taken.has(id)).toBe(seen.has(id))
            } else {
              expect(answered).toBe(true)
              expect(taken.has(id)).toBe(false)
            }
            for (const previous of seen) {
              expect(taken.has(previous)).toBe(true)
            }
          }

          const ordered = createTakenCalls()
          const tag = 'order'
          const counters: number[] = []

          for (let counter = start; counter < start + length; counter += 1) {
            counters.push(counter)
            expect(ordered.take(`${tag}:${counter}`)).toBe(true)
          }
          expect(countTakenRanges(counters)).toBe(1)
        },
      ),
      { seed: SEED, numRuns: RUNS },
    )
  })
})
