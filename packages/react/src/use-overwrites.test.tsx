// MARK: - useOverwrites

/**
 * Mirrors use-rejections.test.tsx: a fake IKizunaSync plus a Probe component that
 * reassigns a captured `latest` reference on every render, so the test asserts
 * on the hook's return value directly.
 */

import '../happydom'
import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { act, render } from '@testing-library/react'
import { EEngineEventType, ERejectReason, type IKizunaSync } from '@kizunasync/core'
import { createJournalClient, makeOverwriteEvent, makeOverwriteRecord } from '@kizunasync/core/fakes'
import { useOverwrites, type IOverwritesResult } from './use-overwrites'

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 10))
  })

let latest: IOverwritesResult | undefined

function Probe({
  client,
  includeDismissed,
}: {
  client: IKizunaSync
  includeDismissed?: boolean
}): React.ReactElement {
  latest = useOverwrites({ client, includeDismissed })

  return React.createElement('div', null, String(latest.overwrites.length))
}

describe('useOverwrites', () => {
  test('loads the journal on mount', async () => {
    const { client } = createJournalClient('overwrites', [makeOverwriteRecord(1)])

    await act(async () => {
      render(React.createElement(Probe, { client }))
    })
    expect(latest?.isLoading).toBe(false)
    expect(latest?.overwrites.map((o) => o.id)).toEqual([1])
  })

  test('re-reads when a COLUMN_OVERWRITTEN event fires', async () => {
    const { client, emit, setRecords } = createJournalClient('overwrites', [])

    await act(async () => {
      render(React.createElement(Probe, { client }))
    })
    expect(latest?.overwrites).toEqual([])

    setRecords([makeOverwriteRecord(2)])
    emit(makeOverwriteEvent())
    await flush()
    expect(latest?.overwrites.map((o) => o.id)).toEqual([2])
  })

  test('a rejection event does not re-read the overwrite journal', async () => {
    const { client, emit, setRecords } = createJournalClient('overwrites', [])

    await act(async () => {
      render(React.createElement(Probe, { client }))
    })

    setRecords([makeOverwriteRecord(3)])
    emit({ type: EEngineEventType.MUTATION_REJECTED, mutationId: 'm3', reason: ERejectReason.RLS_DENIED })
    await flush()
    expect(latest?.overwrites).toEqual([])
  })

  test('dismiss hides the entry (round trip through dismissOverwrite + re-read)', async () => {
    const { client } = createJournalClient('overwrites', [makeOverwriteRecord(4)])

    await act(async () => {
      render(React.createElement(Probe, { client }))
    })
    expect(latest?.overwrites.map((o) => o.id)).toEqual([4])

    await act(async () => {
      await latest?.dismiss(4)
    })
    expect(latest?.overwrites).toEqual([])
  })

  test('includeDismissed surfaces already-dismissed entries', async () => {
    const { client } = createJournalClient('overwrites', [makeOverwriteRecord(5, true)])

    await act(async () => {
      render(React.createElement(Probe, { client, includeDismissed: true }))
    })
    expect(latest?.overwrites.map((o) => o.id)).toEqual([5])
  })

  test('a failed read surfaces the error instead of an empty journal', async () => {
    const { client, failReadsWith } = createJournalClient('overwrites', [makeOverwriteRecord(6)])

    failReadsWith(new Error('local store is closed'))
    await act(async () => {
      render(React.createElement(Probe, { client }))
    })
    expect(latest?.error?.message).toBe('local store is closed')
    expect(latest?.isLoading).toBe(false)
    expect(latest?.overwrites).toEqual([])
  })

  test('dismiss rejects when dismissOverwrite itself fails', async () => {
    const { client, failDismissWith } = createJournalClient('overwrites', [makeOverwriteRecord(7)])

    failDismissWith(new Error('journal write failed'))
    await act(async () => {
      render(React.createElement(Probe, { client }))
    })
    await expect(latest!.dismiss(7)).rejects.toThrow('journal write failed')
  })
})
