/**
 * Which answers of the resumable-upload offset probe raise ATTACHMENT_UPLOAD_EXPIRED: the real client against a fake
 * host, compared with the row for the code on each page that explains it. A resumed upload keeps two of them from its caller.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tusUpload } from '@kizunasync/supabase'
import { tusHeadOffset } from '@kizunasync/supabase/tus-client'
import { REPO_ROOT } from './doc-code-blocks'
import { splitCells } from './markdown-tables'

const PAGES = ['docs/reference/status-taxonomy.md', 'docs/reference/javascript/tus-upload.md', 'docs/reference/javascript/create-supabase-transfer.md']

const CODE = 'ATTACHMENT_UPLOAD_EXPIRED'
const ENDPOINT = 'https://abc.storage.supabase.co/storage/v1/upload/resumable'
const SESSION = 'https://abc.storage.supabase.co/files/existing-1'
const FRESH_SESSION = 'https://abc.storage.supabase.co/files/created-1'

const listStatuses = (first: number, count: number): number[] => Array.from({ length: count }, (_, index) => first + index)

/** The statuses the first sentence of a row's condition names: each three-digit literal, and every status of a `4xx` or `5xx` class. */
function readNamedStatuses(page: string): number[] {
  const row = readFileSync(join(REPO_ROOT, page), 'utf8').split('\n').find((line) => line.startsWith(`| \`${CODE}\``)) ?? ''
  const condition = (splitCells(row)[1] ?? '').split(/(?<=\.) /)[0] ?? ''
  const named = [...condition.matchAll(/`([45](?:\d\d|xx))`/g)].flatMap((match) => {
    const status = match[1] ?? ''

    return status.endsWith('xx') ? listStatuses(Number(status[0]) * 100, 100) : [Number(status)]
  })

  return [...new Set(named)].sort((left, right) => left - right)
}

async function listRaisingStatuses(statuses: number[]): Promise<number[]> {
  const originalFetch = globalThis.fetch
  const raising: number[] = []

  try {
    for (const status of statuses) {
      globalThis.fetch = (async () => new Response(null, { status })) as unknown as typeof fetch

      await tusHeadOffset(SESSION, 't').catch((error: { code?: unknown }) => {
        if (error.code === CODE) {
          raising.push(status)
        }
      })
    }
  } finally {
    globalThis.fetch = originalFetch
  }

  return raising
}

/** A host that answers the offset probe with `status`, opens a new session, and takes every byte sent to it. */
const answerProbeWith = (status: number): typeof fetch =>
  (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'HEAD') {
      return new Response(null, { status })
    }
    if (init?.method === 'POST') {
      return new Response(null, { status: 201, headers: { Location: FRESH_SESSION } })
    }

    return new Response(null, { status: 204, headers: { 'Upload-Offset': String((init?.body as Uint8Array).byteLength) } })
  }) as typeof fetch

/** What the caller of a resumed upload gets for each probe answer: the session it wrote into, or the error code. */
async function listResumeOutcomes(statuses: number[]): Promise<Array<{ status: number; outcome: unknown }>> {
  const originalFetch = globalThis.fetch
  const outcomes: Array<{ status: number; outcome: unknown }> = []
  const upload = { endpoint: ENDPOINT, resumeUrl: SESSION, accessToken: 't', bucket: 'b', objectName: 'o', contentType: 'application/octet-stream', data: new Uint8Array(8) }

  try {
    for (const status of statuses) {
      globalThis.fetch = answerProbeWith(status)

      const outcome = await tusUpload(upload).then(
        (result) => result.uploadUrl,
        (error: { code?: unknown }) => error.code,
      )

      outcomes.push({ status, outcome })
    }
  } finally {
    globalThis.fetch = originalFetch
  }

  return outcomes
}

describe(CODE, () => {
  test('the pages that explain ATTACHMENT_UPLOAD_EXPIRED name the statuses that raise it', async () => {
    const raising = await listRaisingStatuses(listStatuses(400, 200))

    expect(raising.length).toBeGreaterThan(0)

    for (const page of PAGES) {
      expect({ page, statuses: readNamedStatuses(page) }).toEqual({ page, statuses: raising })
    }

    const refusals = listStatuses(400, 100)

    expect(await listResumeOutcomes(refusals)).toEqual(refusals.map((status) => ({ status, outcome: status === 404 || status === 410 ? FRESH_SESSION : CODE })))
  })
})
