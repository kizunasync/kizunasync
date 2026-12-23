/// <reference types="bun" />
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'

const PACKAGE_ROOT = join(import.meta.dir, '..')
const REPOSITORY_ROOT = join(PACKAGE_ROOT, '..', '..')
const ANDROID_ROOT = join(PACKAGE_ROOT, 'android')
const KOTLIN_ROOT = 'android/src/main/java/com/kizunasync/rnuniffi'

// MARK: - Readers

const readPackageFile = (path: string): string => readFileSync(join(PACKAGE_ROOT, path), 'utf8')

const readRepositoryFile = (path: string): string => readFileSync(join(REPOSITORY_ROOT, path), 'utf8')

/** Kotlin, Gradle and C++ source without the comments that start a line or follow a space. */
const stripSlashComments = (source: string): string => source.replace(/^\s*\/\*[\s\S]*?\*\//gm, '').replace(/(^|\s)\/\/.*$/gm, '$1')

/** CMake and shell source without its `#` comments. */
const stripHashComments = (source: string): string => source.replace(/(^|\s)#.*$/gm, '$1')

/** The first group of every match of a global `pattern`. */
const captureAll = (source: string, pattern: RegExp): string[] => [...source.matchAll(pattern)].map((match) => match[1]!)

interface IUbrnConfig {
  rust: { directory: string; manifestPath: string }
  bindings: { cpp: string; ts: string }
  turboModule: { cpp: string; ts: string; entrypoint: string }
  android: { directory: string; targets: string[] }
  ios: { directory: string; targets: string[] }
  noOverwrite: string[]
}

const readUbrnConfig = (): IUbrnConfig => Bun.YAML.parse(readPackageFile('ubrn.config.yaml')) as IUbrnConfig

// MARK: - Tests

describe('native build files', () => {
  test('the native build files name only symbols and files that exist', () => {
    const module = stripSlashComments(readPackageFile(`${KOTLIN_ROOT}/RnUniffiModule.kt`))
    const reactPackage = stripSlashComments(readPackageFile(`${KOTLIN_ROOT}/RnUniffiPackage.kt`))
    const adapter = stripSlashComments(readPackageFile('android/cpp-adapter.cpp'))
    const gradle = stripSlashComments(readPackageFile('android/build.gradle'))
    const cmake = stripHashComments(readPackageFile('android/CMakeLists.txt'))
    const manifest = JSON.parse(readPackageFile('package.json')) as { codegenConfig: { android: { javaPackageName: string } } }
    const ubrn = readUbrnConfig()

    const packageName = captureAll(module, /^package (\S+)/gm)[0]!
    const className = captureAll(module, /^class (\w+)/gm)[0]!
    // The JNI naming rule, which writes `_` inside a name as `_1`.
    const jniNames = captureAll(module, /external fun (\w+)/g).map((method) =>
      ['Java', ...packageName.split('.'), className, method].map((part) => part.replaceAll('_', '_1')).join('_'),
    )

    expect(jniNames.length).toBeGreaterThan(0)
    expect(captureAll(adapter, /\b(Java_\w+)\s*\(/g).sort()).toEqual(jniNames.sort())

    expect([
      ...captureAll(reactPackage, /^package (\S+)/gm),
      ...captureAll(gradle, /namespace "([^"]+)"/g),
      ...captureAll(gradle, /codegenJavaPackageName = "([^"]+)"/g),
      manifest.codegenConfig.android.javaPackageName,
    ]).toEqual([packageName, packageName, packageName, packageName])

    const libraries = captureAll(cmake, /add_library\(([^)]*)\)/g).map((body) => body.trim().split(/\s+/))

    expect(libraries.map(([name]) => name)).toContain(captureAll(module, /System\.loadLibrary\("([^"]+)"\)/g)[0])

    const androidPaths = [
      ...captureAll(gradle, /manifest\.srcFile ["']([^"']+)["']/g),
      ...captureAll(gradle, /consumerProguardFiles ["']([^"']+)["']/g),
      ...captureAll(gradle, /cmake \{\s*path ["']([^"']+)["']/g),
      ...libraries.flatMap(([, ...words]) => words.filter((word) => word.endsWith('.cpp'))),
      ...captureAll(cmake, /include_directories\(([^)]*)\)/g).flatMap((body) => body.trim().split(/\s+/)),
    ].filter((path) => !path.includes('$'))
    const configPaths = [
      ubrn.bindings.cpp,
      ubrn.bindings.ts,
      ubrn.turboModule.cpp,
      ubrn.turboModule.ts,
      ubrn.turboModule.entrypoint,
      ubrn.android.directory,
      ubrn.ios.directory,
    ]
    const missing = [
      ...androidPaths.map((path) => join(ANDROID_ROOT, path)),
      ...configPaths.map((path) => join(PACKAGE_ROOT, path)),
      join(PACKAGE_ROOT, ubrn.rust.directory, ubrn.rust.manifestPath),
    ].filter((path) => !existsSync(path))
    const unmatched = ubrn.noOverwrite.filter((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: PACKAGE_ROOT })].length === 0)

    expect(androidPaths.length).toBeGreaterThanOrEqual(6)
    expect({ missing, unmatched }).toEqual({ missing: [], unmatched: [] })
  })

  test('the module matches the Swift and Kotlin packages in targets and engine interface', () => {
    const ubrn = readUbrnConfig()
    const gradle = stripSlashComments(readPackageFile('android/build.gradle'))
    const xcframeworkScript = stripHashComments(readRepositoryFile('scripts/build-xcframework.sh'))
    const aarScript = stripHashComments(readRepositoryFile('scripts/build-android-aar.sh'))
    const asSet = (values: string[]): string[] => [...new Set(values)].sort()

    const appleTargets = captureAll(xcframeworkScript, /TARGETS=\(([^)]*)\)/g).flatMap((list) => list.trim().split(/\s+/))
    const releasedIos = asSet(appleTargets.filter((target) => target.includes('-ios')))
    const releasedAndroid = asSet(captureAll(aarScript, / -t ([\w-]+)/g))
    const gradleAbis = captureAll(captureAll(gradle, /def engineAbis\(\) \{\s*return \[([^\]]*)\]/g)[0]!, /"([^"]+)"/g)

    expect(releasedIos.length).toBeGreaterThan(0)
    expect(asSet(ubrn.ios.targets)).toEqual(releasedIos)
    expect(releasedAndroid.length).toBeGreaterThan(0)
    expect(asSet(ubrn.android.targets)).toEqual(releasedAndroid)
    expect(asSet(gradleAbis)).toEqual(releasedAndroid)

    // The checksum UniFFI computes from each signature, as `name=value`.
    const checksums = (source: string, pattern: RegExp): string[] => [...source.matchAll(pattern)].map((match) => `${match[1]}=${match[2]}`).sort()
    const swift = checksums(readRepositoryFile('crates/kizunasync-ffi/bindings/swift/Generated/kizunasync_ffi.swift'), /uniffi_kizunasync_ffi_checksum_(\w+)\(\) != (\d+)/g)
    const typescript = checksums(readPackageFile('src/generated/ts/kizunasync_ffi.ts'), /uniffi_kizunasync_ffi_checksum_(\w+)\(\) !== (\d+)/g)

    expect(swift.length).toBeGreaterThan(0)
    expect(typescript).toEqual(swift)
  })
})
