// MARK: - useQuery re-reads only when its own table can have changed

import '../happydom'
import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { act, render } from '@testing-library/react'
import { createKizunaSync, defineConfig, EEngineEventType, type IKizunaSync, type ILocalSelectBuilder, type TEngineEvent } from '@kizunasync/core'
import { createRecordingRemote, MEMORY_STORE } from '@kizunasync/core/fakes'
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

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

function Probe({ client, build }: { client: IKizunaSync; build: (kizunasync: IKizunaSync) => ILocalSelectBuilder }): React.ReactElement {
  const result = useQuery(build, { client })

  return React.createElement('div', null, JSON.stringify(result.data))
}

describe('useQuery table filter', () => {
  test('a hook on one table reads once for each event that can change it, and never for the others', async () => {
    const fake = makeFakeClient()
    const view = render(React.createElement(Probe, { client: fake.client, build: (k) => k.from('a').select() }))

    await flush()

    for (const sequence of listSequences(3)) {
      const before = fake.reads['a'] ?? 0

      for (const { event } of sequence) {
        await act(async () => { fake.emit(event) })
        await flush()
      }
      expect({ sequence, reads: (fake.reads['a'] ?? 0) - before }).toEqual({ sequence, reads: sequence.filter((step) => step.isReadByA).length })
    }
    view.unmount()
  })

  test('a build that switches its table between two events is followed', async () => {
    const fake = makeFakeClient()
    let table = 'a'
    const view = render(React.createElement(Probe, { client: fake.client, build: (k) => k.from(table).select() }))

    await flush()
    table = 'b'
    await act(async () => { fake.emit({ type: EEngineEventType.LOCAL_CHANGED, tables: ['b'] }) })
    await flush()

    expect(fake.reads).toEqual({ a: 1, b: 1 })

    await act(async () => { fake.emit({ type: EEngineEventType.LOCAL_CHANGED, tables: ['a'] }) })
    await flush()

    expect(fake.reads).toEqual({ a: 1, b: 1 })
    view.unmount()
  })

  test('one insert through a real client re-reads the hook on its table only', async () => {
    const config = defineConfig({ tables: { notes: { sync: 'read-write' }, tasks: { sync: 'read-write' } } })
    const client = createKizunaSync(MEMORY_STORE, createRecordingRemote(async () => ({ verdicts: [] })), config)
    const reads = { notes: 0, tasks: 0 }
    const counted = (table: 'notes' | 'tasks') => (kizunasync: IKizunaSync): ILocalSelectBuilder => {
      const query = kizunasync.from(table).select()
      const read = query.then.bind(query)

      return Object.assign(query, {
        then: (...args: Parameters<typeof read>) => {
          reads[table] += 1

          return read(...args)
        },
      })
    }
    const view = render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(Probe, { client, build: counted('notes') }),
        React.createElement(Probe, { client, build: counted('tasks') }),
      ),
    )

    await flush()
    await act(async () => { await client.from('notes').insert({ title: 'works on a plane' }) })
    await flush()

    expect(reads).toEqual({ notes: 2, tasks: 1 })
    view.unmount()
    client.dispose()
  })
})
