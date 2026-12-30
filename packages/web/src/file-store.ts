/**
 * @kizunasync/web file store: the content-addressed OPFS sandbox.
 *
 * The IFileStore for the browser. Attachment bytes live in OPFS under
 * `kizunasync-attachments/`, a subtree separate from the SQLite VFS: an
 * attachment write never contends with the DB's exclusive handle. Building the
 * store touches no storage, so an app can build it at module scope, even in a
 * render pass that has no OPFS. The first operation opens the subtree; where
 * OPFS is missing or refused, every operation fails with STORE_UNAVAILABLE.
 * writeAtomic relies on OPFS createWritable's commit-on-close behavior; the
 * repository does not run a forced-browser-termination test for it. Paths are
 * opaque keys ('/'-nested into OPFS dirs). importFromUri reads an
 * externally-picked file (a blob:/http object URL) via fetch, the
 * platform-specific read kept behind the port. A blob URL has the origin of the
 * app and the bytes may be another user's, so toUri types each URL from a fixed
 * list of inert types. Object URLs are cached per path and type, and revoked on
 * delete or rewrite.
 */

// MARK: - @kizunasync/web file store

import { contentKey, createSha256, EEngineErrorCode, sha256Hex, TEngineError, type IFileStat, type IFileStore } from '@kizunasync/core'

const ROOT_DIR = 'kizunasync-attachments'
/** SubtleCrypto buffers the entire input. Stream larger files through the incremental hasher. */
const MAX_DIGEST_BYTES = 1024 * 1024

/** A `.` or `..` path segment, which would resolve a key outside the attachment subtree. */
const ESCAPING_SEGMENT = /^\.{1,2}$/

/** A backslash or a percent escape, either of which could stand for an escaping segment. */
const ESCAPING_CHARACTER = /[\\%]/

/** Types a browser shows or plays without running anything in them. */
export const INERT_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/heic',
  'image/heif',
  'image/x-icon',
  'audio/mpeg',
  'audio/mp4',
  'audio/x-m4a',
  'audio/aac',
  'audio/wav',
  'audio/x-wav',
  'audio/webm',
  'audio/ogg',
  'audio/flac',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/3gpp',
  'video/mpeg',
  'application/pdf',
])

/** The type a URL is served with: the declared one when it is inert, else plain text. Never octet-stream, under which WebKit runs HTML. */
const chooseInertType = (contentType: string | null | undefined): string => {
  const type = (contentType ?? '').split(';', 1).join('').trim().toLowerCase()

  return INERT_TYPES.has(type) ? type : 'text/plain'
}

const splitPath = (path: string): { dirs: string[]; name: string } => {
  if (ESCAPING_CHARACTER.test(path) || path.split('/').some((segment) => ESCAPING_SEGMENT.test(segment))) {
    throw new Error(`kizunasync/web file store: path leaves the attachment root: ${path}`)
  }
  const parts = path.split('/').filter((part) => part.length > 0)
  const name = parts.pop()

  if (name === undefined) {
    throw new Error(`kizunasync/web file store: empty path`)
  }
  return { dirs: parts, name }
}

/** What every operation below reads: the attachment subtree and the object URLs handed out, by path and then by type. */
interface IWebFileStoreState {
  root: FileSystemDirectoryHandle
  uriCache: Map<string, Map<string, string>>
}

