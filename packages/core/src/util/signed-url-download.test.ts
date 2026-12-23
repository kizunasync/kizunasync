// MARK: - createSignedUrlDownload

/**
 * Proves the shared signed-URL download in isolation: the storage client, the
 * byte fetch, the file store and the timers are all fakes, so nothing reaches a
 * network or a wall clock. Only a 404 (from the sign request or from the fetch)
 * re-queues; every other failure reaches the queue's failed-path; both waits
 * are bounded and a blown deadline carries the retryable timeout code.
 */

import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import vectors from '../../../protocol/vectors/attachment-version-vectors.json'
import { SIGNED_URL_TTL_SECONDS } from '../constants'
import { createRecordingFileStore } from '../fakes/attachments'
import { createManualTimers } from '../fakes/manual-timers'
import { createVirtualClock } from '../fakes/virtual-clock'
import { ETransferError } from '../ports/transfer'
import { EEngineErrorCode } from '../wire/types'
import { noopLogger, type ILogger } from './logger'
import { sha256Hex } from './sha256'
import { createSignedUrlDownload, type ICreateSignedUrlDownloadOptions } from './signed-url-download'

const BYTES = new TextEncoder().encode('hello attachment bytes').buffer as ArrayBuffer

const SIGNED_URL = 'https://storage.example/signed'

type TStorageBucket = ReturnType<ICreateSignedUrlDownloadOptions['client']['storage']['from']>

type TSignResult = Awaited<ReturnType<TStorageBucket['createSignedUrl']>>

type TFetchResult = Awaited<ReturnType<ICreateSignedUrlDownloadOptions['fetchBytes']>>

type TSignCall = { bucket: string; path: string; expiresIn: number; versionId?: string }

const clientAnswering = (
  respond: () => Promise<TSignResult>,
  calls: TSignCall[] = [],
): ICreateSignedUrlDownloadOptions['client'] => ({
  storage: {
    from: (bucket) => ({
      createSignedUrl: (path, expiresIn, options) => {
        calls.push({ bucket, path, expiresIn, ...options })

        return respond()
      },
    }),
  },
})

const signed = (): Promise<TSignResult> => Promise.resolve({ data: { signedUrl: SIGNED_URL }, error: null })

const signFailure = (status: number | string, message: string): Promise<TSignResult> =>
  Promise.resolve({ data: null, error: { status, message } })

const answer = (status: number, bytes: ArrayBuffer = BYTES): TFetchResult => ({
  ok: status >= 200 && status < 300,
  status,
  arrayBuffer: async () => bytes,
})

const neverSettles = <T>(): Promise<T> => new Promise<T>(() => undefined)

const failureOf = async (pending: Promise<void>): Promise<{ code?: string; message?: string }> =>
  pending.then(
    () => ({ message: 'resolved' }),
    (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message }),
  )

