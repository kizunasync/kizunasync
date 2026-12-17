/// <reference types="bun" />
/**
 * The attachment session owns the per-ref watch protocol the React hook and the
 * Vue composable are adapters over. Under test: the subscription swap, the
 * once-per-ref auto-fetch, and the guards that stop a continuation started for
 * one reference from committing onto the next one.
 */
// MARK: - createAttachmentSession

import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { createAttachmentSession } from './attachment-session'
import type { IAttachmentClient, TAttachmentStatus } from '../host/attachment-queue'
import { EAttachmentState } from '../wire/types'

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

interface IFakeQueue {
  attachments: IAttachmentClient
  watched: string[]
  downloads: string[]
  emit: (ref: string, status: TAttachmentStatus) => void
}

/**
 * `uris` seeds the local URI each reference reports; a `null` entry is a
 * reference whose bytes are not on this device, so the lazy download arms.
 * `downloadGates` and `retryGates` hold an operation open until the test
 * resolves it.
 */
const makeQueue = (
  uris: Map<string, string | null>,
  downloadGates: Map<string, Promise<void>> = new Map(),
  retryGates: Map<string, Promise<void>> = new Map(),
): IFakeQueue => {
  const watched: string[] = []
  const downloads: string[] = []
  const listeners = new Map<string, (status: TAttachmentStatus) => void>()

  const statusOf = (ref: string): TAttachmentStatus => ({
    state: EAttachmentState.synced,
    progress: 100,
    localUri: uris.get(ref) ?? null,
    error: null,
    permanent: false,
    attempts: 0,
  })

  const attachments: IAttachmentClient = {
    fromFile: () => Promise.reject(new Error('fromFile is not exercised here')),
    vacuum: () => Promise.resolve(),
    retry: async (ref) => {
      await retryGates.get(ref)
    },
    cancel: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    resolveDownload: async (ref) => {
      downloads.push(ref)
      await downloadGates.get(ref)
      const landed = `uri-${ref}`

      uris.set(ref, landed)

      return landed
    },
    getStatus: (ref) => Promise.resolve(statusOf(ref)),
    watch: (ref, callback) => {
      watched.push(ref)
      listeners.set(ref, callback)

      return () => {
        listeners.delete(ref)
      }
    },
  }

  return {
    attachments,
    watched,
    downloads,
    emit: (ref, status) => listeners.get(ref)?.(status),
  }
}

const localUris = (entries: Record<string, string | null>): Map<string, string | null> =>
  new Map(Object.entries(entries))

const record = (): { seen: (TAttachmentStatus | null)[]; onStatus: (status: TAttachmentStatus | null) => void } => {
  const seen: (TAttachmentStatus | null)[] = []

  return { seen, onStatus: (status) => seen.push(status) }
}

