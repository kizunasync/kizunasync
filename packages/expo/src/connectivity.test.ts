/// <reference types="bun" />
/**
 * @kizunasync/expo connectivity: the NetInfo subscription lifetime and the gate verdicts.
 *
 * @react-native-community/netinfo is mocked so the live subscriptions can be counted and readings delivered by hand.
 */

import { describe, expect, mock, test } from 'bun:test'
import type { TExpoConnectivityGate } from './connectivity'

type TReading = { isConnected: boolean | null | undefined; isInternetReachable: boolean | null | undefined }

/** One token per live NetInfo subscription, so stopping one twice counts once. */
const liveSubscriptions = new Set<object>()
let addCalls = 0
let lastCb: ((state: TReading) => void) | null = null

mock.module('@react-native-community/netinfo', () => ({
  default: {
    addEventListener: (cb: (state: TReading) => void) => {
      const token = {}

      addCalls += 1
      lastCb = cb
      liveSubscriptions.add(token)

      return () => {
        liveSubscriptions.delete(token)
      }
    },
    fetch: async () => ({ isInternetReachable: true, isConnected: true }),
  },
}))

const { createExpoConnectivity } = await import('./connectivity')

describe('createExpoConnectivity NetInfo lifecycle', () => {
  test('one NetInfo subscription lives exactly while a caller is subscribed', () => {
    const steps = ['subscribe', 'stopFirst', 'stopSecond', 'stopThird'] as const
    const stopTargets = { stopFirst: 0, stopSecond: 1, stopThird: 2 }

    for (let code = 0; code < 4 ** 7; code += 1) {
      const sequence = Array.from({ length: 7 }, (_, index) => steps[Math.floor(code / 4 ** index) % 4]!)

      liveSubscriptions.clear()
      addCalls = 0
      const connectivity = createExpoConnectivity()
      const attached: boolean[] = []
      const stops: Array<() => void> = []
      let openings = 0

      expect(liveSubscriptions.size).toBe(0)

      for (const [index, step] of sequence.entries()) {
        if (step === 'subscribe') {
          openings += attached.includes(true) ? 0 : 1
          stops.push(connectivity.subscribe(() => undefined))
          attached.push(true)
        } else {
          const target = stopTargets[step]

          stops[target]?.()

          if (target < attached.length) {
            attached[target] = false
          }
        }

        const expected = attached.includes(true) ? 1 : 0

        // A plain check, so that only a failing step pays for an assertion.
        if (liveSubscriptions.size !== expected || addCalls !== openings) {
          expect.unreachable(`after "${sequence.slice(0, index + 1).join(' ')}": ${liveSubscriptions.size} live of ${expected}, ${addCalls} opened of ${openings}`)
        }
      }
    }
  })
})

/** The documented verdicts, 1 online and 0 offline: one row per `isConnected`, one column per `isInternetReachable`, both in the order true, false, null, undefined. */
const VERDICTS: Record<TExpoConnectivityGate, number[][]> = {
  connected: [
    [1, 1, 1, 1],
    [0, 0, 0, 0],
    [1, 1, 1, 1],
    [1, 1, 1, 1],
  ],
  'internet-reachable': [
    [1, 0, 1, 1],
    [1, 0, 0, 0],
    [1, 0, 0, 0],
    [1, 0, 0, 0],
  ],
}

describe('createExpoConnectivity connectivity gate', () => {
  test('every NetInfo reading gives the documented verdict under every gate', () => {
    const values = [true, false, null, undefined]
    const readings = values.flatMap((isConnected, row) =>
      values.map((isInternetReachable, column) => ({ reading: { isConnected, isInternetReachable }, row, column })),
    )

    for (const gate of [undefined, 'connected', 'internet-reachable'] as const) {
      for (const first of readings) {
        for (const second of readings) {
          const connectivity = createExpoConnectivity(gate === undefined ? {} : { gate })
          const heard: boolean[] = []
          const changes: boolean[] = []
          let online = true
          const stop = connectivity.subscribe((next) => {
            heard.push(next)
          })

          expect(connectivity.isOnline()).toBe(true)

          for (const { reading, row, column } of [first, second]) {
            const verdict = VERDICTS[gate ?? 'connected'][row]![column] === 1

            if (verdict !== online) {
              changes.push(verdict)
              online = verdict
            }
            lastCb!(reading)
            expect({ gate, reading, online: connectivity.isOnline() }).toEqual({ gate, reading, online: verdict })
            expect(heard).toEqual(changes)
          }
          stop()
        }
      }
    }
  })
})
