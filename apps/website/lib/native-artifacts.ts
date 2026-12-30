/** What the native packaging scripts build when they get no option, for the tests that check the documents against it. */
import { readRepoFile } from './repo-files'

export interface INativeArtifacts {
  abis: string[]
  slices: number
}

/** An option of either script builds fewer, so the fullest call counts. */
export function readNativeArtifacts(): INativeArtifacts {
  const abis = [...readRepoFile('scripts/build-android-aar.sh').matchAll(/ -t ([a-z][\w-]+)/g)].map((match) => match[1] ?? '')
  const calls = readRepoFile('scripts/build-xcframework.sh').match(/xcodebuild -create-xcframework(?:.*\\\n)*.*/g) ?? []

  return {
    abis: abis.sort(),
    slices: Math.max(0, ...calls.map((call) => call.split(' -library ').length - 1)),
  }
}