export function createWebFileStore(): IFileStore {
  let opened: Promise<IWebFileStoreState> | undefined
  // Every operation opens the subtree first, so where OPFS is missing each one fails the same typed way before it reads its arguments.
  const open = (): Promise<IWebFileStoreState> => {
    opened ??= openAttachmentRoot().then((root) => ({ root, uriCache: new Map() }), (error: unknown) => {
      opened = undefined

      throw error
    })

    return opened
  }

  return {
    capabilities: { atomicRename: true, streams: true, quota: true, contentUris: true },
    writeAtomic: async (path, data) => writeAtomic(await open(), { path, data }),
    read: async (path) => (await getFile(await open(), path)).arrayBuffer(),
    readRange: async (path, offset, length) =>
      (await getFile(await open(), path)).slice(offset, offset + length).arrayBuffer(),
    exists: async (path) => (await fileHandle(await open(), { path, create: false })) !== null,
    stat: async (path) => statFile(await open(), path),
    delete: async (path) => deleteFile(await open(), path),
    list: async (prefix) => listPrefix(await open(), prefix),
    sha256: async (path) => hashFile(await open(), path),
    importFromUri: async (uri, replicaHash) => importFromUri(await open(), uri, replicaHash),
    toUri: async (path, contentType) => toUri(await open(), { path, contentType }),
  }
}

// MARK: - Handles

