/// <reference types="bun" />
/**
 * Mirrors use-rejections.test.ts: the composable runs inside an effectScope so
 * onScopeDispose fires deterministically (no component instance), and a fake
 * IKizunaSync exercises client.on-driven recompute without a real engine.
 */
// MARK: - useOverwrites

import { describe, expect, test } from 'bun:test'
import { effectScope } from 'vue'
import { EEngineEventType, ERejectReason, type IKizunaSync } from '@kizunasync/core'
import { createJournalClient, makeOverwriteEvent, makeOverwriteRecord } from '@kizunasync/core/fakes'
import { useOverwrites } from './use-overwrites'

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('useOverwrites', () => {
  test('loads the journal on mount', async () => {
    const { client } = createJournalClient('overwrites', [makeOverwriteRecord(1)])
    const scope = effectScope()
    let result!: ReturnType<typeof useOverwrites>

    scope.run(() => {
      result = useOverwrites({ client })
    })
    expect(result.isLoading.value).toBe(true)
    await flush()
    expect(result.isLoading.value).toBe(false)
    expect(result.overwrites.value.map((o) => o.id)).toEqual([1])
    scope.stop()
  })

  test('re-reads when a COLUMN_OVERWRITTEN event fires', async () => {
    const { client, emit, setRecords } = createJournalClient('overwrites', [])
    const scope = effectScope()
    let result!: ReturnType<typeof useOverwrites>

    scope.run(() => {
      result = useOverwrites({ client })
    })
    await flush()
    expect(result.overwrites.value).toEqual([])

    setRecords([makeOverwriteRecord(2)])
    emit(makeOverwriteEvent())
    await flush()
    expect(result.overwrites.value.map((o) => o.id)).toEqual([2])
    scope.stop()
  })

  test('a rejection event does not re-read the overwrite journal', async () => {
    const { client, emit, setRecords } = createJournalClient('overwrites', [])
    const scope = effectScope()
    let result!: ReturnType<typeof useOverwrites>

    scope.run(() => {
      result = useOverwrites({ client })
    })
    await flush()

    setRecords([makeOverwriteRecord(3)])
    emit({ type: EEngineEventType.MUTATION_REJECTED, mutationId: 'm3', reason: ERejectReason.RLS_DENIED })
    await flush()
    expect(result.overwrites.value).toEqual([])
    scope.stop()
  })

  test('dismiss hides the entry (round trip through dismissOverwrite + re-read)', async () => {
    const { client } = createJournalClient('overwrites', [makeOverwriteRecord(4)])
    const scope = effectScope()
    let result!: ReturnType<typeof useOverwrites>

    scope.run(() => {
      result = useOverwrites({ client })
    })
    await flush()
    expect(result.overwrites.value.map((o) => o.id)).toEqual([4])

    await result.dismiss(4)
    expect(result.overwrites.value).toEqual([])
    scope.stop()
  })

  test('includeDismissed surfaces already-dismissed entries', async () => {
    const { client } = createJournalClient('overwrites', [makeOverwriteRecord(5, true)])
    const scope = effectScope()
    let result!: ReturnType<typeof useOverwrites>

    scope.run(() => {
      result = useOverwrites({ client, includeDismissed: true })
    })
    await flush()
    expect(result.overwrites.value.map((o) => o.id)).toEqual([5])
    scope.stop()
  })

  test('a failed read surfaces the error instead of an empty journal', async () => {
    const { client, failReadsWith } = createJournalClient('overwrites', [makeOverwriteRecord(6)])

    failReadsWith(new Error('local store is closed'))
    const scope = effectScope()
    let result!: ReturnType<typeof useOverwrites>

    scope.run(() => {
      result = useOverwrites({ client })
    })
    await flush()
    expect(result.error.value?.message).toBe('local store is closed')
    expect(result.overwrites.value).toEqual([])
    scope.stop()
  })

  test('dismiss rejects when dismissOverwrite itself fails', async () => {
    const { client, failDismissWith } = createJournalClient('overwrites', [makeOverwriteRecord(7)])

    failDismissWith(new Error('journal write failed'))
    const scope = effectScope()
    let result!: ReturnType<typeof useOverwrites>

    scope.run(() => {
      result = useOverwrites({ client })
    })
    await flush()
    await expect(result.dismiss(7)).rejects.toThrow('journal write failed')
    scope.stop()
  })

  test('stopping the scope unsubscribes from the engine', async () => {
    const { client, emit, setRecords } = createJournalClient('overwrites', [])
    const scope = effectScope()
    let result!: ReturnType<typeof useOverwrites>

    scope.run(() => {
      result = useOverwrites({ client })
    })
    await flush()
    scope.stop()

    setRecords([makeOverwriteRecord(8)])
    emit(makeOverwriteEvent())
    await flush()
    expect(result.overwrites.value).toEqual([])
  })
})
