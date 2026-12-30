// MARK: - Attachment queue state machine

/**
 * fromFile → drive → confirm, the upload re-guard (orphan a dead object),
 * vacuum GC, and the lazy verified download. Map-backed IFileStore and a fake
 * ITransfer; no platform driver. fromFile writes the reference onto the row
 * through the injected local write, which the fake applies to its own rows.
 *
 * Durable state goes through `IAttachmentStore`. The shipped implementation
 * is the Rust store; `napi-attachment.test.ts` drives it across the real
 * bridge and is where `_kizunasync_attachments` answers belong. This file fakes
 * the port and checks the queue's arithmetic while the bytes still move.
 */

import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as fc from 'fast-check'
import { createAttachmentQueue, DEFAULT_ATTACHMENT_ATTEMPTS, type IAttachmentClient, type IAttachmentQueue } from './attachment-queue'
import { createMemoryFileStore, createMemoryTransfer, type IMemoryTransfer } from '../fakes/attachments'
import { noopLogger as silentLogger } from '../util/logger'
import { sha256Hex } from '../util/sha256'
import { createSignedUrlDownload } from '../util/signed-url-download'
import { ETransferError, type ITransfer } from '../ports/transfer'
import type { IAttachmentStore, TAttachmentEntry, TAttachmentInsert, TAttachmentPatch, TAttachmentStatus } from './attachment-queue'
import type { IFileStore } from '../ports/file-store'
import { EAttachmentState, EEngineErrorCode, TEngineError, type TAttachmentState, type TColumnValues, type TEngineConfig, type TEngineErrorCode, type TLocalMutation } from '../wire/types'

const CONFIG: TEngineConfig = {
  schemaVersion: 1,
  tables: {
    todos: {
      bucketColumn: '',
      attachments: { image_path: { storageBucket: 'todos', ownerColumn: 'user_id' } },
    },
  },
}

// MARK: - Map-backed IAttachmentStore

/**
 * The port plus the row seeding the cases need. Mirrors the shipped store's
 * semantics where the queue can observe them: the claim is a compare-and-set
 * that counts an attempt at the claim exactly as `keep_claim_within_budget`
 * does, an enqueue over an existing ref follows `put_attachment`'s
 * `ON CONFLICT(ref)` clause, a live row clears its tombstone shadow, the
 * vacuum's read lists orphaned rows and evicted rows that still name their
 * bytes, and the pending and vacuum reads are ordered by createdAt then ref.
 */
interface ITestAttachmentStore extends IAttachmentStore {
  putRow(table: string, pk: string, row: TColumnValues): void
  deleteRow(table: string, pk: string): void
  putTombstone(table: string, pk: string): void
}

const rowKey = (table: string, pk: string): string => `${table}\x00${pk}`

const byCreatedAtThenRef = (left: TAttachmentEntry, right: TAttachmentEntry): number =>
  left.createdAt === right.createdAt
    ? left.ref.localeCompare(right.ref)
    : left.createdAt.localeCompare(right.createdAt)

const hasNoTransfer = (state: TAttachmentState): boolean =>
  state === EAttachmentState.synced || state === EAttachmentState.orphaned || state === EAttachmentState.evicted

const freshStore = (budget = DEFAULT_ATTACHMENT_ATTEMPTS): ITestAttachmentStore => {
  const rows = new Map<string, TColumnValues>()
  const tombstones = new Set<string>()
  const attachments = new Map<string, TAttachmentEntry>()

  const matches = (ref: string, expected?: TAttachmentEntry): boolean => {
    if (!expected) return true
    const current = attachments.get(ref)

    return current?.state === expected.state && current.localPath === expected.localPath && current.uploadId === expected.uploadId
  }

  const patchEntry = (ref: string, patch: TAttachmentPatch, now: string): void => {
    const entry = attachments.get(ref)

    if (entry === undefined) {
      return
    }
    for (const [field, value] of Object.entries(patch) as [keyof TAttachmentPatch, unknown][]) {
      if (value !== undefined) {
        Object.assign(entry, { [field]: value })
      }
    }
    entry.updatedAt = now
  }

  return {
    putRow: (table, pk, row) => {
      rows.set(rowKey(table, pk), { ...row })
      tombstones.delete(rowKey(table, pk))
    },
    deleteRow: (table, pk) => {
      rows.delete(rowKey(table, pk))
    },
    putTombstone: (table, pk) => {
      tombstones.add(rowKey(table, pk))
    },

    getRow: async (table, pk) => rows.get(rowKey(table, pk)) ?? null,
    hasTombstone: async (table, pk) => tombstones.has(rowKey(table, pk)),

    // Mirrors `put_attachment`'s `ON CONFLICT(ref) DO UPDATE` clause term for term (`crates/kizunasync-store/src/store/attachments.rs:107-135`). `createNapiAttachmentStore` sends the `attachment_put` RPC; `crates/kizunasync-engine/src/rpc.rs` dispatches it to `put_attachment`. JavaScript never calls `attachment_enqueue`, whose clause COALESCEs. Mirroring that one would pass here and fail on the shipped store. A re-enqueue is a FRESH job: every column is overwritten from the new insert, and transfer bookkeeping resets. The adapter sends `entry.x ?? null`, so an omitted field arrives as an explicit null and overwrites; it does not coalesce. `createdAt` is the only column the clause leaves alone.
    enqueueAttachment: async (entry: TAttachmentInsert) => {
      const createdAt = attachments.get(entry.ref)?.createdAt ?? entry.createdAt

      attachments.set(entry.ref, {
        ...entry,
        sha256: entry.sha256 ?? null,
        contentType: entry.contentType ?? null,
        size: entry.size ?? null,
        localPath: entry.localPath ?? null,
        inFlight: false,
        fingerprint: null,
        progress: 0,
        attempts: 0,
        permanent: false,
        error: null,
        errorCode: null,
        createdAt,
        updatedAt: entry.createdAt,
      })
    },
    getAttachment: async (ref) => {
      const entry = attachments.get(ref)

      return entry === undefined ? null : { ...entry }
    },
    pendingAttachments: async (direction) =>
      [...attachments.values()]
        .filter(
          (entry) =>
            entry.direction === direction &&
            !entry.inFlight &&
            !entry.permanent &&
            (entry.state === EAttachmentState.queued || entry.state === EAttachmentState.failed),
        )
        .sort(byCreatedAtThenRef)
        .map((entry) => ({ ...entry })),
    claimAttachment: async (ref, state: TAttachmentState, now, repair) => {
      const entry = attachments.get(ref)

      if (entry === undefined || entry.inFlight || entry.permanent) {
        return false
      }
      if (repair !== undefined) {
        if (entry.state !== EAttachmentState.synced || entry.uploadId !== repair.uploadId) {
          return false
        }
        Object.assign(entry, {
          direction: 'download',
          localPath: null,
          attempts: 0,
          progress: 0,
          fingerprint: null,
          error: null,
          errorCode: null,
          inFlight: true,
          state,
          updatedAt: now,
        })

        if (entry.attempts >= budget) {
          entry.state = EAttachmentState.failed
          entry.permanent = true
          entry.inFlight = false

          return false
        }

        return true
      }
      // `keep_claim_within_budget`: the claim is the moment the budget is charged. A row that already spent it is stopped here, not driven, so the claim the budget discovered is not itself an attempt.
      if (entry.attempts >= budget) {
        entry.state = 'failed'
        entry.permanent = true
        entry.inFlight = false
        entry.updatedAt = now

        return false
      }
      entry.inFlight = true
      entry.state = state
      entry.updatedAt = now

      return true
    },
    updateAttachment: async (ref, patch, now, expected) => {
      if (matches(ref, expected)) patchEntry(ref, patch, now)
    },
    markAttachmentOrphaned: async (ref, now) => {
      patchEntry(ref, { state: EAttachmentState.orphaned, inFlight: false }, now)
    },
    orphanedAttachments: async () =>
      [...attachments.values()]
        .filter(
          (entry) =>
            entry.state === EAttachmentState.orphaned ||
            (entry.state === EAttachmentState.evicted && entry.localPath !== null),
        )
        .sort(byCreatedAtThenRef)
        .map((entry) => ({ ...entry })),
    purgeAttachment: async (ref, expected) => {
      if (matches(ref, expected)) attachments.delete(ref)
    },
    retryAttachment: async (ref) => {
      const entry = attachments.get(ref)

      if (entry === undefined) {
        return false
      }
      if (hasNoTransfer(entry.state)) {
        return true
      }
      Object.assign(entry, {
        state: EAttachmentState.queued,
        permanent: false,
        attempts: 0,
        inFlight: false,
        error: null,
        errorCode: null,
      })

      return true
    },
    cancelAttachment: async (ref) => {
      const entry = attachments.get(ref)

      if (entry === undefined) {
        return false
      }
      if (hasNoTransfer(entry.state)) {
        return true
      }
      Object.assign(entry, { state: EAttachmentState.failed, inFlight: false })

      return true
    },
    removeAttachment: async (ref) => {
      const localPath = attachments.get(ref)?.localPath ?? null

      attachments.delete(ref)

      return localPath
    },
    recoverInFlightAttachments: async (now) => {
      for (const entry of attachments.values()) {
        if (entry.inFlight || entry.state === EAttachmentState.uploading || entry.state === EAttachmentState.downloading) {
          entry.inFlight = false
          entry.state = 'queued'
          entry.updatedAt = now
        }
      }
    },
    countLiveAttachmentsAtLocalPath: async (localPath, excludingRef) =>
      [...attachments.values()].filter(
        (entry) =>
          entry.localPath === localPath &&
          entry.state !== EAttachmentState.orphaned &&
          entry.state !== EAttachmentState.evicted &&
          entry.ref !== excludingRef,
      ).length,
  }
}

/** The engine's local update, applied to the fake's rows: each column the mutation carries replaces the row's. */
const writeRowsOf = (store: ITestAttachmentStore): ((mutation: TLocalMutation) => Promise<void>) => async (mutation) => {
  const row = await store.getRow(mutation.table, mutation.pk)

  store.putRow(mutation.table, mutation.pk, { ...row, ...mutation.columns })
}

type TSources = Record<string, { bytes: Uint8Array; contentType: string | null }>

const makeFileStore = (sources: TSources): { fs: IFileStore; files: Map<string, Uint8Array> } => {
  const { fileStore, files } = createMemoryFileStore({
    imports: (uri) => {
      const source = sources[uri]

      if (source === undefined) {
        throw new Error(`no source registered for ${uri}`)
      }
      return source
    },
  })

  return { fs: fileStore, files }
}

type TFakeTransfer = IMemoryTransfer

const makeTransfer = (files: Map<string, Uint8Array>): TFakeTransfer =>
  createMemoryTransfer(files, {
    missing: () => Object.assign(new Error('not yet available'), { code: ETransferError.notYetAvailable }),
    verifiesDigest: true,
  })

/** One store, sandbox and transfer; the queue is still built by the test. */
const freshPorts = (sources: TSources = {}): { store: ITestAttachmentStore; fs: IFileStore; files: Map<string, Uint8Array>; transfer: TFakeTransfer } => {
  const store = freshStore()
  const { fs, files } = makeFileStore(sources)
  const transfer = makeTransfer(files)

  return { store, fs, files, transfer }
}

/** Queues one peer download and returns its reference; `overrides` replaces any field of the entry. */
const enqueuePeerDownload = async (store: ITestAttachmentStore, overrides?: Partial<Parameters<ITestAttachmentStore['enqueueAttachment']>[0]>): Promise<string> => {
  const entry = {
    ref: 'owner-2/p9/up-9.png',
    uploadId: 'up-9',
    table: 'todos',
    pk: 'p9',
    column: 'image_path',
    bucket: 'todos',
    owner: 'owner-2',
    direction: 'download' as const,
    state: EAttachmentState.queued,
    createdAt: 'T',
    ...overrides,
  }

  await store.enqueueAttachment(entry)

  return entry.ref
}

const importPicked = (queue: IAttachmentClient, pk = 'p1'): ReturnType<IAttachmentClient['fromFile']> =>
  queue.fromFile({ table: 'todos', column: 'image_path', pk, uri: 'pick://a' })

const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => {
    resolve = done
  })

  return { promise, resolve }
}

/** Holds every download until released, then runs the original. */
const holdDownloads = (transfer: TFakeTransfer): { downloads: () => number; entered: Promise<void>; release: () => void } => {
  let count = 0
  const entered = deferred()
  const release = deferred()
  const original = transfer.download.bind(transfer)

  transfer.download = async (target, path, options) => {
    count += 1
    entered.resolve()
    await release.promise

    return original(target, path, options)
  }

  return { downloads: () => count, entered: entered.promise, release: release.resolve }
}

const setup = (
  sources: TSources,
  makeApply: (store: ITestAttachmentStore) => (mutation: TLocalMutation) => Promise<void> = writeRowsOf,
) => {
  const { store, fs, files, transfer } = freshPorts(sources)
  let counter = 0
  const queue = createAttachmentQueue({
    store,
    config: CONFIG,
    fileStore: fs,
    transfer,
    apply: makeApply(store),
    now: () => 'T',
    uuid: () => `up-${++counter}`,
  })

  return { store, fs, files, transfer, queue }
}

