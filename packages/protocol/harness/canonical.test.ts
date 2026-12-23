import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { assertCanonicalFile, canonicalize, compareUtf8 } from './canonical'

const INDENT = '  '

function renderReference(value: unknown, depth: number): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return '[]'
    }
    const inner = INDENT.repeat(depth + 1)
    const items = value.map((item) => `${inner}${renderReference(item, depth + 1)}`)

    return `[\n${items.join(',\n')}\n${INDENT.repeat(depth)}]`
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)

    if (entries.length === 0) {
      return '{}'
    }
    entries.sort((left, right) => Buffer.compare(Buffer.from(left[0], 'utf8'), Buffer.from(right[0], 'utf8')))
    const inner = INDENT.repeat(depth + 1)
    const lines = entries.map(([key, item]) => `${inner}${JSON.stringify(key)}: ${renderReference(item, depth + 1)}`)

    return `{\n${lines.join(',\n')}\n${INDENT.repeat(depth)}}`
  }
  throw new Error(`reference serializer refused ${typeof value}`)
}

const nfcString = fc
  .array(fc.integer({ min: 0, max: 0x10ffff }).filter((code) => code < 0xd800 || code > 0xdfff), { maxLength: 8 })
  .map((codes) => String.fromCodePoint(...codes).normalize('NFC'))
  .filter((text) => text === text.normalize('NFC') && !/\p{Surrogate}/u.test(text))

const canonicalValue: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
  value: fc.oneof(
    { maxDepth: 4 },
    fc.constant(null),
    fc.boolean(),
    fc.integer({ min: 0, max: 2 ** 31 - 1 }),
    nfcString,
    fc.array(tie('value'), { maxLength: 4 }),
    fc.dictionary(nfcString, tie('value'), { maxKeys: 5 }),
  ),
})).value

const requiredKeys = fc.constant({
  '12': 1,
  '\uFF5E': 2,
  '😀': 3,
  '\u007F': 4,
  '\u2028': 5,
  '\u0001': 6,
})

function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(reverseKeys)
  }
  if (typeof value === 'object' && value !== null) {
    const reversed: Record<string, unknown> = {}

    for (const key of Object.keys(value).reverse()) {
      reversed[key] = reverseKeys((value as Record<string, unknown>)[key])
    }
    return reversed
  }
  return value
}

function keysAscend(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.every(keysAscend)
  }
  if (typeof value === 'object' && value !== null) {
    const sorted = [...Object.keys(value)].sort((left, right) => Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8')))
    const text = canonicalize(value)
    let cursor = 0

    for (const key of sorted) {
      const at = text.indexOf(`${JSON.stringify(key)}:`, cursor)

      if (at < 0) {
        return false
      }
      cursor = at + JSON.stringify(key).length + 1
    }
    return Object.values(value).every(keysAscend)
  }
  return true
}

function loneSurrogate(): fc.Arbitrary<string> {
  return fc.integer({ min: 0xd800, max: 0xdfff }).map((code) => `|${String.fromCharCode(code)}|a`)
}

// MARK: - canonicalize

