/// <reference types="bun" />
// MARK: - PostgREST clause parser unit tests

/**
 * The grammar is pinned without an engine: quoting, `in.(…)` lists, dotted
 * values, and every refusal. The last describe block checks on the compiled
 * kernel that a decoded clause selects the rows its operator describes.
 */

import { afterAll, describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { defineConfig } from '../config/config'
import { MEMORY_STORE } from '../fakes/memory-store'
import { createIdleRemote } from '../fakes/remotes'
import { EEngineErrorCode, TEngineError, type TColumnValue, type TQueryFilter } from '../wire/types'
import { parseFilterClause, parseFilterList, parseNotArgs, splitTopLevelCommas } from './filter-clauses'
import { createFilterMethods } from './filter-methods'
import { createKizunaSync, type IKizunaSync } from './kizunasync'
import { loadNapiAddon } from './napi-loader'

const refusalOf = (call: () => unknown): TEngineError => {
  try {
    call()
  } catch (error) {
    if (error instanceof TEngineError) {
      return error
    }
    throw error
  }
  throw new Error('expected a TEngineError')
}

const CLAUSE_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in'] as const
const LIST_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is', 'in'] as const
const COLUMN_HEAD = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$'
const COLUMN_INNER = `${COLUMN_HEAD} `
const SPECIAL_CHARS = ['"', '\\', ',', '(', ')', '.', ' ', '\n', 'a', '*', "'"]
const MUST_NUMBERS = [0, 1e-7, 1e21, 1e+21, 5e-324, 1.7976931348623157e308, 2 ** 53, -3, 1.5, 1.5e-7]
const PAD = fc.constantFrom('', ' ', '\n')

const utf16Unit = fc.integer({ min: 0, max: 0xffff }).map((code) => String.fromCharCode(code))
const utf16String = fc.array(utf16Unit, { maxLength: 12 }).map((units) => units.join(''))
const specialString = fc.array(fc.constantFrom(...SPECIAL_CHARS), { maxLength: 12 }).map((units) => units.join(''))

const finiteDouble = fc.oneof(
  fc.constantFrom(...MUST_NUMBERS),
  fc.double({ noNaN: true, noDefaultInfinity: true }).map((value) => (Object.is(value, -0) ? 0 : value)),
)

const columnArb = fc
  .tuple(
    fc.constantFrom(...COLUMN_HEAD.split('')),
    fc.array(fc.constantFrom(...COLUMN_INNER.split('')), { maxLength: 8 }),
    fc.constantFrom(...COLUMN_HEAD.split('')),
  )
  .map(([head, inner, tail]) => `${head}${inner.join('')}${tail}`)

const scalarArb: fc.Arbitrary<TColumnValue> = fc.oneof(fc.constant(null), fc.boolean(), finiteDouble, utf16String, specialString, fc.constantFrom('007', '', 'a\\b'))

/** Strings always double quoted with `\"` and `\\`; everything else through String. */
function printScalar(value: TColumnValue): string {
  if (typeof value === 'string') {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  }
  return String(value)
}

type TPrintedClause = { clause: string; node: TQueryFilter }

function printClause(column: string, op: (typeof LIST_OPS)[number], negated: boolean, value: TColumnValue, values: TColumnValue[]): TPrintedClause {
  const prefix = negated ? 'not.' : ''
  const printedValue = op === 'in' ? `(${values.map(printScalar).join(',')})` : op === 'is' ? printScalar(value === null || typeof value === 'boolean' ? value : null) : printScalar(value)
  const clause = `${column}.${prefix}${op}.${printedValue}`
  const leaf: TQueryFilter =
    op === 'in'
      ? { kind: 'in', column, values }
      : op === 'is'
        ? { kind: 'is', column, value: value === null || typeof value === 'boolean' ? value : null }
        : { kind: op, column, value }

  return { clause, node: negated ? { kind: 'not', filter: leaf } : leaf }
}

const printedClauseArb: fc.Arbitrary<TPrintedClause> = fc
  .tuple(columnArb, fc.boolean(), fc.constantFrom(...LIST_OPS), scalarArb, fc.array(scalarArb, { maxLength: 5 }), fc.oneof(fc.constant(null), fc.boolean()))
  .map(([column, negated, op, value, values, isValue]) => printClause(column, op, negated, op === 'is' ? isValue : value, values))

const printedListArb = fc.tuple(fc.array(printedClauseArb, { minLength: 1, maxLength: 6 }), fc.array(fc.tuple(PAD, PAD), { minLength: 1, maxLength: 6 })).map(([clauses, pads]) => {
  const printed = clauses.map((entry) => entry.clause)
  const nodes = clauses.map((entry) => entry.node)
  const text = printed.map((clause, index) => `${pads[index]?.[0] ?? ''}${clause}${pads[index]?.[1] ?? ''}`).join(',')

  return { printed, nodes, text }
})

function joinPadded(clauses: string[], pads: Array<[string, string]>): string {
  return clauses.map((clause, index) => `${pads[index]?.[0] ?? ''}${clause}${pads[index]?.[1] ?? ''}`).join(',')
}

const validClauseArb = fc.tuple(columnArb, fc.constantFrom('eq.1', 'is.null', 'in.(1,2)')).map(([column, rest]) => `${column}.${rest}`)

const groupArb = fc
  .tuple(
    fc.array(validClauseArb, { maxLength: 2 }),
    fc.constantFrom('and', 'or', 'not', 'AND', 'Or', 'not.and', 'not.or', ''),
    fc.array(fc.constantFrom(' ', '\t', '\n'), { maxLength: 2 }).map((chars) => chars.join('')),
    fc.oneof(fc.array(validClauseArb, { minLength: 1, maxLength: 2 }), fc.constant(['and(a.eq.1)'])),
    fc.array(validClauseArb, { maxLength: 2 }),
    fc.array(fc.tuple(PAD, PAD), { minLength: 6, maxLength: 6 }),
    fc.boolean(),
  )
  .map(([before, word, space, inner, after, pads, leading]) => {
    const group = `${word}${space}(${inner.join(',')})`
    const clauses = [...(leading ? ['a.eq.1'] : []), ...before, group, ...after]

    return joinPadded(clauses, pads)
  })

const quotedColumnArb = fc
  .tuple(
    fc.array(validClauseArb, { maxLength: 2 }),
    columnArb,
    fc.constantFrom('is.null', 'eq.1', 'not.in.(1,2)'),
    fc.array(validClauseArb, { maxLength: 2 }),
    fc.array(fc.tuple(PAD, PAD), { minLength: 5, maxLength: 5 }),
  )
  .map(([before, column, rest, after, pads]) => joinPadded([...before, `"${column}".${rest}`, ...after], pads))

const tokenSoupArb = fc
  .array(fc.constantFrom('and', 'or', 'not', 'eq', 'in', 'is', 'like', 'null', '1', 'a', '(', ')', '"', '\\', ',', '.', '*', ' '), { maxLength: 24 })
  .map((tokens) => tokens.join(''))

const anyTextArb = fc.oneof(fc.constantFrom('.like.', 'c.cs.1', '.eq.1'), fc.array(utf16Unit, { maxLength: 40 }).map((units) => units.join('')), tokenSoupArb, fc.array(fc.constantFrom('a', '.', 'eq', 'in', 'not', 'and', 'or', '(', ')', '"', '\\', ',', ' ', '1', '*', 'like', 'is', 'null'), { maxLength: 14 }).map((tokens) => tokens.join('')))

const TEN_OPS = new Set<string>(CLAUSE_OPS)

function leafOf(node: TQueryFilter): TQueryFilter {
  return node.kind === 'not' ? node.filter : node
}

function columnOf(node: TQueryFilter): string | null {
  const leaf = leafOf(node)

  return 'column' in leaf ? leaf.column : null
}

function isWellFormed(node: TQueryFilter): boolean {
  const leaf = leafOf(node)
  const column = columnOf(node)

  if (column === null || column.trim().length === 0 || /["(),.]/.test(column) || !TEN_OPS.has(leaf.kind)) {
    return false
  }
  return node.kind !== 'not' || leaf.kind !== 'not'
}

type TTruth = true | false | 'unknown'

function cellText(value: TColumnValue): string {
  return typeof value === 'string' ? value : String(value)
}

function ordered(left: TColumnValue, right: TColumnValue): number {
  if (typeof left === 'number' && typeof right === 'number') {
    return left === right ? 0 : left < right ? -1 : 1
  }
  const a = cellText(left)
  const b = cellText(right)

  return a === b ? 0 : a < b ? -1 : 1
}

function leafTruth(cell: TColumnValue, node: TQueryFilter): TTruth {
  if (node.kind === 'is') {
    if (node.value === null) {
      return cell === null
    }
    return cell === node.value
  }
  if (node.kind === 'in') {
    if (node.values.length === 0) {
      return false
    }
    if (cell === null) {
      return 'unknown'
    }
    if (node.values.some((value) => cell === value)) {
      return true
    }
    return node.values.some((value) => value === null) ? 'unknown' : false
  }
  if (node.kind !== 'eq' && node.kind !== 'neq' && node.kind !== 'gt' && node.kind !== 'gte' && node.kind !== 'lt' && node.kind !== 'lte') {
    return false
  }
  if (cell === null || node.value === null) {
    return 'unknown'
  }
  if (node.kind === 'eq') {
    return cell === node.value
  }
  if (node.kind === 'neq') {
    return cell !== node.value
  }
  const order = ordered(cell, node.value)

  if (node.kind === 'gt') {
    return order === 1
  }
  if (node.kind === 'gte') {
    return order >= 0
  }
  if (node.kind === 'lt') {
    return order === -1
  }
  return order <= 0
}

function nodeTruth(cell: TColumnValue, node: TQueryFilter): TTruth {
  if (node.kind === 'not') {
    const inner = nodeTruth(cell, node.filter)

    return inner === 'unknown' ? 'unknown' : !inner
  }
  if (node.kind === 'or') {
    let answer: TTruth = false

    for (const child of node.filters) {
      const truth = nodeTruth(cell, child)

      if (truth === true) {
        return true
      }
      if (truth === 'unknown') {
        answer = 'unknown'
      }
    }
    return answer
  }
  return leafTruth(cell, node)
}

const hasAddon = loadNapiAddon() !== null
const KERNEL_TABLE = 'items'
const kernelClient: IKizunaSync | null =
  !hasAddon
    ? null
    : createKizunaSync(MEMORY_STORE, createIdleRemote('the clause kernel property never syncs'), defineConfig({ tables: { [KERNEL_TABLE]: { sync: 'read-write' } } }), {
        pollIntervalMs: 0,
        shouldSyncAutomatically: () => false,
        inspector: false,
        now: () => '2020-01-01T00:00:00.000Z',
      })

afterAll(() => {
  kernelClient?.dispose()
})

describe('PostgREST clause parser', () => {
  test('parseFilterClause scalars and ops', () => {
    expect(parseFilterClause('rank.eq.2')).toEqual({ kind: 'eq', column: 'rank', value: 2 })
    expect(parseFilterClause('done.eq.false')).toEqual({
      kind: 'eq',
      column: 'done',
      value: false,
    })
    expect(parseFilterClause('note.is.null')).toEqual({
      kind: 'is',
      column: 'note',
      value: null,
    })
    expect(parseFilterClause('title.ilike.%a%')).toEqual({
      kind: 'ilike',
      column: 'title',
      pattern: '%a%',
    })
    expect(parseFilterClause('email.eq.a.b@c.d')).toEqual({
      kind: 'eq',
      column: 'email',
      value: 'a.b@c.d',
    })
  })

  test('a single quote is an ordinary character', () => {
    expect(splitTopLevelCommas("title.eq.'x,y',done.eq.true")).toEqual([
      "title.eq.'x",
      "y'",
      'done.eq.true',
    ])
    expect(parseFilterClause("title.eq.'x'")).toEqual({ kind: 'eq', column: 'title', value: "'x'" })
    expect(parseFilterList("title.eq.it's,done.eq.true")).toEqual([
      { kind: 'eq', column: 'title', value: "it's" },
      { kind: 'eq', column: 'done', value: true },
    ])
    expect(() => parseFilterList("title.eq.'x,y'")).toThrow(`invalid filter clause "y'" (expected column.op.value)`)
  })

  test('a value that only starts with a double quote stays as written', () => {
    expect(parseFilterClause('title.eq."a"b')).toEqual({ kind: 'eq', column: 'title', value: '"a"b' })
  })

  test('an unclosed double quote or an unbalanced parenthesis throws naming the clause', () => {
    expect(() => parseFilterList('rank.eq.1,title.eq."abc')).toThrow(
      'unclosed double quote in filter clause "title.eq."abc"',
    )
    expect(() => parseFilterList('title.eq."a\\"')).toThrow(
      'unclosed double quote in filter clause "title.eq."a\\""',
    )
    expect(() => parseFilterList('rank.eq.1,id.in.(p1,p2')).toThrow(
      'unbalanced parenthesis in filter clause "id.in.(p1,p2"',
    )
    expect(() => parseFilterList('title.eq.x),rank.eq.1')).toThrow(
      'unbalanced parenthesis in filter clause "title.eq.x)"',
    )
    expect(() => parseFilterClause('title.eq."abc')).toThrow(/unclosed double quote/)
    expect(() => parseFilterClause('id.in.(p1')).toThrow(/unbalanced parenthesis/)
    expect(() => splitTopLevelCommas('title.eq.x)')).toThrow(/unbalanced parenthesis/)
  })

  test('the builder refuses an unbalanced clause list with LOCAL_UNSUPPORTED naming the clause', () => {
    const methods = createFilterMethods<'SELF'>([], () => 'SELF')
    const refusals = [
      { call: () => methods.or('title.eq."abc'), clause: 'title.eq."abc' },
      { call: () => methods.and('id.in.(p1,p2'), clause: 'id.in.(p1,p2' },
      { call: () => methods.or('title.eq.x),rank.eq.1'), clause: 'title.eq.x)' },
    ]

    for (const { call, clause } of refusals) {
      const error = refusalOf(call)

      expect(error.code).toBe(EEngineErrorCode.LOCAL_UNSUPPORTED)
      expect(error.message).toContain(`in filter clause "${clause}"`)
    }
  })

  test('a * inside double quotes stays a literal asterisk in a like pattern', () => {
    expect(parseFilterClause('title.like.*plane*')).toEqual({
      kind: 'like',
      column: 'title',
      pattern: '*plane*',
    })
    expect(parseFilterClause('title.ilike."5*3,*"')).toEqual({
      kind: 'ilike',
      column: 'title',
      pattern: '5\\*3,\\*',
    })
    expect(parseFilterClause('title.like."a\\\\*"')).toEqual({
      kind: 'like',
      column: 'title',
      pattern: 'a\\*',
    })
    expect(parseFilterClause('title.like."%a,b%"')).toEqual({
      kind: 'like',
      column: 'title',
      pattern: '%a,b%',
    })
    expect(parseFilterClause('title.eq."a*"')).toEqual({ kind: 'eq', column: 'title', value: 'a*' })
  })

  test('invalid clauses throw', () => {
    expect(() => parseFilterClause('')).toThrow()
    expect(() => parseFilterClause('nope')).toThrow()
    expect(() => parseFilterClause('col.foo.1')).toThrow(/unsupported filter operator/)
    expect(() => parseFilterClause('col.is.maybe')).toThrow(/null\|true\|false/)
    expect(() => parseFilterClause('and(title.eq.x,done.eq.true)')).toThrow(/nested and\(\)\/or\(\)\/not\(\)/)
    expect(() => parseFilterClause('or(title.eq.x,done.eq.true)')).toThrow(/nested and\(\)\/or\(\)\/not\(\)/)
    expect(() => parseFilterClause('not(title.eq.x)')).toThrow(/nested and\(\)\/or\(\)\/not\(\)/)
  })

  test('a not. prefix takes one operator of the ten, and nesting stays refused', () => {
    expect(() => parseFilterClause('title.not.not.eq.x')).toThrow(/unsupported filter operator "not"/)
    expect(() => parseFilterClause('title.not.cs.x')).toThrow(/unsupported filter operator "cs"/)
    expect(() => parseFilterClause('title.not.x')).toThrow(/expected column.op.value/)
    expect(() => parseFilterClause('not(title.eq.x)')).toThrow(/nested and\(\)\/or\(\)\/not\(\)/)
  })

  test('parseNotArgs', () => {
    expect(parseNotArgs('rank', 'eq', 2)).toEqual({
      kind: 'not',
      filter: { kind: 'eq', column: 'rank', value: 2 },
    })
    expect(parseNotArgs('id', 'in', ['p2'])).toEqual({
      kind: 'not',
      filter: { kind: 'in', column: 'id', values: ['p2'] },
    })
    expect(() => parseNotArgs('rank', 'contains', 1)).toThrow()
    expect(() => parseNotArgs('id', 'in', 'nope')).toThrow()
    expect(() => parseNotArgs('rank', 'eq', { x: 1 })).toThrow()
  })

  test('a printed clause list decodes to the nodes it was printed from', async () => {
    expect(parseFilterList('id.in.(p1,p3)')).toEqual([{ kind: 'in', column: 'id', values: ['p1', 'p3'] }])
    expect(parseFilterClause('tag.in.("a,b",c)')).toEqual({ kind: 'in', column: 'tag', values: ['a,b', 'c'] })
    expect(parseFilterClause('title.eq."say \\"hi\\""')).toEqual({ kind: 'eq', column: 'title', value: 'say "hi"' })
    expect(parseFilterClause('path.eq."C:\\\\temp"')).toEqual({ kind: 'eq', column: 'path', value: 'C:\\temp' })
    expect(parseFilterClause('n.eq.1e-7')).toEqual({ kind: 'eq', column: 'n', value: 1e-7 })
    expect(parseFilterClause('n.eq.1e+21')).toEqual({ kind: 'eq', column: 'n', value: 1e+21 })
    expect(parseFilterClause('n.eq.1.5e-7')).toEqual({ kind: 'eq', column: 'n', value: 1.5e-7 })
    expect(parseFilterClause('code.eq."007"')).toEqual({ kind: 'eq', column: 'code', value: '007' })
    expect(parseFilterClause('code.eq.""')).toEqual({ kind: 'eq', column: 'code', value: '' })
    expect(parseFilterClause('path.eq."a\\\\b"')).toEqual({ kind: 'eq', column: 'path', value: 'a\\b' })
    expect(parseFilterClause('path.eq."a\\b"')).toEqual({ kind: 'eq', column: 'path', value: 'a\\b' })
    expect(parseFilterClause('title.not.eq.x')).toEqual({ kind: 'not', filter: { kind: 'eq', column: 'title', value: 'x' } })
    expect(parseFilterList('rank.not.in.(1,2),title.not.like.works*,email.not.eq.a.b@c.d')).toEqual([{ kind: 'not', filter: { kind: 'in', column: 'rank', values: [1, 2] } }, { kind: 'not', filter: { kind: 'like', column: 'title', pattern: 'works*' } }, { kind: 'not', filter: { kind: 'eq', column: 'email', value: 'a.b@c.d' } }])

    await fc.assert(
      fc.property(printedListArb, ({ printed, nodes, text }) => {
        expect(parseFilterList(text)).toEqual(nodes)
        expect(splitTopLevelCommas(text)).toEqual(printed)
      }),
      { seed: 10101, numRuns: 3000 },
    )
    await fc.assert(
      fc.property(fc.nat(), fc.constantFrom('n', '.0', '.50', 'e3', '+', '-0', 'NaN', 'Infinity', '0x10', '12345678901234567890', '1E+21', '1e+3'), (n, spelling) => {
        const token = spelling === 'n' ? `${n}n` : spelling === '.0' ? `${n}.0` : spelling === '.50' ? `${n}.50` : spelling === 'e3' ? `${n}e3` : spelling === '+' ? `+${n}` : spelling

        expect(parseFilterClause(`c.eq.${token}`)).toEqual({ kind: 'eq', column: 'c', value: token })
      }),
      { seed: 10102, numRuns: 3000 },
    )
  })

  test('a bare token is a number only when the number prints back as the token', async () => {
    expect(parseFilterClause('rank.eq.-3')).toEqual({ kind: 'eq', column: 'rank', value: -3 })
    expect(parseFilterClause('rank.eq.1.5')).toEqual({ kind: 'eq', column: 'rank', value: 1.5 })
    expect(parseFilterClause('rank.eq.0')).toEqual({ kind: 'eq', column: 'rank', value: 0 })
    expect(parseFilterClause('code.eq.007')).toEqual({ kind: 'eq', column: 'code', value: '007' })
    expect(parseFilterClause('rank.eq.1.50')).toEqual({ kind: 'eq', column: 'rank', value: '1.50' })
    expect(parseFilterClause('rank.eq.1.0')).toEqual({ kind: 'eq', column: 'rank', value: '1.0' })
    expect(parseFilterClause('rank.eq.-0')).toEqual({ kind: 'eq', column: 'rank', value: '-0' })
    expect(parseFilterClause('big.gt.12345678901234567890')).toEqual({ kind: 'gt', column: 'big', value: '12345678901234567890' })
    expect(parseFilterClause('code.in.(007,7)')).toEqual({ kind: 'in', column: 'code', values: ['007', 7] })
    expect(parseFilterClause('code.like.007')).toEqual({ kind: 'like', column: 'code', pattern: '007' })

    const tokenArb = fc.oneof(
      fc.array(fc.constantFrom(...'0123456789.eE+-'.split('')), { minLength: 1, maxLength: 8 }).map((chars) => chars.join('')),
      fc.constantFrom('007', '1.50', '1.0', '-0', '1e3', '12345678901234567890', '1e-7', '1e+21', '.5', '5.', '0n', '1.0', '1.50', '1e3', '+1', 'NaN', 'Infinity', '0x10', '1E+21', '1e+3'),
    )

    await fc.assert(
      fc.property(tokenArb, (token) => {
        const decoded = parseFilterClause(`c.eq.${token}`)
        const numeric = Number(token)
        const value = Number.isFinite(numeric) && String(numeric) === token ? numeric : token

        expect(decoded).toEqual({ kind: 'eq', column: 'c', value })
      }),
      { seed: 40707, numRuns: 3000 },
    )
  })

  test('a group or a quoted column is refused anywhere in the list', async () => {
    expect(() => parseFilterList('and (a.eq.1)')).toThrow()
    expect(() => parseFilterList('and(a.eq.1)')).toThrow()
    expect(() => parseFilterList('"done".is.null')).toThrow()
    await fc.assert(
      fc.property(fc.oneof(groupArb, quotedColumnArb), (text) => {
        expect(() => parseFilterList(text)).toThrow()
        const methods = createFilterMethods<'SELF'>([], () => 'SELF')
        const error = refusalOf(() => methods.or(text))

        expect(error.code).toBe(EEngineErrorCode.LOCAL_UNSUPPORTED)
      }),
      { seed: 10202, numRuns: 3000 },
    )
  })

  test('any text decodes to well-formed nodes or throws a plain Error', async () => {
    const check = (text: string): void => {
      let nodes: TQueryFilter[] = []

      try {
        nodes = parseFilterList(text)
      } catch (error) {
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).constructor).toBe(Error)

        return
      }
      expect(nodes.every(isWellFormed)).toBe(true)
    }

    check('.like.')
    check('c.cs.1')
    await fc.assert(fc.property(anyTextArb, check), { seed: 10303, numRuns: 9000 })
  })
})