const PNG = { bytes: new Uint8Array([1, 2, 3, 4, 5]), contentType: 'image/png' }

/** The uuid owner and primary keys an import names its object from. */
const OWNER = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const PK = '0f8fad5b-d9cb-469f-a165-70867728950e'
const PK_2 = '4b3a1f0e-2c9d-4e8f-9a7b-6c5d4e3f2a1b'

describe('attachment queue', () => {
  test('fromFile enqueues; drive uploads, confirms, and marks synced', async () => {
    const { store, transfer, queue } = setup({ 'pick://a': PNG })

    store.putRow('todos', PK, { user_id: OWNER, title: 'x' })

    const result = await importPicked(queue, PK)

    expect(result.ref).toBe(`${OWNER}/${PK}/up-1.png`)
    expect(result.sha256).toBe(sha256Hex(PNG.bytes))
    expect(result.localUri).toBe(`mem://sandbox/${result.sha256}`)
    expect((await store.getAttachment(result.ref))?.state).toBe('queued')

    await queue.drive()

    const synced = await store.getAttachment(result.ref)

    expect(synced?.state).toBe('synced')
    expect(synced?.errorCode).toBeNull()
    expect(synced?.localPath).toBe(`sandbox/${result.sha256}`) // sandbox kept as cache
    expect(transfer.objects.has(`todos/${result.ref}`)).toBe(true)
    expect(transfer.meta.get(result.ref)?.sha256).toBe(result.sha256)
  })

  test('drive releases (does not orphan) an upload whose row column no longer carries the ref', async () => {
    const { store, transfer, queue } = setup({ 'pick://a': PNG })

    store.putRow('todos', PK, { user_id: OWNER })
    const { ref } = await importPicked(queue, PK)

    // A later local write cleared the column before the drive ran.
    store.putRow('todos', PK, { user_id: OWNER })
    await queue.drive()

    const releasedEntry = await store.getAttachment(ref)

    expect(releasedEntry?.state).toBe('queued') // retryable, NOT orphaned
    expect(releasedEntry?.inFlight).toBe(false)
    expect(transfer.objects.has(`todos/${ref}`)).toBe(false) // never uploaded

    // The column carries the ref again, and the next drive() succeeds.
    store.putRow('todos', PK, { user_id: OWNER, image_path: ref })
    await queue.drive()
    expect((await store.getAttachment(ref))?.state).toBe('synced')
  })

  test('drive releases, never orphans, an upload whose row was deleted before it ran', async () => {
    const { store, transfer, queue } = setup({ 'pick://a': PNG })

    store.putRow('todos', PK, { user_id: OWNER })
    const { ref } = await importPicked(queue, PK)

    // The delete may still be this device's own queued write: only the kernel's pull or verdict decides the object is garbage.
    store.deleteRow('todos', PK)
    store.putTombstone('todos', PK)

    await queue.drive()

    expect(await store.getAttachment(ref)).toMatchObject({ state: EAttachmentState.queued, inFlight: false })
    expect(transfer.objects.has(`todos/${ref}`)).toBe(false)
  })

  test('drive releases, never orphans, an upload whose row carries another ref', async () => {
    const { store, transfer, queue } = setup({ 'pick://a': PNG })

    store.putRow('todos', PK, { user_id: OWNER })
    const { ref } = await importPicked(queue, PK)

    store.putRow('todos', PK, { user_id: OWNER, image_path: `${OWNER}/${PK}/older.png` })

    await queue.drive()

    expect(await store.getAttachment(ref)).toMatchObject({ state: EAttachmentState.queued, inFlight: false })
    expect(transfer.objects.has(`todos/${ref}`)).toBe(false)
  })

  test('fromFile refuses an owner or a primary key that is not a uuid', async () => {
    const { store, files, queue } = setup({ 'pick://a': PNG })

    store.putRow('todos', PK, { user_id: '../owner-1' })
    store.putRow('todos', 'p1', { user_id: OWNER })

    for (const pk of [PK, 'p1']) {
      const refused = await importPicked(queue, pk).then(
        () => null,
        (error: unknown) => error,
      )

      expect(refused).toBeInstanceOf(TEngineError)
      expect((refused as TEngineError).code).toBe(EEngineErrorCode.LOCAL_CONSTRAINT)
    }
    expect(await store.pendingAttachments('upload')).toEqual([])
    expect(files.size).toBe(0)
  })

  test('fromFile writes the ref onto the row as one local update of its column', async () => {
    const applied: TLocalMutation[] = []
    const { store, queue } = setup({ 'pick://a': PNG }, (target) => async (mutation) => {
      applied.push(mutation)
      await writeRowsOf(target)(mutation)
    })

    store.putRow('todos', PK, { user_id: OWNER, title: 'x' })
    const result = await importPicked(queue, PK)

    expect(result).toEqual({
      ref: `${OWNER}/${PK}/up-1.png`,
      sha256: sha256Hex(PNG.bytes),
      size: PNG.bytes.length,
      mediaType: 'image/png',
      localUri: `mem://sandbox/${sha256Hex(PNG.bytes)}`,
    })
    expect(applied).toEqual([{ table: 'todos', pk: PK, op: 'update', columns: { image_path: result.ref } }])
    expect(await store.getRow('todos', PK)).toEqual({ user_id: OWNER, title: 'x', image_path: result.ref })
    expect((await store.getAttachment(result.ref))?.state).toBe(EAttachmentState.queued)
  })

  test('a fromFile whose row write fails rejects with that failure and evicts the job, so its bytes go without asking Storage', async () => {
    const refusal = new TEngineError(EEngineErrorCode.LOCAL_CONSTRAINT, 'the row refused the column')
    const { store, files, transfer, queue } = setup({ 'pick://a': PNG }, () => async () => {
      throw refusal
    })
    const removed: string[] = []

    transfer.remove = async (target) => {
      removed.push(target.path)
    }
    store.putRow('todos', PK, { user_id: OWNER })
    const failure = await importPicked(queue, PK).then(
      () => null,
      (error: unknown) => error,
    )
    const ref = `${OWNER}/${PK}/up-1.png`

    expect(failure).toBe(refusal)
    expect(await store.getAttachment(ref)).toMatchObject({ state: EAttachmentState.evicted, inFlight: false, error: null, errorCode: null })
    expect(await store.pendingAttachments('upload')).toEqual([])

    await queue.vacuum()

    expect(removed).toEqual([])
    expect(files.size).toBe(0)
    expect(await store.getAttachment(ref)).toMatchObject({ state: EAttachmentState.evicted, localPath: null })
  })

  test('fromFile on a row that does not exist rejects with ATTACHMENT_ROW_GONE and writes nothing', async () => {
    const applied: TLocalMutation[] = []
    const { store, files, queue } = setup({ 'pick://a': PNG }, () => async (mutation) => {
      applied.push(mutation)
    })
    const refused = await importPicked(queue, PK).then(
      () => null,
      (error: unknown) => error,
    )

    expect(refused).toBeInstanceOf(TEngineError)
    expect((refused as TEngineError).code).toBe(EEngineErrorCode.ATTACHMENT_ROW_GONE)
    expect(applied).toEqual([])
    expect(await store.pendingAttachments('upload')).toEqual([])
    expect(files.size).toBe(0)
  })

  test('vacuum removes the orphaned Storage object and purges the row', async () => {
    const { store, transfer, queue } = setup({ 'pick://a': PNG })

    store.putRow('todos', PK, { user_id: OWNER, image_path: '' })
    const { ref } = await importPicked(queue, PK)

    await queue.drive()
    expect(transfer.objects.has(`todos/${ref}`)).toBe(true)

    await store.markAttachmentOrphaned(ref, 'T')
    await queue.vacuum()

    expect(transfer.objects.has(`todos/${ref}`)).toBe(false)
    expect(await store.getAttachment(ref)).toBeNull()
  })

  test('a fresh queue recovers a crashed in-flight upload and completes it', async () => {
    const { store, fs, transfer, queue } = setup({ 'pick://a': PNG })

    store.putRow('todos', PK, { user_id: OWNER })
    const { ref } = await importPicked(queue, PK)

    // Simulate a crash mid-upload: claimed (in_flight=1) but the process died before finishing, never released back to a retryable state.
    await store.claimAttachment(ref, 'uploading', 'T')
    expect((await store.getAttachment(ref))?.inFlight).toBe(true)

    // A fresh engine opens the SAME (existing) DB, so construction alone must recover it.
    const recovered = createAttachmentQueue({
      store, config: CONFIG, fileStore: fs, transfer, apply: writeRowsOf(store), now: () => 'T2', uuid: () => 'up-recovered',
    })

    await recovered.drive()

    const entry = await store.getAttachment(ref)

    expect(entry?.state).toBe('synced')
    expect(transfer.objects.has(`todos/${ref}`)).toBe(true)
  })

  test('vacuum records a remove failure and retries instead of leaking + purging', async () => {
    const { store, transfer, queue } = setup({ 'pick://a': PNG })

    store.putRow('todos', PK, { user_id: OWNER })
    const { ref } = await importPicked(queue, PK)

    await queue.drive()
    expect(transfer.objects.has(`todos/${ref}`)).toBe(true)
    await store.markAttachmentOrphaned(ref, 'T')

    const originalRemove = transfer.remove

    transfer.remove = async () => {
      throw new Error('network down')
    }
    await queue.vacuum()

    const afterFailedVacuum = await store.getAttachment(ref)

    expect(afterFailedVacuum?.state).toBe('orphaned') // not purged
    expect(afterFailedVacuum?.attempts).toBe(1)
    expect(afterFailedVacuum?.error).toBe('network down')
    expect(afterFailedVacuum?.errorCode).toBe(EEngineErrorCode.TRANSFER)
    expect(transfer.objects.has(`todos/${ref}`)).toBe(true) // remote object NOT leaked-purged

    transfer.remove = originalRemove
    await queue.vacuum()

    expect(await store.getAttachment(ref)).toBeNull() // purged once remove succeeds
    expect(transfer.objects.has(`todos/${ref}`)).toBe(false)
  })

  test('vacuum keeps sandbox bytes another live ref still shares (content-addressed)', async () => {
    const { store, files, transfer, queue } = setup({ 'pick://a': PNG, 'pick://b': PNG })

    store.putRow('todos', PK, { user_id: OWNER })
    store.putRow('todos', PK_2, { user_id: OWNER })
    const a = await importPicked(queue, PK)
    const b = await queue.fromFile({ table: 'todos', column: 'image_path', pk: PK_2, uri: 'pick://b' })

    expect(a.localUri).toBe(b.localUri) // identical bytes ⇒ same content-addressed sandbox path
    await queue.drive()
    const sandboxPath = `sandbox/${a.sha256}`

    expect(files.has(sandboxPath)).toBe(true)

    // p1's ref is superseded/orphaned; p2's ref (SAME bytes) is still live.
    await store.markAttachmentOrphaned(a.ref, 'T')
    await queue.vacuum()

    expect(await store.getAttachment(a.ref)).toBeNull() // row purged
    expect(transfer.objects.has(`todos/${a.ref}`)).toBe(false) // its remote object removed
    expect(files.has(sandboxPath)).toBe(true) // bytes kept: b.ref still references them
    expect((await store.getAttachment(b.ref))?.localPath).toBe(sandboxPath)
  })

  test('resolveDownload lazily fetches + verifies a peer ref', async () => {
    const { store, transfer, queue, files } = setup({})
    // The peer already uploaded + confirmed this object.
    const ref = 'owner-2/p9/up-9.png'

    transfer.objects.set(`todos/${ref}`, PNG.bytes)
    transfer.meta.set(ref, { sha256: sha256Hex(PNG.bytes) })
    // The pull-apply scheduled a download entry for it.
    await enqueuePeerDownload(store)

    const uri = await queue.resolveDownload(ref)
    const expectedSha = sha256Hex(PNG.bytes)
    const expectedSandboxPath = `downloads/${expectedSha}`

    // The URI must point at the sandbox-based path, not the raw Storage object key.
    expect(uri).toBe(`mem://${expectedSandboxPath}`)
    expect((await store.getAttachment(ref))?.localPath).toBe(expectedSandboxPath)
    // The bytes must exist in the file store at the sandbox path.
    expect(files.has(expectedSandboxPath)).toBe(true)
    expect(files.has(ref)).toBe(false) // never written at the Storage key path
    expect((await store.getAttachment(ref))?.state).toBe('synced')
  })

  test('resolveDownload whose bytes are not up yet re-queues (non-terminal)', async () => {
    const { store, transfer, queue } = setup({})
    const ref = 'owner-2/p9/up-9.png'

    // The confirm row names the hash, but the object is not on Storage yet.
    transfer.meta.set(ref, { sha256: sha256Hex(PNG.bytes) })
    await enqueuePeerDownload(store)
    expect(await queue.resolveDownload(ref)).toBeNull()
    expect((await store.getAttachment(ref))?.state).toBe('queued') // still pending, not failed
    expect(await queue.getStatus(ref)).toMatchObject({ errorCode: EEngineErrorCode.ATTACHMENT_NOT_YET_AVAILABLE })
  })

  test('resolveDownload fails closed when no SHA-256 is known, and never names a file after the ref', async () => {
    for (const serverSha of [null, '../../escape']) {
      const { store, transfer, queue, files } = setup({})
      const ref = 'owner-2/p9/up-9.png'
      let downloads = 0

      transfer.objects.set(`todos/${ref}`, PNG.bytes)

      if (serverSha !== null) {
        transfer.meta.set(ref, { sha256: serverSha })
      }
      const download = transfer.download

      transfer.download = async (target, toLocalPath, options) => {
        downloads += 1

        return download(target, toLocalPath, options)
      }
      await enqueuePeerDownload(store)

      expect(await queue.resolveDownload(ref)).toBeNull()
      expect(downloads).toBe(0)
      expect(files.size).toBe(0)
      expect(await store.getAttachment(ref)).toMatchObject({
        state: EAttachmentState.failed,
        inFlight: false,
        localPath: null,
        error: `${ref} has no known SHA-256`,
        errorCode: EEngineErrorCode.ATTACHMENT_UNVERIFIED,
      })
    }
  })

  test('an off-shape peer ref downloads under downloads/, named by its SHA-256 only', async () => {
    const { store, transfer, queue, files } = setup({})
    const ref = '../../outside/evil.png'
    const sha = sha256Hex(PNG.bytes)

    transfer.objects.set(`todos/${ref}`, PNG.bytes)
    transfer.meta.set(ref, { sha256: sha })
    await enqueuePeerDownload(store, { ref, uploadId: 'evil' })

    expect(await queue.resolveDownload(ref)).toBe(`mem://downloads/${sha}`)
    expect([...files.keys()]).toEqual([`downloads/${sha}`])
  })

  test('drive does NOT download (lazy) and a scheduled download stays queued', async () => {
    const { store, transfer, queue } = setup({})
    const ref = 'owner-2/p9/up-9.png'

    transfer.objects.set(`todos/${ref}`, PNG.bytes)
    transfer.meta.set(ref, { sha256: sha256Hex(PNG.bytes) })
    await enqueuePeerDownload(store)
    await queue.drive()
    expect((await store.getAttachment(ref))?.state).toBe('queued') // sync didn't fetch it
  })

  test('watch fires on state changes for its ref', async () => {
    const { store, queue } = setup({ 'pick://a': PNG })

    store.putRow('todos', PK, { user_id: OWNER })
    const { ref } = await importPicked(queue, PK)


    const states: string[] = []
    const unsubscribe = queue.watch(ref, (status) => states.push(status.state))

    await queue.drive()

    // notify is fire-and-forget async (getStatus goes through the store mutex); spin the event loop until the synced status lands.
    for (let i = 0; i < 50 && !states.includes('synced'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    unsubscribe()
    expect(states).toContain('synced')
  })
})

// MARK: - Resumable uploads

/**
 * The tus adapter shape in miniature: the session URL does NOT exist when
 * createUpload returns (the create request is still in flight), so it arrives
 * through onSessionCreated; `progress` ends when the transfer SETTLES, success
 * or failure; the failure itself travels only on `done`. A queue that drains
 * progress and never sees an end would stall every later sync, and one that
 * persists the session only after `done` would restart from byte zero.
 */
const RESUMABLE_HANG_GUARD_MS = 5_000

type TResumableTransfer = TFakeTransfer & {
  /** One record per createUpload, in order: what the queue offered to resume. */
  attempts: Array<{ resumeFingerprint: string | undefined; sessionUrl: string }>
}

const makeResumableTransfer = (
  files: Map<string, Uint8Array>,
  options: { announcesSession?: boolean } = {},
): TResumableTransfer => {
  const announcesSession = options.announcesSession ?? true
  const base = makeTransfer(files)
  const attempts: TResumableTransfer['attempts'] = []

  return {
    ...base,
    attempts,
    createUpload: async (localPath, target, uploadOptions) => {
      const resumeFingerprint = uploadOptions.resumeFingerprint
      const sessionUrl = resumeFingerprint ?? `tus://session-${attempts.length + 1}`

      attempts.push({ resumeFingerprint, sessionUrl })
      const failing = attempts.length === 1
      let settle = (): void => undefined
      const settled = new Promise<void>((resolve) => {
        settle = resolve
      })
      const done = (async () => {
        try {
          // The bytes only start moving after createUpload has returned.
          await Promise.resolve()

          if (failing) {
            throw new Error('connection reset mid-upload')
          }
          base.objects.set(`${target.bucket}/${target.path}`, files.get(localPath)!)
        } finally {
          settle()
        }
      })()

      void done.catch(() => undefined)

      return {
        resumable: true,
        fingerprint: '',
        progress: (async function* () {
          yield 50
          await settled

          if (!failing) {
            yield 100
          }
        })(),
        done,
        abort: async () => undefined,
        onSessionCreated: (listener) => {
          // Only a freshly created session is news; a resumed one is already persisted.
          if (announcesSession && resumeFingerprint === undefined) {
            listener(sessionUrl)
          }
        },
      }
    },
  }
}

const setupResumable = (
  sources: Record<string, { bytes: Uint8Array; contentType: string | null }>,
  options: { announcesSession?: boolean } = {},
) => {
  const store = freshStore()
  const { fs, files } = makeFileStore(sources)
  const transfer = makeResumableTransfer(files, options)
  let counter = 0
  const queue = createAttachmentQueue({
    store,
    config: CONFIG,
    fileStore: fs,
    transfer,
    apply: writeRowsOf(store),
    now: () => 'T',
    uuid: () => `up-${++counter}`,
  })

  return { store, transfer, queue }
}

/** A row, then fromFile, which writes the ref into the row column. */
const enqueueApplied = async (store: ITestAttachmentStore, queue: IAttachmentQueue): Promise<string> => {
  store.putRow('todos', PK, { user_id: OWNER })
  const { ref } = await importPicked(queue, PK)

  return ref
}

describe('attachment queue resumable uploads', () => {
  test(
    'an upload that dies mid-flight fails the row, counts the attempt, and keeps its session',
    async () => {
      const { store, queue } = setupResumable({ 'pick://a': PNG })
      const ref = await enqueueApplied(store, queue)
      const rejections: unknown[] = []
      const recordRejection = (reason: unknown): void => {
        rejections.push(reason)
      }
      // bun-types declares Process.off('memoryPressure', …) directly, which hides the inherited EventEmitter overload; the base type restores it.
      const emitter: NodeJS.EventEmitter = process

      process.on('unhandledRejection', recordRejection)

      try {
        await queue.drive() // must RETURN: a progress iterable that never ends stalls sync

        const entry = await store.getAttachment(ref)

        expect(entry?.state).toBe('failed')
        expect(entry?.attempts).toBe(1)
        expect(entry?.error).toBe('connection reset mid-upload')
        expect(entry?.inFlight).toBe(false)
        // The queue persists the session token the adapter announces mid-transfer, so a failed upload still leaves the fingerprint on the row.
        expect(entry?.fingerprint).toBe('tus://session-1')
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        expect(rejections).toEqual([])
      } finally {
        emitter.off('unhandledRejection', recordRejection)
      }
    },
    RESUMABLE_HANG_GUARD_MS,
  )

  test(
    'the retry resumes the persisted session instead of opening a new one',
    async () => {
      const { store, transfer, queue } = setupResumable({ 'pick://a': PNG })
      const ref = await enqueueApplied(store, queue)

      await queue.drive() // dies mid-flight
      await queue.drive() // retries the failed row

      expect(transfer.attempts.map((attempt) => attempt.resumeFingerprint)).toEqual([
        undefined,
        'tus://session-1',
      ])
      const entry = await store.getAttachment(ref)

      expect(entry?.state).toBe('synced')
      expect(entry?.progress).toBe(100)
      expect(transfer.objects.has(`todos/${ref}`)).toBe(true)
      expect(transfer.meta.get(ref)?.sha256).toBe(sha256Hex(PNG.bytes))
    },
    RESUMABLE_HANG_GUARD_MS,
  )

  test(
    'an upload with no session leaves the fingerprint null, because "" is not a resume token',
    async () => {
      const { store, transfer, queue } = setupResumable({ 'pick://a': PNG }, { announcesSession: false })
      const ref = await enqueueApplied(store, queue)

      await queue.drive()
      await queue.drive()

      expect((await store.getAttachment(ref))?.fingerprint).toBeNull()
      // A retry offered '' would HEAD a nonexistent session; it must start clean.
      expect(transfer.attempts.map((attempt) => attempt.resumeFingerprint)).toEqual([
        undefined,
        undefined,
      ])
    },
    RESUMABLE_HANG_GUARD_MS,
  )
})

// MARK: - The transfer budget and the app's own controls

/**
 * A queue whose uploads always fail, so the budget is the only thing that can
 * end them, and one whose upload hangs until it is aborted, the state `cancel`
 * exists for. Both keep the byte ports of the fakes above; only the upload
 * handle changes.
 */
const makeFailingTransfer = (files: Map<string, Uint8Array>): TFakeTransfer => {
  const base = makeTransfer(files)

  return {
    ...base,
    createUpload: async () => ({
      resumable: false,
      fingerprint: '',
      progress: (async function* () {
        // Nothing moves: the transfer fails before the first byte.
      })(),
      done: Promise.reject(new Error('connection refused')).catch((error: unknown) => {
        throw error
      }),
      abort: async () => undefined,
    }),
  }
}

type TAbortableTransfer = TFakeTransfer & {
  /** Resolves once the queue has an upload handle in hand. */
  started: Promise<void>

  aborts: number
}

const makeAbortableTransfer = (files: Map<string, Uint8Array>): TAbortableTransfer => {
  const base = makeTransfer(files)
  let announceStart = (): void => undefined
  const started = new Promise<void>((resolve) => {
    announceStart = resolve
  })
  const transfer: TAbortableTransfer = {
    ...base,
    started,
    aborts: 0,
    createUpload: async () => {
      let fail = (reason: Error): void => void reason
      const done = new Promise<void>((_resolve, reject) => {
        fail = reject
      })

      void done.catch(() => undefined)

      return {
        resumable: false,
        fingerprint: '',
        // The start is announced from the first pull of this iterable, which the queue reaches only after it has registered the handle. Announcing it from `createUpload` would let the test cancel a reference the queue has not recorded yet: a race in the test, not in the queue.
        progress: (async function* () {
          announceStart()
          await done.catch(() => undefined)
        })(),
        done,
        abort: async () => {
          transfer.aborts += 1
          fail(new Error('upload aborted'))
        },
      }
    },
  }

  return transfer
}

const setupWith = (
  makeUploads: (files: Map<string, Uint8Array>) => TFakeTransfer,
  budget?: number,
) => {
  const store = freshStore(budget)
  const { fs, files } = makeFileStore({ 'pick://a': PNG })
  const transfer = makeUploads(files)
  let counter = 0
  const queue = createAttachmentQueue({
    store,
    config: budget === undefined ? CONFIG : { ...CONFIG, attachmentAttempts: budget },
    fileStore: fs,
    transfer,
    apply: writeRowsOf(store),
    now: () => 'T',
    uuid: () => `up-${++counter}`,
  })

  return { store, files, transfer, queue }
}

describe('attachment budget and controls', () => {
  test('six failures end the reference for good, and retry hands it back', async () => {
    const { store, queue } = setupWith(makeFailingTransfer)
    const ref = await enqueueApplied(store, queue)

    // Five drives spend the budget: each one claims, fails, and charges an attempt.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await queue.drive()
    }
    const spent = await store.getAttachment(ref)

    expect(spent?.attempts).toBe(5)
    expect(spent?.state).toBe('failed')
    expect(spent?.permanent).toBe(false)

    // The sixth claim is the one the budget refuses: attempts stay at DEFAULT_ATTACHMENT_ATTEMPTS and the row lands permanent.
    await queue.drive()
    const stopped = await store.getAttachment(ref)

    expect(stopped?.permanent).toBe(true)
    expect(stopped?.state).toBe('failed')
    expect(stopped?.attempts).toBe(5)
    expect(await queue.getStatus(ref)).toMatchObject({
      state: EAttachmentState.failed,
      permanent: true,
      attempts: 5,
    })

    // A permanent row is no longer a candidate, so a later drive costs nothing.
    expect(await store.pendingAttachments('upload')).toEqual([])
    await queue.drive()
    expect((await store.getAttachment(ref))?.attempts).toBe(5)

    await queue.retry(ref)
    const forgiven = await store.getAttachment(ref)

    expect(forgiven?.state).toBe('queued')
    expect(forgiven?.permanent).toBe(false)
    expect(forgiven?.attempts).toBe(0)
    expect((await store.pendingAttachments('upload')).map((entry) => entry.ref)).toEqual([ref])
  })

  test('watchers hear the claim that stops a reference for a spent budget', async () => {
    const { store, transfer, queue } = setupWith(makeFailingTransfer, 2)
    const upload = await enqueueApplied(store, queue)
    const download = 'owner-2/p9/up-9.png'

    transfer.meta.set(download, { sha256: sha256Hex(PNG.bytes) })
    await enqueuePeerDownload(store, { ref: download })

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await queue.drive()
      await queue.resolveDownload(download)
    }
    const heard: Array<{ ref: string; status: TAttachmentStatus }> = []

    for (const ref of [upload, download]) {
      queue.watch(ref, (status) => heard.push({ ref, status }))
    }
    // The claims the budget refuses: no transfer runs, so the refusal is the only news.
    await queue.drive()
    await queue.resolveDownload(download)

    for (let turn = 0; turn < 50 && heard.length < 2; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    const stopped = { state: EAttachmentState.failed, permanent: true, attempts: 2 }

    expect(heard).toEqual([
      { ref: upload, status: expect.objectContaining(stopped) },
      { ref: download, status: expect.objectContaining(stopped) },
    ])
  })

  test('a download 404 keeps the row retryable and still spends the budget', async () => {
    const { store, transfer, queue } = setupWith(makeTransfer, 2)
    const ref = 'owner-2/p9/up-9.png'

    transfer.meta.set(ref, { sha256: sha256Hex(PNG.bytes) })
    await enqueuePeerDownload(store)

    expect(await queue.resolveDownload(ref)).toBeNull()
    expect(await store.getAttachment(ref)).toMatchObject({ state: EAttachmentState.queued, attempts: 1 })
    expect(await queue.resolveDownload(ref)).toBeNull()
    expect(await store.getAttachment(ref)).toMatchObject({ state: EAttachmentState.queued, attempts: 2 })

    // The budget is spent, so the next claim stops the row; it does not refetch.
    expect(await queue.resolveDownload(ref)).toBeNull()
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.failed,
      permanent: true,
      attempts: 2,
    })
  })

  test('cancel aborts the in-flight handle and leaves the row retryable', async () => {
    const { store, transfer, queue } = setupWith(makeAbortableTransfer)
    const ref = await enqueueApplied(store, queue)

    const driving = queue.drive()

    await (transfer as TAbortableTransfer).started
    await queue.cancel(ref)
    await driving

    expect((transfer as TAbortableTransfer).aborts).toBe(1)
    const cancelled = await store.getAttachment(ref)

    expect(cancelled?.state).toBe('failed')
    expect(cancelled?.permanent).toBe(false)
    // Cancelling says "not now": it must not spend an attempt of the budget.
    expect(cancelled?.attempts).toBe(0)
    expect((await store.pendingAttachments('upload')).map((entry) => entry.ref)).toEqual([ref])
  })

  test('cancel on a reference with no transfer running still marks the row', async () => {
    const { store, transfer, queue } = setupWith(makeAbortableTransfer)
    const ref = await enqueueApplied(store, queue)

    await queue.cancel(ref)

    expect((transfer as TAbortableTransfer).aborts).toBe(0)
    expect((await store.getAttachment(ref))?.state).toBe('failed')
  })

  test('remove forgets the row and deletes its sandbox bytes', async () => {
    const { store, files, queue } = setupWith(makeTransfer)
    const ref = await enqueueApplied(store, queue)
    const sandboxPath = (await store.getAttachment(ref))?.localPath

    expect(sandboxPath).toBe(`sandbox/${sha256Hex(PNG.bytes)}`)
    expect(files.has(sandboxPath!)).toBe(true)

    await queue.remove(ref)

    expect(await store.getAttachment(ref)).toBeNull()
    expect(await queue.getStatus(ref)).toBeNull()
    expect(files.has(sandboxPath!)).toBe(false)
  })

  test('remove keeps sandbox bytes another live row still shares', async () => {
    const { store, files, queue } = setupWith(makeTransfer)
    const ref = await enqueueApplied(store, queue)
    const sandboxPath = (await store.getAttachment(ref))!.localPath!

    store.putRow('todos', PK_2, { user_id: OWNER })
    const twin = await importPicked(queue, PK_2)

    expect(twin.ref).not.toBe(ref)

    await queue.remove(ref)

    expect(await store.getAttachment(ref)).toBeNull()
    expect(files.has(sandboxPath)).toBe(true)
  })

  test('remove on a reference no row carries is a no-op', async () => {
    const { queue } = setupWith(makeTransfer)

    await queue.remove('owner-1/p1/never-enqueued.png')
    expect(await queue.getStatus('owner-1/p1/never-enqueued.png')).toBeNull()
  })
})

