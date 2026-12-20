/// <reference types="bun" />
/**
 * The sync-status session owns the snapshot + verdict + health protocol the
 * React hook and the Vue composable are adapters over. Under test: which
 * verdicts reach `lastError`, that the automatic loop's own failures do not,
 * and the syncNow ordering that keeps a verdict emitted DURING a sync instead
 * of wiping it.
 */
// MARK: - createSyncStatusSession

import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { createSyncStatusSession, type ISyncStatusSessionOptions, type ISyncStatusState } from './sync-status'
import { defineConfig } from '../config/config'
import { IDLE_HEALTH } from '../fakes/health-client'
import { createManualTimers } from '../fakes/manual-timers'
import { MEMORY_STORE } from '../fakes/memory-store'
import { createRecordingRemote, EMPTY_PULL } from '../fakes/remotes'
import { createKizunaSync } from '../query/kizunasync'
import { ESyncPhase, type ISyncHealth } from '../host/sync-health'
import { EConflictMode, EEngineEventType, ERejectReason, INITIAL_CHECKPOINT_STATE, type TCheckpointState, type TEngineEvent } from '../wire/types'

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

const CHECKPOINT: TCheckpointState = { ...INITIAL_CHECKPOINT_STATE, softBlocked: true }

interface IFakeClient {
  client: ISyncStatusSessionOptions['client']
  emit: (event: TEngineEvent) => void
  publish: (health: ISyncHealth) => void
  eventHandlers: () => number
  healthListeners: () => number
  syncCalls: () => number
  refreshCalls: () => number
}

const makeClient = (sync: () => Promise<void> = () => Promise.resolve()): IFakeClient => {
  const eventHandlers = new Set<(event: TEngineEvent) => void>()
  const healthListeners = new Set<(health: ISyncHealth) => void>()
  let syncCalls = 0
  let refreshCalls = 0

  return {
    client: {
      on: (handler) => {
        eventHandlers.add(handler)

        return () => eventHandlers.delete(handler)
      },
      sync: () => {
        syncCalls += 1

        return sync()
      },
      getSyncHealth: () => IDLE_HEALTH,
      onSyncHealth: (listener) => {
        healthListeners.add(listener)

        return () => healthListeners.delete(listener)
      },
      getOutboxDepth: () => {
        refreshCalls += 1

        return Promise.resolve(3)
      },
      getCheckpoint: () => Promise.resolve(CHECKPOINT),
    },
    emit: (event) => eventHandlers.forEach((handler) => handler(event)),
    publish: (health) => healthListeners.forEach((listener) => listener(health)),
    eventHandlers: () => eventHandlers.size,
    healthListeners: () => healthListeners.size,
    syncCalls: () => syncCalls,
    refreshCalls: () => refreshCalls,
  }
}

const record = (): { seen: ISyncStatusState[]; onChange: (state: ISyncStatusState) => void } => {
  const seen: ISyncStatusState[] = []

  return { seen, onChange: (state) => seen.push(state) }
}

const REJECTED: TEngineEvent = { type: EEngineEventType.MUTATION_REJECTED, mutationId: 'm1', reason: ERejectReason.RLS_DENIED }
const ABORTED: TEngineEvent = { type: EEngineEventType.BATCH_ABORTED, offenderMutationId: 'm1', reason: ERejectReason.PRECONDITION }
const DEAD: TEngineEvent = { type: EEngineEventType.DEAD_LETTER, mutationId: 'm1', reason: 'PERMANENT_TRANSPORT' }
const EXPIRED: TEngineEvent = { type: EEngineEventType.CHECKPOINT_EXPIRED }
const BLOCKED: TEngineEvent = { type: EEngineEventType.RESET_REQUIRED }
const OVERWRITTEN: TEngineEvent = {
  type: EEngineEventType.COLUMN_OVERWRITTEN,
  table: 'todos',
  pk: 'p1',
  column: 'title',
  loserValue: 'works on a plane',
  winnerMutationId: 'm2',
  conflictMode: EConflictMode.hlc,
}
const LOCAL: TEngineEvent = { type: EEngineEventType.LOCAL_CHANGED }
const QUEUE: TEngineEvent = { type: EEngineEventType.QUEUE_DEPTH, depth: 1 }

