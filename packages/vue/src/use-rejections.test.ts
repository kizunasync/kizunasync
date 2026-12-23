/// <reference types="bun" />
/**
 * Mirrors index.test.ts's effectScope pattern: composables run
 * inside an effectScope so onScopeDispose fires deterministically (no component
 * instance), and a fake IKizunaSync exercises client.on-driven recompute without a
 * real engine.
 */
// MARK: - useRejections

import { describe, expect, test } from 'bun:test'
import { effectScope } from 'vue'
import { EEngineEventType, ERejectReason, type IKizunaSync } from '@kizunasync/core'
import { createJournalClient, makeRejectionRecord } from '@kizunasync/core/fakes'
import { useRejections } from './use-rejections'

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('useRejections', () => {
  test('loads the journal on mount', async () => {
    const { client } = createJournalClient('rejections', [makeRejectionRecord('m1')])
    const scope = effectScope()
    let result!: ReturnType<typeof useRejections>

    scope.run(() => {
      result = useRejections({ client })
    })
    expect(result.isLoading.value).toBe(true)
    await flush()
    expect(result.isLoading.value).toBe(false)
    expect(result.rejections.value.map((r) => r.mutationId)).toEqual(['m1'])
    expect(result.rejections.value[0]?.columns).toEqual({ title: 'draft' })
    scope.stop()
  })

  test('re-reads when a MUTATION_REJECTED event fires', async () => {
    const { client, emit, setRecords } = createJournalClient('rejections', [])
    const scope = effectScope()
    let result!: ReturnType<typeof useRejections>

    scope.run(() => {
      result = useRejections({ client })
    })
    await flush()
    expect(result.rejections.value).toEqual([])

    setRecords([makeRejectionRecord('m2')])
    emit({ type: EEngineEventType.MUTATION_REJECTED, mutationId: 'm2', reason: ERejectReason.RLS_DENIED })
    await flush()
    expect(result.rejections.value.map((r) => r.mutationId)).toEqual(['m2'])
    scope.stop()
  })

  test('dismiss hides the entry (round trip through dismissRejection + re-read)', async () => {
    const { client } = createJournalClient('rejections', [makeRejectionRecord('m3')])
    const scope = effectScope()
    let result!: ReturnType<typeof useRejections>

    scope.run(() => {
      result = useRejections({ client })
    })
    await flush()
    expect(result.rejections.value.map((r) => r.mutationId)).toEqual(['m3'])

    await result.dismiss('m3')
    expect(result.rejections.value).toEqual([])
    scope.stop()
  })

  test('includeDismissed surfaces already-dismissed entries', async () => {
    const { client } = createJournalClient('rejections', [makeRejectionRecord('m4', true)])
    const scope = effectScope()
    let result!: ReturnType<typeof useRejections>

    scope.run(() => {
      result = useRejections({ client, includeDismissed: true })
    })
    await flush()
    expect(result.rejections.value.map((r) => r.mutationId)).toEqual(['m4'])
    expect(result.rejections.value[0]?.columns).toBeNull()
    scope.stop()
  })

  test('a failed read surfaces the error instead of an empty journal', async () => {
    const { client, failReadsWith } = createJournalClient('rejections', [makeRejectionRecord('m5')])

    failReadsWith(new Error('local store is closed'))
    const scope = effectScope()
    let result!: ReturnType<typeof useRejections>

    scope.run(() => {
      result = useRejections({ client })
    })
    await flush()
    expect(result.error.value?.message).toBe('local store is closed')
    expect(result.isLoading.value).toBe(false)
    expect(result.rejections.value).toEqual([])
    scope.stop()
  })

  test('a read that recovers clears the error', async () => {
    const { client, emit, failReadsWith } = createJournalClient('rejections', [makeRejectionRecord('m6')])

    failReadsWith(new Error('local store is closed'))
    const scope = effectScope()
    let result!: ReturnType<typeof useRejections>

    scope.run(() => {
      result = useRejections({ client })
    })
    await flush()
    expect(result.error.value).not.toBeNull()

    failReadsWith(null)
    emit({ type: EEngineEventType.MUTATION_REJECTED, mutationId: 'm6', reason: ERejectReason.RLS_DENIED })
    await flush()
    expect(result.error.value).toBeNull()
    expect(result.rejections.value.map((r) => r.mutationId)).toEqual(['m6'])
    scope.stop()
  })

  test('dismiss rejects when dismissRejection itself fails', async () => {
    const { client, failDismissWith } = createJournalClient('rejections', [makeRejectionRecord('m7')])

    failDismissWith(new Error('journal write failed'))
    const scope = effectScope()
    let result!: ReturnType<typeof useRejections>

    scope.run(() => {
      result = useRejections({ client })
    })
    await flush()
    await expect(result.dismiss('m7')).rejects.toThrow('journal write failed')
    scope.stop()
  })

  test('a dismiss whose refresh fails still resolves, and reports the failure', async () => {
    const { client, failReadsWith } = createJournalClient('rejections', [makeRejectionRecord('m8')])
    const scope = effectScope()
    let result!: ReturnType<typeof useRejections>

    scope.run(() => {
      result = useRejections({ client })
    })
    await flush()

    failReadsWith(new Error('local store is closed'))
    await result.dismiss('m8')
    expect(result.error.value?.message).toBe('local store is closed')
    scope.stop()
  })
})