// MARK: - Session refusals and the confirm table

/**
 * A 401 refuses the session, not the object: the next session can succeed
 * where this one could not, so the claim goes back to `queued` without
 * charging an attempt, on uploads and downloads alike.
 */
const makeRefusingTransfer = (status: number) => (files: Map<string, Uint8Array>): TFakeTransfer => {
  const base = makeTransfer(files)
  const refusal = (): Error => Object.assign(new Error(`refused with ${status}`), { status })

  return {
    ...base,
    createUpload: async () => ({
      resumable: false,
      fingerprint: '',
      progress: (async function* () {
        // Nothing moves: the host refuses before the first byte.
      })(),
      done: Promise.reject(refusal()).catch((error: unknown) => {
        throw error
      }),
      abort: async () => undefined,
    }),
    metadata: async () => {
      throw refusal()
    },
  }
}

describe('versioned attachment downloads', () => {
  test('reuses the confirmed version and digest after a failed download', async () => {
    const { store, queue, transfer, files } = setupWith(makeTransfer, 2)
    const ref = await enqueuePeerDownload(store)
    const confirmed = { sha256: sha256Hex(PNG.bytes), versionId: 'archived' }
    const requests: Parameters<ITransfer['download']>[2][] = []

    transfer.metadata = async () => confirmed
    transfer.download = async (_, path, options) => {
      requests.push(options)

      if (requests.length === 1) throw new Error('connection closed')
      files.set(path, PNG.bytes)
    }
    expect(await queue.resolveDownload(ref)).toBeNull()
    expect(await queue.resolveDownload(ref)).toBe('mem://downloads/' + confirmed.sha256)
    expect(requests).toEqual([confirmed, confirmed])
  })

  test('never repairs a partial version receipt with a cached digest', async () => {
    for (const receipt of [{ sha256: '', versionId: 'archived' }, { sha256: sha256Hex(PNG.bytes), versionId: ' ' }]) {
      const { store, queue, transfer, files } = setupWith(makeTransfer, 1)
      const ref = await enqueuePeerDownload(store)

      await store.updateAttachment(ref, { sha256: sha256Hex(PNG.bytes) }, 'T')
      transfer.objects.set('todos/' + ref, PNG.bytes)
      transfer.metadata = async () => receipt
      expect(await queue.resolveDownload(ref)).toBeNull()
      expect(files.size).toBe(0)
      expect((await store.getAttachment(ref))?.errorCode).toBe(EEngineErrorCode.ATTACHMENT_UNVERIFIED)
    }
  })
})

