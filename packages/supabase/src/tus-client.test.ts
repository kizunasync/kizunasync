/// <reference types="bun" />
import { describe, expect, test } from 'bun:test'
import { ETransferError } from '@kizunasync/core'
import { createTusServer, failureOf, HANG_GUARD_MS, withFetch } from './test-helpers'
import { SINGLE_SHOT_MAX_BYTES, TUS_CHUNK_SIZE, resolveTusLocation, tusEndpointFromSupabaseUrl, tusHeadOffset, tusPatchAll, tusUpload } from './tus-client'

describe('tus client', () => {
  test('only explicit upserts overwrite on create, each PATCH and resume', async () => {
    const endpoint = 'https://storage.example/upload/resumable'
    const session = endpoint + '/session'

    for (const upsert of [true, false, undefined]) {
      const data = new Uint8Array(TUS_CHUNK_SIZE + 1)
      const args = { endpoint, accessToken: 'test', bucket: 'media', objectName: 'work.bin', contentType: 'application/octet-stream', data, upsert }
      const calls: Array<[string, string | null]> = []
      const respond = async (_url: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        const method = init?.method ?? 'GET'

        calls.push([method, headers.get('x-upsert')])

        if (method === 'POST') {
          return new Response(null, { status: 201, headers: { Location: session } })
        }
        if (method === 'HEAD') {
          const metadata = 'objectName ' + btoa(args.objectName) + ',bucketName ' + btoa(args.bucket)

          return new Response(null, { headers: { 'Upload-Length': String(data.length), 'Upload-Offset': String(TUS_CHUNK_SIZE), 'Upload-Metadata': metadata } })
        }
        const end = Number(headers.get('Upload-Offset')) + Number(headers.get('Content-Length'))

        return new Response(null, { status: 204, headers: { 'Upload-Offset': String(end) } })
      }

      await withFetch(respond, async () => {
        await tusUpload(args)
        await tusUpload({ ...args, resumeUrl: session })
      })
      const value = upsert === true ? 'true' : null

      expect(calls).toEqual([['POST', value], ['PATCH', value], ['PATCH', value], ['HEAD', null], ['PATCH', value]])
    }
  })

  test('threshold constants match Supabase 6 MiB policy', () => {
    expect(TUS_CHUNK_SIZE).toBe(6 * 1024 * 1024)
    expect(SINGLE_SHOT_MAX_BYTES).toBe(TUS_CHUNK_SIZE)
  })

  test('tusEndpointFromSupabaseUrl rewrites project host to storage host', () => {
    expect(tusEndpointFromSupabaseUrl('https://abc.supabase.co')).toBe(
      'https://abc.storage.supabase.co/storage/v1/upload/resumable',
    )
    expect(tusEndpointFromSupabaseUrl('https://abc.supabase.co/')).toBe(
      'https://abc.storage.supabase.co/storage/v1/upload/resumable',
    )
  })

  test('resolveTusLocation joins relative paths and rejects a foreign origin', () => {
    const endpoint = 'https://abc.storage.supabase.co/storage/v1/upload/resumable'

    expect(resolveTusLocation(endpoint, '/files/upload-1')).toBe(
      'https://abc.storage.supabase.co/files/upload-1',
    )
    expect(resolveTusLocation(endpoint, 'https://abc.storage.supabase.co/files/upload-1')).toBe(
      'https://abc.storage.supabase.co/files/upload-1',
    )
    expect(() => resolveTusLocation(endpoint, 'https://evil.example/steal')).toThrow(
      /origin mismatch/,
    )
  })

  test('tusEndpointFromSupabaseUrl keeps custom domains on rest path', () => {
    expect(tusEndpointFromSupabaseUrl('https://db.example.com')).toBe(
      'https://db.example.com/storage/v1/upload/resumable',
    )
  })

  test('tusUpload creates session and PATCHes chunks against a fake server', async () => {
    const total = 10
    const data = new Uint8Array(total).fill(7)
    const server = createTusServer({ location: 'https://abc.storage.supabase.co/files/upload-1' })

    await withFetch(server.fetch, async () => {
      const result = await tusUpload({
        endpoint: 'https://abc.storage.supabase.co/storage/v1/upload/resumable',
        accessToken: 'tok',
        bucket: 'media',
        objectName: 'u1/p1.bin',
        contentType: 'application/octet-stream',
        data,
        // Force multi-chunk by lowering effective path: data is small so one PATCH
      })

      expect(result.uploadUrl).toContain('upload-1')
      expect(result.bytesUploaded).toBe(total)
      expect(server.chunks.reduce((a, b) => a + b, 0)).toBe(total)
    })
  })

  test('tusUpload resumes from fingerprint offset', async () => {
    const data = new Uint8Array(8).fill(1)
    const server = createTusServer({ location: 'https://x/files/existing', offset: 4, length: data.byteLength })

    await withFetch(server.fetch, async () => {
      const result = await tusUpload({
        endpoint: 'https://x/storage/v1/upload/resumable',
        accessToken: 't',
        bucket: 'b',
        objectName: 'o',
        contentType: 'application/octet-stream',
        data,
        resumeUrl: 'https://x/files/existing',
      })

      expect(result.bytesUploaded).toBe(8)
      expect(result.uploadUrl).toBe('https://x/files/existing')
      expect(server.calls.map((call) => call.method)).toEqual(['HEAD', 'PATCH'])
    })
  })

  test('tusPatchAll throws when a 409 HEAD offset is not a number', async () => {
    const respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase()

      if (method === 'PATCH') {
        return new Response(null, { status: 409 })
      }
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'Upload-Offset': 'nope' },
        })
      }
      return new Response('no', { status: 500 })
    }

    await withFetch(respond, async () => {
      await expect(
        tusPatchAll({ uploadUrl: 'https://x/files/u', accessToken: 't', data: new Uint8Array(8), startOffset: 0 }),
      ).rejects.toThrow(/non-numeric Upload-Offset/)
    })
  })

  test('tusPatchAll throws when a 409 HEAD does not advance', async () => {
    const respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase()

      if (method === 'PATCH') {
        return new Response(null, { status: 409 })
      }
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'Upload-Offset': '0', 'Upload-Length': '8' },
        })
      }
      return new Response('no', { status: 500 })
    }

    await withFetch(respond, async () => {
      await expect(
        tusPatchAll({ uploadUrl: 'https://x/files/u', accessToken: 't', data: new Uint8Array(8), startOffset: 0 }),
      ).rejects.toThrow(/409 did not advance offset/)
    })
  })
})

