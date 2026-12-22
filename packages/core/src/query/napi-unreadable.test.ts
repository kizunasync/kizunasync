/// <reference types="bun" />
/**
 * One stored value the engine's JSON parser refuses costs that row alone. The
 * remote's answer reaches the engine as `JSON.stringify` text, so a number past
 * the `f64` range, which `JSON.parse` reads as `Infinity`, arrives as `null`.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { defineConfig } from '../config/config'
import { EEngineEventType, type TEngineEvent, type TPullResponse } from '../wire/types'
import { createKizunaSync, type IKizunaSync } from './kizunasync'
import { loadNapiAddon } from './napi-loader'
import { MEMORY_STORE } from '../fakes/memory-store'
import { createRecordingRemote, EMPTY_PULL } from '../fakes/remotes'

const hasAddon = loadNapiAddon() !== null

const config = defineConfig({ tables: { items: { sync: 'read-write' } } })

const nested = (levels: number): string => `${'['.repeat(levels)}${']'.repeat(levels)}`

/** A page of three rows as a server body spells it, the second one holding `value`. */
const pageHolding = (value: string): TPullResponse => {
  const row = (id: string, extra: string): string => `{"table":"items","pk":"${id}","seq":"1","columns":{"id":"${id}","extra":${extra}}}`

  return JSON.parse(`{"cursor":"10","has_more":false,"rows":[${row('a', '1')},${row('b', value)},${row('c', '1')}],"tombstones":[]}`) as TPullResponse
}

describe.skipIf(!hasAddon)('a value the engine cannot read, on the N-API path', () => {
  const open: Array<() => void> = []

  afterEach(() => {
    while (open.length > 0) {
      open.pop()?.()
    }
  })

  interface IPulled {
    kizunasync: IKizunaSync
    events: TEngineEvent[]
    cursors: string[]

    // The code sync health holds after each of the two pulls.
    errorCodes: Array<string | null | undefined>
  }

  const pullTwice = async (value: string): Promise<IPulled> => {
    const answers = [pageHolding(value)]
    const cursors: string[] = []
    const events: TEngineEvent[] = []
    const remote = createRecordingRemote(undefined, async (request) => {
      cursors.push(request.cursor)

      return answers.shift() ?? { ...EMPTY_PULL, cursor: request.cursor }
    })
    const kizunasync = createKizunaSync(MEMORY_STORE, remote, config, { pollIntervalMs: 0, inspector: false, shouldSyncAutomatically: () => false })

    open.push(() => kizunasync.dispose())
    kizunasync.on((event) => events.push(event))
    const errorCodes: IPulled['errorCodes'] = []

    for (let pull = 0; pull < 2; pull += 1) {
      await kizunasync.sync()
      errorCodes.push(kizunasync.getSyncHealth().lastError?.code)
    }

    return { kizunasync, events, cursors, errorCodes }
  }

  const ids = async (kizunasync: IKizunaSync): Promise<unknown[]> => {
    const { data } = await kizunasync.from('items').select('id').order('id')

    return (data ?? []).map((row) => row.id)
  }

  test.each([200, 5_000])('a value nested %i levels leaves out its row, names it and moves the cursor', async (levels) => {
    const { kizunasync, events, cursors, errorCodes } = await pullTwice(nested(levels))

    expect(await ids(kizunasync)).toEqual(['a', 'c'])
    expect(cursors).toEqual(['0', '10'])
    expect(errorCodes).toEqual([EEngineEventType.ROW_UNREADABLE, undefined])
    expect(kizunasync.getSyncHealth().lastError).toBeNull()
    expect(events.filter((event) => event.type === EEngineEventType.ROW_UNREADABLE)).toEqual([
      { type: EEngineEventType.ROW_UNREADABLE, table: 'items', pk: 'b', reason: expect.stringContaining('recursion limit') },
    ])
  })

  test('a number outside the f64 range arrives as null, so its row applies', async () => {
    const { kizunasync, events } = await pullTwice('1e400')

    expect(await ids(kizunasync)).toEqual(['a', 'b', 'c'])
    expect((await kizunasync.from('items').select('extra').eq('id', 'b').single()).data).toEqual({ extra: null })
    expect(events.filter((event) => event.type === EEngineEventType.ROW_UNREADABLE)).toEqual([])
  })
})
