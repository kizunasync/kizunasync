/// <reference types="bun" />
/**
 * The app client orders engine calls on two lanes. A local call (a query, a
 * write, a checkpoint or journal read, an attachment-queue row, `setBucket`,
 * the access token) waits only for the local calls issued before it, so it
 * answers while a pull or a push awaits the network. A network call waits for
 * the network call before it and for the local calls issued before it, so it
 * carries every write and bucket value the app issued first. `reset` and
 * `seedCheckpoint` wait for both lanes, and every later call waits for them.
 *
 * A fake addon holds the calls a test names, so each ordering below is exact.
 * Two suites drive the native addon when it is built.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { byOwner, defineConfig } from '../config/config'
import { createKizunaSync, type IKizunaSync } from './kizunasync'
import { loadNapiAddon, type INapiAddon, type INapiEngine } from './napi-loader'
import { createRustEngine } from './rust-engine'
import type { IAppClientEngine } from './select-engine'
import { noopLogger } from '../util/logger'
import { createIdleRemote, EMPTY_PULL } from '../fakes/remotes'
import type { IFileStore } from '../ports/file-store'
import type { IProtocolRemote } from '../ports/protocol-remote'
import type { ITransfer } from '../ports/transfer'
import { EEngineErrorCode, EVerdictKind, TEngineError, type TEngineConfig, type TEngineDeps, type TQueryPlan } from '../wire/types'

const NOW = '2024-01-01T00:00:00.000Z'

/** A plan with no filters or orders: enough shape for the fake addon, which ignores its content. */
const EMPTY_QUERY_PLAN: TQueryPlan = { filters: [], orders: [], cardinality: 'many' }

/** How long a test waits for an answer before it fails instead of hanging. */
const STUCK_AFTER_MS = 500

const idleRemote = createIdleRemote('the fake addon never calls the remote')

const ownerConfig = (): TEngineConfig => ({
  tables: { todos: { bucketColumn: 'owner_id', bucketParams: { owner_id: 'user-a' } } },
  schemaVersion: 1,
})

const INSERT = { table: 'todos', pk: 'p1', op: 'insert', columns: { id: 'p1', owner_id: 'user-a' } } as const

const BUCKET_UNSET_FAILURE = JSON.stringify({
  ok: false,
  error: { kind: 'bucket_unset', message: 'unknown bucket key "team_id"' },
})

// MARK: - A fake addon that holds calls

/** The value a call the fake does not script answers, shaped like the engine's. */
const valueOf = (method: string): unknown => {
  switch (method) {
    case 'query':
    case 'rejections':
    case 'overwrites':
    case 'reset':
    case 'attachment_pending':
    case 'attachment_orphaned':
      return []
    case 'outbox_depth':
      return 0
    case 'checkpoint':
      return { cursor: '0', soft_blocked: false, soft_block_reason: null }
    default:
      return null
  }
}

type TArrival = { method: string; params: Record<string, unknown> }

type TLaneAddon = {
  addon: INapiAddon

  /** Every call in the order it reached the addon. */
  arrivals: TArrival[]

  /** The methods of `arrivals`. */
  reached: () => string[]

  /** Answers the held call of `method`. */
  release: (method: string) => void
}

/** Holds every call of a method in `held` until the test releases it; `script` answers a call with a fixed envelope. */
const laneAddon = (
  held: readonly string[] = [],
  script: (arrival: TArrival) => string | null = () => null,
): TLaneAddon => {
  const arrivals: TArrival[] = []
  const releases = new Map<string, () => void>()
  let hasOpened = false
  const KizunaSyncEngine = function KizunaSyncEngine(this: INapiEngine): void {
    this.call = (method: string, paramsJson: string): Promise<string> => {
      const arrival = { method, params: JSON.parse(paramsJson) as Record<string, unknown> }
      const answer = script(arrival) ?? JSON.stringify({ ok: true, value: valueOf(method) })

      // The adapter's first call is the checkpoint read it makes as it opens, which no ordering below is about.
      if (!hasOpened) {
        hasOpened = true

        return Promise.resolve(answer)
      }
      arrivals.push(arrival)

      if (!held.includes(method)) {
        return Promise.resolve(answer)
      }
      return new Promise<string>((resolve) => {
        releases.set(method, () => resolve(answer))
      })
    }
    this.close = () => undefined
  } as unknown as INapiAddon['KizunaSyncEngine']

  return {
    addon: { ping: () => 'pong', KizunaSyncEngine },
    arrivals,
    reached: () => arrivals.map((arrival) => arrival.method),
    release: (method) => {
      releases.get(method)?.()
    },
  }
}

const opened: IAppClientEngine[] = []

afterEach(() => {
  while (opened.length > 0) {
    opened.pop()?.dispose?.()
  }
})

