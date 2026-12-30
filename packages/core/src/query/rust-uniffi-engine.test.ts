/// <reference types="bun" />
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as fc from 'fast-check'
import { createRustUniffiEngine, EUniffiEngineEventTag, toCreateJson, type TUniffiEngineEvent, type TUniffiEventObserver, type TUniffiHandle } from './rust-uniffi-engine'
import { alwaysOnline } from '../ports/connectivity'
import { defineConfig } from '../config/config'
import { createKizunaSync } from './kizunasync'
import type { IFileStore } from '../ports/file-store'
import type { ITransfer } from '../ports/transfer'
import type { IProtocolRemote } from '../ports/protocol-remote'
import { EConflictMode, EEngineErrorCode, EEngineEventType, ERejectReason, ESoftBlockReason, TEngineError, type TEngineEvent } from '../wire/types'
import { noopLogger, type ILogger } from '../util/logger'

const remote: IProtocolRemote = {
  pull: async () => ({ cursor: '0', has_more: false, rows: [], signal: null, tombstones: [] }),
  push: async () => ({ verdicts: [] }),
}

const SUBSCRIPTION_ID = 42n

/** The envelope a fresh engine answers `method` with. */
const envelopeFor = (method: string): string => {
  if (method === 'outbox_depth') {
    return JSON.stringify({ ok: true, value: 0 })
  }
  if (method === 'checkpoint') {
    return JSON.stringify({ ok: true, value: { cursor: '0', soft_blocked: false } })
  }
  return JSON.stringify({ ok: true, value: null })
}

/** The blocking `call` a fake exposes: the adapter must never reach it, because it would hold the JavaScript thread for the whole engine call. */
const refuseBlockingCall = (method: string): string => {
  throw new Error(`the adapter called the blocking call(${method})`)
}

type TObservableHandle = {
  handle: TUniffiHandle
  emit(event: TUniffiEngineEvent): void
  shutdowns: () => number
  unsubscribed: () => readonly bigint[]
}

/**
 * A handle that answers every call with an empty envelope and keeps the
 * observer the adapter registered, so a test can emit an engine event.
 */
const observableHandle = (): TObservableHandle => {
  let observer: TUniffiEventObserver | null = null
  let shutdowns = 0
  const unsubscribed: bigint[] = []
  const handle: TUniffiHandle = {
    create: () => undefined,
    call: refuseBlockingCall,
    callAsync: async (method) => envelopeFor(method),
    subscribe: (registered) => {
      observer = registered

      return SUBSCRIPTION_ID
    },
    unsubscribe: (subscriptionId) => {
      unsubscribed.push(subscriptionId)
    },
    shutdown: () => {
      shutdowns += 1
    },
  }

  return {
    handle,
    emit: (event) => {
      if (observer === null) {
        throw new Error('the adapter registered no observer')
      }
      observer.onEvent(event)
    },
    shutdowns: () => shutdowns,
    unsubscribed: () => unsubscribed,
  }
}

describe('createRustUniffiEngine', () => {
  test('create JSON includes database_path and remote when provided', async () => {
    const payloads: string[] = []
    const handle: TUniffiHandle = {
      create(configJson) {
        payloads.push(configJson)
      },
      call: refuseBlockingCall,
      callAsync: async (method) => envelopeFor(method),
      subscribe: () => 1n,
      unsubscribe: () => undefined,
      shutdown: () => undefined,
    }
    const engine = createRustUniffiEngine({
      handle,
      databasePath: '/tmp/kizunasync.sqlite',
      remote,
      config: {
        tables: { todos: { bucketColumn: 'user_id', bucketParams: { user_id: 'u1' } } },
        schemaVersion: 1,
      },
      clientId: 'c1',
      now: () => 't0',
      uuid: () => 'id',
      logger: noopLogger,
      deps: {
        connectivity: alwaysOnline,
        nativeHttpRemote: { url: 'https://example.supabase.co', publishableKey: 'pub' },
      },
    })

    expect(payloads).toHaveLength(1)
    const created = JSON.parse(payloads[0]!) as {
      database_path: string
      remote: { url: string; publishable_key: string }
      attachment_root?: string
    }

    expect(created.database_path).toBe('/tmp/kizunasync.sqlite')
    expect(created.remote.url).toBe('https://example.supabase.co')
    expect(created.remote.publishable_key).toBe('pub')
    expect('attachment_root' in created).toBe(false)
    expect(created.attachment_root).toBeUndefined()
    const methods: string[] = []

    handle.callAsync = async (method, paramsJson) => {
      methods.push(method)

      if (method === 'set_access_token') {
        expect((JSON.parse(paramsJson) as { token: string }).token).toBe('next-jwt')
      }
      return JSON.stringify({ ok: true, value: null })
    }
    await engine.setRemoteAccessToken?.('next-jwt')
    expect(methods).toContain('set_access_token')
    engine.dispose?.()
  })
})

