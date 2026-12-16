// MARK: - The status Storage means

/** What a Storage refusal says about itself: the status it means and the name of the error. */
type TStorageRefusal = {
  statusCode: unknown
  code: unknown
  error: unknown
}

/** The fields of a refusal body or error object that name what Storage meant. */
function refusalOf(value: object): TStorageRefusal {
  return {
    statusCode: 'statusCode' in value ? value.statusCode : undefined,
    code: 'code' in value ? value.code : undefined,
    error: 'error' in value ? value.error : undefined,
  }
}

/**
 * The status Supabase Storage means by a refusal answered with `status`.
 * Storage answers most refusals with HTTP 400 and names the status in the
 * body's `statusCode`, so a 400 that carries one means that status. The error
 * names `NoSuchKey` and `InvalidJWT` mean 404 and 401 whatever the numbers say.
 */
function meantStatus(status: number, refusal: TStorageRefusal): number {
  const names = [refusal.code, refusal.error]

  if (names.includes('NoSuchKey')) {
    return 404
  }
  if (names.includes('InvalidJWT')) {
    return 401
  }
  const carried = Number(refusal.statusCode)

  return status === 400 && Number.isInteger(carried) && carried >= 400 && carried < 600 ? carried : status
}

/** The status Storage means by a response it refused with `body`. */
export function storageResponseStatus(status: number, body: string): number {
  let refusal: unknown

  try {
    refusal = JSON.parse(body)
  } catch {
    return status
  }
  return typeof refusal === 'object' && refusal !== null ? meantStatus(status, refusalOf(refusal)) : status
}

/**
 * The status Storage means by an error storage-js reports, which keeps the
 * HTTP status in `status`, the body's `statusCode` in `statusCode`, and the
 * error name in `code`. Undefined when the error carries no numeric status.
 */
export function storageErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error) || typeof error.status !== 'number') {
    return undefined
  }
  return meantStatus(error.status, refusalOf(error))
}
