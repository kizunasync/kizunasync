/// <reference types="bun" />
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from 'bun:test'
import { REPO_ROOT } from './lib/repository'

type THeader = 'equal' | 'different' | 'absent'

interface ICase {
  hasSwift: boolean
  hasGeneratedHeader: boolean
  slices: THeader[] | null
}

interface IPackage {
  products: { name: string }[]
  targets: { name: string; type: string; dependencies: Record<string, [string]>[] }[]
}

const MANIFEST = join(REPO_ROOT, 'crates/kizunasync-ffi/bindings/swift/Package.swift')
const HEADER_NAME = 'kizunasync_ffiFFI.h'
const HEADER = 'void kizunasync_ffi_contract(void);\n'
const HEADER_TEXT: Record<Exclude<THeader, 'absent'>, string> = { equal: HEADER, different: HEADER.replace(';', ':') }
const SLICES = ['ios-arm64', 'macos-arm64']
const STATES: THeader[] = ['equal', 'different', 'absent']
const PROVIDERS = ['KizunaSyncFfiRust', 'kizunasync_ffiFFI']
const DUMPS_AT_ONCE = 4

const FRAMEWORKS: ICase['slices'][] = [null, [], ...STATES.map((state) => [state]), ...STATES.flatMap((first) => STATES.map((second) => [first, second]))]
const CASES: ICase[] = [
  ...FRAMEWORKS.map((slices) => ({ hasSwift: true, hasGeneratedHeader: true, slices })),
  { hasSwift: true, hasGeneratedHeader: false, slices: ['different'] },
  { hasSwift: false, hasGeneratedHeader: true, slices: null },
  { hasSwift: false, hasGeneratedHeader: true, slices: ['equal'] },
]

function writeFixture(path: string, text = ''): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function writeCase(folder: string, { hasSwift, hasGeneratedHeader, slices }: ICase): void {
  mkdirSync(join(folder, 'Generated'), { recursive: true })
  copyFileSync(MANIFEST, join(folder, 'Package.swift'))

  if (hasSwift) {
    writeFixture(join(folder, 'Generated/kizunasync_ffi.swift'))
  }
  if (hasGeneratedHeader) {
    writeFixture(join(folder, 'Generated', HEADER_NAME), HEADER)
  }
  if (slices === null) {
    return
  }
  mkdirSync(join(folder, 'KizunaSyncFfi.xcframework'))

  for (const [index, state] of slices.entries()) {
    const slice = join(folder, 'KizunaSyncFfi.xcframework', SLICES[index]!)

    mkdirSync(join(slice, 'Headers'), { recursive: true })

    if (state !== 'absent') {
      writeFixture(join(slice, 'Headers', HEADER_NAME), HEADER_TEXT[state])
    }
  }
}

/** SwiftPM keys its manifest cache on the manifest text, which every case shares, so the cache is off. */
async function dumpPackage(folder: string): Promise<{ code: number; output: string; errors: string }> {
  const child = Bun.spawn(['swift', 'package', '--manifest-cache', 'none', '--package-path', folder, 'dump-package'], { stdout: 'pipe', stderr: 'pipe' })
  const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])

  return { code, output, errors }
}

/** What a loaded manifest offers: its products, and the module providers `KizunaSyncFfi` depends on with their target type. */
function summarize(output: string): { products: string[]; providers: string[] | null } {
  const { products, targets } = JSON.parse(output) as IPackage
  const names = targets.find((target) => target.name === 'KizunaSyncFfi')?.dependencies.map((dependency) => Object.values(dependency)[0]![0])
  const providers = names?.filter((name) => PROVIDERS.includes(name)).map((name) => `${name} ${targets.find((target) => target.name === name)?.type}`)

  return { products: products.map((product) => product.name).sort(), providers: providers ?? null }
}

function buildExpectedSummary({ hasSwift, slices }: ICase): ReturnType<typeof summarize> {
  const hasFramework = slices !== null

  if (!hasSwift) {
    return { products: ['KizunaSync'], providers: null }
  }
  return {
    products: ['KizunaSync', ...(hasFramework ? ['KizunaSyncEngine'] : []), 'KizunaSyncFfi'],
    providers: [hasFramework ? 'KizunaSyncFfiRust binary' : 'kizunasync_ffiFFI regular'],
  }
}

async function checkCase(root: string, state: ICase): Promise<void> {
  const folder = mkdtempSync(join(root, 'case-'))
  const stale = state.hasGeneratedHeader ? SLICES.filter((_, index) => state.slices?.[index] === 'different') : []

  writeCase(folder, state)

  const { code, output, errors } = await dumpPackage(folder)

  if (stale.length === 0) {
    expect({ state, code }).toEqual({ state, code: 0 })
    expect({ state, ...summarize(output) }).toEqual({ state, ...buildExpectedSummary(state) })

    return
  }
  expect({ state, isRefused: code !== 0 }).toEqual({ state, isRefused: true })
  expect(stale.filter((slice) => errors.includes(slice))).not.toEqual([])
  expect(errors).toContain('bun run cargo:xcframework')
}

async function checkPublishedPackage(root: string): Promise<void> {
  const [destination, framework] = [mkdtempSync(join(root, 'published-')), mkdtempSync(join(root, 'framework-'))]
  const render = Bun.spawn(['bash', join(REPO_ROOT, 'scripts/sync-swift-package.sh'), destination, '--version', '1.2.3', '--local-xcframework', framework], { stdout: 'ignore', stderr: 'inherit' })

  expect(await render.exited).toBe(0)

  const { code, output } = await dumpPackage(destination)

  expect(code).toBe(0)
  expect(summarize(output).providers).toEqual(['KizunaSyncFfiRust binary'])
}

test.skipIf(Bun.which('swift') === null)('every combination of framework and generated sources loads one module provider or stops', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kizunasync-swift-manifest-'))

  try {
    const pending = [() => checkPublishedPackage(root), ...CASES.map((state) => () => checkCase(root, state))]

    expect(CASES).toHaveLength(17)
    const workers = await Promise.allSettled(Array.from({ length: DUMPS_AT_ONCE }, async () => {
      for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
        await next()
      }
    }))

    // Every dump has ended before a failure is raised, so none writes into the folder while it is removed.
    for (const worker of workers) {
      if (worker.status === 'rejected') {
        throw worker.reason
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 60_000)