describe('the UniFFI engine calls', () => {
  test('every engine call awaits callAsync and none blocks on call', async () => {
    const blocking: string[] = []
    const awaited: string[] = []
    const handle: TUniffiHandle = {
      create: () => undefined,
      call: (method) => {
        blocking.push(method)

        return envelopeFor(method)
      },
      callAsync: async (method) => {
        awaited.push(method)

        return envelopeFor(method)
      },
      subscribe: () => 1n,
      unsubscribe: () => undefined,
      shutdown: () => undefined,
    }
    const engine = createRustUniffiEngine({
      handle,
      databasePath: '/tmp/kizunasync-uniffi-async.sqlite',
      remote,
      config: { tables: { todos: { bucketColumn: 'user_id', bucketParams: { user_id: 'u1' } } }, schemaVersion: 1 },
      clientId: 'c1',
      now: () => 't0',
      uuid: () => 'id',
      logger: noopLogger,
      deps: {
        connectivity: alwaysOnline,
        nativeHttpRemote: { url: 'https://example.supabase.co', publishableKey: 'pub' },
      },
    })

    await engine.setRemoteAccessToken?.('session-jwt')

    expect(awaited).toContain('set_access_token')
    expect(blocking).toEqual([])
    engine.dispose?.()
  })
})

/**
 * What ubrn throws for `KizunaSyncFfiError.Engine`: `message` names only the
 * variant, and the catalog code and its detail sit on `inner`.
 */
class FakeFfiEngineError extends Error {
  readonly inner: { code: string; msg?: string }

  constructor(code: string, msg?: string) {
    super('Engine')
    this.inner = msg === undefined ? { code } : { code, msg }
  }
}

/** The store detail a corrupt migration marker raises. It does not begin with the catalog code. */
const MIGRATION_MARKER = 'invalid Turso migration marker; inspect the preserved database before retrying'

/** What Expo rejects with for `JavaScriptThrowable`: the catalog code is `code`, not text inside `message`. */
const expoCodedRejection = (code: string, message: string): Error => Object.assign(new Error(message), { code })

/** A handle whose every member succeeds, for a test to override the one that fails. */
const succeedingHandle = (): TUniffiHandle => ({
  create: () => undefined,
  call: refuseBlockingCall,
  callAsync: async (method) => envelopeFor(method),
  subscribe: () => 1n,
  unsubscribe: () => undefined,
  shutdown: () => undefined,
})

const engineOver = (handle: TUniffiHandle): ReturnType<typeof createRustUniffiEngine> =>
  createRustUniffiEngine({
    handle,
    databasePath: '/tmp/kizunasync-uniffi-errors.sqlite',
    remote,
    config: { tables: { todos: { bucketColumn: 'user_id', bucketParams: { user_id: 'u1' } } }, schemaVersion: 1 },
    clientId: 'c1',
    now: () => 't0',
    uuid: () => 'id',
    logger: noopLogger,
    deps: {
      connectivity: alwaysOnline,
      nativeHttpRemote: { url: 'https://example.supabase.co', publishableKey: 'pub' },
    },
  })

/** The value `run` threw, compared by identity where a test needs it, or `null` when it threw nothing. */
const thrownBy = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  return null
}

