/// <reference types="bun" />
/**
 * Every failure envelope carries its catalog code, whichever bridge encoded it,
 * so the same store, query or config fault reaches an app as the same typed
 * error everywhere. These pin the mapping in both directions.
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as fc from 'fast-check'
import { isJsonObject, parseCallEnvelope, parseEngineJson, parseFailureEnvelope, readEngineJson, toThrowable } from './engine-envelope'
import { EEngineErrorCode, TEngineError, type TEngineErrorCode } from '../wire/types'

type TCatalogEntry = { code: string; retryable: boolean }

const CATALOG = JSON.parse(readFileSync(join(import.meta.dir, '../../../protocol/spec/engine-errors.json'), 'utf8')) as TCatalogEntry[]
const CATALOG_CODES = CATALOG.map((entry) => entry.code)
const RETRYABLE = new Map(CATALOG.map((entry) => [entry.code, entry.retryable]))
const KINDS = ['protocol', 'remote', 'constraint', 'store_busy', 'store_unavailable', 'unknown_table', 'soft_delete_violation', 'bucket_unset', 'engine_unavailable', 'config', 'query', 'internal', 'unknown_method'] as const

/** Text no bridge answers with: not JSON, JSON that is no envelope, and an envelope missing the field its `ok` promises. */
const MALFORMED: string[] = ['null', '{}', '{"ok":false}', 'not json']

/** The error `run` throws, or `null` when it returns. */
const thrownBy = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  return null
}

const expectJsonError = (error: unknown): void => {
  expect(error).toBeInstanceOf(TEngineError)
  expect((error as TEngineError).code).toBe(EEngineErrorCode.JSON)
}

type TCallError = {
  kind: string
  message: string
  code?: string
  table?: string
  retryable?: boolean
}

/** Decision table keyed by kind, written from the variants describe_engine emits. */
function expectedThrowable(error: TCallError): { typed: boolean; code?: string; retryable?: boolean; table?: string } {
  if (error.kind === 'remote') {
    return { typed: false, retryable: error.retryable !== false, code: error.code }
  }
  if (error.kind === 'constraint') {
    return { typed: true, code: EEngineErrorCode.LOCAL_CONSTRAINT }
  }
  if (error.kind === 'unknown_table') {
    return { typed: true, code: EEngineErrorCode.UNKNOWN_TABLE, table: error.table }
  }
  if (error.kind === 'bucket_unset') {
    return { typed: true, code: EEngineErrorCode.BUCKET_UNSET }
  }
  if (error.kind === 'engine_unavailable') {
    return { typed: true, code: EEngineErrorCode.ENGINE_UNAVAILABLE }
  }
  if (error.kind === 'store_busy') {
    return { typed: true, code: EEngineErrorCode.STORE_BUSY }
  }
  if (error.kind === 'store_unavailable') {
    return { typed: true, code: EEngineErrorCode.STORE_UNAVAILABLE }
  }
  if (error.kind === 'soft_delete_violation') {
    return { typed: true, code: EEngineErrorCode.SOFT_DELETE_VIOLATION, table: error.table }
  }
  if (error.code !== undefined && RETRYABLE.has(error.code)) {
    return { typed: true, code: error.code }
  }
  return { typed: false }
}

function isCallErrorShape(value: unknown): value is TCallError {
  return (
    isJsonObject(value) &&
    typeof value.kind === 'string' &&
    typeof value.message === 'string' &&
    (value.code === undefined || typeof value.code === 'string') &&
    (value.table === undefined || typeof value.table === 'string') &&
    (value.retryable === undefined || typeof value.retryable === 'boolean')
  )
}

function isSuccessShape(value: unknown): value is { ok: true; value: unknown } {
  return isJsonObject(value) && value.ok === true && 'value' in value
}

function isFailureShape(value: unknown): value is { ok: false; error: TCallError } {
  return isJsonObject(value) && value.ok === false && isCallErrorShape(value.error)
}

