import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { closeStorage, discardImportedStore, fileRead, fileSize, fileSync, fileTruncate, fileWrite, flushStorage, flushStorageLease, markReady, openMemoryStorage, openStorage } from '../src/browser-storage.js'

const fixture = (name) =>
  readFileSync(
    new URL(`../../kizunasync-store/tests/fixtures/${name}`, import.meta.url),
  )
const closed = new Uint8Array(fixture('closed.fixture'))
const dirty = new Uint8Array(fixture('dirty-wal.fixture'))
const dirtyWal = new Uint8Array(fixture('dirty-wal.fixture-wal'))
const placementDb = 'kizunasync-turso-placement-v1'
const fileNames = ['database', 'database-wal', 'ready', 'prepare-v1']

function filled(length, fill = 7) {
  return new Uint8Array(length).fill(fill)
}
function same(left, right) {
  if (!left || !right || left.length !== right.length) return false

  for (let index = 0; index < left.length; index++)
    if (left[index] !== right[index]) return false

  return true
}
function opaque(databaseName, suffix, payload) {
  const bytes = new Uint8Array(4096 + payload.length)

  bytes.set(new TextEncoder().encode(`/${databaseName}${suffix}\0`))
  new DataView(bytes.buffer).setUint32(512, suffix === '-wal' ? 0x80000 : 0x100)
  bytes.set(payload, 4096)

  return bytes
}
function notFound() {
  const error = new Error('not found')

  error.name = 'NotFoundError'

  return error
}
function clone(value) {
  if (value instanceof Uint8Array) return value.slice()

  if (value === null || typeof value !== 'object') return value

  return structuredClone(value)
}

function createOpfs() {
  const root = { type: 'dir', children: new Map() }
  const ops = []
  const reads = []
  const hooks = {
    failCreate: null,
    failFlush: null,
    shortWrite: null,
    partialWal: null,
    denyGetFile: false,
    denyDirectory: null,
    denyFile: false,
    denySync: false,
    busySync: false,
  }
  let openCount = 0
  let acquisitions = 0

  function walk(path, create) {
    const parts = path.split('/').filter(Boolean)
    let node = root

    for (const part of parts) {
      let child = node.children.get(part)

      if (!child) {
        if (!create) return null

        child = { type: 'dir', children: new Map() }
        node.children.set(part, child)
      }
      node = child
    }

    return node
  }
  function fileNode(path) {
    const parts = path.split('/').filter(Boolean)
    const node = walk(parts.slice(0, -1).join('/'), false)

    return node?.children.get(parts.at(-1)) ?? null
  }
  function fileHandle(node, path) {
    return {
      kind: 'file',
      async getFile() {
        if (hooks.denyGetFile) {
          const error = new Error('permission denied')

          error.name = 'SecurityError'

          throw error
        }

        return { size: node.bytes.length }
      },
      async createSyncAccessHandle() {
        if (hooks.denySync) {
          const error = new Error('permission denied')

          error.name = 'SecurityError'

          throw error
        }
        if (hooks.busySync) {
          const error = new Error('busy')

          error.name = 'NoModificationAllowedError'

          throw error
        }
        acquisitions += 1
        openCount += 1
        let closed = false

        return {
          getSize() {
            return node.bytes.length
          },
          read(buffer, options) {
            const at = options?.at ?? 0
            const slice = node.bytes.subarray(at, at + buffer.length)

            buffer.set(slice)
            reads.push({ path, length: buffer.length })

            return slice.length
          },
          write(data, options) {
            const at = options?.at ?? 0
            let accepted = data
            let interrupt = false

            if (hooks.shortWrite != null && path.endsWith(hooks.shortWrite)) {
              accepted = data.subarray(0, data.length - 1)
            }
            if (hooks.partialWal != null && path.endsWith('/database-wal')) {
              accepted = data.subarray(0, hooks.partialWal)
              hooks.partialWal = null
              interrupt = true
            }
            const next = new Uint8Array(
              Math.max(node.bytes.length, at + accepted.length),
            )

            next.set(node.bytes.subarray(0, Math.min(node.bytes.length, at)))
            next.set(accepted, at)

            if (at + accepted.length < node.bytes.length)
              next.set(
                node.bytes.subarray(at + accepted.length),
                at + accepted.length,
              )
            node.bytes = next
            ops.push({ type: 'write', path, length: accepted.length })

            if (interrupt) throw new Error('interrupted')

            return accepted.length
          },
          truncate(length) {
            const next = new Uint8Array(length)

            next.set(node.bytes.subarray(0, length))
            node.bytes = next
            ops.push({ type: 'truncate', path, length })
          },
          flush() {
            ops.push({ type: 'flush', path })

            if (hooks.failFlush && path.endsWith(hooks.failFlush)) {
              throw new Error('quota exhausted')
            }
          },
          close() {
            if (closed) return

            closed = true
            openCount -= 1
          },
        }
      },
    }
  }
  function dirHandle(node, path) {
    return {
      kind: 'directory',
      async getDirectoryHandle(name, options = {}) {
        if (hooks.denyDirectory === name) {
          const error = new Error('permission denied')

          error.name = 'SecurityError'

          throw error
        }
        let child = node.children.get(name)

        if (!child) {
          if (!options.create) throw notFound()

          child = { type: 'dir', children: new Map() }
          node.children.set(name, child)
          ops.push({ type: 'create-dir', path: `${path}/${name}` })
        }
        if (child.type !== 'dir') throw notFound()

        return dirHandle(child, `${path}/${name}`)
      },
      async getFileHandle(name, options = {}) {
        if (hooks.denyFile) {
          const error = new Error('permission denied')

          error.name = 'SecurityError'

          throw error
        }
        let child = node.children.get(name)

        if (!child) {
          if (!options.create) throw notFound()

          if (hooks.failCreate === name) throw new Error('interrupted')

          child = { type: 'file', bytes: new Uint8Array() }
          node.children.set(name, child)
          ops.push({ type: 'create', path: `${path}/${name}` })
        }
        if (child.type !== 'file') throw notFound()

        return fileHandle(child, `${path}/${name}`)
      },
      async removeEntry(name, options = {}) {
        if (hooks.failRemove === name) throw new Error("removal denied")

        if (!node.children.has(name)) throw notFound()

        if (node.children.get(name).children?.size && !options.recursive) {
          throw new Error('directory is not empty')
        }

        node.children.delete(name)
        ops.push({ type: 'remove', path: `${path}/${name}` })
      },
      async *entries() {
        ops.push({ type: 'scan', path })

        for (const [name, child] of node.children) {
          const childPath = `${path}/${name}`

          yield [
            name,
            child.type === 'dir'
              ? dirHandle(child, childPath)
              : fileHandle(child, childPath),
          ]
        }
      },
    }
  }

  return {
    ops,
    reads,
    hooks,
    root: dirHandle(root, ''),
    get openCount() {
      return openCount
    },
    get acquisitions() {
      return acquisitions
    },
    seed(path, bytes) {
      const parts = path.split('/').filter(Boolean)
      const parent = walk(parts.slice(0, -1).join('/'), true)

      parent.children.set(parts.at(-1), {
        type: 'file',
        bytes: new Uint8Array(bytes),
      })
    },
    read(path) {
      const node = fileNode(path)

      return node?.type === 'file' ? node.bytes.slice() : null
    },
    live(path) {
      const node = fileNode(path)

      return node?.type === 'file' ? node.bytes : null
    },
  }
}

function createIdb() {
  const databases = new Map()
  const log = []
  const gets = []
  const hooks = { failKey: null, failDelete: null, failOpen: null, throwKey: null }

  function storeApi(store, tx) {
    return {
      openCursor() {
        const request = {}
        const entries = [...store.entries()]
        let index = 0
        const step = () =>
          queueMicrotask(() => {
            const entry = entries[index++]

            request.result = entry
              ? { value: clone(entry[1]), delete: () => storeApi(store, tx).delete(entry[0]), continue: step }
              : null
            request.onsuccess?.()
          })

        step()

        return request
      },
      get(key) {
        gets.push(String(key))
        const request = {}

        queueMicrotask(() => {
          request.result = store.has(key) ? clone(store.get(key)) : undefined
          request.onsuccess?.()
        })

        return request
      },
      getAll(key) {
        const request = {}

        queueMicrotask(() => {
          request.result = key === undefined
            ? [...store.values()].map(clone)
            : store.has(key) ? [clone(store.get(key))] : []
          request.onsuccess?.()
        })

        return request
      },
      getAllKeys() {
        const request = {}

        queueMicrotask(() => {
          request.result = [...store.keys()]
          request.onsuccess?.()
        })

        return request
      },
      put(value, key) {
        if (hooks.throwKey === key) {
          throw new Error('quota exhausted')
        }
        if (hooks.failKey === key) {
          tx.aborted = true
          tx.error = new Error('interrupted')

          return
        }
        tx.buffer.push({ type: 'put', key, value: clone(value) })
      },
      delete(key) {
        if (hooks.failDelete === key) {
          tx.aborted = true
          tx.error = new Error('cleanup failed')

          return
        }
        tx.buffer.push({ type: 'delete', key })
      },
    }
  }
  function dbApi(record, name) {
    return {
      objectStoreNames: {
        contains: (storeName) => record.stores.has(storeName),
      },
      createObjectStore(storeName) {
        if (!record.stores.has(storeName)) record.stores.set(storeName, new Map())
      },
      transaction(storeName, mode) {
        const store = record.stores.get(storeName)

        if (!store) throw new Error(`missing store ${storeName}`)

        const tx = {
          mode,
          buffer: [],
          aborted: false,
          error: null,
          finished: false,
        }

        setTimeout(() => {
          if (tx.finished) return

          tx.finished = true

          if (tx.aborted) {
            tx.onabort?.()

            return
          }
          if (mode === 'readwrite') {
            const keys = []

            for (const op of tx.buffer) {
              if (op.type === 'put') {
                store.set(op.key, op.value)
                keys.push(op.key)
              } else {
                store.delete(op.key)
                keys.push(`delete:${String(op.key)}`)
              }
            }
            log.push({ db: name, store: storeName, keys })
          }
          tx.oncomplete?.()
        }, 0)

        return {
          objectStore: () => storeApi(store, tx),
          abort() {
            tx.aborted = true
          },
          get oncomplete() {
            return tx.oncomplete
          },
          set oncomplete(value) {
            tx.oncomplete = value
          },
          get onabort() {
            return tx.onabort
          },
          set onabort(value) {
            tx.onabort = value
          },
          get onerror() {
            return tx.onerror
          },
          set onerror(value) {
            tx.onerror = value
          },
          get error() {
            return tx.error
          },
        }
      },
      close() {
        record.closed = true
      },
    }
  }

  return {
    log,
    gets,
    hooks,
    api: {
      open(name, version) {
        const request = {}

        queueMicrotask(() => {
          if (hooks.failOpen === name) {
            request.error = new Error('unavailable')
            request.onerror?.()

            return
          }
          let record = databases.get(name)
          const creating = !record

          if (!record)
            record = { version: version ?? 1, stores: new Map(), closed: false }

          const api = dbApi(record, name)

          request.result = api

          if (creating || (version !== undefined && version > record.version)) {
            let aborted = false

            request.transaction = {
              abort() {
                aborted = true
              },
            }
            request.onupgradeneeded?.()

            if (aborted) {
              request.error = new Error('IndexedDB transaction aborted')
              request.onerror?.()

              return
            }
            record.version = version ?? record.version
          }
          databases.set(name, record)
          request.onsuccess?.()
        })

        return request
      },
      databases() {
        return Promise.resolve(
          [...databases.entries()].map(([name, record]) => ({
            name,
            version: record.version,
          })),
        )
      },
    },
    seed(name, storeName, entries) {
      const record = databases.get(name) ?? {
        version: 1,
        stores: new Map(),
        closed: false,
      }
      const store = record.stores.get(storeName) ?? new Map()

      for (const [key, value] of entries) store.set(key, clone(value))
      record.stores.set(storeName, store)
      databases.set(name, record)
    },
    read(name, storeName, key) {
      const value = databases.get(name)?.stores.get(storeName)?.get(key)

      return value === undefined ? undefined : clone(value)
    },
    has(name) {
      return databases.has(name)
    },
    drop(name) {
      databases.delete(name)
    },
    names() {
      return [...databases.keys()]
    },
  }
}

function createLocks() {
  const held = new Set()

  return {
    held,
    api: {
      async request(name, options, callback) {
        if (held.has(name)) {
          if (options?.ifAvailable) return callback(null)

          throw new Error('lock unavailable')
        }
        held.add(name)

        try {
          return await callback({ name })
        } finally {
          held.delete(name)
        }
      },
    },
  }
}

let sequence = 0