// MARK: - tusPatchAll timeout

describe('tusPatchAll timeout', () => {
  test(
    'a stalled PATCH throws timedOut, and a later HEAD + PATCH resumes from the session URL',
    async () => {
      const uploadUrl = 'https://x/files/stall'
      let offset = 0
      let patchAttempt = 0
      const respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const method = (init?.method ?? 'GET').toUpperCase()

        if (method === 'HEAD') {
          return new Response(null, { status: 200, headers: { 'Upload-Offset': String(offset) } })
        }
        if (method === 'PATCH') {
          patchAttempt += 1

          if (patchAttempt === 1) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
              })
            })
          }
          const body = init?.body as Uint8Array

          offset += body.byteLength

          return new Response(null, { status: 204, headers: { 'Upload-Offset': String(offset) } })
        }
        return new Response('unexpected', { status: 500 })
      }

      await withFetch(respond, async () => {
        const data = new Uint8Array(8).fill(1)

        const failure = await tusPatchAll({
          uploadUrl,
          accessToken: 't',
          data,
          startOffset: 0,
          requestOptions: { timeoutMs: 10 },
        }).then(
          () => null,
          (error: unknown) => error,
        )

        expect((failure as { code?: string }).code).toBe(ETransferError.timedOut)
        expect(offset).toBe(0) // nothing landed server-side from the stalled attempt

        // Resume: the caller re-probes the offset and retries the PATCH against the SAME session URL: the timeout above never invalidated it.
        const probed = await tusHeadOffset(uploadUrl, 't')

        expect(probed).toBe(0)
        const result = await tusPatchAll({ uploadUrl, accessToken: 't', data, startOffset: probed })

        expect(result).toBe(8)
      })
    },
    HANG_GUARD_MS,
  )
})

// MARK: - Resume and refusals

