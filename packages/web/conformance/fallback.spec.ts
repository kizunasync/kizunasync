import { expect, test, type Page } from '@playwright/test'
import { callEngine, closeEngines, insertRow, openEngine, openEngineExpectingFailure, PAGE_PATH, readPoolDirectories, readRowIds, readStoreKind } from './harness'

// MARK: - The IndexedDB fallback

/**
 * Without the OPFS synchronous-access-handle pool the engine must open the relaxed
 * `IndexedDB` VFS. A browser that cannot give us handles still gets a database, at
 * relaxed durability. It does not drop to memory, and open does not fail.
 *
 * Two shapes, because a browser without OPFS produces two. `absent` is Safari
 * before 17, Firefox before 111 and every non-secure context: the method is not
 * there, so calling it throws synchronously. `rejecting` is a private-mode window,
 * where the call reaches the platform and fails with a `SecurityError`.
 * `refuse-opfs.ts` explains why the store cannot treat them as one.
 *
 * An OPFS that exists and fails for any other reason is no missing capability,
 * and IndexedDB would open a different, empty store, so that open fails with
 * `STORE_UNAVAILABLE`.
 */
const FALLBACK = { kind: 'relaxed-idb', durability: 'relaxed' }

const PLACEMENT = 'kizunasync-turso-placement-v1'

const OPFS = { kind: 'opfs-sahpool', durability: 'full' }

async function placementValues(page: Page): Promise<number[]> {
  return page.evaluate(async (placement) => {
    const opening = indexedDB.open(placement)
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      opening.onerror = () => reject(opening.error ?? new Error('placement open failed'))
      opening.onsuccess = () => resolve(opening.result)
    })

    try {
      return await new Promise<number[]>((resolve, reject) => {
        const request = db.transaction('databases', 'readonly').objectStore('databases').getAll()

        request.onerror = () => reject(request.error ?? new Error('placement read failed'))
        request.onsuccess = () => {
          const values = request.result

          resolve(Array.isArray(values) ? values.filter((item: unknown): item is number => typeof item === 'number') : [])
        }
      })
    } finally {
      db.close()
    }
  }, PLACEMENT)
}

async function opfsDatabaseLength(page: Page): Promise<number | null> {
  return page.evaluate(async () => {
    const root = await navigator.storage.getDirectory()
    let pool: FileSystemDirectoryHandle

    try {
      pool = await root.getDirectoryHandle('.kizunasync')
    } catch {
      return null
    }
    let total = 0
    let found = false

    for await (const entry of pool.values()) {
      if (entry.kind !== 'directory') {
        continue
      }
      let location: FileSystemDirectoryHandle

      try {
        location = await entry.getDirectoryHandle('turso-v1')
      } catch {
        continue
      }
      const file = await (await location.getFileHandle('database')).getFile()

      total += file.size
      found = true
    }

    return found ? total : null
  })
}

async function modernStores(page: Page): Promise<string[]> {
  return page.evaluate(async () =>
    (await indexedDB.databases())
      .map((entry) => entry.name ?? '')
      .filter((name) => name.startsWith('kizunasync-turso-v1:')),
  )
}

async function modernDatabaseLength(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const found = (await indexedDB.databases()).filter((entry) => entry.name?.startsWith('kizunasync-turso-v1:'))

    if (found.length !== 1 || !found[0]?.name) {
      throw new Error('Expected one synthetic store')
    }

    const opening = indexedDB.open(found[0].name)
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      opening.onerror = () => reject(opening.error ?? new Error('IndexedDB open failed'))
      opening.onsuccess = () => resolve(opening.result)
    })

    try {
      return await new Promise<number>((resolve, reject) => {
        const request = db.transaction('files', 'readonly').objectStore('files').get('database')

        request.onerror = () => reject(request.error ?? new Error('IndexedDB read failed'))
        request.onsuccess = () => {
          const value = request.result

          if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
            resolve(value.byteLength)
          } else {
            resolve(-1)
          }
        }
      })
    } finally {
      db.close()
    }
  })
}

