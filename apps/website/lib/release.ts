import { version } from '../package.json'

export const RELEASE_VERSION = version
export const IS_PRERELEASE = version.includes('-')
export const RELEASE_STATUS = IS_PRERELEASE
  ? `Kizuna Sync ${version} is a ${version.includes('-rc.') ? 'release candidate' : 'prerelease'}.`
  : `Kizuna Sync ${version} is stable and follows Semantic Versioning.`
