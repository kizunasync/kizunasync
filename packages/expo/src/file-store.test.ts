/// <reference types="bun" />
/**
 * @kizunasync/expo file-store unit tests, against the REAL module.
 *
 * expo-file-system/legacy is mocked with an in-memory FS that faithfully models
 * iOS moveAsync (remove-the-destination-then-move; fail if the source is gone),
 * so the content-addressed atomic-write and import paths are exercised for real,
 * the concurrent-import race over a shared `.tmp` name included. Building the
 * store touches no file system; the first operation creates the sandbox
 * directory, and a missing documentDirectory fails every call with a typed
 * STORE_UNAVAILABLE.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import * as fc from 'fast-check'
import { contentKey, EEngineErrorCode, sha256Hex, TEngineError } from '@kizunasync/core'

type TFsCalls = { writes: string[]; moves: Array<{ from: string; to: string }>; directories: string[] }
let files: Map<string, string>
let calls: TFsCalls

const makeFs = () => ({
  documentDirectory: 'file:///doc/' as string | null,
  EncodingType: { UTF8: 'utf8', Base64: 'base64' } as const,
  makeDirectoryAsync: async (uri: string, _opts?: unknown) => {
    await Promise.resolve()
    calls.directories.push(uri)
  },
  writeAsStringAsync: async (uri: string, content: string, _opts?: unknown) => {
    await Promise.resolve()
    calls.writes.push(uri)
    files.set(uri, content)
  },
  readAsStringAsync: async (uri: string, _opts?: unknown) => {
    await Promise.resolve()
    const value = files.get(uri)

    if (value === undefined) {
      throw new Error(`readAsStringAsync: no such file ${uri}`)
    }
    return value
  },
  /**
   * `expo-file-system/legacy` iOS semantics: remove the destination (idempotent)
   * then move, so a move whose SOURCE was already consumed by a racing move
   * throws.
   */
  moveAsync: async ({ from, to }: { from: string; to: string }) => {
    await Promise.resolve()
    calls.moves.push({ from, to })
    files.delete(to)

    const content = files.get(from)

    if (content === undefined) {
      throw new Error(`moveAsync: source gone ${from}`)
    }
    files.set(to, content)
    files.delete(from)
  },
  getInfoAsync: async (uri: string) => {
    await Promise.resolve()

    return { exists: files.has(uri) }
  },
  deleteAsync: async (uri: string, _opts?: { idempotent?: boolean }) => {
    await Promise.resolve()
    files.delete(uri)
  },
  readDirectoryAsync: async (uri: string) => {
    await Promise.resolve()
    const prefix = uri.endsWith('/') ? uri : `${uri}/`

    return [...files.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length))
  },
  copyAsync: async () => {
    await Promise.resolve()
  },
})

mock.module('expo-file-system/legacy', makeFs)

// Import the REAL module (after the mock is registered).
const { openExpoFileStore } = await import('./file-store')

beforeEach(() => {
  files = new Map()
  calls = { writes: [], moves: [], directories: [] }
})
afterEach(() => {
  files = new Map()
  mock.module('expo-file-system/legacy', makeFs)
})

/**
 * The model file system with a step in front of every call: `before` runs
 * first and may hold the call or throw, and a write it refuses leaves the
 * content `torn` gives.
 */
const stepped = (before: (operation: string, uri: string) => Promise<void>, torn: (content: string) => string = (content) => content) => {
  const fs = makeFs()

  return {
    ...fs,
    makeDirectoryAsync: async (uri: string) => {
      await before('makeDirectory', uri)
      await fs.makeDirectoryAsync(uri)
    },
    writeAsStringAsync: async (uri: string, content: string) => {
      try {
        await before('write', uri)
      } catch (crash) {
        files.set(uri, torn(content))

        throw crash
      }
      await fs.writeAsStringAsync(uri, content)
    },
    readAsStringAsync: async (uri: string) => {
      await before('read', uri)

      return fs.readAsStringAsync(uri)
    },
    moveAsync: async (move: { from: string; to: string }) => {
      await before('move', move.to)
      await fs.moveAsync(move)
    },
    getInfoAsync: async (uri: string) => {
      await before('getInfo', uri)

      return fs.getInfoAsync(uri)
    },
    deleteAsync: async (uri: string) => {
      await before('delete', uri)
      await fs.deleteAsync(uri)
    },
  }
}

