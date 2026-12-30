/**
 * A local npm registry over a folder of packed tarballs, so a package manager
 * installs a release as an app does before it is published. A package the folder
 * holds is answered from its tarball, optional platform packages included; every
 * other request goes to the upstream registry.
 */

import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** pnpm refuses a version published within the last day, so every local version carries an old, fixed date. */
const PUBLISHED_AT = '2020-01-01T00:00:00.000Z'

const FORWARDED_HEADERS = ['accept', 'content-type', 'content-encoding']

export interface ILocalPackage {
  name: string
  version: string

  /** The tarball's file name inside the folder. */
  file: string

  manifest: Record<string, unknown>
  shasum: string
  integrity: string
}

export interface IServeNpmRegistryOptions {
  /** The folder of `.tgz` files to publish, one version per package. */
  tarballs: string

  /** The registry that answers for every package the folder does not hold. */
  upstream: string
}

function readLocalPackage(folder: string, file: string): ILocalPackage {
  // A relative name and `cwd`: GNU tar reads a `C:\` path as a remote host.
  const extracted = Bun.spawnSync(['tar', '-xzOf', file, 'package/package.json'], { cwd: folder })

  if (extracted.exitCode !== 0) {
    throw new Error(`tar could not read package/package.json from ${file}: ${extracted.stderr.toString()}`)
  }
  const manifest = JSON.parse(extracted.stdout.toString()) as Record<string, unknown> & { name: string; version: string }
  const bytes = readFileSync(join(folder, file))

  return {
    name: manifest.name,
    version: manifest.version,
    file,
    manifest,
    shasum: createHash('sha1').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  }
}

/** Every tarball of `folder` by package name; two tarballs of one name stop the run. */
export function readLocalPackages(folder: string): Map<string, ILocalPackage> {
  const packages = new Map<string, ILocalPackage>()

  for (const file of readdirSync(folder).filter((name) => name.endsWith('.tgz')).sort()) {
    const local = readLocalPackage(folder, file)

    if (packages.has(local.name)) {
      throw new Error(`${folder} holds two tarballs of ${local.name}`)
    }
    packages.set(local.name, local)
  }
  if (packages.size === 0) {
    throw new Error(`${folder} holds no .tgz file`)
  }
  return packages
}

function buildVersionDocument(local: ILocalPackage, origin: string): Record<string, unknown> {
  return {
    ...local.manifest,
    dist: { tarball: `${origin}/${local.name}/-/${local.file}`, shasum: local.shasum, integrity: local.integrity },
  }
}

function buildPackument(local: ILocalPackage, origin: string): Record<string, unknown> {
  return {
    name: local.name,
    'dist-tags': { latest: local.version },
    versions: { [local.version]: buildVersionDocument(local, origin) },
    time: { created: PUBLISHED_AT, modified: PUBLISHED_AT, [local.version]: PUBLISHED_AT },
  }
}

function answerNotFound(): Response {
  return Response.json({ error: 'Not found' }, { status: 404 })
}

interface ILocalRequest {
  local: ILocalPackage

  /** The path segments after the package name. */
  rest: string[]

  origin: string
  tarballs: string
}

function answerLocal({ local, rest, origin, tarballs }: ILocalRequest): Response {
  const [first, second] = rest

  if (rest.length === 0) {
    return Response.json(buildPackument(local, origin))
  }
  if (rest.length === 1 && (first === local.version || first === 'latest')) {
    return Response.json(buildVersionDocument(local, origin))
  }
  if (rest.length === 2 && first === '-' && second === local.file) {
    return new Response(Bun.file(join(tarballs, local.file)), { headers: { 'content-type': 'application/octet-stream' } })
  }
  return answerNotFound()
}

async function passThrough(request: Request, upstream: string): Promise<Response> {
  const { pathname, search } = new URL(request.url)
  const headers = new Headers()

  for (const name of FORWARDED_HEADERS) {
    const value = request.headers.get(name)

    if (value !== null) {
      headers.set(name, value)
    }
  }
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
  const answer = await fetch(`${upstream}${pathname}${search}`, { method: request.method, headers, body: hasBody ? await request.arrayBuffer() : undefined })
  const contentType = answer.headers.get('content-type')

  return new Response(answer.body, { status: answer.status, headers: contentType === null ? {} : { 'content-type': contentType } })
}

/** Serves the registry on `127.0.0.1`, on a free port. */
export function serveNpmRegistry({ tarballs, upstream }: IServeNpmRegistryOptions): ReturnType<typeof Bun.serve> {
  const packages = readLocalPackages(tarballs)

  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 255,
    fetch: (request) => {
      const url = new URL(request.url)
      // A scoped name arrives as `@scope%2fname` or as `@scope/name`.
      const segments = decodeURIComponent(url.pathname).slice(1).split('/')
      const nameLength = segments[0]?.startsWith('@') ? 2 : 1
      const local = packages.get(segments.slice(0, nameLength).join('/'))

      return local === undefined ? passThrough(request, upstream) : answerLocal({ local, rest: segments.slice(nameLength), origin: url.origin, tarballs })
    },
  })
}