describe('attachment integrity after a local file changes', () => {
  for (const damage of ['missing', 'changed'] as const) {
    test(`a ${damage} pending file stays local without spending a transfer attempt`, async () => {
      const { store, queue, files, transfer } = setupWith(makeTransfer, 1)
      const ref = await enqueueApplied(store, queue)
      const path = `sandbox/${sha256Hex(PNG.bytes)}`

      if (damage === 'missing') files.delete(path)
      else files.set(path, new Uint8Array([1, 2, 3, 4, 6]))

      await queue.drive()
      await queue.drive()
      expect(transfer.objects.size).toBe(0)
      expect(transfer.meta.size).toBe(0)
      expect(await queue.resolveDownload(ref)).toBeNull()
      expect(await queue.getStatus(ref)).toMatchObject({
        state: EAttachmentState.failed,
        errorCode: damage === 'missing' ? EEngineErrorCode.STORE : EEngineErrorCode.ATTACHMENT_HASH_MISMATCH,
        attempts: 0,
        permanent: false,
        localUri: null,
      })
      expect(await store.getAttachment(ref)).toMatchObject({ localPath: path, direction: 'upload', inFlight: false })

      files.set(path, PNG.bytes)
      await queue.drive()
      expect(transfer.objects.get(`todos/${ref}`)).toEqual(PNG.bytes)
      expect(transfer.meta.get(ref)?.sha256).toBe(sha256Hex(PNG.bytes))
      expect(await queue.getStatus(ref)).toMatchObject({ state: EAttachmentState.synced, localUri: `mem://${path}` })
    })
  }

  test('a damaged confirmed upload gets a fresh download budget and one shared repair', async () => {
    const { store, queue, files, transfer } = setupWith(makeTransfer, 2)
    const ref = await enqueueApplied(store, queue)
    const sha = sha256Hex(PNG.bytes)

    await store.updateAttachment(ref, { attempts: 1 }, 'T')
    await queue.drive()
    files.set(`sandbox/${sha}`, new Uint8Array([1, 2, 3, 4, 6]))
    expect((await queue.getStatus(ref))?.localUri).toBeNull()
    const download = transfer.download
    let runs = 0

    transfer.download = async (target, path, options) => {
      runs += 1

      if (runs === 1) throw new Error('interrupted')

      return download(target, path, options)
    }
    expect(await queue.resolveDownload(ref)).toBeNull()
    expect(await store.getAttachment(ref)).toMatchObject({
      direction: 'download', localPath: null, attempts: 1, permanent: false, state: EAttachmentState.failed,
    })
    expect(await store.pendingAttachments('upload')).toHaveLength(0)
    const results = await Promise.all([queue.resolveDownload(ref), queue.resolveDownload(ref)])

    expect(results).toEqual([`mem://downloads/${sha}`, `mem://downloads/${sha}`])
    expect(files.get(`downloads/${sha}`)).toEqual(PNG.bytes)
    expect(runs).toBe(2)
    expect(await queue.resolveDownload(ref)).toBe(results[0]!)
    expect(runs).toBe(2)
  })

  test('a transfer that returns the wrong bytes cannot bind them as a verified download', async () => {
    const { store, queue, files, transfer } = setupWith(makeTransfer, 1)
    const ref = await enqueuePeerDownload(store)

    transfer.meta.set(ref, { sha256: sha256Hex(PNG.bytes) })
    transfer.download = async (_, path) => {
      files.set(path, new Uint8Array([1, 2, 3, 4, 6]))
    }
    expect(await queue.resolveDownload(ref)).toBeNull()
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.failed,
      localPath: null,
      attempts: 1,
      errorCode: EEngineErrorCode.ATTACHMENT_HASH_MISMATCH,
    })
    expect(await queue.resolveDownload(ref)).toBeNull()
    expect((await queue.getStatus(ref))?.permanent).toBe(true)
  })

  test('an upload that finishes after cancellation cannot confirm bytes or change the retry budget', async () => {
    const { store, queue, transfer } = setupWith(makeTransfer, 1)
    const ref = await enqueueApplied(store, queue)
    const send = transfer.createUpload

    transfer.createUpload = async (path, target, options) => {
      const handle = await send(path, target, options)

      await queue.cancel(ref)

      return handle
    }
    await queue.drive()
    expect(transfer.meta.size).toBe(0)
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.failed, attempts: 0, inFlight: false, permanent: false,
    })
  })

  for (const result of ['success', 'failure'] as const) {
    test(`a late download ${result} leaves the replacement and its vacuum decision alone`, async () => {
      const { store, queue, files, transfer } = setupWith(makeTransfer)
      const ref = await enqueuePeerDownload(store)

      transfer.meta.set(ref, { sha256: sha256Hex(PNG.bytes) })
      transfer.download = async (_, path) => {
        await store.markAttachmentOrphaned(ref, 'T')

        if (result === 'failure') throw new Error('transfer interrupted')
        files.set(path, PNG.bytes)
      }
      expect(await queue.resolveDownload(ref)).toBeNull()
      expect(await store.getAttachment(ref)).toMatchObject({
        state: EAttachmentState.orphaned, attempts: 0, inFlight: false, localPath: null,
      })
    })
  }
})

describe('attachment session refusals and the confirm table', () => {
  test('an upload refused with 401 releases its claim without charging an attempt', async () => {
    const { store, queue } = setupWith(makeRefusingTransfer(401))
    const ref = await enqueueApplied(store, queue)

    await queue.drive()

    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.queued,
      inFlight: false,
      attempts: 0,
      error: null,
      errorCode: null,
    })
  })

  test('a download refused with 401 releases its claim without charging an attempt', async () => {
    const { store, queue } = setupWith(makeRefusingTransfer(401))
    const ref = await enqueuePeerDownload(store)

    expect(await queue.resolveDownload(ref)).toBeNull()
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.queued,
      inFlight: false,
      attempts: 0,
      error: null,
      errorCode: null,
    })
  })

  test('confirm names the table whose row carries the reference', async () => {
    const tables: unknown[] = []
    const { store, queue } = setupWith((files) => {
      const base = makeTransfer(files)

      return {
        ...base,
        confirm: async (target, meta, table) => {
          tables.push(table)
          await base.confirm(target, meta, table)
        },
      }
    })

    await enqueueApplied(store, queue)
    await queue.drive()

    expect(tables).toEqual(['todos'])
  })
})

// MARK: - Failure classification, failure codes, and the vacuum rule

/** An upload whose transfer fails with `failure` before any byte moves. */
const makeUploadFailingWith = (failure: () => unknown) => (files: Map<string, Uint8Array>): TFakeTransfer => {
  const base = makeTransfer(files)

  return {
    ...base,
    createUpload: async () => ({
      resumable: false,
      fingerprint: '',
      progress: (async function* () {
        // Nothing moves: the host answers before the first byte.
      })(),
      done: Promise.reject(failure()).catch((error: unknown) => {
        throw error
      }),
      abort: async () => undefined,
    }),
  }
}

/** A failure carrying the HTTP status the host means. */
const answered = (status: number): Error => Object.assign(new Error(`answered ${status}`), { status })

