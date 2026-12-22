import { describe, expect, test } from 'bun:test'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { EEngineErrorCode, sha256Hex, type IFileStore } from '@kizunasync/core'
import { createSupabaseTransfer } from './transfer-supabase'

const target = { bucket: 'art', path: 'owner/row/ink.bin' }
const digest = sha256Hex(new Uint8Array([7, 5]))
const createdAt = '2026-12-01T00:00:00Z'
const current = { name: target.path, version: 'revision', created_at: createdAt, archived_at: null, is_versioned: true, is_delete_marker: false, metadata: { size: 2 } }
const marker = { ...current, version: 'marker', is_delete_marker: true, metadata: null }
const older = { ...current, archived_at: '2026-12-02T00:00:00Z' }
const page = { objects: [marker, older], folders: [], hasNext: false }
const store = {} as IFileStore

function fixture(answer: unknown = page, confirmations: unknown = [{ sha256: digest }]) {
  const requests: { route: string; body: unknown }[] = []
  let visible = true
  const client = createClient('https://fixture.invalid', 'anon', {
    accessToken: async () => 'caller',
    global: {
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const route = new URL(input instanceof Request ? input.url : input).pathname

        requests.push({ route, body: JSON.parse(String(init?.body)) })

        if (route === '/rest/v1/rpc/attachment_metadata') return Response.json(visible ? confirmations : [])

        if (route === '/storage/v1/object/list-v2/art') return Response.json(answer)

        if (route === '/storage/v1/object/sign/art/owner/row/ink.bin') {
          return Response.json({ statusCode: '404', error: 'not_found', message: 'not found' }, { status: 400 })
        }
        throw new Error('unexpected request')
      }) as typeof fetch,
    },
  })

  return {
    transfer: createSupabaseTransfer({ client, fileStore: store }),
    requests,
    revoke: () => { visible = false },
  }
}

describe('Supabase attachment versions', () => {
  test('requests one exact path, keeps delete markers and passes the opaque next cursor', async () => {
    const { transfer, requests } = fixture({ ...page, hasNext: true, nextCursor: 'opaque_2' })
    const history = await transfer.listVersions(target, { limit: 2, cursor: 'opaque_1' })

    expect(requests).toEqual([
      { route: '/rest/v1/rpc/attachment_metadata', body: { p_bucket_id: 'art', p_object_path: target.path } },
      { route: '/storage/v1/object/list-v2/art', body: {
        prefix: target.path, exactMatch: true, with_delimiter: false, noncurrentVersions: 'include',
        deleteMarkers: 'include', limit: 2, cursor: 'opaque_1',
      } },
    ])
    expect(history).toEqual({
      versions: [
        { versionId: 'marker', createdAt, archivedAt: null, isVersioned: true, isDeleteMarker: true, size: null },
        { versionId: 'revision', createdAt, archivedAt: older.archived_at, isVersioned: true, isDeleteMarker: false, size: 2 },
      ],
      nextCursor: 'opaque_2',
    })
  })

  test('checks metadata again on every page and stops when the row becomes inaccessible', async () => {
    const { transfer, requests, revoke } = fixture()

    expect((await transfer.listVersions(target)).nextCursor).toBeNull()
    revoke()
    await expect(transfer.listVersions(target, { cursor: 'another' })).rejects.toMatchObject({ code: EEngineErrorCode.ATTACHMENT_UNVERIFIED })
    expect(requests).toHaveLength(3)
    expect(requests[2]?.route).toBe('/rest/v1/rpc/attachment_metadata')
  })

  test('never requests a history page if the confirmation is missing or malformed', async () => {
    for (const confirmation of [[], [{}], [{ sha256: null }], [{ sha256: 'invalid' }]]) {
      const { transfer, requests } = fixture(page, confirmation)

      await expect(transfer.listVersions(target)).rejects.toMatchObject({ code: EEngineErrorCode.ATTACHMENT_UNVERIFIED })
      expect(requests).toHaveLength(1)
    }
  })

  test('rejects sibling paths, incomplete responses, duplicate versions and broken pagination', async () => {
    for (const result of [
      { ...page, objects: [{ ...current, name: target.path + '-copy' }] },
      { ...page, objects: [{ ...current, version: '  ' }] },
      { ...page, objects: [{ ...current, is_delete_marker: undefined }] },
      { ...page, objects: [older, older] },
      { ...page, folders: [{ name: 'neighbor' }] },
      { ...page, hasNext: true },
      { ...page, hasNext: true, nextCursor: 'current' },
    ]) {
      await expect(fixture(result).transfer.listVersions(target, { cursor: 'current' })).rejects.toMatchObject({
        code: EEngineErrorCode.ATTACHMENT_UNVERIFIED,
      })
    }
  })

  test('an empty key, invalid page size or unsupported SDK makes no request', async () => {
    const { transfer, requests } = fixture()

    for (const limit of [0, 1.5, 101]) {
      await expect(transfer.listVersions(target, { limit })).rejects.toThrow()
    }
    await expect(transfer.listVersions({ ...target, path: '' })).rejects.toThrow()
    expect(requests).toHaveLength(0)
    const client = { schema: () => ({}), storage: { from: () => ({}) } } as unknown as SupabaseClient
    const legacy = createSupabaseTransfer({ client, fileStore: store })

    await expect(legacy.listVersions(target)).rejects.toThrow('2.116')
  })

  test('sends the version through storage-js and reports an inaccessible version without reading the latest bytes', async () => {
    const { transfer, requests } = fixture()

    await expect(transfer.download(target, 'local', { sha256: digest, versionId: 'old' })).rejects.toMatchObject({
      code: EEngineErrorCode.ATTACHMENT_UNVERIFIED, status: 404,
    })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.body).toMatchObject({ versionId: 'old' })
  })
})