const bytes = (arr: number[]): ArrayBuffer => new Uint8Array(arr).buffer
const readBack = async (store: ReturnType<typeof openExpoFileStore>, path: string): Promise<number[]> =>
  [...new Uint8Array(await store.read(path))]

const ROOT_URI = 'file:///doc/kizunasync-attachments/'

const toBase64 = (content: Uint8Array): string => Buffer.from(content).toString('base64')

// A tiny base64 blob for the "external picked file" that importFromUri reads.
const EXTERNAL_URI = 'file:///picked/photo.jpg'
const EXTERNAL_B64 = Buffer.from([9, 8, 7, 6]).toString('base64')

describe('opening the expo file-store', () => {
  test('building the store touches no file system', () => {
    const store = openExpoFileStore()

    expect(store).not.toBeInstanceOf(Promise)
    expect(store.capabilities).toEqual({ atomicRename: true, streams: true, quota: false, contentUris: true })
    expect(calls.directories).toEqual([])
    expect(calls.writes).toEqual([])
  })

  test('the first operation creates the sandbox directory, once', async () => {
    const store = openExpoFileStore()

    expect(await store.exists('content/abc')).toBe(false)
    await store.writeAtomic('content/abc', bytes([1]))

    expect(calls.directories.filter((uri) => uri === 'file:///doc/kizunasync-attachments/')).toHaveLength(1)
    expect(calls.directories[0]).toBe('file:///doc/kizunasync-attachments/')
  })

  test('building the store without a documentDirectory does not throw, and every call fails with a typed STORE_UNAVAILABLE', async () => {
    // Re-mocking updates the live binding the store reads, so this models a platform that exposes no documentDirectory.
    mock.module('expo-file-system/legacy', () => ({ ...makeFs(), documentDirectory: null }))
    const store = openExpoFileStore()

    for (const call of [() => store.read('content/abc'), () => store.importFromUri(EXTERNAL_URI), () => store.toUri('content/abc')]) {
      const failure = await call().then(
        () => expect.unreachable('expected STORE_UNAVAILABLE'),
        (error: unknown) => error,
      )

      expect(failure).toBeInstanceOf(TEngineError)
      expect((failure as TEngineError).code).toBe(EEngineErrorCode.STORE_UNAVAILABLE)
      expect((failure as TEngineError).message).toBe('kizunasync/expo file store: documentDirectory is unavailable')
    }
    expect(calls.directories).toEqual([])
  })
})

