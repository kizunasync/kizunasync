/**
 * The cursor tokens the codec properties try, shared by the tests of the
 * TypeScript codec and of the SQL pack so both are judged on the same inputs:
 * two tables of pinned spellings, every short string over an alphabet, and a
 * generator of cursors with one edit.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as fc from 'fast-check'

type TParts = { start: bigint | null; mark: bigint; holes: bigint[] }

type TTextEditKind = 'insert' | 'delete' | 'replace' | 'zero' | 'sign' | 'double' | 'trail'

type TEdit =
  | { kind: 'swap' | 'repeat' | 'hole-at-mark' }
  | { kind: TTextEditKind; at: number; char: string }

// MARK: - Pinned spellings

const vectors = JSON.parse(readFileSync(join(import.meta.dir, 'cursor-token-vectors.json'), 'utf8')) as { accept: string[]; reject: string[] }

/** Above every number the tables spell, so each can sit below it as a hole. */
const HIGHEST_MARK = '100000000000000000000'

/** Numbers at and past what a double, a signed and an unsigned 64-bit integer hold. */
const WIDE_NUMBERS = ['9007199254740993', '9223372036854775807', '9223372036854775808', '18446744073709551616', '99999999999999999999']

/** Canonical spellings: every form, and each wide number as the mark, the start and a hole. */
export const ACCEPTED_TOKENS: readonly string[] = [
  ...vectors.accept,
  '0', '7', '42', '42~3.7', '0:2', '0:5', '7:42', '12:3', '100:10', '6~5', '4:9~5', '4:9~5.7', '7:42~3.7',
  '9223372036854775807~9223372036854775806',
  ...WIDE_NUMBERS.flatMap((wide) => [wide, `${wide}:1`, `${HIGHEST_MARK}~${wide}`]),
]

/** Spellings outside the grammar or its hole rules, each wide number as a hole equal to the mark included. */
export const REFUSED_TOKENS: readonly string[] = [
  ...vectors.reject,
  '', ':', ':1', ':5', ':6', '1:', '4:', '5:', '-1:5', '-1:6', '+1:5', '+1:6', '1:2:3', '1::2', '00', '01', '01:5', '04:6', '5:01', '1: 2', ' 1:2', 'a:1', '5\n',
  '1:2~', '1:~2', '1~', '1~0', '1~1', '5~', '5~0', '5~5', '5~2.2', '5~3.2', '9~1.1', '5:5~5', '5:5~3.2',
  ...WIDE_NUMBERS.map((wide) => `${wide}~${wide}`),
]

// MARK: - Every short string

/** Every string over `alphabet` of length 0 to `maxLength`. */
export function listStrings(alphabet: readonly string[], maxLength: number): string[] {
  const all = ['']
  let longest = ['']

  for (let length = 1; length <= maxLength; length += 1) {
    longest = longest.flatMap((prefix) => alphabet.map((char) => prefix + char))
    all.push(...longest)
  }
  return all
}

// MARK: - Generated cursors

const ALPHABET = [...'0123456789:~.-+ \n']

const EDGE_NUMBERS = [0n, 1n, 2n, 9n, 10n, 2n ** 53n - 1n, 2n ** 53n, 2n ** 63n - 2n, 2n ** 63n - 1n, 2n ** 63n, 2n ** 64n - 1n, 2n ** 64n]

const cursorNumber = fc.oneof(fc.constantFrom(...EDGE_NUMBERS), fc.bigInt({ min: 0n, max: 40n }), fc.bigInt({ min: 0n, max: 2n ** 80n }))

const cursorStart = fc.option(cursorNumber)

const ascending = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0)

const canonicalParts: fc.Arbitrary<TParts> = fc
  .record({ start: cursorStart, holes: fc.uniqueArray(cursorNumber.filter((hole) => hole > 0n), { maxLength: 6 }), gap: cursorNumber })
  .map(({ start, holes, gap }) => {
    const sorted = [...holes].sort(ascending)

    return { start, holes: sorted, mark: (sorted.at(-1) ?? -1n) + gap + 1n }
  })

const unorderedParts: fc.Arbitrary<TParts> = fc.record({ start: cursorStart, mark: cursorNumber, holes: fc.array(cursorNumber, { maxLength: 6 }) })

const cursorEdit: fc.Arbitrary<TEdit> = fc.oneof(
  fc.record({ kind: fc.constantFrom('swap' as const, 'repeat' as const, 'hole-at-mark' as const) }),
  fc.record({
    kind: fc.constantFrom('insert' as const, 'delete' as const, 'replace' as const, 'zero' as const, 'sign' as const, 'double' as const, 'trail' as const),
    at: fc.nat({ max: 200 }),
    char: fc.constantFrom(...ALPHABET),
  }),
)

function editHoles(parts: TParts, kind: 'swap' | 'repeat' | 'hole-at-mark'): TParts {
  const holes = [...parts.holes]

  if (kind === 'swap') {
    holes.reverse()
  } else if (kind === 'repeat') {
    holes.push(...holes.slice(-1))
  } else {
    holes.splice(-1, 1, parts.mark)
  }
  return { ...parts, holes }
}

function spell({ start, mark, holes }: TParts): string {
  const prefix = start === null ? '' : `${start}:`
  const suffix = holes.length === 0 ? '' : `~${holes.join('.')}`

  return `${prefix}${mark}${suffix}`
}

/** One textual edit: a character inserted, removed or replaced, a leading zero, a sign, or a doubled or trailing separator. */
function editText(token: string, edit: { kind: TTextEditKind; at: number; char: string }): string {
  const separators = [...token].flatMap((char, index) => (':~.'.includes(char) ? [index] : []))
  const numberStarts = [0, ...separators.map((index) => index + 1)]
  const at = edit.at % (token.length + 1)
  const numberStart = numberStarts[edit.at % numberStarts.length]!
  const separator = separators[edit.at % Math.max(separators.length, 1)] ?? token.length
  const splice = (index: number, removed: number, added: string): string => token.slice(0, index) + added + token.slice(index + removed)
  const edits: Record<TTextEditKind, () => string> = {
    insert: () => splice(at, 0, edit.char),
    delete: () => splice(at, 1, ''),
    replace: () => splice(at, 1, edit.char),
    zero: () => splice(numberStart, 0, '0'),
    sign: () => splice(numberStart, 0, edit.at % 2 === 0 ? '-' : '+'),
    double: () => splice(separator, 0, token[separator] ?? '.'),
    trail: () => token + ':~.'[edit.at % 3]!,
  }

  return edits[edit.kind]()
}

function spellEdited(parts: TParts, edit: TEdit | null): string {
  if (edit === null) {
    return spell(parts)
  }
  if ('char' in edit) {
    return editText(spell(parts), edit)
  }
  return spell(editHoles(parts, edit.kind))
}

const editedCursor = fc
  .tuple(fc.oneof(canonicalParts, unorderedParts), fc.oneof({ weight: 2, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: cursorEdit }))
  .map(([parts, edit]) => spellEdited(parts, edit))

const shortString = fc.string({ unit: fc.constantFrom(...ALPHABET), maxLength: 10, size: 'max' })

/** Half built cursors (holes canonical or in random order, a third with one edit), half short strings. */
export const cursorTokenArbitrary: fc.Arbitrary<string> = fc.oneof(editedCursor, shortString)