/**
 * A fake TUS host: `head` answers the offset probe of `existing`, a create
 * opens `created`, and every PATCH lands whole. Each request is recorded as
 * `METHOD url`.
 */
const fakeTusHost = (head: () => Response) => {
  const requests: string[] = []
  const created = 'https://abc.storage.supabase.co/files/created-1'
  let offset = 0
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()

    requests.push(`${method} ${url}`)

    if (method === 'HEAD') {
      return head()
    }
    if (method === 'POST') {
      return new Response(null, { status: 201, headers: { Location: created } })
    }
    if (method === 'PATCH') {
      offset += (init?.body as Uint8Array).byteLength

      return new Response(null, { status: 204, headers: { 'Upload-Offset': String(offset) } })
    }
    return new Response('unexpected', { status: 500 })
  }) as typeof fetch

  return { requests, created, fetchImpl }
}

const ENDPOINT = 'https://abc.storage.supabase.co/storage/v1/upload/resumable'
const EXISTING = 'https://abc.storage.supabase.co/files/existing-1'

const resumeUpload = (resumeUrl: string) =>
  tusUpload({
    endpoint: ENDPOINT,
    accessToken: 't',
    bucket: 'b',
    objectName: 'o',
    contentType: 'application/octet-stream',
    data: new Uint8Array(8).fill(3),
    resumeUrl,
  })

