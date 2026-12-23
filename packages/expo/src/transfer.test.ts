/// <reference types="bun" />
/**
 * @kizunasync/expo download decorator: proves createExpoSupabaseDownload composes a
 * working ITransfer['download'] over a signed URL + expo/fetch, headlessly.
 * expo/fetch is the only mocked dependency (a WHATWG Response fake); the
 * Supabase client and file store are plain fakes, because @supabase/supabase-js is a
 * type-only import in the module under test, never a runtime one, so nothing
 * ever reaches a real network.
 */

import { beforeEach, describe, expect, mock, test } from 'bun:test'
import type { SupabaseClient } from '@supabase/supabase-js'
import { ETransferError, sha256Hex } from '@kizunasync/core'
import { createRecordingFileStore, createVirtualClock } from '@kizunasync/core/fakes'

let fetchCalls: string[] = []
let fetchSignals: Array<AbortSignal | undefined> = []
let fetchImpl: (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }> = async () => {
  throw new Error('fetchImpl not set for this test')
}

mock.module('expo/fetch', () => ({
  fetch: (url: string, init?: { signal?: AbortSignal }) => {
    fetchCalls.push(url)
    fetchSignals.push(init?.signal)

    return fetchImpl(url, init)
  },
}))

const { createExpoSupabaseDownload } = await import('./transfer')

const BYTES = new TextEncoder().encode('hello attachment bytes').buffer as ArrayBuffer

type TSignedUrlResult = {
  data: { signedUrl: string } | null
  error: { message: string; status?: number } | null
}

const clientWith = (signed: TSignedUrlResult): SupabaseClient =>
  ({
    storage: { from: () => ({ createSignedUrl: async () => signed }) },
  }) as unknown as SupabaseClient

describe('createExpoSupabaseDownload', () => {
  beforeEach(() => {
    fetchCalls = []
    fetchSignals = []
    fetchImpl = async () => ({ ok: true, status: 200, arrayBuffer: async () => BYTES })
  })

  test('the native download asks for the exact version, then verifies the bytes', async () => {
    const { fileStore, writes: written } = createRecordingFileStore()
    const requests: unknown[] = []
    const client = {
      storage: {
        getBucketLifecycle: () => { throw new Error('must not read administrative settings') },
        from: () => ({
          createSignedUrl: async (_path: string, _ttl: number, opts: unknown) => {
            requests.push(opts)

            return { data: { signedUrl: 'https://storage.example/signed' }, error: null }
          },
        }),
      },
    } as unknown as SupabaseClient
    const download = createExpoSupabaseDownload({ client, fileStore })

    await download({ bucket: 'media', path: 'drawing' }, 'local', { sha256: sha256Hex(BYTES), versionId: 'old' })
    expect(requests).toEqual([{ versionId: 'old' }])
    expect(written).toEqual([{ path: 'local', bytes: new Uint8Array(BYTES) }])
  })

  test('downloads bytes over a signed URL via expo/fetch and writes them atomically', async () => {
    const { fileStore, writes: written } = createRecordingFileStore()
    const client = clientWith({ data: { signedUrl: 'https://storage.example/signed' }, error: null })
    const download = createExpoSupabaseDownload({ client, fileStore })

    await download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg')

    expect(fetchCalls).toEqual(['https://storage.example/signed'])
    expect(written).toHaveLength(1)
    expect(written[0]!.path).toBe('/local/1.jpg')
    expect(written[0]!.bytes).toEqual(new Uint8Array(BYTES))
  })

  test('verifies the sha256 and rejects a mismatch before writing', async () => {
    const { fileStore, writes: written } = createRecordingFileStore()
    const client = clientWith({ data: { signedUrl: 'https://storage.example/signed' }, error: null })
    const download = createExpoSupabaseDownload({ client, fileStore })

    await expect(
      download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg', { sha256: 'not-the-real-hash' }),
    ).rejects.toThrow('sha256 mismatch')
    expect(written).toHaveLength(0)

    await download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg', { sha256: sha256Hex(BYTES) })
    expect(written).toHaveLength(1)
  })

  test.each([
    ['a 404 signed-url error throws the notYetAvailable transfer code (re-queueable)', 'sign', 404, ETransferError.notYetAvailable, 'attachment not available'],
    ['a 403 signed-url error throws WITHOUT the notYetAvailable code (a real failure, not a re-queue)', 'sign', 403, undefined, '403'],
    ['a 500 signed-url error throws WITHOUT the notYetAvailable code (a real failure, not a re-queue)', 'sign', 500, undefined, '500'],
    ['a 404 fetch response throws the notYetAvailable transfer code (re-queueable)', 'fetch', 404, ETransferError.notYetAvailable, '404'],
    ['a 403 fetch response throws WITHOUT the notYetAvailable code (a real failure, not a re-queue)', 'fetch', 403, undefined, '403'],
    ['a 500 fetch response throws WITHOUT the notYetAvailable code (a real failure, not a re-queue)', 'fetch', 500, undefined, '500'],
  ])('%s', async (_name, refusedAt, status, code, mentioned) => {
    fetchImpl = async () => ({ ok: false, status, arrayBuffer: async () => BYTES })
    const { fileStore } = createRecordingFileStore()
    const client = clientWith(refusedAt === 'sign' ? { data: null, error: { message: 'refused', status } } : { data: { signedUrl: 'https://storage.example/signed' }, error: null })
    const download = createExpoSupabaseDownload({ client, fileStore })
    const failure: { code?: string; message?: string } = await download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg').then(
      () => ({}),
      (error: Error & { code?: string }) => error,
    )

    expect(failure.code).toBe(code)
    expect(failure.message).toContain(mentioned)
  })

  test('a Storage 404 carried inside a 400 at either phase keeps an ordinary download queued', async () => {
    const { fileStore, writes: written } = createRecordingFileStore()
    const error = { message: 'not found', status: 400, statusCode: '404' }
    const missing = clientWith({ data: null, error })
    const signed = clientWith({ data: { signedUrl: 'https://storage.example/attachment' }, error: null })

    fetchImpl = async () => Response.json({ code: 'NoSuchKey' }, { status: 400 })

    for (const client of [missing, signed]) {
      const download = createExpoSupabaseDownload({ client, fileStore })

      await expect(download({ bucket: 'art', path: 'drawing' }, 'copy')).rejects.toMatchObject({
        code: ETransferError.notYetAvailable, status: 404,
      })
    }
    expect(fetchCalls).toHaveLength(1)
    expect(written).toHaveLength(0)
  })
})

