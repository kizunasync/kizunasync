/// <reference types="bun" />
/**
 * A call that reaches a closed N-API engine answers the `engine_unavailable`
 * envelope, so the app client raises `ENGINE_UNAVAILABLE`, the code the wasm and
 * UniFFI bridges give for the same event.
 *
 * Skipped wholesale when the addon is not built (`cargo build -p
 * kizunasync-napi`): without it there is no engine to close.
 */

import { describe, expect, test } from 'bun:test'
import { parseCallEnvelope } from './engine-envelope'
import { loadNapiAddon, type INapiEngine } from './napi-loader'
import { bridgeRemote, isPullRequest, isPushRequest } from './remote-bridge'
import { createRustEngine, toRustConfig } from './rust-engine'
import { noopLogger } from '../util/logger'
import { applyEveryMutation, createIdleRemote, EMPTY_PULL } from '../fakes/remotes'
import { EEngineErrorCode, TEngineError, type TEngineConfig, type TQueryPlan } from '../wire/types'

const addon = loadNapiAddon()

const NOW = '2024-01-01T00:00:00.000Z'

/** The clock every call of the adapter carries, and nothing else: a method that needs more refuses the params itself. */
const PARAMS = JSON.stringify({ now: NOW, now_ms: Date.parse(NOW) })

const ENGINE_CONFIG: TEngineConfig = {
  schemaVersion: 1,
  tables: { items: { bucketColumn: 'user_id', bucketParams: { user_id: 'u1' } } },
}

/** Every method the TypeScript adapter calls. */
const ADAPTER_METHODS = [
  'apply',
  'apply_where',
  'attachment_cancel',
  'attachment_claim',
  'attachment_collect',
  'attachment_count_at_path',
  'attachment_get',
  'attachment_orphan',
  'attachment_orphaned',
  'attachment_patch',
  'attachment_pending',
  'attachment_purge',
  'attachment_put',
  'attachment_recover',
  'attachment_remove',
  'attachment_retry',
  'checkpoint',
  'dismiss_overwrite',
  'dismiss_rejection',
  'has_tombstone',
  'inspect',
  'outbox_depth',
  'overwrites',
  'pull_once',
  'push_once',
  'query',
  'read',
  'rejections',
  'reset',
  'seed_checkpoint',
  'set_access_token',
  'set_bucket',
  'sync',
  'sync_pull',
  'sync_push',
] as const

const EMPTY_QUERY_PLAN: TQueryPlan = { filters: [], orders: [], cardinality: 'many' }

const openEngine = (): INapiEngine => {
  if (addon === null) {
    throw new Error('the native addon is required for this suite')
  }
  return new addon.KizunaSyncEngine(
    JSON.stringify(toRustConfig(ENGINE_CONFIG, 'napi-closed-client')),
    null,
    bridgeRemote(async () => EMPTY_PULL, isPullRequest),
    bridgeRemote(async (request) => applyEveryMutation(request), isPushRequest),
    () => undefined,
  )
}

/** What the app client raises for `raw`, or `null` when it takes it as an answer. */
const failureOf = (raw: string): unknown => {
  try {
    parseCallEnvelope(raw)
  } catch (error) {
    return error
  }
  return null
}

/** `raw` is the envelope of a missing engine, and the app client raises its code. */
const expectUnavailable = (raw: string): void => {
  expect(JSON.parse(raw)).toMatchObject({ ok: false, error: { kind: 'engine_unavailable', code: EEngineErrorCode.ENGINE_UNAVAILABLE } })
  expect(failureOf(raw)).toBeInstanceOf(TEngineError)
  expect(failureOf(raw)).toMatchObject({ code: EEngineErrorCode.ENGINE_UNAVAILABLE })
}

/** `raw` is what an open engine answers, or the envelope of a missing engine. */
const expectAnswerOrUnavailable = (raw: string, answer: string): void => {
  if (raw !== answer) {
    expectUnavailable(raw)
  }
}

describe.skipIf(addon === null)('a closed N-API engine answers ENGINE_UNAVAILABLE', () => {
  test('every method on a closed addon engine rejects with ENGINE_UNAVAILABLE', async () => {
    for (const method of ADAPTER_METHODS) {
      const open = openEngine()
      const answer = await open.call(method, PARAMS)

      await open.close()
      expectUnavailable(await open.call(method, PARAMS))

      const calledFirst = openEngine()
      const [early] = await Promise.all([calledFirst.call(method, PARAMS), calledFirst.close()])

      expectAnswerOrUnavailable(early, answer)

      const closedFirst = openEngine()
      const [, late] = await Promise.all([closedFirst.close(), closedFirst.call(method, PARAMS)])

      expectAnswerOrUnavailable(late, answer)
    }
  })

  test('every app client member that awaits the engine rejects with ENGINE_UNAVAILABLE once it is closed', async () => {
    const native = openEngine()
    const engine = createRustEngine({
      native,
      databasePath: null,
      remote: createIdleRemote('a closed engine never reaches the remote'),
      config: ENGINE_CONFIG,
      clientId: '00000000-0000-4000-8000-000000000001',
      now: () => NOW,
      uuid: () => '00000000-0000-4000-8000-000000000002',
      logger: noopLogger,
      deps: { pollIntervalMs: 0 },
    })

    await engine.getOutboxDepth()
    await native.close()

    const members: Array<() => Promise<unknown>> = [
      () => engine.apply({ table: 'items', pk: 'p1', op: 'insert', columns: { id: 'p1', user_id: 'u1' } }),
      () => engine.applyWhere({ table: 'items', op: 'delete', columns: {}, filters: [{ kind: 'eq', column: 'id', value: 'p1' }] }),
      () => engine.query('items', EMPTY_QUERY_PLAN),
      () => engine.getCheckpoint(),
      () => engine.getOutboxDepth(),
      () => engine.inspect(),
      () => engine.seedCheckpoint('7'),
      () => engine.rejections(),
      () => engine.dismissRejection('m1'),
      () => engine.overwrites(),
      () => engine.dismissOverwrite(1),
      () => engine.pullOnce(),
      () => engine.pushOnce(),
      () => engine.sync(),
      () => engine.reset(),
      () => engine.setRemoteAccessToken?.(null) ?? Promise.resolve(),
    ]

    for (const member of members) {
      await expect(member()).rejects.toMatchObject({ code: EEngineErrorCode.ENGINE_UNAVAILABLE })
    }
    engine.dispose?.()
  })
})