describe('tus resume and refusals', () => {
  test('a session the probe says is gone (404/410) is replaced by a new one', async () => {
    for (const status of [404, 410]) {
      const host = fakeTusHost(() => new Response(null, { status }))
      const result = await withFetch(host.fetchImpl, () => resumeUpload(EXISTING))

      expect(result).toEqual({ uploadUrl: host.created, bytesUploaded: 8 })
    }
  })

  test('any other refused probe drops the session: the upload-expired code and the status, no new session', async () => {
    const host = fakeTusHost(() => new Response(null, { status: 403 }))
    const { code, status } = await withFetch(host.fetchImpl, () => failureOf(resumeUpload(EXISTING)))

    expect({ code, status }).toEqual({ code: ETransferError.expired, status: 403 })
    expect(host.requests).toEqual([`HEAD ${EXISTING}`])
  })

  test('a server error on the probe carries its status and keeps the session', async () => {
    const host = fakeTusHost(() => new Response(null, { status: 503 }))
    const { code, status } = await withFetch(host.fetchImpl, () => failureOf(resumeUpload(EXISTING)))

    expect({ code, status }).toEqual({ code: undefined, status: 503 })
  })

  test('a persisted session on another origin is never contacted: a new session replaces it', async () => {
    const host = fakeTusHost(() => new Response(null, { status: 200, headers: { 'Upload-Offset': '0', 'Upload-Length': '8' } }))
    const result = await withFetch(host.fetchImpl, () => resumeUpload('https://evil.example/files/stolen'))

    expect(result.uploadUrl).toBe(host.created)
    expect(host.requests.some((request) => request.includes('evil.example'))).toBe(false)
  })

  test('an overwrite starts fresh when the session cannot prove it belongs to this key', async () => {
    for (const metadata of [null, 'bucketName Yg==,objectName ZQ==', 'bucketName eA==,objectName bw==', 'bucketName Yg==,objectName bw==,objectName ZQ==']) {
      const headers = new Headers({ 'Upload-Offset': '8', 'Upload-Length': '8' })

      if (metadata !== null) {
        headers.set('Upload-Metadata', metadata)
      }
      const host = fakeTusHost(() => new Response(null, { headers }))
      const result = await withFetch(host.fetchImpl, () => tusUpload({
        endpoint: ENDPOINT, accessToken: 't', bucket: 'b', objectName: 'o',
        contentType: 'application/octet-stream', data: new Uint8Array(8), upsert: true, resumeUrl: EXISTING,
      }))

      expect(result).toEqual({ uploadUrl: host.created, bytesUploaded: 8 })
      expect(host.requests).toEqual(['HEAD ' + EXISTING, 'POST ' + ENDPOINT, 'PATCH ' + host.created])
    }
  })

  test('impossible offsets from a probe or a PATCH cannot acknowledge bytes', async () => {
    for (const offset of ['9', '0.5', '1e2']) {
      const headers = { 'Upload-Offset': offset, 'Upload-Length': '8' }
      const fetchImpl = (async () => new Response(null, { status: 204, headers })) as unknown as typeof fetch

      await expect(withFetch(fetchImpl, () => resumeUpload(EXISTING))).rejects.toThrow(/offset/i)
      await expect(withFetch(fetchImpl, () => tusPatchAll({
        uploadUrl: EXISTING, accessToken: 't', data: new Uint8Array(8), startOffset: 0,
      }))).rejects.toThrow(/offset/i)
    }
  })

  test('a persisted session that declares another length, or none, is replaced by a new one', async () => {
    const headersVariants: Record<string, string>[] = [{ 'Upload-Offset': '0', 'Upload-Length': '7' }, { 'Upload-Offset': '0' }]

    for (const headers of headersVariants) {
      const host = fakeTusHost(() => new Response(null, { status: 200, headers }))
      const result = await withFetch(host.fetchImpl, () => resumeUpload(EXISTING))

      expect(result).toEqual({ uploadUrl: host.created, bytesUploaded: 8 })
    }
  })

  test('a refused PATCH and a refused create carry their status', async () => {
    const refusedPatch = (async (_input: RequestInfo | URL, init?: RequestInit) =>
      (init?.method ?? 'GET').toUpperCase() === 'PATCH'
        ? new Response('no', { status: 403 })
        : new Response(null, { status: 200, headers: { 'Upload-Offset': '0', 'Upload-Length': '8' } })) as typeof fetch
    const refusedCreate = (async () => new Response('no', { status: 400 })) as unknown as typeof fetch

    const patched = await withFetch(refusedPatch, () => failureOf(resumeUpload(EXISTING)))
    const created = await withFetch(refusedCreate, () =>
      failureOf(
        tusUpload({ endpoint: ENDPOINT, accessToken: 't', bucket: 'b', objectName: 'o', contentType: 'x', data: new Uint8Array(8) }),
      ),
    )

    expect({ code: patched.code, status: patched.status }).toEqual({ code: undefined, status: 403 })
    expect({ code: created.code, status: created.status }).toEqual({ code: undefined, status: 400 })
  })

  test('a refusal whose body names the status Storage means carries that status', async () => {
    const storageRefusal = (statusCode: string, code: string): Response =>
      new Response(JSON.stringify({ statusCode, code, error: code, message: 'refused' }), { status: 400 })
    const refusingPatchWith = (refusal: () => Response) =>
      (async (_input: RequestInfo | URL, init?: RequestInit) =>
        (init?.method ?? 'GET').toUpperCase() === 'PATCH'
          ? refusal()
          : new Response(null, { status: 200, headers: { 'Upload-Offset': '0', 'Upload-Length': '8' } })) as typeof fetch
    const create = () =>
      failureOf(tusUpload({ endpoint: ENDPOINT, accessToken: 't', bucket: 'b', objectName: 'o', contentType: 'x', data: new Uint8Array(8) }))

    const patched = await withFetch(refusingPatchWith(() => storageRefusal('401', 'Unauthorized')), () => failureOf(resumeUpload(EXISTING)))
    const denied = await withFetch((async () => storageRefusal('403', 'AccessDenied')) as unknown as typeof fetch, create)
    const expired = await withFetch((async () => storageRefusal('400', 'InvalidJWT')) as unknown as typeof fetch, create)

    expect({ code: patched.code, status: patched.status }).toEqual({ code: undefined, status: 401 })
    expect({ code: denied.code, status: denied.status }).toEqual({ code: undefined, status: 403 })
    expect({ code: expired.code, status: expired.status }).toEqual({ code: undefined, status: 401 })
  })

  test('a conflict re-probe the host refuses drops the session', async () => {
    const conflicted = (async (_input: RequestInfo | URL, init?: RequestInit) =>
      (init?.method ?? 'GET').toUpperCase() === 'PATCH'
        ? new Response(null, { status: 409 })
        : new Response(null, { status: 403 })) as typeof fetch
    const { code, status } = await withFetch(conflicted, () =>
      failureOf(tusPatchAll({ uploadUrl: EXISTING, accessToken: 't', data: new Uint8Array(8), startOffset: 0 })),
    )

    expect({ code, status }).toEqual({ code: ETransferError.expired, status: 403 })
  })
})
