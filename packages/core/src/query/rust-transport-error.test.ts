/// <reference types="bun" />
/**
 * A remote failure crosses the NAPI/UniFFI bridge twice: outbound as JSON when
 * the injected remote rejects, and back as an envelope when Rust re-raises it.
 * `retryable` survives both trips because the dead-letter budget depends on it.
 * `code` has to survive them too: public boundaries expose stable
 * machine-readable codes and consumers never classify by message text. An app
 * catching an `AUTH_SESSION_TIMEOUT` reads the same field on every bridge.
 *
 * A fake addon stands in for the native one. The bridges are under test, not
 * the Rust core; the suite does not need `cargo build`.
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openScriptedEngine } from '../fakes/scripted-engine'
import type { IAppClientEngine } from './select-engine'
import type { IProtocolRemote } from '../ports/protocol-remote'
import { EEngineErrorCode, TEngineError } from '../wire/types'

/** A pull request as the engine sends it, so the bridge hands it to the remote. */
const PULL_REQUEST = JSON.stringify({ buckets: [{ table: 'todos', params: { owner_id: 'user-a' } }], cursor: '0', schema_version: 1 })

type TCapturedEngine = {
  engine: IAppClientEngine

  /** The outbound bridge Rust would call to run a pull. */
  pull: (requestJson: string) => Promise<string>
}

/**
 * Fails every engine call with the envelope Rust produces for a remote error,
 * and hands back the pull bridge it was constructed with.
 */
const openAnsweringEngine = (envelope: unknown, remote: IProtocolRemote): TCapturedEngine => {
  const answer = (): string => JSON.stringify(envelope)
  const opened = openScriptedEngine({ answer, remote })

  return { engine: opened.engine, pull: opened.pull }
}

/**
 * How late the first call this stand-in takes settles, in milliseconds. Long
 * enough that an unserialized second call reaches the engine first.
 */
const REORDER_DELAY_MS = 20

type TArrival = { method: string; params: Record<string, unknown> }

/**
 * A stand-in for the reordering the NAPI bridge cannot avoid: `#[napi] pub async
 * fn call` sends from a tokio task napi-rs spawns, so a later call can reach the
 * engine's command channel first. Here the first call settles late and every
 * later one settles at once, and `arrivals` records the order the engine sees.
 */
const openReorderingEngine = (remote: IProtocolRemote): { engine: IAppClientEngine; arrivals: TArrival[] } => {
  const arrivals: TArrival[] = []
  let taken = false
  const answer = (method: string, paramsJson: string): Promise<string> => {
    // The checkpoint read the adapter makes as it opens is not one of the calls whose order is under test.
    if (method === 'checkpoint') {
      return Promise.resolve(JSON.stringify({ ok: true, value: { cursor: '0', soft_blocked: false } }))
    }
    const late = !taken

    taken = true

    return new Promise<string>((resolve) => {
      setTimeout(
        () => {
          arrivals.push({ method, params: JSON.parse(paramsJson) as Record<string, unknown> })
          resolve(JSON.stringify({ ok: true, value: null }))
        },
        late ? REORDER_DELAY_MS : 0,
      )
    })
  }
  const opened = openScriptedEngine({ answer, remote })

  return { engine: opened.engine, arrivals }
}

const rejectingRemote = (failure: unknown): IProtocolRemote => ({
  pull: () => Promise.reject(failure),
  push: () => Promise.reject(failure),
})

const codedFailure = (): Error => {
  const error = new Error('the session was not available before the deadline')

  ;(error as { code?: string; retryable?: boolean }).code = 'AUTH_SESSION_TIMEOUT'
  ;(error as { retryable?: boolean }).retryable = true

  return error
}

describe('rust bridge: the outbound direction', () => {
  test('a remote failure carries its code and retryable flag to Rust', async () => {
    const fake = openAnsweringEngine({ ok: true, value: null }, rejectingRemote(codedFailure()))
    const engine = fake.engine
    const answer = JSON.parse(await fake.pull(PULL_REQUEST)) as {
      ok: boolean
      message: string
      retryable: boolean
      code?: string
    }

    expect(answer).toEqual({
      ok: false,
      message: 'the session was not available before the deadline',
      retryable: true,
      code: 'AUTH_SESSION_TIMEOUT',
    })
    engine.dispose?.()
  })

  test('a failure without a code omits the field rather than sending null', async () => {
    const fake = openAnsweringEngine({ ok: true, value: null }, rejectingRemote(new Error('network unreachable')))
    const engine = fake.engine
    const answer = JSON.parse(await fake.pull(PULL_REQUEST)) as Record<string, unknown>

    expect(answer).toEqual({ ok: false, message: 'network unreachable', retryable: true })
    engine.dispose?.()
  })
})

describe('rust bridge: the return direction', () => {
  // The wasm bridge answers a call made before create() with this envelope, and the browser worker reaches that path.
  test('an engine_unavailable envelope rebuilds the typed ENGINE_UNAVAILABLE error', async () => {
    const fake = openAnsweringEngine({
      ok: false,
      error: {
        kind: 'engine_unavailable',
        code: 'ENGINE_UNAVAILABLE',
        message: 'create() has not been called on this engine',
        retryable: false,
      },
    }, rejectingRemote(new Error('unused')))
    const engine = fake.engine
    const caught = (await engine.sync().then(
      () => null,
      (error: unknown) => error,
    )) as TEngineError | null

    expect(caught).toBeInstanceOf(TEngineError)
    expect(caught?.code).toBe(EEngineErrorCode.ENGINE_UNAVAILABLE)
    expect(caught?.message).toBe('create() has not been called on this engine')
    engine.dispose?.()
  })
})