describe('createSyncStatusSession verdicts', () => {
  test("the automatic loop's own failure stays in health and out of lastError", async () => {
    const fake = makeClient()
    const { seen, onChange } = record()
    const session = createSyncStatusSession({ client: fake.client, onChange })

    fake.publish({
      ...IDLE_HEALTH,
      phase: ESyncPhase.backoff,
      consecutiveFailures: 2,
      lastError: { code: 'AUTH_SESSION_TIMEOUT', message: 'the session timed out', at: 20_000 },
    })
    expect(seen.at(-1)?.health.lastError?.code).toBe('AUTH_SESSION_TIMEOUT')
    expect(seen.at(-1)?.lastError).toBeNull()
    session.dispose()
  })
})

describe('createSyncStatusSession refresh gating', () => {
  test('a queue or sync event re-reads the outbox depth and checkpoint', async () => {
    const fake = makeClient()
    const { onChange } = record()
    const session = createSyncStatusSession({ client: fake.client, onChange })

    await flush()
    const beforeRefreshCalls = fake.refreshCalls()

    for (const event of [QUEUE, LOCAL, REJECTED, ABORTED, DEAD, EXPIRED, BLOCKED]) {
      fake.emit(event)
      await flush()
    }
    expect(fake.refreshCalls()).toBe(beforeRefreshCalls + 7)
    session.dispose()
  })

  test('COLUMN_OVERWRITTEN alone re-reads nothing', async () => {
    const fake = makeClient()
    const { onChange } = record()
    const session = createSyncStatusSession({ client: fake.client, onChange })

    await flush()
    const beforeRefreshCalls = fake.refreshCalls()

    fake.emit(OVERWRITTEN)
    await flush()
    expect(fake.refreshCalls()).toBe(beforeRefreshCalls)
    session.dispose()
  })

  test('a new lastSuccessAt re-reads without an engine event, and the same one does not', async () => {
    const fake = makeClient()
    const { onChange } = record()
    const session = createSyncStatusSession({ client: fake.client, onChange })

    await flush()
    const beforeRefreshCalls = fake.refreshCalls()

    fake.publish({ ...IDLE_HEALTH, lastSuccessAt: 20_000 })
    await flush()
    expect(fake.refreshCalls()).toBe(beforeRefreshCalls + 1)

    fake.publish({ ...IDLE_HEALTH, lastSuccessAt: 20_000, nextAttemptAt: 35_000 })
    await flush()
    expect(fake.refreshCalls()).toBe(beforeRefreshCalls + 1)
    session.dispose()
  })
})

// MARK: - A pull that changes no row

describe('createSyncStatusSession over a client', () => {
  // The client reads its store off the loop, so a re-read settles some turns after the sync that caused it.
  const settle = async (isSettled: () => boolean): Promise<void> => {
    for (let turn = 0; turn < 200 && !isSettled(); turn += 1) {
      await flush()
    }
  }

  test('an empty pull that advances the cursor reaches checkpoint.cursor', async () => {
    let cursor = '7'
    let tick = 0
    const events: TEngineEvent['type'][] = []
    const timers = createManualTimers()
    const remote = createRecordingRemote(undefined, async () => ({ ...EMPTY_PULL, cursor }))
    const client = createKizunaSync(MEMORY_STORE, remote, defineConfig({ tables: { todos: { sync: 'read-write' } } }), {
      now: () => new Date((tick += 1)).toISOString(),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    })
    const { onChange } = record()
    const session = createSyncStatusSession({ client, onChange })

    await client.sync()
    await settle(() => session.getState().checkpoint.cursor === '7')
    expect(session.getState().checkpoint.cursor).toBe('7')

    client.on((event) => events.push(event.type))
    cursor = '8'
    await client.sync()
    await settle(() => session.getState().checkpoint.cursor === '8')
    expect(session.getState().checkpoint.cursor).toBe('8')
    expect(events).toEqual([])
    session.dispose()
    client.dispose()
  })
})