async function replacePlacement(page: Page, value: number | null, record = PLACEMENT): Promise<void> {
  await page.evaluate(async ({ next, record }) => {
    const opening = indexedDB.open(record)
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      opening.onerror = () => reject(opening.error ?? new Error('placement open failed'))
      opening.onsuccess = () => resolve(opening.result)
    })

    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('databases', 'readwrite')
        const store = tx.objectStore('databases')

        if (next === null) {
          store.clear()
        } else {
          const keys = store.getAllKeys()

          keys.onsuccess = () => {
            const names = keys.result

            if (!Array.isArray(names) || names.length !== 1) {
              tx.abort()

              return
            }
            store.put(next, names[0])
          }
        }
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error ?? new Error('placement write failed'))
      })
    } finally {
      db.close()
    }
  }, { next: value, record })
}

async function bumpModernVersion(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const found = (await indexedDB.databases()).filter((entry) => entry.name?.startsWith('kizunasync-turso-v1:'))

    if (found.length !== 1 || !found[0]?.name) {
      throw new Error('Expected one synthetic store')
    }
    const opening = indexedDB.open(found[0].name, (found[0].version ?? 1) + 1)

    await new Promise<void>((resolve, reject) => {
      opening.onupgradeneeded = () => {}
      opening.onblocked = () => reject(new Error('version change blocked'))
      opening.onerror = () => reject(opening.error ?? new Error('version change failed'))
      opening.onsuccess = () => {
        opening.result.close()
        resolve()
      }
    })
  })
}

test('the store falls back to relaxed-idb when getDirectory is absent', async ({ page }) => {
  await page.goto(`${PAGE_PATH}?opfs=absent`)
  await openEngine(page, { name: 'fallback-absent', databasePath: 'fallback-absent' })

  expect(await readStoreKind(page)).toEqual(FALLBACK)
})

test('the store falls back to relaxed-idb when getDirectory rejects with a SecurityError', async ({ page }) => {
  await page.goto(`${PAGE_PATH}?opfs=off`)
  await openEngine(page, { name: 'fallback-rejecting', databasePath: 'fallback-rejecting' })

  expect(await readStoreKind(page)).toEqual(FALLBACK)
})

test('the open fails with STORE_UNAVAILABLE when an OPFS that exists fails', async ({ page }) => {
  await page.goto(`${PAGE_PATH}?opfs=failing`)
  const failure = await openEngineExpectingFailure(page, { name: 'fallback-failing', databasePath: 'fallback-failing' })

  expect(failure?.code).toBe('STORE_UNAVAILABLE')

  const databases = await page.evaluate(async () => (await indexedDB.databases()).map((entry) => entry.name ?? '?'))

  expect(databases).not.toContain('relaxed-idb')
})

test('pending writes stay in IndexedDB when OPFS becomes available', async ({ page }) => {
  const name = 'fallback-then-opfs'

  await page.goto(`${PAGE_PATH}?opfs=absent`)
  await openEngine(page, { name, databasePath: name, table: 'items' })
  await insertRow(page, { name, table: 'items', columns: { id: 'offline-before-upgrade' } })
  await closeEngines(page)

  await page.goto(PAGE_PATH)
  await openEngine(page, { name, databasePath: name, table: 'items' })

  expect(await readStoreKind(page)).toEqual(FALLBACK)
  expect(await readRowIds(page, name, 'items')).toEqual(['offline-before-upgrade'])
  expect(await callEngine(page, 'outbox_depth')).toBe(1)
  expect(await readPoolDirectories(page)).toEqual([])
  expect(await placementValues(page)).toEqual([2])
})