describe('createAttachmentSession', () => {
  test('setting a reference clears the previous status, reads once, and watches', async () => {
    const queue = makeQueue(localUris({ a: 'uri-a' }))
    const { seen, onStatus } = record()
    const session = createAttachmentSession({ attachments: queue.attachments, onStatus })

    session.setRef('a')
    await flush()
    expect(queue.watched).toEqual(['a'])
    expect(seen[0]).toBeNull()
    expect(seen.at(-1)?.localUri).toBe('uri-a')
    session.dispose()
  })

  test('a reference with no local uri auto-fetches its bytes exactly once', async () => {
    const queue = makeQueue(localUris({ a: null }))
    const { seen, onStatus } = record()
    const session = createAttachmentSession({ attachments: queue.attachments, onStatus })

    session.setRef('a')
    await flush()
    expect(queue.downloads).toEqual(['a'])
    expect(seen.at(-1)?.localUri).toBe('uri-a')

    session.refresh()
    await flush()
    expect(queue.downloads).toEqual(['a'])
    session.dispose()
  })

  test('a watch update reaches the reader', async () => {
    const queue = makeQueue(localUris({ a: 'uri-a' }))
    const { seen, onStatus } = record()
    const session = createAttachmentSession({ attachments: queue.attachments, onStatus })

    session.setRef('a')
    await flush()
    queue.emit('a', {
      state: EAttachmentState.downloading,
      progress: 42,
      localUri: 'uri-a',
      error: null,
      permanent: false,
      attempts: 0,
    })
    expect(seen.at(-1)?.progress).toBe(42)
    expect(seen.at(-1)?.state).toBe(EAttachmentState.downloading)
    session.dispose()
  })

  test('a retry that settles after the reference changed neither re-fetches it nor touches the new one', async () => {
    let openRetryA!: () => void
    const retryA = new Promise<void>((resolve) => {
      openRetryA = resolve
    })
    const queue = makeQueue(localUris({ a: 'uri-a', b: 'uri-b' }), new Map(), new Map([['a', retryA]]))
    const { seen, onStatus } = record()
    const session = createAttachmentSession({ attachments: queue.attachments, onStatus })

    session.setRef('a')
    await flush()
    session.retry()

    session.setRef('b')
    await flush()
    expect(seen.at(-1)?.localUri).toBe('uri-b')
    const committed = seen.length

    openRetryA()
    await flush()
    expect(queue.downloads).toEqual([])
    expect(seen.length).toBe(committed)
    expect(seen.at(-1)?.localUri).toBe('uri-b')
    session.dispose()
  })

  test('retry forgives the budget and re-arms the auto-fetch for the same reference', async () => {
    const uris = localUris({ a: null })
    const queue = makeQueue(uris)
    const { onStatus } = record()
    const session = createAttachmentSession({ attachments: queue.attachments, onStatus })

    session.setRef('a')
    await flush()
    expect(queue.downloads).toEqual(['a'])

    uris.set('a', null)
    session.retry()
    await flush()
    expect(queue.downloads).toEqual(['a', 'a'])
    session.dispose()
  })

  test('cancel and remove re-read the reference they were called for', async () => {
    const queue = makeQueue(localUris({ a: 'uri-a' }))
    const { seen, onStatus } = record()
    const session = createAttachmentSession({ attachments: queue.attachments, onStatus })

    session.setRef('a')
    await flush()
    const afterSetRef = seen.length

    session.cancel()
    await flush()
    session.remove()
    await flush()
    expect(seen.length).toBe(afterSetRef + 2)
    session.dispose()
  })
})

// MARK: - Settlements in any order

type TSessionRef = 'a' | 'b' | 'c'

type TSessionCall =
  | { kind: 'setRef'; ref: TSessionRef | null | undefined }
  | { kind: 'emit'; watched: number; hasBytes: boolean }
  | { kind: 'refresh' | 'prefetch' | 'retry' | 'cancel' | 'remove' | 'dispose' | 'settle' }

const sessionRefArb = fc.constantFrom<TSessionRef>('a', 'b', 'c')

const sessionCallArb: fc.Arbitrary<TSessionCall> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('setRef' as const), ref: fc.oneof({ weight: 4, arbitrary: sessionRefArb }, { weight: 1, arbitrary: fc.constantFrom(null, undefined) }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('emit' as const), watched: fc.nat(), hasBytes: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constantFrom('refresh' as const, 'prefetch' as const, 'retry' as const, 'cancel' as const, 'remove' as const) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('settle' as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('dispose' as const) }) },
)

const sessionCallsArb: fc.Arbitrary<TSessionCall[]> = fc.oneof(
  { weight: 9, arbitrary: fc.array(sessionCallArb, { minLength: 1, maxLength: 20 }) },
  // A download of `a` is in flight when the component moves to `b`.
  { weight: 1, arbitrary: fc.array(sessionCallArb, { maxLength: 16 }).map((rest): TSessionCall[] => [{ kind: 'setRef', ref: 'a' }, { kind: 'prefetch' }, { kind: 'setRef', ref: 'b' }, ...rest]) },
)

/** Lets every continuation of a settled queue call run. */
const settleTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** The reference rides in `error`, so a status names it with and without local bytes. */
const taggedStatus = (ref: string, hasBytes: boolean): TAttachmentStatus => ({
  state: EAttachmentState.synced,
  progress: 100,
  localUri: hasBytes ? `uri-${ref}` : null,
  error: ref,
  permanent: false,
  attempts: 0,
})

type TScheduledQueue = {
  attachments: IAttachmentClient
  emit: (watched: number, hasBytes: boolean) => void

  /** How many downloads of `a` have settled while another reference was current. */
  lateDownloads: () => number
}