describe('createSyncStatusSession snapshot', () => {
  test('getState seeds a reader with the defaults plus the reported health', () => {
    const fake = makeClient()
    const { seen, onChange } = record()
    const session = createSyncStatusSession({ client: fake.client, onChange })

    expect(session.getState()).toEqual({
      outboxDepth: 0,
      checkpoint: INITIAL_CHECKPOINT_STATE,
      isSyncing: false,
      lastError: null,
      health: IDLE_HEALTH,
    })
    expect(seen).toEqual([])
    session.dispose()
  })

  test('getState follows every change the reader was notified of', async () => {
    const fake = makeClient()
    const { seen, onChange } = record()
    const session = createSyncStatusSession({ client: fake.client, onChange })

    await flush()
    expect(session.getState()).toEqual(seen.at(-1) as ISyncStatusState)
    expect(session.getState().outboxDepth).toBe(3)
    session.dispose()
  })

  test('the first read commits the outbox depth and the checkpoint', async () => {
    const fake = makeClient()
    const { seen, onChange } = record()
    const session = createSyncStatusSession({ client: fake.client, onChange })

    await flush()
    expect(seen.at(-1)?.outboxDepth).toBe(3)
    expect(seen.at(-1)?.checkpoint.softBlocked).toBe(true)
    session.dispose()
  })

  test('a failed read is reported in lastError', async () => {
    const fake = makeClient()
    const client: ISyncStatusSessionOptions['client'] = {
      ...fake.client,
      getOutboxDepth: () => Promise.reject(new Error('local store is closed')),
    }
    const { seen, onChange } = record()
    const session = createSyncStatusSession({ client, onChange })

    await flush()
    expect(seen.at(-1)?.lastError?.message).toBe('local store is closed')
    session.dispose()
  })
})

describe('createSyncStatusSession syncNow', () => {
  test('lastError is cleared and isSyncing raised before sync() is called', async () => {
    let atCall: ISyncStatusState | undefined
    const { seen, onChange } = record()
    const fake = makeClient(() => {
      atCall = seen.at(-1)

      return Promise.resolve()
    })
    const session = createSyncStatusSession({ client: fake.client, onChange })

    fake.emit(REJECTED)
    await flush()
    expect(seen.at(-1)?.lastError).not.toBeNull()

    await session.syncNow()
    expect(atCall?.lastError).toBeNull()
    expect(atCall?.isSyncing).toBe(true)
    expect(seen.at(-1)?.isSyncing).toBe(false)
    session.dispose()
  })

  test('a rejected sync lands in lastError and settles the promise', async () => {
    const fake = makeClient(() => Promise.reject(new Error('transport is down')))
    const { seen, onChange } = record()
    const session = createSyncStatusSession({ client: fake.client, onChange })

    await session.syncNow()
    expect(fake.syncCalls()).toBe(1)
    expect(seen.at(-1)?.lastError?.message).toBe('transport is down')
    expect(seen.at(-1)?.isSyncing).toBe(false)
    session.dispose()
  })

  test('a verdict emitted during the sync survives it', async () => {
    const fake = makeClient(async () => {
      fake.emit(DEAD)
    })
    const { seen, onChange } = record()
    const session = createSyncStatusSession({ client: fake.client, onChange })

    await session.syncNow()
    await flush()
    expect(seen.at(-1)?.lastError?.message).toContain('Sync gave up')
    session.dispose()
  })
})

describe('createSyncStatusSession lifecycle', () => {
  test('dispose drops both subscriptions', () => {
    const fake = makeClient()
    const { onChange } = record()
    const session = createSyncStatusSession({ client: fake.client, onChange })

    expect(fake.eventHandlers()).toBe(1)
    expect(fake.healthListeners()).toBe(1)

    session.dispose()
    expect(fake.eventHandlers()).toBe(0)
    expect(fake.healthListeners()).toBe(0)
  })
})