describe('canonicalize', () => {
  test('rejects floats, negatives, -0 and int64-range numbers (C-4 [DR:cursor-and-sequence-decimal-string-grammar])', () => {
    expect(() => canonicalize(1.5)).toThrow('C-4')
    expect(() => canonicalize(-1)).toThrow('C-4')
    expect(() => canonicalize(-0)).toThrow('C-4')
    expect(() => canonicalize(2 ** 31)).toThrow('C-4')
  })

  test('rejects non-NFC strings (C-5)', () => {
    expect(() => canonicalize('e\u0301')).toThrow('NFC')
    expect(canonicalize('é')).toBe('"é"\n')
  })

  test('canonical JSON equals a reference serializer and survives the disk', async () => {
    expect(canonicalize({ b: 1, a: { z: 1, y: 2 } })).toBe('{\n  "a": {\n    "y": 2,\n    "z": 1\n  },\n  "b": 1\n}\n')
    expect(Object.keys(JSON.parse(canonicalize({ a: 1, _x: 1, $ref: 1, Z: 1 })) as object)).toEqual(['$ref', 'Z', '_x', 'a'])
    expect(canonicalize([2, 1, 0])).toBe('[\n  2,\n  1,\n  0\n]\n')
    expect(canonicalize({ a: [], b: {} })).toBe('{\n  "a": [],\n  "b": {}\n}\n')
    expect(canonicalize(null)).toBe('null\n')
    expect(canonicalize(0)).toBe('0\n')
    expect(canonicalize(2 ** 31 - 1)).toBe('2147483647\n')
    expect(canonicalize('a"b\\c\nd\u0001')).toBe('"a\\"b\\\\c\\nd\\u0001"\n')

    await fc.assert(
      fc.property(fc.oneof(canonicalValue, requiredKeys, fc.tuple(canonicalValue, requiredKeys).map(([value, keys]) => ({ extra: value, ...keys }))), (value) => {
        const text = canonicalize(value)
        const bytes = Buffer.from(text, 'utf8')

        expect(text).toBe(`${renderReference(value, 0)}\n`)
        expect(bytes.toString('utf8')).toBe(text)
        expect(() => assertCanonicalFile('canonical.json', text)).not.toThrow()
        expect(canonicalize(JSON.parse(text))).toBe(text)
        expect(canonicalize(reverseKeys(value))).toBe(text)
        expect(keysAscend(value)).toBe(true)
      }),
      { seed: 11301, numRuns: 2000 },
    )
    await fc.assert(
      fc.property(nfcString, nfcString, (left, right) => {
        expect(Math.sign(compareUtf8(left, right))).toBe(Math.sign(Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))))
      }),
      { seed: 11302, numRuns: 2000 },
    )
    await fc.assert(
      fc.property(loneSurrogate(), fc.boolean(), (text, asKey) => {
        if (asKey) {
          expect(() => canonicalize({ [text]: 1 })).toThrow(/lone surrogate/)

          return
        }
        expect(() => canonicalize(text)).toThrow(/lone surrogate/)
      }),
      { seed: 11303, numRuns: 2000 },
    )
  })
})

// MARK: - compareUtf8

describe('compareUtf8', () => {
  test('orders by UTF-8 bytes, prefixes first', () => {
    expect(compareUtf8('a', 'b')).toBeLessThan(0)
    expect(compareUtf8('a', 'a')).toBe(0)
    expect(compareUtf8('ab', 'a')).toBeGreaterThan(0)
    expect(compareUtf8('Z', '_')).toBeLessThan(0)
    expect(compareUtf8('_', 'a')).toBeLessThan(0)
  })
})

// MARK: - assertCanonicalFile

describe('assertCanonicalFile', () => {
  test('reports the first divergent byte offset for unsorted keys', () => {
    expect(() => assertCanonicalFile('bad.json', '{\n  "b": 1,\n  "a": 2\n}\n')).toThrow('offset 5')
  })

  test('rejects a missing trailing newline', () => {
    expect(() => assertCanonicalFile('bad.json', '{}')).toThrow('C-7')
  })

  test('rejects CRLF line endings (C-1)', () => {
    expect(() => assertCanonicalFile('bad.json', '{\r\n  "a": 1\r\n}\r\n')).toThrow('C-7')
  })

  test('rejects a byte-order mark (C-1)', () => {
    expect(() => assertCanonicalFile('bad.json', '\ufeff{}\n')).toThrow('C-1')
  })

  test('rejects duplicate keys via the re-serialization comparison (C-9)', () => {
    expect(() => assertCanonicalFile('bad.json', '{\n  "a": 1,\n  "a": 2\n}\n')).toThrow('C-7')
  })

  test('rejects invalid JSON with the file path in the message', () => {
    expect(() => assertCanonicalFile('broken.json', '{nope')).toThrow('broken.json')
  })
})
