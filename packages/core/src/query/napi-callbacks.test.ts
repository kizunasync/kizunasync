/// <reference types="bun" />
// MARK: - A broken remote callback on the N-API addon

/**
 * A `pull` or `push` callback that hands the addon no promise fails the call that
 * needed it and nothing else: the process lives, the queued write stays queued,
 * and the next push sends it. The callbacks reach the addon unwrapped, since
 * `bridgeRemote` turns every answer into a promise.
 *
 * Skipped wholesale when the addon is not built (`cargo build -p kizunasync-napi`).
 */

import { describe, expect, test } from 'bun:test'
import { parseCallEnvelope } from './engine-envelope'
import { loadNapiAddon, type INapiEngine } from './napi-loader'
import { bridgeRemote, isPullRequest, isPushRequest } from './remote-bridge'
import { toRustConfig } from './rust-engine'
import { applyEveryMutation, EMPTY_PULL } from '../fakes/remotes'
import type { TEngineConfig, TPushRequest } from '../wire/types'

const addon = loadNapiAddon()

const NOW = '2024-01-01T00:00:00.000Z'

const ENGINE_CONFIG: TEngineConfig = {
  schemaVersion: 1,
  tables: { items: { bucketColumn: 'user_id', bucketParams: { user_id: 'u1' } } },
}

type TCallback = (requestJson: string) => Promise<string>

const call = async (engine: INapiEngine, method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
  parseCallEnvelope(await engine.call(method, JSON.stringify({ ...params, now: NOW, now_ms: Date.parse(NOW) })))

/** Queues one write, fails a pull and a push on `broken`, then repairs the callbacks and pushes. */
const pushThroughBrokenCallback = async (broken: TCallback): Promise<void> => {
  if (addon === null) {
    throw new Error('the native addon is required for this suite')
  }
  const pushes: TPushRequest[] = []
  let isBroken = true
  const repairable = (working: TCallback): TCallback => (requestJson) => (isBroken ? broken(requestJson) : working(requestJson))
  const engine = new addon.KizunaSyncEngine(
    JSON.stringify(toRustConfig(ENGINE_CONFIG, 'napi-callbacks-client')),
    null,
    repairable(bridgeRemote(async () => EMPTY_PULL, isPullRequest)),
    repairable(
      bridgeRemote(async (request) => {
        pushes.push(request)

        return applyEveryMutation(request)
      }, isPushRequest),
    ),
    () => undefined,
  )

  try {
    await call(engine, 'apply', { table: 'items', pk: 'p1', op: 'insert', columns: { id: 'p1', user_id: 'u1' }, mutation_id: crypto.randomUUID() })

    await expect(call(engine, 'pull_once')).rejects.toThrow('pull: js remote unavailable')
    await expect(call(engine, 'push_once')).rejects.toThrow('push: js remote unavailable')
    expect(await call(engine, 'outbox_depth')).toBe(1)

    isBroken = false
    await call(engine, 'push_once')

    expect(pushes.map((request) => request.batch.mutations.map((mutation) => mutation.pk))).toEqual([['p1']])
    expect(await call(engine, 'outbox_depth')).toBe(0)
  } finally {
    await engine.close()
  }
}

describe.skipIf(addon === null)('a remote callback that hands the addon no promise', () => {
  test('throwing before it returns keeps the queued write, which the repaired callback sends', async () => {
    await pushThroughBrokenCallback(() => {
      throw new Error('thrown before any promise')
    })
  })

  test('returning a plain string keeps the queued write, which the repaired callback sends', async () => {
    await pushThroughBrokenCallback(() => 'not a promise' as unknown as Promise<string>)
  })
})