function assertMapped(error: TCallError, thrown: unknown): void {
  const expected = expectedThrowable(error)

  if (expected.typed) {
    expect(thrown).toBeInstanceOf(TEngineError)
    expect((thrown as TEngineError).code).toBe(expected.code as TEngineErrorCode)
    expect((thrown as TEngineError).message).toBe(error.message)

    if (expected.table !== undefined) {
      expect((thrown as TEngineError).detail).toEqual({ table: expected.table })
    }

    return
  }
  expect(thrown).toBeInstanceOf(Error)
  expect(thrown).not.toBeInstanceOf(TEngineError)
  expect((thrown as Error).message).toBe(error.message)

  if (error.kind === 'remote') {
    expect((thrown as { retryable?: boolean }).retryable).toBe(error.retryable !== false)

    if (typeof error.code === 'string') {
      expect((thrown as { code?: string }).code).toBe(error.code)
    }
  }
}

describe('engine envelope internal kind', () => {
  test('a code-carrying internal failure rebuilds the typed engine error', () => {
    const failure = toThrowable({
      kind: 'internal',
      code: EEngineErrorCode.LOCAL_UNSUPPORTED,
      message: 'query: unsupported filter',
    })

    expect(failure).toBeInstanceOf(TEngineError)
    expect((failure as TEngineError).code).toBe(EEngineErrorCode.LOCAL_UNSUPPORTED)
    expect(failure.message).toBe('query: unsupported filter')
  })
})

