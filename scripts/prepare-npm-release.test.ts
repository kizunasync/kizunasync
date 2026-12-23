/// <reference types="bun" />
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, test } from 'bun:test'
import { build } from 'esbuild'
import core from '../packages/core/package.json'
import { platformTriple } from '../packages/kizunasync/src/resolve-binary'
import { getRuntimeBuildOptions } from './build-package'
import { assertNoResidualPrivateSpecifiers, collectBinaryIssues, composePublishedPackageJson, configureStagedExpoModule, exportTargets, findResidualPrivateSpecifiers, packedPathOfExport, packStagedPackages, placeWorkspace, PLATFORM_TARGETS, PRIVATE_LAYOUT, privateSpecifierTargets, PUBLISHED_LAYOUT, listPublishOrder, rewritePrivateSpecifiers, rewriteStagedSpecifiers, stagePlatformPackage, unionDependencies, validatePackedNotice, validatePublishedExports, validateStagedPack, validateStagedReactNativeModule, validateStagedWebAssets, type IPackageJson, type IWorkspaceLayout } from './prepare-npm-release'
import { listMatrixLegs, listWorkflowJobs } from './lib/workflows'

const REPO_ROOT = resolve(import.meta.dir, '..')

const readPackageJson = (dir: string): IPackageJson => JSON.parse(readFileSync(join(REPO_ROOT, dir, 'package.json'), 'utf8')) as IPackageJson

const PRIVATE_PACKAGES = PRIVATE_LAYOUT.map((layout) => readPackageJson(layout.dir))
const PUBLIC_PACKAGE = readPackageJson('packages/kizunasync')
const PUBLISHED_EXPORTS = PUBLIC_PACKAGE.publishConfig?.exports ?? {}
const TARGETS = privateSpecifierTargets(PRIVATE_LAYOUT.map((layout, index) => ({ layout, exports: PRIVATE_PACKAGES[index]?.exports ?? {} })))

const TEMP_ROOTS: string[] = []

const rewrite = (file: string, text: string): string => rewritePrivateSpecifiers({ file, text, targets: TARGETS })

const tempRoot = (prefix: string): string => {
  const root = mkdtempSync(join(tmpdir(), prefix))

  TEMP_ROOTS.push(root)

  return root
}

const writeFixture = (root: string, path: string, text = ''): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

/** What `npm pack` of `layout`'s workspace would extract: every dev export's packed file, plus each placement's root. */
const packFixture = (root: string, layout: IWorkspaceLayout, pkg: IPackageJson | undefined): void => {
  for (const target of exportTargets(pkg?.exports ?? {})) {
    const packedPath = packedPathOfExport(layout, target)

    writeFixture(root, packedPath)

    if (layout.isBuilt) {
      writeFixture(root, packedPath.replace(/\.js$/, '.d.ts'))
    }
  }
  for (const { from } of layout.placements) {
    if (!existsSync(join(root, from))) {
      writeFixture(root, from.includes('.') ? from : join(from, '.keep'))
    }
  }
}