function install(opfsEnabled = true) {
  const opfs = createOpfs()
  const idb = createIdb()
  const locks = createLocks()
  const previous = {
    navigator: globalThis.navigator,
    indexedDB: globalThis.indexedDB,
    FileSystemFileHandle: globalThis.FileSystemFileHandle,
  }

  globalThis.navigator = {
    storage: { getDirectory: async () => opfs.root },
    locks: locks.api,
  }
  globalThis.indexedDB = idb.api

  if (opfsEnabled) {
    globalThis.FileSystemFileHandle = class FileSystemFileHandle {}
    globalThis.FileSystemFileHandle.prototype.createSyncAccessHandle = function () {}
  } else delete globalThis.FileSystemFileHandle

  const id = ++sequence
  const env = {
    name: `db${id}`,
    path: `.kizunasync/db${id}-abcd`,
    legacy: `relaxed-${id}`,
    opfs,
    idb,
    locks,
    restore() {
      globalThis.navigator = previous.navigator
      globalThis.indexedDB = previous.indexedDB
      globalThis.FileSystemFileHandle = previous.FileSystemFileHandle
    },
  }

  env.key = `${env.legacy}:${env.name}`
  env.modern = `kizunasync-turso-v1:${env.key}`

  return env
}
function turso(env, name) {
  return `${env.path}/turso-v1/${name}`
}
function capture(env) {
  const files = {}
  const lengths = {}

  for (const name of fileNames) {
    files[name] = env.opfs.read(turso(env, name))
    lengths[name] = files[name]?.length ?? null
  }

  return { files, lengths }
}
function idbCapture(env) {
  const files = {}
  const lengths = {}

  for (const name of fileNames) {
    const value = env.idb.read(env.modern, 'files', name)

    files[name] = value instanceof Uint8Array ? value : value === undefined ? null : value
    lengths[name] =
      value instanceof Uint8Array ? value.length : value === undefined ? null : typeof value
  }

  return { files, lengths }
}
function mutations(env) {
  return env.opfs.ops.filter((op) =>
    ['write', 'truncate', 'flush', 'create', 'create-dir', 'remove'].includes(op.type),
  )
}
async function expectRefusal(env, message, placement = undefined, expected = 0) {
  let caught = null

  try {
    await openStorage(env.name, env.path, env.legacy, expected)
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(Error)
  expect(String(caught)).toContain('STORE_UNAVAILABLE')
  expect(String(caught)).toContain(message)
  expect(env.opfs.openCount).toBe(0)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(env.locks.held.size).toBe(0)
  expect(env.idb.read(placementDb, 'databases', env.key)).toBe(placement)
  expect(String(caught).match(/STORE_UNAVAILABLE/g)).toHaveLength(1)
}
function expectSameCapture(before, after) {
  expect(after.lengths).toEqual(before.lengths)

  for (const name of fileNames) {
    const left = before.files[name]
    const right = after.files[name]

    if (left instanceof Uint8Array) expect(same(left, right)).toBe(true)
    else expect(right).toEqual(left)
  }
}
async function closeSettled(id) {
  closeStorage(id)
  await new Promise((resolve) => setTimeout(resolve, 0))
}
function bytesRead(env, name) {
  let total = 0

  for (const read of env.opfs.reads)
    if (read.path.endsWith(`/${name}`)) total += read.length

  return total
}
async function sha256(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes)

  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

const sentinelCases = [
  {
    title: 'an OPFS marker of byte 2 cannot overwrite 8-byte and 3-byte sentinels',
    backend: 'opfs',
    main: filled(8),
    wal: filled(3, 4),
    ready: Uint8Array.of(2),
    message: 'cannot be used',
  },
  {
    title: 'an IndexedDB string marker cannot overwrite 3-byte sentinels',
    backend: 'idb',
    main: filled(3),
    wal: filled(3, 5),
    ready: '2',
    message: 'cannot be used',
  },
  {
    title: 'an IndexedDB true marker with a missing main cannot commit a replacement',
    backend: 'idb',
    main: null,
    wal: null,
    ready: true,
    message: 'unusable',
  },
]
const fixtureCases = [
  {
    title: 'a valid OPFS database with marker byte 2 stays byte for byte',
    backend: 'opfs',
    main: closed,
    wal: dirtyWal,
    ready: Uint8Array.of(2),
    message: 'cannot be used',
  },
  {
    title: 'an empty OPFS marker is distinct from an absent marker',
    backend: 'opfs',
    main: closed,
    wal: dirtyWal,
    ready: new Uint8Array(),
    message: 'marker is empty',
  },
  {
    title: 'extra OPFS marker bytes are distinct from the committed byte',
    backend: 'opfs',
    main: closed,
    wal: dirtyWal,
    ready: Uint8Array.of(1, 9),
    message: 'continues past',
  },
  {
    title: 'an absent OPFS marker does not re-import a database that is already there',
    backend: 'opfs',
    main: closed,
    wal: dirtyWal,
    ready: null,
    message: 'ahead of a readiness marker',
  },
  {
    title: 'an orphan OPFS WAL is distinct from a clean database',
    backend: 'opfs',
    main: null,
    wal: dirtyWal,
    ready: null,
    message: 'without a database image',
  },
  {
    title: 'a committed OPFS marker still requires a plausible main image',
    backend: 'opfs',
    main: filled(8, 1),
    wal: filled(3, 1),
    ready: Uint8Array.of(1),
    message: 'unusable',
  },
  {
    title: 'a valid IndexedDB database with a string marker stays byte for byte',
    backend: 'idb',
    main: closed,
    wal: filled(3, 6),
    ready: 'pending',
    message: 'cannot be used',
  },
  {
    title: 'an empty IndexedDB marker is distinct from an absent key',
    backend: 'idb',
    main: closed,
    wal: filled(3, 6),
    ready: '',
    message: 'marker is empty',
  },
  {
    title: 'extra IndexedDB marker bytes are distinct from boolean true',
    backend: 'idb',
    main: closed,
    wal: filled(3, 6),
    ready: Uint8Array.of(1, 9),
    message: 'continues past',
  },
  {
    title: 'an absent IndexedDB ready key does not discard the stored database',
    backend: 'idb',
    main: closed,
    wal: filled(3, 6),
    ready: null,
    message: 'ahead of a readiness marker',
  },
  {
    title: 'a true IndexedDB marker with a missing main keeps the WAL',
    backend: 'idb',
    main: null,
    wal: filled(3, 6),
    ready: true,
    message: 'unusable',
  },
]

function seedCase(env, backend, item) {
  if (backend === 'opfs') {
    if (item.main) env.opfs.seed(turso(env, 'database'), item.main)

    if (item.wal) env.opfs.seed(turso(env, 'database-wal'), item.wal)

    if (item.ready) env.opfs.seed(turso(env, 'ready'), item.ready)

    return
  }
  const entries = []

  if (item.main) entries.push(['database', item.main])

  if (item.wal) entries.push(['database-wal', item.wal])

  if (item.ready !== null && item.ready !== undefined) entries.push(['ready', item.ready])
  env.idb.seed(env.modern, 'files', entries)
}

for (const item of [...sentinelCases, ...fixtureCases]) {
  test(item.title, async () => {
    const env = install()

    try {
      seedCase(env, item.backend, item)
      env.opfs.ops.length = 0
      env.idb.log.length = 0
      const before = item.backend === 'opfs' ? capture(env) : idbCapture(env)

      await expectRefusal(env, item.message)
      expectSameCapture(before, item.backend === 'opfs' ? capture(env) : idbCapture(env))
      expect(mutations(env)).toEqual([])
      expect(env.idb.log).toEqual([])

      if (item.backend === 'opfs') expect(env.idb.has(env.modern)).toBe(false)
      else expect(capture(env).lengths.database).toBeNull()
    } finally {
      env.restore()
    }
  })
}

test('a foreign OPFS file and a foreign IndexedDB key are left untouched', async () => {
  const opfs = install()

  try {
    opfs.opfs.seed(turso(opfs, 'database'), filled(8))
    opfs.opfs.seed(turso(opfs, 'notes'), filled(4, 9))
    opfs.opfs.ops.length = 0
    const before = capture(opfs)

    await expectRefusal(opfs, 'cannot use')
    expectSameCapture(before, capture(opfs))
    expect(mutations(opfs)).toEqual([])
  } finally {
    opfs.restore()
  }

  const idb = install()

  try {
    idb.idb.seed(idb.modern, 'files', [
      ['database', filled(4, 3)],
      ['other', 'kept'],
    ])
    idb.idb.log.length = 0
    await expectRefusal(idb, 'cannot use')
    expect(same(idb.idb.read(idb.modern, 'files', 'database'), filled(4, 3))).toBe(true)
    expect(idb.idb.read(idb.modern, 'files', 'other')).toBe('kept')
    expect(idb.idb.log).toEqual([])
    expect(capture(idb).lengths.database).toBeNull()
  } finally {
    idb.restore()
  }
})

test('a hot legacy rollback journal does not create a Turso directory', async () => {
  const env = install()

  try {
    env.opfs.seed(
      `${env.path}/.opaque/legacy-0`,
      opaque(env.name, '', closed),
    )
    env.opfs.seed(
      `${env.path}/.opaque/legacy-1`,
      opaque(env.name, '-journal', Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8)),
    )
    const legacy = env.opfs.read(`${env.path}/.opaque/legacy-0`)

    env.opfs.ops.length = 0
    await expectRefusal(env, 'unfinished rollback journal')
    expect(same(env.opfs.read(`${env.path}/.opaque/legacy-0`), legacy)).toBe(true)
    expect(capture(env).lengths).toEqual({
      database: null,
      'database-wal': null,
      ready: null,
      'prepare-v1': null,
    })
    expect(mutations(env)).toEqual([])
  } finally {
    env.restore()
  }
})

test('a fresh OPFS database records an empty preparation before creating files', async () => {
  const env = install()

  try {
    const opened = await openStorage(env.name, env.path, env.legacy)

    expect(opened.kind).toBe(1)
    expect(opened.ready).toBe(false)
    const prepare = JSON.parse(new TextDecoder().decode(env.opfs.read(turso(env, 'prepare-v1'))))
    const emptyHash = await sha256(new Uint8Array())

    expect(prepare.source).toEqual({ kind: 'empty', name: env.name, path: env.path })
    expect(prepare.files.database).toEqual({ length: 0, sha256: emptyHash })
    expect(prepare.files['database-wal']).toEqual({ length: 0, sha256: emptyHash })
    expect(env.opfs.read(turso(env, 'database'))?.length).toBe(0)
    expect(env.opfs.read(turso(env, 'database-wal'))?.length).toBe(0)
    expect(env.opfs.read(turso(env, 'ready'))).toBeNull()
    const order = env.opfs.ops.map((op) => `${op.type}:${op.path.split('/').pop()}`)

    expect(order.indexOf('flush:prepare-v1')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('write:database')).toBeGreaterThan(order.indexOf('flush:prepare-v1'))
    expect(order.indexOf('write:database-wal')).toBeGreaterThan(order.indexOf('write:database'))
    fileWrite(opened.id, 'database', 0, closed)
    markReady(opened.id)
    await flushStorage()
    expect([...env.opfs.read(turso(env, 'ready'))]).toEqual([1])
    const readyFlush = env.opfs.ops.findIndex(
      (op) => op.type === 'flush' && op.path.endsWith('/ready'),
    )
    const removed = env.opfs.ops.findIndex((op) => op.type === 'remove')

    expect(readyFlush).toBeGreaterThanOrEqual(0)
    expect(removed).toBeGreaterThan(readyFlush)
    expect(env.opfs.read(turso(env, 'prepare-v1'))).toBeNull()
    await closeSettled(opened.id)
    env.opfs.ops.length = 0
    const again = await openStorage(env.name, env.path, env.legacy)

    expect(again.ready).toBe(true)
    expect(same(env.opfs.read(turso(env, 'database')), closed)).toBe(true)
    expect(env.opfs.ops.filter((op) => op.type === 'write')).toEqual([])
    expect(env.idb.read(placementDb, 'databases', env.key)).toBe(1)
    await closeSettled(again.id)
  } finally {
    env.restore()
  }
})

test('a fresh IndexedDB database records an empty preparation before the files', async () => {
  const env = install(false)

  try {
    const opened = await openStorage(env.name, env.path, env.legacy)

    expect(opened.kind).toBe(2)
    expect(opened.ready).toBe(false)
    const prepare = JSON.parse(
      new TextDecoder().decode(env.idb.read(env.modern, 'files', 'prepare-v1')),
    )

    expect(prepare.source.kind).toBe('empty')
    expect(prepare.files.database.length).toBe(0)
    expect(env.idb.read(env.modern, 'files', 'ready')).toBeUndefined()
    const firstKeys = env.idb.log.map((entry) => entry.keys.join(','))

    expect(firstKeys[0]).toBe('prepare-v1')
    expect(firstKeys.indexOf('database')).toBeGreaterThan(0)
    fileWrite(opened.id, 'database', 0, closed)
    markReady(opened.id)
    await flushStorage()
    expect(env.idb.read(env.modern, 'files', 'ready')).toBe(true)
    expect(same(env.idb.read(env.modern, 'files', 'database'), closed)).toBe(true)
    expect(env.idb.read(env.modern, 'files', 'prepare-v1')).toBeUndefined()
    await closeSettled(opened.id)
    env.idb.log.length = 0
    const again = await openStorage(env.name, env.path, env.legacy)

    expect(again.ready).toBe(true)
    expect(env.idb.log.filter((entry) => entry.db === env.modern)).toEqual([])
    expect(same(env.idb.read(env.modern, 'files', 'database'), closed)).toBe(true)
    await closeSettled(again.id)
  } finally {
    env.restore()
  }
})