describe('createSignedUrlDownload', () => {
  for (const vector of vectors.cases) {
    test(`retained version: ${vector.name}`, async () => {
      const { fileStore, writes } = createRecordingFileStore()
      const calls: TSignCall[] = []
      const fetches: string[] = []
      const versionId = vector.versionId ?? vectors.versionId
      const target = { bucket: 'media', path: 'u1/p1.bin' }
      const download = createSignedUrlDownload({
        client: clientAnswering(async () => vector.signStatus === undefined
          ? { data: { signedUrl: vector.signedUrl ?? SIGNED_URL }, error: null }
          : { data: null, error: { ...vector.refusal, message: 'refused', status: vector.signStatus } }, calls),
        supportsVersionId: true,
        fileStore,
        fetchBytes: async (url) => {
          fetches.push(url)

          return new Response(vector.fetchStatus === undefined ? vector.bytes ?? vectors.bytes : JSON.stringify(vector.refusal), {
            status: vector.fetchStatus ?? 200,
          })
        },
      })
      const result = download(target, 'existing', { versionId, sha256: vector.sha256 ?? vectors.sha256 })

      if (vector.outcome === 'ok') {
        await result
        expect(writes).toEqual([{ path: 'existing', bytes: new TextEncoder().encode(vectors.bytes) }])
      } else {
        const failure: { status?: number; code?: string } | undefined = await result.then(() => undefined, (error) => error)

        expect(failure).toBeDefined()
        expect(failure?.code).not.toBe(ETransferError.notYetAvailable)

        if (vector.outcome === 'http') {
          expect(failure?.status).toBe(vector.status)
        } else {
          expect(failure?.code).toBe(vector.outcome === 'mismatch'
            ? EEngineErrorCode.ATTACHMENT_HASH_MISMATCH
            : EEngineErrorCode.ATTACHMENT_UNVERIFIED)
        }
        expect(writes).toEqual([])
      }
      expect(calls).toEqual(vector.requests === 0 ? [] : [{ ...target, expiresIn: SIGNED_URL_TTL_SECONDS, versionId }])
      expect(fetches).toEqual(vector.requests === 2 ? [SIGNED_URL] : [])
    })
  }

  test('binds the signature to an exact revision and verifies its bytes', async () => {
    const { fileStore, writes } = createRecordingFileStore()
    const calls: TSignCall[] = []
    const download = createSignedUrlDownload({
      client: clientAnswering(signed, calls),
      supportsVersionId: true,
      fileStore,
      fetchBytes: async () => answer(200),
    })
    const target = { bucket: 'drawings', path: 'owner/row/ink.bin' }

    await download(target, 'local', { versionId: 'older', sha256: sha256Hex(BYTES) })
    expect(calls).toEqual([{ ...target, expiresIn: SIGNED_URL_TTL_SECONDS, versionId: 'older' }])
    expect(writes).toEqual([{ path: 'local', bytes: new Uint8Array(BYTES) }])
    const error = await failureOf(download(target, 'local', { versionId: 'newer', sha256: '0'.repeat(64) }))

    expect(error.code).toBe(EEngineErrorCode.ATTACHMENT_HASH_MISMATCH)
    expect(writes).toHaveLength(1)
  })

  test('rejects an empty version or missing digest before requesting a signed URL', async () => {
    const { fileStore, writes } = createRecordingFileStore()
    const calls: TSignCall[] = []
    const download = createSignedUrlDownload({
      client: clientAnswering(signed, calls),
      supportsVersionId: true,
      fileStore,
      fetchBytes: async () => answer(200),
    })

    for (const options of [{ versionId: '  ', sha256: sha256Hex(BYTES) }, { versionId: 'older' }]) {
      const error = await failureOf(download({ bucket: 'drawings', path: 'ink' }, 'local', options))

      expect(error.code).toBe(EEngineErrorCode.ATTACHMENT_UNVERIFIED)
    }
    expect(calls).toHaveLength(0)
    expect(writes).toHaveLength(0)
  })

  test('signs the object, fetches the signed URL, logs the size, and writes the bytes atomically', async () => {
    const { fileStore, writes } = createRecordingFileStore()
    const signCalls: TSignCall[] = []
    const fetched: Array<{ url: string; signal: AbortSignal }> = []
    const logged: Array<{ message: string; meta: unknown }> = []
    const logger: ILogger = {
      ...noopLogger,
      debug: (message, meta) => {
        logged.push({ message, meta })
      },
    }
    const download = createSignedUrlDownload({
      client: clientAnswering(signed, signCalls),
      fileStore,
      logger,
      fetchBytes: async (url, signal) => {
        fetched.push({ url, signal })

        return answer(200)
      },
    })

    await download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg')

    expect(signCalls).toEqual([{ bucket: 'todos', path: 'u/1.jpg', expiresIn: SIGNED_URL_TTL_SECONDS }])
    expect(fetched.map((call) => call.url)).toEqual([SIGNED_URL])
    expect(fetched[0]?.signal.aborted).toBe(false)
    expect(logged).toEqual([{ message: 'download bytes', meta: { bytes: BYTES.byteLength, path: 'u/1.jpg' } }])
    expect(writes).toHaveLength(1)
    expect(writes[0]?.path).toBe('/local/1.jpg')
    expect(new Uint8Array(writes[0]!.bytes)).toEqual(new Uint8Array(BYTES))
  })

  test('verifies the sha256 and rejects a mismatch under its catalog code before writing', async () => {
    const { fileStore, writes } = createRecordingFileStore()
    const download = createSignedUrlDownload({
      client: clientAnswering(signed),
      fileStore,
      fetchBytes: async () => answer(200),
    })

    const caught = await failureOf(
      download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg', { sha256: 'not-the-real-hash' }),
    )

    expect(caught).toEqual({ code: EEngineErrorCode.ATTACHMENT_HASH_MISMATCH, message: 'attachment sha256 mismatch for u/1.jpg' })
    expect(writes).toHaveLength(0)

    await download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg', { sha256: sha256Hex(BYTES) })
    expect(writes).toHaveLength(1)
  })

  test('a signer without version support never requests the latest bytes', async () => {
    const calls: TSignCall[] = []
    const { fileStore } = createRecordingFileStore()
    const download = createSignedUrlDownload({
      client: clientAnswering(signed, calls),
      fileStore,
      fetchBytes: async () => answer(200),
    })
    const error = await failureOf(download({ bucket: 'media', path: 'drawing' }, 'local', {
      versionId: 'old', sha256: sha256Hex(BYTES),
    }))

    expect(error.code).toBe(EEngineErrorCode.ATTACHMENT_UNVERIFIED)
    expect(calls).toHaveLength(0)
  })

  test('an inaccessible confirmed version never waits for the latest upload', async () => {
    for (const step of ['sign', 'fetch']) {
      const calls: TSignCall[] = []
      const { fileStore, writes } = createRecordingFileStore()
      const download = createSignedUrlDownload({
        client: clientAnswering(step === 'sign' ? () => signFailure(404, 'missing') : signed, calls),
        supportsVersionId: true,
        fileStore,
        fetchBytes: async () => answer(404),
      })
      const error = await failureOf(download({ bucket: 'media', path: 'drawing' }, 'local', {
        versionId: 'expired', sha256: sha256Hex(BYTES),
      }))

      expect(error.code).toBe(EEngineErrorCode.ATTACHMENT_UNVERIFIED)
      expect(calls.map((call) => call.versionId)).toEqual(['expired'])
      expect(writes).toHaveLength(0)
    }
  })

  test('a 404 sign error throws the notYetAvailable transfer code (re-queueable)', async () => {
    const { fileStore, writes } = createRecordingFileStore()
    const download = createSignedUrlDownload({
      client: clientAnswering(() => signFailure(404, 'object not found')),
      fileStore,
      fetchBytes: async () => answer(200),
    })

    const caught = await failureOf(download({ bucket: 'todos', path: 'missing.jpg' }, '/local/x.jpg'))

    expect(caught).toEqual({ code: ETransferError.notYetAvailable, message: 'attachment not available: object not found' })
    expect(writes).toEqual([])
  })

  test('any other sign error throws WITHOUT the notYetAvailable code (a real failure, not a re-queue)', async () => {
    const { fileStore } = createRecordingFileStore()

    for (const status of [401, 403, 500, '404']) {
      const download = createSignedUrlDownload({
        client: clientAnswering(() => signFailure(status, 'refused')),
        fileStore,
        fetchBytes: async () => answer(200),
      })

      const caught = await failureOf(download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg'))

      expect(caught).toEqual({ code: undefined, message: `attachment sign failed (${status}): refused` })
    }
  })

  test('a sign answer with neither data nor error is a real failure too', async () => {
    const { fileStore } = createRecordingFileStore()
    const download = createSignedUrlDownload({
      client: clientAnswering(() => Promise.resolve({ data: null, error: null })),
      fileStore,
      fetchBytes: async () => answer(200),
    })

    const caught = await failureOf(download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg'))

    expect(caught).toEqual({ code: undefined, message: 'attachment sign failed (unknown): missing' })
  })

  test('a 404 fetch response throws the notYetAvailable transfer code (re-queueable)', async () => {
    const { fileStore, writes } = createRecordingFileStore()
    const download = createSignedUrlDownload({
      client: clientAnswering(signed),
      fileStore,
      fetchBytes: async () => answer(404),
    })

    const caught = await failureOf(download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg'))

    expect(caught).toEqual({ code: ETransferError.notYetAvailable, message: 'attachment fetch failed: 404' })
    expect(writes).toEqual([])
  })

  test('any other fetch status throws WITHOUT the notYetAvailable code (a real failure, not a re-queue)', async () => {
    const { fileStore, writes } = createRecordingFileStore()

    for (const status of [401, 403, 500]) {
      const download = createSignedUrlDownload({
        client: clientAnswering(signed),
        fileStore,
        fetchBytes: async () => answer(status),
      })

      const caught = await failureOf(download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg'))

      expect(caught).toEqual({ code: undefined, message: `attachment fetch failed: ${status}` })
    }
    expect(writes).toEqual([])
  })

  test('a refusal carries the HTTP status the host answered, so the queue can classify it', async () => {
    const { fileStore } = createRecordingFileStore()
    const statusOf = async (download: ReturnType<typeof createSignedUrlDownload>): Promise<unknown> =>
      download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg').then(
        () => 'resolved',
        (error: { status?: unknown }) => error.status,
      )

    for (const status of [401, 403, 404, 500]) {
      const signRefused = createSignedUrlDownload({
        client: clientAnswering(() => signFailure(status, 'refused')),
        fileStore,
        fetchBytes: async () => answer(200),
      })
      const fetchRefused = createSignedUrlDownload({
        client: clientAnswering(signed),
        fileStore,
        fetchBytes: async () => answer(status),
      })

      expect(await statusOf(signRefused)).toBe(status)
      expect(await statusOf(fetchRefused)).toBe(status)
    }
    const textStatus = createSignedUrlDownload({
      client: clientAnswering(() => signFailure('404', 'refused')),
      fileStore,
      fetchBytes: async () => answer(200),
    })

    expect(await statusOf(textStatus)).toBeUndefined()
  })

  test('a fetch that fails on its own rethrows the cause, never the timeout code', async () => {
    const { fileStore } = createRecordingFileStore()
    const cause = new Error('network down')
    const download = createSignedUrlDownload({
      client: clientAnswering(signed),
      fileStore,
      fetchBytes: async () => {
        throw cause
      },
    })

    await expect(download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg')).rejects.toBe(cause)
  })
})

// MARK: - Deadlines

/**
 * Both waits are bounded and the byte fetch carries a real AbortSignal, so a
 * hung socket is dropped rather than merely stopped being waited on. Timers are
 * injected so a blown deadline is fired on demand rather than waited out.
 */
describe('createSignedUrlDownload deadlines', () => {
  test('a stalled body after successful headers still times out and cannot write late bytes', async () => {
    const timers = createManualTimers()
    const { fileStore, writes } = createRecordingFileStore()
    const observed: AbortSignal[] = []
    let finishBody: (bytes: ArrayBuffer) => void = () => undefined
    const download = createSignedUrlDownload({
      client: clientAnswering(signed),
      fileStore,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      fetchBytes: async (_url, signal) => ({
        ...answer(200),
        arrayBuffer: () => new Promise<ArrayBuffer>((resolve) => {
          observed.push(signal)
          finishBody = resolve
        }),
      }),
    })
    const pending = failureOf(download({ bucket: 'todos', path: 'drawing' }, '/local/1'))

    while (observed.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    expect(timers.armed()).toEqual([120_000])
    timers.fireAll()
    expect(await pending).toMatchObject({ code: ETransferError.timedOut })
    expect(observed[0]?.aborted).toBe(true)
    finishBody(BYTES)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(writes).toHaveLength(0)
    expect(timers.armed()).toEqual([])
  })

  test('a hung sign request rejects with the retryable timeout code and never fetches', async () => {
    const timers = createManualTimers()
    const { fileStore } = createRecordingFileStore()
    const fetched: string[] = []
    const download = createSignedUrlDownload({
      client: clientAnswering(() => neverSettles<TSignResult>()),
      fileStore,
      controlTimeoutMs: 30_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      fetchBytes: async (url) => {
        fetched.push(url)

        return answer(200)
      },
    })

    const pending = download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg')

    expect(timers.armed()).toEqual([30_000])
    timers.fireAll()

    const caught = await failureOf(pending)

    expect(caught).toEqual({ code: ETransferError.timedOut, message: 'attachment sign timed out after 30000ms' })
    expect(fetched).toEqual([])
  })

  test('a hung byte fetch is aborted and rejects with the retryable timeout code', async () => {
    const timers = createManualTimers()
    const { fileStore, writes } = createRecordingFileStore()
    const signals: AbortSignal[] = []
    const download = createSignedUrlDownload({
      client: clientAnswering(signed),
      fileStore,
      bytesTimeoutMs: 120_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      fetchBytes: (_url, signal) => {
        signals.push(signal)

        return new Promise<TFetchResult>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')))
        })
      },
    })

    const pending = download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg')

    // The fetch having been issued is the observable point at which the byte deadline is the one armed, so wait for that rather than for a number of turns the implementation happens to take.
    while (signals.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    expect(timers.armed()).toEqual([120_000])
    expect(signals[0]?.aborted).toBe(false)
    timers.fireAll()

    const caught = await failureOf(pending)

    expect(caught).toEqual({ code: ETransferError.timedOut, message: 'attachment download timed out after 120000ms' })
    expect(signals[0]?.aborted).toBe(true)
    expect(writes).toEqual([])
  })

  test('controlTimeoutMs: 0 and bytesTimeoutMs: 0 arm no timer', async () => {
    const throwingTimer = (): never => {
      throw new Error('setTimer/clearTimer must not be called when timeouts are disabled')
    }
    const { fileStore, writes } = createRecordingFileStore()
    const download = createSignedUrlDownload({
      client: clientAnswering(signed),
      fileStore,
      controlTimeoutMs: 0,
      bytesTimeoutMs: 0,
      setTimer: throwingTimer,
      clearTimer: throwingTimer,
      fetchBytes: async () => answer(200),
    })

    await download({ bucket: 'todos', path: 'u/1.jpg' }, '/local/1.jpg')

    expect(writes).toHaveLength(1)
  })
})

// MARK: - Wherever the host stalls

type TStall = {
  sign: number | null
  headers: number | null
  body: number | null
  control: number
  bytes: number
  honoursAbort: boolean
}

const delayArb = fc.oneof({ weight: 5, arbitrary: fc.nat({ max: 200 }) }, { weight: 2, arbitrary: fc.nat({ max: 40 }) }, { weight: 1, arbitrary: fc.constant(null) })

const deadlineArb = fc.integer({ min: 1, max: 100 })

const stallArb: fc.Arbitrary<TStall> = fc
  .oneof(
    { weight: 8, arbitrary: fc.record({ sign: delayArb, headers: delayArb, body: delayArb, control: deadlineArb, bytes: deadlineArb, honoursAbort: fc.boolean() }) },
    // Instant headers over a body that never settles.
    { weight: 1, arbitrary: fc.record({ sign: fc.constant(0), headers: fc.constant(0), body: fc.constant(null), control: deadlineArb, bytes: deadlineArb, honoursAbort: fc.boolean() }) },
    // Each phase fits the bytes deadline and the two together do not.
    { weight: 1, arbitrary: fc.integer({ min: 4, max: 100 }).map((bytes) => ({ sign: 0, headers: bytes - 2, body: bytes - 2, control: 50, bytes, honoursAbort: false })) },
  )
  .filter((stall) => stall.sign !== stall.control && (stall.headers ?? Number.NaN) + (stall.body ?? Number.NaN) !== stall.bytes)

const orNever = (delay: number | null): number => delay ?? Number.POSITIVE_INFINITY

/** Runs one download over virtual time, to the moment both deadlines have passed and then well beyond it. */
const runStalled = async (stall: TStall) => {
  const clock = createVirtualClock()
  const armed = new Set<unknown>()
  const { fileStore, writes } = createRecordingFileStore()
  let fetches = 0
  let signal: AbortSignal | null = null
  const after = <T>(delay: number | null, value: () => T, abortSignal?: AbortSignal): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })

      if (delay !== null) {
        clock.setTimer(() => resolve(value()), delay)
      }
    })
  const download = createSignedUrlDownload({
    client: clientAnswering(() => after(stall.sign, () => ({ data: { signedUrl: SIGNED_URL }, error: null }))),
    fileStore,
    fetchBytes: (_url, abortSignal) => {
      const heard = stall.honoursAbort ? abortSignal : undefined

      fetches += 1
      signal = abortSignal

      return after(stall.headers, () => ({ ok: true, status: 200, arrayBuffer: () => after(stall.body, () => BYTES, heard) }), heard)
    },
    controlTimeoutMs: stall.control,
    bytesTimeoutMs: stall.bytes,
    setTimer: (callback, delayMs) => {
      const handle: unknown = clock.setTimer(() => {
        armed.delete(handle)
        callback()
      }, delayMs)

      armed.add(handle)

      return handle
    },
    clearTimer: (handle) => {
      armed.delete(handle)
      clock.clearTimer(handle)
    },
  })
  let outcome: string | null = null
  let timersAtSettle = -1

  void download({ bucket: 'todos', path: 'u1/p1.bin' }, 'local').then(
    () => {
      outcome = 'written'
      timersAtSettle = armed.size
    },
    (error: { code?: string }) => {
      outcome = error.code ?? 'failed'
      timersAtSettle = armed.size
    },
  )
  // The sign request starts a microtask after the call, ahead of any timer.
  await new Promise((resolve) => setImmediate(resolve))
  await clock.advance(stall.control + stall.bytes)
  const byDeadline = outcome as string | null

  await clock.advance(500)

  return { byDeadline, timers: timersAtSettle, writes: writes.length, fetches, isAborted: (signal as AbortSignal | null)?.aborted ?? false }
}