test('losing OPFS access refuses an empty fallback and preserves pending writes for recovery', async ({ page }) => {
  const name = 'opfs-permission-change'

  await page.goto(PAGE_PATH)
  await openEngine(page, { name, databasePath: name, table: 'items' })
  await insertRow(page, { name, table: 'items', columns: { id: 'offline-before-permission-change' } })
  await closeEngines(page)
  const beforeBytes = await opfsDatabaseLength(page)

  await page.goto(`${PAGE_PATH}?opfs=off`)
  const failure = await openEngineExpectingFailure(page, { name, databasePath: name })

  expect(failure?.code).toBe('STORE_UNAVAILABLE')
  expect(failure?.message).toContain('existing OPFS database is inaccessible')
  expect(await opfsDatabaseLength(page)).toBe(beforeBytes)
  expect(await modernStores(page)).toEqual([])

  await page.goto(PAGE_PATH)
  await openEngine(page, { name, databasePath: name, table: 'items' })

  expect(await readRowIds(page, name, 'items')).toEqual(['offline-before-permission-change'])
  expect(await callEngine(page, 'outbox_depth')).toBe(1)
  expect(await readStoreKind(page)).toEqual(OPFS)
  expect(await placementValues(page)).toEqual([1])
})

test('a recorded IndexedDB store that cannot be opened keeps its bytes', async ({ page }) => {
  const name = 'fallback-idb-unavailable'
  const opened = { name, databasePath: name, table: 'items' }

  await page.goto(`${PAGE_PATH}?opfs=absent`)
  await openEngine(page, opened)
  await insertRow(page, { name, table: 'items', columns: { id: 'kept-in-idb' } })
  await closeEngines(page)
  const before = await modernDatabaseLength(page)

  await bumpModernVersion(page)
  const failure = await openEngineExpectingFailure(page, opened)

  expect(failure?.code).toBe('STORE_UNAVAILABLE')
  expect(await modernDatabaseLength(page)).toBe(before)
  expect(await readPoolDirectories(page)).toEqual([])
})

test('a missing placement record reopens the committed OPFS image', async ({ page }) => {
  const name = 'fallback-missing-placement'
  const opened = { name, databasePath: name, table: 'items' }

  await page.goto(PAGE_PATH)
  await openEngine(page, opened)
  await insertRow(page, { name, table: 'items', columns: { id: 'kept-without-placement' } })
  await closeEngines(page)
  await replacePlacement(page, null)
  await page.goto(PAGE_PATH)
  await openEngine(page, opened)

  expect(await readStoreKind(page)).toEqual(OPFS)
  expect(await readRowIds(page, name, 'items')).toEqual(['kept-without-placement'])
  expect(await callEngine(page, 'outbox_depth')).toBe(1)
  expect(await placementValues(page)).toEqual([1])
  expect(await modernStores(page)).toEqual([])
})

test('a contradictory placement keeps the committed image until the record is restored', async ({ page }) => {
  const name = 'fallback-stale-placement'
  const opened = { name, databasePath: name, table: 'items' }

  await page.goto(PAGE_PATH)
  await openEngine(page, opened)
  await insertRow(page, { name, table: 'items', columns: { id: 'kept-despite-stale-placement' } })
  await closeEngines(page)
  const beforeBytes = await opfsDatabaseLength(page)

  await replacePlacement(page, 2)
  await page.goto(PAGE_PATH)
  const failure = await openEngineExpectingFailure(page, opened)

  expect(failure?.code).toBe('STORE_UNAVAILABLE')
  expect(await placementValues(page)).toEqual([2])
  expect(await modernStores(page)).toEqual([])
  expect(await opfsDatabaseLength(page)).toBe(beforeBytes)

  await replacePlacement(page, 1)
  await page.goto(PAGE_PATH)
  await openEngine(page, opened)

  expect(await readStoreKind(page)).toEqual(OPFS)
  expect(await readRowIds(page, name, 'items')).toEqual(['kept-despite-stale-placement'])
  expect(await callEngine(page, 'outbox_depth')).toBe(1)
  expect(await placementValues(page)).toEqual([1])
  expect(await modernStores(page)).toEqual([])
})

