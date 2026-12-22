/// <reference types="bun" />
/**
 * The follower transport, driven by generated leader traffic on a fake channel.
 * The model is the contract in follower-transport.ts: a call is re-posted only
 * while no leader has taken it, settles once, and a goodbye ends a hand-over
 * only when it comes from the leader that announced itself last.
 */

import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { EEngineErrorCode, TEngineError, type TEngineErrorCode } from '@kizunasync/core'
import { createFollowerTransport } from './follower-transport'
import { createTakenCalls } from './taken-calls'
import { installVirtualClock } from './testing/virtual-clock'
import { isLeaderMessage } from './leader-protocol'
import type { TLeaderMessage } from './leader-protocol'

const SEED = 3
const RUNS = 1_500
const CALL_BUDGET_MS = 50
const HAND_OVER_MS = 20
const LEADERS = ['a', 'b', 'c'] as const
const PONG = '{"ok":true,"value":"pong"}'

class ModelChannel {
  static readonly buses = new Map<string, Set<ModelChannel>>()

  private readonly listeners: Array<(event: { data: unknown }) => void> = []
  private closed = false
  readonly name: string

  constructor(name: string) {
    this.name = name

    const bus = ModelChannel.buses.get(name) ?? new Set<ModelChannel>()

    bus.add(this)
    ModelChannel.buses.set(name, bus)
  }

  addEventListener(type: string, callback: (event: { data: unknown }) => void): void {
    if (type === 'message') {
      this.listeners.push(callback)
    }
  }

  postMessage(data: unknown): void {
    if (this.closed) {
      throw new Error('the channel is closed')
    }
    for (const peer of ModelChannel.buses.get(this.name) ?? []) {
      if (peer === this) {
        continue
      }
      queueMicrotask(() => peer.deliver(data))
    }
  }

  close(): void {
    this.closed = true
    ModelChannel.buses.get(this.name)?.delete(this)
  }

  private deliver(data: unknown): void {
    if (this.closed) {
      return
    }
    for (const listener of this.listeners) {
      listener({ data })
    }
  }
}

type TOutcome = { kind: 'pending' } | { kind: 'ok'; envelope: string } | { kind: 'fail'; code: TEngineErrorCode }

type TModelCall = {
  id: string
  acceptedBy: string | null
  deadline: number | null
  outcome: TOutcome
  handed: boolean
}

type TStep =
  | { kind: 'call' }
  | { kind: 'accepted'; index: number; leader: (typeof LEADERS)[number] }
  | { kind: 'result'; index: number; leader: (typeof LEADERS)[number] }
  | { kind: 'ready'; leader: (typeof LEADERS)[number] }
  | { kind: 'closed'; leader: (typeof LEADERS)[number] }
  | { kind: 'advance'; ms: number }
  | { kind: 'handOver' }
  | { kind: 'stopFollowing' }
  | { kind: 'whenIdle' }
  | { kind: 'whenLeaderClosed' }
  | { kind: 'close' }

