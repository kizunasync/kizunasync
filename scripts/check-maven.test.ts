/// <reference types="bun" />
/**
 * Pins `scripts/check-maven.ts`: a staged Maven repository holds exactly the
 * client and engine at one version, with matching POM, Gradle metadata and AAR bytes.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, test } from 'bun:test'
import { writeZip } from './lib/write-zip'

const SCRIPT = resolve(import.meta.dir, 'check-maven.ts')
const VERSION = '1.0.0'
const TEMP_ROOTS: string[] = []

interface IStageOptions {
  version?: string
  omitAbi?: string
  extraLibrary?: string
  clientLibrary?: boolean
  emptyClientClasses?: boolean
  depName?: string
  gradleDepName?: string
  engineDependency?: string
  pomVersion?: string
}

const tempRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'check-maven-'))

  TEMP_ROOTS.push(root)

  return root
}

const zipStored = (files: Record<string, string | Uint8Array>): Buffer => writeZip(Object.entries(files).map(([name, data]) => ({ name, data })))

const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')

const stagePublication = (repo: string, options: IStageOptions = {}): void => {
  const version = options.version ?? VERSION
  const pomVersion = options.pomVersion ?? version
  const client = 'kizunasync'
  const engine = 'kizunasync-engine'

  for (const name of [client, engine]) {
    const directory = join(repo, 'com/kizunasync', name, version)
    const base = `${name}-${version}`
    const files: Record<string, string> = {
      'AndroidManifest.xml': '<manifest/>',
      'classes.jar': name === client && options.emptyClientClasses === true ? '' : 'classes',
    }

    mkdirSync(directory, { recursive: true })

    if (name === client && options.clientLibrary === true) {
      files['jni/arm64-v8a/libkizunasync_ffi.so'] = 'arm64-v8a'
    }

    if (name === engine) {
      for (const abi of ['arm64-v8a', 'armeabi-v7a', 'x86_64']) {
        if (abi !== options.omitAbi) {
          files[`jni/${abi}/libkizunasync_ffi.so`] = abi
        }
      }

      if (options.extraLibrary !== undefined) {
        files[`jni/arm64-v8a/${options.extraLibrary}`] = 'unused'
      }
    }

    const aarPath = join(directory, `${base}.aar`)

    writeFileSync(aarPath, zipStored(files))
    const dependency = options.depName ?? engine
    const gradleDependency = options.gradleDepName ?? dependency
    const declared = name === client ? dependency : options.engineDependency
    const deps = declared === undefined
      ? ''
      : `<dependency><groupId>com.kizunasync</groupId><artifactId>${declared}</artifactId><version>${version}</version></dependency>`
    const pom = `<project><groupId>com.kizunasync</groupId><artifactId>${name}</artifactId><version>${pomVersion}</version><dependencies>${deps}</dependencies></project>`
    const variant: { files: { name: string; url: string; size: number; sha256: string }[]; dependencies?: { group: string; module: string; version: { requires: string } }[] } = {
      files: [{ name: `${base}.aar`, url: `${base}.aar`, size: statSync(aarPath).size, sha256: sha256(aarPath) }],
    }

    if (name === client) {
      variant.dependencies = [{ group: 'com.kizunasync', module: gradleDependency, version: { requires: version } }]
    }

    writeFileSync(join(directory, `${base}.pom`), pom)
    writeFileSync(join(directory, `${base}.module`), JSON.stringify({
      component: { group: 'com.kizunasync', module: name, version },
      variants: [variant],
    }))
  }
}

const runCheck = (repo: string, version?: string): { status: number | null; stdout: string; stderr: string } => {
  const args = version === undefined ? [SCRIPT, repo] : [SCRIPT, repo, version]
  const result = spawnSync('bun', args, { encoding: 'utf8' })

  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

afterEach(() => {
  for (const root of TEMP_ROOTS.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('maven publication check', () => {
  test('a matching client and engine publication is accepted', () => {
    const repo = tempRoot()

    stagePublication(repo)
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(0)
    expect(run.stdout).toContain('Verified com.kizunasync:kizunasync:')
    expect(run.stdout).toContain('Verified com.kizunasync:kizunasync-engine:')
  })

  test('omitting the version reads it from the root package.json', () => {
    const repo = tempRoot()
    const current = JSON.parse(readFileSync(resolve(import.meta.dir, '../package.json'), 'utf8')) as { version: string }

    stagePublication(repo, { version: current.version })
    const run = runCheck(repo)

    expect(run.status).toBe(0)
  })

  test('a wrong POM version is refused', () => {
    const repo = tempRoot()

    stagePublication(repo, { pomVersion: '9.9.9' })
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('.pom')
  })

  test('a missing ABI is refused', () => {
    const repo = tempRoot()

    stagePublication(repo, { omitAbi: 'arm64-v8a' })
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('jni/arm64-v8a/libkizunasync_ffi.so')
  })

  test('a native library in the client AAR is refused', () => {
    const repo = tempRoot()

    stagePublication(repo, { clientLibrary: true })
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('unexpected native libraries')
  })

  test('an empty classes.jar in the client AAR is refused', () => {
    const repo = tempRoot()

    stagePublication(repo, { emptyClientClasses: true })
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('missing or empty classes.jar')
  })

  test('an extra native library is refused', () => {
    const repo = tempRoot()

    stagePublication(repo, { extraLibrary: 'libother.so' })
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('libother.so')
  })

  test('Gradle metadata that disagrees with the POM is refused', () => {
    const repo = tempRoot()

    stagePublication(repo, { gradleDepName: 'kizunasync-engine-other' })
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('.module')
  })

  test('a wrong AAR size in Gradle metadata is refused', () => {
    const repo = tempRoot()

    stagePublication(repo)
    const modulePath = join(repo, 'com/kizunasync/kizunasync', VERSION, `kizunasync-${VERSION}.module`)
    const metadata = JSON.parse(readFileSync(modulePath, 'utf8')) as { variants: { files: { size: number }[] }[] }

    metadata.variants[0]!.files[0]!.size = 1
    writeFileSync(modulePath, JSON.stringify(metadata))
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('.module')
  })

  test('a wrong AAR SHA-256 in Gradle metadata is refused', () => {
    const repo = tempRoot()

    stagePublication(repo)
    const modulePath = join(repo, 'com/kizunasync/kizunasync', VERSION, `kizunasync-${VERSION}.module`)
    const metadata = JSON.parse(readFileSync(modulePath, 'utf8')) as { variants: { files: { sha256: string }[] }[] }

    metadata.variants[0]!.files[0]!.sha256 = '0'.repeat(64)
    writeFileSync(modulePath, JSON.stringify(metadata))
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('sha256')
  })

  test('a client POM that depends on another engine is refused', () => {
    const repo = tempRoot()

    stagePublication(repo, { depName: 'kizunasync-engine-other', gradleDepName: 'kizunasync-engine' })
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('.pom: unexpected engine dependency')
  })

  test('an engine POM that depends on a com.kizunasync artifact is refused', () => {
    const repo = tempRoot()

    stagePublication(repo, { engineDependency: 'kizunasync' })
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain(`kizunasync-engine-${VERSION}.pom: unexpected engine dependency`)
  })

  test('an unexpected Maven coordinate is refused', () => {
    const repo = tempRoot()

    stagePublication(repo)
    mkdirSync(join(repo, 'com/kizunasync/kizunasync-extra/1.0.0'), { recursive: true })
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('unexpected Maven coordinates')
  })

  test('a Gradle component with another version is refused', () => {
    const repo = tempRoot()

    stagePublication(repo)
    const modulePath = join(repo, 'com/kizunasync/kizunasync', VERSION, `kizunasync-${VERSION}.module`)
    const metadata = JSON.parse(readFileSync(modulePath, 'utf8')) as { component: { version: string } }

    metadata.component.version = '9.9.9'
    writeFileSync(modulePath, JSON.stringify(metadata))
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('.module')
  })

  test('a Gradle file entry whose name differs from its url is refused', () => {
    const repo = tempRoot()

    stagePublication(repo)
    const modulePath = join(repo, 'com/kizunasync/kizunasync', VERSION, `kizunasync-${VERSION}.module`)
    const metadata = JSON.parse(readFileSync(modulePath, 'utf8')) as { variants: { files: { name: string }[] }[] }

    metadata.variants[0]!.files[0]!.name = 'other.aar'
    writeFileSync(modulePath, JSON.stringify(metadata))
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('.module')
  })

  test('Gradle metadata that lists only a sources jar is refused', () => {
    const repo = tempRoot()

    stagePublication(repo)
    const directory = join(repo, 'com/kizunasync/kizunasync', VERSION)
    const sources = join(directory, `kizunasync-${VERSION}-sources.jar`)
    const modulePath = join(directory, `kizunasync-${VERSION}.module`)

    writeFileSync(sources, 'sources')
    writeFileSync(modulePath, JSON.stringify({
      component: { group: 'com.kizunasync', module: 'kizunasync', version: VERSION },
      variants: [{
        files: [{ name: `kizunasync-${VERSION}-sources.jar`, url: `kizunasync-${VERSION}-sources.jar`, size: statSync(sources).size, sha256: sha256(sources) }],
        dependencies: [{ group: 'com.kizunasync', module: 'kizunasync-engine', version: { requires: VERSION } }],
      }],
    }))
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain(`Gradle metadata does not list kizunasync-${VERSION}.aar`)
  })

  test('a missing POM is refused', () => {
    const repo = tempRoot()

    stagePublication(repo)
    rmSync(join(repo, 'com/kizunasync/kizunasync', VERSION, `kizunasync-${VERSION}.pom`))
    const run = runCheck(repo, VERSION)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('file is missing. Restage the publication.')
  })

  test('wrong usage exits 2', () => {
    const result = spawnSync('bun', [SCRIPT], { encoding: 'utf8' })

    expect(result.status).toBe(2)
  })
})