describe('a stalled signed-URL download', () => {
  test('a download settles within its two deadlines wherever the host stalls', async () => {
    const reached = { silentBody: 0, togetherTooSlow: 0, noSign: 0, noHeaders: 0, noBody: 0 }

    await fc.assert(
      fc.asyncProperty(stallArb, async (stall) => {
        const isSigned = orNever(stall.sign) < stall.control
        const isFetched = isSigned && orNever(stall.headers) + orNever(stall.body) < stall.bytes

        reached.silentBody += stall.headers === 0 && stall.body === null ? 1 : 0
        reached.togetherTooSlow += isSigned && orNever(stall.headers) < stall.bytes && orNever(stall.body) < stall.bytes && !isFetched ? 1 : 0
        reached.noSign += stall.sign === null ? 1 : 0
        reached.noHeaders += isSigned && stall.headers === null ? 1 : 0
        reached.noBody += isSigned && stall.body === null ? 1 : 0

        expect(await runStalled(stall)).toEqual({
          byDeadline: isFetched ? 'written' : ETransferError.timedOut,
          timers: 0,
          writes: isFetched ? 1 : 0,
          fetches: isSigned ? 1 : 0,
          isAborted: isSigned && !isFetched,
        })
      }),
      { seed: 61010, numRuns: 300 },
    )
    expect(Math.min(...Object.values(reached))).toBeGreaterThanOrEqual(10)
  })
})