const scheduledQueue = (scheduler: fc.Scheduler, plan: { rejections: boolean[]; bytes: boolean[] }, currentRef: () => string | null): TScheduledQueue => {
  const listeners: Array<{ ref: string; callback: (status: TAttachmentStatus) => void }> = []
  let promises = 0
  let reads = 0
  let late = 0
  const answer = <T>(ref: string, value: T): Promise<T> => {
    const isRejected = plan.rejections[promises++ % Math.max(plan.rejections.length, 1)] ?? false

    return scheduler.schedule(Promise.resolve(), ref).then(() => {
      if (isRejected) {
        throw new Error(ref)
      }
      return value
    })
  }

  return {
    attachments: {
      fromFile: () => Promise.reject(new Error('unused')),
      vacuum: () => Promise.resolve(),
      getStatus: (ref) => answer(ref, taggedStatus(ref, plan.bytes[reads++ % Math.max(plan.bytes.length, 1)] ?? true)),
      resolveDownload: (ref) =>
        answer(ref, `uri-${ref}`).finally(() => {
          late += ref === 'a' && currentRef() === 'b' ? 1 : 0
        }),
      retry: (ref) => answer(ref, undefined),
      cancel: (ref) => answer(ref, undefined),
      remove: (ref) => answer(ref, undefined),
      watch: (ref, callback) => {
        listeners.push({ ref, callback })

        return () => undefined
      },
    },
    emit: (watched, hasBytes) => {
      const listener = listeners[watched % Math.max(listeners.length, 1)]

      listener?.callback(taggedStatus(listener.ref, hasBytes))
    },
    lateDownloads: () => late,
  }
}

describe('the status an attachment session shows', () => {
  test('every status shown belongs to the reference that is current when it is shown', async () => {
    let lateDownloads = 0

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        sessionCallsArb,
        fc.record({ rejections: fc.oneof(fc.constant([] as boolean[]), fc.array(fc.boolean(), { minLength: 1, maxLength: 6 })), bytes: fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }) }),
        async (scheduler, calls, plan) => {
          let current: string | null = null
          let isDisposed = false
          let last: string | null | undefined = null
          const strays: string[] = []
          const queue = scheduledQueue(scheduler, plan, () => current)
          const session = createAttachmentSession({
            attachments: queue.attachments,
            onStatus: (status) => {
              last = status?.error ?? null

              if (isDisposed || (status !== null && status.error !== current)) {
                strays.push(`status of ${last} while ${current}`)
              }
            },
            onError: (cause) => {
              if (isDisposed || (cause as Error).message !== current) {
                strays.push(`error of ${(cause as Error).message} while ${current}`)
              }
            },
          })

          for (const call of calls) {
            if (isDisposed) {
              break
            }
            if (call.kind === 'setRef') {
              current = call.ref ?? null
              session.setRef(call.ref)
            } else if (call.kind === 'emit') {
              queue.emit(call.watched, call.hasBytes)
            } else if (call.kind === 'dispose') {
              isDisposed = true
              session.dispose()
            } else if (call.kind === 'settle') {
              if (scheduler.count() > 0) {
                await scheduler.waitNext(1)
              }
              await settleTurn()
            } else {
              session[call.kind]()
            }
          }
          await scheduler.waitIdle()
          await settleTurn()
          lateDownloads += queue.lateDownloads()

          expect(strays).toEqual([])

          if (plan.rejections.length === 0 && !isDisposed) {
            expect<string | null | undefined>(last).toBe(current)
          }
        },
      ),
      { seed: 61007, numRuns: 300 },
    )
    expect(lateDownloads).toBeGreaterThanOrEqual(10)
  })
})

// MARK: - A reference the component has left

type TLeftStep =
  | { kind: 'setRef'; ref: TSessionRef | null }
  | { kind: 'emit'; ref: TSessionRef; hasBytes: boolean }
  | { kind: 'settle'; pending: number; isRejected: boolean; hasBytes: boolean }
  | { kind: 'retry' }

const leftStepArb: fc.Arbitrary<TLeftStep> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('setRef' as const), ref: fc.oneof({ weight: 4, arbitrary: sessionRefArb }, { weight: 1, arbitrary: fc.constant(null) }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('emit' as const), ref: sessionRefArb, hasBytes: fc.boolean() }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant('settle' as const), pending: fc.nat({ max: 3 }), isRejected: fc.boolean(), hasBytes: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('retry' as const) }) },
)

const leftStepsArb: fc.Arbitrary<TLeftStep[]> = fc.oneof(
  { weight: 8, arbitrary: fc.array(leftStepArb, { minLength: 1, maxLength: 30 }) },
  // The download of `a` outlives the switch to `b`.
  { weight: 1, arbitrary: fc.array(leftStepArb, { maxLength: 26 }).map((rest): TLeftStep[] => [{ kind: 'setRef', ref: 'a' }, { kind: 'settle', pending: 0, isRejected: false, hasBytes: false }, { kind: 'setRef', ref: 'b' }, { kind: 'settle', pending: 0, isRejected: false, hasBytes: true }, ...rest]) },
  // Back to `a` before its first read answers.
  { weight: 1, arbitrary: fc.array(leftStepArb, { maxLength: 27 }).map((rest): TLeftStep[] => [{ kind: 'setRef', ref: 'a' }, { kind: 'setRef', ref: 'b' }, { kind: 'setRef', ref: 'a' }, ...rest]) },
)