describe('the UniFFI engine errors', () => {
  test('the app client keeps that code for its first use instead of ENGINE_UNAVAILABLE', async () => {
    const handle: TUniffiHandle = {
      ...succeedingHandle(),
      create: () => {
        throw new FakeFfiEngineError(EEngineErrorCode.STORE_BUSY, 'database is locked')
      },
    }
    const kizunasync = createKizunaSync({ databasePath: '/tmp/kizunasync-uniffi-errors.sqlite' }, remote, defineConfig({ tables: { todos: { sync: 'read-write' } } }), {
      uniffiHandle: handle,
      nativeHttpRemote: { url: 'https://example.supabase.co', publishableKey: 'pub' },
      pollIntervalMs: 0,
      inspector: false,
    })

    await expect(kizunasync.sync()).rejects.toMatchObject({ code: EEngineErrorCode.STORE_BUSY, message: 'database is locked' })
    kizunasync.dispose()
  })

  test('a create that throws an Expo coded rejection becomes a TEngineError with its code and detail', () => {
    const error = thrownBy(() =>
      engineOver({
        ...succeedingHandle(),
        create: () => {
          throw expoCodedRejection(EEngineErrorCode.STORE, MIGRATION_MARKER)
        },
      }),
    )

    expect(error).toBeInstanceOf(TEngineError)
    expect(error).toMatchObject({ code: EEngineErrorCode.STORE, message: MIGRATION_MARKER, retryable: false })
  })

  test('a later call keeps the store code when async open rejects with an Expo coded error', async () => {
    const failure = expoCodedRejection(EEngineErrorCode.STORE, MIGRATION_MARKER)
    const kizunasync = createKizunaSync({ databasePath: '/tmp/kizunasync-uniffi-expo-open.sqlite' }, remote, defineConfig({ tables: { todos: { sync: 'read-write' } } }), {
      fileStore: {} as IFileStore,
      transfer: {} as ITransfer,
      uniffiHandle: {
        ...succeedingHandle(),
        callAsync: async () => {
          throw failure
        },
      },
      nativeHttpRemote: { url: 'https://example.supabase.co', publishableKey: 'pub' },
      pollIntervalMs: 0,
      inspector: false,
    })

    await expect(kizunasync.attachments.resolveDownload('peer/path')).rejects.toMatchObject({ code: EEngineErrorCode.STORE, message: MIGRATION_MARKER })
    await expect(kizunasync.getOutboxDepth()).rejects.toMatchObject({ code: EEngineErrorCode.STORE, message: MIGRATION_MARKER })
    await expect(kizunasync.sync()).rejects.toMatchObject({ code: EEngineErrorCode.STORE, message: MIGRATION_MARKER })
    kizunasync.dispose()
  })

  test('a native rejection is typed only when the catalog names its code', async () => {
    const catalog = JSON.parse(readFileSync(join(import.meta.dir, '../../../protocol/spec/engine-errors.json'), 'utf8')) as Array<{ code: string }>
    const codes = catalog.map((entry) => entry.code)
    const codeArb = fc.oneof(fc.constantFrom(...codes), fc.constantFrom('ERR_UNEXPECTED', ''), fc.string({ maxLength: 12 }))
    const msgArb = fc.oneof(fc.string({ maxLength: 16 }), fc.constant(''), fc.constant(undefined), fc.constant(MIGRATION_MARKER))
    const createError = thrownBy(() =>
      engineOver({
        ...succeedingHandle(),
        create: () => {
          throw new FakeFfiEngineError(EEngineErrorCode.STORE_BUSY, 'database is locked')
        },
      }),
    )

    expect(createError).toMatchObject({ code: EEngineErrorCode.STORE_BUSY, message: 'database is locked' })
    expect(
      thrownBy(() =>
        engineOver({
          ...succeedingHandle(),
          create: () => {
            throw new FakeFfiEngineError(EEngineErrorCode.STORE_BUSY)
          },
        }),
      ),
    ).toMatchObject({ code: EEngineErrorCode.STORE_BUSY, message: EEngineErrorCode.STORE_BUSY })
    const createFailure = new Error('the bridge is gone')

    expect(thrownBy(() => engineOver({ ...succeedingHandle(), create: () => { throw createFailure } }))).toBe(createFailure)

    const CREATE_DID_NOT_THROW = { createDidNotThrow: true }
    const thrownByCreate = (run: () => unknown): unknown => {
      try {
        run()
      } catch (error) {
        return error
      }
      return CREATE_DID_NOT_THROW
    }
    const expectNative = (shape: string, code: string, msg: string | undefined, catalogHit: boolean, thrown: unknown, observed: unknown): void => {
      if (shape === 'uniffi' && catalogHit) {
        expect(observed).toBeInstanceOf(TEngineError)
        expect(observed).toMatchObject({ code, message: typeof msg === 'string' ? msg : code })

        return
      }
      if (shape === 'expo' && catalogHit) {
        expect(observed).toBeInstanceOf(TEngineError)
        expect(observed).toMatchObject({ code, message: typeof msg === 'string' && msg.length > 0 ? msg : code })

        return
      }
      if (shape === 'expo-cause' && catalogHit) {
        expect(observed).toBeInstanceOf(TEngineError)
        expect(observed).toMatchObject({ code, message: typeof msg === 'string' && msg.length > 0 ? msg : code })

        return
      }
      if (shape === 'envelope' && catalogHit) {
        expect(observed).toBeInstanceOf(TEngineError)
        expect(observed).toMatchObject({ code, message: msg ?? code })

        return
      }
      expect(observed).toBe(thrown)
    }

    await fc.assert(
      fc.asyncProperty(fc.constantFrom('uniffi', 'expo', 'expo-cause', 'envelope', 'string', 'error', 'null'), codeArb, msgArb, async (shape, code, msg) => {
        let thrown: unknown

        if (shape === 'uniffi') {
          thrown = new FakeFfiEngineError(code, msg)
        } else if (shape === 'expo') {
          thrown = expoCodedRejection(code, msg ?? '')
        } else if (shape === 'expo-cause') {
          thrown = Object.assign(new Error('wrapper'), { code: 'ERR_UNEXPECTED', cause: expoCodedRejection(code, msg ?? '') })
        } else if (shape === 'envelope') {
          thrown = new Error(JSON.stringify({ ok: false, error: { kind: 'internal', code, message: msg ?? code } }))
        } else if (shape === 'string') {
          thrown = msg ?? code
        } else if (shape === 'error') {
          thrown = new Error(msg ?? code)
        } else {
          thrown = null
        }
        const catalogHit = codes.includes(code)
        const created = thrownByCreate(() =>
          engineOver({
            ...succeedingHandle(),
            create: () => {
              throw thrown
            },
          }),
        )
        const engine = engineOver({
          ...succeedingHandle(),
          callAsync: async () => {
            throw thrown
          },
        })
        const rejection = await engine.getOutboxDepth().then(
          () => null,
          (reason: unknown) => reason,
        )

        expectNative(shape, code, msg, catalogHit, thrown, created)
        expectNative(shape, code, msg, catalogHit, thrown, rejection)
        engine.dispose?.()
      }),
      { seed: 31515, numRuns: 500 },
    )
  })
})