/** The `kizunasync-attachments/` directory, or STORE_UNAVAILABLE where OPFS is missing or refused. */
async function openAttachmentRoot(): Promise<FileSystemDirectoryHandle> {
  const storage = (globalThis as { navigator?: Navigator & { storage?: StorageManager } }).navigator?.storage

  if (storage?.getDirectory === undefined) {
    throw new TEngineError(EEngineErrorCode.STORE_UNAVAILABLE, 'kizunasync/web file store: OPFS is unavailable in this browser')
  }
  // Best-effort persistence so the OS doesn't evict pending uploads.
  void storage.persist?.().catch(() => undefined)

  try {
    const opfsRoot = await storage.getDirectory()

    return await opfsRoot.getDirectoryHandle(ROOT_DIR, { create: true })
  } catch (error) {
    throw new TEngineError(
      EEngineErrorCode.STORE_UNAVAILABLE,
      `kizunasync/web file store: OPFS refused the attachment directory: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'NotFoundError'
}

/** One directory lookup under the root, and whether it creates what is missing. */
type TDirLookup = {
  dirs: string[]
  create: boolean
}

async function dirFor(state: IWebFileStoreState, lookup: TDirLookup): Promise<FileSystemDirectoryHandle | null> {
  let handle = state.root

  for (const dir of lookup.dirs) {
    try {
      handle = await handle.getDirectoryHandle(dir, { create: lookup.create })
    } catch (error) {
      if (isMissing(error)) return null

      throw error
    }
  }
  return handle
}

/** One file lookup by opaque path, and whether it creates what is missing. */
type TFileLookup = {
  path: string
  create: boolean
}

async function fileHandle(state: IWebFileStoreState, lookup: TFileLookup): Promise<FileSystemFileHandle | null> {
  const { create } = lookup
  const { dirs, name } = splitPath(lookup.path)
  const dir = await dirFor(state, { dirs, create })

  if (dir === null) {
    return null
  }
  try {
    return await dir.getFileHandle(name, { create })
  } catch (error) {
    if (isMissing(error)) return null

    throw error
  }
}

async function getFile(state: IWebFileStoreState, path: string): Promise<File> {
  const handle = await fileHandle(state, { path, create: false })

  if (handle === null) {
    throw new Error(`kizunasync/web file store: missing ${path}`)
  }
  return handle.getFile()
}

function revoke(state: IWebFileStoreState, path: string): void {
  for (const uri of state.uriCache.get(path)?.values() ?? []) {
    URL.revokeObjectURL(uri)
  }
  state.uriCache.delete(path)
}

// MARK: - Operations

type TWrite = {
  path: string
  data: ArrayBuffer
}

async function writeAtomic(state: IWebFileStoreState, write: TWrite): Promise<void> {
  const path = write.path.split('/').filter(Boolean).join('/')
  const expected = /^(?:content|downloads)\/(?:[a-f0-9]{64}-)?([a-f0-9]{64})$/.exec(path)?.[1]

  if (expected === undefined) return commitFile(state, write)
  // Keep the hashed bytes private while OPFS opens the writable.
  const data = write.data.slice(0)

  if ((await hashBuffer(data)) !== expected) {
    throw new TEngineError(EEngineErrorCode.ATTACHMENT_HASH_MISMATCH, 'attachment bytes do not match the storage key')
  }
  await commitFile(state, { path, data })
}

async function commitFile(state: IWebFileStoreState, write: TWrite): Promise<void> {
  const { path, data } = write
  const handle = await fileHandle(state, { path, create: true })

  if (handle === null) {
    throw new Error(`kizunasync/web file store: cannot create ${path}`)
  }
  const writable = await handle.createWritable()

  try {
    await writable.write(data)
  } catch (error) {
    await writable.abort().catch(() => undefined)

    throw error
  }
  // close() commits the swap file atomically, so partial writes never show.
  await writable.close()
  revoke(state, path)
}

async function statFile(state: IWebFileStoreState, path: string): Promise<IFileStat | null> {
  const handle = await fileHandle(state, { path, create: false })

  if (handle === null) {
    return null
  }
  const file = await handle.getFile()

  return { size: file.size, modifiedAt: file.lastModified }
}

async function deleteFile(state: IWebFileStoreState, path: string): Promise<void> {
  revoke(state, path)
  const { dirs, name } = splitPath(path)
  const dir = await dirFor(state, { dirs, create: false })

  if (dir === null) {
    return
  }
  try {
    await dir.removeEntry(name)
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}

async function listPrefix(state: IWebFileStoreState, prefix: string): Promise<string[]> {
  // OPFS has no recursive glob, so this is a shallow prefix listing.
  const dirs = prefix.split('/').filter((part) => part.length > 0)
  const dir = await dirFor(state, { dirs, create: false })

  if (dir === null) {
    return []
  }
  const names: string[] = []

  for await (const [name] of (dir as unknown as AsyncIterable<[string, unknown]>)) {
    names.push(dirs.length === 0 ? name : `${dirs.join('/')}/${name}`)
  }
  return names
}

async function hashBuffer(buffer: ArrayBuffer): Promise<string> {
  const subtle = globalThis.crypto?.subtle

  if (subtle === undefined || buffer.byteLength > MAX_DIGEST_BYTES) return sha256Hex(buffer)
  const digest = new Uint8Array(await subtle.digest('SHA-256', buffer))

  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function hashFile(state: IWebFileStoreState, path: string): Promise<string> {
  const file = await getFile(state, path)

  if (file.size <= MAX_DIGEST_BYTES) return hashBuffer(await file.arrayBuffer())
  const hasher = createSha256()
  const reader = file.stream().getReader()

  for (;;) {
    const { done, value } = await reader.read()

    if (done) {
      break
    }
    hasher.update(value)
  }
  return hasher.digest()
}

async function importFromUri(state: IWebFileStoreState, uri: string, replicaHash?: string): ReturnType<IFileStore['importFromUri']> {
  const response = await fetch(uri)

  if (!response.ok) {
    throw new Error(`kizunasync/web file store: cannot read ${uri} (${response.status})`)
  }
  const buffer = await response.arrayBuffer()
  const sha = await hashBuffer(buffer)

  const path = contentKey(sha, replicaHash)

  await commitFile(state, { path, data: buffer })
  const contentType = response.headers.get('content-type')

  return { path, sha256: sha, size: buffer.byteLength, contentType }
}

type TLink = {
  path: string
  contentType: string | null | undefined
}

async function toUri(state: IWebFileStoreState, link: TLink): Promise<string> {
  const type = chooseInertType(link.contentType)
  const cached = state.uriCache.get(link.path)?.get(type)

  if (cached !== undefined) {
    return cached
  }
  const file = await getFile(state, link.path)
  // Another call may have made this URL while the file was opening, and a second one would never be revoked.
  const typed = state.uriCache.get(link.path) ?? new Map<string, string>()
  const uri = typed.get(type) ?? URL.createObjectURL(file.slice(0, file.size, type))

  typed.set(type, uri)
  state.uriCache.set(link.path, typed)

  return uri
}