test('a clean SQLite OPFS upgrade preserves the legacy pool and can be reopened', async () => {
  const env = install()

  try {
    const legacyPath = `${env.path}/.opaque/legacy-0`

    env.opfs.seed(legacyPath, opaque(env.name, '', closed))
    const legacy = env.opfs.read(legacyPath)
    const opened = await openStorage(env.name, env.path, env.legacy)

    expect(opened.ready).toBe(false)
    expect(same(env.opfs.read(turso(env, 'database')), closed)).toBe(true)
    expect(env.opfs.read(turso(env, 'database-wal'))?.length).toBe(0)
    expect(same(env.opfs.read(legacyPath), legacy)).toBe(true)
    const prepare = JSON.parse(new TextDecoder().decode(env.opfs.read(turso(env, 'prepare-v1'))))

    expect(prepare.source).toEqual({ kind: 'opfs', name: env.name, path: env.path })
    expect(prepare.files.database).toEqual({
      length: closed.length,
      sha256: await sha256(closed),
    })
    expect(prepare.files['database-wal'].length).toBe(0)
    const order = env.opfs.ops.map((op) => `${op.type}:${op.path.split('/').pop()}`)

    expect(order.indexOf('write:database')).toBeGreaterThan(order.indexOf('flush:prepare-v1'))
    markReady(opened.id)
    await flushStorage()
    await closeSettled(opened.id)
    env.opfs.live(legacyPath)[4096 + closed.length - 1] ^= 0xff
    env.opfs.ops.length = 0
    const again = await openStorage(env.name, env.path, env.legacy)
    const output = new Uint8Array(closed.length)

    expect(again.ready).toBe(true)
    expect(fileRead(again.id, 'database', 0, output)).toBe(closed.length)
    expect(same(output, closed)).toBe(true)
    expect(env.opfs.ops.filter((op) => op.type === 'write' && op.path.endsWith('/database'))).toEqual([])
    expect(env.opfs.read(legacyPath)[4096 + closed.length - 1]).toBe(
      legacy[4096 + closed.length - 1] ^ 0xff,
    )
    await closeSettled(again.id)
  } finally {
    env.restore()
  }
})

test('a committed dirty WAL upgrade keeps both images and ignores a later legacy edit', async () => {
  const env = install()

  try {
    env.opfs.seed(`${env.path}/.opaque/main`, opaque(env.name, '', dirty))
    env.opfs.seed(`${env.path}/.opaque/wal`, opaque(env.name, '-wal', dirtyWal))
    const opened = await openStorage(env.name, env.path, env.legacy)

    expect(same(env.opfs.read(turso(env, 'database')), dirty)).toBe(true)
    expect(same(env.opfs.read(turso(env, 'database-wal')), dirtyWal)).toBe(true)
    expect(env.opfs.read(`${env.path}/.opaque/wal`)?.length).toBe(4096 + dirtyWal.length)
    markReady(opened.id)
    await flushStorage()
    await closeSettled(opened.id)
    env.opfs.live(`${env.path}/.opaque/main`)[5000] ^= 0xff
    env.opfs.ops.length = 0
    const again = await openStorage(env.name, env.path, env.legacy)

    expect(again.ready).toBe(true)
    expect(same(env.opfs.read(turso(env, 'database')), dirty)).toBe(true)
    expect(same(env.opfs.read(turso(env, 'database-wal')), dirtyWal)).toBe(true)
    expect(env.opfs.ops.filter((op) => op.type === 'write')).toEqual([])
    await closeSettled(again.id)
  } finally {
    env.restore()
  }
})

test('an IndexedDB legacy image is copied once and a second open ignores a changed source', async () => {
  const env = install()

  try {
    const walBlock = filled(16, 9)

    env.idb.seed(env.legacy, 'blocks', [
      ['main', { path: `/${env.name}`, offset: 0, data: closed.slice() }],
      ['wal', { path: `/${env.name}-wal`, offset: 0, data: walBlock.slice() }],
    ])
    const opened = await openStorage(env.name, env.path, env.legacy)

    expect(opened.kind).toBe(2)
    expect(opened.ready).toBe(false)
    expect(same(env.idb.read(env.modern, 'files', 'database'), closed)).toBe(true)
    expect(env.idb.read(env.modern, 'files', 'database-wal')?.length).toBe(0)
    expect(same(env.idb.read(env.legacy, 'blocks', 'wal').data, walBlock)).toBe(true)
    expect(capture(env).lengths.database).toBeNull()
    const keys = env.idb.log.map((entry) => entry.keys[0])

    expect(keys[0]).toBe('prepare-v1')
    expect(keys.indexOf('database')).toBeGreaterThan(0)
    markReady(opened.id)
    await flushStorage()
    await closeSettled(opened.id)
    env.idb.seed(env.legacy, 'blocks', [
      ['main', { path: `/${env.name}`, offset: 0, data: dirty.slice() }],
    ])
    env.idb.log.length = 0
    const again = await openStorage(env.name, env.path, env.legacy)

    expect(again.ready).toBe(true)
    expect(same(env.idb.read(env.modern, 'files', 'database'), closed)).toBe(true)
    expect(env.idb.log.filter((entry) => entry.db === env.modern)).toEqual([])
    await closeSettled(again.id)
  } finally {
    env.restore()
  }
})

