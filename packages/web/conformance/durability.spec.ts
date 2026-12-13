import { expect, test } from '@playwright/test'
import { callEngineOn, closeEngines, insertRow, openEngine, PAGE_PATH, readRowIds, readStoreKindOn } from './harness'

// MARK: - The default path is the durable one, and it keeps what it was given

/**
 * Nothing configured, nothing refused: a Chromium tab must land on the OPFS
 * synchronous-access-handle pool and report full durability. Fallback is the
 * exception path, not the default.
 *
 * Then the part a VFS name cannot prove: a row written before the engine closed is
 * still there when the same database is opened again. The close is awaited through
 * the driver's own teardown. The reopen is not racing the outgoing worker for the
 * store it still holds.
 */
const DATABASE = 'durability-store'

const TABLE = 'items'

/** The bucket the page's table config declares, so the row is inside it. */
const OWNER = 'u1'

const OPFS = { kind: 'opfs-sahpool', durability: 'full' }

test('the default store is opfs-sahpool at full durability and survives a reopen', async ({
  page,
}) => {
  await page.goto(PAGE_PATH)
  await openEngine(page, { name: DATABASE, databasePath: DATABASE, table: TABLE })

  expect(await readStoreKindOn(page, DATABASE)).toEqual(OPFS)

  await insertRow(page, {
    name: DATABASE,
    table: TABLE,
    columns: { id: 'written-before-close', user_id: OWNER, title: 'still here after the reopen' },
  })
  await closeEngines(page)

  await openEngine(page, { name: DATABASE, databasePath: DATABASE, table: TABLE })

  expect(await readRowIds(page, DATABASE, TABLE)).toEqual(['written-before-close'])
  expect(await readStoreKindOn(page, DATABASE)).toEqual(OPFS)
})

test('read-only calls keep the OPFS barrier without flushing clean handles', async ({ page }) => {
  const name = 'opfs-read-only'
  const opened = { name, databasePath: name, table: TABLE }

  await page.goto(PAGE_PATH)
  await openEngine(page, opened)
  const [worker] = page.workers()

  if (!worker) {
    throw new Error('The OPFS worker did not start')
  }

  const counter = await worker.evaluateHandle(() => {
    const host = globalThis as typeof globalThis & {
      FileSystemSyncAccessHandle: { prototype: { flush(): void } }
    }
    const handles = host.FileSystemSyncAccessHandle.prototype
    const flush = handles.flush
    let count = 0

    handles.flush = function (): void {
      count++
      flush.call(this)
    }

    return () => count
  })

  await insertRow(page, { name, table: TABLE, columns: { id: 'kept', user_id: OWNER } })
  const writes = await counter.evaluate((read) => read())

  expect(writes).toBeGreaterThan(0)

  for (let attempt = 0; attempt < 100; attempt++) {
    expect(await callEngineOn(page, name, 'outbox_depth')).toBe(1)
  }
  expect(await counter.evaluate((read) => read())).toBe(writes)
  await closeEngines(page)
  await openEngine(page, opened)
  expect(await readRowIds(page, name, TABLE)).toEqual(['kept'])
  expect(await callEngineOn(page, name, 'outbox_depth')).toBe(1)
})

test('an IndexedDB quota error after queuing a write preserves the last durable edit', async ({ page }) => {
  const name = 'idb-interrupted-write'
  const opened = { name, databasePath: name, table: TABLE }

  await page.goto(`${PAGE_PATH}?opfs=absent`)
  await openEngine(page, opened)
  await insertRow(page, { name, table: TABLE, columns: { id: 'kept', user_id: OWNER } })
  const [worker] = page.workers()

  if (!worker) {
    throw new Error('The IndexedDB worker did not start')
  }

  const interrupted = await worker.evaluateHandle(() => {
    const put = IDBObjectStore.prototype.put
    let fired = false

    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      const request = put.call(this, value, key)

      if (this.name === 'files' && !fired) {
        fired = true

        throw new DOMException('Interrupted synthetic write', 'QuotaExceededError')
      }

      return request
    }

    return () => fired
  })

  await expect(insertRow(page, { name, table: TABLE, columns: { id: 'interrupted', user_id: OWNER } })).rejects.toThrow()
  expect(await interrupted.evaluate((read) => read())).toBe(true)
  await closeEngines(page)
  await openEngine(page, opened)
  expect(await readRowIds(page, name, TABLE)).toEqual(['kept'])
  expect(await callEngineOn(page, name, 'outbox_depth')).toBe(1)
})
