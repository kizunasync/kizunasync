/// <reference types="bun" />
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { serveNpmRegistry } from './npm-registry'

interface IDist {
  tarball: string
  shasum: string
  integrity: string
}

interface IVersionDocument {
  name: string
  version: string
  os?: string[]
  dist: IDist
}

interface IPackument {
  name: string
  'dist-tags': { latest: string }
  versions: Record<string, IVersionDocument>
  time: Record<string, string>
}

const PLATFORM = '@kizunasync/linux-x64-gnu'
const ROOT = mkdtempSync(join(tmpdir(), 'kizunasync-registry-test-'))
const TARBALLS = join(ROOT, 'tarballs')

const packFixture = (file: string, manifest: Record<string, unknown>): void => {
  const source = join(ROOT, file.replace(/\.tgz$/, ''))

  mkdirSync(join(source, 'package'), { recursive: true })
  writeFileSync(join(source, 'package/package.json'), JSON.stringify(manifest))

  const packed = Bun.spawnSync(['tar', '-czf', join('..', 'tarballs', file), 'package'], { cwd: source })

  if (packed.exitCode !== 0) {
    throw new Error(packed.stderr.toString())
  }
}

let upstream: ReturnType<typeof Bun.serve>
let registry: ReturnType<typeof serveNpmRegistry>

const get = (path: string, init?: RequestInit): Promise<Response> => fetch(`http://127.0.0.1:${registry.port}${path}`, init)

const getPackument = async (path: string): Promise<IPackument> => (await (await get(path)).json()) as IPackument

beforeAll(() => {
  mkdirSync(TARBALLS, { recursive: true })
  packFixture('kizunasync-1.2.3.tgz', { name: 'kizunasync', version: '1.2.3' })
  packFixture('kizunasync-linux-x64-gnu-1.2.3.tgz', { name: PLATFORM, version: '1.2.3', os: ['linux'] })
  upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      const { pathname, search } = new URL(request.url)

      return new Response(`${request.method} ${pathname}${search} ${request.headers.get('accept')} ${await request.text()}`, { status: 203, headers: { 'content-type': 'text/x-upstream' } })
    },
  })
  registry = serveNpmRegistry({ tarballs: TARBALLS, upstream: `http://127.0.0.1:${upstream.port}` })
})

afterAll(async () => {
  await registry.stop(true)
  await upstream.stop(true)
  rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 })
})

describe('local packument', () => {
  test('names the version and the hashes of the tarball bytes', async () => {
    const document = await getPackument('/kizunasync')
    const bytes = readFileSync(join(TARBALLS, 'kizunasync-1.2.3.tgz'))

    expect(document.name).toBe('kizunasync')
    expect(document['dist-tags']).toEqual({ latest: '1.2.3' })
    expect(Object.keys(document.versions)).toEqual(['1.2.3'])
    expect(document.versions['1.2.3']?.dist).toEqual({
      tarball: `http://127.0.0.1:${registry.port}/kizunasync/-/kizunasync-1.2.3.tgz`,
      shasum: createHash('sha1').update(bytes).digest('hex'),
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    })
    expect(Date.parse(document.time['1.2.3'] ?? '')).toBeLessThan(Date.parse('2021-01-01'))
  })

  test.each(['/@kizunasync%2flinux-x64-gnu', '/@kizunasync%2Flinux-x64-gnu', '/@kizunasync/linux-x64-gnu'])('answers the scoped name asked as %s with the manifest of its tarball', async (path) => {
    const document = await getPackument(path)

    expect(document.name).toBe(PLATFORM)
    expect(document.versions['1.2.3']?.os).toEqual(['linux'])
    expect(document.versions['1.2.3']?.dist.tarball).toEndWith(`/${PLATFORM}/-/kizunasync-linux-x64-gnu-1.2.3.tgz`)
  })

  test.each(['/kizunasync/9.9.9', '/kizunasync/-/kizunasync-9.9.9.tgz'])('refuses %s, a version the folder does not hold, without asking upstream', async (path) => {
    expect((await get(path)).status).toBe(404)
  })

  test('serves the tarball bytes at the address the packument gives', async () => {
    const document = await getPackument('/@kizunasync%2flinux-x64-gnu')
    const served = await (await fetch(document.versions['1.2.3']?.dist.tarball ?? '')).arrayBuffer()

    expect(Buffer.from(served).equals(readFileSync(join(TARBALLS, 'kizunasync-linux-x64-gnu-1.2.3.tgz')))).toBe(true)
  })
})

describe('pass-through', () => {
  test('gives back the status, content type and body of the upstream registry', async () => {
    const answer = await get('/react?write=true', { headers: { accept: 'application/vnd.npm.install-v1+json' } })

    expect(answer.status).toBe(203)
    expect(answer.headers.get('content-type')).toBe('text/x-upstream')
    expect(await answer.text()).toBe('GET /react?write=true application/vnd.npm.install-v1+json ')
  })

  test('forwards a scoped name encoded as the client sent it, and the body of a POST', async () => {
    const answer = await get('/@supabase%2fsupabase-js', { method: 'POST', headers: { accept: 'a/b' }, body: 'payload' })

    expect(await answer.text()).toBe('POST /@supabase%2fsupabase-js a/b payload')
  })
})