const engineOver = (
  addon: INapiAddon,
  config: TEngineConfig = ownerConfig(),
  deps: TEngineDeps = {},
): IAppClientEngine => {
  const engine = createRustEngine({
    addon,
    databasePath: null,
    remote: idleRemote,
    config,
    clientId: '00000000-0000-4000-8000-000000000001',
    now: () => NOW,
    uuid: () => '00000000-0000-4000-8000-000000000002',
    logger: noopLogger,
    deps: { pollIntervalMs: 0, ...deps },
  })

  opened.push(engine)

  return engine
}

/** Lets every call the engine can issue now reach the addon. */
const settle = (): Promise<void> => Bun.sleep(1)

/** Settles with `pending`, or rejects once it has waited `STUCK_AFTER_MS`. */
const within = async <T>(pending: Promise<T>): Promise<T> =>
  Promise.race([
    pending,
    Bun.sleep(STUCK_AFTER_MS).then((): never => {
      throw new Error(`no answer within ${STUCK_AFTER_MS} ms`)
    }),
  ])

// MARK: - Local calls

describe('local calls never wait for the network lane', () => {
  test('an attachment-queue call answers while the push half of a sync awaits the network', async () => {
    const fake = laneAddon(['sync_push'])
    const config: TEngineConfig = {
      tables: {
        todos: {
          bucketColumn: 'owner_id',
          bucketParams: { owner_id: 'user-a' },
          attachments: { photo: { storageBucket: 'photos', ownerColumn: 'owner_id' } },
        },
      },
      schemaVersion: 1,
    }
    const engine = engineOver(fake.addon, config, {
      fileStore: {} as unknown as IFileStore,
      transfer: {} as unknown as ITransfer,
    })
    const syncing = engine.sync()

    await settle()
    expect(fake.reached()).toContain('sync_push')

    expect(await within(engine.attachments?.getStatus('photos/p1.jpg') ?? Promise.resolve(null))).toBeNull()
    expect(fake.reached().at(-1)).toBe('attachment_get')

    fake.release('sync_push')
    await within(syncing)
  })
})

// MARK: - Both lanes

describe('reset and seedCheckpoint wait for both lanes', () => {
  test('reset reserves both lanes immediately even when the client has attachment ports', async () => {
    const fake = laneAddon(['reset'])
    const engine = engineOver(fake.addon, ownerConfig(), {
      fileStore: {} as unknown as IFileStore,
      transfer: {} as unknown as ITransfer,
    })
    const reset = engine.reset()
    const write = engine.apply(INSERT)
    const push = engine.pushOnce()

    await settle()
    expect(fake.reached()).toEqual(['attachment_recover', 'reset'])
    fake.release('reset')
    await within(Promise.all([reset, write, push]))
    expect(fake.reached()).toEqual(['attachment_recover', 'reset', 'apply', 'push_once'])
  })

  const importFixture = (held: string) => {
    const owner = '00000000-0000-4000-8000-000000000004'
    const config: TEngineConfig = {
      tables: { todos: { bucketColumn: 'owner_id', attachments: { photo: { storageBucket: 'photos', ownerColumn: 'owner_id' } } } },
      schemaVersion: 1,
    }
    const fake = laneAddon([held], ({ method }) => method === 'read'
      ? JSON.stringify({ ok: true, value: { columns: { owner_id: owner } } }) : null)
    const deps = {
      fileStore: {
        importFromUri: async () => ({ path: 'sandbox/x', sha256: 'a'.repeat(64), size: 1, contentType: 'image/png' }),
        toUri: async () => 'local',
      } as unknown as IFileStore,
      transfer: {} as unknown as ITransfer,
    }

    return { fake, owner, open: () => engineOver(fake.addon, config, deps) }
  }

  test('an import already holding a file completes before reset without queuing its write behind the wipe', async () => {
    const { fake, owner, open } = importFixture('attachment_put')
    const engine = open()
    const pick = engine.attachments?.fromFile({ table: 'todos', column: 'photo', pk: owner, uri: 'source' })

    await settle()
    expect(fake.reached().at(-1)).toBe('attachment_put')
    const reset = engine.reset()
    const after = engine.apply(INSERT)

    fake.release('attachment_put')
    await within(Promise.all([pick, reset, after]))
    expect(fake.reached().slice(-4)).toEqual(['attachment_put', 'apply', 'reset', 'apply'])
  })

  test('a pick queued behind a slow read reserves its turn before another tab can wipe the replica', async () => {
    const { fake, owner, open } = importFixture('query')
    const first = open()
    const second = open()
    const read = first.query('todos', EMPTY_QUERY_PLAN)

    await settle()
    const pick = first.attachments?.fromFile({ table: 'todos', column: 'photo', pk: owner, uri: 'source' })
    const reset = second.reset()

    await settle()
    const wipedEarly = fake.reached().includes('reset')

    fake.release('query')
    await within(Promise.all([read, pick, reset]))
    expect(wipedEarly).toBe(false)
    expect(fake.reached().slice(-3)).toEqual(['attachment_put', 'apply', 'reset'])
  })
})