test('a known replica survives losing both records while OPFS is hidden', async ({ page }) => {
  const name = 'known-drawing'
  const opened = { name, databasePath: name, table: 'items' }

  await page.goto(PAGE_PATH)
  await openEngine(page, opened)
  await insertRow(page, { name, table: 'items', columns: { id: 'pending' } })
  await closeEngines(page)
  const length = await opfsDatabaseLength(page)
  const existingReplica = { origin: new URL(page.url()).origin, backend: 'opfs' as const }

  await replacePlacement(page, null)
  await replacePlacement(page, null, 'kizunasync-turso-history-v1')
  await page.goto(`${PAGE_PATH}?opfs=off`)
  const problem = await openEngineExpectingFailure(page, { ...opened, existingReplica })

  expect(problem?.code).toBe('STORE_UNAVAILABLE')
  expect(await modernStores(page)).toEqual([])
  expect(await placementValues(page)).toEqual([])
  expect(await opfsDatabaseLength(page)).toBe(length)

  await page.goto(PAGE_PATH)
  await openEngine(page, { ...opened, existingReplica })
  expect(await readRowIds(page, name, 'items')).toEqual(['pending'])
  expect(await callEngine(page, 'outbox_depth')).toBe(1)
  expect(await placementValues(page)).toEqual([1])
  await closeEngines(page)
})

test('a known replica cannot create either backend or open on another origin', async ({ page }) => {
  await page.goto(PAGE_PATH)
  const origin = new URL(page.url()).origin

  for (const backend of ['opfs', 'indexeddb'] as const) {
    for (const from of [origin, 'https://other.invalid']) {
      const name = `absent-${backend}-${from === origin}`
      const problem = await openEngineExpectingFailure(page, {
        name, databasePath: name, existingReplica: { origin: from, backend },
      })

      expect(problem?.code).toBe('STORE_UNAVAILABLE')
      await closeEngines(page)
    }
  }
  expect(await readPoolDirectories(page)).toEqual([])
  expect(await modernStores(page)).toEqual([])
})

test('a known replica keeps queued IndexedDB edits when OPFS is restored', async ({ page }) => {
  const name = 'known-idb'
  const opened = { name, databasePath: name, table: 'items' }

  await page.goto(`${PAGE_PATH}?opfs=absent`)
  await openEngine(page, opened)
  await insertRow(page, { name, table: 'items', columns: { id: 'offline' } })
  await closeEngines(page)
  await replacePlacement(page, null)
  await replacePlacement(page, null, 'kizunasync-turso-history-v1')
  await page.goto(PAGE_PATH)
  const origin = new URL(page.url()).origin
  const wrong = await openEngineExpectingFailure(page, { ...opened, existingReplica: { origin, backend: 'opfs' } })

  expect(wrong?.code).toBe('STORE_UNAVAILABLE')
  await closeEngines(page)
  await openEngine(page, { ...opened, existingReplica: { origin, backend: 'indexeddb' } })
  expect(await readStoreKind(page)).toEqual(FALLBACK)
  expect(await readRowIds(page, name, 'items')).toEqual(['offline'])
  expect(await callEngine(page, 'outbox_depth')).toBe(1)
  expect(await placementValues(page)).toEqual([2])
  await closeEngines(page)
})

for (const fault of ['directory', 'file', 'handle', 'invalid-placement', 'lost-placement'] as const) {
  test(`OPFS recovery preserves the outbox after ${fault}`, async ({ page }) => {
    const name = `reopen-${fault}`
    const opened = { name, databasePath: name, table: 'items' }

    await page.goto(PAGE_PATH)
    await openEngine(page, opened)
    await insertRow(page, { name, table: 'items', columns: { id: 'only-copy' } })
    await closeEngines(page)
    const length = await opfsDatabaseLength(page)

    if (fault === 'invalid-placement') await replacePlacement(page, 99)

    if (fault === 'lost-placement') await replacePlacement(page, null)
    await page.goto(`${PAGE_PATH}?opfs=${fault === 'lost-placement' ? 'off' : fault}`)

    const problem = await openEngineExpectingFailure(page, opened)

    expect(problem?.code).toBe('STORE_UNAVAILABLE')
    expect(await modernStores(page)).toEqual([])
    expect(await opfsDatabaseLength(page)).toBe(length)

    if (fault === 'invalid-placement') await replacePlacement(page, 1)
    await page.goto(PAGE_PATH)
    await openEngine(page, opened)
    expect(await readStoreKind(page)).toEqual(OPFS)
    expect(await readRowIds(page, name, 'items')).toEqual(['only-copy'])
    expect(await callEngine(page, 'outbox_depth')).toBe(1)
    await closeEngines(page)
  })
}
