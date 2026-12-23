import { readFileSync } from 'node:fs'
import { expect, test, type Page } from './browser-test'
import { callEngineOn, closeEngines, insertRow, openEngine, openEngineExpectingFailure, PAGE_PATH, readPoolDirectories, readRowIds, readStoreKindOn } from './harness'

const fixture = (name: string): number[] =>
  Array.from(
    readFileSync(
      new URL(
        `../../../crates/kizunasync-store/tests/fixtures/${name}`,
        import.meta.url,
      ),
    ),
  )

/** Writes `files` in the previous SQLite layout when given, and answers how many records that layout holds for `name`. */
async function legacyStore(
  page: Page,
  data: { name: string; backend: 'opfs' | 'idb'; files?: { suffix: string; bytes: number[] }[] },
): Promise<number> {
  return page.evaluate(
    (data) =>
      new Promise<number>((resolve, reject) => {
        const worker = new Worker('/legacy-storage-worker.js', {
          type: 'module',
        })

        worker.onerror = (error) => {
          worker.terminate()
          reject(new Error(error.message))
        }
        worker.onmessage = ({ data: result }) => {
          worker.terminate()

          if (result.ok) {
            resolve(result.count)
          } else {
            reject(new Error(result.message))
          }
        }
        worker.postMessage(data)
      }),
    data,
  )
}

async function seed(
  page: Page,
  name: string,
  backend: 'opfs' | 'idb',
  dirty = false,
): Promise<void> {
  const files = [
    {
      suffix: '',
      bytes: fixture(dirty ? 'dirty-wal.fixture' : 'closed.fixture'),
    },
  ]

  if (dirty)
    files.push({ suffix: '-wal', bytes: fixture('dirty-wal.fixture-wal') })
  await legacyStore(page, { name, backend, files })
}

for (const [backend, dirty] of [
  ['opfs', false],
  ['opfs', true],
  ['idb', false],
] as const) {
  test(`imports ${backend} ${dirty ? 'committed WAL' : 'database'} and preserves pending offline data across reload`, async ({
    page,
  }) => {
    const name = `legacy-${backend}-${dirty}`

    await page.goto(PAGE_PATH)
    await seed(page, name, backend, dirty)
    await openEngine(page, { name, databasePath: name, table: 'todos' })
    expect(await callEngineOn(page, name, 'store_kind')).toMatchObject({
      engine: 'turso',
    })
    expect(await callEngineOn(page, name, 'outbox_depth')).toBe(9)
    expect(await callEngineOn(page, name, 'checkpoint')).toMatchObject({
      cursor: '900719925474099312345',
    })
    expect(await readRowIds(page, name, 'todos')).toHaveLength(10)
    expect(
      await callEngineOn(page, name, 'attachment_get', {
        reference: 'attachment-1',
      }),
    ).toMatchObject({
      chunk_offset: 6291456,
      tus_url: 'https://example.invalid/synthetic-upload',
    })
    await closeEngines(page)
    await page.reload()
    await openEngine(page, { name, databasePath: name, table: 'todos' })
    expect(await readRowIds(page, name, 'todos')).toHaveLength(10)
    expect(await callEngineOn(page, name, 'outbox_depth')).toBe(9)
    expect(await readStoreKindOn(page, name)).toMatchObject({
      kind: backend === 'opfs' ? 'opfs-sahpool' : 'relaxed-idb',
    })
  })
}

for (const backend of ['opfs', 'idb'] as const) {
  test(`a reset removes the imported ${backend} store and a reload does not bring its rows back`, async ({
    page,
  }) => {
    const name = `reset-${backend}`
    const neighbour = `neighbour-${backend}`
    const opened = { name, databasePath: name, table: 'todos' }

    await page.goto(PAGE_PATH)
    await seed(page, neighbour, backend)
    await seed(page, name, backend)
    await openEngine(page, opened)
    expect(await readRowIds(page, name, 'todos')).toHaveLength(10)
    expect(await legacyStore(page, { name, backend })).toBeGreaterThan(0)
    await callEngineOn(page, name, 'reset')
    expect(await legacyStore(page, { name, backend })).toBe(0)
    expect(await legacyStore(page, { name: neighbour, backend })).toBeGreaterThan(0)
    await closeEngines(page)
    await page.reload()
    await openEngine(page, opened)
    expect(await readRowIds(page, name, 'todos')).toEqual([])
    expect(await callEngineOn(page, name, 'outbox_depth')).toBe(0)
    expect(await callEngineOn(page, name, 'checkpoint')).toMatchObject({ cursor: '0' })
    expect(await legacyStore(page, { name, backend })).toBe(0)
    await closeEngines(page)
  })
}

test('refuses divergent legacy backends instead of choosing one and hiding pending edits', async ({
  page,
}) => {
  const name = 'legacy-divergent'

  await page.goto(PAGE_PATH)
  await seed(page, name, 'opfs')
  await seed(page, name, 'idb')
  const error = await openEngineExpectingFailure(page, {
    name,
    databasePath: name,
    table: 'todos',
  })

  expect(error?.code).toBe('STORE_UNAVAILABLE')
  expect(error?.message).toContain('reconcile')
})