/** A transfer whose download runs the shared signed-URL adapter over bytes that miss the SHA-256 Storage records. */
const makeMismatchingDownload = (files: Map<string, Uint8Array>): TFakeTransfer => ({
  ...makeTransfer(files),
  metadata: async () => ({ sha256: sha256Hex(PNG.bytes) }),
  download: createSignedUrlDownload({
    client: { storage: { from: () => ({ createSignedUrl: async () => ({ data: { signedUrl: 'https://storage.example/signed' }, error: null }) }) } },
    fileStore: {} as unknown as IFileStore,
    fetchBytes: async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(3) }),
  }),
})

/** An own uploaded object, orphaned, whose bytes this device caches. */
const orphanedUpload = async (setupResult: ReturnType<typeof setupWith>): Promise<{ ref: string; sandboxPath: string }> => {
  const { store, queue } = setupResult
  const ref = await enqueueApplied(store, queue)

  await queue.drive()
  await store.markAttachmentOrphaned(ref, 'T')

  return { ref, sandboxPath: `sandbox/${sha256Hex(PNG.bytes)}` }
}

describe('attachment failures and the vacuum rule', () => {
  test('DEFAULT_ATTACHMENT_ATTEMPTS is the budget the Rust engine defaults to', () => {
    const source = readFileSync(new URL('../../../../crates/kizunasync-engine/src/config.rs', import.meta.url), 'utf8')
    const declared = /pub const DEFAULT_ATTACHMENT_ATTEMPTS: i64 = (\d+);/.exec(source)

    expect(declared).not.toBeNull()
    expect(DEFAULT_ATTACHMENT_ATTEMPTS).toBe(Number(declared?.[1]))
  })

  test('an upload refused with a client error ends for good, and 403, 409, 423 and server errors retry', async () => {
    const cases: Array<[number, boolean]> = [
      [400, true], [404, true], [410, true], [413, true], [422, true],
      [403, false], [409, false], [423, false], [500, false], [503, false],
    ]

    for (const [status, permanent] of cases) {
      const { store, queue } = setupWith(makeUploadFailingWith(() => answered(status)))
      const ref = await enqueueApplied(store, queue)

      await queue.drive()

      expect(await store.getAttachment(ref)).toMatchObject({
        state: EAttachmentState.failed,
        inFlight: false,
        attempts: 1,
        permanent,
        errorCode: EEngineErrorCode.TRANSFER,
      })
      expect(await store.pendingAttachments('upload')).toHaveLength(permanent ? 0 : 1)
    }
  })

  test('a download refused with a client error ends for good', async () => {
    const { store, queue } = setupWith(makeRefusingTransfer(400))
    const ref = await enqueuePeerDownload(store)

    expect(await queue.resolveDownload(ref)).toBeNull()
    expect(await queue.getStatus(ref)).toMatchObject({
      state: EAttachmentState.failed,
      permanent: true,
      attempts: 1,
      errorCode: EEngineErrorCode.TRANSFER,
    })
  })

  test('a download whose bytes miss the recorded hash records ATTACHMENT_HASH_MISMATCH and stays retryable', async () => {
    const { store, queue } = setupWith(makeMismatchingDownload)
    const ref = await enqueuePeerDownload(store)

    expect(await queue.resolveDownload(ref)).toBeNull()
    expect(await queue.getStatus(ref)).toMatchObject({
      state: EAttachmentState.failed,
      permanent: false,
      attempts: 1,
      errorCode: EEngineErrorCode.ATTACHMENT_HASH_MISMATCH,
    })
  })

  test('a failure records the catalog code it carries, and TRANSFER for any other', async () => {
    const cases: Array<[() => unknown, string]> = [
      [() => Object.assign(new Error('session gone'), { code: ETransferError.expired }), EEngineErrorCode.ATTACHMENT_UPLOAD_EXPIRED],
      [() => Object.assign(new Error('too slow'), { code: ETransferError.timedOut }), EEngineErrorCode.ATTACHMENT_TRANSFER_TIMEOUT],
      [() => Object.assign(new Error('no session'), { code: 'AUTH_SESSION_TIMEOUT' }), EEngineErrorCode.TRANSFER],
      [() => new Error('connection refused'), EEngineErrorCode.TRANSFER],
    ]

    for (const [failure, errorCode] of cases) {
      const { store, queue } = setupWith(makeUploadFailingWith(failure))
      const ref = await enqueueApplied(store, queue)

      await queue.drive()

      expect(await queue.getStatus(ref)).toMatchObject({ state: EAttachmentState.failed, errorCode })
    }
  })

  test('an upload whose sandbox bytes are gone records STORE', async () => {
    const { store, queue } = setupWith(makeTransfer)
    const ref = `${OWNER}/${PK}/gone.png`

    await enqueuePeerDownload(store, { ref, uploadId: 'gone', pk: PK, owner: OWNER, direction: 'upload' })
    store.putRow('todos', PK, { user_id: OWNER, image_path: ref })

    await queue.drive()

    expect(await queue.getStatus(ref)).toMatchObject({
      state: EAttachmentState.failed,
      error: 'missing sandbox bytes',
      errorCode: EEngineErrorCode.STORE,
    })
  })

  test('vacuum deletes an evicted row\'s bytes, keeps the row, and never calls Storage', async () => {
    const setupResult = setupWith(makeTransfer)
    const { store, files, transfer, queue } = setupResult
    const { ref, sandboxPath } = await orphanedUpload(setupResult)
    let removals = 0

    transfer.remove = async () => {
      removals += 1
    }
    await store.updateAttachment(ref, { state: EAttachmentState.evicted }, 'T')
    await queue.vacuum()

    expect(removals).toBe(0)
    expect(files.has(sandboxPath)).toBe(false)
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.evicted,
      localPath: null,
      sha256: sha256Hex(PNG.bytes),
    })
    await queue.vacuum()
    expect(removals).toBe(0)
  })

  test('a removal refused with 401 or 403 ends as a local eviction after one attempt', async () => {
    for (const status of [401, 403]) {
      const setupResult = setupWith(makeTransfer)
      const { store, files, transfer, queue } = setupResult
      const { ref, sandboxPath } = await orphanedUpload(setupResult)
      let removals = 0

      transfer.remove = async () => {
        removals += 1

        throw answered(status)
      }
      await queue.vacuum()
      await queue.vacuum()

      expect(removals).toBe(1)
      expect(files.has(sandboxPath)).toBe(false)
      expect(await store.getAttachment(ref)).toMatchObject({
        state: EAttachmentState.evicted,
        localPath: null,
        error: null,
        errorCode: null,
      })
    }
  })

  test('a failing removal is retried within the budget, then evicted', async () => {
    const setupResult = setupWith(makeTransfer, 2)
    const { store, files, transfer, queue } = setupResult
    const { ref, sandboxPath } = await orphanedUpload(setupResult)
    let removals = 0

    transfer.remove = async () => {
      removals += 1

      throw answered(503)
    }
    await queue.vacuum()

    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.orphaned,
      attempts: 1,
      error: 'answered 503',
      errorCode: EEngineErrorCode.TRANSFER,
    })
    expect(files.has(sandboxPath)).toBe(true)

    await queue.vacuum()

    expect(removals).toBe(2)
    expect(files.has(sandboxPath)).toBe(false)
    expect(await store.getAttachment(ref)).toMatchObject({ state: EAttachmentState.evicted, localPath: null })
  })
})

// MARK: - Session scope and atomic repair

type TSessionGate = {
  generation: symbol | null
  online: boolean
  softBlocked: boolean
}

const queueOver = (
  store: ITestAttachmentStore,
  transfer: TFakeTransfer,
  fs: IFileStore,
  gate?: {
    replica?: string
    storageGeneration?: () => symbol | null
    canTransfer?: (operation: 'metadata' | 'bytes' | 'confirm' | 'remove' | 'read') => Promise<boolean>
  },
): IAttachmentQueue =>
  createAttachmentQueue({
    store,
    config: CONFIG,
    fileStore: fs,
    transfer,
    apply: writeRowsOf(store),
    now: () => 'T',
    uuid: () => 'up-test',
    replica: gate?.replica,
    storageGeneration: gate?.storageGeneration,
    canTransfer: gate?.canTransfer,
  })

const trackSession = (store: ITestAttachmentStore, transfer: TFakeTransfer, fs: IFileStore) => {
  const session: TSessionGate = { generation: Symbol(), online: true, softBlocked: false }
  const queue = queueOver(store, transfer, fs, {
    storageGeneration: () => session.generation,
    canTransfer: async (operation) => {
      if (session.generation === null || session.softBlocked) return false

      if (operation === 'read') return true

      return session.online
    },
  })

  return { session, queue }
}

const seedQueuedDownload = async (
  store: ITestAttachmentStore,
  transfer: TFakeTransfer,
  ref: string,
): Promise<string> => {
  const sha = sha256Hex(PNG.bytes)

  transfer.objects.set(`todos/${ref}`, PNG.bytes)
  transfer.meta.set(ref, { sha256: sha })
  await enqueuePeerDownload(store, { ref, sha256: sha, localPath: 'sandbox/missing' })

  return sha
}

const seedSyncedMissing = async (
  store: ITestAttachmentStore,
  transfer: TFakeTransfer,
  ref: string,
): Promise<string> => {
  const sha = sha256Hex(PNG.bytes)

  transfer.objects.set(`todos/${ref}`, PNG.bytes)
  transfer.meta.set(ref, { sha256: sha })
  await enqueuePeerDownload(store, {
    ref,
    uploadId: 'up-synced',
    pk: PK,
    owner: OWNER,
    sha256: sha,
    localPath: `sandbox/${sha}`,
    direction: 'upload',
    state: EAttachmentState.synced,
  })
  await store.updateAttachment(
    ref,
    {
      attempts: 4,
      progress: 40,
      fingerprint: 'tus-old',
      error: 'old',
      errorCode: EEngineErrorCode.TRANSFER,
    },
    'T',
  )

  return sha
}

