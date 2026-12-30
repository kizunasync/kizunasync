/**
 * Worker-local OPFS and IndexedDB files for the Turso adapter.
 *
 * Open reads what is already stored and creates nothing until a fresh
 * database, or a preparation record whose source still matches, proves the
 * copy. A committed marker stays authoritative, including when preparation
 * cleanup stopped early. A missing placement may follow one image, or start
 * fresh when neither backend has one. A stored 1 or 2 stays on that backend,
 * which must already hold a committed image or a resumable preparation.
 * Any other stored value is left as it is.
 */
const stores = new Map()
let nextId = 1
const filenames = ['database', 'database-wal']
const prepareName = 'prepare-v1'
const initializingName = 'initializing-v1'
const prepareLimit = 4096
const placementName = 'kizunasync-turso-placement-v1'
const historyName = 'kizunasync-turso-history-v1'
const committedMarker = new Uint8Array([1])
const decoder = new TextDecoder('utf-8', { fatal: true })
const encoder = new TextEncoder()
const keepFiles =
  'keep these files and recover them before opening the database again'

export function openMemoryStorage() {
  const id = nextId++

  stores.set(id, {
    kind: 0,
    files: new Map(filenames.map((path) => [path, new Uint8Array()])),
    ready: true,
  })

  return id
}