describe('expo file-store (real module)', () => {
  test('writeAtomic to an already-present dest is skipped (content-addressed)', async () => {
    const store = openExpoFileStore()

    await store.writeAtomic('content/dup', bytes([5, 5]))
    calls.moves.length = 0
    await store.writeAtomic('content/dup', bytes([5, 5])) // identical bytes already there
    expect(calls.moves).toHaveLength(0)
    expect(await readBack(store, 'content/dup')).toEqual([5, 5])
  })

  test('a verified download repairs a same-length damaged file and refuses a different payload', async () => {
    const store = openExpoFileStore()
    const payload = bytes([5, 6, 7])
    const path = `downloads/${sha256Hex(payload)}`
    const uri = await store.toUri(path)

    files.set(uri, Buffer.from([5, 6, 0]).toString('base64'))
    await store.writeAtomic(path, payload)
    expect(await readBack(store, path)).toEqual([5, 6, 7])
    await expect(store.writeAtomic(path, bytes([5, 6, 8]))).rejects.toMatchObject({
      code: EEngineErrorCode.ATTACHMENT_HASH_MISMATCH,
    })
    expect(await readBack(store, path)).toEqual([5, 6, 7])
  })

  test('delete propagates a temporary failure so the queue can retry the same path', async () => {
    const fs = makeFs()
    let blocked = true

    mock.module('expo-file-system/legacy', () => ({
      ...fs,
      deleteAsync: async (uri: string) => {
        if (blocked) throw new Error('denied')
        await fs.deleteAsync(uri)
      },
    }))
    const store = openExpoFileStore()

    await store.writeAtomic('downloads/test', bytes([1]))
    await expect(store.delete('downloads/test')).rejects.toThrow('denied')
    expect(await store.exists('downloads/test')).toBe(true)
    blocked = false
    await store.delete('downloads/test')
    expect(await store.exists('downloads/test')).toBe(false)
  })

  test('named replicas keep independent imports and validate each scoped download before writing', async () => {
    files.set(EXTERNAL_URI, EXTERNAL_B64)
    const store = openExpoFileStore()
    const first = 'a'.repeat(64)
    const second = 'b'.repeat(64)
    const a = await store.importFromUri(EXTERNAL_URI, first)
    const b = await store.importFromUri(EXTERNAL_URI, second)

    expect(a.sha256).toBe(b.sha256)
    expect(a.path).not.toBe(b.path)
    await store.delete(a.path)
    expect(await readBack(store, b.path)).toEqual([9, 8, 7, 6])

    for (const prefix of ['content', 'downloads']) {
      const path = prefix + '/' + second + '-' + b.sha256

      await store.writeAtomic(path, bytes([9, 8, 7, 6]))
      await expect(store.writeAtomic(path, bytes([1, 2, 3, 4]))).rejects.toMatchObject({
        code: EEngineErrorCode.ATTACHMENT_HASH_MISMATCH,
      })
      expect(await readBack(store, path)).toEqual([9, 8, 7, 6])
    }
    await expect(store.importFromUri(EXTERNAL_URI, '../invalid')).rejects.toThrow('Invalid replica hash')
  })

  test('reimporting the original repairs a damaged upload even when the path still exists', async () => {
    const store = openExpoFileStore()

    files.set(EXTERNAL_URI, EXTERNAL_B64)
    const { path } = await store.importFromUri(EXTERNAL_URI)

    files.set(await store.toUri(path), Buffer.from([9, 8, 7, 0]).toString('base64'))
    const repaired = await store.importFromUri(EXTERNAL_URI)

    expect(repaired.path).toBe(path)
    expect(await readBack(store, path)).toEqual([9, 8, 7, 6])
  })

  test('a path that leaves the attachment root is refused, and nothing outside it is touched', async () => {
    const outside = 'file:///doc/outside.bin'

    files.set(outside, EXTERNAL_B64)
    const store = openExpoFileStore()

    for (const path of ['../outside.bin', 'downloads/../../outside.bin', './content/abc', 'content/%2e%2e/abc', 'content\\..\\abc']) {
      const refusal = `kizunasync/expo file store: path leaves the attachment root: ${path}`

      await expect(store.delete(path)).rejects.toThrow(refusal)
      await expect(store.writeAtomic(path, bytes([1]))).rejects.toThrow(refusal)
      await expect(store.read(path)).rejects.toThrow(refusal)
    }
    expect(files.get(outside)).toBe(EXTERNAL_B64)
    expect(calls.writes).toEqual([])
  })

  test('importFromUri content-addresses the picked file', async () => {
    files.set(EXTERNAL_URI, EXTERNAL_B64)
    const store = openExpoFileStore()
    const result = await store.importFromUri(EXTERNAL_URI)

    expect(result.contentType).toBe('image/jpeg')
    expect(await readBack(store, result.path)).toEqual([9, 8, 7, 6])
  })
})

// MARK: - Crashes and races

interface ICrashRun {
  content: Uint8Array
  isImport: boolean
  before: 'absent' | 'matching' | 'truncated'

  /** The file system call, counted from zero, at which the process dies. */
  crashAt: number
}

const crashRun = fc.record<ICrashRun>({
  content: fc.uint8Array({ maxLength: 4096, size: 'max' }),
  isImport: fc.boolean(),
  before: fc.constantFrom('absent', 'matching', 'truncated'),
  crashAt: fc.integer({ min: 0, max: 12 }),
})

