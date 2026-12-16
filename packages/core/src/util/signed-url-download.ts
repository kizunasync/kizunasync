import { SIGNED_URL_TTL_SECONDS } from '../constants'
import type { IFileStore } from '../ports/file-store'
import { ETransferError, type ITransfer } from '../ports/transfer'
import { EEngineErrorCode } from '../wire/types'
import { createTransferTimeoutError, DEFAULT_TRANSFER_BYTES_TIMEOUT_MS, DEFAULT_TRANSFER_CONTROL_TIMEOUT_MS, withDeadline } from './deadline'
import { noopLogger, type ILogger } from './logger'
import { storageErrorStatus, storageResponseStatus } from './storage-status'
import { sha256Hex } from './sha256'

// MARK: - createSignedUrlDownload

export interface ICreateSignedUrlDownloadOptions {
  /**
   * The Supabase client, typed by the one call made on it, so this package
   * depends on no supabase-js type.
   */
  client: {
    storage: {
      from(bucket: string): {
        createSignedUrl(path: string, expiresIn: number): Promise<{ data: { signedUrl: string } | null; error: { status?: number | string; message: string } | null }>
      }
    }
  }

  fileStore: IFileStore
  logger?: ILogger

  /**
   * Deadline for the signed-URL request. `<= 0` disables it. Defaults to
   * {@link DEFAULT_TRANSFER_CONTROL_TIMEOUT_MS}.
   */
  controlTimeoutMs?: number

  /**
   * Deadline for the request that carries the bytes. `<= 0` disables it.
   * Defaults to {@link DEFAULT_TRANSFER_BYTES_TIMEOUT_MS}.
   */
  bytesTimeoutMs?: number

  /**
   * Injectable timer pair (testability): defaults to the platform
   * setTimeout/clearTimeout. Threaded into both deadlines.
   */
  setTimer?: (callback: () => void, delayMs: number) => unknown

  clearTimer?: (handle: unknown) => void

  /**
   * Fetches the signed URL under `signal`. Each runtime reads the body its own
   * way, which is why the caller supplies it: the answer only has to expose the
   * bytes as an `ArrayBuffer`.
   */
  fetchBytes: (url: string, signal: AbortSignal) => Promise<{ ok: boolean; status: number; text?: () => Promise<string>; arrayBuffer: () => Promise<ArrayBuffer> }>
}

/** The options with their defaults resolved, as every phase of one download reads them. */
type TDownloadSettings = ICreateSignedUrlDownloadOptions & {
  logger: ILogger
  controlTimeoutMs: number
  bytesTimeoutMs: number
}

/**
 * The `ITransfer['download']` of the Supabase transfer adapters. It reads the
 * bytes over a short-lived signed URL plus a fetch, never `storage.download()`:
 * the SDK's download builds a Blob from an ArrayBuffer, which React Native
 * forbids. A signed URL honors RLS for public and private buckets. The
 * signed-URL request runs under the control deadline and the fetch that carries
 * the bytes under the bytes deadline, with a real AbortSignal so a hung socket
 * is dropped, not merely left un-awaited. A blown deadline rejects with the
 * retryable `ETransferError.timedOut`. A refusal the host answered with a
 * numeric HTTP status carries it as `.status`. Bytes that miss the expected
 * SHA-256 reject with the `ATTACHMENT_HASH_MISMATCH` code before any write.
 */
export const createSignedUrlDownload = (options: ICreateSignedUrlDownloadOptions): ITransfer['download'] => {
  const {
    logger = noopLogger,
    controlTimeoutMs = DEFAULT_TRANSFER_CONTROL_TIMEOUT_MS,
    bytesTimeoutMs = DEFAULT_TRANSFER_BYTES_TIMEOUT_MS,
  } = options
  const settings: TDownloadSettings = { ...options, logger, controlTimeoutMs, bytesTimeoutMs }

  return async (target, toLocalPath, downloadOptions) => {
    const signedUrl = await signObjectUrl(settings, target)
    const buffer = await fetchSignedBytes(settings, signedUrl)

    settings.logger.debug('download bytes', { bytes: buffer.byteLength, path: target.path })

    if (downloadOptions?.sha256 !== undefined && sha256Hex(buffer) !== downloadOptions.sha256) {
      throw Object.assign(new Error(`attachment sha256 mismatch for ${target.path}`), {
        code: EEngineErrorCode.ATTACHMENT_HASH_MISMATCH,
      })
    }
    await settings.fileStore.writeAtomic(toLocalPath, buffer)
  }
}

// MARK: - Download phases

/** The object's signed URL, under the control deadline. */
async function signObjectUrl(settings: TDownloadSettings, target: { bucket: string; path: string }): Promise<string> {
  const { client, controlTimeoutMs } = settings
  const { data: signed, error } = await withDeadline(
    () => client.storage.from(target.bucket).createSignedUrl(target.path, SIGNED_URL_TTL_SECONDS),
    {
      timeoutMs: controlTimeoutMs,
      onTimeout: () => createTransferTimeoutError({ operation: 'sign', timeoutMs: controlTimeoutMs }),
      setTimer: settings.setTimer,
      clearTimer: settings.clearTimer,
    },
  )

  if (error !== null || signed === null) {
    throw signRefusal(error)
  }
  return signed.signedUrl
}

/** The sign request's failure as supabase-js reports it. */
type TSignError = { status?: number | string; message: string } | null

function signRefusal(error: TSignError): Error {
  const status = storageErrorStatus(error)
  const message = error?.message ?? 'missing'

  if (status === 404) {
    return Object.assign(new Error(`attachment not available: ${message}`), {
      code: ETransferError.notYetAvailable,
      status,
    })
  }

  return Object.assign(
    new Error(`attachment sign failed (${status ?? error?.status ?? 'unknown'}): ${message}`),
    status === undefined ? {} : { status },
  )
}

async function readBytes(response: Awaited<ReturnType<ICreateSignedUrlDownloadOptions['fetchBytes']>>): Promise<ArrayBuffer> {
  if (response.ok) {
    return response.arrayBuffer()
  }
  const body = await response.text?.().catch(() => '')
  const status = storageResponseStatus(response.status, body ?? '')
  const error = Object.assign(new Error(`attachment fetch failed: ${status}`), { status })

  if (status === 404) {
    throw Object.assign(error, { code: ETransferError.notYetAvailable })
  }

  throw error
}

/** A successful fetch only guarantees headers. Keep the deadline until the body settles, even when a reader ignores abort. */
function fetchSignedBytes(settings: TDownloadSettings, signedUrl: string): Promise<ArrayBuffer> {
  const { bytesTimeoutMs } = settings
  const controller = new AbortController()

  return withDeadline(
    async () => readBytes(await settings.fetchBytes(signedUrl, controller.signal)),
    {
      timeoutMs: bytesTimeoutMs,
      onTimeout: () => {
        controller.abort()

        return createTransferTimeoutError({ operation: 'download', timeoutMs: bytesTimeoutMs })
      },
      setTimer: settings.setTimer,
      clearTimer: settings.clearTimer,
    },
  )
}