describe('attachment downloads stay inside the storage session', () => {
  test('one session shares a pending download, and the next session does not receive its URI', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const { session, queue } = trackSession(store, transfer, fs)
    const ref = 'owner-2/p9/up-9.png'
    const sha = await seedQueuedDownload(store, transfer, ref)
    const uri = `mem://downloads/${sha}`
    const held = holdDownloads(transfer)
    const first = queue.resolveDownload(ref)
    const shared = queue.resolveDownload(ref)

    await held.entered
    expect(held.downloads()).toBe(1)
    session.generation = Symbol()
    const during = queue.resolveDownload(ref)

    held.release()
    expect(await first).toBeNull()
    expect(await shared).toBeNull()
    expect(await during).toBeNull()
    expect(files.has(`downloads/${sha}`)).toBe(false)
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.queued,
      inFlight: false,
      attempts: 0,
      localPath: 'sandbox/missing',
    })
    expect(await queue.resolveDownload(ref)).toBe(uri)
    expect(held.downloads()).toBe(2)
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.synced,
      localPath: `downloads/${sha}`,
      attempts: 0,
      inFlight: false,
    })
  })

  test('signing out drops the open download without charging, and the next sign-in can fetch', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const { session, queue } = trackSession(store, transfer, fs)
    const ref = 'owner-2/p9/up-9.png'
    const sha = await seedQueuedDownload(store, transfer, ref)
    const held = holdDownloads(transfer)
    const first = queue.resolveDownload(ref)

    await held.entered
    session.generation = null
    const during = queue.resolveDownload(ref)

    held.release()
    expect(await first).toBeNull()
    expect(await during).toBeNull()
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.queued,
      inFlight: false,
      attempts: 0,
    })
    expect(await queue.resolveDownload(ref)).toBeNull()
    expect(held.downloads()).toBe(1)
    session.generation = Symbol()
    expect(await queue.resolveDownload(ref)).toBe(`mem://downloads/${sha}`)
    expect(held.downloads()).toBe(2)
    expect(await store.getAttachment(ref)).toMatchObject({ attempts: 0, state: EAttachmentState.synced })
  })

  test('legacy browser uploads remain available to a different replica during repair', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const queue = queueOver(store, transfer, fs, { replica: 'browser' })
    const ref = 'owner-2/p9/cached.png'
    const sha = await seedQueuedDownload(store, transfer, ref)
    const path = 'content/' + sha

    files.set(path, PNG.bytes)
    await store.updateAttachment(ref, { state: EAttachmentState.synced, direction: 'upload', localPath: path }, 'T')
    const exists = fs.exists

    fs.exists = async (file) => file !== path && exists(file)
    expect(await queue.resolveDownload(ref)).not.toBeNull()
    expect(files.get(path)).toEqual(PNG.bytes)
  })

  test('cleanup waits for a picked file to acquire its attachment row', async () => {
    const { store, queue, files } = setupWith(makeTransfer)
    const put = store.enqueueAttachment
    const entered = deferred()
    const release = deferred()
    const path = 'sandbox/' + sha256Hex(PNG.bytes)

    store.enqueueAttachment = async (entry) => {
      entered.resolve()
      await release.promise
      await put(entry)
    }
    const pending = enqueueApplied(store, queue)

    await entered.promise
    const cleanup = queue.clearLocal([path])

    await new Promise((resolve) => setTimeout(resolve, 0))
    release.resolve()
    await Promise.all([pending, cleanup])
    expect(files.has(path)).toBe(true)
  })

  test('a reset in another tab waits for the import before it wipes the last reference', async () => {
    const { store, fs, files, transfer } = freshPorts({ 'pick://a': PNG })
    const first = queueOver(store, transfer, fs, { replica: 'shared' })
    const second = queueOver(store, transfer, fs, { replica: 'shared' })
    const put = store.enqueueAttachment
    const entered = deferred()
    const release = deferred()

    store.enqueueAttachment = async (entry) => {
      entered.resolve()
      await release.promise
      await put(entry)
    }
    const importing = enqueueApplied(store, second)

    await entered.promise
    let wiped = false
    const resetting = first.fenceImports(async () => {
      wiped = true
      const entries = await store.pendingAttachments('upload')

      for (const entry of entries) await store.removeAttachment(entry.ref)
      store.deleteRow('todos', PK)

      return entries.flatMap((entry) => entry.localPath ?? [])
    }).then(first.clearLocal)

    await new Promise((resolve) => setTimeout(resolve, 0))
    const premature = wiped

    release.resolve()
    const [ref] = await Promise.all([importing, resetting])

    expect(premature).toBe(false)
    expect(await first.getStatus(ref)).toBeNull()
    expect(await first.resolveDownload(ref)).toBeNull()
    expect(await store.getRow('todos', PK)).toBeNull()
    expect(files.size).toBe(0)
  })

  test('a sandbox outage leaves a durable eviction to retry without blocking the queue', async () => {
    const { store, fs, files, queue } = setup({ 'pick://a': PNG })
    const ref = await enqueueApplied(store, queue)
    const path = 'sandbox/' + sha256Hex(PNG.bytes)
    const original = { delete: fs.delete, exists: fs.exists }
    const refused = async (): Promise<never> => { throw new Error('unavailable') }

    await store.updateAttachment(ref, { state: EAttachmentState.evicted }, 'T')
    fs.delete = refused
    fs.exists = refused
    await queue.vacuum()
    await queue.vacuum()
    expect((await store.getAttachment(ref))?.localPath).toBe(path)
    Object.assign(fs, original)
    await queue.vacuum()
    expect(files.has(path)).toBe(false)
    expect((await store.getAttachment(ref))?.localPath).toBeNull()
  })

  test('an acknowledged download releases the old file even when sign-out suppresses its URI', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const { queue, session } = trackSession(store, transfer, fs)
    const ref = 'owner-2/p9/late.png'
    const update = store.updateAttachment

    await seedQueuedDownload(store, transfer, ref)
    files.set('sandbox/missing', new Uint8Array([0]))
    store.updateAttachment = async (...args) => {
      await update(...args)

      if (args[1].state === EAttachmentState.synced) session.generation = null
    }
    expect(await queue.resolveDownload(ref)).toBeNull()
    expect(files.has('sandbox/missing')).toBe(false)
    await queue.clearLocal([await store.removeAttachment(ref) ?? 'missing'])
    expect(files.size).toBe(0)
  })

  test('reset before a delayed publication releases the unclaimed scoped file', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const queue = queueOver(store, transfer, fs, { replica: 'follower' })
    const ref = 'owner-2/p9/reset.png'
    const update = store.updateAttachment

    await seedQueuedDownload(store, transfer, ref)
    store.updateAttachment = async (...args) => {
      if (args[1].state === EAttachmentState.synced) await store.removeAttachment(ref)
      await update(...args)
    }
    expect(await queue.resolveDownload(ref)).toBeNull()
    expect(await store.getAttachment(ref)).toBeNull()
    expect(files.size).toBe(0)
  })

  test('an old-path count failure does not hide a verified replacement and vacuum retries it', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const queue = queueOver(store, transfer, fs)
    const ref = 'owner-2/p9/new.png'
    const sha = await seedQueuedDownload(store, transfer, ref)
    const count = store.countLiveAttachmentsAtLocalPath

    files.set('sandbox/missing', new Uint8Array([0]))
    store.countLiveAttachmentsAtLocalPath = async () => {
      store.countLiveAttachmentsAtLocalPath = count

      throw new Error('count interrupted')
    }
    expect(await queue.resolveDownload(ref)).toBe('mem://downloads/' + sha)
    expect(files.has('sandbox/missing')).toBe(true)
    await queue.vacuum()
    expect(files.has('sandbox/missing')).toBe(false)
    expect(files.has('downloads/' + sha)).toBe(true)
  })

  test('a revived orphan keeps the new job but releases the detached path', async () => {
    const setupResult = setupWith(makeTransfer)
    const { store, queue, transfer, files } = setupResult
    const { ref, sandboxPath } = await orphanedUpload(setupResult)

    transfer.remove = async () => {
      await store.updateAttachment(ref, { state: EAttachmentState.queued, localPath: null, direction: 'download' }, 'T')

      throw answered(403)
    }
    await queue.vacuum()
    expect((await store.getAttachment(ref))?.state).toBe(EAttachmentState.queued)
    expect(files.has(sandboxPath)).toBe(false)
  })

  test('a queued download retains its old shared path for offline replicas after replacement', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const queue = queueOver(store, transfer, fs, { replica: 'browser' })
    const ref = 'owner-2/p9/cached.png'
    const sha = await seedQueuedDownload(store, transfer, ref)
    const path = 'downloads/' + sha
    const exists = fs.exists

    files.set(path, PNG.bytes)
    await store.updateAttachment(ref, { localPath: path }, 'T')
    fs.exists = async (file) => file !== path && exists(file)
    expect(await queue.resolveDownload(ref)).not.toBeNull()
    await queue.remove(ref)
    await queue.clearLocal([path])
    expect(files.has(path)).toBe(true)
  })

  test('a failed cleanup still visits later paths and retries the failure on the next reset', async () => {
    const store = freshStore()
    const { fs, files } = makeFileStore({})
    const queue = queueOver(store, makeTransfer(files), fs)
    const count = store.countLiveAttachmentsAtLocalPath

    files.set('first', PNG.bytes)
    files.set('second', PNG.bytes)
    store.countLiveAttachmentsAtLocalPath = async () => {
      store.countLiveAttachmentsAtLocalPath = count

      throw new Error('count interrupted')
    }
    await expect(queue.clearLocal(['first', 'second'])).rejects.toThrow('count interrupted')
    expect(files.has('second')).toBe(false)
    await queue.clearLocal([])
    expect(files.has('first')).toBe(false)
  })

  test('a failed repair releases its detached cache even when signing fails', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const { queue } = trackSession(store, transfer, fs)
    const ref = 'owner-2/p9/cached.png'
    const sha = await seedQueuedDownload(store, transfer, ref)
    const path = 'downloads/' + sha

    expect(await queue.resolveDownload(ref)).toBe('mem://' + path)
    const exists = fs.exists

    fs.exists = async () => {
      fs.exists = exists

      return false
    }
    transfer.download = async () => { throw new Error('signing failed') }
    expect(await queue.resolveDownload(ref)).toBeNull()
    expect(files.has(path)).toBe(false)
  })

  test('reset includes a deletion waiting on a publisher in another queue', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const first = trackSession(store, transfer, fs)
    const second = trackSession(store, transfer, fs)
    const cached = 'owner-2/p9/cached.png'
    const ref = 'owner-2/p9/downloading.png'
    const sha = await seedQueuedDownload(store, transfer, cached)
    const path = 'downloads/' + sha
    const signing = deferred()
    const release = deferred()

    await seedQueuedDownload(store, transfer, ref)
    await first.queue.resolveDownload(cached)
    transfer.download = async () => {
      signing.resolve()
      await release.promise

      throw new Error('signing failed')
    }
    const active = second.queue.resolveDownload(ref)

    await signing.promise
    const removal = first.queue.remove(cached)

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(await store.getAttachment(cached)).toBeNull()
    await store.removeAttachment(ref)
    const wipe = first.queue.clearLocal([]).then(() => files.has(path))

    await new Promise((resolve) => setTimeout(resolve, 0))
    release.resolve()
    expect(await wipe).toBe(false)
    await Promise.all([active, removal])
  })

  test('vacuum preserves a peer reference revived while its file was busy', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const { queue } = trackSession(store, transfer, fs)
    const cached = 'owner-2/p9/cached.png'
    const ref = 'owner-2/p9/downloading.png'
    const entered = deferred()
    const release = deferred()

    await seedQueuedDownload(store, transfer, cached)
    await seedQueuedDownload(store, transfer, ref)
    await queue.resolveDownload(cached)
    await store.updateAttachment(cached, { state: EAttachmentState.evicted }, 'T')
    const download = transfer.download.bind(transfer)

    transfer.download = async (...args) => {
      entered.resolve()
      await release.promise

      return download(...args)
    }
    const active = queue.resolveDownload(ref)

    await entered.promise
    const vacuum = queue.vacuum()

    await new Promise((resolve) => setTimeout(resolve, 0))
    await store.updateAttachment(cached, { state: EAttachmentState.queued, localPath: null }, 'T')
    release.resolve()
    await Promise.all([active, vacuum])
    expect((await store.getAttachment(cached))?.state).toBe(EAttachmentState.queued)
    expect(await queue.resolveDownload(cached)).not.toBeNull()
  })

  test('separate browser replicas have independent files even for the same digest', async () => {
    const { fs, files } = makeFileStore({})
    const transfer = makeTransfer(files)
    const one = freshStore()
    const two = freshStore()
    const ref = 'owner-2/p9/same.png'
    const first = queueOver(one, transfer, fs, { replica: 'first' })
    const second = queueOver(two, transfer, fs, { replica: 'second' })

    await seedQueuedDownload(one, transfer, ref)
    await seedQueuedDownload(two, transfer, ref)
    const a = await first.resolveDownload(ref)
    const b = await second.resolveDownload(ref)

    expect(a).not.toBeNull()
    expect(b).not.toBeNull()
    expect(a).not.toEqual(b)
    await first.remove(ref)
    expect((await second.getStatus(ref))?.localUri).toBe(b)
  })

  test('reset waits for the outstanding publisher before acknowledging the last shared file', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const { queue, session } = trackSession(store, transfer, fs)
    const cached = 'owner-2/p9/cached.png'
    const ref = 'owner-2/p9/active.png'
    const sha = await seedQueuedDownload(store, transfer, cached)
    const path = 'downloads/' + sha

    await seedQueuedDownload(store, transfer, ref)
    expect(await queue.resolveDownload(cached)).toBe('mem://' + path)
    const signing = deferred()
    const release = deferred()

    transfer.download = async () => {
      signing.resolve()
      await release.promise

      throw new Error('signed out')
    }
    const active = queue.resolveDownload(ref)

    await signing.promise
    session.generation = null
    await store.removeAttachment(cached)
    await store.removeAttachment(ref)
    const wipe = queue.clearLocal([path]).then(() => files.has(path))

    await new Promise((resolve) => setTimeout(resolve, 0))
    release.resolve()
    expect(await wipe).toBe(false)
    expect(await active).toBeNull()
  })

  test('cancelling during metadata in one queue keeps another queue’s verified bytes', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const first = trackSession(store, transfer, fs)
    const second = trackSession(store, transfer, fs)
    const ref = 'owner-2/p9/download.png'
    const other = 'owner-2/p9/cancelled.png'
    const sha = await seedQueuedDownload(store, transfer, ref)
    const path = 'downloads/' + sha

    await seedQueuedDownload(store, transfer, other)
    const verified = deferred()
    const release = deferred()
    const hash = fs.sha256.bind(fs)
    const metadata = transfer.metadata.bind(transfer)

    fs.sha256 = async (location) => {
      const result = await hash(location)

      verified.resolve()
      await release.promise

      return result
    }
    transfer.metadata = async (target) => {
      if (target.path === other) await second.queue.cancel(other)

      return metadata(target)
    }
    const active = first.queue.resolveDownload(ref)

    await verified.promise
    expect(await second.queue.resolveDownload(other)).toBeNull()
    release.resolve()
    expect(await active).toBe('mem://' + path)
    expect(files.has(path)).toBe(true)
  })

  test('a failed download cannot erase another publisher of the same digest', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const { queue } = trackSession(store, transfer, fs)
    const ref = 'owner-2/p9/up-9.png'
    const other = 'owner-2/p9/other.png'
    const sha = await seedQueuedDownload(store, transfer, ref)
    const path = 'downloads/' + sha

    await seedQueuedDownload(store, transfer, other)
    const verified = deferred()
    const release = deferred()
    const hash = fs.sha256.bind(fs)
    const original = transfer.download.bind(transfer)

    fs.sha256 = async (location) => {
      const result = await hash(location)

      verified.resolve()
      await release.promise

      return result
    }
    transfer.download = async (target, location, options) => {
      if (target.path === other) throw new Error('signing rejected')

      return original(target, location, options)
    }
    const first = queue.resolveDownload(ref)

    await verified.promise
    expect(await queue.resolveDownload(other)).toBeNull()
    release.resolve()
    expect(await first).toBe('mem://' + path)
    expect(files.has(path)).toBe(true)
    expect((await queue.getStatus(ref))?.localUri).toBe('mem://' + path)
  })

  test('discarding a signed-out download preserves bytes shared with another row', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const { session, queue } = trackSession(store, transfer, fs)
    const ref = 'owner-2/p9/up-9.png'
    const sha = await seedQueuedDownload(store, transfer, ref)
    const path = `downloads/${sha}`
    const other = 'owner-2/p9/shared.png'

    await seedQueuedDownload(store, transfer, other)
    await store.updateAttachment(other, { localPath: path, state: EAttachmentState.synced }, 'T')
    const original = transfer.download.bind(transfer)

    transfer.download = async (...args) => {
      await original(...args)
      session.generation = null
    }
    expect(await queue.resolveDownload(ref)).toBeNull()
    expect(files.has(path)).toBe(true)
  })

  test('a settled download does not erase the next session pending resolution', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const { session, queue } = trackSession(store, transfer, fs)
    const ref = 'owner-2/p9/up-9.png'
    const sha = await seedQueuedDownload(store, transfer, ref)
    const uri = `mem://downloads/${sha}`
    const held = holdDownloads(transfer)
    const read = store.getAttachment
    const readEntered = deferred()
    const releaseRead = deferred()
    let blockRead = false

    store.getAttachment = async (path) => {
      if (blockRead) {
        blockRead = false
        readEntered.resolve()
        await releaseRead.promise
      }

      return read(path)
    }
    const first = queue.resolveDownload(ref)

    await held.entered
    session.generation = Symbol()
    blockRead = true
    const second = queue.resolveDownload(ref)

    await readEntered.promise
    held.release()
    expect(await first).toBeNull()
    const third = queue.resolveDownload(ref)

    expect(third).toBe(second)
    releaseRead.resolve()
    expect(await second).toBe(uri)
    expect(await third).toBe(uri)
    expect(held.downloads()).toBe(2)
    expect(await store.getAttachment(ref)).toMatchObject({ attempts: 0, state: EAttachmentState.synced })
  })

  test('the same session reads a cached file while offline, and another session does not', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const { session, queue } = trackSession(store, transfer, fs)
    const ref = 'owner-2/p9/up-9.png'
    const sha = sha256Hex(PNG.bytes)
    let downloads = 0

    files.set(`sandbox/${sha}`, PNG.bytes)
    transfer.download = async () => {
      downloads += 1
    }
    await enqueuePeerDownload(store, { sha256: sha, localPath: `sandbox/${sha}`, state: EAttachmentState.synced })
    session.online = false
    expect(await queue.resolveDownload(ref)).toBe(`mem://sandbox/${sha}`)
    expect(downloads).toBe(0)
    session.generation = Symbol()
    session.softBlocked = true
    expect(await queue.resolveDownload(ref)).toBeNull()
    session.softBlocked = false
    session.generation = null
    expect(await queue.resolveDownload(ref)).toBeNull()
    expect(downloads).toBe(0)
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.synced,
      localPath: `sandbox/${sha}`,
      attempts: 0,
    })
  })

  test('a download that finishes after the row is replaced does not charge the replacement', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const { queue } = trackSession(store, transfer, fs)
    const ref = 'owner-2/p9/up-9.png'
    const held = holdDownloads(transfer)

    await seedQueuedDownload(store, transfer, ref)
    const first = queue.resolveDownload(ref)

    await held.entered
    await enqueuePeerDownload(store, { uploadId: 'replaced', createdAt: 'T2' })
    held.release()
    expect(await first).toBeNull()
    expect(await store.getAttachment(ref)).toMatchObject({
      uploadId: 'replaced',
      state: EAttachmentState.queued,
      inFlight: false,
      attempts: 0,
      localPath: null,
    })
  })
})

