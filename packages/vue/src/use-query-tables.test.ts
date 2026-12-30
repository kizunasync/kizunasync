/// <reference types="bun" />
// MARK: - useQuery re-reads only when its own table can have changed

import { describe, expect, test } from 'bun:test'
import { effectScope } from 'vue'
import { EEngineEventType, type IKizunaSync, type TEngineEvent } from '@kizunasync/core'
import { useQuery } from './use-query'

const EVENTS: { event: TEngineEvent; isReadByA: boolean }[] = [
  { event: { type: EEngineEventType.LOCAL_CHANGED, tables: ['a'] }, isReadByA: true },
  { event: { type: EEngineEventType.LOCAL_CHANGED, tables: ['b'] }, isReadByA: false },
  { event: { type: EEngineEventType.LOCAL_CHANGED, tables: ['a', 'b'] }, isReadByA: true },
  { event: { type: EEngineEventType.LOCAL_CHANGED }, isReadByA: true },
  { event: { type: EEngineEventType.RESET_REQUIRED }, isReadByA: true },
  { event: { type: EEngineEventType.CHECKPOINT_EXPIRED }, isReadByA: true },
]

type TEventCase = (typeof EVENTS)[number]

const listSequences = (length: number): TEventCase[][] =>
  length === 0 ? [[]] : listSequences(length - 1).flatMap((prefix) => EVENTS.map((next) => [...prefix, next]))

/** A client whose queries name their table and count the reads awaited, per table. */
const makeFakeClient = () => {
  const handlers = new Set<(event: TEngineEvent) => void>()
  const reads: Record<string, number> = { a: 0, b: 0 }

  const client = {
    on: (handler: (event: TEngineEvent) => void) => {
      handlers.add(handler)

      return () => handlers.delete(handler)
    },
    from: (table: string) => ({
      select: () => ({
        table,
        then: (resolve: (result: { data: { id: string }[]; error: null }) => void) => {
          reads[table] = (reads[table] ?? 0) + 1
          resolve({ data: [{ id: table }], error: null })
        },
      }),
    }),
  } as unknown as IKizunaSync

  return { client, reads, emit: (event: TEngineEvent) => handlers.forEach((handler) => handler(event)) }
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('useQuery table filter', () => {
  test('a composable on one table reads once for each event that can change it, and never for the others', async () => {
    const fake = makeFakeClient()
    const scope = effectScope()

    scope.run(() => useQuery((k) => k.from('a').select(), { client: fake.client }))
    await flush()

    for (const sequence of listSequences(3)) {
      const before = fake.reads['a'] ?? 0

      for (const { event } of sequence) {
        fake.emit(event)
        await flush()
      }
      expect({ sequence, reads: (fake.reads['a'] ?? 0) - before }).toEqual({ sequence, reads: sequence.filter((step) => step.isReadByA).length })
    }
    scope.stop()
  })

  test('a build that switches its table between two events is followed', async () => {
    const fake = makeFakeClient()
    const scope = effectScope()
    let table = 'a'

    scope.run(() => useQuery((k) => k.from(table).select(), { client: fake.client }))
    await flush()
    table = 'b'
    fake.emit({ type: EEngineEventType.LOCAL_CHANGED, tables: ['b'] })
    await flush()

    expect(fake.reads).toEqual({ a: 1, b: 1 })

    fake.emit({ type: EEngineEventType.LOCAL_CHANGED, tables: ['a'] })
    await flush()

    expect(fake.reads).toEqual({ a: 1, b: 1 })
    scope.stop()
  })
})