/** A death inside the content write of a write and of an import, whose source is read first. */
const PINNED_CRASHES: Array<[ICrashRun]> = [
  [{ content: new Uint8Array([1, 2, 3, 4, 5, 6]), isImport: false, before: 'absent', crashAt: 3 }],
  [{ content: new Uint8Array([1, 2, 3, 4, 5, 6]), isImport: true, before: 'absent', crashAt: 4 }],
]

const expectCrashLeavesAbsentOrComplete = async ({ content, isImport, before, crashAt }: ICrashRun): Promise<void> => {
  const sha = sha256Hex(content)
  const path = contentKey(sha)
  const destination = `${ROOT_URI}${path}`
  const complete = toBase64(content)
  let step = 0

  files = new Map()

  if (isImport) {
    files.set(EXTERNAL_URI, complete)
  }
  if (before !== 'absent') {
    files.set(destination, before === 'matching' ? complete : toBase64(content.slice(0, content.length >> 1)))
  }
  const wasWhole = before !== 'truncated' || files.get(destination) === complete
  const write = (store: ReturnType<typeof openExpoFileStore>): Promise<unknown> =>
    isImport ? store.importFromUri(EXTERNAL_URI) : store.writeAtomic(path, content.slice().buffer)

  mock.module('expo-file-system/legacy', () =>
    stepped(
      async () => {
        if (step++ >= crashAt) {
          throw new Error('the process died')
        }
      },
      (written) => written.slice(0, written.length >> 1),
    ),
  )
  await write(openExpoFileStore()).catch(() => undefined)

  if (wasWhole) {
    expect([undefined, complete]).toContain(files.get(destination))
  }
  mock.module('expo-file-system/legacy', makeFs)
  const restarted = openExpoFileStore()

  await write(restarted)
  expect(await readBack(restarted, path)).toEqual([...content])
}

/** Each import names the source it reads, so two of the same one race for one content path. */
const expectRacingImportsAllLand = async (scheduler: fc.Scheduler, sources: Uint8Array[], picks: number[]): Promise<void> => {
  const uriOf = (source: number): string => `file:///picked/${source}.bin`

  files = new Map(sources.map((content, source) => [uriOf(source), toBase64(content)]))
  calls = { writes: [], moves: [], directories: [] }
  mock.module('expo-file-system/legacy', () => stepped(async (operation, uri) => {
    await scheduler.schedule(Promise.resolve(), `${operation} ${uri.slice(-12)}`)
  }))

  const store = openExpoFileStore()
  const imports = picks.map((pick) => pick % sources.length)
  const settled = await scheduler.waitFor(Promise.allSettled(imports.map((source) => store.importFromUri(uriOf(source)))))

  mock.module('expo-file-system/legacy', makeFs)

  for (const [index, outcome] of settled.entries()) {
    expect(outcome.status).toBe('fulfilled')
    const { path } = (outcome as PromiseFulfilledResult<{ path: string }>).value

    expect(await readBack(store, path)).toEqual([...sources[imports[index]!]!])
  }
  expect([...files.keys()].filter((key) => key.endsWith('.tmp'))).toEqual([])
  // No two imports share a temporary file.
  expect(new Set(calls.writes).size).toBe(calls.writes.length)
}

describe('expo file-store under crashes and races', () => {
  test('a crash or a race during an import leaves each content path absent or complete', async () => {
    await fc.assert(fc.asyncProperty(crashRun, expectCrashLeavesAbsentOrComplete), { seed: 7_301, numRuns: 200, examples: PINNED_CRASHES })
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.uniqueArray(fc.uint8Array({ minLength: 1, maxLength: 64 }), { minLength: 1, maxLength: 3, selector: (content) => content.join() }),
        fc.array(fc.nat({ max: 2 }), { minLength: 2, maxLength: 6, size: 'max' }),
        expectRacingImportsAllLand,
      ),
      { seed: 7_302, numRuns: 200 },
    )
  })
})
