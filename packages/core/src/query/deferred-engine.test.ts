/// <reference types="bun" />
/**
 * An open failure is the catalog error the N-API constructor wrote as
 * `CODE: detail`, or ENGINE_UNAVAILABLE carrying the whole message.
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as fc from 'fast-check'
import { noopLogger } from '../util/logger'
import { EEngineErrorCode, TEngineError } from '../wire/types'
import { createDeferredEngine } from './deferred-engine'

type TCatalogEntry = { code: string; retryable: boolean }

const CATALOG = JSON.parse(readFileSync(join(import.meta.dir, '../../../protocol/spec/engine-errors.json'), 'utf8')) as TCatalogEntry[]
const CODES = CATALOG.map((entry) => entry.code)

const thrownBy = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  return null
}

const openFailure = (failure: unknown): unknown => {
  const deferred = createDeferredEngine({
    openEngine: () => {
      throw failure
    },
    now: () => 0,
    logger: noopLogger,
  })

  return thrownBy(() => deferred.open())
}

describe('deferred engine open failures', () => {
  test('an open failure keeps its catalog code and its message', async () => {
    const detailArb = fc.oneof(
      fc.constant(''),
      fc.constant('line\nbreak'),
      fc.constant('has:colon'),
      fc.constant('STORE: nested'),
      fc.constant('astral 😀'),
      fc.array(fc.integer({ min: 0, max: 0xffff }).map((code) => String.fromCharCode(code)), { maxLength: 16 }).map((units) => units.join('')),
    )

    await fc.assert(
      fc.property(fc.constantFrom(...CODES), detailArb, (code, detail) => {
        const error = openFailure(new Error(`${code}: ${detail}`))

        expect(error).toBeInstanceOf(TEngineError)
        expect(error).toMatchObject({ code, message: detail })
      }),
      { seed: 31201, numRuns: 500 },
    )
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom(...CODES).map((code) => `${code}:detail`),
          fc.constant('NOT_A_CODE: detail'),
          fc.array(fc.integer({ min: 0, max: 0xffff }).map((code) => String.fromCharCode(code)), { maxLength: 24 }).map((units) => units.join('')),
          fc.constant(null),
          fc.constant(7),
          fc.constant({ thrown: true }),
        ),
        (failure) => {
          const thrown = typeof failure === 'string' ? new Error(failure) : failure
          const error = openFailure(thrown)
          const message = thrown instanceof Error ? thrown.message : String(thrown)

          expect(error).toBeInstanceOf(TEngineError)
          expect(error).toMatchObject({ code: EEngineErrorCode.ENGINE_UNAVAILABLE, message })
        },
      ),
      { seed: 31202, numRuns: 500 },
    )
  })
})