/**
 * Both waits are bounded and the byte fetch carries a real AbortSignal, so a
 * hung socket is dropped rather than merely stopped being waited on. Timers are
 * virtual, so each deadline is reached on demand.
 */
// MARK: - Deadlines

/** Where a download stops answering. */
const STALLS = ['sign', 'headers', 'body', 'nowhere'] as const

/** A wait that never answers, and rejects on abort only when the fetch obeys its signal. */
const stalled = <T>(signal: AbortSignal | undefined, obeysAbort: boolean): Promise<T> =>
  new Promise<T>((_resolve, reject) => {
    if (obeysAbort) {
      signal?.addEventListener('abort', () => reject(new Error('aborted')))
    }
  })

/** Every microtask and pending callback queued so far, drained. */
const drain = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('createExpoSupabaseDownload deadlines', () => {
  beforeEach(() => {
    fetchCalls = []
    fetchSignals = []
  })

  test('a download stalled in any phase ends at its deadline, aborts the request and writes nothing', async () => {
    const cases = STALLS.flatMap((stall) =>
      [true, false].flatMap((obeysAbort) =>
        [undefined, 7_000].flatMap((controlTimeoutMs) => [undefined, 90_000].map((bytesTimeoutMs) => ({ stall, obeysAbort, controlTimeoutMs, bytesTimeoutMs }))),
      ),
    )

    for (const { stall, obeysAbort, controlTimeoutMs, bytesTimeoutMs } of cases) {
      const label = { stall, obeysAbort, controlTimeoutMs, bytesTimeoutMs }
      const clock = createVirtualClock()
      const { fileStore, writes: written } = createRecordingFileStore()
      const signed = { data: { signedUrl: 'https://storage.example/signed' }, error: null }
      const client = {
        storage: { from: () => ({ createSignedUrl: () => (stall === 'sign' ? stalled(undefined, false) : Promise.resolve(signed)) }) },
      } as unknown as SupabaseClient

      fetchSignals = []
      fetchImpl = async (_url, init) => {
        if (stall === 'headers') {
          return stalled(init?.signal, obeysAbort)
        }
        return { ok: true, status: 200, arrayBuffer: async () => (stall === 'body' ? stalled<ArrayBuffer>(init?.signal, obeysAbort) : BYTES) }
      }

      const download = createExpoSupabaseDownload({
        client,
        fileStore,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        ...(controlTimeoutMs === undefined ? {} : { controlTimeoutMs }),
        ...(bytesTimeoutMs === undefined ? {} : { bytesTimeoutMs }),
      })
      const pending = download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg')

      // Handled here so a rejection that lands while the clock moves is not reported as unhandled.
      pending.catch(() => undefined)
      await drain()

      if (stall === 'nowhere') {
        expect({ label, status: Bun.peek.status(pending), writes: written.length, timers: clock.armedCount() }).toEqual({ label, status: 'fulfilled', writes: 1, timers: 0 })
        continue
      }

      // The documented deadlines: 30 s to sign, 120 s for the bytes, or the option given.
      const deadlineMs = stall === 'sign' ? (controlTimeoutMs ?? 30_000) : (bytesTimeoutMs ?? 120_000)

      await clock.advance(deadlineMs - 1)
      await drain()
      expect({ label, status: Bun.peek.status(pending), aborted: fetchSignals[0]?.aborted }).toEqual({ label, status: 'pending', aborted: stall === 'sign' ? undefined : false })

      await clock.advance(1)
      await drain()
      expect({ label, status: Bun.peek.status(pending) }).toEqual({ label, status: 'rejected' })
      await expect(pending).rejects.toMatchObject({ code: 'ATTACHMENT_TRANSFER_TIMEOUT', message: expect.stringContaining(`${deadlineMs}ms`) })
      expect({ label, signals: fetchSignals.map((signal) => signal?.aborted), writes: written.length, timers: clock.armedCount() }).toEqual({
        label,
        signals: stall === 'sign' ? [] : [true],
        writes: 0,
        timers: 0,
      })
    }
  })
})