// MARK: - The native addon

const addon = loadNapiAddon()

/** What a local call may take while a sync awaits the remote. */
const LOCAL_CALL_BUDGET_MS = 50

const appConfig = defineConfig({
  tables: { items: { sync: 'read-write', bucket: byOwner('user_id') } },
})

describe.skipIf(addon === null)('createKizunaSync answers local calls while a sync awaits the remote', () => {
  const open: IKizunaSync[] = []
  const folders: string[] = []

  // A store in a folder of its own, removed once its client is disposed.
  const storeIn = (directory: string): string => {
    const folder = mkdtempSync(join(directory, 'kizunasync-lanes-'))

    folders.push(folder)

    return join(folder, 'store.sqlite')
  }

  afterEach(() => {
    for (const client of open.splice(0)) {
      client.dispose()
    }
    for (const folder of folders.splice(0)) {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  const holdPull = (databasePath: string) => {
    const pushed: string[] = []
    let signalEntered: () => void = () => undefined
    let release: () => void = () => undefined
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve
    })
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const remote: IProtocolRemote = {
      pull: async () => {
        signalEntered()
        await released

        return EMPTY_PULL
      },
      push: async (request) => {
        pushed.push(...request.batch.mutations.map((mutation) => mutation.pk))

        return {
          verdicts: request.batch.mutations.map((mutation) => ({
            mutation_id: mutation.mutation_id,
            verdict: EVerdictKind.applied,
          })),
        }
      },
    }
    const kizunasync = createKizunaSync({ databasePath }, remote, appConfig, { pollIntervalMs: 0 })

    open.push(kizunasync)
    kizunasync.setBucket({ user_id: 'u1' })
    const syncing = kizunasync.sync()

    return { kizunasync, entered, release, syncing, pushed }
  }

  test('a write and a query each answer in under 50 ms while the pull is held', async () => {
    // A file on tmpfs exercises the WAL without timing a shared runner's physical disk.
    const directory = process.platform === 'linux' && existsSync('/dev/shm') ? '/dev/shm' : tmpdir()
    const { kizunasync, entered, release, syncing } = holdPull(storeIn(directory))

    try {
      await within(entered)
      let started = performance.now()

      await within(kizunasync.from('items').insert({ id: 'p1', title: 'works on a plane', user_id: 'u1' }))
      const writeMs = performance.now() - started

      started = performance.now()
      const { data } = await within(Promise.resolve(kizunasync.from('items').select()))
      const readMs = performance.now() - started

      expect(writeMs).toBeLessThan(LOCAL_CALL_BUDGET_MS)
      expect(readMs).toBeLessThan(LOCAL_CALL_BUDGET_MS)
      expect(data).toMatchObject([{ id: 'p1', title: 'works on a plane' }])
    } finally {
      release()
    }
    await within(syncing)
  })

  test('a disk-backed edit stays readable and queued until the held pull finishes', async () => {
    const { kizunasync, entered, release, syncing, pushed } = holdPull(storeIn(tmpdir()))

    try {
      await entered
      await kizunasync.from('items').insert({ id: 'p1', title: 'works on a plane', user_id: 'u1' })
      const { data } = await kizunasync.from('items').select()

      expect(data).toMatchObject([{ id: 'p1', title: 'works on a plane' }])
      expect(await kizunasync.getOutboxDepth()).toBe(1)
      expect(pushed).toEqual([])
    } finally {
      release()
    }
    await syncing
    await kizunasync.pushOnce()
    expect(pushed).toEqual(['p1'])
    expect(await kizunasync.getOutboxDepth()).toBe(0)
  })
})

// MARK: - Lane properties

type TLaneName = 'local' | 'network' | 'both'

type TIssuedCall = { method: string; lane: TLaneName; settled: boolean; loop: boolean }

const FAIL_ENVELOPE = JSON.stringify({ ok: false, error: { kind: 'internal', message: 'held call failed' } })

const laneOf = (method: string): TLaneName => {
  if (method === 'reset' || method === 'seed_checkpoint') {
    return 'both'
  }
  if (method === 'sync' || method === 'pull_once' || method === 'push_once') {
    return 'network'
  }
  return 'local'
}

const predecessorsSettled = (issued: TIssuedCall[], index: number): boolean => {
  const call = issued[index]

  if (call === undefined) {
    return false
  }
  for (let before = 0; before < index; before += 1) {
    const previous = issued[before]!

    if (previous.settled) {
      continue
    }
    if (call.lane === 'both') {
      return false
    }
    if (call.lane === 'local' && (previous.lane === 'local' || previous.lane === 'both')) {
      return false
    }
    if (call.lane === 'network' && (previous.lane === 'network' || previous.lane === 'local' || previous.lane === 'both')) {
      return false
    }
  }
  return true
}

type THoldAddon = {
  addon: INapiAddon
  arrivals: TArrival[]
  held: Array<{ method: string; answer: (ok: boolean) => void }>
  closes: () => number
  answered: () => number
}

const holdAddon = (): THoldAddon => {
  const arrivals: TArrival[] = []
  const held: Array<{ method: string; answer: (ok: boolean) => void }> = []
  let closes = 0
  let answered = 0
  let opening = true
  const KizunaSyncEngine = function KizunaSyncEngine(this: INapiEngine): void {
    this.call = (method: string, paramsJson: string): Promise<string> => {
      const arrival = { method, params: JSON.parse(paramsJson) as Record<string, unknown> }

      arrivals.push(arrival)

      if (opening && (method === 'checkpoint' || method === 'set_access_token')) {
        if (method === 'checkpoint') {
          opening = false
        }
        answered += 1

        return Promise.resolve(JSON.stringify({ ok: true, value: valueOf(method) }))
      }
      return new Promise<string>((resolve) => {
        held.push({
          method,
          answer: (ok) => {
            answered += 1
            resolve(ok ? JSON.stringify({ ok: true, value: valueOf(method) }) : FAIL_ENVELOPE)
          },
        })
      })
    }
    this.close = () => {
      closes += 1
    }
  } as unknown as INapiAddon['KizunaSyncEngine']

  return { addon: { ping: () => 'pong', KizunaSyncEngine }, arrivals, held, closes: () => closes, answered: () => answered }
}

const issueNamed = (engine: IAppClientEngine, name: string): Promise<unknown> => {
  switch (name) {
    case 'apply':
      return engine.apply(INSERT)
    case 'query':
      return engine.query('todos', EMPTY_QUERY_PLAN)
    case 'setBucket':
      engine.setBucket({ owner_id: 'user-b' })

      return Promise.resolve()
    case 'setRemoteAccessToken':
      return engine.setRemoteAccessToken?.('token-b') ?? Promise.resolve()
    case 'pullOnce':
      return engine.pullOnce()
    case 'pushOnce':
      return engine.pushOnce()
    case 'sync':
      return engine.sync()
    case 'reset':
      return engine.reset()
    case 'seedCheckpoint':
      return engine.seedCheckpoint('7')
    case 'getOutboxDepth':
      return engine.getOutboxDepth()
    case 'applyWhere':
      return engine.applyWhere({ table: 'todos', op: 'update', filters: [], columns: { owner_id: 'user-a' } })
    case 'getCheckpoint':
      return engine.getCheckpoint()
    case 'rejections':
      return engine.rejections()
    case 'overwrites':
      return engine.overwrites()
    default:
      engine.dispose?.()

      return Promise.resolve()
  }
}

const methodOf = (name: string): string => {
  switch (name) {
    case 'apply':
      return 'apply'
    case 'query':
      return 'query'
    case 'setBucket':
      return 'set_bucket'
    case 'setRemoteAccessToken':
      return 'set_access_token'
    case 'pullOnce':
      return 'pull_once'
    case 'pushOnce':
      return 'push_once'
    case 'sync':
      return 'sync'
    case 'reset':
      return 'reset'
    case 'seedCheckpoint':
      return 'seed_checkpoint'
    case 'getOutboxDepth':
      return 'outbox_depth'
    case 'applyWhere':
      return 'apply_where'
    case 'getCheckpoint':
      return 'checkpoint'
    case 'rejections':
      return 'rejections'
    case 'overwrites':
      return 'overwrites'
    case 'fire':
      return 'fire'
    default:
      return 'dispose'
  }
}

describe('call lanes: generated sequences', () => {
  test('any interleaving of calls reaches the addon in lane order and closes once after the last answer', async () => {
    const operation = fc.constantFrom(
      'apply',
      'query',
      'setBucket',
      'setRemoteAccessToken',
      'pullOnce',
      'pushOnce',
      'sync',
      'reset',
      'seedCheckpoint',
      'getOutboxDepth',
      'applyWhere',
      'getCheckpoint',
      'rejections',
      'overwrites',
      'fire',
    )
    const sequence = fc.array(operation, { minLength: 1, maxLength: 12 })

    await fc.assert(
      fc.asyncProperty(sequence, fc.boolean(), fc.array(fc.boolean(), { minLength: 1, maxLength: 24 }), fc.array(fc.boolean(), { minLength: 1, maxLength: 16 }), fc.array(fc.nat({ max: 8 }), { minLength: 1, maxLength: 16 }), fc.boolean(), async (names, withToken, answers, settleBetween, heldIndex, withPoll) => {
        const fake = holdAddon()
        const timers = new Map<number, () => void>()
        let nextTimer = 0
        const engine = createRustEngine({
          addon: fake.addon,
          databasePath: null,
          remote: idleRemote,
          config: ownerConfig(),
          clientId: '00000000-0000-4000-8000-000000000001',
          now: () => NOW,
          uuid: () => '00000000-0000-4000-8000-000000000002',
          logger: noopLogger,
          deps: {
            pollIntervalMs: withPoll ? 1_000 : 0,
            setTimer: (callback) => {
              nextTimer += 1
              timers.set(nextTimer, callback)

              return nextTimer
            },
            clearTimer: (handle) => {
              timers.delete(handle as number)
            },
          },
          accessToken: withToken ? 'token-a' : undefined,
        })
        const issued: TIssuedCall[] = []
        const pending: Array<{ done: boolean; waitsForAddon: boolean }> = []
        const returned: Array<{ done: boolean }> = []

        opened.push(engine)
        await settle()

        if (withToken) {
          expect(fake.arrivals[0]?.method).toBe('set_access_token')
        }
        const openCheckpoint: TIssuedCall = { method: 'checkpoint', lane: 'local', settled: true, loop: false }

        issued.push(openCheckpoint)

        if (withToken) {
          issued.unshift({ method: 'set_access_token', lane: 'local', settled: true, loop: false })
        }
        const play: string[] = names
        const withDispose = play.includes('dispose') ? play : [...play, 'dispose']
        let disposed = false
        const markSettled = (): void => {
          const started = issued.length - pending.length

          for (let index = 0; index < pending.length; index += 1) {
            const call = issued[started + index]
            const job = pending[index]

            if (call === undefined || job === undefined || call.settled || !job.done || job.waitsForAddon) {
              continue
            }
            call.settled = true
          }
        }
        const noteLoopSync = (): void => {
          const arrived = fake.arrivals.filter((arrival) => arrival.method === 'sync').length
          let known = issued.filter((call) => call.method === 'sync').length

          while (known < arrived) {
            issued.push({ method: 'sync', lane: 'network', settled: false, loop: true })
            pending.push({ done: false, waitsForAddon: true })
            known += 1
          }
        }
        const assertArrivals = (): void => {
          noteLoopSync()

          for (let index = 0; index < issued.length; index += 1) {
            const call = issued[index]!
            const reached = fake.arrivals.filter((arrival) => arrival.method === call.method).length
            const earlierSame = issued.slice(0, index).filter((entry) => entry.method === call.method).length

            if (call === openCheckpoint || (withToken && call.method === 'set_access_token' && index === 0)) {
              continue
            }
            expect(reached > earlierSame).toBe(predecessorsSettled(issued, index))
          }
          const networkHeld = fake.held.filter((entry) => entry.method === 'sync' || entry.method === 'pull_once' || entry.method === 'push_once')

          expect(networkHeld.length).toBeLessThanOrEqual(1)
        }

        let step = 0

        for (const name of withDispose) {
          if (disposed) {
            break
          }
          if (name === 'fire') {
            const due = [...timers.values()]

            timers.clear()

            for (const callback of due) {
              callback()
            }
            await settle()

            if (due.length > 0 && !issued.some((call) => call.loop && !call.settled)) {
              issued.push({ method: 'sync', lane: 'network', settled: false, loop: true })
              pending.push({ done: false, waitsForAddon: true })
            }
            noteLoopSync()
            markSettled()
            assertArrivals()
            continue
          }
          if (name === 'dispose') {
            engine.dispose?.()
            disposed = true
            await settle()

            if (fake.held.length > 0) {
              expect(fake.closes()).toBe(0)
            }
            continue
          }
          const method = methodOf(name)
          const job = { done: false, waitsForAddon: true }

          issued.push({ method, lane: laneOf(method), settled: false, loop: false })
          pending.push(job)
          returned.push(job)
          void issueNamed(engine, name).then(
            () => {
              job.done = true
            },
            () => {
              job.done = true
              job.waitsForAddon = false
            },
          )
          const shouldSettle = settleBetween[step % settleBetween.length] ?? true

          step += 1
          await Promise.resolve()
          await Promise.resolve()
          noteLoopSync()

          if (shouldSettle) {
            await settle()
            noteLoopSync()
            markSettled()
            assertArrivals()
          }

          if (fake.held.length > 0 && (answers[step % answers.length] ?? true)) {
            const pick = (heldIndex[step % heldIndex.length] ?? 0) % fake.held.length
            const next = fake.held.splice(pick, 1)[0]!
            const ok = next.method === 'set_bucket' ? true : (answers[(fake.answered() + 2) % answers.length] ?? true)

            next.answer(ok)
            const waiting = issued.find((call) => !call.settled && call.method === next.method)

            if (waiting !== undefined) {
              waiting.settled = true
            }
            await settle()
            noteLoopSync()
            markSettled()
            assertArrivals()
          } else {
            noteLoopSync()
          }
        }
        await settle()
        noteLoopSync()
        markSettled()
        assertArrivals()

        while (fake.held.length > 0) {
          const next = fake.held.shift()!

          next.answer(true)
          const waiting = issued.find((call) => !call.settled && call.method === next.method)

          if (waiting !== undefined) {
            waiting.settled = true
          }
          await settle()
          noteLoopSync()
          markSettled()
          assertArrivals()

          if (fake.held.length > 0) {
            expect(fake.closes()).toBe(0)
          }
        }
        if (!disposed) {
          engine.dispose?.()
        }
        await settle()
        expect(returned.every((job) => job.done)).toBe(true)
        expect(fake.closes()).toBe(1)
      }),
      {
        seed: 17,
        numRuns: 200,
        examples: [
          [['sync', 'sync', 'query', 'dispose'], false, [false, true], [true], [0], false],
          [['setBucket', 'pullOnce', 'dispose'], false, [false, true], [true], [0], false],
          [['query', 'reset', 'pullOnce', 'dispose'], true, [true, false], [true], [0], false],
          [['pullOnce', 'apply', 'dispose'], false, [false, true], [true], [0], false],
          [['pullOnce', 'sync', 'dispose'], false, [false, true], [false, true], [1], false],
          [['pullOnce', 'query', 'apply', 'setBucket', 'setRemoteAccessToken', 'dispose'], false, [false, false], [false, true], [0], false],
          [['fire', 'sync', 'dispose'], false, [false, true], [true], [0], true],
          [['pullOnce', 'query', 'applyWhere', 'getCheckpoint', 'getOutboxDepth', 'rejections', 'overwrites', 'dispose'], false, [true, false, true, true, true, true, true, true], [true], [1], false],
        ],
      },
    )
  }, { timeout: 60_000 })

  test('any sequence of bucket changes keeps the engine and the mirror in step, and a refusal is re-thrown once', async () => {
    const step = fc.constantFrom('accept', 'refuse', 'query', 'pullOnce', 'pushOnce', 'sync', 'getOutboxDepth', 'reset', 'pause')
    const drainMicrotasks = async (): Promise<void> => {
      for (let turn = 0; turn < 8; turn += 1) {
        await Promise.resolve()
      }
    }

    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 12 }), fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 1, maxLength: 24 }), async (steps, pauses) => {
        const arrivals: Array<{ method: string; bucket: string }> = []
        let bucket = 'user-a'
        let pause = 0
        let networkLive = 0
        let networkPeak = 0
        const KizunaSyncEngine = function KizunaSyncEngine(this: INapiEngine): void {
          this.call = async (method: string, paramsJson: string): Promise<string> => {
            if (method === 'checkpoint') {
              return JSON.stringify({ ok: true, value: valueOf(method) })
            }
            arrivals.push({ method, bucket })

            if (method === 'sync' || method === 'pull_once' || method === 'push_once') {
              networkLive += 1
              networkPeak = Math.max(networkPeak, networkLive)
            }
            const wait = pauses[pause++ % pauses.length] ?? 0

            for (let turn = 0; turn < wait; turn += 1) {
              await Promise.resolve()
            }
            const params = JSON.parse(paramsJson) as { params?: Record<string, unknown> }

            try {
              if (method === 'set_bucket') {
                const next = params.params ?? {}

                if ('team_id' in next) {
                  return BUCKET_UNSET_FAILURE
                }
                if (typeof next.owner_id === 'string') {
                  bucket = next.owner_id
                }
              }
              return JSON.stringify({ ok: true, value: valueOf(method) })
            } finally {
              if (method === 'sync' || method === 'pull_once' || method === 'push_once') {
                networkLive -= 1
              }
            }
          }
          this.close = () => undefined
        } as unknown as INapiAddon['KizunaSyncEngine']
        const config = ownerConfig()
        const engine = engineOver({ ping: () => 'pong', KizunaSyncEngine }, config)
        const owners = ['user-a', 'user-b', 'user-c']

        type TIssued = {
          method: string
          lane: TLaneName
          bucketBefore: string
          refused: boolean
          acceptedValue: string | null
          pending: Promise<unknown> | null
        }
        const issued: TIssued[] = []
        let accepted = 'user-a'
        let owner = 0
        const play = steps.includes('refuse') && steps.includes('accept') ? steps : ['refuse', 'accept', ...steps]
        const refusedInARow = play.some((name, index) => name === 'refuse' && play[index + 1] === 'refuse')
        const sequence = refusedInARow ? play : [...play, 'refuse', 'refuse', 'query', 'query']

        for (const name of sequence) {
          if (name === 'pause') {
            await drainMicrotasks()
            continue
          }
          if (name === 'accept') {
            owner = (owner + 1) % owners.length
            const next = owners[owner]!

            engine.setBucket({ owner_id: next })
            issued.push({ method: 'set_bucket', lane: 'local', bucketBefore: accepted, refused: false, acceptedValue: next, pending: null })
            accepted = next
            continue
          }
          if (name === 'refuse') {
            engine.setBucket({ team_id: 't1' })
            issued.push({ method: 'set_bucket', lane: 'local', bucketBefore: accepted, refused: true, acceptedValue: null, pending: null })
            continue
          }
          const method = name === 'query' ? 'query' : name === 'pullOnce' ? 'pull_once' : name === 'pushOnce' ? 'push_once' : name === 'sync' ? 'sync' : name === 'reset' ? 'reset' : 'outbox_depth'
          const pending =
            name === 'query'
              ? engine.query('todos', EMPTY_QUERY_PLAN)
              : name === 'pullOnce'
                ? engine.pullOnce()
                : name === 'pushOnce'
                  ? engine.pushOnce()
                  : name === 'sync'
                    ? engine.sync()
                    : name === 'reset'
                      ? engine.reset()
                      : engine.getOutboxDepth()

          issued.push({
            method,
            lane: laneOf(method),
            bucketBefore: accepted,
            refused: false,
            acceptedValue: null,
            pending: pending.then(
              () => null,
              (error: unknown) => error,
            ),
          })
        }
        await drainMicrotasks()
        await settle()
        await drainMicrotasks()
        const outcomes = await Promise.all(issued.map((call) => call.pending ?? Promise.resolve(null)))
        let pendingRefusal = false

        for (let index = 0; index < issued.length; index += 1) {
          const call = issued[index]!
          const outcome = outcomes[index]
          const refusedHere = outcome instanceof TEngineError && outcome.code === EEngineErrorCode.BUCKET_UNSET

          if (call.method === 'set_bucket') {
            if (call.refused) {
              pendingRefusal = true
            }
            continue
          }
          if (pendingRefusal) {
            expect(refusedHere).toBe(true)
            pendingRefusal = false
            continue
          }
          expect(refusedHere).toBe(false)
          expect(outcome).toBeNull()
        }
        const reached = (call: TIssued, index: number): boolean => call.method === 'set_bucket' || outcomes[index] === null
        const localArrivals = arrivals.filter((arrival) => laneOf(arrival.method) === 'local').map((arrival) => arrival.method)
        const networkArrivals = arrivals.filter((arrival) => laneOf(arrival.method) === 'network').map((arrival) => arrival.method)
        const localIssued = issued.filter((call, index) => call.lane === 'local' && reached(call, index)).map((call) => call.method)
        const networkIssued = issued.filter((call, index) => call.lane === 'network' && reached(call, index)).map((call) => call.method)

        expect(localArrivals).toEqual(localIssued)
        expect(networkArrivals).toEqual(networkIssued)
        const matched = issued.map(() => false)

        for (const arrival of arrivals) {
          const index = issued.findIndex((call, at) => !matched[at] && call.method === arrival.method && reached(call, at))

          expect(index).toBeGreaterThanOrEqual(0)
          matched[index] = true
          const call = issued[index]!
          const later = issued.slice(index + 1).flatMap((entry) => (entry.acceptedValue === null ? [] : [entry.acceptedValue]))

          if (call.lane === 'local') {
            expect(arrival.bucket).toBe(call.bucketBefore)
          } else if (call.lane === 'network') {
            expect([call.bucketBefore, ...later]).toContain(arrival.bucket)
          }
        }
        expect(networkPeak).toBeLessThanOrEqual(1)
        expect(bucket).toBe(accepted)
        expect(config.tables.todos?.bucketParams).toEqual({ owner_id: accepted })
        expect(arrivals.filter((arrival) => arrival.method === 'set_bucket')).toHaveLength(issued.filter((call) => call.method === 'set_bucket').length)
      }),
      {
        seed: 18,
        numRuns: 300,
        examples: [[['refuse', 'accept', 'query'], [0]], [['refuse', 'refuse', 'query', 'query'], [1]], [['refuse', 'accept', 'query', 'sync', 'sync'], [4]]],
      },
    )
  })
})

