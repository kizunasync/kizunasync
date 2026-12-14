/**
 * Verify a staged Maven repository holds the Android client and engine at one version.
 *
 * Usage (repository root):
 *   bun scripts/check-maven.ts <repository> [version]
 *
 * Without `version`, the root package.json supplies it. The repository must
 * contain exactly `com.kizunasync:kizunasync` and `com.kizunasync:kizunasync-engine`.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readCentralDirectory } from './lib/zip'

const GROUP = 'com.kizunasync'
const CLIENT = 'kizunasync'
const ENGINE = 'kizunasync-engine'
const ABIS = ['arm64-v8a', 'armeabi-v7a', 'x86_64'] as const
const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/
const ROOT = resolve(import.meta.dir, '..')

interface IModuleFile {
  name: string
  url: string
  size: number
  sha256: string
}

interface IModuleDependency {
  group: string
  module: string
  version: { requires: string }
}

interface IModuleMetadata {
  component: { group: string; module: string; version: string }
  variants: { files?: IModuleFile[]; dependencies?: IModuleDependency[] }[]
}

function usageAndExit(message?: string): never {
  if (message !== undefined) {
    console.error(message)
  }
  console.error('usage: bun scripts/check-maven.ts <repository> [version]')
  process.exit(2)
}

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function requireFile(path: string): void {
  if (!existsSync(path)) {
    fail(`${path}: file is missing. Restage the publication.`)
  }
}

function readRequiredFile(path: string): string {
  requireFile(path)

  return readFileSync(path, 'utf8')
}

function readVersion(explicit: string | undefined): string {
  if (explicit !== undefined) {
    return explicit
  }

  const manifest = JSON.parse(readRequiredFile(join(ROOT, 'package.json'))) as { version?: unknown }

  if (typeof manifest.version !== 'string') {
    fail('package.json has no version. Restore the root manifest version.')
  }

  return manifest.version
}

function parseArgs(argv: string[]): { repository: string; version: string } {
  const repository = argv[0]
  const version = readVersion(argv[1])

  if (repository === undefined || argv.length > 2) {
    usageAndExit()
  }

  if (!VERSION_PATTERN.test(version)) {
    usageAndExit(`invalid version: ${version}`)
  }

  return { repository, version }
}

function hashFile(path: string): string {
  const hasher = new Bun.CryptoHasher('sha256')

  hasher.update(readFileSync(path))

  return hasher.digest('hex')
}

function readZipSizes(path: string): Map<string, number> {
  requireFile(path)
  const entries = new Map<string, number>()

  for (const entry of readCentralDirectory(path)) {
    entries.set(entry.name, entry.uncompressedSize)
  }

  return entries
}

function readXmlText(xml: string, tag: string): string | undefined {
  const match = xml.match(new RegExp(`<(?:[\\w-]+:)?${tag}>([^<]*)</(?:[\\w-]+:)?${tag}>`))

  return match?.[1]
}

function readPomDependencies(xml: string): Set<string> {
  const found = new Set<string>()
  const blocks = xml.match(/<(?:[\w-]+:)?dependency>[\s\S]*?<\/(?:[\w-]+:)?dependency>/g) ?? []

  for (const block of blocks) {
    if (readXmlText(block, 'groupId') === GROUP) {
      found.add(`${readXmlText(block, 'artifactId') ?? ''}@${readXmlText(block, 'version') ?? ''}`)
    }
  }

  return found
}

function checkAar(path: string, engine: boolean): void {
  const entries = readZipSizes(path)
  const required = ['AndroidManifest.xml', 'classes.jar']

  if (engine) {
    required.push(...ABIS.map((abi) => `jni/${abi}/libkizunasync_ffi.so`))
  }

  for (const name of required) {
    const size = entries.get(name)

    if (size === undefined || size === 0) {
      fail(`${path}: missing or empty ${name}. Rebuild the AAR.`)
    }
  }

  const native = [...entries.keys()].filter((name) => name.endsWith('.so')).sort()
  const expected = engine ? ABIS.map((abi) => `jni/${abi}/libkizunasync_ffi.so`).sort() : []

  if (native.join('\n') !== expected.join('\n')) {
    fail(`${path}: unexpected native libraries ${native.join(', ')}. The engine carries only its three libraries and the client carries none.`)
  }
}

function checkModuleFiles(modulePath: string, directory: string, metadata: IModuleMetadata, aarName: string): void {
  const files = metadata.variants.flatMap((variant) => variant.files ?? [])

  if (files.length === 0) {
    fail(`${modulePath}: Gradle metadata lists no files. Republish the module.`)
  }

  if (!files.some((file) => file.url === aarName)) {
    fail(`${modulePath}: Gradle metadata does not list ${aarName}. Republish the module.`)
  }

  for (const file of files) {
    const path = join(directory, file.url)

    requireFile(path)
    const size = statSync(path).size
    const digest = hashFile(path)

    if (file.name !== file.url || file.size !== size || file.sha256 !== digest) {
      fail(`${modulePath}: Gradle metadata disagrees with ${file.url} (name, size or sha256). Republish the module.`)
    }
  }
}

function checkArtifact(repository: string, name: string, version: string): void {
  const directory = join(repository, 'com/kizunasync', name, version)
  const base = `${name}-${version}`
  const pomPath = join(directory, `${base}.pom`)
  const modulePath = join(directory, `${base}.module`)
  const aarPath = join(directory, `${base}.aar`)
  const pom = readRequiredFile(pomPath)
  const coordinate = [readXmlText(pom, 'groupId'), readXmlText(pom, 'artifactId'), readXmlText(pom, 'version')]

  if (coordinate[0] !== GROUP || coordinate[1] !== name || coordinate[2] !== version) {
    fail(`${pomPath}: POM coordinates are ${coordinate.join(':')}, expected ${GROUP}:${name}:${version}. Restage the publication.`)
  }

  const expected = name === CLIENT ? new Set([`${ENGINE}@${version}`]) : new Set<string>()
  const dependencies = readPomDependencies(pom)

  if ([...dependencies].sort().join() !== [...expected].sort().join()) {
    fail(`${pomPath}: unexpected engine dependency ${[...dependencies].join(', ')}. Depend only on ${ENGINE} at ${version}.`)
  }

  const metadata = JSON.parse(readRequiredFile(modulePath)) as IModuleMetadata
  const component = metadata.component

  if (component.group !== GROUP || component.module !== name || component.version !== version) {
    fail(`${modulePath}: Gradle metadata disagrees with ${GROUP}:${name}:${version}. Restage the publication.`)
  }

  const gradle = new Set(
    metadata.variants.flatMap((variant) => variant.dependencies ?? [])
      .filter((dependency) => dependency.group === GROUP)
      .map((dependency) => `${dependency.module}@${dependency.version.requires}`),
  )

  if ([...gradle].sort().join() !== [...expected].sort().join()) {
    fail(`${modulePath}: Gradle metadata disagrees with the POM engine dependency. Align the .module file with the POM.`)
  }

  checkAar(aarPath, name === ENGINE)
  checkModuleFiles(modulePath, directory, metadata, `${base}.aar`)
  console.log(`Verified ${GROUP}:${name}:${version}`)
}

function listPublishedNames(repository: string, version: string): string[] {
  const root = join(repository, 'com/kizunasync')

  requireFile(root)
  const names: string[] = []

  for (const name of readdirSync(root)) {
    try {
      if (statSync(join(root, name, version)).isDirectory()) {
        names.push(name)
      }
    } catch {
      continue
    }
  }

  return names.sort()
}

const { repository, version } = parseArgs(process.argv.slice(2))
const published = listPublishedNames(repository, version)

if (published.join() !== [CLIENT, ENGINE].sort().join()) {
  fail(`${repository}: unexpected Maven coordinates for ${version}: ${published.join(', ')}. Stage only ${CLIENT} and ${ENGINE}.`)
}

checkArtifact(repository, CLIENT, version)
checkArtifact(repository, ENGINE, version)