describe('the UniFFI observer', () => {
  const config = defineConfig({ tables: { todos: { sync: 'read-write' } } })

  test('an emitted event reaches a kizunasync.on subscriber', () => {
    const fake = observableHandle()
    const seen: TEngineEvent[] = []
    const kizunasync = createKizunaSync({ databasePath: '/tmp/kizunasync-uniffi-observer.sqlite' }, remote, config, {
      uniffiHandle: fake.handle,
      nativeHttpRemote: { url: 'https://example.supabase.co', publishableKey: 'pub' },
      pollIntervalMs: 0,
      inspector: false,
    })
    const off = kizunasync.on((event) => {
      seen.push(event)
    })

    fake.emit({ tag: EUniffiEngineEventTag.LocalChanged, inner: {} })
    fake.emit({ tag: EUniffiEngineEventTag.QueueDepth, inner: { depth: 3 } })
    fake.emit({
      tag: EUniffiEngineEventTag.MutationRejected,
      inner: { mutationId: 'm1', reason: ERejectReason.RLS_DENIED },
    })
    fake.emit({
      tag: EUniffiEngineEventTag.ColumnOverwritten,
      inner: {
        table: 'todos',
        pk: 'p1',
        column: 'title',
        loserValueJson: '{"was":"mine"}',
        winnerMutationId: 'm2',
        conflictMode: EConflictMode.hlc,
      },
    })
    fake.emit({
      tag: EUniffiEngineEventTag.RowUnreadable,
      inner: { table: 'todos', pk: 'p1', reason: 'recursion limit exceeded' },
    })

    expect(seen).toEqual([
      { type: EEngineEventType.LOCAL_CHANGED },
      { type: EEngineEventType.QUEUE_DEPTH, depth: 3 },
      { type: EEngineEventType.MUTATION_REJECTED, mutationId: 'm1', reason: ERejectReason.RLS_DENIED },
      {
        type: EEngineEventType.COLUMN_OVERWRITTEN,
        table: 'todos',
        pk: 'p1',
        column: 'title',
        loserValue: { was: 'mine' },
        winnerMutationId: 'm2',
        conflictMode: EConflictMode.hlc,
      },
      { type: EEngineEventType.ROW_UNREADABLE, table: 'todos', pk: 'p1', reason: 'recursion limit exceeded' },
    ])

    off()
    fake.emit({ tag: EUniffiEngineEventTag.LocalChanged, inner: {} })
    expect(seen).toHaveLength(5)
    kizunasync.dispose()
  })

  test('a LocalChanged carries the tables the engine named, and leaves the key out when it named none', () => {
    const fake = observableHandle()
    const seen: TEngineEvent[] = []
    const kizunasync = createKizunaSync({ databasePath: '/tmp/kizunasync-uniffi-tables.sqlite' }, remote, config, {
      uniffiHandle: fake.handle,
      nativeHttpRemote: { url: 'https://example.supabase.co', publishableKey: 'pub' },
      pollIntervalMs: 0,
      inspector: false,
    })

    kizunasync.on((event) => {
      seen.push(event)
    })
    fake.emit({ tag: EUniffiEngineEventTag.LocalChanged, inner: { tables: ['todos'] } })
    fake.emit({ tag: EUniffiEngineEventTag.LocalChanged, inner: { tables: undefined } })

    expect(seen).toStrictEqual([{ type: EEngineEventType.LOCAL_CHANGED, tables: ['todos'] }, { type: EEngineEventType.LOCAL_CHANGED }])
    kizunasync.dispose()
  })

  test.each([ESoftBlockReason.resetRequired, ESoftBlockReason.identityChanged])(
    'a ResetRequired naming %s hands the reason to kizunasync.on and to sync health',
    (reason) => {
      const fake = observableHandle()
      const seen: TEngineEvent[] = []
      const kizunasync = createKizunaSync({ databasePath: '/tmp/kizunasync-uniffi-reset-reason.sqlite' }, remote, config, {
        uniffiHandle: fake.handle,
        nativeHttpRemote: { url: 'https://example.supabase.co', publishableKey: 'pub' },
        pollIntervalMs: 0,
        inspector: false,
      })

      kizunasync.on((event) => {
        seen.push(event)
      })
      fake.emit({ tag: EUniffiEngineEventTag.ResetRequired, inner: { reason } })

      expect(seen).toEqual([{ type: EEngineEventType.RESET_REQUIRED, reason }])
      expect(kizunasync.getSyncHealth().softBlockReason).toBe(reason)
      kizunasync.dispose()
    },
  )

  test('a ResetRequired naming no reason carries none and records none', () => {
    const fake = observableHandle()
    const seen: TEngineEvent[] = []
    const kizunasync = createKizunaSync({ databasePath: '/tmp/kizunasync-uniffi-reset-no-reason.sqlite' }, remote, config, {
      uniffiHandle: fake.handle,
      nativeHttpRemote: { url: 'https://example.supabase.co', publishableKey: 'pub' },
      pollIntervalMs: 0,
      inspector: false,
    })

    kizunasync.on((event) => {
      seen.push(event)
    })
    fake.emit({ tag: EUniffiEngineEventTag.ResetRequired, inner: {} })

    expect(seen).toEqual([{ type: EEngineEventType.RESET_REQUIRED }])
    expect('reason' in seen[0]!).toBe(false)
    expect(kizunasync.getSyncHealth().softBlockReason).toBeNull()
    kizunasync.dispose()
  })

  test('dispose unsubscribes and shuts the engine down', async () => {
    const fake = observableHandle()
    const engine = createRustUniffiEngine({
      handle: fake.handle,
      databasePath: '/tmp/kizunasync-uniffi-shutdown.sqlite',
      remote,
      config: { tables: { todos: { bucketColumn: 'user_id' } }, schemaVersion: 1 },
      clientId: 'c1',
      now: () => 't0',
      uuid: () => 'id',
      logger: noopLogger,
      deps: {
        connectivity: alwaysOnline,
        nativeHttpRemote: { url: 'https://example.supabase.co', publishableKey: 'pub' },
      },
    })

    // The checkpoint read the engine makes as it opens settles first, so the release is not waiting on it.
    await Bun.sleep(1)
    expect(fake.shutdowns()).toBe(0)
    engine.dispose?.()
    expect(fake.unsubscribed()).toEqual([SUBSCRIPTION_ID])
    expect(fake.shutdowns()).toBe(1)

    engine.dispose?.()
    expect(fake.shutdowns()).toBe(1)
  })
})