test('interruption before the copy leaves the preparation and no database bytes', async () => {
  const env = install()

  try {
    const legacyPath = `${env.path}/.opaque/legacy-0`

    env.opfs.seed(legacyPath, opaque(env.name, '', closed))
    env.opfs.hooks.failCreate = 'database'
    const beforeLegacy = env.opfs.read(legacyPath)

    await expectRefusal(env, 'interrupted')
    const counts = capture(env).lengths

    expect(counts.database).toBeNull()
    expect(counts['database-wal']).toBeNull()
    expect(counts.ready).toBeNull()
    expect(counts['prepare-v1']).toBeGreaterThan(0)
    expect(same(env.opfs.read(legacyPath), beforeLegacy)).toBe(true)
    const prepare = env.opfs.read(turso(env, 'prepare-v1'))

    env.opfs.hooks.failCreate = null
    env.opfs.ops.length = 0
    const opened = await openStorage(env.name, env.path, env.legacy)

    expect(opened.ready).toBe(false)
    expect(same(env.opfs.read(turso(env, 'database')), closed)).toBe(true)
    expect(env.opfs.read(turso(env, 'database-wal'))?.length).toBe(0)
    expect(same(env.opfs.read(turso(env, 'prepare-v1')), prepare)).toBe(true)
    expect(same(env.opfs.read(legacyPath), beforeLegacy)).toBe(true)
    expect(env.opfs.ops.filter((op) => op.path.endsWith('/prepare-v1') && op.type === 'write')).toEqual([])
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})

test('interruption during the WAL copy keeps the finished main image', async () => {
  const env = install()

  try {
    env.opfs.seed(`${env.path}/.opaque/main`, opaque(env.name, '', dirty))
    env.opfs.seed(`${env.path}/.opaque/wal`, opaque(env.name, '-wal', dirtyWal))
    env.opfs.hooks.partialWal = 8
    await expectRefusal(env, 'interrupted')
    const during = capture(env)

    expect(during.lengths.database).toBe(dirty.length)
    expect(during.lengths['database-wal']).toBe(8)
    expect(during.lengths.ready).toBeNull()
    expect(same(during.files.database, dirty)).toBe(true)
    expect(same(during.files['database-wal'], dirtyWal.subarray(0, 8))).toBe(true)
    env.opfs.hooks.partialWal = null
    env.opfs.ops.length = 0
    const opened = await openStorage(env.name, env.path, env.legacy)

    expect(same(env.opfs.read(turso(env, 'database')), dirty)).toBe(true)
    expect(same(env.opfs.read(turso(env, 'database-wal')), dirtyWal)).toBe(true)
    expect(env.opfs.ops.filter((op) => op.type === 'write' && op.path.endsWith('/database'))).toEqual([])
    expect(env.opfs.ops.some((op) => op.type === 'write' && op.path.endsWith('/database-wal'))).toBe(true)
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})

test('IndexedDB interruption before the main copy and during the WAL copy keeps prior commits', async () => {
  const env = install()

  try {
    env.idb.seed(env.legacy, 'blocks', [
      ['main', { path: `/${env.name}`, offset: 0, data: closed.slice() }],
    ])
    env.idb.hooks.failKey = 'database'
    await expectRefusal(env, 'interrupted')
    expect(env.idb.read(env.modern, 'files', 'database')).toBeUndefined()
    expect(env.idb.read(env.modern, 'files', 'database-wal')).toBeUndefined()
    expect(env.idb.read(env.modern, 'files', 'prepare-v1')?.length).toBeGreaterThan(0)
    const prepare = env.idb.read(env.modern, 'files', 'prepare-v1')

    env.idb.hooks.failKey = 'database-wal'
    await expectRefusal(env, 'interrupted')
    expect(same(env.idb.read(env.modern, 'files', 'database'), closed)).toBe(true)
    expect(env.idb.read(env.modern, 'files', 'database-wal')).toBeUndefined()
    expect(same(env.idb.read(env.modern, 'files', 'prepare-v1'), prepare)).toBe(true)
    env.idb.hooks.failKey = null
    const opened = await openStorage(env.name, env.path, env.legacy)

    expect(same(env.idb.read(env.modern, 'files', 'database'), closed)).toBe(true)
    expect(env.idb.read(env.modern, 'files', 'database-wal')?.length).toBe(0)
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})

test('a durable marker stays authoritative when preparation cleanup was interrupted', async () => {
  const env = install()

  try {
    env.opfs.seed(turso(env, 'database'), closed)
    env.opfs.seed(turso(env, 'database-wal'), dirtyWal)
    env.opfs.seed(turso(env, 'ready'), Uint8Array.of(1))
    env.opfs.seed(turso(env, 'prepare-v1'), Uint8Array.of(0xff, 0xfe, 0xfd))
    const before = capture(env)

    env.opfs.ops.length = 0
    const opened = await openStorage(env.name, env.path, env.legacy)
    const output = new Uint8Array(closed.length)

    expect(opened.ready).toBe(true)
    expect(fileRead(opened.id, 'database', 0, output)).toBe(closed.length)
    expect(same(output, closed)).toBe(true)
    expect(fileSize(opened.id, 'database-wal')).toBe(dirtyWal.length)
    expectSameCapture(before, capture(env))
    expect(env.opfs.ops.filter((op) => op.type === 'write' || op.type === 'truncate')).toEqual([])
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }

  const idb = install()

  try {
    idb.idb.seed(idb.modern, 'files', [
      ['database', closed.slice()],
      ['database-wal', filled(3, 2)],
      ['ready', true],
      ['prepare-v1', Uint8Array.of(0xff, 0xfe)],
    ])
    idb.idb.log.length = 0
    const before = idbCapture(idb)
    const opened = await openStorage(idb.name, idb.path, idb.legacy)

    expect(opened.ready).toBe(true)
    expect(opened.kind).toBe(2)
    expectSameCapture(before, idbCapture(idb))
    expect(idb.idb.log.filter((entry) => entry.db === idb.modern)).toEqual([])
    await closeSettled(opened.id)
  } finally {
    idb.restore()
  }
})

test('a resumed copy refuses a source that no longer matches and a database that diverges', async () => {
  const env = install()

  try {
    const legacyPath = `${env.path}/.opaque/legacy-0`

    env.opfs.seed(legacyPath, opaque(env.name, '', closed))
    env.opfs.hooks.failCreate = 'database'
    await expectRefusal(env, 'interrupted')
    const prepare = env.opfs.read(turso(env, 'prepare-v1'))

    env.opfs.live(legacyPath)[4096 + 200] ^= 0xff
    env.opfs.hooks.failCreate = null
    env.opfs.ops.length = 0
    await expectRefusal(env, 'different source')
    expect(capture(env).lengths.database).toBeNull()
    expect(same(env.opfs.read(turso(env, 'prepare-v1')), prepare)).toBe(true)
    expect(env.opfs.read(legacyPath)[4096 + 200]).not.toBe(closed[200])
    expect(mutations(env)).toEqual([])
  } finally {
    env.restore()
  }

  const diverged = install()

  try {
    diverged.opfs.seed(`${diverged.path}/.opaque/legacy-0`, opaque(diverged.name, '', closed))
    const opened = await openStorage(diverged.name, diverged.path, diverged.legacy)

    await closeSettled(opened.id)
    const junk = filled(200, 9)

    diverged.opfs.seed(turso(diverged, 'database'), junk)
    diverged.opfs.ops.length = 0
    const placement = diverged.idb.read(placementDb, 'databases', diverged.key)

    await expectRefusal(diverged, 'diverges from its preparation', placement)
    expect(same(diverged.opfs.read(turso(diverged, 'database')), junk)).toBe(true)
    expect(mutations(diverged)).toEqual([])
  } finally {
    diverged.restore()
  }
})

test('a committed database may omit a clean WAL and still opens the engine file', async () => {
  const env = install()

  try {
    env.opfs.seed(turso(env, 'database'), closed)
    env.opfs.seed(turso(env, 'ready'), Uint8Array.of(1))
    env.opfs.ops.length = 0
    const opened = await openStorage(env.name, env.path, env.legacy)

    expect(opened.ready).toBe(true)
    expect(fileSize(opened.id, 'database-wal')).toBe(0)
    expect(same(env.opfs.read(turso(env, 'database')), closed)).toBe(true)
    expect(env.opfs.read(turso(env, 'database-wal'))?.length).toBe(0)
    expect(env.opfs.ops.filter((op) => op.type === 'write' || op.type === 'truncate')).toEqual([])
    expect([...env.opfs.read(turso(env, 'ready'))]).toEqual([1])
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }

  const idb = install()

  try {
    idb.idb.seed(idb.modern, 'files', [
      ['database', closed.slice()],
      ['ready', true],
    ])
    idb.idb.log.length = 0
    const opened = await openStorage(idb.name, idb.path, idb.legacy)

    expect(opened.ready).toBe(true)
    expect(fileSize(opened.id, 'database-wal')).toBe(0)
    expect(idb.idb.read(idb.modern, 'files', 'database-wal')).toBeUndefined()
    expect(same(idb.idb.read(idb.modern, 'files', 'database'), closed)).toBe(true)
    expect(idb.idb.log.filter((entry) => entry.db === idb.modern)).toEqual([])
    await closeSettled(opened.id)
  } finally {
    idb.restore()
  }
})

test('an unreadable preparation without a marker is preserved', async () => {
  const env = install()

  try {
    env.opfs.seed(turso(env, 'prepare-v1'), Uint8Array.of(0xff, 0xfe))
    env.opfs.ops.length = 0
    await expectRefusal(env, 'preparation is unreadable')
    expect([...env.opfs.read(turso(env, 'prepare-v1'))]).toEqual([0xff, 0xfe])
    expect(capture(env).lengths.database).toBeNull()
    expect(mutations(env)).toEqual([])
  } finally {
    env.restore()
  }
})

test('OPFS still opens when Web Locks are absent and records placement', async () => {
  const env = install()

  try {
    env.idb.drop(placementDb)
    globalThis.navigator.locks = undefined
    const opened = await openStorage(env.name, env.path, env.legacy)

    fileWrite(opened.id, 'database', 0, closed)
    markReady(opened.id)
    await flushStorage()
    await closeSettled(opened.id)
    expect(env.idb.read(placementDb, 'databases', env.key)).toBe(1)
    expect(env.idb.has(env.modern)).toBe(false)
  } finally {
    env.restore()
  }
})

test('a committed open reads one marker byte, at most 100 header bytes, and no WAL or legacy bytes', async () => {
  const env = install()

  try {
    env.opfs.seed(turso(env, 'database'), closed)
    env.opfs.seed(turso(env, 'database-wal'), dirtyWal)
    env.opfs.seed(turso(env, 'ready'), Uint8Array.of(1))
    env.opfs.reads.length = 0
    const opened = await openStorage(env.name, env.path, env.legacy)

    expect(opened.ready).toBe(true)
    expect(bytesRead(env, 'ready')).toBe(1)
    expect(bytesRead(env, 'database')).toBeGreaterThan(0)
    expect(bytesRead(env, 'database')).toBeLessThanOrEqual(100)
    expect(bytesRead(env, 'database-wal')).toBe(0)
    expect(env.opfs.reads.some((read) => read.path.includes('/.opaque/'))).toBe(false)
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})

test('an oversized ready marker and preparation record are refused without reading their bodies', async () => {
  const ready = install()

  try {
    const huge = new Uint8Array(1024 * 1024)

    huge[0] = 2
    ready.opfs.seed(turso(ready, 'ready'), huge)
    ready.opfs.seed(turso(ready, 'database'), closed)
    ready.opfs.reads.length = 0
    await expectRefusal(ready, 'continues past')
    expect(bytesRead(ready, 'ready')).toBe(0)
    expect(bytesRead(ready, 'database')).toBe(0)
    expect(ready.opfs.read(turso(ready, 'ready')).length).toBe(1024 * 1024)
  } finally {
    ready.restore()
  }

  const prepared = install()

  try {
    prepared.opfs.seed(turso(prepared, 'prepare-v1'), new Uint8Array(1024 * 1024))
    prepared.opfs.reads.length = 0
    await expectRefusal(prepared, 'preparation is unreadable')
    expect(bytesRead(prepared, 'prepare-v1')).toBe(0)
    expect(prepared.opfs.read(turso(prepared, 'prepare-v1')).length).toBe(1024 * 1024)
  } finally {
    prepared.restore()
  }
})

test('an unmarked modern payload is refused from file sizes', async () => {
  const env = install()

  try {
    env.opfs.seed(turso(env, 'database'), closed)
    env.opfs.seed(turso(env, 'database-wal'), dirtyWal)
    env.opfs.reads.length = 0
    await expectRefusal(env, 'ahead of a readiness marker')
    expect(bytesRead(env, 'database')).toBe(0)
    expect(bytesRead(env, 'database-wal')).toBe(0)
    expect(same(env.opfs.read(turso(env, 'database')), closed)).toBe(true)
    expect(same(env.opfs.read(turso(env, 'database-wal')), dirtyWal)).toBe(true)
  } finally {
    env.restore()
  }
})

test('an existing IndexedDB fallback rejects ambiguous OPFS files, including a missing or empty marker', async () => {
  const env = install()

  try {
    env.idb.seed(env.modern, 'files', [
      ['database', filled(4, 3)],
      ['ready', true],
    ])
    env.opfs.seed(turso(env, 'database'), closed)
    env.opfs.reads.length = 0
    await expectRefusal(env, 'reconcile')
    expect(bytesRead(env, 'database')).toBe(0)
    expect(same(env.idb.read(env.modern, 'files', 'database'), filled(4, 3))).toBe(true)
    env.opfs.seed(turso(env, 'ready'), new Uint8Array())
    env.opfs.reads.length = 0
    await expectRefusal(env, 'reconcile')
    expect(bytesRead(env, 'database')).toBe(0)
    expect(same(env.opfs.read(turso(env, 'database')), closed)).toBe(true)
    env.opfs.seed(turso(env, 'prepare-v1'), Uint8Array.of(9, 9, 9))
    await expectRefusal(env, 'reconcile')
    expect([...env.opfs.read(turso(env, 'prepare-v1'))]).toEqual([9, 9, 9])
  } finally {
    env.restore()
  }
})

test('a permission failure while checking OPFS content does not open the IndexedDB copy', async () => {
  const env = install()

  try {
    env.idb.seed(env.modern, 'files', [
      ['database', filled(4, 8)],
      ['ready', true],
    ])
    env.opfs.seed(turso(env, 'database'), closed)
    env.opfs.hooks.denyGetFile = true
    await expectRefusal(env, 'permission denied')
    expect(same(env.idb.read(env.modern, 'files', 'database'), filled(4, 8))).toBe(true)
    expect(same(env.opfs.read(turso(env, 'database')), closed)).toBe(true)
    expect(env.idb.log.filter((entry) => entry.db === env.modern)).toEqual([])
  } finally {
    env.restore()
  }
})

test('a long database name is refused before OPFS or IndexedDB creates anything', async () => {
  const name = 'n'.repeat(5000)
  const opfs = install()

  try {
    let caught = null

    try {
      await openStorage(name, opfs.path, opfs.legacy)
    } catch (error) {
      caught = error
    }
    expect(String(caught)).toContain('preparation is unreadable')
    expect(String(caught).match(/STORE_UNAVAILABLE/g)).toHaveLength(1)
    expect(capture(opfs).lengths).toEqual({
      database: null,
      'database-wal': null,
      ready: null,
      'prepare-v1': null,
    })
    expect(mutations(opfs)).toEqual([])
    expect(opfs.idb.read(placementDb, 'databases', opfs.key)).toBe(undefined)
    expect(opfs.idb.has(opfs.modern)).toBe(false)
  } finally {
    opfs.restore()
  }

  const idb = install(false)

  try {
    let caught = null

    try {
      await openStorage(name, idb.path, idb.legacy)
    } catch (error) {
      caught = error
    }
    expect(String(caught)).toContain('preparation is unreadable')
    expect(String(caught).match(/STORE_UNAVAILABLE/g)).toHaveLength(1)
    expect(idb.idb.has(idb.modern)).toBe(false)
    expect(idb.idb.read(placementDb, 'databases', idb.key)).toBe(undefined)
    expect(idb.idb.log.filter((entry) => entry.db === idb.modern)).toEqual([])
  } finally {
    idb.restore()
  }
})

test('a committed open accepts a long database name', async () => {
  const name = 'n'.repeat(5000)
  const opfs = install()

  try {
    opfs.opfs.seed(turso(opfs, 'database'), closed)
    opfs.opfs.seed(turso(opfs, 'ready'), Uint8Array.of(1))
    const opened = await openStorage(name, opfs.path, opfs.legacy)

    expect(opened.ready).toBe(true)
    expect(opened.kind).toBe(1)
    await closeSettled(opened.id)
  } finally {
    opfs.restore()
  }

  const idb = install(false)

  try {
    idb.idb.seed(`kizunasync-turso-v1:${idb.legacy}:${name}`, 'files', [
      ['database', closed.slice()],
      ['ready', true],
    ])
    const opened = await openStorage(name, idb.path, idb.legacy)

    expect(opened.ready).toBe(true)
    expect(opened.kind).toBe(2)
    await closeSettled(opened.id)
  } finally {
    idb.restore()
  }
})

test('a later IndexedDB flush leaves a preparation record that survived the commit', async () => {
  const env = install(false)

  try {
    const opened = await openStorage(env.name, env.path, env.legacy)

    fileWrite(opened.id, 'database', 0, closed)
    env.idb.hooks.failDelete = 'prepare-v1'
    markReady(opened.id)
    await flushStorage()
    expect(env.idb.read(env.modern, 'files', 'ready')).toBe(true)
    expect(env.idb.read(env.modern, 'files', 'prepare-v1')?.length).toBeGreaterThan(0)
    env.idb.hooks.failDelete = null
    env.idb.log.length = 0
    fileWrite(opened.id, 'database-wal', 0, Uint8Array.of(1))
    await flushStorage()
    expect(env.idb.read(env.modern, 'files', 'prepare-v1')?.length).toBeGreaterThan(0)
    expect(
      env.idb.log.some((entry) =>
        entry.keys.some((key) => String(key).includes('prepare-v1')),
      ),
    ).toBe(false)
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})

function place(env, kind) {
  env.idb.seed(placementDb, 'databases', [[env.key, kind]])
}
function rootRefused(name = 'SecurityError') {
  globalThis.navigator.storage.getDirectory = async () => {
    const error = new Error('refused')

    error.name = name

    throw error
  }
}

for (const [label, hook, value] of [
  ['directory', 'denyDirectory', 'turso-v1'],
  ['file', 'denyFile', true],
  ['sync handle', 'denySync', true],
]) {
  test(`a ${label} permission denial after the OPFS root succeeds keeps the original bytes`, async () => {
    const env = install()

    try {
      env.opfs.seed(turso(env, 'database'), closed)
      env.opfs.seed(turso(env, 'database-wal'), dirtyWal)
      env.opfs.seed(turso(env, 'ready'), Uint8Array.of(1))
      place(env, 1)
      const before = capture(env)

      env.opfs.hooks[hook] = value
      env.opfs.ops.length = 0
      await expectRefusal(env, 'existing OPFS database is inaccessible', 1)
      expectSameCapture(before, capture(env))
      expect(env.idb.has(env.modern)).toBe(false)
      expect(mutations(env)).toEqual([])
      env.opfs.hooks[hook] = hook === 'denyDirectory' ? null : false
      const opened = await openStorage(env.name, env.path, env.legacy)
      const output = new Uint8Array(closed.length)

      expect(opened.kind).toBe(1)
      expect(opened.ready).toBe(true)
      expect(fileRead(opened.id, 'database', 0, output)).toBe(closed.length)
      expect(same(output, closed)).toBe(true)
      expect(fileSize(opened.id, 'database-wal')).toBe(dirtyWal.length)
      expect(env.idb.has(env.modern)).toBe(false)
      expect(env.idb.read(placementDb, 'databases', env.key)).toBe(1)
      await closeSettled(opened.id)
    } finally {
      env.restore()
    }
  })
}

test('the app inventory protects a hidden OPFS database after both placement records disappear', async () => {
  const env = install()

  try {
    env.opfs.seed(turso(env, 'database'), closed)
    env.opfs.seed(turso(env, 'ready'), Uint8Array.of(1))
    const before = capture(env)
    const getDirectory = globalThis.navigator.storage.getDirectory

    rootRefused()
    await expectRefusal(env, 'existing OPFS database is inaccessible', undefined, 1)
    expectSameCapture(before, capture(env))
    expect(env.idb.has(env.modern)).toBe(false)
    expect(env.idb.has('kizunasync-turso-history-v1')).toBe(false)
    globalThis.navigator.storage.getDirectory = getDirectory
    const opened = await openStorage(env.name, env.path, env.legacy, 1)

    expect(opened.ready).toBe(true)
    expect(opened.kind).toBe(1)
    expect(env.idb.read(placementDb, 'databases', env.key)).toBe(1)
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})

test('an inventory entry may never create a new database or replace a different choice', async () => {
  const env = install()

  try {
    for (const expected of [1, 2]) {
      await expectRefusal(env, 'no committed database', undefined, expected)
    }
    await expectRefusal(env, 'stored placement record cannot be used', undefined, 3)
    place(env, 2)
    await expectRefusal(env, 'does not match', 2, 1)
    expect(env.idb.has(env.modern)).toBe(false)
    expect(mutations(env)).toEqual([])
  } finally {
    env.restore()
  }
})

test('an inventory entry requires a lock even if the OPFS image is otherwise accessible', async () => {
  const env = install()

  try {
    env.opfs.seed(turso(env, 'database'), closed)
    env.opfs.seed(turso(env, 'ready'), Uint8Array.of(1))
    globalThis.navigator.locks = undefined
    await expectRefusal(env, 'Web Locks', undefined, 1)
    expect(env.idb.has('kizunasync-turso-history-v1')).toBe(false)
  } finally {
    env.restore()
  }
})

for (const [backend, expected] of [['OPFS', 1], ['IndexedDB', 2]]) {
  test(`a known ${backend} replica never adopts an interrupted first install`, async () => {
    const env = install(expected === 1)

    try {
      const fresh = await openStorage(env.name, env.path, env.legacy)

      expect(fresh.ready).toBe(false)
      await closeSettled(fresh.id)
      const snapshot = expected === 1 ? capture : idbCapture
      const before = snapshot(env)

      expect(before.lengths['prepare-v1']).toBeGreaterThan(0)
      await expectRefusal(env, 'no committed database', undefined, expected)
      expectSameCapture(before, snapshot(env))
      const resumed = await openStorage(env.name, env.path, env.legacy)

      expect(resumed.ready).toBe(false)
      expect(resumed.kind).toBe(expected)
      await closeSettled(resumed.id)
    } finally {
      env.restore()
    }
  })
}

test('a permission change during an OPFS upgrade preserves the preparation and the legacy bytes', async () => {
  const env = install()

  try {
    const legacyPath = `${env.path}/.opaque/legacy-0`

    env.opfs.seed(legacyPath, opaque(env.name, '', closed))
    env.opfs.hooks.failCreate = 'database'
    await expectRefusal(env, 'interrupted')
    const prepare = env.opfs.read(turso(env, 'prepare-v1'))
    const legacy = env.opfs.read(legacyPath)

    env.opfs.hooks.failCreate = null
    place(env, 1)
    env.opfs.hooks.denyDirectory = 'turso-v1'
    env.opfs.ops.length = 0
    await expectRefusal(env, 'existing OPFS database is inaccessible', 1)
    expect(same(env.opfs.read(turso(env, 'prepare-v1')), prepare)).toBe(true)
    expect(same(env.opfs.read(legacyPath), legacy)).toBe(true)
    expect(env.idb.has(env.modern)).toBe(false)
    expect(mutations(env)).toEqual([])
    env.opfs.hooks.denyDirectory = null
    const opened = await openStorage(env.name, env.path, env.legacy)

    expect(opened.kind).toBe(1)
    expect(same(env.opfs.read(turso(env, 'database')), closed)).toBe(true)
    expect(same(env.opfs.read(legacyPath), legacy)).toBe(true)
    expect(env.idb.has(env.modern)).toBe(false)
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})

test('a recorded IndexedDB placement with no image does not create a database', async () => {
  const env = install()

  try {
    place(env, 2)
    await expectRefusal(env, 'no committed database or preparation', 2)
    expect(capture(env).lengths).toEqual({
      database: null,
      'database-wal': null,
      ready: null,
      'prepare-v1': null,
    })
    expect(env.idb.has(env.modern)).toBe(false)
    expect(mutations(env)).toEqual([])
  } finally {
    env.restore()
  }
})

test('a recorded OPFS placement does not switch to a lone IndexedDB image', async () => {
  const env = install()

  try {
    place(env, 1)
    env.idb.seed(env.modern, 'files', [
      ['database', closed.slice()],
      ['ready', true],
    ])
    const before = idbCapture(env)

    await expectRefusal(env, 'does not match the stored database', 1)
    expectSameCapture(before, idbCapture(env))
    expect(capture(env).lengths.database).toBeNull()
    expect(mutations(env)).toEqual([])
    place(env, 2)
    const opened = await openStorage(env.name, env.path, env.legacy)

    expect(opened.kind).toBe(2)
    expect(opened.ready).toBe(true)
    expect(same(env.idb.read(env.modern, 'files', 'database'), closed)).toBe(true)
    expect(env.idb.read(placementDb, 'databases', env.key)).toBe(2)
    expect(capture(env).lengths.database).toBeNull()
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})

test('a stale placement does not overwrite a nonempty store', async () => {
  const env = install()

  try {
    place(env, 1)
    env.opfs.seed(turso(env, 'database'), closed)
    env.opfs.seed(turso(env, 'database-wal'), dirtyWal)
    const before = capture(env)

    await expectRefusal(env, 'ahead of a readiness marker', 1)
    expectSameCapture(before, capture(env))
    expect(env.idb.has(env.modern)).toBe(false)
    expect(mutations(env)).toEqual([])
  } finally {
    env.restore()
  }
})

test('a recorded IndexedDB placement does not switch to a lone OPFS image', async () => {
  const env = install()

  try {
    place(env, 2)
    env.opfs.seed(turso(env, 'database'), closed)
    env.opfs.seed(turso(env, 'ready'), Uint8Array.of(1))
    const before = capture(env)

    await expectRefusal(env, 'does not match the stored database', 2)
    expectSameCapture(before, capture(env))
    expect(env.idb.has(env.modern)).toBe(false)
    expect(mutations(env)).toEqual([])
    place(env, 1)
    const opened = await openStorage(env.name, env.path, env.legacy)
    const output = new Uint8Array(closed.length)

    expect(opened.kind).toBe(1)
    expect(opened.ready).toBe(true)
    expect(fileRead(opened.id, 'database', 0, output)).toBe(closed.length)
    expect(same(output, closed)).toBe(true)
    expect(env.idb.read(placementDb, 'databases', env.key)).toBe(1)
    expect(env.idb.has(env.modern)).toBe(false)
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})

test('a malformed placement value is not treated as a missing record', async () => {
  const env = install()

  try {
    env.idb.seed(placementDb, 'databases', [[env.key, 99]])
    await expectRefusal(env, 'stored placement record cannot be used', 99)
    expect(capture(env).lengths).toEqual({
      database: null,
      'database-wal': null,
      ready: null,
      'prepare-v1': null,
    })
    expect(env.idb.has(env.modern)).toBe(false)
    expect(mutations(env)).toEqual([])
    env.opfs.seed(turso(env, 'database'), closed)
    env.opfs.seed(turso(env, 'ready'), Uint8Array.of(1))
    const before = capture(env)

    await expectRefusal(env, 'stored placement record cannot be used', 99)
    expectSameCapture(before, capture(env))
    expect(env.idb.has(env.modern)).toBe(false)
    expect(env.idb.read(placementDb, 'databases', env.key)).toBe(99)
  } finally {
    env.restore()
  }
})

test('a recorded OPFS open reads the marker once and does not acquire handles twice', async () => {
  const env = install()

  try {
    place(env, 1)
    env.opfs.seed(turso(env, 'database'), closed)
    env.opfs.seed(turso(env, 'database-wal'), dirtyWal)
    env.opfs.seed(turso(env, 'ready'), Uint8Array.of(1))
    env.opfs.reads.length = 0
    const opened = await openStorage(env.name, env.path, env.legacy)

    expect(opened.kind).toBe(1)
    expect(opened.ready).toBe(true)
    expect(bytesRead(env, 'ready')).toBe(1)
    expect(bytesRead(env, 'database')).toBeGreaterThan(0)
    expect(bytesRead(env, 'database')).toBeLessThanOrEqual(100)
    expect(bytesRead(env, 'database-wal')).toBe(0)
    expect(env.opfs.acquisitions).toBe(3)
    expect(env.opfs.reads.some((read) => read.path.includes('/.opaque/'))).toBe(false)
    expect(env.idb.gets.filter((key) => key === 'database')).toEqual([])
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})

test('a recorded IndexedDB open reads its payload once', async () => {
  const env = install()

  try {
    place(env, 2)
    env.idb.seed(env.modern, 'files', [
      ['database', closed.slice()],
      ['ready', true],
    ])
    env.idb.gets.length = 0
    const opened = await openStorage(env.name, env.path, env.legacy)

    expect(opened.kind).toBe(2)
    expect(opened.ready).toBe(true)
    expect(env.idb.gets.filter((key) => key === 'database')).toEqual(['database'])
    expect(same(env.idb.read(env.modern, 'files', 'database'), closed)).toBe(true)
    expect(capture(env).lengths.database).toBeNull()
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})

test('a missing placement accepts one image and refuses two', async () => {
  const opfs = install()

  try {
    opfs.idb.drop(placementDb)
    opfs.opfs.seed(turso(opfs, 'database'), closed)
    opfs.opfs.seed(turso(opfs, 'ready'), Uint8Array.of(1))
    const opened = await openStorage(opfs.name, opfs.path, opfs.legacy)

    expect(opened.kind).toBe(1)
    expect(opened.ready).toBe(true)
    expect(opfs.idb.read(placementDb, 'databases', opfs.key)).toBe(1)
    expect(opfs.idb.has(opfs.modern)).toBe(false)
    await closeSettled(opened.id)
  } finally {
    opfs.restore()
  }

  const idb = install(false)

  try {
    idb.idb.drop(placementDb)
    idb.idb.seed(idb.modern, 'files', [
      ['database', closed.slice()],
      ['ready', true],
    ])
    const opened = await openStorage(idb.name, idb.path, idb.legacy)

    expect(opened.kind).toBe(2)
    expect(opened.ready).toBe(true)
    expect(idb.idb.read(placementDb, 'databases', idb.key)).toBe(2)
    expect(same(idb.idb.read(idb.modern, 'files', 'database'), closed)).toBe(true)
    await closeSettled(opened.id)
  } finally {
    idb.restore()
  }

  const both = install()

  try {
    both.idb.drop(placementDb)
    both.opfs.seed(turso(both, 'database'), closed)
    both.opfs.seed(turso(both, 'ready'), Uint8Array.of(1))
    both.idb.seed(both.modern, 'files', [
      ['database', filled(closed.length, 3)],
      ['ready', true],
    ])
    const before = capture(both)
    const idbBefore = idbCapture(both)
    let caught = null

    try {
      await openStorage(both.name, both.path, both.legacy)
    } catch (error) {
      caught = error
    }
    expect(String(caught)).toContain('STORE_UNAVAILABLE')
    expect(String(caught)).toContain('reconcile')
    expectSameCapture(before, capture(both))
    expectSameCapture(idbBefore, idbCapture(both))
    expect(both.idb.has(placementDb)).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(both.locks.held.size).toBe(0)
    expect(both.opfs.openCount).toBe(0)
  } finally {
    both.restore()
  }
})

test('an unavailable recorded IndexedDB database is not replaced', async () => {
  const env = install()

  try {
    env.idb.seed(env.modern, 'files', [
      ['database', closed.slice()],
      ['ready', true],
    ])
    const before = idbCapture(env)

    env.idb.hooks.failOpen = env.modern
    await expectRefusal(env, 'unavailable')
    expectSameCapture(before, idbCapture(env))
    expect(capture(env).lengths.database).toBeNull()
    expect(mutations(env)).toEqual([])
  } finally {
    env.restore()
  }
})

test('a failed placement write after the readiness marker still reopens the same image', async () => {
  const opfs = install()

  try {
    const opened = await openStorage(opfs.name, opfs.path, opfs.legacy)

    expect(opfs.idb.read(placementDb, 'databases', opfs.key)).toBe(undefined)
    fileWrite(opened.id, 'database', 0, closed)
    opfs.idb.hooks.failKey = opfs.key
    markReady(opened.id)
    let caught = null

    try {
      await flushStorage()
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect([...opfs.opfs.read(turso(opfs, 'ready'))]).toEqual([1])
    expect(same(opfs.opfs.read(turso(opfs, 'database')), closed)).toBe(true)
    expect(opfs.idb.read(placementDb, 'databases', opfs.key)).toBe(undefined)
    expect(opfs.idb.has(opfs.modern)).toBe(false)
    opfs.idb.hooks.failKey = null
    await flushStorage()
    expect(opfs.idb.read(placementDb, 'databases', opfs.key)).toBe(1)
    await closeSettled(opened.id)
    const again = await openStorage(opfs.name, opfs.path, opfs.legacy)
    const output = new Uint8Array(closed.length)

    expect(again.kind).toBe(1)
    expect(again.ready).toBe(true)
    expect(fileRead(again.id, 'database', 0, output)).toBe(closed.length)
    expect(same(output, closed)).toBe(true)
    await closeSettled(again.id)
  } finally {
    opfs.restore()
  }

  const idb = install(false)

  try {
    idb.idb.drop(placementDb)
    const opened = await openStorage(idb.name, idb.path, idb.legacy)

    fileWrite(opened.id, 'database', 0, closed)
    idb.idb.hooks.failKey = idb.key
    markReady(opened.id)
    let caught = null

    try {
      await flushStorage()
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(idb.idb.read(idb.modern, 'files', 'ready')).toBe(true)
    expect(same(idb.idb.read(idb.modern, 'files', 'database'), closed)).toBe(true)
    expect(idb.idb.read(placementDb, 'databases', idb.key)).toBeUndefined()
    idb.idb.hooks.failKey = null
    await flushStorage()
    expect(idb.idb.read(placementDb, 'databases', idb.key)).toBe(2)
    await closeSettled(opened.id)
    const again = await openStorage(idb.name, idb.path, idb.legacy)

    expect(again.kind).toBe(2)
    expect(again.ready).toBe(true)
    expect(same(idb.idb.read(idb.modern, 'files', 'database'), closed)).toBe(true)
    await closeSettled(again.id)
  } finally {
    idb.restore()
  }
})

test('two databases keep separate placement records and bytes', async () => {
  const env = install()

  try {
    env.idb.drop(placementDb)
    const first = await openStorage('one', `${env.path}-a`, 'leg-a')
    const second = await openStorage('two', `${env.path}-b`, 'leg-b')

    fileWrite(first.id, 'database', 0, closed)
    fileWrite(second.id, 'database', 0, dirty)
    markReady(first.id)
    markReady(second.id)
    await flushStorage()
    await closeSettled(first.id)
    await closeSettled(second.id)
    expect(env.idb.read(placementDb, 'databases', 'leg-a:one')).toBe(1)
    expect(env.idb.read(placementDb, 'databases', 'leg-b:two')).toBe(1)
    expect(same(env.opfs.read(`${env.path}-a/turso-v1/database`), closed)).toBe(true)
    expect(same(env.opfs.read(`${env.path}-b/turso-v1/database`), dirty)).toBe(true)
    const againA = await openStorage('one', `${env.path}-a`, 'leg-a')
    const againB = await openStorage('two', `${env.path}-b`, 'leg-b')
    const outA = new Uint8Array(closed.length)
    const outB = new Uint8Array(dirty.length)

    expect(fileRead(againA.id, 'database', 0, outA)).toBe(closed.length)
    expect(same(outA, closed)).toBe(true)
    expect(fileRead(againB.id, 'database', 0, outB)).toBe(dirty.length)
    expect(same(outB, dirty)).toBe(true)
    await closeSettled(againA.id)
    await closeSettled(againB.id)
  } finally {
    env.restore()
  }
})

test('a second opener gets STORE_BUSY and leaves the holder in place', async () => {
  const env = install()

  try {
    const opened = await openStorage(env.name, env.path, env.legacy)

    fileWrite(opened.id, 'database', 0, closed)
    let caught = null

    try {
      await openStorage(env.name, env.path, env.legacy)
    } catch (error) {
      caught = error
    }
    expect(String(caught)).toContain('STORE_BUSY')
    expect(String(caught)).toContain(env.name)
    expect(String(caught).match(/STORE_BUSY/g)).toHaveLength(1)
    expect(fileSize(opened.id, 'database')).toBe(closed.length)
    expect(env.idb.has(env.modern)).toBe(false)
    expect(env.idb.read(placementDb, 'databases', env.key)).toBe(undefined)
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
}, 10_000)

test('a late close does not release a newer writer', async () => {
  const env = install(false)

  try {
    const first = await openStorage(env.name, env.path, env.legacy)
    const lock = `kizunasync-turso-storage:${env.legacy}`

    expect(env.locks.held.has(lock)).toBe(true)
    closeStorage(first.id)
    const second = await openStorage(env.name, env.path, env.legacy)

    expect(env.locks.held.has(lock)).toBe(true)
    closeStorage(first.id)
    expect(env.locks.held.has(lock)).toBe(true)
    fileWrite(second.id, 'database', 0, Uint8Array.of(9))
    expect(fileSize(second.id, 'database')).toBe(1)
    await closeSettled(second.id)
    expect(env.locks.held.size).toBe(0)
  } finally {
    env.restore()
  }
})

// MARK: - Durability at RPC boundaries

async function withStorage(opfs, run) {
  const env = install(opfs)
  const ids = new Set()
  const open = async ({ name, path, legacy } = env) => {
    const opened = await openStorage(name, path, legacy)

    ids.add(opened.id)

    return opened.id
  }

  try {
    await run(env, open)
  } finally {
    for (const id of ids) {
      closeStorage(id)
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
    env.restore()
  }
}

for (const opfs of [true, false]) {
  test(`SQLite URI imports keep the decoded filename and WAL in ${opfs ? 'OPFS' : 'IndexedDB'}`, async () => {
    await withStorage(opfs, async (env, open) => {
      const filename = 'todos 1.db'
      const name = 'file://localhost/todos%201.db?mode=rwc#ignored'

      if (opfs) {
        env.opfs.seed(`${env.path}/.opaque/main`, opaque(filename, '', dirty))
        env.opfs.seed(`${env.path}/.opaque/wal`, opaque(filename, '-wal', dirtyWal))
      } else {
        env.idb.seed(env.legacy, 'blocks', [
          ['main', { path: filename, offset: 0, data: dirty }],
          ['wal', { path: filename + '-wal', offset: 0, data: dirtyWal }],
        ])
      }
      const id = await open({ ...env, name })

      for (const [path, bytes] of [['database', dirty], ['database-wal', dirtyWal]]) {
        const copy = new Uint8Array(bytes.length)

        expect(fileRead(id, path, 0, copy)).toBe(bytes.length)
        expect(same(copy, bytes)).toBe(true)
      }
    })
  })
}

test('two IndexedDB replicas with the same legacy hash retain independent rows and placement', async () => {
  await withStorage(false, async (env, open) => {
    const legacy = 'relaxed-idb-aaedf8e0'
    const names = ['todos-cg8jrd', 'todos-10fjqs2']
    const replicas = names.map(name => ({ name, path: name, legacy }))

    for (const [index, db] of replicas.entries()) {
      const id = await open(db)

      expect(fileSize(id, 'database')).toBe(0)
      fileWrite(id, 'database', 0, index === 0 ? closed : dirty)
      markReady(id)
      await flushStorage()
      await closeSettled(id)
    }

    for (const [index, db] of replicas.entries()) {
      const id = await open(db)
      const expected = index === 0 ? closed : dirty
      const result = new Uint8Array(fileSize(id, 'database'))

      fileRead(id, 'database', 0, result)
      expect(same(result, expected)).toBe(true)
      expect(env.idb.read(placementDb, 'databases', `${legacy}:${db.name}`)).toBe(2)
      await closeSettled(id)
    }
  })
})

test('an unrecorded empty pilot shell does not hide legacy IndexedDB blocks', async () => {
  await withStorage(false, async (env, open) => {
    const pilot = `kizunasync-turso-v1:${env.legacy}`

    env.idb.seed(pilot, 'files', [])
    env.idb.seed(env.legacy, 'blocks', [
      ['main', { path: `/${env.name}`, offset: 0, data: closed.slice() }],
    ])
    const id = await open()

    expect(fileSize(id, 'database')).toBe(closed.length)
    expect(same(env.idb.read(env.modern, 'files', 'database'), closed)).toBe(true)
    expect(env.idb.read(pilot, 'files', 'owner')).toBeUndefined()
  })
})

test('a recorded OPFS publication prevents replay from stale initialization files', async () => {
  await withStorage(true, async (env, open) => {
    const id = await open()

    fileWrite(id, 'database', 0, closed)
    fileSync(id, 'database')
    await closeSettled(id)
    expect(env.opfs.read(turso(env, 'initializing-v1'))?.length).toBeGreaterThan(0)
    place(env, 1)
    env.opfs.ops.length = 0
    await expectRefusal(env, 'no committed database', 1)
    expect(same(env.opfs.read(turso(env, 'database')), closed)).toBe(true)
    expect(mutations(env)).toEqual([])
  })
})

test('a failed initialization cleanup cannot replay over edits after losing placement', async () => {
  await withStorage(true, async (env, open) => {
    const id = await open()

    env.opfs.hooks.failRemove = 'initializing-v1'
    fileWrite(id, 'database', 0, dirty)
    markReady(id)
    await flushStorage()
    fileWrite(id, 'database-wal', 0, dirtyWal)
    await flushStorage()
    await closeSettled(id)
    env.idb.drop(placementDb)
    env.opfs.seed(turso(env, 'ready'), new Uint8Array())
    env.opfs.ops.length = 0
    await expectRefusal(env, 'readiness marker is empty')
    expect(same(env.opfs.read(turso(env, 'database')), dirty)).toBe(true)
    expect(same(env.opfs.read(turso(env, 'database-wal')), dirtyWal)).toBe(true)
    expect(mutations(env)).toEqual([])
  })
})

test('a hash-only pilot image needs confirmation and stays bound to the confirmed name', async () => {
  const env = install(false)

  try {
    const pilot = `kizunasync-turso-v1:${env.legacy}`

    env.idb.seed(pilot, 'files', [['database', closed], ['ready', true]])
    await expectRefusal(env, 'existingReplica')
    const first = await openStorage(env.name, env.path, env.legacy, 2)

    expect(first.ready).toBe(true)
    await closeSettled(first.id)
    const other = await openStorage('other', 'other', env.legacy)

    expect(fileSize(other.id, 'database')).toBe(0)
    await closeSettled(other.id)
    const again = await openStorage(env.name, env.path, env.legacy)

    expect(fileSize(again.id, 'database')).toBe(closed.length)
    await closeSettled(again.id)
  } finally {
    env.restore()
  }
})

for (const legacy of [false, true]) {
  test(`interrupted OPFS schema initialization restarts from the verified ${legacy ? 'legacy WAL' : 'empty image'}`, async () => {
    await withStorage(true, async (env, open) => {
      if (legacy) {
        env.opfs.seed(`${env.path}/.opaque/main`, opaque(env.name, '', dirty))
        env.opfs.seed(`${env.path}/.opaque/wal`, opaque(env.name, '-wal', dirtyWal))
      }
      const first = await open()

      fileWrite(first, 'database', 0, closed)
      fileTruncate(first, 'database-wal', 0)
      fileSync(first, 'database')
      await closeSettled(first)
      const resumed = await open()

      expect(fileSize(resumed, 'database')).toBe(legacy ? dirty.length : 0)
      expect(fileSize(resumed, 'database-wal')).toBe(legacy ? dirtyWal.length : 0)

      if (legacy) {
        const result = new Uint8Array(dirtyWal.length)

        fileRead(resumed, 'database-wal', 0, result)
        expect(same(result, dirtyWal)).toBe(true)
      }
      fileWrite(resumed, 'database', 0, closed)
      fileTruncate(resumed, 'database-wal', 0)
      markReady(resumed)
      await flushStorage()
      await closeSettled(resumed)
      expect(fileSize(await open(), 'database')).toBe(closed.length)
    })
  })
}

function seedCommittedIdb(env) {
  env.idb.seed(env.modern, 'files', [
    ['database', closed],
    ['database-wal', dirtyWal],
    ['ready', true],
  ])
}

function flushedFiles(env) {
  return env.opfs.ops.filter(({ type }) => type === 'flush').map(({ path }) => path.split('/').at(-1))
}

function committedKeys(env) {
  return env.idb.log.filter(({ db }) => db === env.modern).map(({ keys }) => keys)
}

for (const recorded of [false, true]) {
  test(`committed IndexedDB ignores an inaccessible obsolete pool with recorded placement ${recorded}`, async () => {
    await withStorage(true, async (env, open) => {
      if (recorded) {
        place(env, 2)
      }
      seedCommittedIdb(env)
      env.opfs.seed(`${env.path}/.opaque/old`, opaque(env.name, '', dirty))
      env.opfs.hooks.denyDirectory = '.opaque'

      const id = await open()

      expect(fileSize(id, 'database')).toBe(closed.length)
      expect(env.opfs.acquisitions).toBe(0)
      expect(env.opfs.ops.filter(({ type }) => type === 'scan')).toEqual([])
      await closeSettled(id)
      env.opfs.seed(turso(env, 'database'), dirty)
      await expectRefusal(env, 'reconcile', 2)
    })
  })
}

test('IndexedDB still refuses an ambiguous first import or a retry with a legacy OPFS copy', async () => {
  await withStorage(true, async (env) => {
    env.idb.seed(env.legacy, 'blocks', [
      ['main', { path: env.name, offset: 0, data: closed }],
    ])
    env.opfs.seed(`${env.path}/.opaque/old`, opaque(env.name, '', dirty))
    await expectRefusal(env, 'reconcile')
    expect(env.idb.has(env.modern)).toBe(false)
    env.idb.seed(env.modern, 'files', [['prepare-v1', new TextEncoder().encode(JSON.stringify({
      version: 1,
      source: { kind: 'idb', name: env.name, path: env.legacy },
      files: {
        database: { length: closed.length, sha256: await sha256(closed) },
        'database-wal': { length: 0, sha256: await sha256(new Uint8Array()) },
      },
    }))]])
    place(env, 2)
    await expectRefusal(env, 'reconcile', 2)
    expect(committedKeys(env)).toEqual([])
  })
})

test('OPFS syncs changed files in order and publishes one marker even across concurrent boundaries', async () => {
  await withStorage(true, async (env, open) => {
    const id = await open()

    env.opfs.ops.length = 0
    fileWrite(id, 'database-wal', 0, dirtyWal)
    fileSync(id, 'database-wal')
    fileSync(id, 'database-wal')
    fileWrite(id, 'database', 0, dirty)
    markReady(id)
    await Promise.all([flushStorage(), flushStorage()])
    expect(flushedFiles(env)).toEqual(['initializing-v1', 'database-wal', 'database', 'ready'])
    expect(env.opfs.openCount).toBe(2)

    env.opfs.ops.length = 0
    markReady(id)

    for (let index = 0; index < 100; index++) {
      fileRead(id, 'database', 0, new Uint8Array(100))
      await flushStorage()
    }
    expect(mutations(env)).toEqual([])
    fileWrite(id, 'database-wal', 0, dirtyWal.subarray(0, 4096))
    await flushStorage()
    fileTruncate(id, 'database-wal', 0)
    await flushStorage()
    expect(flushedFiles(env)).toEqual(['database-wal', 'database-wal'])
    await closeSettled(id)
    env.opfs.hooks.denyDirectory = '.opaque'
    const reopened = await open()

    expect(fileSize(reopened, 'database-wal')).toBe(0)
    expect(fileSize(reopened, 'database')).toBe(dirty.length)
  })
})

test('a failed OPFS sync stays dirty until success and prevents premature publication', async () => {
  await withStorage(true, async (env, open) => {
    const id = await open()

    fileWrite(id, 'database', 0, closed)
    markReady(id)
    env.opfs.ops.length = 0
    env.opfs.hooks.failFlush = '/database'
    expect(() => fileSync(id, 'database')).toThrow('quota')
    await expect(flushStorage()).rejects.toThrow('quota')
    expect(env.opfs.read(turso(env, 'ready'))).toBeNull()
    env.opfs.hooks.failFlush = null
    await flushStorage()
    await flushStorage()
    expect(flushedFiles(env)).toEqual(['database', 'database', 'database', 'ready'])
  })
})

test('a short OPFS write cannot be acknowledged on the next RPC or publish a marker', async () => {
  await withStorage(true, async (env, open) => {
    const id = await open()

    fileWrite(id, 'database', 0, closed)
    markReady(id)
    env.opfs.hooks.shortWrite = '/database-wal'
    expect(() => fileWrite(id, 'database-wal', 0, dirtyWal)).toThrow('Short')
    await expect(flushStorage()).rejects.toThrow('Short')
    expect(env.opfs.read(turso(env, 'ready'))).toBeNull()
  })
})

test('IndexedDB stores changed keys only and snapshots each boundary before later edits', async () => {
  await withStorage(false, async (env, open) => {
    seedCommittedIdb(env)
    const id = await open()

    markReady(id)
    await flushStorage()
    expect(committedKeys(env)).toEqual([])
    fileWrite(id, 'database-wal', 0, Uint8Array.of(17))
    const first = flushStorage()

    fileWrite(id, 'database-wal', 0, Uint8Array.of(23))
    const second = flushStorage()

    await first
    expect(env.idb.read(env.modern, 'files', 'database-wal')[0]).toBe(17)
    await second
    expect(env.idb.read(env.modern, 'files', 'database-wal')[0]).toBe(23)
    fileWrite(id, 'database', 4096, filled(4096, 5))
    await flushStorage()
    expect(committedKeys(env)).toEqual([['database-wal'], ['database-wal'], ['database']])
    await closeSettled(id)
    const reopened = await open()
    const bytes = new Uint8Array(1)

    fileRead(reopened, 'database-wal', 0, bytes)
    expect(bytes[0]).toBe(23)
    fileRead(reopened, 'database', 4096, bytes)
    expect(bytes[0]).toBe(5)
  })
})

test('IndexedDB grows the WAL without exposing slack, holes or previously truncated bytes', async () => {
  await withStorage(false, async (env, open) => {
    seedCommittedIdb(env)
    const id = await open()
    const page = filled(4096, 21)

    fileTruncate(id, 'database-wal', 0)

    for (let index = 0; index < 127; index++) {
      fileWrite(id, 'database-wal', index * page.length, page)
    }
    expect(fileSize(id, 'database-wal')).toBe(127 * page.length)
    await flushStorage()
    expect(env.idb.read(env.modern, 'files', 'database-wal').length).toBe(127 * page.length)
    fileTruncate(id, 'database-wal', 126 * page.length)
    fileWrite(id, 'database-wal', 126 * page.length + 2, Uint8Array.of(22))
    fileTruncate(id, 'database-wal', 126 * page.length + 5)
    await flushStorage()
    expect(Array.from(env.idb.read(env.modern, 'files', 'database-wal').slice(-6))).toEqual([21, 0, 0, 22, 0, 0])
    fileTruncate(id, 'database-wal', 0)
    await flushStorage()
    expect(committedKeys(env)).toEqual([['database-wal'], ['database-wal'], ['database-wal']])
    await closeSettled(id)
    expect(fileSize(await open(), 'database-wal')).toBe(0)
  })
})

for (const failure of ['failKey', 'throwKey']) {
  test(`IndexedDB ${failure} rejects every pending barrier, keeps the prior image and isolates other stores`, async () => {
    await withStorage(false, async (env, open) => {
      seedCommittedIdb(env)
      const before = idbCapture(env)
      const id = await open()
      const other = await open({ name: 'other', path: 'other', legacy: 'another' })

      fileWrite(other, 'database', 0, closed)
      markReady(other)
      await flushStorage()
      fileWrite(id, 'database', 4096, filled(4096))
      fileWrite(id, 'database-wal', 0, filled(128))
      env.idb.hooks[failure] = 'database-wal'
      const writing = flushStorage()

      fileRead(other, 'database', 0, new Uint8Array(16))
      const reading = flushStorage()

      fileWrite(id, 'database', 0, closed)
      const queued = flushStorage()
      const results = await Promise.allSettled([writing, reading, queued])

      expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected', 'rejected'])
      await closeSettled(id)
      expectSameCapture(before, idbCapture(env))
      env.idb.hooks[failure] = null
      await flushStorage()
      const reopened = await open()
      const saved = new Uint8Array(closed.length)

      fileRead(reopened, 'database', 0, saved)
      expect(same(saved, closed)).toBe(true)
      expect(fileSize(other, 'database')).toBe(closed.length)
    })
  })
}

test('marking IndexedDB ready during a pending write still queues the marker behind it', async () => {
  await withStorage(false, async (env, open) => {
    const id = await open()

    env.idb.log.length = 0
    fileWrite(id, 'database', 0, closed)
    const writing = flushStorage()

    markReady(id)
    const marking = flushStorage()

    markReady(id)
    await Promise.all([writing, marking, flushStorage()])
    expect(committedKeys(env)).toEqual([['database'], ['ready'], ['delete:prepare-v1']])
    expect(env.idb.read(placementDb, 'databases', env.key)).toBe(2)
    await closeSettled(id)
    expect(fileSize(await open(), 'database')).toBe(closed.length)
  })
})

test('a crash after creating ready can replay a verified initialization before the first marker byte', async () => {
  await withStorage(true, async (env, open) => {
    const id = await open()

    fileWrite(id, 'database', 0, closed)
    fileSync(id, 'database')
    await closeSettled(id)
    env.opfs.seed(turso(env, 'ready'), new Uint8Array())
    const resumed = await open()

    expect(fileSize(resumed, 'database')).toBe(0)
    fileWrite(resumed, 'database', 0, closed)
    markReady(resumed)
    await flushStorage()
    await closeSettled(resumed)
    expect(fileSize(await open(), 'database')).toBe(closed.length)
  })
})

test('failed OPFS marker sync releases the handle and retries without rewriting database bytes', async () => {
  await withStorage(true, async (env, open) => {
    const id = await open()

    fileWrite(id, 'database', 0, closed)
    markReady(id)
    env.opfs.hooks.failFlush = '/ready'
    await expect(flushStorage()).rejects.toThrow('quota')
    expect(env.opfs.openCount).toBe(2)
    expect(env.idb.read(placementDb, 'databases', env.key)).toBeUndefined()
    expect(env.opfs.read(turso(env, 'prepare-v1'))?.length).toBeGreaterThan(0)
    env.opfs.hooks.failFlush = null
    env.opfs.ops.length = 0
    await flushStorage()
    expect(flushedFiles(env)).toEqual(['ready'])
    expect(env.idb.read(placementDb, 'databases', env.key)).toBe(1)
  })
})

for (const backend of ['opfs', 'idb']) {
  test(`a whole-page truncation with a valid marker cannot open on ${backend}`, async () => {
    const env = install(backend === 'opfs')

    try {
      const header = new DataView(closed.buffer, closed.byteOffset)
      const size = header.getUint16(16)
      const page = size === 1 ? 65536 : size
      const shortened = closed.slice(0, -page)

      expect(header.getUint32(24)).toBe(header.getUint32(92))
      expect(header.getUint32(28) * page).toBeGreaterThan(shortened.length)
      seedCase(env, backend, {
        main: shortened,
        ready: backend === 'opfs' ? Uint8Array.of(1) : true,
      })
      const inspect = backend === 'opfs' ? capture : idbCapture
      const before = inspect(env)

      await expectRefusal(env, 'unusable')
      expectSameCapture(before, inspect(env))
    } finally {
      env.restore()
    }
  })
}

for (const value of [null, undefined]) {
  test(`an explicit ${value} placement is not a first install`, async () => {
    const env = install()

    try {
      place(env, value)
      await expectRefusal(env, 'stored placement record cannot be used', value)
      expect(mutations(env)).toEqual([])
      expect(env.idb.has(env.modern)).toBe(false)
    } finally {
      env.restore()
    }
  })
}

test('loss of the placement catalog during an OPFS denial cannot create a fallback', async () => {
  await withStorage(true, async (env, open) => {
    const id = await open()

    fileWrite(id, 'database', 0, closed)
    markReady(id)
    await flushStorage()
    await closeSettled(id)
    const before = capture(env)
    const getDirectory = globalThis.navigator.storage.getDirectory

    env.idb.drop(placementDb)
    rootRefused()
    await expectRefusal(env, 'existing OPFS database is inaccessible')
    expect(env.idb.has(env.modern)).toBe(false)
    expectSameCapture(before, capture(env))
    globalThis.navigator.storage.getDirectory = getDirectory
    const recovered = await open()

    expect(fileSize(recovered, 'database')).toBe(closed.length)
    expect(env.idb.read(placementDb, 'databases', env.key)).toBe(1)
    expectSameCapture(before, capture(env))
  })
})

for (const backend of ['opfs', 'idb']) {
  test(`an orphan legacy WAL blocks a fresh ${backend} replica until its main returns`, async () => {
    const env = install()

    try {
      const blocks = [['wal', { path: `/${env.name}-wal`, offset: 0, data: dirtyWal.slice() }]]

      if (backend === 'opfs')
        env.opfs.seed(`${env.path}/.opaque/wal`, opaque(env.name, '-wal', dirtyWal))
      else env.idb.seed(env.legacy, 'blocks', blocks)

      await expectRefusal(env, 'legacy WAL')
      expect(capture(env).lengths.database).toBeNull()
      expect(env.idb.read(env.modern, 'files', 'database')).toBeUndefined()

      if (backend === 'opfs')
        env.opfs.seed(`${env.path}/.opaque/main`, opaque(env.name, '', dirty))
      else
        env.idb.seed(env.legacy, 'blocks', [
          ...blocks,
          ['main', { path: `/${env.name}`, offset: 0, data: dirty.slice() }],
        ])

      const opened = await openStorage(env.name, env.path, env.legacy)
      const bytes = new Uint8Array(dirtyWal.length)

      expect(fileRead(opened.id, 'database-wal', 0, bytes)).toBe(dirtyWal.length)
      expect(same(bytes, dirtyWal)).toBe(true)
      await closeSettled(opened.id)
    } finally {
      env.restore()
    }
  })
}

test('losing IndexedDB access cannot fork an existing fallback into OPFS', async () => {
  const env = install()

  try {
    env.idb.seed(env.modern, 'files', [
      ['database', closed.slice()],
      ['ready', true],
    ])
    const before = idbCapture(env)

    globalThis.indexedDB = undefined
    await expectRefusal(env, 'IndexedDB is unavailable')
    expect(capture(env).lengths.database).toBeNull()
    expectSameCapture(before, idbCapture(env))
    globalThis.indexedDB = env.idb.api
    const reopened = await openStorage(env.name, env.path, env.legacy)

    expect(reopened.kind).toBe(2)
    expect(fileSize(reopened.id, 'database')).toBe(closed.length)
    await closeSettled(reopened.id)
  } finally {
    env.restore()
  }
})

for (const failure of ['failKey', 'throwKey']) {
  test(`a lease flush rejects the IndexedDB ${failure} store and still persists the other`, async () => {
    await withStorage(false, async (env, open) => {
      seedCommittedIdb(env)
      const failing = await open()
      const other = { name: 'other', path: 'other', legacy: 'another' }
      const healthy = await open(other)
      const otherDb = `kizunasync-turso-v1:${other.legacy}:${other.name}`
      const message = failure === 'throwKey' ? 'quota exhausted' : 'interrupted'
      const broken = (dirtyWal[0] + 3) % 256

      fileWrite(healthy, 'database', 0, closed)
      markReady(healthy)
      fileWrite(failing, 'database-wal', 0, Uint8Array.of(broken))
      env.idb.hooks[failure] = 'database-wal'
      await Promise.all([
        expect(flushStorageLease(failing)).rejects.toThrow(message),
        flushStorageLease(healthy),
      ])
      expect(same(env.idb.read(otherDb, 'files', 'database'), closed)).toBe(true)
      expect(env.idb.read(otherDb, 'files', 'ready')).toBe(true)
      expect(same(env.idb.read(env.modern, 'files', 'database'), closed)).toBe(true)
      expect(same(env.idb.read(env.modern, 'files', 'database-wal'), dirtyWal)).toBe(true)
      env.idb.hooks[failure] = null
      fileWrite(healthy, 'database-wal', 0, Uint8Array.of(4))
      await flushStorageLease(healthy)
      expect(env.idb.read(otherDb, 'files', 'database-wal')[0]).toBe(4)
      await expect(flushStorage()).rejects.toThrow(message)
      await expect(flushStorageLease(failing)).rejects.toThrow(message)
      const read = new Uint8Array(1)

      fileRead(healthy, 'database-wal', 0, read)
      expect(read[0]).toBe(4)
      await closeSettled(failing)
      await flushStorageLease(failing)
      await flushStorage()
      expect(env.idb.read(otherDb, 'files', 'database-wal')[0]).toBe(4)
      const replacement = await open()
      const marker = (dirtyWal[0] + 1) % 256

      fileWrite(replacement, 'database-wal', 0, Uint8Array.of(marker))
      await flushStorageLease(replacement)
      expect(env.idb.read(env.modern, 'files', 'database-wal')[0]).toBe(marker)
      expect(env.idb.read(env.modern, 'files', 'database-wal').length).toBe(dirtyWal.length)
      await flushStorageLease(healthy)
      expect(env.idb.read(otherDb, 'files', 'database-wal')[0]).toBe(4)
      expect(same(env.idb.read(otherDb, 'files', 'database'), closed)).toBe(true)
    })
  })
}

// MARK: - Families over every state

const historyDb = 'kizunasync-turso-history-v1'

async function tryOpen(env, expected = 0) {
  try {
    return { opened: await openStorage(env.name, env.path, env.legacy, expected) }
  } catch (error) {
    return { refused: String(error) }
  }
}
async function collect(failures, label, run) {
  try {
    await run()
  } catch (error) {
    failures.push(`${label}: ${error.message}`)
  }
}
function subsets(names) {
  return names.reduce((sets, name) => [...sets, ...sets.map((set) => [...set, name])], [[]])
}

function seedReplica(env, kind, lost) {
  if (!lost.has('placement')) place(env, kind)

  if (!lost.has('history')) env.idb.seed(historyDb, 'databases', [[env.key, kind]])

  const files = []

  if (!lost.has('database')) files.push(['database', closed.slice()])

  if (!lost.has('ready')) files.push(['ready', kind === 1 ? Uint8Array.of(1) : true])

  if (kind === 2) env.idb.seed(env.modern, 'files', files)
  else for (const [name, bytes] of files) env.opfs.seed(turso(env, name), bytes)
}
async function expectReplica(opened, kind) {
  expect(opened.refused).toBeUndefined()
  const { id } = opened.opened
  const output = new Uint8Array(closed.length)

  expect(opened.opened.kind).toBe(kind)
  expect(opened.opened.ready).toBe(true)
  expect(fileSize(id, 'database')).toBe(closed.length)
  expect(fileRead(id, 'database', 0, output)).toBe(closed.length)
  expect(same(output, closed)).toBe(true)
  await closeSettled(id)
}
async function knownReplicaCase({ kind, expected, lost, root }) {
  const env = install()

  try {
    seedReplica(env, kind, lost)
    const getDirectory = globalThis.navigator.storage.getDirectory

    if (root) rootRefused(root)

    if (lost.has('api')) globalThis.indexedDB = undefined

    const recorded = !lost.has('placement') || !lost.has('history')
    const known = expected !== 0 || (!lost.has('api') && recorded)
    const before = { opfs: capture(env), idb: idbCapture(env) }
    const first = await tryOpen(env, expected)

    if (first.refused) expect(first.refused).toContain('STORE_UNAVAILABLE')

    if (!known) {
      if (first.opened) await closeSettled(first.opened.id)

      return
    }

    if (first.opened) await expectReplica(first, kind)
    else {
      expectSameCapture(before.opfs, capture(env))
      expectSameCapture(before.idb, idbCapture(env))
      expect(first.refused.match(/STORE_UNAVAILABLE/g)).toHaveLength(1)
      expect(env.opfs.openCount).toBe(0)
      expect(env.idb.has(env.modern)).toBe(kind === 2)
      expect(mutations(env)).toEqual([])
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(env.locks.held.size).toBe(0)

      if (root === null && !lost.has('api') && recorded && lost.has('database') && lost.has('ready')) expect(first.refused).toContain('no committed database or preparation')

      if (root === 'SecurityError' && kind === 1 && !lost.has('api') && recorded) expect(first.refused).toContain('existing OPFS database is inaccessible')
    }
    globalThis.navigator.storage.getDirectory = getDirectory
    globalThis.indexedDB = env.idb.api
    const second = await tryOpen(env, expected)

    if (!lost.has('database') && !lost.has('ready')) await expectReplica(second, kind)
    else expect(second.refused).toContain('STORE_UNAVAILABLE')
  } finally {
    env.restore()
  }
}

test('a known replica opens with its own bytes or is refused, whatever records were lost', async () => {
  const failures = []
  let cases = 0

  for (const kind of [1, 2]) {
    for (const expected of [kind, 0]) {
      for (const losses of subsets(['placement', 'history', 'ready', 'database', 'api'])) {
        for (const root of [null, 'SecurityError', 'UnknownError']) {
          const label = `kind ${kind}, expected ${expected}, lost [${losses}], root ${root ?? 'available'}`

          cases += 1
          await collect(failures, label, () => knownReplicaCase({ kind, expected, lost: new Set(losses), root }))
        }
      }
    }
  }
  expect(cases).toBe(384)
  expect(failures).toEqual([])
}, 60_000)

// The documented choice for a new replica (packages/web/README.md, "Storage and durability"): OPFS, IndexedDB without synchronous access handles or on a `SecurityError`, memory on an `UnknownError`, and IndexedDB only under Web Locks.
const opfsShapes = [
  { shape: 'OPFS works', reach: 'opfs', change: () => {} },
  { shape: 'navigator.storage absent', reach: 'idb', change: () => delete globalThis.navigator.storage },
  { shape: 'getDirectory absent', reach: 'idb', change: () => delete globalThis.navigator.storage.getDirectory },
  { shape: 'FileSystemFileHandle absent', reach: 'idb', change: () => delete globalThis.FileSystemFileHandle },
  {
    shape: 'createSyncAccessHandle absent',
    reach: 'idb',
    change: () => delete globalThis.FileSystemFileHandle.prototype.createSyncAccessHandle,
  },
  { shape: 'getDirectory rejects with SecurityError', reach: 'idb', change: () => rootRefused() },
  { shape: 'getDirectory rejects with UnknownError', reach: 'memory', change: () => rootRefused('UnknownError') },
  { shape: 'getDirectory rejects with another error', reach: 'refused', change: () => rootRefused('QuotaExceededError') },
]

async function shapeCase({ reach, change }, locked) {
  const env = install()

  try {
    change()

    if (!locked) globalThis.navigator.locks = undefined
    const { opened, refused } = await tryOpen(env)

    if (reach === 'refused' || (reach === 'idb' && !locked)) {
      expect(refused).toContain('STORE_UNAVAILABLE')
      expect(refused.match(/STORE_UNAVAILABLE/g)).toHaveLength(1)

      if (reach === 'idb') expect(refused).toContain('Web Locks')
      expect(env.opfs.openCount).toBe(0)
      expect(env.idb.has(env.modern)).toBe(false)

      if (!locked) expect(env.idb.has(placementDb)).toBe(false)

      return
    }
    expect(refused).toBeUndefined()
    expect(opened.kind).toBe({ opfs: 1, idb: 2, memory: 0 }[reach])
    expect(opened.ready).toBe(false)
    expect(env.idb.has(env.modern)).toBe(reach === 'idb')

    if (reach === 'memory' && !locked) expect(env.idb.has(placementDb)).toBe(false)
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
}

test('every shape of OPFS support opens the documented backend, with and without Web Locks', async () => {
  const failures = []
  let cases = 0

  for (const shape of opfsShapes) {
    for (const locked of [true, false]) {
      cases += 1
      await collect(failures, `${shape.shape}, ${locked ? 'with' : 'without'} Web Locks`, () => shapeCase(shape, locked))
    }
  }
  expect(cases).toBe(16)
  expect(failures).toEqual([])
})

/** Refuses the first `count` attempts of one of the two retry loops and counts them. */
function holdFor(env, held, count) {
  const attempts = { refused: 0 }
  const refuse = () => {
    if (attempts.refused >= count) return false
    attempts.refused += 1

    return true
  }

  if (held === 'sync handle') Object.defineProperty(env.opfs.hooks, 'busySync', { get: refuse })
  else {
    const request = env.locks.api.request

    env.locks.api.request = (name, options, callback) => (refuse() ? callback(null) : request(name, options, callback))
  }

  return attempts
}
async function busyCase(held, k) {
  const env = install()
  const realSetTimeout = globalThis.setTimeout
  let waits = 0

  try {
    seedReplica(env, 1, new Set())
    const before = capture(env)
    const attempts = holdFor(env, held, k)

    env.opfs.ops.length = 0
    globalThis.setTimeout = (run, delay) => {
      if (delay === 200) waits += 1

      return realSetTimeout(run, delay === 200 ? 0 : delay)
    }
    const { opened, refused } = await tryOpen(env)

    globalThis.setTimeout = realSetTimeout

    // Ten attempts and the nine waits between them.
    expect(attempts.refused).toBe(Math.min(k, 10))
    expect(waits).toBe(Math.min(k, 9))

    if (k < 10) {
      expect(refused).toBeUndefined()
      expect(opened.kind).toBe(1)
      expect(fileSize(opened.id, 'database')).toBe(closed.length)
      await closeSettled(opened.id)

      return
    }
    expect(refused).toContain('STORE_BUSY')
    expect(refused).toContain(env.name)
    expect(refused.match(/STORE_BUSY/g)).toHaveLength(1)
    expect(refused).not.toContain('STORE_UNAVAILABLE')
    expectSameCapture(before, capture(env))
    expect(mutations(env)).toEqual([])
    expect(env.idb.has(env.modern)).toBe(false)
    expect(env.idb.read(placementDb, 'databases', env.key)).toBe(1)
    expect(env.opfs.openCount).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(env.locks.held.size).toBe(0)
  } finally {
    globalThis.setTimeout = realSetTimeout
    env.restore()
  }
}

test('a busy sync handle opens after any wait inside the documented budget and is refused after it', async () => {
  const failures = []

  for (const held of ['sync handle', 'Web Lock']) {
    for (let k = 0; k <= 12; k++) {
      await collect(failures, `${held} held for k = ${k}`, () => busyCase(held, k))
    }
  }
  expect(failures).toEqual([])
}, 30_000)

// MARK: - Discarding the imported store

async function publish(env) {
  const opened = await openStorage(env.name, env.path, env.legacy)

  markReady(opened.id)
  await flushStorage()

  return opened
}
function seedBlocks(env) {
  env.idb.seed(env.legacy, 'blocks', [
    ['main', { path: `/${env.name}`, offset: 0, data: closed.slice() }],
    ['wal', { path: `/${env.name}-wal`, offset: 0, data: filled(16, 9) }],
    ['neighbour', { path: '/neighbour', offset: 0, data: filled(8) }],
  ])
}

test('a discard removes the imported OPFS pool of its own database and the replica reopens', async () => {
  const env = install()

  try {
    env.opfs.seed(`${env.path}/.opaque/legacy-0`, opaque(env.name, '', closed))
    env.opfs.seed('.kizunasync/neighbour-abcd/.opaque/legacy-0', opaque('neighbour', '', closed))
    const opened = await publish(env)

    await discardImportedStore(opened.id)
    expect(env.opfs.read(`${env.path}/.opaque/legacy-0`)).toBeNull()
    expect(env.opfs.read('.kizunasync/neighbour-abcd/.opaque/legacy-0')).not.toBeNull()
    expect(same(env.opfs.read(turso(env, 'database')), closed)).toBe(true)
    await discardImportedStore(opened.id)
    await closeSettled(opened.id)
    const again = await openStorage(env.name, env.path, env.legacy)

    expect(again.ready).toBe(true)
    expect(fileSize(again.id, 'database')).toBe(closed.length)
    await closeSettled(again.id)
  } finally {
    env.restore()
  }
})

test('a discard removes the imported IndexedDB blocks of its own database only', async () => {
  const env = install()

  try {
    seedBlocks(env)
    const opened = await publish(env)

    await discardImportedStore(opened.id)
    expect(env.idb.read(env.legacy, 'blocks', 'main')).toBeUndefined()
    expect(env.idb.read(env.legacy, 'blocks', 'wal')).toBeUndefined()
    expect(env.idb.read(env.legacy, 'blocks', 'neighbour')).toBeDefined()
    expect(same(env.idb.read(env.modern, 'files', 'database'), closed)).toBe(true)
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})

test('a discard keeps the older store until the placement records name the replica', async () => {
  const env = install()

  try {
    env.opfs.seed(`${env.path}/.opaque/legacy-0`, opaque(env.name, '', closed))
    const opened = await openStorage(env.name, env.path, env.legacy)

    await discardImportedStore(opened.id)
    expect(env.opfs.read(`${env.path}/.opaque/legacy-0`)).not.toBeNull()
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})

test('a failed removal of the OPFS pool rejects and the next discard removes it', async () => {
  const env = install()

  try {
    env.opfs.seed(`${env.path}/.opaque/legacy-0`, opaque(env.name, '', closed))
    const opened = await publish(env)

    env.opfs.hooks.failRemove = '.opaque'
    await expect(discardImportedStore(opened.id)).rejects.toThrow('removal denied')
    expect(env.opfs.read(`${env.path}/.opaque/legacy-0`)).not.toBeNull()
    env.opfs.hooks.failRemove = null
    await discardImportedStore(opened.id)
    expect(env.opfs.read(`${env.path}/.opaque/legacy-0`)).toBeNull()
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})

test('a failed removal of the IndexedDB blocks rejects and the next discard removes them', async () => {
  const env = install()

  try {
    seedBlocks(env)
    const opened = await publish(env)

    env.idb.hooks.failDelete = 'wal'
    await expect(discardImportedStore(opened.id)).rejects.toThrow('cleanup failed')
    expect(env.idb.read(env.legacy, 'blocks', 'main')).toBeDefined()
    env.idb.hooks.failDelete = null
    await discardImportedStore(opened.id)
    expect(env.idb.read(env.legacy, 'blocks', 'main')).toBeUndefined()
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})

test('a discard on a memory store or a database never imported changes nothing', async () => {
  const env = install()

  try {
    await discardImportedStore(openMemoryStorage())
    const opened = await publish(env)

    env.opfs.ops.length = 0
    await discardImportedStore(opened.id)
    expect(mutations(env)).toEqual([])
    expect(env.idb.has(env.legacy)).toBe(false)
    await closeSettled(opened.id)
  } finally {
    env.restore()
  }
})
