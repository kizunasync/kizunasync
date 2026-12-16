import { describeUniffiLoadFailure, tryLoadUniffiNativeEngine, type TKizunaSyncNativeEngine } from './spec'

type TReactNativeEngineLoadResult = { ok: true; handle: TKizunaSyncNativeEngine } | { ok: false; message: string }

interface IReactNativeStoreLocator {
  readonly databasePath: string
  readonly loadNativeEngine: () => TReactNativeEngineLoadResult
}

/**
 * Point the Rust engine at a database file the bare React Native host already
 * has. Building the locator does not load the Turbo Module; `loadNativeEngine`
 * does, and a blank path is refused first.
 */
export function openReactNativeDriver(databasePath: string): IReactNativeStoreLocator {
  if (databasePath.trim() === '') {
    throw new Error('openReactNativeDriver requires a nonblank native database file path')
  }
  return { databasePath, loadNativeEngine: loadReactNativeEngine }
}

function loadReactNativeEngine(): TReactNativeEngineLoadResult {
  const loaded = tryLoadUniffiNativeEngine()

  if (!loaded.ok) {
    return { ok: false, message: describeUniffiLoadFailure(loaded) }
  }
  return { ok: true, handle: loaded.engine }
}
