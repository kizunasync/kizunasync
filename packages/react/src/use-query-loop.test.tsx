// MARK: - useQuery subscribes and reads only for its inputs and the rows

/**
 * An inline `build` has a new identity on every render. These sequences pin that
 * only a mount and a declared input change subscribe, and that only those two and
 * a burst of row events read. The fake stops answering after `READ_CAP` reads, so
 * a render loop ends.
 */

import '../happydom'
import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { act, render } from '@testing-library/react'
import { EEngineEventType, type IKizunaSync, type TEngineEvent } from '@kizunasync/core'
import { useQuery } from './use-query'

const READ_CAP = 60

const SEQUENCE_STEPS = ['render', 'input', 'burst', 'depth'] as const

type TSequenceStep = (typeof SEQUENCE_STEPS)[number]

const BURST: TEngineEvent[] = [
  { type: EEngineEventType.LOCAL_CHANGED },
  { type: EEngineEventType.RESET_REQUIRED },
  { type: EEngineEventType.LOCAL_CHANGED },
]

const listSequences = (length: number): TSequenceStep[][] =>
  length === 0 ? [[]] : listSequences(length - 1).flatMap((prefix) => SEQUENCE_STEPS.map((step) => [...prefix, step]))

/** `builds` counts the queries made, `reads` the ones awaited: the cardinality probe is made and never awaited. */
const makeFakeClient = () => {
  const handlers = new Set<(event: TEngineEvent) => void>()
  const counts = { subscriptions: 0, builds: 0, reads: 0 }

  const makeQuery = (input: number) => {
    counts.builds += 1

    return {
      then: (resolve: (result: { data: { id: string }[]; error: null }) => void) => {
        counts.reads += 1

        if (counts.reads <= READ_CAP) {
          resolve({ data: [{ id: `row-${input}` }], error: null })
        }
      },
    }
  }

  const client = {
    on: (handler: (event: TEngineEvent) => void) => {
      counts.subscriptions += 1
      handlers.add(handler)

      return () => handlers.delete(handler)
    },
    from: () => ({ select: () => ({ eq: (_column: string, input: number) => makeQuery(input) }) }),
  } as unknown as IKizunaSync

  return {
    client,
    counts,
    countLive: (): number => handlers.size,
    emit: (event: TEngineEvent): void => handlers.forEach((handler) => handler(event)),
  }
}

function Probe({ client, input }: { client: IKizunaSync; input: number }): React.ReactElement {
  const result = useQuery<{ id: string }>((k) => k.from('items').select().eq('list', input), { client, deps: [input] })

  return React.createElement('div', null, result.data.map((row) => row.id).join())
}

/** One act scope per turn, so React commits between reads, until no further read starts. */
const settle = async (counts: { reads: number }): Promise<void> => {
  let seen: number

  do {
    seen = counts.reads
    await act(async () => {
      await new Promise((resolve) => setImmediate(resolve))
    })
  } while (counts.reads !== seen)
}

const runSequence = async (steps: TSequenceStep[]): Promise<void> => {
  const fake = makeFakeClient()
  let input = 0
  let bursts = 0
  const done: TSequenceStep[] = []
  const view = render(React.createElement(Probe, { client: fake.client, input }))
  const assertCounts = (): void => {
    const reads = 1 + input + bursts

    expect({ done, ...fake.counts, live: fake.countLive(), shown: view.container.textContent }).toEqual({
      done,
      subscriptions: 1 + input,
      builds: reads + 1,
      reads,
      live: 1,
      shown: `row-${input}`,
    })
  }

  await settle(fake.counts)
  assertCounts()

  for (const step of steps) {
    input += step === 'input' ? 1 : 0
    bursts += step === 'burst' ? 1 : 0

    act(() => {
      if (step === 'render' || step === 'input') {
        view.rerender(React.createElement(Probe, { client: fake.client, input }))
      } else if (step === 'burst') {
        BURST.forEach(fake.emit)
      } else {
        fake.emit({ type: EEngineEventType.QUEUE_DEPTH, depth: 1 })
      }
    })
    done.push(step)
    await settle(fake.counts)
    assertCounts()
  }
  view.unmount()
  view.container.remove()
  expect({ done, live: fake.countLive() }).toEqual({ done, live: 0 })
}

describe('useQuery inline build', () => {
  test('an inline query never adds a subscription or a read of its own', async () => {
    const sequences = listSequences(5)

    expect(sequences).toHaveLength(1024)

    for (const steps of sequences) {
      await runSequence(steps)
    }
  }, 30_000)
})