type TCellKind = 'int' | 'double' | 'bool' | 'text'

function valueOfKind(kind: TCellKind): fc.Arbitrary<TColumnValue> {
  if (kind === 'int') {
    return fc.integer({ min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER })
  }
  if (kind === 'double') {
    return finiteDouble
  }
  if (kind === 'bool') {
    return fc.boolean()
  }
  return fc.array(fc.integer({ min: 32, max: 126 }).map((code) => String.fromCharCode(code)), { maxLength: 6 }).map((chars) => chars.join(''))
}

function nextDouble(value: number, up: boolean): number {
  const buffer = new ArrayBuffer(8)
  const view = new DataView(buffer)

  view.setFloat64(0, value)
  const bits = view.getBigUint64(0)

  view.setBigUint64(0, (value > 0) === up ? bits + 1n : bits - 1n)

  return view.getFloat64(0)
}

function neighboursOf(kind: TCellKind, cell: TColumnValue): TColumnValue[] {
  if (cell === null) {
    return [null]
  }
  if (kind === 'int' && typeof cell === 'number') {
    return [Math.max(Number.MIN_SAFE_INTEGER, cell - 1), Math.min(Number.MAX_SAFE_INTEGER, cell + 1)]
  }
  if (kind === 'double' && typeof cell === 'number') {
    return cell === 0 ? [-Number.MIN_VALUE, Number.MIN_VALUE] : [nextDouble(cell, false), nextDouble(cell, true)].filter((neighbour) => Number.isFinite(neighbour))
  }
  if (kind === 'bool' && typeof cell === 'boolean') {
    return [!cell, !cell]
  }
  if (typeof cell === 'string') {
    return [`${cell}a`, cell.length === 0 ? 'a' : cell.slice(0, -1)]
  }
  return [cell]
}

