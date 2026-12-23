/**
 * Cursor token codec tests (D-cursor-opaque-token).
 *
 * Acceptance over every short string and generated cursors, the shared vectors
 * included, plus encode-side guards. Parse of a wire string that is not already
 * canonical is invalid; encode may still sort a hole set it is building.
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as fc from 'fast-check'
import { CURSOR_TOKEN, decodeCursor, encodeCursor, parseCursorToken } from './cursor-token'
import { ACCEPTED_TOKENS, REFUSED_TOKENS, cursorTokenArbitrary, listStrings } from './cursor-token-cases'

/** The nine characters every string of up to five is spelled from. */
const SHORT_ALPHABET = ['0', '1', '9', ':', '~', '.', '+', ' ', '\n']

const TOKEN_SEED = 22061

/** A decimal with no leading zero. */
const isDecimal = (part: string): boolean => part.length > 0 && [...part].every((char) => '0123456789'.includes(char)) && (part === '0' || !part.startsWith('0'))

/** Order of two such decimals, by length and then by text. */
const isBelow = (a: string, b: string): boolean => (a.length === b.length ? a < b : a.length < b.length)

/** The parts of a canonical token, or null: the grammar read without a pattern or a number type. */
function readCursor(token: string): { start: string | null; highWater: string; holes: string[] } | null {
  const colon = token.indexOf(':')
  const start = colon === -1 ? null : token.slice(0, colon)
  const position = token.slice(colon + 1)
  const tilde = position.indexOf('~')
  const highWater = tilde === -1 ? position : position.slice(0, tilde)
  const holes = tilde === -1 ? [] : position.slice(tilde + 1).split('.')
  const numbers = [start ?? '0', highWater, ...holes].every(isDecimal)
  const ordered = holes.every((hole, index) => hole !== '0' && isBelow(hole, highWater) && (index === 0 || isBelow(holes[index - 1]!, hole)))

  return numbers && ordered ? { start, highWater, holes } : null
}

describe('cursor codec', () => {
  test('every short string is judged by the grammar alone and re-encodes unchanged', () => {
    const wrong: string[] = []

    for (const token of [...listStrings(SHORT_ALPHABET, 5), ...ACCEPTED_TOKENS, ...REFUSED_TOKENS]) {
      const parsed = parseCursorToken(token)

      if ((parsed !== null) !== (readCursor(token) !== null) || (parsed !== null && encodeCursor(parsed) !== token)) {
        wrong.push(token)
      }
    }

    expect(wrong.slice(0, 5)).toEqual([])
  })

  test('a token is accepted exactly when it is the canonical text of a cursor', async () => {
    expect(ACCEPTED_TOKENS.filter((token) => readCursor(token) === null)).toEqual([])
    expect(REFUSED_TOKENS.filter((token) => readCursor(token) !== null)).toEqual([])

    await fc.assert(
      fc.property(cursorTokenArbitrary, (token) => {
        if (readCursor(token) === null) {
          expect(() => decodeCursor(token)).toThrow(`decodeCursor: invalid cursor token: ${token}`)
        } else {
          expect(encodeCursor(decodeCursor(token))).toBe(token)
        }
      }),
      { seed: TOKEN_SEED, numRuns: 2000, examples: [...ACCEPTED_TOKENS, ...REFUSED_TOKENS].map((token): [string] => [token]) },
    )
  })

  test('decodes every server-authored form', () => {
    expect(decodeCursor('0')).toEqual({ start: null, highWater: 0n, holes: [] })
    expect(decodeCursor('42')).toEqual({ start: null, highWater: 42n, holes: [] })
    expect(decodeCursor('6~5')).toEqual({ start: null, highWater: 6n, holes: [5n] })
    expect(decodeCursor('0:2')).toEqual({ start: 0n, highWater: 2n, holes: [] })
    expect(decodeCursor('4:9~5.7')).toEqual({ start: 4n, highWater: 9n, holes: [5n, 7n] })
  })

  test('a start above the high-water is a valid continuation', () => {
    expect(decodeCursor('12:3')).toEqual({ start: 12n, highWater: 3n, holes: [] })
  })

  test('encodes empty holes to the bare decimal', () => {
    expect(encodeCursor({ start: null, highWater: 6n, holes: [] })).toBe('6')
    expect(encodeCursor({ start: null, highWater: 0n, holes: [] })).toBe('0')
  })

  test('encodes a continuation token with its start', () => {
    expect(encodeCursor({ start: 0n, highWater: 2n, holes: [] })).toBe('0:2')
    expect(encodeCursor({ start: 4n, highWater: 9n, holes: [7n, 5n] })).toBe('4:9~5.7')
  })

  test('encode sorts a hole set it is building', () => {
    expect(encodeCursor({ start: null, highWater: 10n, holes: [8n, 3n, 5n] })).toBe('10~3.5.8')
  })

  test('encode throws when a hole equals highWater', () => {
    expect(() => encodeCursor({ start: null, highWater: 6n, holes: [6n] })).toThrow(
      'encodeCursor: hole 6 must be strictly less than highWater 6',
    )
  })

  test('encode throws when a hole exceeds highWater', () => {
    expect(() => encodeCursor({ start: null, highWater: 5n, holes: [7n] })).toThrow(
      'encodeCursor: hole 7 must be strictly less than highWater 5',
    )
  })

  test('encode throws on a negative start', () => {
    expect(() => encodeCursor({ start: -1n, highWater: 5n, holes: [] })).toThrow('encodeCursor: start -1 must be >= 0')
  })

  test('common.schema.json cursor.pattern equals CURSOR_TOKEN.source', () => {
    const schema = JSON.parse(
      readFileSync(join(import.meta.dir, '../schemas/common.schema.json'), 'utf8'),
    ) as { $defs: { cursor: { pattern: string } } }

    expect(schema.$defs.cursor.pattern).toBe(CURSOR_TOKEN.source)
  })

  const position = fc.bigInt({ min: 0n, max: 2n ** 80n })
  const holes = fc.uniqueArray(fc.bigInt({ min: 1n, max: 2n ** 64n }), { maxLength: 12 })

  test('accepted encodings round-trip with sorted holes without mutating the input', async () => {
    await fc.assert(
      fc.property(fc.option(position), position, holes, (start, gap, input) => {
        const sorted = [...input].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        const highWater = (sorted.at(-1) ?? 0n) + gap + 1n
        const original = [...input]
        const wire = encodeCursor({ start, highWater, holes: input })

        expect(input).toEqual(original)
        expect(decodeCursor(wire)).toEqual({ start, highWater, holes: sorted })
        expect(encodeCursor(decodeCursor(wire))).toBe(wire)
      }),
    )
  })

  test('encode rejects negative positions and invalid or repeated holes', async () => {
    await fc.assert(
      fc.property(position, position, (a, b) => {
        const start = a
        const highWater = b + 3n
        const token = { start, highWater, holes: [] }

        expect(() => encodeCursor({ ...token, highWater: -a - 1n })).toThrow('highWater must be >= 0')
        expect(() => encodeCursor({ ...token, start: -a - 1n })).toThrow('start')
        expect(() => encodeCursor({ ...token, holes: [-a] })).toThrow('must be >= 1')
        expect(() => encodeCursor({ ...token, holes: [highWater + a] })).toThrow('strictly less')
        expect(() => encodeCursor({ ...token, holes: [b + 2n, 1n, b + 2n] })).toThrow('duplicate hole')
      }),
    )
  })
})
