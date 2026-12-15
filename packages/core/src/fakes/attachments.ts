import type { IFileStore } from '../ports/file-store'
import type { ITransfer } from '../ports/transfer'
import { sha256Hex } from '../util/sha256'

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const buffer = new ArrayBuffer(bytes.byteLength)

  new Uint8Array(buffer).set(bytes)

  return buffer
}

export function createMemoryFileStore(options?: { files?: Map<string, Uint8Array>; imports?: (uri: string) => { bytes: Uint8Array; contentType: string | null } }): { fileStore: IFileStore; files: Map<string, Uint8Array> } {
  const files = options?.files ?? new Map<string, Uint8Array>()
  const fileStore: IFileStore = {
    capabilities: { atomicRename: true, streams: true, quota: false, contentUris: true },
    writeAtomic: async (path, data) => {
      files.set(path, new Uint8Array(data))
    },
    read: async (path) => toArrayBuffer(files.get(path)!),
    readRange: async (path, offset, length) => toArrayBuffer(files.get(path)!.subarray(offset, offset + length)),
    exists: async (path) => files.has(path),
    stat: async (path) => {
      const bytes = files.get(path)

      return bytes === undefined ? null : { size: bytes.length, modifiedAt: 0 }
    },
    delete: async (path) => {
      files.delete(path)
    },
    list: async (prefix) => [...files.keys()].filter((key) => key.startsWith(prefix)),
    sha256: async (path) => sha256Hex(files.get(path)!),
    importFromUri: async (uri) => {
      if (options?.imports === undefined) {
        throw new Error(`no source registered for ${uri}`)
      }
      const source = options.imports(uri)
      const sha = sha256Hex(source.bytes)
      const path = `sandbox/${sha}`

      files.set(path, source.bytes)

      return { path, sha256: sha, size: source.bytes.length, contentType: source.contentType }
    },
    toUri: async (path) => `mem://${path}`,
  }

  return { fileStore, files }
}

export function createRecordingFileStore(): { fileStore: IFileStore; writes: Array<{ path: string; bytes: Uint8Array }> } {
  const writes: Array<{ path: string; bytes: Uint8Array }> = []
  const fileStore = {
    writeAtomic: async (path: string, bytes: ArrayBuffer) => {
      writes.push({ path, bytes: new Uint8Array(bytes) })
    },
  } as unknown as IFileStore

  return { fileStore, writes }
}

export interface IMemoryTransfer extends ITransfer {
  objects: Map<string, Uint8Array>
  meta: Map<string, { sha256: string }>

  /** Every removal asked for, in order: the path, or the bucket and path under removedAs 'key'. */
  removed: string[]
}

export const objectKey = (bucket: string, path: string): string => `${bucket}/${path}`

export function createMemoryTransfer(files: Map<string, Uint8Array>, options?: { missing?: (key: string) => Error; verifiesDigest?: boolean; removedAs?: 'path' | 'key' }): IMemoryTransfer {
  const objects = new Map<string, Uint8Array>()
  const meta = new Map<string, { sha256: string }>()
  const removed: string[] = []
  const missing = options?.missing ?? ((key: string) => new Error(`no object at ${key}`))

  return {
    objects,
    meta,
    removed,
    createUpload: async (localPath, target) => {
      objects.set(objectKey(target.bucket, target.path), files.get(localPath)!)

      return {
        resumable: false,
        fingerprint: '',
        progress: (async function* () {
          yield 100
        })(),
        done: Promise.resolve(),
        abort: async () => undefined,
      }
    },
    download: async (target, toLocalPath, downloadOptions) => {
      const key = objectKey(target.bucket, target.path)
      const bytes = objects.get(key)

      if (bytes === undefined) {
        throw missing(key)
      }

      if (options?.verifiesDigest === true && downloadOptions?.sha256 !== undefined && sha256Hex(bytes) !== downloadOptions.sha256) {
        throw new Error('sha256 mismatch')
      }
      files.set(toLocalPath, bytes)
    },
    confirm: async (target, integrity) => {
      meta.set(target.path, { sha256: integrity.sha256 })
    },
    metadata: async (target) => meta.get(target.path) ?? null,
    remove: async (target) => {
      removed.push(options?.removedAs === 'key' ? objectKey(target.bucket, target.path) : target.path)
      objects.delete(objectKey(target.bucket, target.path))
    },
  }
}
