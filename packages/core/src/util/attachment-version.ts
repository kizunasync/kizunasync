import type { ITransfer } from '../ports/transfer'
import { EEngineErrorCode, TEngineError } from '../wire/types'
import { isSha256 } from './sha256'

/** A cached hash for a path cannot fill in a missing hash for one of its versions. */
export function checkedVersionId(metadata: Parameters<ITransfer['download']>[2] | null): string | undefined {
  if (metadata?.versionId === undefined) {
    return undefined
  }
  const { versionId, sha256 } = metadata

  if (typeof versionId !== 'string' || versionId.trim() === '' || !isSha256(sha256)) {
    throw new TEngineError(EEngineErrorCode.ATTACHMENT_UNVERIFIED, 'a versioned download requires its version ID and SHA-256')
  }

  return versionId
}
