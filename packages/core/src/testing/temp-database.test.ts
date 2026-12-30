/// <reference types="bun" />
import { describe, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { loadNapiAddon } from '../query/napi-loader'
import { toRustConfig } from '../query/rust-engine'
import { createTempDatabase } from './temp-database'

const addon = loadNapiAddon()

const NO_REMOTE = JSON.stringify({ ok: false, message: 'no remote injected', retryable: false })

const filesOf = (path: string): string[] => readdirSync(dirname(path)).filter((name) => name.startsWith(basename(path)))

describe.skipIf(addon === null)('createTempDatabase', () => {
  test('remove leaves nothing the engine wrote for the store', async () => {
    const database = createTempDatabase()
    const config = JSON.stringify(toRustConfig({ schemaVersion: 1, tables: { items: { bucketColumn: 'user_id' } } }, 'device'))
    const refuse = async (): Promise<string> => NO_REMOTE
    const engine = new addon!.KizunaSyncEngine(config, database.path, refuse, refuse, () => undefined)

    await engine.call('outbox_depth', '{}')
    expect(filesOf(database.path).length).toBeGreaterThan(1)
    await engine.close()
    database.remove()
    expect(filesOf(database.path)).toEqual([])
  })
})