describe('the guarded envelope parse', () => {
  test.each(MALFORMED)('parseFailureEnvelope answers null for %p', (raw) => {
    expect(parseFailureEnvelope(raw)).toBeNull()
  })

  test.each(MALFORMED)('parseCallEnvelope throws the JSON engine error for %p', (raw) => {
    expectJsonError(thrownBy(() => parseCallEnvelope(raw)))
  })

  test.each([
    '{"ok":true}',
    '{"ok":"false","error":{"kind":"remote","message":"m"}}',
    '{"ok":false,"error":null}',
    '{"ok":false,"error":{"kind":"remote"}}',
    '{"ok":false,"error":{"kind":"remote","message":"m","retryable":"no"}}',
    '{"ok":false,"error":{"kind":"remote","message":"m","code":7}}',
    '{"ok":false,"error":{"kind":"unknown_table","message":"m","table":["todos"]}}',
  ])('an envelope missing or mistyping a field the parser reads is malformed: %p', (raw) => {
    expectJsonError(thrownBy(() => parseCallEnvelope(raw)))
    expect(parseFailureEnvelope(raw)).toBeNull()
  })

  test('every envelope maps to one outcome and arbitrary text never escapes as an untyped fault', async () => {
    const jsonArb = fc.jsonValue()
    const codeArb = fc.oneof(fc.constantFrom(...CATALOG_CODES), fc.constantFrom('23505', '42501'), fc.constant(undefined))
    const errorArb = fc.record({
      kind: fc.constantFrom(...KINDS),
      message: fc.string({ maxLength: 16 }),
      code: codeArb,
      table: fc.oneof(fc.string({ maxLength: 8 }), fc.constant(undefined)),
      retryable: fc.oneof(fc.boolean(), fc.constant(undefined)),
    })
    const successArb = jsonArb.map((value) => ({ ok: true as const, value }))
    const failureArb = errorArb.map((error) => ({ ok: false as const, error }))

    const checkRaw = (raw: string): void => {
      let parsed: unknown

      try {
        parsed = JSON.parse(raw)
      } catch {
        expectJsonError(thrownBy(() => parseCallEnvelope(raw)))
        expect(parseFailureEnvelope(raw)).toBeNull()

        return
      }
      if (isSuccessShape(parsed)) {
        expect(parseCallEnvelope(raw)).toEqual(parsed.value)
        expect(parseFailureEnvelope(raw)).toBeNull()

        return
      }
      if (isFailureShape(parsed)) {
        const thrown = thrownBy(() => parseCallEnvelope(raw))
        const failed = parseFailureEnvelope(raw)

        assertMapped(parsed.error, thrown)
        expect(failed === null).toBe(!(thrown instanceof TEngineError))

        if (thrown instanceof TEngineError) {
          expect(failed).toBeInstanceOf(TEngineError)
          expect(failed?.code).toBe(thrown.code)
        }

        return
      }
      expectJsonError(thrownBy(() => parseCallEnvelope(raw)))
      expect(parseFailureEnvelope(raw)).toBeNull()
    }

    await fc.assert(fc.property(fc.oneof(jsonArb.map((value) => JSON.stringify(value)), fc.string({ maxLength: 40 })), checkRaw), { seed: 30601, numRuns: 1000 })
    await fc.assert(fc.property(successArb, (envelope) => checkRaw(JSON.stringify(envelope))), { seed: 30602, numRuns: 1000 })
    await fc.assert(fc.property(failureArb, (envelope) => checkRaw(JSON.stringify(envelope))), { seed: 30603, numRuns: 1000 })
    await fc.assert(
      fc.property(fc.oneof(successArb, failureArb), fc.constantFrom('ok', 'value', 'error', 'kind', 'message', 'code', 'retryable'), (envelope, member) => {
        const mutated: Record<string, unknown> = { ...envelope }

        if (member === 'ok') {
          mutated.ok = 'no'
        } else if (member === 'value') {
          delete mutated.value
        } else if (member === 'error') {
          mutated.error = null
        } else if (isJsonObject(mutated.error)) {
          mutated.error = { ...mutated.error, [member]: member === 'retryable' ? 'no' : 7 }
        }
        checkRaw(JSON.stringify(mutated))
      }),
      { seed: 30604, numRuns: 1000 },
    )
  })

  test('retryable is the catalog answer for every code on every path', () => {
    for (const entry of CATALOG) {
      const constructed = new TEngineError(entry.code as TEngineErrorCode, 'detail')

      expect(constructed.retryable).toBe(entry.retryable)

      for (const sent of [entry.retryable, !entry.retryable]) {
        const raw = JSON.stringify({
          ok: false,
          error: { kind: 'internal', code: entry.code, message: 'detail', retryable: sent },
        })
        const worker = parseFailureEnvelope(raw)
        const direct = thrownBy(() => parseCallEnvelope(raw))

        expect(worker).toBeInstanceOf(TEngineError)
        expect(worker?.retryable).toBe(entry.retryable)
        expect(direct).toBeInstanceOf(TEngineError)
        expect((direct as TEngineError).retryable).toBe(entry.retryable)
        expect(constructed.retryable).toBe(worker?.retryable)
        expect(worker?.retryable).toBe((direct as TEngineError).retryable)
      }
    }
  })
})

describe('the guarded engine JSON parse', () => {
  test('parseEngineJson answers any JSON value and refuses text that is not JSON', () => {
    expect(parseEngineJson('null')).toBeNull()
    expect(parseEngineJson('{}')).toEqual({})
    expect(parseEngineJson('{"ok":false}')).toEqual({ ok: false })
    expect(parseEngineJson('[1,"a"]')).toEqual([1, 'a'])
    expectJsonError(thrownBy(() => parseEngineJson('not json')))
  })

  test('readEngineJson answers a value its guard accepts and refuses every other one', () => {
    expect(readEngineJson('{}', isJsonObject)).toEqual({})
    expect(readEngineJson('{"ok":false}', isJsonObject)).toEqual({ ok: false })

    for (const raw of ['null', '[]', '"text"', '7', 'not json']) {
      expectJsonError(thrownBy(() => readEngineJson(raw, isJsonObject)))
    }
  })
})