describe('synced attachment repairs are one claim', () => {
  test('two tabs cannot both win a synced repair', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const ref = `${OWNER}/${PK}/up-synced.png`
    const sha = await seedSyncedMissing(store, transfer, ref)
    const left = queueOver(store, transfer, fs)
    const right = queueOver(store, transfer, fs)
    const originalClaim = store.claimAttachment.bind(store)
    const originalDownload = transfer.download.bind(transfer)
    const bothStarted = deferred()
    const bothFinished = deferred()
    let started = 0
    let finished = 0
    let downloads = 0

    store.claimAttachment = async (reference, state, now, repair) => {
      started += 1

      if (started === 2) bothStarted.resolve()

      if (started === 1) await bothStarted.promise

      try {
        return await originalClaim(reference, state, now, repair)
      } finally {
        finished += 1

        if (finished === 2) bothFinished.resolve()
      }
    }
    transfer.download = async (target, path, options) => {
      await bothFinished.promise
      downloads += 1

      return originalDownload(target, path, options)
    }
    const [first, second] = await Promise.all([left.resolveDownload(ref), right.resolveDownload(ref)])
    const uris = [first, second].filter((value) => value !== null)

    expect(uris).toEqual([`mem://downloads/${sha}`])
    expect(downloads).toBe(1)
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.synced,
      direction: 'download',
      inFlight: false,
      attempts: 0,
      progress: 0,
      fingerprint: null,
      error: null,
      errorCode: null,
      localPath: `downloads/${sha}`,
      uploadId: 'up-synced',
    })
  })

  test('a second tab cannot strand a repair the first tab already claimed', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const ref = `${OWNER}/${PK}/up-synced.png`
    const sha = await seedSyncedMissing(store, transfer, ref)
    const left = queueOver(store, transfer, fs)
    const right = queueOver(store, transfer, fs)
    const held = holdDownloads(transfer)
    const first = left.resolveDownload(ref)

    await held.entered
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.downloading,
      direction: 'download',
      inFlight: true,
      attempts: 0,
      progress: 0,
      fingerprint: null,
      error: null,
      localPath: null,
      uploadId: 'up-synced',
    })
    expect(await right.resolveDownload(ref)).toBeNull()
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.downloading,
      inFlight: true,
      attempts: 0,
    })
    held.release()
    expect(await first).toBe(`mem://downloads/${sha}`)
    expect(held.downloads()).toBe(1)
    expect(await right.resolveDownload(ref)).toBe(`mem://downloads/${sha}`)
    expect(held.downloads()).toBe(1)
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.synced,
      inFlight: false,
      attempts: 0,
      localPath: `downloads/${sha}`,
    })
  })

  test('a failed repair stays retryable, and a stale failure does not strand the other tab', async () => {
    const { store, fs, files, transfer } = freshPorts()
    const ref = `${OWNER}/${PK}/up-synced.png`
    const sha = await seedSyncedMissing(store, transfer, ref)
    const left = queueOver(store, transfer, fs)
    const right = queueOver(store, transfer, fs)
    const original = transfer.download.bind(transfer)
    const entered = deferred()
    const release = deferred()
    let downloads = 0

    transfer.download = async (target, path, options) => {
      downloads += 1
      entered.resolve()
      await release.promise

      if (downloads === 1) throw new Error('interrupted')

      return original(target, path, options)
    }
    const first = left.resolveDownload(ref)

    await entered.promise
    expect(await right.resolveDownload(ref)).toBeNull()
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.downloading,
      inFlight: true,
      attempts: 0,
    })
    release.resolve()
    expect(await first).toBeNull()
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.failed,
      direction: 'download',
      inFlight: false,
      attempts: 1,
      permanent: false,
      localPath: null,
    })
    expect(await right.resolveDownload(ref)).toBe(`mem://downloads/${sha}`)
    expect(downloads).toBe(2)
    expect(await store.getAttachment(ref)).toMatchObject({
      state: EAttachmentState.synced,
      inFlight: false,
      attempts: 1,
      localPath: `downloads/${sha}`,
    })
  })
})

// MARK: - Local bytes against their recorded digest

type TLocalBytesCase = {
  content: Uint8Array
  file: 'no path' | 'no file' | 'present'
  recorded: 'digest' | 'other digest' | 'uppercase digest' | 'short' | 'null'
  flip: boolean
  flipAt: number
}

const localBytesArb: fc.Arbitrary<TLocalBytesCase> = fc.record({
  content: fc.oneof({ weight: 1, arbitrary: fc.constant(new Uint8Array()) }, { weight: 7, arbitrary: fc.uint8Array({ maxLength: 256, size: 'max' }) }),
  file: fc.constantFrom('no path', 'no file', 'present', 'present', 'present'),
  recorded: fc.constantFrom('digest', 'digest', 'other digest', 'uppercase digest', 'short', 'null'),
  flip: fc.boolean(),
  flipAt: fc.nat(),
})

const digestOf = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

const recordedDigest = ({ content, recorded }: TLocalBytesCase): string | null => {
  const digest = digestOf(content)

  switch (recorded) {
    case 'digest':
      return digest
    case 'other digest':
      return digestOf(new Uint8Array([...content, 1]))
    case 'uppercase digest':
      return digest.toUpperCase()
    case 'short':
      return digest.slice(1)
    case 'null':
      return null
  }
}

const isFlipped = ({ content, file, flip }: TLocalBytesCase): boolean => flip && file === 'present' && content.length > 0

/** The code a drive records, or null when the bytes are the recorded ones. */
const refusalOf = (input: TLocalBytesCase): string | null => {
  if (input.file !== 'present') {
    return EEngineErrorCode.STORE
  }
  if (input.recorded !== 'digest' && input.recorded !== 'other digest') {
    return EEngineErrorCode.ATTACHMENT_UNVERIFIED
  }
  return input.recorded === 'other digest' || isFlipped(input) ? EEngineErrorCode.ATTACHMENT_HASH_MISMATCH : null
}

/** One upload entry in `state` whose local file is the case's. */
const placeLocalBytes = async (input: TLocalBytesCase, state: TAttachmentState): Promise<ReturnType<typeof setup> & { ref: string; placed: Uint8Array }> => {
  const ports = setup({})
  const ref = `${OWNER}/${PK}/up-1.bin`
  const placed = new Uint8Array(input.content)

  if (isFlipped(input)) {
    placed[input.flipAt % placed.length]! ^= 0xff
  }
  if (input.file === 'present') {
    ports.files.set('sandbox/local', placed)
  }
  ports.store.putRow('todos', PK, { user_id: OWNER, image_path: ref })
  await ports.store.enqueueAttachment({ ref, uploadId: 'up-1', table: 'todos', pk: PK, column: 'image_path', bucket: 'todos', owner: OWNER, direction: 'upload', state, createdAt: 'T', sha256: recordedDigest(input), localPath: input.file === 'no path' ? null : 'sandbox/local' })

  return { ...ports, ref, placed }
}

describe('attachment local bytes', () => {
  test('local bytes are shown and uploaded only when they match their recorded SHA-256', async () => {
    let flippedRuns = 0
    let emptyRuns = 0

    await fc.assert(
      fc.asyncProperty(localBytesArb, async (input) => {
        const refusal = refusalOf(input)

        flippedRuns += isFlipped(input) ? 1 : 0
        emptyRuns += input.content.length === 0 ? 1 : 0

        const shown = await placeLocalBytes(input, EAttachmentState.synced)

        expect((await shown.queue.getStatus(shown.ref))?.localUri ?? null).toBe(refusal === null ? 'mem://sandbox/local' : null)

        const queued = await placeLocalBytes(input, EAttachmentState.queued)

        await queued.queue.drive()
        const entry = await queued.store.getAttachment(queued.ref)

        expect({ state: entry?.state, errorCode: entry?.errorCode, sent: [...queued.transfer.objects.values()] }).toEqual(
          refusal === null ? { state: EAttachmentState.synced, errorCode: null, sent: [queued.placed] } : { state: EAttachmentState.failed, errorCode: refusal as TEngineErrorCode, sent: [] },
        )
      }),
      { seed: 61001, numRuns: 300 },
    )
    expect(Math.min(flippedRuns, emptyRuns)).toBeGreaterThanOrEqual(10)
  })
})

// MARK: - Store calls in any delivery order

type TUploadPlan = { tokens: number; outcome: 'succeeds' | 'fails' | 'expired' }

type TInterruptedRow = { direction: 'upload' | 'download'; plans: TUploadPlan[] }

type TQueueStep = { kind: 'drive' | 'vacuum' } | { kind: 'resolve'; row: number }

type TScript = { rows: TInterruptedRow[]; steps: TQueueStep[] }

const scriptArb: fc.Arbitrary<TScript> = fc.record({
  rows: fc.array(
    fc.record({
      direction: fc.constantFrom('upload', 'upload', 'download'),
      plans: fc.array(fc.record({ tokens: fc.nat({ max: 3 }), outcome: fc.constantFrom('succeeds', 'fails', 'expired') }), { minLength: 1, maxLength: 3 }),
    }),
    { maxLength: 3 },
  ),
  steps: fc.array(
    fc.oneof(
      { weight: 3, arbitrary: fc.record({ kind: fc.constant('drive' as const) }) },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant('vacuum' as const) }) },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant('resolve' as const), row: fc.nat({ max: 2 }) }) },
    ),
    { minLength: 1, maxLength: 5 },
  ),
})

/** Every call of the port lands only when the scheduler releases it. */
const scheduledStore = (store: ITestAttachmentStore, scheduler: fc.Scheduler): ITestAttachmentStore =>
  new Proxy(store, {
    get: (target, name) => {
      const member = target[name as keyof ITestAttachmentStore] as (...args: unknown[]) => Promise<unknown>

      return (...args: unknown[]) => scheduler.schedule(Promise.resolve(), String(name)).then(() => member(...args))
    },
  })

