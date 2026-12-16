/// <reference types="bun" />
/**
 * The journal session owns the read-on-mount, re-read-on-event protocol the
 * rejection and overwrite bindings are adapters over. Under test: which events
 * count, that a slow read never overwrites a newer one, that a failed read is
 * reported rather than swallowed, and that dismiss acknowledges before it
 * re-reads.
 */
// MARK: - createJournalSession

import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { createJournalSession, isOverwriteEvent, isRejectionEvent } from './journal'
import { EConflictMode, EEngineEventType, ERejectReason, type TEngineEvent } from '../wire/types'

interface IDeferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (cause: unknown) => void
}

const defer = <T>(): IDeferred<T> => {
  let resolve!: (value: T) => void
  let reject!: (cause: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })

  return { promise, resolve, reject }
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

const makeClient = (): { client: { on: (handler: (event: TEngineEvent) => void) => () => void }; emit: (event: TEngineEvent) => void; handlers: () => number } => {
  const handlers = new Set<(event: TEngineEvent) => void>()

  return {
    client: {
      on: (handler) => {
        handlers.add(handler)

        return () => handlers.delete(handler)
      },
    },
    emit: (event) => handlers.forEach((handler) => handler(event)),
    handlers: () => handlers.size,
  }
}

const REJECTED: TEngineEvent = { type: EEngineEventType.MUTATION_REJECTED, mutationId: 'm1', reason: ERejectReason.RLS_DENIED }
const ABORTED: TEngineEvent = { type: EEngineEventType.BATCH_ABORTED, offenderMutationId: 'm1', reason: ERejectReason.PRECONDITION }
const DEAD: TEngineEvent = { type: EEngineEventType.DEAD_LETTER, mutationId: 'm1', reason: 'PERMANENT_TRANSPORT' }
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

describe('journal event predicates', () => {
  test('a rejection journal row is added by exactly three event types', () => {
    expect([REJECTED, ABORTED, DEAD].map(isRejectionEvent)).toEqual([true, true, true])
    expect([OVERWRITTEN, LOCAL].map(isRejectionEvent)).toEqual([false, false])
  })

  test('an overwrite journal row is added by COLUMN_OVERWRITTEN alone', () => {
    expect(isOverwriteEvent(OVERWRITTEN)).toBe(true)
    expect([REJECTED, ABORTED, DEAD, LOCAL].map(isOverwriteEvent)).toEqual([false, false, false, false])
  })
})

describe('createJournalSession', () => {
  test('dismiss acknowledges before it re-reads', async () => {
    const { client } = makeClient()
    const order: string[] = []
    const session = createJournalSession<string>({
      client,
      read: () => {
        order.push('read')

        return Promise.resolve([])
      },
      isRelevant: isRejectionEvent,
      onRows: () => undefined,
      onError: () => undefined,
    })

    await flush()
    order.length = 0

    await session.dismiss(() => {
      order.push('acknowledge')

      return Promise.resolve()
    })
    expect(order).toEqual(['acknowledge', 'read'])
    session.dispose()
  })

  test('a failed acknowledgement rejects and never re-reads', async () => {
    const { client } = makeClient()
    let reads = 0
    const session = createJournalSession<string>({
      client,
      read: () => {
        reads += 1

        return Promise.resolve([])
      },
      isRelevant: isRejectionEvent,
      onRows: () => undefined,
      onError: () => undefined,
    })

    await flush()
    await expect(
      session.dismiss(() => Promise.reject(new Error('journal write failed'))),
    ).rejects.toThrow('journal write failed')
    await flush()
    expect(reads).toBe(1)
    session.dispose()
  })

  test('dispose unsubscribes and invalidates any in-flight read', async () => {
    const { client, emit, handlers } = makeClient()
    const pending: IDeferred<readonly string[]>[] = []
    const rows: string[][] = []
    const session = createJournalSession<string>({
      client,
      read: () => {
        const next = defer<readonly string[]>()

        pending.push(next)

        return next.promise
      },
      isRelevant: isRejectionEvent,
      onRows: (next) => rows.push([...next]),
      onError: () => undefined,
    })

    expect(handlers()).toBe(1)
    session.dispose()
    expect(handlers()).toBe(0)

    emit(REJECTED)
    pending[0]?.resolve(['stale'])
    await flush()
    expect(rows).toEqual([])
    expect(pending.length).toBe(1)
  })
})

// MARK: - The latest read decides

type TJournalStep =
  | { kind: 'relevant' | 'irrelevant' | 'refresh' | 'dismiss' | 'dispose' }
  | { kind: 'settle'; held: number; outcome: 'rows' | 'error' | 'string'; rows: string[] }

const journalStepArb: fc.Arbitrary<TJournalStep> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constantFrom('relevant' as const, 'irrelevant' as const, 'refresh' as const, 'dismiss' as const) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('settle' as const), held: fc.nat({ max: 3 }), outcome: fc.constantFrom('rows' as const, 'error' as const, 'string' as const), rows: fc.array(fc.string(), { maxLength: 5 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('dispose' as const) }) },
)

describe('createJournalSession reads', () => {
  test('a session reads once per change until it is disposed, and only its latest read is reported', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(journalStepArb, { minLength: 1, maxLength: 30 }), async (steps) => {
        const held: Array<IDeferred<readonly string[]> & { read: number }> = []
        const reported: unknown[] = []
        const expected: unknown[] = []
        const { client, emit } = makeClient()
        let issued = 0
        let due = 1
        let isDisposed = false
        const session = createJournalSession<string>({
          client,
          read: () => {
            const next = { ...defer<readonly string[]>(), read: (issued += 1) }

            held.push(next)

            return next.promise
          },
          isRelevant: isRejectionEvent,
          onRows: (rows) => reported.push({ rows }),
          onError: (error) => reported.push({ isError: error instanceof Error, message: error.message }),
        })

        for (const [index, step] of steps.entries()) {
          if (step.kind === 'relevant' || step.kind === 'irrelevant') {
            emit(step.kind === 'relevant' ? REJECTED : LOCAL)
          } else if (step.kind === 'refresh') {
            void session.refresh()
          } else if (step.kind === 'dismiss') {
            void session.dismiss(() => Promise.resolve())
          } else if (step.kind === 'dispose') {
            isDisposed = true
            session.dispose()
          } else if (step.kind === 'settle') {
            const [call] = held.splice(step.held % Math.max(held.length, 1), 1)

            if (call !== undefined) {
              const isReported = !isDisposed && call.read === due
              const message = `read ${index} failed`

              if (step.outcome === 'rows') {
                call.resolve(step.rows)
              } else {
                call.reject(step.outcome === 'error' ? new Error(message) : message)
              }
              if (isReported) {
                expected.push(step.outcome === 'rows' ? { rows: step.rows } : { isError: true, message })
              }
            }
          }
          if (!isDisposed && ['relevant', 'refresh', 'dismiss'].includes(step.kind)) {
            due += 1
          }
          await flush()
          expect(issued).toBe(due)
        }
        expect(reported).toEqual(expected)
        session.dispose()
      }),
      { seed: 61011, numRuns: 100 },
    )
  })
})