async function rewriteMarker(
  page: Page,
  backend: 'opfs' | 'idb',
  path: string,
  damaged: boolean,
): Promise<void> {
  await page.evaluate(
    async (marker) => {
      if (marker.backend === 'opfs') {
        let location = await navigator.storage.getDirectory()

        for (const component of ['.kizunasync', marker.path, 'turso-v1'])
          location = await location.getDirectoryHandle(component)

        const entry = await location.getFileHandle('ready')
        const writable = entry as unknown as {
          createWritable: () => Promise<{
            write: (data: Uint8Array) => Promise<void>
            close: () => Promise<void>
          }>
        }
        const out = await writable.createWritable()

        await out.write(new Uint8Array([marker.damaged ? 2 : 1]))
        await out.close()

        return
      }

      const found = (await indexedDB.databases()).filter((entry) =>
        entry.name?.startsWith('kizunasync-turso-v1:'),
      )

      if (found.length !== 1) throw new Error('Expected one synthetic store')

      const storeName = found[0]?.name

      if (!storeName) throw new Error('Expected one synthetic store')

      await new Promise<void>((resolve, reject) => {
        const opening = indexedDB.open(storeName)

        opening.onerror = () => reject(opening.error ?? new Error('IndexedDB open failed'))
        opening.onsuccess = () => {
          const db = opening.result
          const tx = db.transaction('files', 'readwrite')

          tx.oncomplete = () => {
            db.close()
            resolve()
          }
          tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
          tx.objectStore('files').put(marker.damaged ? 'invalid' : true, 'ready')
        }
      })
    },
    { backend, path, damaged },
  )
}

for (const backend of ['opfs', 'idb'] as const) {
  test(`a pending edit stays stored when the readiness marker is damaged on ${backend}`, async ({
    page,
  }) => {
    const name = `synthetic-probe-${backend}`
    const opened = { name, databasePath: name, table: 'items' }
    const url = backend === 'opfs' ? PAGE_PATH : `${PAGE_PATH}?opfs=absent`

    await page.goto(url)
    await openEngine(page, opened)
    await insertRow(page, { name, table: 'items', columns: { id: 'only-copy' } })
    expect(await callEngineOn(page, name, 'outbox_depth')).toBe(1)
    expect(await readRowIds(page, name, 'items')).toEqual(['only-copy'])
    await closeEngines(page)

    const listed = backend === 'opfs' ? await readPoolDirectories(page) : []
    const path = listed[0] ?? ''

    await rewriteMarker(page, backend, path, true)
    await page.goto(url)

    const failure = await openEngineExpectingFailure(page, opened)

    expect(failure?.code).toBe('STORE_UNAVAILABLE')
    await page.goto(url)
    await rewriteMarker(page, backend, path, false)
    await openEngine(page, opened)
    expect(await readRowIds(page, name, 'items')).toEqual(['only-copy'])
    expect(await callEngineOn(page, name, 'outbox_depth')).toBe(1)
    await closeEngines(page)
  })
}

for (const interruption of ['before-main', 'partial-wal', 'divergent-wal'] as const) {
  test(`interrupted OPFS import handles ${interruption}`, async ({ page }) => {
    const name = `interruption-${interruption}`
    const opened = { name, databasePath: name, table: 'todos' }

    await page.goto(PAGE_PATH)
    await seed(page, name, 'opfs', true)
    await page.goto(`${PAGE_PATH}?opfs=${interruption === 'before-main' ? 'before-main' : 'partial-wal'}`)
    const failure = await openEngineExpectingFailure(page, opened)

    expect(failure?.code).toBe('STORE_UNAVAILABLE')
    await page.goto(PAGE_PATH)
    const readPrefix = (flip: boolean) => page.evaluate(async (change) => {
      const root = await navigator.storage.getDirectory()
      const pool = await root.getDirectoryHandle('.kizunasync')

      for await (const entry of pool.values()) {
        if (entry.kind !== 'directory') continue
        const destination = await entry.getDirectoryHandle('turso-v1')
        const wal = await destination.getFileHandle('database-wal')
        const bytes = new Uint8Array(await (await wal.getFile()).arrayBuffer())

        if (change) {
          bytes[0] = (bytes[0] ?? 0) ^ 1
          const writer = await wal.createWritable()

          await writer.write(bytes)
          await writer.close()
        }

        return Array.from(bytes)
      }
      throw new Error('Missing import directory')
    }, flip)

    if (interruption !== 'before-main') {
      expect(await readPrefix(false)).toEqual(fixture('dirty-wal.fixture-wal').slice(0, 8))
    }
    if (interruption === 'divergent-wal') {
      const altered = await readPrefix(true)
      const refused = await openEngineExpectingFailure(page, opened)

      expect(refused?.code).toBe('STORE_UNAVAILABLE')
      expect(refused?.message).toContain('diverges')
      expect(await readPrefix(false)).toEqual(altered)
      await readPrefix(true)
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      await page.reload()
      await openEngine(page, opened)
      expect(await readRowIds(page, name, 'todos')).toHaveLength(10)
      expect(await callEngineOn(page, name, 'outbox_depth')).toBe(9)
      expect(await callEngineOn(page, name, 'checkpoint')).toMatchObject({ cursor: '900719925474099312345' })
      await closeEngines(page)
    }
  })
}