type TPendingCall = { method: 'getStatus' | 'resolveDownload' | 'retry'; ref: string; resolve: (value: unknown) => void; reject: (cause: unknown) => void }

const microtasks = async (): Promise<void> => {
  for (let turn = 0; turn < 6; turn += 1) {
    await null
  }
}

describe('a reference an attachment session has left', () => {
  test('the last published status always belongs to the current reference', async () => {
    const reached = { lateDownload: 0, backBeforeRead: 0, idleWithReads: 0 }

    await fc.assert(
      fc.asyncProperty(leftStepsArb, async (steps) => {
        const pending: TPendingCall[] = []
        const listeners = new Map<string, (status: TAttachmentStatus) => void>()
        const open: string[] = []
        const fetches: string[] = []
        const published: (TAttachmentStatus | null)[] = []
        let current: TSessionRef | null = null
        let isSettlingRetry = false
        const hold = <T>(method: TPendingCall['method'], ref: string): Promise<T> =>
          new Promise<T>((resolve, reject) => {
            pending.push({ method, ref, resolve: resolve as (value: unknown) => void, reject })
          })
        const session = createAttachmentSession({
          attachments: {
            fromFile: () => Promise.reject(new Error('unused')),
            vacuum: () => Promise.resolve(),
            cancel: () => Promise.resolve(),
            remove: () => Promise.resolve(),
            getStatus: (ref) => hold<TAttachmentStatus>('getStatus', ref),
            resolveDownload: (ref) => {
              if (!isSettlingRetry) {
                fetches.push(ref)
              }
              return hold<string>('resolveDownload', ref)
            },
            retry: (ref) => hold<void>('retry', ref),
            watch: (ref, callback) => {
              open.push(ref)
              listeners.set(ref, callback)

              return () => {
                open.splice(open.indexOf(ref), 1)
              }
            },
          },
          onStatus: (status) => published.push(status),
        })
        const check = (): void => {
          expect(published.at(-1)?.error ?? current).toBe(current)
          expect(published.length === 0 || current !== null || published.at(-1) === null).toBe(true)
          expect(open).toEqual(current === null ? [] : [current])
        }

        for (const step of steps) {
          if (step.kind === 'setRef') {
            reached.backBeforeRead += step.ref === 'a' && current !== 'a' && pending.some((call) => call.method === 'getStatus' && call.ref === 'a') ? 1 : 0
            reached.idleWithReads += step.ref === null && pending.some((call) => call.method === 'getStatus') ? 1 : 0
            current = step.ref
            const before = published.length

            session.setRef(step.ref)
            expect(published.slice(before)).toEqual([null])
          } else if (step.kind === 'emit') {
            listeners.get(step.ref)?.(taggedStatus(step.ref, step.hasBytes))
          } else if (step.kind === 'retry') {
            session.retry()
          } else {
            const [call] = pending.splice(step.pending % Math.max(pending.length, 1), 1)

            if (call !== undefined) {
              reached.lateDownload += call.method === 'resolveDownload' && call.ref === 'a' && current === 'b' ? 1 : 0
              isSettlingRetry = call.method === 'retry'

              if (isSettlingRetry && call.ref === current && !step.isRejected) {
                fetches.push('retry')
              }
              if (step.isRejected) {
                call.reject(new Error(call.ref))
              } else {
                call.resolve(call.method === 'getStatus' ? taggedStatus(call.ref, step.hasBytes) : undefined)
              }
            }
          }
          await microtasks()
          isSettlingRetry = false
          check()
        }
        session.dispose()
        const atDispose = published.length

        while (pending.length > 0) {
          const call = pending.shift()!

          call.resolve(call.method === 'getStatus' ? taggedStatus(call.ref, false) : undefined)
          await microtasks()
        }
        expect({ published: published.length, open }).toEqual({ published: atDispose, open: [] })
        expect(fetches.filter((ref, index) => ref !== 'retry' && ref === fetches[index - 1])).toEqual([])
      }),
      { seed: 61008, numRuns: 500 },
    )
    expect(Math.min(...Object.values(reached))).toBeGreaterThanOrEqual(10)
  })
})
