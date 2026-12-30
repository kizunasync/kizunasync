/// <reference types="bun" />
/**
 * What `createKizunaSync` refuses before it picks an engine. The config mapping
 * reads a table's `sync` and `conflict` by equality with one value, so a
 * misspelling would silently become the other mode; the numbers reach the
 * kernel or the poll timer as they are. Each is refused with `CONFIG_INVALID`.
 */

import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { validateAgainst } from '@kizunasync/protocol/harness/ajv-validate'
import { attachment, byColumn, byOwner, defineConfig, type TKizunaSyncConfig } from '../config/config'
import { EEngineErrorCode, TEngineError } from '../wire/types'
import { createKizunaSync, type IKizunaSync, type IKizunaSyncOptions } from './kizunasync'
import { loadNapiAddon } from './napi-loader'
import type { IProtocolRemote } from '../ports/protocol-remote'
import type { IStoreLocator } from '../ports/store-locator'

const hasAddon = loadNapiAddon() !== null

const remote: IProtocolRemote = {
  pull: async () => ({ cursor: '0', has_more: false, rows: [], signal: null, tombstones: [] }),
  push: async () => ({ verdicts: [] }),
}

const IN_MEMORY: IStoreLocator = { databasePath: null }

const BASE = defineConfig({
  tables: { items: { sync: 'read-write', bucket: byOwner('user_id') } },
})

/** The base config with one top-level key replaced by a value its type does not allow. */
const withConfig = (override: Record<string, unknown>): TKizunaSyncConfig =>
  ({ ...BASE, ...override }) as unknown as TKizunaSyncConfig

/** The base config with one `items` table key replaced. */
const withTable = (override: Record<string, unknown>): TKizunaSyncConfig =>
  ({ ...BASE, tables: { items: { ...BASE.tables.items, ...override } } }) as unknown as TKizunaSyncConfig

const build = (config: TKizunaSyncConfig, options: IKizunaSyncOptions = {}): IKizunaSync =>
  createKizunaSync(IN_MEMORY, remote, config, { pollIntervalMs: 0, inspector: false, ...options })

/** The error a refused build throws; a build that goes through is released and fails the test. */
const refusalOf = (run: () => IKizunaSync): TEngineError => {
  let client: IKizunaSync | undefined

  try {
    client = run()
  } catch (error) {
    expect(error).toBeInstanceOf(TEngineError)

    return error as TEngineError
  }
  client.dispose()

  throw new Error('expected createKizunaSync to refuse the config')
}

