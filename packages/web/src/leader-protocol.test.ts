/// <reference types="bun" />

import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { isLeaderMessage } from './leader-protocol'

const SEED = 2
const RUNS = 2_000

const FIELD_TABLE = {
  call: ['id', 'method', 'paramsJson'],
  accepted: ['id', 'leader'],
  result: ['id', 'envelope'],
  event: ['eventJson'],
  'leader-ready': ['leader'],
  'leader-closed': ['leader'],
} as const

type TKnownType = keyof typeof FIELD_TABLE

const KNOWN_TYPES = Object.keys(FIELD_TABLE) as TKnownType[]

const fieldValue = fc.oneof({ weight: 4, arbitrary: fc.string() }, { weight: 1, arbitrary: fc.anything() })

const optionalField = fc.option(fieldValue, { nil: undefined })

const recordShape = fc.record(
  {
    type: fc.oneof(
      { weight: 6, arbitrary: fc.constantFrom(...KNOWN_TYPES) },
      { weight: 1, arbitrary: fc.oneof(fc.anything(), fc.constant('toString')) },
    ),
    id: optionalField,
    method: optionalField,
    paramsJson: optionalField,
    leader: optionalField,
    envelope: optionalField,
    eventJson: optionalField,
  },
  { requiredKeys: [] },
)

const looksLikeProtocol = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const message = value as Record<string, unknown>
  const type = message.type

  if (typeof type !== 'string' || !Object.hasOwn(FIELD_TABLE, type)) {
    return false
  }
  const fields = FIELD_TABLE[type as TKnownType]

  return fields.every((key) => typeof message[key] === 'string')
}

describe('leader protocol guard', () => {
  test('the channel guard accepts a message exactly when its type and fields are those of the protocol', async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.anything(),
          fc.constant(null),
          fc.array(fc.anything()),
          fc.constant({ type: 'toString' }),
          recordShape,
        ),
        (value) => {
          expect(() => isLeaderMessage(value)).not.toThrow()
          expect(isLeaderMessage(value)).toBe(looksLikeProtocol(value))
        },
      ),
      {
        seed: SEED,
        numRuns: RUNS,
        examples: [[null], [[]], [{ type: 'toString' }], [{ type: 'accepted', id: 'x' }]],
      },
    )
  })
})
