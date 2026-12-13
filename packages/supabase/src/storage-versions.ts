import type { SupabaseClient } from '@supabase/supabase-js'
import { EEngineErrorCode, TEngineError, type ITransfer } from '@kizunasync/core'

export interface IAttachmentVersion {
  versionId: string
  createdAt: string
  archivedAt: string | null
  isDeleteMarker: boolean

  /** Whether Storage protected this write when it happened. A retention rule can still expire it. */
  isVersioned: boolean

  size: number | null
}

export interface IAttachmentVersionPage {
  versions: IAttachmentVersion[]
  nextCursor: string | null
}

export interface ISupabaseTransfer extends ITransfer {
  /** One page of versions for a confirmed object. The row still carries the original path. */
  listVersions(
    target: Parameters<ITransfer['metadata']>[0],
    options?: { limit?: number; cursor?: string },
  ): Promise<IAttachmentVersionPage>
}

type TStorageObjects = ReturnType<SupabaseClient['storage']['from']>
type TStoragePage = NonNullable<Awaited<ReturnType<TStorageObjects['listV2']>>['data']>

export function versionQuery(
  target: Parameters<ITransfer['metadata']>[0],
  options: Parameters<ISupabaseTransfer['listVersions']>[1],
) {
  const { limit = 50, cursor } = options ?? {}

  if (target.bucket.trim() === '' || target.path.trim() === '') {
    throw new Error('attachment history requires a bucket and an exact path')
  }

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError('history limit must be an integer between 1 and 100')
  }

  if (cursor !== undefined && cursor.trim() === '') {
    throw new Error('history cursor must not be empty')
  }

  return {
    prefix: target.path, exactMatch: true, with_delimiter: false,
    noncurrentVersions: 'include', deleteMarkers: 'include', limit, cursor,
  } as const
}

function invalidPage(): never {
  throw new TEngineError(EEngineErrorCode.ATTACHMENT_UNVERIFIED, 'Storage returned an incomplete or ambiguous version history')
}

function requiredString(value: string | undefined): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalidPage()
  }

  return value
}

function nextPage(page: TStoragePage, previous?: string): string | null {
  if (!page.hasNext) {
    return null
  }
  const cursor = requiredString(page.nextCursor)

  if (cursor === previous || page.objects.length === 0) {
    invalidPage()
  }

  return cursor
}

function fileSize(item: TStoragePage['objects'][number]): number | null {
  const size = item.is_delete_marker ? null : item.metadata?.size ?? null

  if (size !== null && (!Number.isSafeInteger(size) || size < 0)) {
    invalidPage()
  }

  return size
}

function versionOf(path: string, item: TStoragePage['objects'][number]): IAttachmentVersion {
  if (!item || item.name !== path || (item.key !== undefined && item.key !== path) ||
      typeof item.is_versioned !== 'boolean' || typeof item.is_delete_marker !== 'boolean') {
    invalidPage()
  }

  return {
    versionId: requiredString(item.version),
    createdAt: requiredString(item.created_at),
    archivedAt: item.archived_at === null ? null : requiredString(item.archived_at),
    isDeleteMarker: item.is_delete_marker,
    isVersioned: item.is_versioned,
    size: fileSize(item),
  }
}

/** Older Storage services can ignore filters or omit version fields. Never expose a prefix listing as one object's history. */
export function versionPage(query: ReturnType<typeof versionQuery>, page: TStoragePage): IAttachmentVersionPage {
  if (!page || !Array.isArray(page.objects) || page.objects.length > query.limit ||
      !Array.isArray(page.folders) || page.folders.length !== 0 || typeof page.hasNext !== 'boolean') {
    invalidPage()
  }
  const versions = page.objects.map((item) => versionOf(query.prefix, item))

  if (new Set(versions.map((item) => item.versionId)).size !== versions.length) {
    invalidPage()
  }

  return { versions, nextCursor: nextPage(page, query.cursor) }
}
