// MARK: - Token subject

/**
 * The `sub` claim of a compact JWS, the claim the engine records as a store's
 * owner: three segments whose middle one is base64url JSON with a non-empty
 * string `sub`. Decoded, never verified: the server verifies the token on every
 * call.
 */
export function readTokenSubject(token: string): string | null {
  const parts = token.split('.')
  const payload = parts[1]

  if (parts.length !== 3 || !payload || !/^[a-zA-Z0-9_-]+=*$/.test(payload)) {
    return null
  }

  try {
    const decoded = globalThis.atob(payload.replaceAll('-', '+').replaceAll('_', '/'))
    const bytes = Uint8Array.from(decoded, (value) => value.charCodeAt(0))
    const claims: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))

    return typeof claims === 'object' && claims !== null && 'sub' in claims &&
      typeof claims.sub === 'string' && claims.sub.length > 0 ? claims.sub : null
  } catch {
    return null
  }
}
