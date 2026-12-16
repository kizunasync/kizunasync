/** Hermes parses the whole bundle before a runtime check can skip the Node loader. */
import type { INapiAddon, INapiLoadFailure } from './napi-loader'

export function loadNapiAddon(): INapiAddon | null {
  return null
}

export function napiLoadFailures(): readonly INapiLoadFailure[] {
  return []
}

export function napiPlatformPackage(): string | null {
  return null
}