const drain = async (): Promise<void> => {
  await new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
  await new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

const stepArb: fc.Arbitrary<TStep> = fc.oneof(
  fc.constant({ kind: 'call' } as TStep),
  fc.record({ kind: fc.constant('accepted' as const), index: fc.integer({ min: 0, max: 4 }), leader: fc.constantFrom(...LEADERS) }),
  fc.record({ kind: fc.constant('result' as const), index: fc.integer({ min: 0, max: 4 }), leader: fc.constantFrom(...LEADERS) }),
  fc.record({ kind: fc.constant('ready' as const), leader: fc.constantFrom(...LEADERS) }),
  fc.record({ kind: fc.constant('closed' as const), leader: fc.constantFrom(...LEADERS) }),
  fc.record({ kind: fc.constant('advance' as const), ms: fc.constantFrom(1, 19, 20, 49, 50, 100) }),
  fc.constant({ kind: 'handOver' } as TStep),
  fc.constant({ kind: 'stopFollowing' } as TStep),
  fc.constant({ kind: 'whenIdle' } as TStep),
  fc.constant({ kind: 'whenLeaderClosed' } as TStep),
  fc.constant({ kind: 'close' } as TStep),
)

describe('follower transport', () => {
  test('any order of leader messages settles each call once and re-posts only the untaken ones', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 30 }), async (steps) => {
        const scope = globalThis as { BroadcastChannel?: unknown }
        const previous = scope.BroadcastChannel
        const clock = installVirtualClock()

        scope.BroadcastChannel = ModelChannel as unknown
        ModelChannel.buses.clear()

        try {
          const posted: string[] = []
          const wire = new BroadcastChannel('kizunasync:model.db')

          wire.addEventListener('message', (event: MessageEvent<unknown>) => {
            if (isLeaderMessage(event.data) && event.data.type === 'call') {
              posted.push(event.data.id)
            }
          })

          const transport = createFollowerTransport('model.db', () => {}, {
            timeoutMs: CALL_BUDGET_MS,
            handOverMs: HAND_OVER_MS,
          })
          const calls: Array<{ id: string; outcome: Promise<unknown>; settled: number }> = []
          const model: TModelCall[] = []
          const waiters: Array<{ kind: 'idle' | 'closed'; resolved: boolean; expect: boolean }> = []
          let following = true
          let leader: string | null = null
          let leaderClosed = false
          let closed = false
          const expectedPosts: string[] = []

          const pendingOf = (): TModelCall[] => model.filter((call) => call.outcome.kind === 'pending' && !call.handed)

          const failCall = (call: TModelCall, code: TEngineErrorCode): void => {
            if (call.outcome.kind !== 'pending' || call.handed) {
              return
            }
            call.outcome = { kind: 'fail', code }
            call.deadline = null
          }

          const expireDue = (now: number): void => {
            for (const call of pendingOf()) {
              if (call.deadline !== null && call.deadline <= now) {
                failCall(call, EEngineErrorCode.ENGINE_UNAVAILABLE)
              }
            }
          }

          const observe = async (): Promise<void> => {
            await drain()
            expect(posted).toEqual(expectedPosts)

            for (const [index, call] of calls.entries()) {
              const modelled = model[index]

              if (modelled === undefined) {
                throw new Error('the model lost a call')
              }
              const seen = await Promise.race([
                call.outcome.then((value) => value),
                drain().then(() => 'pending' as const),
              ])

              if (modelled.outcome.kind === 'pending') {
                expect(seen).toBe('pending')
              } else if (modelled.outcome.kind === 'ok') {
                expect(seen).toBe(modelled.outcome.envelope)
              } else {
                expect(seen).toBeInstanceOf(TEngineError)
                expect((seen as TEngineError).code).toBe(modelled.outcome.code)
              }
              expect(call.settled).toBeLessThanOrEqual(1)
            }

            let idleNow = false
            let goodbyeNow = false

            void transport.whenIdle().then(() => {
              idleNow = true
            })
            void transport.whenLeaderClosed().then(() => {
              goodbyeNow = true
            })
            await drain()
            expect(idleNow).toBe(pendingOf().length === 0)
            expect(goodbyeNow).toBe(leaderClosed)

            for (const waiter of waiters) {
              if (waiter.kind === 'idle' && pendingOf().length === 0) {
                waiter.expect = true
              }
              if (waiter.kind === 'closed' && leaderClosed) {
                waiter.expect = true
              }
              expect(waiter.resolved).toBe(waiter.expect)
            }
          }

          for (const step of steps) {
            if (step.kind === 'call') {
              if (!closed) {
                const outcome = transport.call(`m${calls.length}`, '{}').then(
                  (envelope) => envelope,
                  (reason: unknown) => reason,
                )
                let settled = 0

                void outcome.then(() => {
                  settled += 1
                })
                await drain()
                const id = posted[posted.length - 1]

                if (id === undefined) {
                  throw new Error('the follower posted no call')
                }
                calls.push({
                  id,
                  outcome,
                  get settled() {
                    return settled
                  },
                })
                model.push({
                  id,
                  acceptedBy: null,
                  deadline: clock.now() + CALL_BUDGET_MS,
                  outcome: { kind: 'pending' },
                  handed: false,
                })
                expectedPosts.push(id)
              } else {
                const failure = await transport.call('late', '{}').then(
                  () => null,
                  (reason: unknown) => reason,
                )

                expect(failure).toBeInstanceOf(TEngineError)
              }
            }
            if ((step.kind === 'accepted' || step.kind === 'result') && !closed) {
              const target = model[step.index]

              if (target !== undefined) {
                const message: TLeaderMessage =
                  step.kind === 'accepted'
                    ? { type: 'accepted', id: target.id, leader: step.leader }
                    : { type: 'result', id: target.id, envelope: PONG }

                wire.postMessage(message)
                await drain()

                if (target.outcome.kind === 'pending' && !target.handed) {
                  if (step.kind === 'accepted') {
                    target.acceptedBy = step.leader
                    target.deadline = null

                    if (following && leader !== null && leader !== step.leader) {
                      target.deadline = clock.now() + HAND_OVER_MS
                    }
                  } else {
                    target.outcome = { kind: 'ok', envelope: PONG }
                    target.deadline = null
                  }
                }
              }
            }
            if (step.kind === 'ready' && !closed) {
              wire.postMessage({ type: 'leader-ready', leader: step.leader })
              await drain()

              if (following && step.leader !== leader) {
                leader = step.leader
                leaderClosed = false

                for (const call of pendingOf()) {
                  if (call.acceptedBy !== null && call.acceptedBy !== step.leader && call.deadline === null) {
                    call.deadline = clock.now() + HAND_OVER_MS
                  }
                }
              }
              for (const call of pendingOf()) {
                if (call.acceptedBy === null) {
                  expectedPosts.push(call.id)
                }
              }
            }
            if (step.kind === 'closed' && !closed) {
              wire.postMessage({ type: 'leader-closed', leader: step.leader })
              await drain()

              for (const call of pendingOf()) {
                if (call.acceptedBy === step.leader) {
                  failCall(call, EEngineErrorCode.ENGINE_UNAVAILABLE)
                }
              }
              if (!(leader !== null && leader !== step.leader)) {
                leaderClosed = true
              }
            }
            if (step.kind === 'advance') {
              await clock.advance(step.ms)
              expireDue(clock.now())
            }
            if (step.kind === 'handOver') {
              const running = createTakenCalls()
              const pending = pendingOf()

              for (const [index, call] of pending.entries()) {
                if (index % 2 === 0) {
                  running.take(call.id)
                }
              }
              const handed = transport.handOver(running)
              const expected = pending.filter((call) => call.acceptedBy === null && !running.has(call.id))

              expect(handed.map((call) => call.id)).toEqual(expected.map((call) => call.id))

              for (const call of expected) {
                call.handed = true
                call.deadline = null
              }
            }
            if (step.kind === 'stopFollowing') {
              transport.stopFollowing()
              following = false
            }
            if (step.kind === 'whenIdle' || step.kind === 'whenLeaderClosed') {
              const waiter = {
                kind: step.kind === 'whenIdle' ? ('idle' as const) : ('closed' as const),
                resolved: false,
                expect: step.kind === 'whenIdle' ? pendingOf().length === 0 : leaderClosed,
              }

              void (step.kind === 'whenIdle' ? transport.whenIdle() : transport.whenLeaderClosed()).then(() => {
                waiter.resolved = true
              })
              waiters.push(waiter)
              await drain()
            }
            if (step.kind === 'close') {
              transport.close()
              closed = true

              for (const call of pendingOf()) {
                failCall(call, EEngineErrorCode.ENGINE_UNAVAILABLE)
              }
              await drain()
            }
            await observe()
          }
          transport.close()
          wire.close()
        } finally {
          clock.restore()
          scope.BroadcastChannel = previous
          ModelChannel.buses.clear()
        }
      }),
      { seed: SEED, numRuns: RUNS },
    )
  })
})