afterEach(() => {
  for (const root of TEMP_ROOTS.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('private specifier rewrite', () => {
  test('compiled JavaScript reaches a built workspace through its .js path', () => {
    expect(rewrite('dist/supabase/index.js', 'import { createKizunaSync } from "@kizunasync/core";')).toBe('import { createKizunaSync } from "../core/index.js";')
  })

  test('a declaration file reaches a built subpath through its .js path, inline type imports included', () => {
    const text = "import type { IStoreLocator } from '@kizunasync/core';\nexport declare const config: import(\"@kizunasync/core/config\").TKizunaSyncConfig;"

    expect(rewrite('dist/react/provider.d.ts', text)).toBe("import type { IStoreLocator } from '../core/index.js';\nexport declare const config: import(\"../core/config/index.js\").TKizunaSyncConfig;")
  })

  test('TypeScript source reaches TypeScript source without an extension', () => {
    expect(rewrite('dist/expo/web-driver.ts', "export { openWebDriver } from '@kizunasync/web'")).toBe("export { openWebDriver } from '../web/index'")
    expect(rewrite('dist/expo/store-locator.ts', "import { loadUniffi } from '@kizunasync/rn-uniffi'")).toBe("import { loadUniffi } from '../../src/index'")
  })

  test('TypeScript source reaches a built workspace through its .js path', () => {
    expect(rewrite('dist/expo/index.ts', "import { SCHEMA } from '@kizunasync/core/constants'")).toBe("import { SCHEMA } from '../core/constants.js'")
  })

  test('the wasm asset keeps its file name', () => {
    const text = "const registered = require('@kizunasync/web/wasm/kizunasync_wasm_bg.wasm')"

    expect(rewrite('dist/expo/wasm-asset.web.ts', text)).toBe("const registered = require('../web/wasm/kizunasync_wasm_bg.wasm')")
  })

  test('compiled output that reaches TypeScript source stops the run, naming the file and the specifier', () => {
    expect(() => rewrite('dist/react/index.js', 'import { openWebDriver } from "@kizunasync/web";')).toThrow(/dist\/react\/index\.js imports @kizunasync\/web/)
  })

  test('platform package names built in template literals are left alone', () => {
    const text = 'const name = `@kizunasync/${triple}`'

    expect(rewrite('dist/core/index.js', text)).toBe(text)
  })
})

describe('residual private specifiers', () => {
  test('a specifier no workspace exports survives the rewrite and stops the run', () => {
    const root = tempRoot('kizunasync-release-residual-')

    writeFixture(root, 'dist/supabase/index.js', 'import { a } from "@kizunasync/core";\nimport { b } from "@kizunasync/core/internal";\n')
    writeFixture(root, 'dist/expo/index.ts', "export * from '@kizunasync/web'\n")
    rewriteStagedSpecifiers(root, TARGETS)

    expect(readFileSync(join(root, 'dist/expo/index.ts'), 'utf8')).toBe("export * from '../web/index'\n")
    expect(findResidualPrivateSpecifiers(root)).toEqual(['dist/supabase/index.js'])
    expect(() => assertNoResidualPrivateSpecifiers(root)).toThrow(/dist\/supabase\/index\.js/)
  })

  test('only code files are checked, and a literal with spaces or backticks is not a specifier', () => {
    const root = tempRoot('kizunasync-release-residual-')

    writeFixture(root, 'dist/supabase/index.js.map', JSON.stringify({ sourcesContent: ["import { a } from '@kizunasync/core'"] }))
    writeFixture(root, 'dist/web/file-store.ts', "throw new Error('@kizunasync/web file store: empty path')\n")
    writeFixture(root, 'dist/core/index.d.ts', '/** The harness lives in `@kizunasync/core/conformance`. */\n')
    writeFixture(root, 'dist/expo/index.ts', "export * from '@kizunasync/expo/'\n")
    writeFixture(root, 'dist/react/index.d.ts', 'export type { IKizunaSync } from "@kizunasync/core/config";\n')

    expect(findResidualPrivateSpecifiers(root)).toEqual(['dist/react/index.d.ts'])
  })
})

describe('dependency composition', () => {
  const pkg = (name: string, dependencies: Record<string, string>): IPackageJson => ({ name, version: '0.0.0', dependencies })

  test('the union keeps one range per name and drops workspace ranges', () => {
    const union = unionDependencies([pkg('@kizunasync/a', { adze: '^2.3.0', '@kizunasync/core': 'workspace:*' }), pkg('@kizunasync/b', { adze: '^2.3.0', zod: '4.0.0' })], 'dependencies')

    expect(union).toEqual({ adze: '^2.3.0', zod: '4.0.0' })
  })

  test('two ranges for one name stop the run and name both', () => {
    expect(() => unionDependencies([pkg('@kizunasync/a', { adze: '^2.3.0' }), pkg('@kizunasync/b', { adze: '^3.0.0' })], 'dependencies')).toThrow('dependencies conflict for adze: @kizunasync/a declares ^2.3.0, @kizunasync/b declares ^3.0.0')
  })

  test('a peer range conflict stops the run too', () => {
    const peers = (name: string, range: string): IPackageJson => ({ name, version: '0.0.0', peerDependencies: { react: range } })

    expect(() => unionDependencies([peers('@kizunasync/a', '>=19'), peers('@kizunasync/b', '>=18')], 'peerDependencies')).toThrow('peerDependencies conflict for react')
  })

  test('the published manifest composes the workspaces, marks every peer optional, and pins the platform packages', () => {
    const composed = composePublishedPackageJson({ version: '1.2.3', publicPackage: PUBLIC_PACKAGE, privatePackages: PRIVATE_PACKAGES, files: ['LICENSE', 'dist'] })
    const rnUniffi = PRIVATE_PACKAGES.find((candidate) => candidate.name === '@kizunasync/rn-uniffi')

    expect(composed.dependencies).toEqual(unionDependencies(PRIVATE_PACKAGES, 'dependencies'))
    expect(Object.values(composed.dependencies ?? {}).some((range) => range.startsWith('workspace:'))).toBe(false)
    expect(Object.keys(composed.peerDependencies ?? {}).sort()).toEqual(Object.keys(unionDependencies(PRIVATE_PACKAGES, 'peerDependencies')).sort())
    expect(Object.values(composed.peerDependenciesMeta as Record<string, { optional: boolean }>).every(({ optional }) => optional)).toBe(true)
    expect(Object.keys(composed.peerDependenciesMeta as Record<string, unknown>)).toEqual(Object.keys(composed.peerDependencies ?? {}))
    expect(composed.optionalDependencies).toEqual({
      '@kizunasync/darwin-arm64': '1.2.3',
      '@kizunasync/darwin-x64': '1.2.3',
      '@kizunasync/linux-x64-gnu': '1.2.3',
      '@kizunasync/linux-arm64-gnu': '1.2.3',
      '@kizunasync/win32-x64-msvc': '1.2.3',
    })
    expect(composed.codegenConfig).toEqual(rnUniffi?.codegenConfig)
    expect(composed.exports).toEqual(PUBLISHED_EXPORTS)
    expect(composed.bin).toEqual(PUBLIC_PACKAGE.bin)
  })
})

test('the staged WASM glue must import the current storage adapter', () => {
  const root = tempRoot('kizunasync-release-wasm-')
  const wasm = 'dist/web/wasm/'
  const snippet = './snippets/kizunasync-db-test/src/browser-storage.js'

  for (const suffix of ['.d.ts', '_bg.wasm', '_bg.wasm.d.ts']) {
    writeFixture(root, wasm + 'kizunasync_wasm' + suffix)
  }
  writeFixture(root, wasm + 'kizunasync_wasm.js', "import { openStorage } from '" + snippet + "'")
  expect(() => validateStagedWebAssets(root)).toThrow('browser-storage.js')
  writeFixture(root, wasm + snippet, 'outdated')
  expect(() => validateStagedWebAssets(root)).toThrow('browser-storage.js')
  writeFixture(root, wasm + snippet, readFileSync(join(REPO_ROOT, 'crates/kizunasync-db/src/browser-storage.js'), 'utf8'))
  expect(() => validateStagedWebAssets(root)).not.toThrow()
})

describe('app client autolinking', () => {
  const stageModules = (): string => {
    const root = tempRoot('kizunasync-release-modules-')

    for (const layout of PRIVATE_LAYOUT.filter(({ dir }) => dir === 'packages/expo' || dir === 'packages/rn-uniffi')) {
      const packed = tempRoot('kizunasync-release-module-')

      packFixture(packed, layout, undefined)

      if (layout.dir === 'packages/expo') {
        writeFixture(packed, 'expo-module.config.json', readFileSync(join(REPO_ROOT, layout.dir, 'expo-module.config.json'), 'utf8'))
      }
      placeWorkspace(layout, packed, root)
    }

    return root
  }

  test('Expo resolves its own native module and leaves the root podspec to React Native', () => {
    const root = stageModules()

    configureStagedExpoModule(root)
    expect(existsSync(join(root, 'RnUniffi.podspec'))).toBe(true)
    expect(existsSync(join(root, 'KizunaSyncExpo.podspec'))).toBe(false)
    expect(existsSync(join(root, 'expo/KizunaSyncExpo.podspec'))).toBe(true)
    expect(JSON.parse(readFileSync(join(root, 'expo-module.config.json'), 'utf8'))).toMatchObject({
      apple: { podspecPath: 'expo/KizunaSyncExpo.podspec', modules: ['KizunaSyncExpoModule'] },
      android: { path: 'expo/android' },
    })
  })

  test('a second root podspec would make the React Native CLI pick the wrong module', () => {
    const root = stageModules()

    writeFixture(root, 'KizunaSyncExpo.podspec')
    expect(() => configureStagedExpoModule(root)).toThrow('RnUniffi.podspec')
  })

  test.each(['apple', 'android'])('an unresolved Expo %s module stops the run', (platform) => {
    const root = stageModules()
    const config = JSON.parse(readFileSync(join(root, 'expo-module.config.json'), 'utf8'))

    if (platform === 'apple') {
      config.apple.podspecPath = 'Missing.podspec'
    } else {
      config.android.path = 'missing'
    }
    writeFixture(root, 'expo-module.config.json', JSON.stringify(config))
    expect(() => configureStagedExpoModule(root)).toThrow('staged Expo module')
  })
})

describe('React Native module validation', () => {
  const RN_MODULE = ['RnUniffi.podspec', 'ios/RnUniffi.mm', 'android/build.gradle', 'android/proguard-rules.pro', 'src/generated/NativeRnUniffi.ts', 'src/generated/cpp/kizunasync_ffi.cpp']

  test('a staged tree with the podspec, native sources, and generated bindings passes', () => {
    const root = tempRoot('kizunasync-release-rn-')

    for (const path of RN_MODULE) {
      writeFixture(root, path)
    }

    expect(() => validateStagedReactNativeModule(root)).not.toThrow()
  })

  test.each(RN_MODULE)('a staged tree without %s stops the run', (absent) => {
    const root = tempRoot('kizunasync-release-rn-')

    for (const path of RN_MODULE.filter((candidate) => candidate !== absent)) {
      writeFixture(root, path)
    }
    writeFixture(root, 'src/generated/cpp/README.md')

    expect(() => validateStagedReactNativeModule(root)).toThrow(absent.endsWith('.cpp') ? 'src/generated/cpp/*.cpp' : absent)
  })
})

describe('SQL pack validation', () => {
  const MANIFEST = JSON.stringify({ pack: ['0001_kizuna_init.sql'], demo: ['0002_example.sql'] })
  const SQL = 'create schema kizunasync;\n'

  // A source SQL pack and a staged kizunasync whose pack/ copies it.
  const packFixtures = (): { stagedRoot: string; supabasePackRoot: string } => {
    const supabasePackRoot = tempRoot('kizunasync-release-pack-source-')
    const stagedRoot = tempRoot('kizunasync-release-pack-staged-')

    writeFixture(supabasePackRoot, 'pack.manifest.json', MANIFEST)
    writeFixture(supabasePackRoot, 'supabase/migrations/0001_kizuna_init.sql', SQL)
    writeFixture(stagedRoot, 'pack/pack.manifest.json', MANIFEST)
    writeFixture(stagedRoot, 'pack/0001_kizuna_init.sql', SQL)

    return { stagedRoot, supabasePackRoot }
  }

  test('a staged pack that copies the source passes', () => {
    const { stagedRoot, supabasePackRoot } = packFixtures()

    expect(() => validateStagedPack(stagedRoot, supabasePackRoot)).not.toThrow()
  })

  test('a staged pack file with one changed byte stops the run and names it', () => {
    const { stagedRoot, supabasePackRoot } = packFixtures()

    writeFixture(stagedRoot, 'pack/0001_kizuna_init.sql', SQL.replace('k', 'K'))

    expect(() => validateStagedPack(stagedRoot, supabasePackRoot)).toThrow('pack/0001_kizuna_init.sql')
  })

  test('a missing staged pack file stops the run and names the build to run', () => {
    const { stagedRoot, supabasePackRoot } = packFixtures()

    rmSync(join(stagedRoot, 'pack/0001_kizuna_init.sql'))

    expect(() => validateStagedPack(stagedRoot, supabasePackRoot)).toThrow('pack/0001_kizuna_init.sql')
    expect(() => validateStagedPack(stagedRoot, supabasePackRoot)).toThrow('bun run turbo run build --filter=kizunasync...')
  })

  test('a staged manifest that differs from the source stops the run', () => {
    const { stagedRoot, supabasePackRoot } = packFixtures()

    writeFixture(stagedRoot, 'pack/pack.manifest.json', JSON.stringify({ pack: [] }))

    expect(() => validateStagedPack(stagedRoot, supabasePackRoot)).toThrow('pack/pack.manifest.json')
  })
})

describe('published layout', () => {
  test('two workspaces cannot claim the same conditional import', () => {
    const conflict = { ...readPackageJson('packages/supabase'), imports: core.imports }

    expect(() => composePublishedPackageJson({
      version: '1.2.3',
      publicPackage: PUBLIC_PACKAGE,
      privatePackages: [...PRIVATE_PACKAGES, conflict],
      files: ['dist'],
    })).toThrow('duplicate package import #kizunasync/napi-loader')
  })

  test('a private import cannot point outside the packed files', () => {
    const invalid = { ...readPackageJson('packages/core'), imports: { '#missing': { default: './src/missing.js' } } }

    expect(() => composePublishedPackageJson({
      version: '1.2.3',
      publicPackage: PUBLIC_PACKAGE,
      privatePackages: [...PRIVATE_PACKAGES, invalid],
      files: ['dist'],
    })).toThrow('no placement for #missing (default) in @kizunasync/core')
  })

  test('Hermes and browsers skip the Node loader while Node keeps its installed addon lookup', async () => {
    const root = tempRoot('kizunasync-release-conditions-')
    const pkg = composePublishedPackageJson({ version: '1.2.3', publicPackage: PUBLIC_PACKAGE, privatePackages: PRIVATE_PACKAGES, files: ['dist'] })

    await build({
      ...getRuntimeBuildOptions(core),
      absWorkingDir: join(REPO_ROOT, 'packages/core'),
      outdir: join(root, 'dist/core'),
      logLevel: 'silent',
    })
    writeFixture(root, 'package.json', JSON.stringify(pkg))
    validatePublishedExports(root, pkg.imports ?? {})
    const bundle = async (conditions: string[]): Promise<string> => {
      const result = await build({
        absWorkingDir: root,
        stdin: { contents: "export { createKizunaSync } from 'kizunasync'", resolveDir: root },
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        conditions,
        external: ['@noble/hashes/*'],
        write: false,
      })

      return result.outputFiles.map((file) => file.text).join('\n')
    }
    const [native, web, node] = await Promise.all([bundle(['react-native']), bundle(['browser']), bundle(['node'])])

    for (const client of [native, web]) {
      expect(client).toContain('createKizunaSync')
      expect(client).not.toMatch(/import\.meta|\.dlopen\b|KSYNC_NAPI_PATH/)
    }
    expect(node).toContain('createRequire(import.meta.url)')
    expect(node).toContain('KSYNC_NAPI_PATH')
  })

  test('every published exports target sits under a placement of the layout table', () => {
    const placed = PUBLISHED_LAYOUT.flatMap(({ placements }) => placements.map(({ to }) => to))
    const uncovered = exportTargets(PUBLISHED_EXPORTS)
      .map((target) => target.replace(/^\.\//, ''))
      .filter((target) => target !== 'package.json' && !placed.some((to) => target === to || target.startsWith(`${to}/`)))

    expect(uncovered).toEqual([])
  })

  test('a staged fixture carries every published exports target', () => {
    const root = tempRoot('kizunasync-release-layout-')
    const stagedRoot = join(root, 'kizunasync')

    mkdirSync(stagedRoot)

    for (const layout of PUBLISHED_LAYOUT) {
      const packedDir = join(root, 'packed', layout.dir)
      const pkg = layout.name === 'kizunasync' ? undefined : PRIVATE_PACKAGES[PRIVATE_LAYOUT.indexOf(layout)]

      packFixture(packedDir, layout, pkg)
      placeWorkspace(layout, packedDir, stagedRoot)
    }
    writeFixture(stagedRoot, 'package.json', '{}')

    expect(() => validatePublishedExports(stagedRoot, PUBLISHED_EXPORTS)).not.toThrow()
    expect(Object.keys(PUBLISHED_EXPORTS).sort()).toEqual([...Object.keys(PUBLIC_PACKAGE.exports ?? {}), './web/wasm/kizunasync_wasm_bg.wasm'].sort())
  })

  test('a published target the staged tree lacks stops the run', () => {
    const root = tempRoot('kizunasync-release-layout-')

    expect(() => validatePublishedExports(root, { './vue': { types: './dist/vue/index.d.ts', default: './dist/vue/index.js' } })).toThrow('./dist/vue/index.js')
  })
})

const packedPaths = (packageDir: string): string[] => {
  const output = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: packageDir,
    encoding: 'utf8',
  })
  const [result] = JSON.parse(output) as Array<{ files?: Array<{ path: string }> }>

  if (result?.files === undefined) {
    throw new Error(`npm pack --dry-run produced no file list for ${packageDir}`)
  }

  return result.files.map((file) => file.path)
}

describe('packed third-party notice', () => {
  const NOTICE = 'THIRD_PARTY_NOTICES.md'

  // Each test starts npm, which takes seconds on a busy machine.
  const NPM_TIMEOUT_MS = 30_000

  const stagePlatform = (): string => {
    const root = tempRoot('kizunasync-release-notice-')
    const binariesDir = join(root, 'binaries')
    const triple = 'darwin-arm64'
    const napiLibrary = 'libkizunasync_napi.dylib'
    const cliBinary = 'kizunasync'

    writeFixture(binariesDir, `${triple}/${napiLibrary}`, 'napi')
    writeFixture(binariesDir, `${triple}/${cliBinary}`, 'cli')
    stagePlatformPackage({
      target: { triple, platform: 'darwin', arch: 'arm64', napiLibrary, cliBinary },
      version: '1.2.3',
      binariesDir,
      outDir: root,
    })

    return join(root, '@kizunasync+darwin-arm64')
  }

  test('every staged platform package carries the licence and the notices', () => {
    const root = tempRoot('kizunasync-release-legal-')
    const legal = ['LICENSE', NOTICE]
    const wrong = PLATFORM_TARGETS.flatMap((target) => {
      writeFixture(root, `binaries/${target.triple}/${target.napiLibrary}`, 'napi')
      writeFixture(root, `binaries/${target.triple}/${target.cliBinary}`, 'cli')
      stagePlatformPackage({ target, version: '1.2.3', binariesDir: join(root, 'binaries'), outDir: root })

      const packageDir = join(root, `@kizunasync+${target.triple}`)
      const { files } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as { files: string[] }
      const carries = (name: string): boolean => existsSync(join(packageDir, name)) && readFileSync(join(packageDir, name)).equals(readFileSync(join(REPO_ROOT, name)))

      return legal.filter((name) => !carries(name) || !files.includes(name)).map((name) => `${target.triple}: ${name}`)
    })

    expect(wrong).toEqual([])

    const listing = packedPaths(join(root, '@kizunasync+darwin-arm64'))

    expect(listing).toEqual(expect.arrayContaining(legal))
    expect(() => validatePackedNotice(listing)).not.toThrow()
  }, NPM_TIMEOUT_MS)

  test('a packed listing that omits the third-party notice stops the run', () => {
    const packageDir = stagePlatform()
    const manifestPath = join(packageDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { files: string[] }

    manifest.files = manifest.files.filter((file) => file !== NOTICE)
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

    const listing = packedPaths(packageDir)

    expect(existsSync(join(packageDir, NOTICE))).toBe(true)
    expect(listing).not.toContain(NOTICE)
    expect(() => validatePackedNotice(listing)).toThrow(NOTICE)
  }, NPM_TIMEOUT_MS)
})

describe('packed tarballs', () => {
  // npm starts once for each of the six packages.
  const NPM_PACK_TIMEOUT_MS = 120_000

  const stageRelease = (): string => {
    const outDir = tempRoot('kizunasync-release-tarballs-')

    for (const target of PLATFORM_TARGETS) {
      writeFixture(outDir, `binaries/${target.triple}/${target.napiLibrary}`, 'napi')
      writeFixture(outDir, `binaries/${target.triple}/${target.cliBinary}`, 'cli')
      stagePlatformPackage({ target, version: '1.2.3', binariesDir: join(outDir, 'binaries'), outDir })
    }
    writeFixture(outDir, 'kizunasync/package.json', JSON.stringify({ name: 'kizunasync', version: '1.2.3' }))
    writeFixture(outDir, 'kizunasync/THIRD_PARTY_NOTICES.md', 'notices')

    return outDir
  }

  test('the order file lists each tarball by name, platform packages first and kizunasync last', () => {
    const outDir = stageRelease()

    packStagedPackages(outDir, listPublishOrder(true))

    const order = readFileSync(join(outDir, 'tarballs/publish-order.txt'), 'utf8')

    expect(order).toBe([
      '@kizunasync/darwin-arm64 kizunasync-darwin-arm64-1.2.3.tgz',
      '@kizunasync/darwin-x64 kizunasync-darwin-x64-1.2.3.tgz',
      '@kizunasync/linux-x64-gnu kizunasync-linux-x64-gnu-1.2.3.tgz',
      '@kizunasync/linux-arm64-gnu kizunasync-linux-arm64-gnu-1.2.3.tgz',
      '@kizunasync/win32-x64-msvc kizunasync-win32-x64-msvc-1.2.3.tgz',
      'kizunasync kizunasync-1.2.3.tgz',
      '',
    ].join('\n'))

    for (const line of order.trim().split('\n')) {
      expect(existsSync(join(outDir, 'tarballs', line.split(' ')[1] ?? ''))).toBe(true)
    }
  }, NPM_PACK_TIMEOUT_MS)

  test('a platform package asks Yarn to keep it unpacked', () => {
    const outDir = stageRelease()
    const manifest = JSON.parse(readFileSync(join(outDir, '@kizunasync+linux-x64-gnu/package.json'), 'utf8')) as IPackageJson

    expect(manifest.preferUnplugged).toBe(true)
  })

  test('without binaries only kizunasync is published', () => {
    expect(listPublishOrder(false)).toEqual(['kizunasync'])
  })
})

describe('release binaries', () => {
  const SIZES = [null, 0, 1, 99_999, 100_001]

  test('an absent or truncated binary stops the release whichever file it is', () => {
    const files = PLATFORM_TARGETS.flatMap((target) => [`${target.triple}/${target.napiLibrary}`, `${target.triple}/${target.cliBinary}`])
    const cases = [...files.flatMap((file) => SIZES.map((size) => new Map([[file, size]]))), new Map(files.map((file) => [file, null])), new Map(files.map((file) => [file, 0]))]
    const binariesDir = tempRoot('kizunasync-release-binaries-')

    for (const target of PLATFORM_TARGETS) {
      mkdirSync(join(binariesDir, target.triple))
    }

    const wrong = cases.flatMap((chosen) => {
      const written = files.map((file) => ({ path: join(binariesDir, file), size: chosen.has(file) ? (chosen.get(file) ?? null) : 200_000 }))

      for (const { path, size } of written) {
        rmSync(path, { force: true })

        if (size !== null) {
          writeFileSync(path, '')
          truncateSync(path, size)
        }
      }

      const expected = {
        missing: written.filter(({ size }) => size === null).map(({ path }) => path),
        tooSmall: written.flatMap(({ path, size }) => (size !== null && size <= 99_999 ? [{ path, size }] : [])),
      }
      const actual = collectBinaryIssues(binariesDir)

      return Bun.deepEquals(actual, expected) ? [] : [{ chosen: [...chosen], expected, actual }]
    })

    expect(cases).toHaveLength(52)
    expect(wrong).toEqual([])
  })
})

describe('packed native modules', () => {
  const NATIVE_PACKAGES = ['packages/rn-uniffi', 'packages/expo']
  const BUILD_DIRS = ['build', 'ios/build', 'android/.cxx', 'android/build', 'android/src/main/jniLibs']

  // What `npm pack` takes from the tracked files plus one output file in each native build folder, minus the tracked files.
  const listUntrackedPacked = async (dir: string): Promise<string[]> => {
    const tracked = new Set(execFileSync('git', ['ls-files', '-z'], { cwd: join(REPO_ROOT, dir), encoding: 'utf8' }).split('\0').filter(Boolean))
    const copy = tempRoot('kizunasync-release-native-')

    for (const file of tracked) {
      mkdirSync(dirname(join(copy, file)), { recursive: true })
      copyFileSync(join(REPO_ROOT, dir, file), join(copy, file))
    }

    for (const buildDir of BUILD_DIRS) {
      writeFixture(copy, `${buildDir}/arm64/probe.o`, 'probe')
    }

    const child = Bun.spawn(['npm', 'pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: copy, stdout: 'pipe', stderr: 'ignore' })
    const [packed] = (await new Response(child.stdout).json()) as Array<{ files: Array<{ path: string }> }>

    if (packed === undefined) {
      throw new Error(`npm pack --dry-run produced no file list for ${dir}`)
    }

    return packed.files.filter(({ path }) => !tracked.has(path)).map(({ path }) => `${dir}: ${path}`)
  }

  test('a native build leaves nothing behind in the packed React Native and Expo packages', async () => {
    const untracked = await Promise.all(NATIVE_PACKAGES.map(listUntrackedPacked))

    expect(untracked.flat()).toEqual([])
  }, 30_000)
})

describe('platform lists', () => {
  const RELEASE_TRIPLES = PLATFORM_TARGETS.map((target) => target.triple).sort()
  const PRIVATE_CLAIM = /^Private\b|\bworkspace is private\b|\bprivate workspace\b/im

  const readRepoText = (path: string): string => readFileSync(join(REPO_ROOT, path), 'utf8')

  // The triples the `binaries` matrix builds, which is what gets published.
  const listBuiltTriples = (): string[] =>
    listWorkflowJobs()
      .flatMap(({ job }) => listMatrixLegs(job))
      .flatMap((leg) => (typeof leg.triples === 'string' ? leg.triples.split(' ').map((pair) => pair.split('=')[0] ?? '') : []))
      .sort()

  const listNamedTriples = (text: string, prefix = ''): string[] => [...text.matchAll(new RegExp(`\`${prefix}((?:darwin|linux|win32|freebsd)-[a-z0-9-]+)\``, 'g'))].map((match) => match[1] ?? '').sort()

  test('every list of platform packages names the same triples', () => {
    const built = listBuiltTriples()
    const lists = {
      PLATFORM_TARGETS: RELEASE_TRIPLES,
      optionalDependencies: Object.keys(PUBLIC_PACKAGE.publishConfig?.optionalDependencies ?? {}).map((name) => name.replace('@kizunasync/', '')).sort(),
      'the CLI README': listNamedTriples(readRepoText('crates/kizunasync-cli/README.md')),
      platformTriple: ['darwin', 'linux', 'win32', 'freebsd'].flatMap((platform) => ['arm64', 'x64', 'ia32'].flatMap((arch) => platformTriple(platform, arch) ?? [])).sort(),
    }

    expect(built.length).toBeGreaterThan(0)
    expect(lists).toEqual({ PLATFORM_TARGETS: built, optionalDependencies: built, 'the CLI README': built, platformTriple: built })
  })

  test('the native library README lists the published and built platforms', () => {
    const readme = readRepoText('packages/core/src/native/README.md')
    const table = [...readme.matchAll(/^\| `((?:darwin|linux|win32)-[a-z0-9]+)` \| `([^`]+)` \|$/gm)].map((match) => `${match[1]} ${match[2]}`)
    const sentence = /CI produces ([^.]*?) in this layout/.exec(readme)?.[1] ?? ''
    const produced = [...sentence.matchAll(/\b(?:darwin|linux|win32)-(?:arm64|x64)\b/g)].map((match) => match[0])

    expect(table.sort()).toEqual(PLATFORM_TARGETS.map((target) => `${target.platform}-${target.arch} ${target.napiLibrary}`).sort())
    expect(listNamedTriples(readme, '@kizunasync/')).toEqual(RELEASE_TRIPLES)
    expect(listBuiltTriples()).toEqual(RELEASE_TRIPLES)
    expect(produced.sort()).toEqual(listBuiltTriples().map((triple) => triple.replace(/-(gnu|msvc)$/, '')).sort())

    const { workspaces } = JSON.parse(readRepoText('package.json')) as { workspaces: string[] }
    const claiming = workspaces
      .flatMap((pattern) => [...new Bun.Glob(`${pattern}/README.md`).scanSync({ cwd: REPO_ROOT })])
      .filter((path) => PRIVATE_CLAIM.test(readRepoText(path)))
      .map((path) => dirname(path))
    const published = claiming.filter((dir) => (JSON.parse(readRepoText(join(dir, 'package.json'))) as { private?: boolean }).private !== true)

    expect(claiming.length).toBeGreaterThan(0)
    expect(published).toEqual([])
  })
})