/** Announces the planned session tokens and then ends as planned, attempt by attempt. */
const plannedTransfer = (files: Map<string, Uint8Array>, plansOf: (path: string) => TUploadPlan[], seen: { announcedThenFailed: number }): TFakeTransfer => {
  const base = makeTransfer(files)
  const attempts = new Map<string, number>()

  return {
    ...base,
    createUpload: async (_localPath, target) => {
      const attempt = attempts.get(target.path) ?? 0
      const plans = plansOf(target.path)
      const plan = plans[attempt % plans.length]!
      const failure = Object.assign(new Error('the upload stopped'), plan.outcome === 'expired' ? { code: ETransferError.expired } : {})
      const done = plan.outcome === 'succeeds' ? Promise.resolve() : Promise.reject(failure)

      attempts.set(target.path, attempt + 1)
      seen.announcedThenFailed += plan.tokens > 0 && plan.outcome !== 'succeeds' ? 1 : 0
      void done.catch(() => undefined)

      return {
        resumable: true,
        fingerprint: '',
        progress: (async function* () {})(),
        done,
        abort: async () => undefined,
        onSessionCreated: (listener) => {
          for (let token = 0; token < plan.tokens; token += 1) {
            listener(`tus://${target.path}/${attempt}-${token}`)
          }
        },
      }
    },
  }
}

const runScript = async (script: TScript, scheduler: fc.Scheduler | null, seen: { announcedThenFailed: number }): Promise<unknown[]> => {
  const { store, fs, files } = freshPorts()
  const refs: string[] = []
  const plans = new Map<string, TUploadPlan[]>()

  for (const [index, row] of script.rows.entries()) {
    const pk = `p${index}`
    const ref = `${OWNER}/${pk}/up-${index}.bin`
    const bytes = new Uint8Array([index, 2, 3])
    const isUpload = row.direction === 'upload'

    refs.push(ref)
    plans.set(ref, row.plans)
    store.putRow('todos', pk, { user_id: OWNER, image_path: ref })
    await store.enqueueAttachment({ ref, uploadId: `up-${index}`, table: 'todos', pk, column: 'image_path', bucket: 'todos', owner: OWNER, direction: row.direction, state: EAttachmentState.queued, createdAt: `T${index}`, sha256: isUpload ? sha256Hex(bytes) : null, localPath: isUpload ? `sandbox/${index}` : null })
    await store.updateAttachment(ref, { inFlight: true, state: isUpload ? EAttachmentState.uploading : EAttachmentState.downloading }, 'T')

    if (isUpload) {
      files.set(`sandbox/${index}`, bytes)
    }
  }
  const transfer = plannedTransfer(files, (path) => plans.get(path)!, seen)

  for (const [index, ref] of refs.entries()) {
    transfer.objects.set(`todos/${ref}`, new Uint8Array([index, 2, 3]))
    transfer.meta.set(ref, { sha256: sha256Hex(new Uint8Array([index, 2, 3])) })
  }
  const queue = createAttachmentQueue({ store: scheduler === null ? store : scheduledStore(store, scheduler), config: CONFIG, fileStore: fs, transfer, apply: writeRowsOf(store), now: () => 'T', uuid: () => 'up' })
  const land = (pending: Promise<unknown>): Promise<unknown> => (scheduler === null ? pending : scheduler.waitFor(pending))

  for (const step of script.steps) {
    if (step.kind === 'resolve') {
      await land(queue.resolveDownload(refs[step.row % Math.max(refs.length, 1)] ?? 'absent'))
    } else {
      await land(step.kind === 'drive' ? queue.drive() : queue.vacuum())
    }
  }
  await (scheduler === null ? new Promise((resolve) => setImmediate(resolve)) : scheduler.waitIdle())

  return Promise.all(
    refs.map(async (ref) => {
      const entry = await store.getAttachment(ref)

      return { state: entry?.state, fingerprint: entry?.fingerprint, attempts: entry?.attempts, errorCode: entry?.errorCode, inFlight: entry?.inFlight }
    }),
  )
}

describe('attachment queue over a reordering bridge', () => {
  test('the final rows do not depend on how the bridge schedules the store calls', async () => {
    const seen = { announcedThenFailed: 0 }
    let interruptedThenDriven = 0

    await fc.assert(
      fc.asyncProperty(fc.scheduler(), scriptArb, async (scheduler, script) => {
        interruptedThenDriven += script.rows.length > 0 && script.steps[0]?.kind === 'drive' ? 1 : 0
        const atOnce = await runScript(script, null, seen)

        expect(await runScript(script, scheduler, { announcedThenFailed: 0 })).toEqual(atOnce)
      }),
      { seed: 61002, numRuns: 300 },
    )
    expect(Math.min(seen.announcedThenFailed, interruptedThenDriven)).toBeGreaterThanOrEqual(10)
  })
})

// MARK: - Asking before a removal

type TAnswer = Awaited<ReturnType<NonNullable<ITransfer['removable']>>>

/** An own uploaded and orphaned object, with a transfer that answers the removability question through `answer`. */
const askedAbout = async (answer: () => Promise<TAnswer>, gate?: Parameters<typeof queueOver>[3]) => {
  const { store, fs, files, transfer } = freshPorts({ 'pick://a': PNG })
  const asked: string[] = []

  transfer.removable = async (target) => {
    asked.push(target.path)

    return answer()
  }
  const queue = queueOver(store, transfer, fs, gate)
  const ref = await enqueueApplied(store, queue)

  await queue.drive()
  await store.markAttachmentOrphaned(ref, 'T')

  return { store, fs, files, transfer, queue, ref, asked }
}

describe('attachment vacuum asks before it removes', () => {
  test('an allowed removal deletes the object and the row', async () => {
    const { store, transfer, queue, ref, asked } = await askedAbout(async () => 'allowed')

    await queue.vacuum()

    expect(asked).toEqual([ref])
    expect(transfer.removed).toEqual([ref])
    expect(await store.getAttachment(ref)).toBeNull()
  })

  test('an object the server keeps, as for a copied reference that was cleared, is evicted without a Storage call', async () => {
    const { store, files, transfer, queue, ref } = await askedAbout(async () => 'kept')

    await queue.vacuum()

    expect(transfer.removed).toEqual([])
    expect(transfer.objects.has(`todos/${ref}`)).toBe(true)
    expect(await store.getAttachment(ref)).toMatchObject({ state: EAttachmentState.evicted, attempts: 0, localPath: null })
    expect(files.size).toBe(0)
  })

  test('an unknown answer leaves every orphan uncounted, is logged once per vacuum, and is asked about again', async () => {
    const { store, fs, transfer } = freshPorts({ 'pick://a': PNG })
    const logged: string[] = []
    let answer: TAnswer = 'unknown'
    let imports = 0

    transfer.removable = async () => answer
    const queue = createAttachmentQueue({
      store,
      config: CONFIG,
      fileStore: fs,
      transfer,
      apply: writeRowsOf(store),
      now: () => 'T',
      uuid: () => `up-${++imports}`,
      logger: { ...silentLogger, info: (message) => logged.push(message) },
    })
    const refs = [await enqueueApplied(store, queue), await enqueueApplied(store, queue)]

    await queue.drive()

    for (const ref of refs) await store.markAttachmentOrphaned(ref, 'T')

    await queue.vacuum()

    expect(logged).toHaveLength(1)
    await queue.vacuum()
    expect(logged).toHaveLength(2)
    expect(transfer.removed).toEqual([])

    for (const ref of refs) {
      expect(await store.getAttachment(ref)).toMatchObject({ state: EAttachmentState.orphaned, attempts: 0, errorCode: null })
    }

    answer = 'allowed'
    await queue.vacuum()

    expect([...transfer.removed].sort()).toEqual([...refs].sort())
  })

  test('a failed question counts an attempt, and a refused one ends in a local eviction', async () => {
    const failing = await askedAbout(async () => {
      throw answered(503)
    })

    await failing.queue.vacuum()

    expect(failing.transfer.removed).toEqual([])
    expect(await failing.store.getAttachment(failing.ref)).toMatchObject({
      state: EAttachmentState.orphaned,
      attempts: 1,
      errorCode: EEngineErrorCode.TRANSFER,
    })
    const refused = await askedAbout(async () => {
      throw answered(403)
    })

    await refused.queue.vacuum()

    expect(refused.transfer.removed).toEqual([])
    expect(await refused.store.getAttachment(refused.ref)).toMatchObject({ state: EAttachmentState.evicted, localPath: null })
  })

  test('a pull that queues the reference again while the question is out stops the removal', async () => {
    let readd = async (): Promise<void> => undefined
    const { store, transfer, queue, ref } = await askedAbout(async () => {
      await readd()

      return 'allowed'
    })

    readd = () => store.updateAttachment(ref, { state: EAttachmentState.queued, direction: 'download' }, 'T')
    await queue.vacuum()

    expect(transfer.removed).toEqual([])
    expect((await store.getAttachment(ref))?.state).toBe(EAttachmentState.queued)
  })

  test('a question refused after the session ended leaves the orphan uncounted', async () => {
    let signedIn = true
    const { store, transfer, queue, ref } = await askedAbout(
      async () => {
        signedIn = false

        throw answered(401)
      },
      { canTransfer: async (operation) => operation !== 'remove' || signedIn },
    )

    await queue.vacuum()

    expect(transfer.removed).toEqual([])
    expect(await store.getAttachment(ref)).toMatchObject({ state: EAttachmentState.orphaned, attempts: 0, errorCode: null })
  })

  test('a kept object whose cached file cannot be deleted counts no failed removal', async () => {
    const { store, fs, transfer, queue, ref } = await askedAbout(async () => 'kept')

    fs.delete = async () => {
      throw new Error('locked')
    }
    await queue.vacuum()

    expect(transfer.removed).toEqual([])
    expect(await store.getAttachment(ref)).toMatchObject({ state: EAttachmentState.orphaned, attempts: 0, errorCode: null })
  })

  test('a session that ends while the question is out stops the removal', async () => {
    let signedIn = true
    const { store, transfer, queue, ref } = await askedAbout(
      async () => {
        signedIn = false

        return 'allowed'
      },
      { canTransfer: async (operation) => operation !== 'remove' || signedIn },
    )

    await queue.vacuum()

    expect(transfer.removed).toEqual([])
    expect((await store.getAttachment(ref))?.state).toBe(EAttachmentState.orphaned)
  })

  test('a removal refused after the session ended leaves the orphan uncounted', async () => {
    let signedIn = true
    const { store, transfer, queue, ref } = await askedAbout(async () => 'allowed', {
      canTransfer: async (operation) => operation !== 'remove' || signedIn,
    })

    transfer.remove = async () => {
      signedIn = false

      throw answered(401)
    }
    await queue.vacuum()

    expect(await store.getAttachment(ref)).toMatchObject({ state: EAttachmentState.orphaned, attempts: 0, errorCode: null })
  })

  test('a question that resolves without an answer removes nothing', async () => {
    const { store, transfer, queue, ref } = await askedAbout(async () => undefined as unknown as TAnswer)

    await queue.vacuum()

    expect(transfer.removed).toEqual([])
    expect(await store.getAttachment(ref)).toMatchObject({ state: EAttachmentState.orphaned, attempts: 0, errorCode: null })
  })
})

// MARK: - Content types

/** A file store that records the content type every URI was asked with. */
const typeRecording = (fs: IFileStore): { fs: IFileStore; types: Array<string | null | undefined> } => {
  const types: Array<string | null | undefined> = []

  return {
    types,
    fs: {
      ...fs,
      toUri: async (path, contentType) => {
        types.push(contentType)

        return fs.toUri(path)
      },
    },
  }
}

describe('attachment URIs carry the content type the row records', () => {
  test('an import and every later resolution of it pass its declared type', async () => {
    const { store, fs, transfer } = freshPorts({ 'pick://a': PNG })
    const recorded = typeRecording(fs)
    const queue = queueOver(store, transfer, recorded.fs)
    const ref = await enqueueApplied(store, queue)

    await queue.resolveDownload(ref)
    await queue.getStatus(ref)

    expect(recorded.types).toEqual(['image/png', 'image/png', 'image/png'])
  })

  test.each([
    ['owner-2/p9/a.png', 'application/pdf', 'application/pdf'],
    ['owner-2/p9/a.png', undefined, 'image/png'],
    ['owner-2/p9/a.JPEG', '', 'image/jpeg'],
    ['owner-2/p9/a.pdf', null, 'application/pdf'],
    ['owner-2/p9/a.bin', undefined, null],
    ['owner-2/p9/a', undefined, null],
    ['owner-2/p9/a.constructor', undefined, null],
  ])('a download of %s whose server type is %p records %p', async (ref, mediaType, expected) => {
    const { store, fs, transfer } = freshPorts()
    const recorded = typeRecording(fs)
    const queue = queueOver(store, transfer, recorded.fs)
    const sha = await seedQueuedDownload(store, transfer, ref)

    transfer.metadata = async () => ({ sha256: sha, ...(mediaType === undefined ? {} : { mediaType }) })
    await queue.resolveDownload(ref)
    await queue.resolveDownload(ref)

    expect((await store.getAttachment(ref))?.contentType).toBe(expected)
    expect(recorded.types).toEqual([expected, expected])
  })
})