function failure(code, message) {
  return new Error(`${code}: ${message}`)
}
function request(operation) {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result)
    operation.onerror = () => reject(operation.error)
  })
}
function committed(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve
    transaction.onabort = transaction.onerror = () =>
      reject(transaction.error ?? new Error('IndexedDB transaction aborted'))
  })
}
async function existingDatabase(name) {
  if (typeof indexedDB === 'undefined') return false

  if (typeof indexedDB.databases === 'function')
    return (await indexedDB.databases()).some(
      (database) => database.name === name,
    )

  return new Promise((resolve, reject) => {
    const operation = indexedDB.open(name)
    let absent = false

    operation.onupgradeneeded = () => {
      absent = true
      operation.transaction.abort()
    }
    operation.onerror = () =>
      absent ? resolve(false) : reject(operation.error)
    operation.onsuccess = () => {
      operation.result.close()
      resolve(true)
    }
  })
}
async function placement(key, kind, name = placementName) {
  if (typeof indexedDB === 'undefined') throw new Error('IndexedDB is unavailable')

  if (kind === undefined && !(await existingDatabase(name))) return null
  const db = await database(name, 'databases')

  try {
    const tx = db.transaction('databases', kind === undefined ? 'readonly' : 'readwrite')
    const table = tx.objectStore('databases')

    if (kind !== undefined) {
      table.put(kind, key)
      await committed(tx)

      return kind
    }
    // A stored null or undefined is corruption. Only an absent key has no value.
    const [values] = await Promise.all([request(table.getAll(key, 1)), committed(tx)])

    if (!values.length) return null

    if (values[0] !== 1 && values[0] !== 2) throw malformedPlacement()

    return values[0]
  } finally { db.close() }
}
function once(release) {
  let done = false

  return () => {
    if (done) return

    done = true
    release?.()
  }
}
/** Writes placement after a ready image when no choice was stored yet. */
async function commitPlacement(state) {
  if (!state?.placementKey || state.kind === 0 || state.ready !== true) return

  if (state.placementRecorded === state.kind) return

  await placement(state.placementKey, state.kind)
  state.placementRecorded = state.kind
}
function opfsDenied() {
  return new Error(
    'The existing OPFS database is inaccessible; restore storage permission before opening it',
  )
}
function malformedPlacement() {
  return new Error('The stored placement record cannot be used')
}
function recordedShell() {
  return new Error(
    'The recorded placement has no committed database or preparation',
  )
}
function placementConflict() {
  return new Error('The recorded placement does not match the stored database')
}
async function existingFallback(name, legacy) {
  return await existingDatabase(name) || await existingDatabase(legacy)
}
async function database(name, storeName) {
  const operation = indexedDB.open(name, 1)

  operation.onupgradeneeded = () =>
    operation.result.createObjectStore(storeName)

  return request(operation)
}
async function directory(root, path, create) {
  let current = root

  for (const component of path.split('/').filter(Boolean))
    current = await current.getDirectoryHandle(component, { create })

  return current
}
async function maybeDirectory(root, path) {
  try {
    return await directory(root, path, false)
  } catch (error) {
    if (error?.name === 'NotFoundError') return null

    throw error
  }
}
// SQLite opens the VFS pool by the supplied name but passes a decoded filename to its file methods.
function legacyFilename(name) {
  if (!name.startsWith('file:')) return name
  const path = name.slice(5).split(/[?#]/, 1)[0]

  if (path.startsWith('//') && !/^\/\/(?:localhost)?\//.test(path))
    throw recovery('Unsupported SQLite URI authority')
  const decoded = decodeURIComponent(path.replace(/^\/\/localhost\//, '/'))

  if (!decoded || decoded.includes('\0')) throw recovery('Invalid SQLite URI filename')

  return decoded
}
function matches(path, name) {
  return path.replace(/^\/+/, '') === name.replace(/^\/+/, '')
}
function image(handle, offset = 0) {
  const bytes = new Uint8Array(Math.max(0, handle.getSize() - offset))

  if (handle.read(bytes, { at: offset }) !== bytes.length)
    throw new Error('Short database read')

  return bytes
}
function writeImage(handle, bytes) {
  handle.truncate(0)

  if (handle.write(bytes, { at: 0 }) !== bytes.length)
    throw new Error('Short database write')
  handle.flush()
}
function validateLegacy(main, wal, journal) {
  if (journal?.subarray(0, 8).some((byte) => byte !== 0))
    throw new Error(
      'Legacy SQLite has an unfinished rollback journal; recover it with the previous app before upgrading',
    )

  if (!main?.length && wal?.length)
    throw recovery('A legacy WAL file is present without a database image')

  if (main?.length && !plausibleMain(main))
    throw new Error('Invalid legacy SQLite database header')
}
function legacyImage(handle, name, result) {
  if (handle.getSize() < 4096) return
  const header = new Uint8Array(516)

  if (handle.read(header) !== header.length)
    throw new Error('Short legacy metadata read')
  const flags = new DataView(header.buffer).getUint32(512)

  if ((flags & 8) !== 0 || (flags & 0x84900) === 0) return
  const end = header.subarray(0, 512).indexOf(0)

  if (end <= 0) return
  const pathName = decoder.decode(header.subarray(0, end))
  const suffix = ['', '-wal', '-journal'].find((suffix) =>
    matches(pathName, name + suffix),
  )

  if (suffix === undefined) return

  if (result.has(suffix))
    throw new Error('Multiple legacy database files have the same name')
  result.set(suffix, image(handle, 4096))
}
async function legacyPool(root, path, name, held) {
  const pool = await maybeDirectory(root, `${path}/.opaque`)
  const result = new Map()

  if (!pool) return result

  for await (const [, entry] of pool.entries()) {
    if (entry.kind !== 'file') continue
    const handle = await entry.createSyncAccessHandle()

    held.push(handle)
    legacyImage(handle, legacyFilename(name), result)
  }
  validateLegacy(result.get(''), result.get('-wal'), result.get('-journal'))

  return result
}
function legacyBlocks(blocks, path) {
  const selected = blocks.filter((block) => matches(block.path, path))
  const bytes = new Uint8Array(
    selected.reduce(
      (size, block) => Math.max(size, block.offset + block.data.byteLength),
      0,
    ),
  )

  for (const { data, offset } of selected)
    bytes.set(new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength), offset)

  return bytes
}
async function readLegacyIdb(name, legacyName) {
  if (!(await existingDatabase(legacyName)))
    return { main: new Uint8Array(), wal: new Uint8Array() }
  const legacy = await request(indexedDB.open(legacyName))

  try {
    if (!legacy.objectStoreNames.contains('blocks'))
      throw new Error('Unrecognized legacy IndexedDB schema')
    const tx = legacy.transaction('blocks', 'readonly')
    const blocks = await request(tx.objectStore('blocks').getAll())
    const filename = legacyFilename(name)
    const main = legacyBlocks(blocks, filename)
    const wal = legacyBlocks(blocks, `${filename}-wal`)

    validateLegacy(main, wal, legacyBlocks(blocks, `${filename}-journal`))

    // A fragment shorter than the SQLite WAL header cannot contain a frame.
    return { main, wal: wal.length >= 32 ? wal : new Uint8Array() }
  } finally {
    legacy.close()
  }
}
function recovery(detail) {
  return new Error(`${detail}; ${keepFiles}`)
}
function markerError(kind) {
  if (kind === 'empty') return recovery('The Turso readiness marker is empty')

  if (kind === 'extra')
    return recovery(
      'The Turso readiness marker continues past its committed byte',
    )

  return recovery('The Turso readiness marker cannot be used')
}
function classifyOpfsMarker(bytes) {
  if (bytes == null) return 'absent'

  if (bytes.length === 0) return 'empty'

  if (bytes.length === 1 && bytes[0] === 1) return 'committed'

  if (bytes[0] === 1) return 'extra'

  return 'malformed'
}
function classifyIdbMarker(present, value) {
  if (!present) return 'absent'

  if (value === true) return 'committed'

  if (value === null || value === '') return 'empty'

  const bytes = asBytes(value)

  if (bytes) {
    if (bytes.length === 0) return 'empty'

    if (bytes.length > 1 && bytes[0] === 1) return 'extra'
  }

  return 'malformed'
}
function asBytes(value) {
  if (value instanceof Uint8Array) return value

  if (value instanceof ArrayBuffer) return new Uint8Array(value)

  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)

  return null
}
function fileBytes(value, present) {
  if (!present) return null

  const bytes = asBytes(value)

  if (!bytes)
    throw recovery('A Turso file record cannot be read')

  return bytes
}
function sqliteHeader(header) {
  let text

  try {
    text = decoder.decode(header.subarray(0, 16))
  } catch {
    return false
  }

  return text === 'SQLite format 3\0'
}
function plausibleSize(size, header) {
  if (size < 100 || header.length < 100 || !sqliteHeader(header)) return false

  const page = (header[16] << 8) | header[17]
  const pageSize = page === 1 ? 65536 : page

  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0)
    return false

  if (size % pageSize !== 0) return false

  const view = new DataView(header.buffer, header.byteOffset, 100)

  // A stale change counter invalidates the page count, as on native.
  return view.getUint32(24) !== view.getUint32(92) || view.getUint32(28) <= size / pageSize
}
function plausibleMain(bytes) {
  return !!bytes && plausibleSize(bytes.length, bytes)
}
function plausibleHandle(handle) {
  const size = handle.getSize()
  const header = new Uint8Array(Math.min(100, size))

  if (header.length > 0 && handle.read(header, { at: 0 }) !== header.length)
    return false

  return plausibleSize(size, header)
}
function bytesEqual(left, right) {
  if (left.length !== right.length) return false

  for (let index = 0; index < left.length; index++)
    if (left[index] !== right[index]) return false

  return true
}
function prefixEqual(current, expected) {
  for (let index = 0; index < current.length; index++)
    if (current[index] !== expected[index]) return false

  return true
}
function stateOf(current, expected) {
  if (current == null) return 'missing'

  if (bytesEqual(current, expected)) return 'done'

  if (current.length === 0) return 'missing'

  if (
    current.length < expected.length &&
    prefixEqual(current, expected)
  )
    return 'prefix'

  return 'diverge'
}
function planResume(main, wal, expectedMain, expectedWal) {
  const mainState = stateOf(main, expectedMain)
  const walState = stateOf(wal, expectedWal)
  const walReady =
    walState !== 'diverge' &&
    (mainState === 'done'
      ? walState === 'missing' || walState === 'prefix' || walState === 'done'
      : walState === 'missing' ||
        (walState === 'done' && expectedWal.length === 0))

  if (mainState === 'diverge' || !walReady)
    throw recovery('The stored Turso copy diverges from its preparation')

  return { writeMain: mainState !== 'done', writeWal: walState !== 'done' }
}
function requireEmpty(mainSize, walSize) {
  if (walSize > 0 && mainSize === 0)
    throw recovery('A Turso WAL file is present without a database image')

  if (mainSize > 0)
    throw recovery('Turso database files are present ahead of a readiness marker')
}
function requireEmptyIdb(main, wal) {
  requireEmpty(main?.length ?? 0, wal?.length ?? 0)
}
async function hashBytes(bytes) {
  const subtle = globalThis.crypto?.subtle

  if (!subtle?.digest)
    throw new Error(
      'Web Crypto is required before a Turso database copy can be prepared',
    )

  const digest = await subtle.digest('SHA-256', bytes)

  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}
async function sourceRecord({ kind, name, path }, main, wal) {
  return {
    version: 1,
    source: {
      kind: main.length === 0 && wal.length === 0 ? 'empty' : kind,
      name,
      path,
    },
    files: {
      database: { length: main.length, sha256: await hashBytes(main) },
      'database-wal': { length: wal.length, sha256: await hashBytes(wal) },
    },
  }
}
function isHash(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}
function isFilePlan(value) {
  return (
    !!value &&
    Number.isInteger(value.length) &&
    value.length >= 0 &&
    isHash(value.sha256)
  )
}
function validSource(source) {
  return typeof source?.kind === 'string' &&
    typeof source.name === 'string' &&
    typeof source.path === 'string'
}
function validPrepare(record) {
  return record?.version === 1 && validSource(record.source) &&
    isFilePlan(record.files?.database) && isFilePlan(record.files?.['database-wal'])
}
function parsePrepare(bytes) {
  const unreadable = recovery('The stored Turso preparation is unreadable')

  if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw unreadable

  let record

  try {
    record = JSON.parse(decoder.decode(bytes))
  } catch {
    throw unreadable
  }

  if (!validPrepare(record)) throw unreadable

  return record
}
function samePrepare(left, right) {
  return (
    left.version === right.version &&
    left.source.kind === right.source.kind &&
    left.source.name === right.source.name &&
    left.source.path === right.source.path &&
    left.files.database.length === right.files.database.length &&
    left.files.database.sha256 === right.files.database.sha256 &&
    left.files['database-wal'].length === right.files['database-wal'].length &&
    left.files['database-wal'].sha256 === right.files['database-wal'].sha256
  )
}
function encodePrepare(record) {
  return encoder.encode(JSON.stringify(record))
}
function validatedPrepare(record) {
  const bytes = encodePrepare(record)

  // A new import must fit the same bound the next open will read, before any durable create.
  if (bytes.length > prepareLimit)
    throw recovery('The stored Turso preparation is unreadable')

  return bytes
}
async function idbPut(db, key, value) {
  const tx = db.transaction('files', 'readwrite')

  tx.objectStore('files').put(value, key)
  await committed(tx)
}
async function idbDelete(db, key) {
  const tx = db.transaction('files', 'readwrite')

  tx.objectStore('files').delete(key)
  await committed(tx)
}
function idbState(db, files, ready) {
  return {
    kind: 2,
    db,
    files,
    ready,
    readyRequested: false,
    dirty: new Set(),
  }
}
async function probeIdb(db) {
  const tx = db.transaction('files', 'readonly')
  const table = tx.objectStore('files')
  // Issue every request before awaiting, or IndexedDB commits and the later reads never run.
  const keysRequest = request(table.getAllKeys())
  const valueRequests = ['database', 'database-wal', 'ready', prepareName].map(
    (key) => request(table.get(key)),
  )
  const [keys, main, wal, ready, prepare] = await Promise.all([keysRequest, ...valueRequests, committed(tx)])

  return { keys: new Set(keys), main, wal, ready, prepare }
}
function foreignIdbKey(keys) {
  const known = new Set(['database', 'database-wal', 'ready', prepareName, 'owner'])

  for (const key of keys) if (!known.has(String(key))) return true

  return false
}
async function describeIdbImport(name, legacyName, { main, wal, prepare }) {
  const legacy = await readLegacyIdb(name, legacyName)
  const record = await sourceRecord({ kind: 'idb', name, path: legacyName }, legacy.main, legacy.wal)

  if (prepare && !samePrepare(prepare, record))
    throw recovery('The stored Turso preparation records a different source')

  return {
    legacy,
    record,
    prepared: validatedPrepare(record),
    plan: planResume(main, wal, legacy.main, legacy.wal),
    hadPrepare: !!prepare,
  }
}
async function applyIdbImport(db, described, main, wal) {
  // The preparation record is durable before any database byte is replaced.
  if (!described.hadPrepare)
    await idbPut(db, prepareName, described.prepared)

  const files = new Map()
  const nextMain = described.plan.writeMain ? described.legacy.main : main

  if (described.plan.writeMain)
    await idbPut(db, 'database', described.legacy.main)
  files.set('database', nextMain.slice())

  const nextWal = described.plan.writeWal
    ? described.legacy.wal
    : (wal ?? described.legacy.wal)

  if (described.plan.writeWal)
    await idbPut(db, 'database-wal', described.legacy.wal)
  files.set('database-wal', nextWal.slice())

  return idbState(db, files, false)
}
function idbMarker(probe) {
  const marker = classifyIdbMarker(probe.keys.has('ready'), probe.ready)

  if (marker !== 'absent' && marker !== 'committed') throw markerError(marker)

  if (marker !== 'committed' && foreignIdbKey(probe.keys))
    throw recovery(
      'The Turso store contains records this opener cannot use',
    )

  return marker
}
async function openExistingIdb(db, { name, legacyName, requireExisting, checkLegacy }) {
  const probe = await probeIdb(db)
  const marker = idbMarker(probe)
  const main = fileBytes(probe.main, probe.keys.has('database'))
  const wal = fileBytes(probe.wal, probe.keys.has('database-wal'))

  if (marker === 'committed') {
    if (!plausibleMain(main))
      throw recovery('The committed Turso database image is unusable')

    return idbState(
      db,
      new Map([
        ['database', main],
        ['database-wal', wal ?? new Uint8Array()],
      ]),
      true,
    )
  }

  if (requireExisting === 'committed') throw recordedShell()

  const prepare = probe.keys.has(prepareName) ? parsePrepare(fileBytes(probe.prepare, true)) : null

  if (!prepare) requireEmptyIdb(main, wal)

  // A recorded choice cannot start a blank copy. Resume only a verified preparation.
  if (requireExisting && !prepare) throw recordedShell()

  const described = await describeIdbImport(name, legacyName, { main, wal, prepare })

  await checkLegacy()

  return applyIdbImport(db, described, main, wal)
}
async function openNewIdb(name, legacyName, newName) {
  const described = await describeIdbImport(name, legacyName, { main: null, wal: null, prepare: null })
  const db = await database(newName, 'files')

  try {
    return await applyIdbImport(db, described, null, null)
  } catch (error) {
    db.close()

    throw error
  }
}
async function idbStorage({ name, path, legacyName, idbName, bindOwner, root, locked, requireExisting }) {
  const exists = await existingDatabase(idbName)
  const checkLegacy = () => root && rejectLegacyOpfs(root, path, name)

  if (requireExisting && !exists) {
    if (root && await modernOpfsHasEvidence(root, path)) {
      throw placementConflict()
    }

    throw recordedShell()
  }

  const location = root && await maybeDirectory(root, `${path}/turso-v1`)

  if (location) await rejectModernOpfs(location)

  if (!locked) {
    throw locksRequired()
  }

  if (!exists) {
    await checkLegacy()

    return openNewIdb(name, legacyName, idbName)
  }

  return reopenIdb(idbName, { name, legacyName, requireExisting, checkLegacy }, bindOwner)
}

async function reopenIdb(idbName, options, bindOwner) {
  const db = await database(idbName, 'files')

  try {
    const state = await openExistingIdb(db, options)

    if (bindOwner) {
      await idbPut(db, 'owner', options.name)
    }

    return state
  } catch (error) {
    db.close()

    throw error
  }
}
function notMissing(error) {
  return error?.name !== 'NotFoundError'
}
function resumeBytes(prepare, handle, size) {
  if (!handle) return null

  if (prepare && size > 0) return image(handle)

  return new Uint8Array()
}
async function readBounded(location, name, limit, oversized) {
  let entry

  try {
    entry = await location.getFileHandle(name)
  } catch (error) {
    if (notMissing(error)) throw error

    return null
  }

  const handle = await entry.createSyncAccessHandle()

  try {
    const size = handle.getSize()

    // Refuse an oversized marker or preparation record before allocating its body.
    if (size > limit) throw oversized()

    if (size === 0) return new Uint8Array()

    const bytes = new Uint8Array(size)

    if (handle.read(bytes, { at: 0 }) !== size)
      throw new Error('Short database read')

    return bytes
  } finally {
    handle.close()
  }
}
async function readKept(location, name, held) {
  let entry

  try {
    entry = await location.getFileHandle(name)
  } catch (error) {
    if (notMissing(error)) throw error

    return null
  }

  const handle = await entry.createSyncAccessHandle()

  held.push(handle)

  return handle
}
async function ensureHandle(location, name, held) {
  const entry = await location.getFileHandle(name, { create: true })
  const handle = await entry.createSyncAccessHandle()

  held.push(handle)

  return handle
}
async function writeKeptFile({ location, held }, name, bytes, current) {
  const handle = current ?? (await ensureHandle(location, name, held))

  if (handle.write(bytes, { at: 0 }) !== bytes.length)
    throw new Error('Short database write')

  if (handle.getSize() !== bytes.length) handle.truncate(bytes.length)
  handle.flush()

  return handle
}
async function writeClosedFile(location, name, bytes) {
  const held = []

  try {
    await writeKeptFile({ location, held }, name, bytes, null)
  } finally {
    for (const handle of held) handle.close()
  }
}
async function foreignOpfsFile(location) {
  const known = new Set(['database', 'database-wal', 'ready', prepareName, initializingName])

  for await (const [name, entry] of location.entries()) {
    if (entry.kind !== 'file' || !known.has(name)) return true
  }

  return false
}
function opfsState({ location, held }, database, wal, ready) {
  return {
    kind: 1,
    dirty: new Set(),
    files: new Map([
      ['database', database],
      ['database-wal', wal],
    ]),
    held,
    ready,
    readyRequested: false,
    location,
  }
}
async function opfsCopyPlan(probe, record, expectedMain, expectedWal) {
  if (probe.prepare && !samePrepare(probe.prepare, record))
    throw recovery(
      'The stored Turso preparation records a different source',
    )

  const prepared = validatedPrepare(record)
  const intent = await readInitialization(probe.location)
  const restart = !!intent?.length

  if (restart && probe.placed) throw recordedShell()

  if (restart && (!probe.prepare || !samePrepare(parsePrepare(intent), record)))
    throw recovery('The Turso initialization records a different source')

  // Before publication only the schema initializer can write, and its work is replayable.
  const plan = restart
    ? { writeMain: true, writeWal: true }
    : planResume(probe.main, probe.wal, expectedMain, expectedWal)

  return { plan, prepared, restart }
}

async function importOpfs({ root, path, name }, probe, held) {
  const legacyHeld = []

  try {
    const images = await legacyPool(root, path, name, legacyHeld)
    const expectedMain = images.get('') ?? new Uint8Array()
    const expectedWal = images.get('-wal') ?? new Uint8Array()
    const record = await sourceRecord({ kind: 'opfs', name, path }, expectedMain, expectedWal)

    const { plan, prepared, restart } = await opfsCopyPlan(probe, record, expectedMain, expectedWal)
    const location =
      probe.location ?? (await directory(root, `${path}/turso-v1`, true))

    if (!probe.prepare)
      await writeClosedFile(location, prepareName, prepared)

    const handles = { location, held }
    const database = plan.writeMain
      ? await writeKeptFile(handles, 'database', expectedMain, probe.mainHandle)
      : probe.mainHandle
    const wal = plan.writeWal
      ? await writeKeptFile(handles, 'database-wal', expectedWal, probe.walHandle)
      : probe.walHandle

    const state = opfsState(handles, database, wal, false)

    if (!restart) {
      state.initializing = await ensureHandle(location, initializingName, held)
      state.preparation = prepared
    }

    return state
  } finally {
    for (const handle of legacyHeld) handle.close()
  }
}
async function readInitialization(location) {
  if (!location) return null

  return readBounded(location, initializingName, prepareLimit, () =>
    recovery('The Turso initialization record is unreadable'),
  )
}

// Creating ready and flushing its first byte are separate OPFS operations.
async function interruptedPublication(location) {
  const intent = await readInitialization(location)

  if (!intent?.length) return false
  const prepared = await readPreparation(location)

  return prepared !== null && samePrepare(parsePrepare(intent), prepared)
}

async function committedOpfs(location) {
  if (!location) return false

  const readyBytes = await readBounded(location, 'ready', 1, () => markerError('extra'))
  const marker = classifyOpfsMarker(readyBytes)

  if (marker === 'committed') return true

  if (marker !== 'absent' && !(marker === 'empty' && await interruptedPublication(location))) throw markerError(marker)

  if (await foreignOpfsFile(location))
    throw recovery('The Turso directory contains records this opener cannot use')

  return false
}
async function readPreparation(location) {
  if (!location) return null

  const bytes = await readBounded(location, prepareName, prepareLimit, () =>
    recovery('The stored Turso preparation is unreadable'),
  )

  return bytes ? parsePrepare(bytes) : null
}
async function resumeOpfs({ location, mainHandle, walHandle }, requireExisting) {
  const mainSize = mainHandle?.getSize() ?? 0
  const walSize = walHandle?.getSize() ?? 0
  const prepare = await readPreparation(location)

  // Check sizes first so an unmarked database never needs to fit in memory.
  if (!prepare) requireEmpty(mainSize, walSize)

  if (requireExisting && !prepare) throw recordedShell()

  return {
    location,
    prepare,
    placed: requireExisting === 'placed',
    main: resumeBytes(prepare, mainHandle, mainSize),
    wal: resumeBytes(prepare, walHandle, walSize),
    mainHandle,
    walHandle,
  }
}
async function opfsStorage(name, path, root, requireExisting) {
  const held = []

  try {
    const location = await maybeDirectory(root, `${path}/turso-v1`)
    const ready = await committedOpfs(location)
    const mainHandle = location ? await readKept(location, 'database', held) : null
    const walHandle = location ? await readKept(location, 'database-wal', held) : null

    if (ready) {
      if (!mainHandle || !plausibleHandle(mainHandle))
        throw recovery('The committed Turso database image is unusable')

      await retireInitialization(location)
      // A clean database has no WAL file. The engine still opens that name.
      const wal = walHandle ?? (await ensureHandle(location, 'database-wal', held))

      return opfsState({ location, held }, mainHandle, wal, true)
    }

    if (requireExisting === 'committed') throw recordedShell()

    const probe = await resumeOpfs({ location, mainHandle, walHandle }, requireExisting)

    return await importOpfs({ root, path, name }, probe, held)
  } catch (error) {
    for (const handle of held) handle.close()

    throw error
  }
}

async function opfsRoot() {
  try {
    return await globalThis.navigator.storage.getDirectory()
  } catch (error) {
    if (error?.name === 'SecurityError') return null

    if (error?.name === 'UnknownError') return false

    throw failure('STORE_UNAVAILABLE', String(error))
  }
}
async function openOpfs(name, path, root, requireExisting) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      return await opfsStorage(name, path, root, requireExisting)
    } catch (error) {
      // A nested refusal is not a missing OPFS. Falling through would open a blank store.
      if (error?.name === 'SecurityError') throw opfsDenied()

      if (
        !['NoModificationAllowedError', 'InvalidStateError'].includes(
          error?.name,
        )
      )
        throw error

      if (attempt === 9) throw failure('STORE_BUSY', name)
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
  throw failure('STORE_BUSY', name)
}
function reconcileBackends() {
  return new Error(
    'Both OPFS and IndexedDB databases exist; export and reconcile them before upgrading',
  )
}
async function rejectModernOpfs(location) {
  let readySize = null
  let otherFile = false

  for await (const [name, entry] of location.entries()) {
    if (entry.kind !== 'file') throw reconcileBackends()

    // Permission failures propagate. NotFound is the only absence signal.
    const size = (await entry.getFile()).size

    if (name === 'ready') readySize = size
    else otherFile = true
  }

  if ((readySize === null || readySize === 0) && !otherFile) return

  throw reconcileBackends()
}
async function rejectLegacyOpfs(root, path, name) {
  const held = []

  try {
    const images = await legacyPool(root, path, name, held)

    if (images.get('')?.length || images.get('-wal')?.length)
      throw new Error(
        'Both legacy OPFS and IndexedDB databases exist; export and reconcile them before upgrading',
      )
  } finally {
    for (const handle of held) handle.close()
  }
}
function opfsAvailable() {
  return (
    typeof globalThis.navigator?.storage?.getDirectory === 'function' &&
    typeof globalThis.FileSystemFileHandle?.prototype
      ?.createSyncAccessHandle === 'function'
  )
}
function locksRequired() {
  return new Error(
    'IndexedDB persistence requires Web Locks to prevent concurrent writers',
  )
}
function alreadyCoded(error) {
  const text = String(error)

  return text.includes('STORE_BUSY:') || text.includes('STORE_UNAVAILABLE:')
}
async function idbHasEvidence(newName) {
  if (!(await existingDatabase(newName))) return false

  const db = await database(newName, 'files')

  try {
    const keys = await request(
      db.transaction('files', 'readonly').objectStore('files').getAllKeys(),
    )

    return keys.length > 0
  } finally {
    db.close()
  }
}
async function modernOpfsHasEvidence(root, path) {
  const location = await maybeDirectory(root, `${path}/turso-v1`)

  if (!location) return false

  for await (const [name, entry] of location.entries()) {
    if (entry.kind !== 'file') return true

    const size = (await entry.getFile()).size

    if (size > 0 || name === 'ready' || name === prepareName) return true
  }

  return false
}
async function requireOpfsChoice({ name, path, idbName, root }, requireExisting) {
  if (!root) throw opfsDenied()

  // The other backend is only a conflict probe. OPFS itself opens once.
  if (await idbHasEvidence(idbName)) {
    let present = false

    try {
      present = await modernOpfsHasEvidence(root, path)
    } catch (error) {
      if (error?.name === 'SecurityError') throw opfsDenied()

      throw error
    }

    if (present) throw reconcileBackends()

    throw placementConflict()
  }

  return openOpfs(name, path, root, requireExisting)
}
async function chooseFresh({ name, path, idbName, legacyName, bindOwner, locked, root }) {
  // No stored choice. An existing IndexedDB image stays where it is.
  if (await existingFallback(idbName, legacyName)) {
    return idbStorage({ name, path, idbName, legacyName, bindOwner, locked, root })
  }
  if (root === false)
    return {
      kind: 0,
      files: new Map(filenames.map((path) => [path, new Uint8Array()])),
      ready: false,
    }

  if (root) return openOpfs(name, path, root)

  return idbStorage({ name, path, idbName, legacyName, bindOwner, locked, root })
}
function storageChoice(recorded, history, expected) {
  if (![0, 1, 2].includes(expected)) throw malformedPlacement()

  if (recorded && history && recorded !== history) throw placementConflict()

  const stored = recorded ?? history

  if (expected && stored && expected !== stored) throw placementConflict()

  return stored ?? expected
}
async function chooseStorage(params, choice, expected, confirmed) {
  if (expected && !params.locked) throw locksRequired()

  const root = opfsAvailable() ? await opfsRoot() : null
  // History precedes initialization. Placement is written only after a durable ready marker.
  const requireExisting = expected ? 'committed' : confirmed ? 'placed' : 'recoverable'

  if (choice === 1) return requireOpfsChoice({ ...params, root }, requireExisting)

  if (choice === 2) {
    return idbStorage({ ...params, root, requireExisting })
  }

  return chooseFresh({ ...params, root })
}
function settleStorage(state, release) {
  if (state?.settled) return

  if (state) state.settled = true

  const finish = state?.release ?? release

  const done = () => {
    for (const handle of state?.held ?? []) {
      handle.close()
    }
    state?.db?.close()
    finish?.()
  }

  // Unlock this hold once, after its own writes. A later open carries a different release.
  if (state?.pending) state.pending.finally(done).catch(() => {})
  else done()
}
function confirmPilot(bytes, name, expected) {
  if (bytes !== undefined) {
    if (parsePrepare(fileBytes(bytes, true)).source.name !== name) throw placementConflict()
  } else if (expected !== 2) {
    throw recovery('Confirm the original database name and IndexedDB backend with existingReplica before upgrading the Turso pilot')
  }
}

// Pilot stores used only a short hash. A committed image has no filename after preparation cleanup.
async function storageIdentity(name, legacyName, expected) {
  const key = `${legacyName}:${name}`
  const fresh = { key, idbName: `kizunasync-turso-v1:${key}` }
  const pilot = `kizunasync-turso-v1:${legacyName}`

  if (!(await idbHasEvidence(pilot))) return { ...fresh, checkPilot: true }
  const db = await database(pilot, 'files')

  try {
    const read = (key) => request(db.transaction('files', 'readonly').objectStore('files').get(key))
    const owner = await read('owner')

    if (owner !== undefined && typeof owner !== 'string') throw recovery('Invalid Turso pilot database owner')

    if (owner !== undefined && owner !== name) return fresh

    if (await existingDatabase(fresh.idbName)) throw placementConflict()

    if (owner === undefined) confirmPilot(await read(prepareName), name, expected)

    return { key, idbName: pilot, checkPilot: true, bindOwner: owner === undefined }
  } finally {
    db.close()
  }
}

async function storagePlacement(key, legacyName, checkPilot, expected) {
  const [recorded, history] = await Promise.all([
    placement(key),
    placement(key, undefined, historyName),
  ])
  const placementKey = checkPilot && !recorded && !history ? legacyName : key
  const prior = placementKey === key ? recorded : await placement(placementKey)
  const previous = placementKey === key ? history : await placement(placementKey, undefined, historyName)
  const choice = storageChoice(prior, previous, expected)

  return { choice, prior, history, recorded }
}

export async function openStorage(name, path, legacyName, expected = 0) {
  let state
  const release = await storageLock(name, legacyName)

  try {
    // Keep an independent record in case OPFS access and placement disappear together.
    const { key, idbName, checkPilot, bindOwner } = await storageIdentity(name, legacyName, expected)
    const { choice, prior, history, recorded } = await storagePlacement(key, legacyName, checkPilot, expected)

    state = await chooseStorage({ name, path, legacyName, idbName, bindOwner, locked: !!release }, choice, expected, prior)

    if (state.kind !== 0 && !history) await placement(key, state.kind, historyName)
    state.release = release
    state.source = { name, path, legacyName }
    state.placementKey = key
    state.placementRecorded = recorded

    if (state.ready) await commitPlacement(state)
  } catch (error) {
    settleStorage(state, release)

    if (alreadyCoded(error)) throw error

    throw failure('STORE_UNAVAILABLE', String(error))
  }
  const id = nextId++

  stores.set(id, state)

  return { id, kind: state.kind, ready: state.ready }
}

async function storageLock(name, key) {
  const locks = globalThis.navigator?.locks

  if (!locks) return null

  for (let attempt = 0; attempt < 10; attempt++) {
    const release = await new Promise((resolve, reject) => {
      void locks
        .request(
          `kizunasync-turso-storage:${key}`,
          { ifAvailable: true },
          async (lock) => {
            if (!lock) {
              resolve(null)

              return
            }
            await new Promise((release) => resolve(release))
          },
        )
        .catch(reject)
    })

    if (release) return once(release)

    if (attempt < 9) await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw failure('STORE_BUSY', name)
}
function store(id) {
  const state = stores.get(id)

  if (!state) throw new Error('Storage handle is closed')

  if (state.error) throw state.error

  return state
}
function file(id, path) {
  const state = store(id)

  if (!state.files.has(path))
    throw new Error(`Unregistered Turso file: ${path}`)

  return [state, state.files.get(path)]
}
export function fileRead(id, path, offset, output) {
  const [state, value] = file(id, path)

  output.fill(0)

  if (state.kind === 1) return value.read(output, { at: offset })
  const count = Math.max(0, Math.min(output.length, value.length - offset))

  output.set(value.subarray(offset, offset + count))

  return count
}
/** The typed view is the logical file. Reserve capacity only in memory. */
function resizeFile(value, length) {
  if (length === value.length) {
    return value
  }

  const capacity = value.buffer.byteLength - value.byteOffset

  if (length < value.length) {
    return length < capacity / 2 ? value.slice(0, length) : value.subarray(0, length)
  }

  if (length <= capacity) {
    const grown = new Uint8Array(value.buffer, value.byteOffset, length)

    // Truncated bytes can still be in the allocation.
    grown.fill(0, value.length)

    return grown
  }

  const buffer = new ArrayBuffer(Math.max(length, capacity + Math.ceil(capacity / 2)))
  const grown = new Uint8Array(buffer, 0, length)

  grown.set(value)

  return grown
}
function beginInitialization(state) {
  if (!state.initializing) return

  // A crash before this flush leaves the original copy subject to strict prefix checks.
  writeImage(state.initializing, state.preparation)
  releaseInitialization(state)
}
function releaseInitialization(state) {
  if (!state.initializing) return
  state.initializing.close()
  state.held = state.held.filter(handle => handle !== state.initializing)
  state.initializing = null
  state.preparation = null
}
export function fileWrite(id, path, offset, bytes) {
  const [state, value] = file(id, path)

  if (bytes.length === 0) {
    return 0
  }

  if (state.kind === 1) {
    try {
      beginInitialization(state)

      if (value.write(bytes, { at: offset }) !== bytes.length) {
        throw new Error('Short database write')
      }
    } catch (error) {
      // A partial write cannot be repaired by flushing the handle.
      state.error = error

      throw error
    }
  } else {
    const output = resizeFile(value, Math.max(value.length, offset + bytes.length))

    output.set(bytes, offset)
    state.files.set(path, output)
  }
  state.dirty?.add(path)

  return bytes.length
}
export function fileSize(id, path) {
  const [state, value] = file(id, path)

  return state.kind === 1 ? value.getSize() : value.length
}
export function fileTruncate(id, path, length) {
  const [state, value] = file(id, path)

  if (state.kind === 1) {
    try {
      beginInitialization(state)
      value.truncate(length)
    } catch (error) {
      state.error = error

      throw error
    }
  } else {
    if (length === value.length) {
      return
    }
    state.files.set(path, resizeFile(value, length))
  }
  state.dirty?.add(path)
}
function syncOpfs(state, path) {
  if (state.dirty.has(path)) {
    state.files.get(path).flush()
    state.dirty.delete(path)
  }
}
function syncPendingFiles(state) {
  for (const path of state.dirty) {
    syncOpfs(state, path)
  }
}
export function fileSync(id, path) {
  const [state] = file(id, path)

  if (state.kind === 1) {
    syncOpfs(state, path)
  }
}
export function markReady(id) {
  const state = store(id)

  if (!state.ready) {
    state.readyRequested = true
  }
}
async function retireInitialization(location) {
  // Neither a lost placement record nor a damaged marker may re-enable destructive replay.
  try {
    await location.removeEntry(initializingName)
  } catch (error) {
    if (!notMissing(error)) return
    await writeClosedFile(location, initializingName, new Uint8Array())
  }

  try {
    await location.removeEntry(prepareName)
  } catch {
    // Preparation alone cannot authorize a restart.
  }
}
async function publishOpfs(state) {
  if (!state.ready) {
    beginInitialization(state)
    const entry = await state.location.getFileHandle('ready', { create: true })
    const handle = await entry.createSyncAccessHandle()

    try {
      // A write may have arrived while opening the marker.
      if (state.error) {
        throw state.error
      }
      syncPendingFiles(state)
      writeImage(handle, committedMarker)
    } finally {
      handle.close()
    }

    await retireInitialization(state.location)
    state.ready = true
  }
  await commitPlacement(state)
}
function trackCommit(state, operation) {
  const pending = operation.finally(() => {
    if (state.pending === pending) {
      state.pending = null
    }
  })

  state.pending = pending

  return pending
}
function flushStore(state) {
  if (state.error) {
    throw state.error
  }

  if (state.kind === 0) {
    return
  }

  const publish = !state.ready && state.readyRequested
  const place = state.ready && state.placementRecorded !== state.kind

  if (state.kind === 1) {
    syncPendingFiles(state)

    if (state.pending || (!publish && !place)) {
      return state.pending
    }

    return trackCommit(state, publishOpfs(state))
  }

  return flushIdb(state, publish, place)
}
function flushIdb(state, publish, place) {
  if (!state.dirty.size && !publish && (state.pending || !place)) {
    return state.pending
  }

  // Capture now, before another RPC can mutate the live views.
  const snapshot = Array.from(state.dirty, (path) => [path, state.files.get(path).slice()])
  const persist = () => persistIdb(state, snapshot, publish && !state.ready)
  const operation = (state.pending ?? Promise.resolve()).then(persist, persist)

  state.dirty.clear()
  state.readyRequested = false

  return trackCommit(state, operation)
}
export async function flushStorage() {
  const pending = []

  for (const state of stores.values()) {
    try {
      const operation = flushStore(state)

      if (operation) {
        pending.push(operation)
      }
    } catch (error) {
      // One failed store must not prevent the other stores from flushing.
      pending.push(Promise.reject(error))
    }
  }

  if (pending.length) {
    await Promise.all(pending)
  }
}
export async function flushStorageLease(id) {
  const state = stores.get(id)

  // Closing drops the handle from the barrier, so there is nothing left to wait on.
  if (!state) {
    return
  }
  const operation = flushStore(state)

  if (operation) {
    await operation
  }
}
function saveSnapshot(db, snapshot, commitReady) {
  const tx = db.transaction('files', 'readwrite')
  const files = tx.objectStore('files')

  try {
    for (const [path, bytes] of snapshot) {
      files.put(bytes, path)
    }

    if (commitReady) {
      files.put(true, 'ready')
    }
  } catch (error) {
    // A synchronous put failure does not abort earlier requests in this transaction.
    tx.abort()

    throw error
  }

  return committed(tx)
}
async function persistIdb(state, snapshot, commitReady) {
  if (state.error) {
    throw state.error
  }

  if (snapshot.length > 0 || commitReady) {
    try {
      await saveSnapshot(state.db, snapshot, commitReady)
    } catch (error) {
      state.error = error

      throw error
    }
  }

  if (commitReady) {
    state.ready = true

    try {
      await idbDelete(state.db, prepareName)
    } catch {
      // The readiness marker is already durable.
    }
  }
  await commitPlacement(state)
}
async function removeLegacyPool({ path }) {
  // A refused root is a failed removal here, so it is not read as an absent pool.
  const root = await globalThis.navigator.storage.getDirectory()
  const location = await maybeDirectory(root, path)

  if (!location) {
    return
  }

  try {
    await location.removeEntry('.opaque', { recursive: true })
  } catch (error) {
    if (notMissing(error)) {
      throw error
    }
  }
}
/** The legacy database is named by a short hash, so only the blocks under this database's filenames go. */
async function removeLegacyBlocks({ name, legacyName }) {
  if (!(await existingDatabase(legacyName))) {
    return
  }

  const legacy = await request(indexedDB.open(legacyName))

  try {
    if (!legacy.objectStoreNames.contains('blocks')) {
      return
    }

    const tx = legacy.transaction('blocks', 'readwrite')
    const filename = legacyFilename(name)
    const owned = [filename, `${filename}-wal`, `${filename}-journal`]
    const walk = tx.objectStore('blocks').openCursor()

    walk.onsuccess = () => {
      const cursor = walk.result

      if (!cursor) {
        return
      }

      if (owned.some((path) => matches(cursor.value.path, path))) {
        cursor.delete()
      }
      cursor.continue()
    }
    await committed(tx)
  } finally {
    legacy.close()
  }
}
/** Removes the store this replica was imported from. It stays until the replica is durable and the placement record names its backend. */
export async function discardImportedStore(id) {
  await flushStorageLease(id)
  const state = store(id)

  if (!state.ready || state.placementRecorded !== state.kind) {
    return
  }

  if (state.kind === 1) {
    await removeLegacyPool(state.source)
  } else {
    await removeLegacyBlocks(state.source)
  }
}
export function closeStorage(id) {
  const state = stores.get(id)

  if (!state) return

  stores.delete(id)
  settleStorage(state)
}