describe('the UniFFI JSON boundaries', () => {
  const HTTP = { url: 'https://example.supabase.co', publishableKey: 'pub' }

  const recordingLogger = (debugged: string[]): ILogger => {
    const logger: ILogger = {
      debug: (message) => debugged.push(message),
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      child: () => logger,
    }

    return logger
  }

  const overwritten = (loserValueJson: string): TUniffiEngineEvent => ({
    tag: EUniffiEngineEventTag.ColumnOverwritten,
    inner: { table: 'todos', pk: 'p1', column: 'title', loserValueJson, winnerMutationId: 'm2', conflictMode: EConflictMode.hlc },
  })

  test('a loser value is any JSON value, and an event whose value is not JSON is logged and dropped', () => {
    const fake = observableHandle()
    const debugged: string[] = []
    const engine = createRustUniffiEngine({
      handle: fake.handle,
      databasePath: '/tmp/kizunasync-uniffi-loser-value.sqlite',
      remote,
      config: { tables: { todos: { bucketColumn: 'user_id' } }, schemaVersion: 1 },
      clientId: 'c1',
      now: () => 't0',
      uuid: () => 'id',
      logger: recordingLogger(debugged),
      deps: { connectivity: alwaysOnline, nativeHttpRemote: HTTP },
    })
    const loserValues: unknown[] = []
    const off = engine.subscribe((event) => {
      if (event.type === EEngineEventType.COLUMN_OVERWRITTEN) {
        loserValues.push(event.loserValue)
      }
    })

    for (const loserValueJson of ['null', '{}', '{"ok":false}', 'not json', '"mine"']) {
      fake.emit(overwritten(loserValueJson))
    }

    expect(loserValues).toEqual([null, {}, { ok: false }, 'mine'])
    expect(debugged).toEqual(['dropped an unreadable engine event'])
    off()
    engine.dispose?.()
  })

  test.each(['null', '[]', 'not json'])('a create config of %p is the JSON engine error', (configJson) => {
    let caught: unknown = null

    try {
      toCreateJson({ configJson, databasePath: null, http: HTTP })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(TEngineError)
    expect((caught as TEngineError).code).toBe(EEngineErrorCode.JSON)
  })

  test.each([
    ['{}', {}],
    ['{"ok":false}', { ok: false }],
    ['{"client_id":"c1","tables":{}}', { client_id: 'c1', tables: {} }],
  ])('a create config of %p keeps its fields beside the database path and the remote', (configJson, fields) => {
    expect(JSON.parse(toCreateJson({ configJson, databasePath: '/tmp/k.sqlite', http: HTTP }))).toEqual({
      ...fields,
      database_path: '/tmp/k.sqlite',
      remote: { url: HTTP.url, publishable_key: HTTP.publishableKey },
    })
  })
})

// MARK: - Disposal against calls in flight

type TDisposalStep = 'getOutboxDepth' | 'rejections' | 'pullOnce' | 'pushOnce' | 'dispose' | 'settle-one'

const NETWORK_METHODS = new Set(['pull_once', 'push_once'])

const stepArb = fc.constantFrom<TDisposalStep>('getOutboxDepth', 'rejections', 'pullOnce', 'pushOnce', 'dispose', 'settle-one')

const disposalStepsArb: fc.Arbitrary<TDisposalStep[]> = fc.oneof(
  { weight: 6, arbitrary: fc.array(stepArb, { maxLength: 12 }) },
  { weight: 1, arbitrary: fc.array(stepArb, { maxLength: 6 }).map((rest): TDisposalStep[] => ['settle-one', 'pullOnce', 'getOutboxDepth', 'dispose', 'dispose', ...rest]) },
)

type TLoggedHandle = { handle: TUniffiHandle; log: string[]; open: () => string[] }

/** A handle whose `callAsync` settles when the scheduler releases it, logging everything it is asked. */
const loggedHandle = (scheduler: fc.Scheduler): TLoggedHandle => {
  const log: string[] = []
  const open: string[] = []

  return {
    log,
    open: () => open,
    handle: {
      create: () => {
        log.push('create')
      },
      call: refuseBlockingCall,
      callAsync: (method) => {
        log.push(`call ${method}`)
        open.push(method)

        return scheduler.schedule(Promise.resolve(envelopeFor(method)), method).then((envelope) => {
          log.push(`done ${method}`)
          open.splice(open.indexOf(method), 1)

          return envelope
        })
      },
      subscribe: () => SUBSCRIPTION_ID,
      unsubscribe: (subscriptionId) => {
        log.push(`unsubscribe ${subscriptionId}`)
      },
      shutdown: () => {
        log.push(open.length === 0 ? 'shutdown' : `shutdown over ${open.join()}`)
      },
    },
  }
}

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

describe('the UniFFI engine disposal', () => {
  test('dispose releases the handle once, after every earlier call has answered', async () => {
    const reached = { bothLanes: 0, idle: 0, twice: 0 }

    await fc.assert(
      fc.asyncProperty(fc.scheduler(), disposalStepsArb, fc.boolean(), async (scheduler, steps, isIssuedFirst) => {
        const fake = loggedHandle(scheduler)
        const engine = engineOver(fake.handle)
        let made = 0
        let settled = 0
        let disposals = 0
        const count = (): void => {
          settled += 1
        }

        for (const step of steps) {
          if (step === 'dispose') {
            // A call reaches the handle a turn after it is made; disposal is tried on both sides of that.
            if (isIssuedFirst) {
              await turn()
            }
            if (disposals === 0) {
              const open = fake.open()

              reached.bothLanes += open.some((method) => NETWORK_METHODS.has(method)) && open.some((method) => !NETWORK_METHODS.has(method)) ? 1 : 0
              reached.idle += open.length === 0 && settled === made ? 1 : 0
            }
            disposals += 1
            reached.twice += disposals === 2 ? 1 : 0
            engine.dispose!()
          } else if (step === 'settle-one') {
            await turn()

            if (scheduler.count() > 0) {
              await scheduler.waitNext(1)
              await turn()
            }
          } else if (disposals === 0) {
            made += 1
            void engine[step]().then(count, count)
          }
        }
        engine.dispose!()
        engine.dispose!()
        await scheduler.waitIdle()
        await turn()

        const released = fake.log.indexOf('shutdown')

        expect(fake.log.filter((line) => line.startsWith('shutdown') || line.startsWith('unsubscribe'))).toEqual([`unsubscribe ${SUBSCRIPTION_ID}`, 'shutdown'])
        expect(fake.log.slice(released + 1)).toEqual([])
        expect(settled).toBe(made)
      }),
      { seed: 61006, numRuns: 300 },
    )
    expect(Math.min(...Object.values(reached))).toBeGreaterThanOrEqual(10)
  })
})