describe('createKizunaSync config refusals', () => {
  test.each(['pull_only', 'PULL-ONLY', 'readwrite', undefined])('a table sync of %p is refused', (sync) => {
    const error = refusalOf(() => build(withTable({ sync })))

    expect(error.code).toBe(EEngineErrorCode.CONFIG_INVALID)
    expect(error.message).toContain('tables.items.sync')
  })

  test.each(['HLC', 'lww', undefined])('a table conflict of %p is refused', (conflict) => {
    const error = refusalOf(() => build(withTable({ conflict })))

    expect(error.code).toBe(EEngineErrorCode.CONFIG_INVALID)
    expect(error.message).toContain('tables.items.conflict')
  })

  test.each([0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '500'])('a pullLimit of %p is refused', (pullLimit) => {
    const error = refusalOf(() => build(withConfig({ pullLimit })))

    expect(error.code).toBe(EEngineErrorCode.CONFIG_INVALID)
    expect(error.message).toContain('pullLimit')
  })

  test.each([1.5, Number.NaN, Number.POSITIVE_INFINITY, '2'])('a config schemaVersion of %p is refused', (schemaVersion) => {
    const error = refusalOf(() => build(withConfig({ schemaVersion })))

    expect(error.code).toBe(EEngineErrorCode.CONFIG_INVALID)
    expect(error.message).toContain('schemaVersion')
  })

  test('an option schemaVersion that is not an integer is refused', () => {
    const error = refusalOf(() => build(BASE, { schemaVersion: 2.5 }))

    expect(error.code).toBe(EEngineErrorCode.CONFIG_INVALID)
    expect(error.message).toContain('schemaVersion')
  })

  test('a config pollIntervalMs of "15000" is refused', () => {
    const error = refusalOf(() => build(withConfig({ pollIntervalMs: '15000' })))

    expect(error.code).toBe(EEngineErrorCode.CONFIG_INVALID)
    expect(error.message).toContain('pollIntervalMs')
  })

  test('pollIntervalMs is accepted from 0 to 2147483647 and refused outside', async () => {
    const limit = 2_147_483_647
    const listed = [
      Number.NEGATIVE_INFINITY,
      -1,
      -Number.MIN_VALUE,
      -0,
      0,
      0.5,
      1,
      15_000,
      2_147_483_646,
      limit,
      limit + 0.0000005,
      limit + 0.5,
      limit + 1,
      3e9,
      3_000_000_000,
      Number.MAX_SAFE_INTEGER,
      Number.MAX_VALUE,
      Number.POSITIVE_INFINITY,
      Number.NaN,
    ]
    const check = (pollIntervalMs: number, via: 'config' | 'options'): void => {
      const refused = !Number.isFinite(pollIntervalMs) || pollIntervalMs < 0 || pollIntervalMs > limit
      const run = (): IKizunaSync =>
        via === 'config'
          ? build(withConfig({ pollIntervalMs }))
          : createKizunaSync(IN_MEMORY, remote, BASE, { inspector: false, pollIntervalMs })

      if (refused) {
        const error = refusalOf(run)

        expect(error.code).toBe(EEngineErrorCode.CONFIG_INVALID)
        expect(error.message).toContain('pollIntervalMs')

        return
      }
      const client = run()

      client.dispose()
    }

    for (const value of listed) {
      check(value, 'config')
      check(value, 'options')
    }
    await fc.assert(
      fc.property(fc.double({ noNaN: false }), fc.constantFrom<'config' | 'options'>('config', 'options'), (pollIntervalMs, via) => {
        check(pollIntervalMs, via)
      }),
      { seed: 12, numRuns: 200 },
    )
  })

  test('a client id is accepted exactly when it has the uuid shape', async () => {
    const hex = fc.integer({ min: 0, max: 15 }).chain((n) => fc.constantFrom(n.toString(16), n.toString(16).toUpperCase()))
    const group = (length: number) => fc.array(hex, { minLength: length, maxLength: length }).map((digits) => digits.join(''))
    const validId = fc.tuple(group(8), group(4), group(4), group(4), group(12)).map(([a, b, c, d, e]) => `${a}-${b}-${c}-${d}-${e}`)
    const pinned = [
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-7000-8000-000000000001',
      '00000000-0000-0000-0000-000000000000',
      'ffffffff-ffff-ffff-ffff-ffffffffffff',
      'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF',
    ]
    const mutate = (id: string, kind: number): string => {
      switch (kind) {
        case 0:
          return id.slice(1)
        case 1:
          return `${id}a`
        case 2:
          return `${id.slice(0, 8)}${id.slice(9)}`
        case 3:
          return `${id.slice(0, 9)}${id.slice(10)}`
        case 4:
          return `${id.slice(0, 13)}${id.slice(14, 18)}-${id.slice(18)}`
        case 13:
          return `\n${id}`
        case 5:
          return `${id.slice(0, 10)}g${id.slice(11)}`
        case 6:
          return `${id.slice(0, 10)} ${id.slice(11)}`
        case 7:
          return `${id.slice(0, 10)}１${id.slice(11)}`
        case 8:
          return `{${id}}`
        case 9:
          return ` ${id}`
        case 10:
          return `${id} `
        case 11:
          return `${id}\n`
        default:
          return ''
      }
    }

    // Whether the wire schema of a pull request takes this `client_id`.
    const wireTakes = (clientId: string): boolean =>
      validateAgainst('pull-request', { client_id: clientId }).every((issue) => issue.path !== '/client_id')

    for (const clientId of pinned) {
      const client = createKizunaSync(IN_MEMORY, remote, BASE, { inspector: false, pollIntervalMs: 0, clientId })

      client.dispose()
      expect(wireTakes(clientId)).toBe(true)
    }
    await fc.assert(
      fc.property(validId, fc.integer({ min: 0, max: 13 }), (clientId, kind) => {
        const accepted = createKizunaSync(IN_MEMORY, remote, BASE, { inspector: false, pollIntervalMs: 0, clientId })

        accepted.dispose()
        expect(wireTakes(clientId)).toBe(true)
        const broken = mutate(clientId, kind)
        const error = refusalOf(() => createKizunaSync(IN_MEMORY, remote, BASE, { inspector: false, pollIntervalMs: 0, clientId: broken }))

        expect(error.code).toBe(EEngineErrorCode.CONFIG_INVALID)
        expect(error.message).toContain(`"${broken}"`)
        expect(wireTakes(broken)).toBe(false)
      }),
      { seed: 13, numRuns: 500, examples: pinned.map((id): [string, number] => [id, 0]) },
    )
  })

  test('an attachment column with no owner column is refused with CONFIG_INVALID', () => {
    const config = defineConfig({
      tables: {
        items: {
          sync: 'read-write',
          bucket: byColumn('team_id'),
          attachments: { image_path: attachment('images') },
        },
      },
    })
    const error = refusalOf(() => build(config))

    expect(error.code).toBe(EEngineErrorCode.CONFIG_INVALID)
    expect(error.message).toContain('needs ownerColumn')
  })
})

describe.skipIf(!hasAddon)('createKizunaSync config boundaries', () => {
  test('a pullLimit of 1, a schemaVersion of 0 and a pollIntervalMs of 0 build a client', () => {
    const client = createKizunaSync(IN_MEMORY, remote, withConfig({ pullLimit: 1, schemaVersion: 0 }), {
      inspector: false,
      pollIntervalMs: 0,
    })

    expect(client.engine).toBe('rust')
    client.dispose()
  })
})
