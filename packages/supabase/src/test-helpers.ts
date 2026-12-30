/** Fixtures for the transfer, TUS and client suites of this package. */

/** Cap for every test that awaits a transfer, so one that never terminates fails instead of hanging the suite. */
export const HANG_GUARD_MS = 5_000

/** Runs `body` with `globalThis.fetch` replaced, and always puts it back. */
export async function withFetch<T>(fake: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>, body: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch

  globalThis.fetch = fake as typeof fetch

  try {
    return await body()
  } finally {
    globalThis.fetch = original
  }
}

export interface IFailure {
  code?: unknown
  status?: unknown
  message?: unknown
}

/** What a rejection carries; an empty object when the promise resolves. */
export function failureOf(pending: Promise<unknown>): Promise<IFailure> {
  return pending.then(
    () => ({}),
    ({ code, status, message }: IFailure) => ({ code, status, message }),
  )
}

/** A TUS endpoint: POST answers `location`, HEAD the offset, PATCH advances it by the body length. */
export function createTusServer(options: { location: string; offset?: number; length?: number }): { fetch: Parameters<typeof withFetch>[0]; calls: Array<{ method: string; url: string }>; chunks: number[]; offset: () => number } {
  const calls: Array<{ method: string; url: string }> = []
  const chunks: number[] = []
  const declared: Record<string, string> = options.length === undefined ? {} : { 'Upload-Length': String(options.length) }
  let offset = options.offset ?? 0
  const answer: Parameters<typeof withFetch>[0] = async (input, init) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()

    calls.push({ method, url })

    if (method === 'POST' && url.includes('/upload/resumable')) {
      return new Response(null, { status: 201, headers: { Location: options.location } })
    }
    if (method === 'HEAD' && url === options.location) {
      return new Response(null, { status: 200, headers: { 'Upload-Offset': String(offset), ...declared } })
    }
    if (method === 'PATCH' && url === options.location) {
      const sent = (init?.body as Uint8Array).byteLength

      chunks.push(sent)
      offset += sent

      return new Response(null, { status: 204, headers: { 'Upload-Offset': String(offset) } })
    }
    return new Response('unexpected', { status: 500 })
  }

  return { fetch: answer, calls, chunks, offset: () => offset }
}