describe('setBucket mirrors the kernel rule', () => {
  test('the value reaches every table bucketed on the key, and no other table', async () => {
    const config: TEngineConfig = {
      tables: {
        todos: { bucketColumn: 'owner_id', bucketParams: { owner_id: '' } },
        notes: { bucketColumn: 'owner_id' },
        boards: { bucketColumn: 'team_id', bucketParams: { team_id: '' } },
        tags: { bucketColumn: '' },
      },
      schemaVersion: 1,
    }
    const fake = laneAddon()
    const engine = engineOver(fake.addon, config)

    engine.setBucket({ owner_id: 'user-b' })
    await within(engine.query('todos', EMPTY_QUERY_PLAN))

    expect(config.tables.todos?.bucketParams).toEqual({ owner_id: 'user-b' })
    expect(config.tables.notes?.bucketParams).toEqual({ owner_id: 'user-b' })
    expect(config.tables.boards?.bucketParams).toEqual({ team_id: '' })
    expect(config.tables.tags?.bucketParams).toBeUndefined()
    expect(fake.arrivals[0]).toEqual({
      method: 'set_bucket',
      params: { params: { owner_id: 'user-b' }, now: NOW, now_ms: Date.parse(NOW) },
    })
  })
})

describe.skipIf(addon === null)('bucket mirror against the kernel', () => {
  test('the host config and the kernel route setBucket to the same tables', async () => {
    const columns = ['a', 'b', 'c'] as const

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            column: fc.constantFrom(...columns),
            extra: fc.array(fc.constantFrom(...columns), { maxLength: 2 }),
          }),
          { minLength: 1, maxLength: 4 },
        ),
        fc.array(
          fc.record({
            keys: fc.array(fc.constantFrom('a', 'b', 'c', 'd'), { maxLength: 3 }),
            value: fc.oneof(fc.string({ minLength: 1, maxLength: 4 }), fc.integer(), fc.boolean()),
          }),
          { minLength: 1, maxLength: 5 },
        ),
        async (tables, calls) => {
          const config: TEngineConfig = { tables: {}, schemaVersion: 1 }
          const pulls: Array<{ table: string; params: Record<string, boolean | number | string> }> = []

          tables.forEach((table, index) => {
            if (index === 0 && table.extra.length === 0) {
              config.tables[`t${index}`] = { bucketColumn: table.column }

              return
            }
            const params: Record<string, boolean | number | string> = { [table.column]: `v${index}` }

            for (const extra of table.extra) {
              params[extra] = `e${index}`
            }
            config.tables[`t${index}`] = { bucketColumn: table.column, bucketParams: params }
          })
          const remote: IProtocolRemote = {
            pull: async (request) => {
              pulls.push(...request.buckets)

              return EMPTY_PULL
            },
            push: async () => ({ verdicts: [] }),
          }

          if (addon === null) {
            return
          }
          const engine = createRustEngine({
            addon,
            databasePath: null,
            remote,
            config,
            clientId: '00000000-0000-4000-8000-000000000001',
            now: () => NOW,
            uuid: () => '00000000-0000-4000-8000-000000000002',
            logger: noopLogger,
            deps: { pollIntervalMs: 0 },
          })

          opened.push(engine)

          for (const call of calls) {
            const params: Record<string, boolean | number | string> = {}

            for (const key of call.keys) {
              params[key] = call.value
            }
            const before = JSON.stringify(config.tables)

            engine.setBucket(params)
            const outcome = await engine.query('t0', EMPTY_QUERY_PLAN).then(
              () => null,
              (error: unknown) => error,
            )
            const unknown = call.keys.includes('d') || call.keys.some((key) => !Object.values(config.tables).some((table) => table?.bucketColumn === key))

            if (unknown) {
              expect(outcome).toBeInstanceOf(TEngineError)
              expect(JSON.stringify(config.tables)).toBe(before)
            }
          }
          const unset = Object.values(config.tables).some((table) => table.bucketParams === undefined)
          const pulled = await engine.pullOnce().then(
            () => null,
            (error: unknown) => error,
          )

          if (unset) {
            expect(pulled).toBeInstanceOf(TEngineError)
          } else {
            expect(pulled).toBeNull()
            expect(pulls).toHaveLength(Object.keys(config.tables).length)

            for (const bucket of pulls) {
              const table = config.tables[bucket.table]

              expect(table).toBeDefined()
              expect(bucket.params).toEqual(table?.bucketParams ?? {})
            }
          }
        },
      ),
      {
        seed: 19,
        numRuns: 60,
        examples: [
          [
            [
              { column: 'a', extra: [] },
              { column: 'b', extra: ['a'] },
            ],
            [{ keys: ['a'], value: 'z' }],
          ],
        ],
      },
    )
  })
})