const kernelCaseArb = fc.constantFrom('int', 'double', 'bool', 'text').chain((kind) => {
  const typed = valueOfKind(kind)
  const cellArb = fc.oneof(fc.constant(null), typed)

  return fc.array(cellArb, { minLength: 1, maxLength: 8 }).chain((cells) => {
    const fromCell = fc.constantFrom(...cells)
    const neighbourArb = fromCell.chain((cell) => fc.constantFrom(...neighboursOf(kind, cell)))
    const literalArb = fc.oneof(fromCell, neighbourArb, typed)
    const clauseArb = fc.record({
      op: fc.constantFrom('eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'is'),
      negated: fc.boolean(),
      literal: literalArb,
      isLiteral: fc.oneof(fc.constant(null), fc.boolean()),
      inLiterals: fc.array(literalArb, { maxLength: 3 }),
    })

    return fc.array(clauseArb, { minLength: 1, maxLength: 2 }).map((clauses) => ({ cells, clauses }))
  })
})

describe.skipIf(!hasAddon)('clause selection on the compiled kernel', () => {
  test('.eq() finds a stored double and matches no neighbour of it', async () => {
    if (kernelClient === null) {
      throw new Error('the compiled kernel is required for this test')
    }
    const client = kernelClient
    const tiny = 3.64976600275e-261
    const huge = 1e21
    const selectIds = async (value: number): Promise<string[]> => {
      const selected = await client.from(KERNEL_TABLE).select('id').eq('cell', value)

      return (selected.data ?? []).map((row) => String(row.id))
    }

    try {
      await client.from(KERNEL_TABLE).insert({ id: 'tiny', cell: tiny })
      await client.from(KERNEL_TABLE).insert({ id: 'huge', cell: huge })

      expect(await selectIds(tiny)).toEqual(['tiny'])
      expect(await selectIds(huge)).toEqual(['huge'])
      expect(await selectIds(nextDouble(huge, false))).toEqual([])
      expect(await selectIds(nextDouble(huge, true))).toEqual([])
    } finally {
      await client.from(KERNEL_TABLE).delete().in('id', ['tiny', 'huge'])
    }
  })

  test('a clause selects the rows its operator describes for numbers, text, booleans and null', async () => {
    if (kernelClient === null) {
      throw new Error('the compiled kernel is required for this property')
    }
    const client = kernelClient

    await fc.assert(
      fc.asyncProperty(kernelCaseArb, async ({ cells, clauses: drawn }) => {
        const rows = cells.map((cell, index) => ({ id: `r${index}`, cell }))
        const clauses: string[] = []
        const nodes: TQueryFilter[] = []

        for (const drawnClause of drawn) {
          const printed =
            drawnClause.op === 'in'
              ? `(${drawnClause.inLiterals.map(printScalar).join(',')})`
              : drawnClause.op === 'is'
                ? printScalar(drawnClause.isLiteral)
                : printScalar(drawnClause.literal)
          const clause = `cell.${drawnClause.negated ? 'not.' : ''}${drawnClause.op}.${printed}`
          const leaf: TQueryFilter =
            drawnClause.op === 'in'
              ? { kind: 'in', column: 'cell', values: drawnClause.inLiterals }
              : drawnClause.op === 'is'
                ? { kind: 'is', column: 'cell', value: drawnClause.isLiteral }
                : { kind: drawnClause.op, column: 'cell', value: drawnClause.literal }

          clauses.push(clause)
          nodes.push(drawnClause.negated ? { kind: 'not', filter: leaf } : leaf)
        }
        const tree: TQueryFilter = { kind: 'or', filters: nodes }
        const expected = rows.filter((row) => nodeTruth(row.cell, tree) === true).map((row) => row.id)

        for (const row of rows) {
          await client.from(KERNEL_TABLE).insert(row)
        }
        const selected = await client.from(KERNEL_TABLE).select('id').or(clauses.join(','))
        const ids = (selected.data ?? []).map((row) => String(row.id)).sort()

        await client.from(KERNEL_TABLE).delete().in(
          'id',
          rows.map((row) => row.id),
        )
        expect(ids).toEqual([...expected].sort())
      }),
      { seed: 40909, numRuns: 150 },
    )
  })
})
