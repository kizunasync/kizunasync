/**
 * test-npm-install: installs the npm packages the way an app does, with each
 * package manager, and runs a real client and the real CLI from them. The first
 * argument is a folder of packed tarballs, served by a local registry, or a
 * version that is on npm. Run from a checkout; it needs no `node_modules`:
 *
 *   bun scripts/test-npm-install.ts <tarball folder | version> [--managers npm,pnpm,yarn,bun,deno] [--apps] [--database <url>]
 *
 * `--apps` also type-checks the published types and builds a Vite app, opened in
 * the installed Chrome, and an Expo app. `--database <url>` provisions that
 * database from the npm project, with the `supabase` CLI on `PATH`. Everything
 * happens in one folder under the system's temporary folder, removed at the end.
 */

import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readLocalPackages, serveNpmRegistry } from './lib/npm-registry'
import { testApps } from './npm-install/apps'
import { testDatabase } from './npm-install/database'
import { MANAGER_NAMES, testManager, type TManagerName } from './npm-install/managers'
import { createIsolatedEnv, type TEnv } from './npm-install/shell'

const UPSTREAM_REGISTRY = 'https://registry.npmjs.org'

const USAGE = 'usage: bun scripts/test-npm-install.ts <tarball folder | version> [--managers npm,pnpm,yarn,bun,deno] [--apps] [--database <url>]'

interface ICliArgs {
  source: string
  managers: TManagerName[]
  apps: boolean
  database?: string
}

function usageAndExit(message: string): never {
  console.error(`${message}\n${USAGE}`)
  process.exit(2)
}

function parseManagers(list: string): TManagerName[] {
  return list.split(',').map((name) => {
    const manager = MANAGER_NAMES.find((candidate) => candidate === name)

    return manager ?? usageAndExit(`unknown manager: ${name}`)
  })
}

function readFlag(args: ICliArgs, flag: string, value: () => string): void {
  if (flag === '--apps') {
    args.apps = true
  } else if (flag === '--managers') {
    args.managers = parseManagers(value())
  } else if (flag === '--database') {
    args.database = value()
  } else {
    usageAndExit(`unknown argument: ${flag}`)
  }
}

function parseArgs([source, ...rest]: string[]): ICliArgs {
  if (source === undefined || source.startsWith('--')) {
    usageAndExit('the tarball folder or version is missing')
  }
  const args: ICliArgs = { source, managers: [...MANAGER_NAMES], apps: false }

  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index] ?? ''

    readFlag(args, flag, () => rest[(index += 1)] ?? usageAndExit(`${flag} requires a value`))
  }
  if (args.database !== undefined && !args.managers.includes('npm')) {
    usageAndExit('--database runs in the npm project, so --managers must hold npm')
  }
  return args
}

/** The version to install, and the folder of tarballs that holds it when the source is one. */
function readSource(source: string): { version: string; tarballs?: string } {
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    return { version: source }
  }
  const tarballs = resolve(source)
  const version = readLocalPackages(tarballs).get('kizunasync')?.version

  return version === undefined ? usageAndExit(`${source} holds no kizunasync tarball`) : { version, tarballs }
}

/** Runs one part of the test, prints how long it took, and records its name when it fails. */
async function report(failures: string[], label: string, part: () => Promise<void>): Promise<boolean> {
  const startedAt = performance.now()
  const seconds = (): string => ((performance.now() - startedAt) / 1000).toFixed(1)

  console.log(`\n${label}: running`)

  try {
    await part()
    console.log(`${label}: passed in ${seconds()}s`)

    return true
  } catch (error) {
    failures.push(label)
    console.error(`${label}: FAILED after ${seconds()}s\n${error instanceof Error ? error.message : String(error)}`)

    return false
  }
}

interface ITestRun {
  work: string
  env: TEnv
  version: string
  isFromNpm: boolean
}

async function testAll({ managers, apps, database }: ICliArgs, { work, env, version, isFromNpm }: ITestRun): Promise<string[]> {
  const failures: string[] = []

  for (const name of managers) {
    const project = join(work, name)
    const isInstalled = await report(failures, name, () => testManager({ name, project, env, version, isFromNpm }))

    if (name === 'npm' && database !== undefined && isInstalled) {
      await report(failures, 'database', () => testDatabase({ project, env, url: database }))
    }
  }
  if (apps) {
    await testApps({ folder: join(work, 'apps'), env, version }, (label, part) => report(failures, label, part))
  }
  return failures
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const { version, tarballs } = readSource(args.source)
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'kizunasync-install-')))
  const registry = tarballs === undefined ? undefined : serveNpmRegistry({ tarballs, upstream: UPSTREAM_REGISTRY })
  let failures: string[]

  try {
    const env = createIsolatedEnv(work, registry === undefined ? undefined : `http://127.0.0.1:${registry.port}`)

    failures = await testAll(args, { work, env, version, isFromNpm: registry === undefined })
  } finally {
    await registry?.stop(true)
    // Windows releases a loaded library late.
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  }

  if (failures.length > 0) {
    console.error(`\nkizunasync ${version} failed: ${failures.join(', ')}`)
    process.exit(1)
  }
  console.log(`\nkizunasync ${version} passed`)
}

await main()
