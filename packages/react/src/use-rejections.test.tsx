// MARK: - useRejections

/**
 * Mirrors use-query-loop.test.tsx / use-attachment-stale.test.tsx: a fake IKizunaSync
 * (no renderer dependency beyond what @testing-library/react already provides),
 * with a Probe component that reassigns a captured `latest` reference on every
 * render so the test can assert on the hook's return value directly.
 */

import '../happydom'
import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { act, render } from '@testing-library/react'
import { EEngineEventType, ERejectReason, type IKizunaSync } from '@kizunasync/core'
import { createJournalClient, makeRejectionRecord } from '@kizunasync/core/fakes'
import { useRejections, type IRejectionsResult } from './use-rejections'

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 10)) })

let latest: IRejectionsResult | undefined

function Probe({ client, includeDismissed }: { client: IKizunaSync; includeDismissed?: boolean }): React.ReactElement {
  latest = useRejections({ client, includeDismissed })

  return React.createElement('div', null, String(latest.rejections.length))
}

describe('useRejections', () => {
  test('loads the journal on mount', async () => {
    const { client } = createJournalClient('rejections', [makeRejectionRecord('m1')])

    await act(async () => {
      render(React.createElement(Probe, { client }))
    })
    expect(latest?.isLoading).toBe(false)
    expect(latest?.rejections.map((r) => r.mutationId)).toEqual(['m1'])
    expect(latest?.rejections[0]?.columns).toEqual({ title: 'draft' })
  })

  test('re-reads when a MUTATION_REJECTED event fires', async () => {
    const { client, emit, setRecords } = createJournalClient('rejections', [])

    await act(async () => {
      render(React.createElement(Probe, { client }))
    })
    expect(latest?.rejections).toEqual([])

    setRecords([makeRejectionRecord('m2')])
    emit({ type: EEngineEventType.MUTATION_REJECTED, mutationId: 'm2', reason: ERejectReason.RLS_DENIED })
    await flush()
    expect(latest?.rejections.map((r) => r.mutationId)).toEqual(['m2'])
  })

  test('dismiss hides the entry (round trip through dismissRejection + re-read)', async () => {
    const { client } = createJournalClient('rejections', [makeRejectionRecord('m3')])

    await act(async () => {
      render(React.createElement(Probe, { client }))
    })
    expect(latest?.rejections.map((r) => r.mutationId)).toEqual(['m3'])

    await act(async () => {
      await latest?.dismiss('m3')
    })
    expect(latest?.rejections).toEqual([])
  })

  test('includeDismissed surfaces already-dismissed entries', async () => {
    const { client } = createJournalClient('rejections', [makeRejectionRecord('m4', true)])

    await act(async () => {
      render(React.createElement(Probe, { client, includeDismissed: true }))
    })
    expect(latest?.rejections.map((r) => r.mutationId)).toEqual(['m4'])
    expect(latest?.rejections[0]?.columns).toBeNull()
  })

  test('a failed read surfaces the error instead of an empty journal', async () => {
    const { client, failReadsWith } = createJournalClient('rejections', [makeRejectionRecord('m5')])

    failReadsWith(new Error('local store is closed'))
    await act(async () => {
      render(React.createElement(Probe, { client }))
    })
    expect(latest?.error?.message).toBe('local store is closed')
    expect(latest?.isLoading).toBe(false)
    expect(latest?.rejections).toEqual([])
  })

  test('a read that recovers clears the error', async () => {
    const { client, emit, failReadsWith } = createJournalClient('rejections', [makeRejectionRecord('m6')])

    failReadsWith(new Error('local store is closed'))
    await act(async () => {
      render(React.createElement(Probe, { client }))
    })
    expect(latest?.error).not.toBeNull()

    failReadsWith(null)
    emit({ type: EEngineEventType.MUTATION_REJECTED, mutationId: 'm6', reason: ERejectReason.RLS_DENIED })
    await flush()
    expect(latest?.error).toBeNull()
    expect(latest?.rejections.map((r) => r.mutationId)).toEqual(['m6'])
  })

  test('dismiss rejects when dismissRejection itself fails', async () => {
    const { client, failDismissWith } = createJournalClient('rejections', [makeRejectionRecord('m7')])

    failDismissWith(new Error('journal write failed'))
    await act(async () => {
      render(React.createElement(Probe, { client }))
    })
    await expect(latest!.dismiss('m7')).rejects.toThrow('journal write failed')
  })

  test('a dismiss whose refresh fails still resolves, and reports the failure', async () => {
    const { client, failReadsWith } = createJournalClient('rejections', [makeRejectionRecord('m8')])

    await act(async () => {
      render(React.createElement(Probe, { client }))
    })

    failReadsWith(new Error('local store is closed'))
    await act(async () => {
      await latest?.dismiss('m8')
    })
    expect(latest?.error?.message).toBe('local store is closed')
  })
})