describe('rust bridge call ordering', () => {
  // `setBucket` is synchronous in the app client, so the wrapper is the only place its call can be ordered ahead of the sync that follows it.
  test('a sync cannot overtake the set_bucket issued before it', async () => {
    const fake = openReorderingEngine(rejectingRemote(new Error('unused')))
    const engine = fake.engine

    engine.setBucket({ owner_id: 'user-b' })
    await engine.sync()

    expect(fake.arrivals.map((arrival) => arrival.method)).toEqual(['set_bucket', 'sync'])
    expect(fake.arrivals[0]?.params.params).toEqual({ owner_id: 'user-b' })
    engine.dispose?.()
  })

  // Two calls issued in the same tick: the second one must wait for the same settlement as the first, or it reaches the bridge while the fire-and-forget `set_bucket` is still in flight.
  test('neither of two calls issued in one tick overtakes the set_bucket before them', async () => {
    const fake = openReorderingEngine(rejectingRemote(new Error('unused')))
    const engine = fake.engine

    engine.setBucket({ owner_id: 'user-b' })
    await Promise.all([engine.pullOnce(), engine.pushOnce()])

    const methods = fake.arrivals.map((arrival) => arrival.method)

    expect(methods[0]).toBe('set_bucket')
    expect([...methods.slice(1)].sort()).toEqual(['pull_once', 'push_once'])
    engine.dispose?.()
  })
})

// MARK: - Every method against every failure

const CATALOG = JSON.parse(readFileSync(join(import.meta.dir, '../../../protocol/spec/engine-errors.json'), 'utf8')) as Array<{ code: string }>

const METHODS: Array<[string, (engine: IAppClientEngine) => Promise<unknown>]> = [
  ['query', (engine) => engine.query('todos', { filters: [], orders: [], cardinality: 'many' })],
  ['apply', (engine) => engine.apply({ table: 'todos', pk: 'p1', op: 'delete', columns: {} })],
  ['applyWhere', (engine) => engine.applyWhere({ table: 'todos', op: 'delete', filters: [], columns: {} })],
  ['getCheckpoint', (engine) => engine.getCheckpoint()],
  ['getOutboxDepth', (engine) => engine.getOutboxDepth()],
  ['inspect', (engine) => engine.inspect()],
  ['rejections', (engine) => engine.rejections()],
  ['dismissRejection', (engine) => engine.dismissRejection('m1')],
  ['overwrites', (engine) => engine.overwrites()],
  ['dismissOverwrite', (engine) => engine.dismissOverwrite(1)],
  ['sync', (engine) => engine.sync()],
  ['pullOnce', (engine) => engine.pullOnce()],
  ['pushOnce', (engine) => engine.pushOnce()],
  ['reset', (engine) => engine.reset()],
  ['setRemoteAccessToken', (engine) => engine.setRemoteAccessToken!('session-jwt')],
]

type TAnsweredFailure = {
  error: { kind: 'protocol' | 'remote'; message: string; code?: string; retryable?: boolean }
  rejection: Record<string, unknown>
}

const remoteFailure = (extras: { code?: string; retryable: boolean }): TAnsweredFailure => ({
  error: { kind: 'remote', message: 'the remote failed', ...extras },
  rejection: { isError: true, isTyped: false, message: 'the remote failed', code: extras.code, retryable: extras.retryable },
})

const FAILURES: TAnsweredFailure[] = [
  ...CATALOG.map(({ code }): TAnsweredFailure => ({ error: { kind: 'protocol', code, message: `failed with ${code}` }, rejection: { isError: true, isTyped: true, message: `failed with ${code}`, code } })),
  remoteFailure({ retryable: true }),
  remoteFailure({ code: 'AUTH_SESSION_TIMEOUT', retryable: true }),
  remoteFailure({ code: 'RLS_REFUSED', retryable: false }),
]

/** Opens an engine whose checkpoint read succeeds and whose every later call is answered with `failure`. */
const openFailingEngine = (failure: TAnsweredFailure): IAppClientEngine => {
  let hasOpened = false

  return openScriptedEngine({
    answer: () => {
      const envelope = hasOpened ? { ok: false, error: failure.error } : { ok: true, value: { cursor: '0', soft_blocked: false } }

      hasOpened = true

      return JSON.stringify(envelope)
    },
  }).engine
}

const rejectionOf = async (pending: Promise<unknown>): Promise<Record<string, unknown> | 'resolved'> =>
  pending.then(
    () => 'resolved' as const,
    (error: Error & { code?: string; retryable?: boolean }) => {
      const isTyped = error instanceof TEngineError

      return { isError: error instanceof Error, isTyped, message: error.message, code: error.code, ...(isTyped ? {} : { retryable: error.retryable }) }
    },
  )

describe('rust bridge: every engine method', () => {
  test('every engine method rejects with the code of every failure the engine can answer', async () => {
    const answered: unknown[] = []
    const expected: unknown[] = []

    for (const [method, run] of METHODS) {
      for (const failure of FAILURES) {
        const engine = openFailingEngine(failure)

        answered.push([method, await rejectionOf(run(engine))])
        expected.push([method, failure.rejection])
        engine.dispose?.()
      }
    }
    expect(answered).toStrictEqual(expected)
    expect(answered).toHaveLength(METHODS.length * (CATALOG.length + 3))
  })
})