// MARK: - The latest failure since the last syncNow

type TStatusStep = { kind: 'emit'; event: TEngineEvent } | { kind: 'start' | 'resolve' | 'reject' }

const reasonArb = fc.constantFrom(...Object.values(ERejectReason))

const eventArb: fc.Arbitrary<TEngineEvent> = fc.oneof(
  fc.constantFrom(LOCAL, QUEUE, OVERWRITTEN, EXPIRED, BLOCKED),
  reasonArb.map((reason): TEngineEvent => ({ type: EEngineEventType.MUTATION_REJECTED, mutationId: 'm1', reason })),
  reasonArb.map((reason): TEngineEvent => ({ type: EEngineEventType.BATCH_ABORTED, offenderMutationId: 'm1', reason })),
  fc.string().map((reason): TEngineEvent => ({ type: EEngineEventType.DEAD_LETTER, mutationId: 'm1', reason })),
)

const statusStepArb: fc.Arbitrary<TStatusStep> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('emit' as const), event: eventArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constantFrom('start' as const, 'resolve' as const, 'reject' as const) }) },
)

/** The events an app is told about as errors; every other event leaves `lastError` alone. */
const ERROR_TITLES: Partial<Record<TEngineEvent['type'], string>> = {
  [EEngineEventType.MUTATION_REJECTED]: 'Write rejected',
  [EEngineEventType.BATCH_ABORTED]: 'Batch aborted',
  [EEngineEventType.DEAD_LETTER]: 'Sync gave up',
  [EEngineEventType.CHECKPOINT_EXPIRED]: 'Checkpoint expired',
  [EEngineEventType.RESET_REQUIRED]: 'Reset required',
}

describe('createSyncStatusSession failures', () => {
  test('lastError is the latest failure reported since the last syncNow started', async () => {
    const reached = { errorDuringSync: 0, quietAfterError: 0, secondStart: 0, empty: 0 }

    await fc.assert(
      fc.asyncProperty(fc.oneof({ weight: 1, arbitrary: fc.constant([] as TStatusStep[]) }, { weight: 19, arbitrary: fc.array(statusStepArb, { maxLength: 40 }) }), async (steps) => {
        const held: Array<{ resolve: () => void; reject: (cause: Error) => void }> = []
        const fake = makeClient(
          () =>
            new Promise<void>((resolve, reject) => {
              held.push({ resolve, reject })
            }),
        )
        const { seen, onChange } = record()
        const session = createSyncStatusSession({ client: fake.client, onChange })
        let failure: string | null = null
        let isAfterError = false

        reached.empty += steps.length === 0 ? 1 : 0

        for (const [index, step] of steps.entries()) {
          if (step.kind === 'emit') {
            const title = ERROR_TITLES[step.event.type]

            reached.errorDuringSync += title !== undefined && held.length > 0 ? 1 : 0
            reached.quietAfterError += title === undefined && isAfterError ? 1 : 0
            isAfterError = title !== undefined
            failure = title ?? failure
            fake.emit(step.event)
          } else if (step.kind === 'start') {
            reached.secondStart += held.length > 0 ? 1 : 0
            failure = null
            void session.syncNow()
          } else if (step.kind === 'resolve') {
            held.shift()?.resolve()
          } else if (held.length > 0) {
            failure = `sync ${index} failed`
            held.shift()!.reject(new Error(failure))
          }
          // A turn of the loop is enough for every continuation, and 40 steps of `flush` over 300 runs cost seconds.
          await new Promise((resolve) => setImmediate(resolve))

          const message = seen.at(-1)?.lastError?.message

          expect(message?.startsWith('sync ') === false ? message.split(':')[0] : (message ?? null)).toBe(failure)
        }
        session.dispose()
      }),
      { seed: 61009, numRuns: 300 },
    )
    expect(Math.min(...Object.values(reached))).toBeGreaterThanOrEqual(10)
  })
})
