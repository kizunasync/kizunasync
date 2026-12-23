// MARK: - createFilterMethods

import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { EEngineErrorCode, TEngineError, type TQueryFilter } from '../wire/types'
import { createFilterMethods } from './filter-methods'
import { unsupported } from './refusals'

const setup = (): { filters: TQueryFilter[]; self: ReturnType<typeof createFilterMethods<'SELF'>> } => {
  const filters: TQueryFilter[] = []
  const self = createFilterMethods<'SELF'>(filters, () => 'SELF')

  return { filters, self }
}

describe('createFilterMethods', () => {
  test('eq pushes an eq filter and returns self', () => {
    const { filters, self } = setup()

    expect(self.eq('title', 'a')).toBe('SELF')
    expect(filters).toEqual([{ kind: 'eq', column: 'title', value: 'a' }])
  })

  test('neq pushes a neq filter and returns self', () => {
    const { filters, self } = setup()

    expect(self.neq('done', false)).toBe('SELF')
    expect(filters).toEqual([{ kind: 'neq', column: 'done', value: false }])
  })

  test('gt pushes a gt filter and returns self', () => {
    const { filters, self } = setup()

    expect(self.gt('rank', 1)).toBe('SELF')
    expect(filters).toEqual([{ kind: 'gt', column: 'rank', value: 1 }])
  })

  test('gte pushes a gte filter and returns self', () => {
    const { filters, self } = setup()

    expect(self.gte('rank', 1)).toBe('SELF')
    expect(filters).toEqual([{ kind: 'gte', column: 'rank', value: 1 }])
  })

  test('lt pushes a lt filter and returns self', () => {
    const { filters, self } = setup()

    expect(self.lt('rank', 9)).toBe('SELF')
    expect(filters).toEqual([{ kind: 'lt', column: 'rank', value: 9 }])
  })

  test('lte pushes a lte filter and returns self', () => {
    const { filters, self } = setup()

    expect(self.lte('rank', 9)).toBe('SELF')
    expect(filters).toEqual([{ kind: 'lte', column: 'rank', value: 9 }])
  })

  test('like pushes a like filter and returns self', () => {
    const { filters, self } = setup()

    expect(self.like('title', '%a%')).toBe('SELF')
    expect(filters).toEqual([{ kind: 'like', column: 'title', pattern: '%a%' }])
  })

  test('ilike pushes an ilike filter and returns self', () => {
    const { filters, self } = setup()

    expect(self.ilike('title', '%A%')).toBe('SELF')
    expect(filters).toEqual([{ kind: 'ilike', column: 'title', pattern: '%A%' }])
  })

  test('is pushes an is filter and returns self', () => {
    const { filters, self } = setup()

    expect(self.is('archived_at', null)).toBe('SELF')
    expect(filters).toEqual([{ kind: 'is', column: 'archived_at', value: null }])
  })

  test('in pushes an in filter with a defensive copy of the values and returns self', () => {
    const { filters, self } = setup()
    const values = [1, 2, 3]

    expect(self.in('rank', values)).toBe('SELF')
    expect(filters).toEqual([{ kind: 'in', column: 'rank', values: [1, 2, 3] }])

    values.push(4)
    expect(filters).toEqual([{ kind: 'in', column: 'rank', values: [1, 2, 3] }])
  })

  test('contains pushes a contains filter and returns self', () => {
    const { filters, self } = setup()

    expect(self.contains('tags', ['a', 'b'])).toBe('SELF')
    expect(filters).toEqual([{ kind: 'contains', column: 'tags', value: ['a', 'b'] }])
  })

  test('containedBy pushes a containedBy filter and returns self', () => {
    const { filters, self } = setup()

    expect(self.containedBy('tags', ['a', 'b'])).toBe('SELF')
    expect(filters).toEqual([{ kind: 'containedBy', column: 'tags', value: ['a', 'b'] }])
  })

  test('or parses a PostgREST clause list into an or filter and returns self', () => {
    const { filters, self } = setup()

    expect(self.or('rank.eq.1,rank.eq.3')).toBe('SELF')
    expect(filters).toEqual([
      {
        kind: 'or',
        filters: [
          { kind: 'eq', column: 'rank', value: 1 },
          { kind: 'eq', column: 'rank', value: 3 },
        ],
      },
    ])
  })

  test('and parses a PostgREST clause list into an and filter and returns self', () => {
    const { filters, self } = setup()

    expect(self.and('done.eq.false,rank.gt.2')).toBe('SELF')
    expect(filters).toEqual([
      {
        kind: 'and',
        filters: [
          { kind: 'eq', column: 'done', value: false },
          { kind: 'gt', column: 'rank', value: 2 },
        ],
      },
    ])
  })

  test('not wraps a single filter and returns self', () => {
    const { filters, self } = setup()

    expect(self.not('rank', 'eq', 2)).toBe('SELF')
    expect(filters).toEqual([{ kind: 'not', filter: { kind: 'eq', column: 'rank', value: 2 } }])
  })

  // The next three tests pin the same LOCAL_UNSUPPORTED message the pre-split or/and/not methods produced.
  test('or maps a malformed clause to LOCAL_UNSUPPORTED with the same message as before', () => {
    const { self } = setup()
    const expected = unsupported(
      'or(\'not-a-clause\') (invalid filter clause "not-a-clause" (expected column.op.value))',
    )

    try {
      self.or('not-a-clause')

      throw new Error('expected throw')
    } catch (error) {
      expect(error).toBeInstanceOf(TEngineError)
      expect((error as TEngineError).code).toBe(EEngineErrorCode.LOCAL_UNSUPPORTED)
      expect((error as TEngineError).message).toBe(expected.message)
    }
  })

  test('and maps an unknown operator to LOCAL_UNSUPPORTED with the same message as before', () => {
    const { self } = setup()
    const expected = unsupported(
      'and(\'rank.foo.1\') (unsupported filter operator "foo" in "rank.foo.1")',
    )

    try {
      self.and('rank.foo.1')

      throw new Error('expected throw')
    } catch (error) {
      expect(error).toBeInstanceOf(TEngineError)
      expect((error as TEngineError).code).toBe(EEngineErrorCode.LOCAL_UNSUPPORTED)
      expect((error as TEngineError).message).toBe(expected.message)
    }
  })

  test('not maps an unsupported operator to LOCAL_UNSUPPORTED with the same message as before', () => {
    const { self } = setup()
    const expected = unsupported(
      'not(\'rank\', \'contains\', …) (unsupported not() operator "contains")',
    )

    try {
      self.not('rank', 'contains', 1)

      throw new Error('expected throw')
    } catch (error) {
      expect(error).toBeInstanceOf(TEngineError)
      expect((error as TEngineError).code).toBe(EEngineErrorCode.LOCAL_UNSUPPORTED)
      expect((error as TEngineError).message).toBe(expected.message)
    }
  })

  test('filter() reads its value with the clause grammar', async () => {
    const columnArb = fc
      .tuple(
        fc.constantFrom(...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$'.split('')),
        fc.array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$ '.split('')), { maxLength: 8 }),
        fc.constantFrom(...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$'.split('')),
      )
      .map(([head, inner, tail]) => `${head}${inner.join('')}${tail}`)
    const valueArb = fc.oneof(
      fc.constant(null),
      fc.boolean(),
      fc.double({ noNaN: true, noDefaultInfinity: true }).map((value) => (Object.is(value, -0) ? 0 : value)),
      fc.array(fc.integer({ min: 0, max: 0xffff }).map((code) => String.fromCharCode(code)), { maxLength: 8 }).map((units) => units.join('')).filter((text) => !text.includes(',')),
      fc.constantFrom('\t', ' a ', '"x"', 'it"s', '(1,2)', '1.50'),
    )

    await fc.assert(
      fc.property(columnArb, fc.constantFrom('eq', 'not.eq', 'gt', 'like', 'in', 'is', 'cs'), valueArb, (column, operator, value) => {
        const left = setup()
        const right = setup()
        const clause = `${column}.${operator}.${String(value)}`
        let leftCode: string | null = null
        let rightCode: string | null = null

        try {
          left.self.filter(column, operator, value)
        } catch (error) {
          leftCode = error instanceof TEngineError ? error.code : 'plain'
        }
        try {
          right.self.and(clause)
        } catch (error) {
          rightCode = error instanceof TEngineError ? error.code : 'plain'
        }
        if (leftCode !== null || rightCode !== null) {
          expect(leftCode).toBe(rightCode)
          expect(left.filters).toEqual([])
          expect(right.filters).toEqual([])

          return
        }
        const wrapped = right.filters[0]

        expect(wrapped?.kind).toBe('and')
        expect(left.filters).toEqual(wrapped !== undefined && wrapped.kind === 'and' ? [...wrapped.filters] : [])
      }),
      { seed: 10404, numRuns: 3000 },
    )
  })

  test('an operator outside the clause list is refused with LOCAL_UNSUPPORTED and adds no filter', async () => {
    const ten = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in'] as const
    const operatorArb = fc.oneof(
      fc.constantFrom(...ten),
      fc.constantFrom('cs', 'cd', 'ov', 'fts', 'plfts', 'phfts', 'wfts', 'match', 'imatch', 'sl', 'not'),
      fc.constantFrom('toString', 'constructor', '__proto__', 'EQ', ''),
      fc.array(fc.integer({ min: 0, max: 0xffff }).map((code) => String.fromCharCode(code)), { maxLength: 12 }).map((units) => units.join('')),
    )
    const operandOf = (operator: string): unknown => {
      const bare = operator.startsWith('not.') ? operator.slice(4) : operator

      if (bare.toLowerCase() === 'is') {
        return null
      }
      if (bare.toLowerCase() === 'in') {
        return [1]
      }
      return 'x'
    }
    const clauseValue = (operator: string): string => {
      const bare = operator.startsWith('not.') ? operator.slice(4) : operator

      if (bare === 'is') {
        return 'null'
      }
      if (bare === 'in') {
        return '(1)'
      }
      return 'x'
    }

    await fc.assert(
      fc.property(operatorArb, fc.boolean(), (operator, negated) => {
        const named = negated ? `not.${operator}` : operator
        const clauseOpSafe = !/[.",()]/.test(operator)
        const clauseAccepted = ten.includes(operator as (typeof ten)[number])
        const run = (call: (self: ReturnType<typeof setup>['self']) => unknown, accepted: boolean): void => {
          const { filters, self } = setup()

          if (accepted) {
            expect(call(self)).toBe('SELF')
            expect(filters).toHaveLength(1)

            return
          }
          try {
            call(self)

            throw new Error('expected LOCAL_UNSUPPORTED')
          } catch (error) {
            expect(error).toBeInstanceOf(TEngineError)
            expect((error as TEngineError).code).toBe(EEngineErrorCode.LOCAL_UNSUPPORTED)
          }
          expect(filters).toEqual([])
        }

        if (clauseOpSafe) {
          const clause = `c.${named}.${clauseValue(named)}`

          run((self) => self.or(clause), clauseAccepted)
          run((self) => self.and(clause), clauseAccepted)
          run((self) => self.filter('c', named, clauseValue(named)), clauseAccepted)
        }
        run((self) => self.not('c', operator, operandOf(operator)), ten.includes(operator.toLowerCase() as (typeof ten)[number]))
      }),
      { seed: 50404, numRuns: 2000 },
    )
    await fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 0xffff }).map((code) => String.fromCharCode(code)), { maxLength: 40 }).map((units) => units.join('')), (text) => {
        for (const call of [(self: ReturnType<typeof setup>['self']) => self.or(text), (self: ReturnType<typeof setup>['self']) => self.and(text)]) {
          const { filters, self } = setup()

          try {
            call(self)
          } catch (error) {
            expect(error).toBeInstanceOf(TEngineError)
            expect((error as TEngineError).code).toBe(EEngineErrorCode.LOCAL_UNSUPPORTED)
            expect(filters).toEqual([])

            continue
          }
          expect(filters).toHaveLength(1)
        }
      }),
      { seed: 50405, numRuns: 2000 },
    )
  })
})
