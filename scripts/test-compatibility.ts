/**
 * test-compatibility: proves that every client release still in use works with this build's SQL pack, and that this build's client works with the packs those releases installed. Run from a checkout whose N-API addon and `kizunasync` CLI are built in `target/debug`:
 *
 *   bun scripts/test-compatibility.ts --database <postgres url> [--versions <a,b>] [--browsers <chromium,firefox,webkit>]
 *
 * Without `--versions` it asks npm for the five newest releases and the first stable release of every major version. `--database` names a server that has the Supabase API roles and on which the role may create databases; the run creates its own and drops them at the end. It reads their schemas with `pg_dump`, from the container `KSYNC_DB_CONTAINER` names or from `PATH`. `--browsers` opens a database a release wrote in a page with this build, then with the release again; without `--database` only that part runs.
 */

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { SQL } from 'bun'
import { compareDumps, createSchemaReader, provisionProject, runScenario, upgradeProject, type IBuild, type ICli } from './compatibility/scenario'
import { buildManifest, REPO_ROOT, writeProjectFiles } from './npm-install/project'
import { createIsolatedEnv, run, type ICommand, type TEnv } from './npm-install/shell'

const UPSTREAM_REGISTRY = 'https://registry.npmjs.org'
const DOWNLOAD_RETRIES = 2
const NEWEST_RELEASES = 5
const PARALLEL_COMBINATIONS = 4
/** The first release whose browser database this build opens in place. */
const CURRENT_STORAGE_SINCE = '0.2.7'
const BROWSERS = ['chromium', 'firefox', 'webkit']
const BROWSER_PROGRAM = resolve(import.meta.dir, 'compatibility/browser/run.mjs')

const USAGE = 'usage: bun scripts/test-compatibility.ts --database <postgres url> [--versions <a,b>] [--browsers <chromium,firefox,webkit>]'

// MARK: - Options

interface IOptions {
  database?: string
  versions?: string[]
  browsers: string[]
}

function exitWithUsage(message: string): never {
  console.error(`${message}\n${USAGE}`)
  process.exit(2)
}

function readOptions(args: string[]): IOptions {
  const { values } = parseArgs({ args, options: { database: { type: 'string' }, versions: { type: 'string' }, browsers: { type: 'string' } } })
  const browsers = values.browsers?.split(',') ?? []
  const unknown = browsers.find((name) => !BROWSERS.includes(name))

  if (unknown !== undefined) {
    exitWithUsage(`unknown browser: ${unknown}`)
  }
  if (values.database === undefined && browsers.length === 0) {
    exitWithUsage('name a database, browsers, or both')
  }
  return { database: values.database, versions: values.versions?.split(','), browsers }
}

// MARK: - Versions

/** The releases to test, oldest first: the newest ones, and the first stable release of every major version. */
export function pickReleases(versions: string[], publishedAt: Record<string, string>): string[] {
  const oldestFirst = [...versions].sort((a, b) => (publishedAt[a] ?? '').localeCompare(publishedAt[b] ?? ''))
  const newest = oldestFirst.slice(-NEWEST_RELEASES)
  const firstStable = new Map<string, string>()

  for (const version of oldestFirst.filter((candidate) => !candidate.includes('-'))) {
    const major = version.slice(0, version.indexOf('.'))

    firstStable.set(major, firstStable.get(major) ?? version)
  }
  const kept = new Set([...newest, ...firstStable.values()])

  return oldestFirst.filter((version) => kept.has(version))
}

/** `upgrade` refuses a pack that differs under the version the project records, unless it is told to re-apply it. */
export function shouldReapply(releaseVersion: string, buildVersion: string): boolean {
  return releaseVersion === buildVersion
}

/** False for a release whose browser database is in an earlier format, which this build copies and leaves as it was. */
export function hasCurrentStorageFormat(version: string): boolean {
  const [core = ''] = version.split('-')

  return Bun.semver.order(core, CURRENT_STORAGE_SINCE) >= 0
}

/** Runs a command that downloads from the registry, and runs it again when it fails. */
async function download(command: ICommand): Promise<string> {
  for (let attempt = 0; attempt < DOWNLOAD_RETRIES; attempt += 1) {
    try {
      return await run(command)
    } catch (error) {
      console.warn(`retrying after: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return run(command)
}

async function listReleases(cwd: string, env: TEnv): Promise<string[]> {
  const stdout = await download({ args: ['npm', 'view', 'kizunasync', 'versions', 'time', '--json'], cwd, env })
  const { versions, time } = JSON.parse(stdout) as { versions: string | string[]; time: Record<string, string> }

  return pickReleases([versions].flat(), time)
}

// MARK: - Builds

interface IRelease extends IBuild {
  version: string

  /** The browser driver a page imports. */
  web: string

  cli: ICli
}

/** The environment of a CLI run: `supabase` from the pack's own install after any on `PATH`, the SQL pack the CLI is meant to find, and no `KSYNC_BIN`, which would put another binary behind a release's launcher. */
function buildCliEnv(env: TEnv, packDir: string | undefined): TEnv {
  return { ...env, PATH: `${env.PATH}${delimiter}${join(REPO_ROOT, 'packages/supabase-pack/node_modules/.bin')}`, KSYNC_PACK_DIR: packDir, KSYNC_BIN: undefined }
}

async function installRelease(work: string, env: TEnv, version: string): Promise<IRelease> {
  const project = join(work, 'releases', version)

  writeProjectFiles(project, { 'package.json': buildManifest() })
  await download({ args: ['npm', 'install', `kizunasync@${version}`], cwd: project, env })
  const dist = join(project, 'node_modules/kizunasync/dist')

  return { label: version, version, entry: join(dist, 'core/index.js'), web: join(dist, 'web/index.ts'), cli: { command: [join(project, 'node_modules/.bin/kizunasync')], env: buildCliEnv(env, undefined) } }
}

function describeBuild(env: TEnv): IRelease {
  const { version } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }

  return {
    label: 'this build',
    version,
    entry: join(REPO_ROOT, 'packages/core/src/index.ts'),
    web: join(REPO_ROOT, 'packages/web/src/index.ts'),
    cli: { command: [join(REPO_ROOT, 'target/debug/kizunasync')], env: buildCliEnv(env, join(REPO_ROOT, 'packages/supabase-pack')) },
  }
}

// MARK: - Order

interface ICombination {
  name: string
  server: IRelease
  first: IRelease
  second: IRelease
  after: IRelease
  upgrades: boolean
}

/** Every pairing of each release with this build, and last the control on this build alone, whose project is the fresh one. */
function listCombinations(releases: IRelease[], current: IRelease): ICombination[] {
  const pairs = releases.flatMap((release): ICombination[] => {
    const upgraded = `server ${release.label} upgraded, devices ${release.label} + ${release.label}`

    return [
      { name: `server ${release.label}, devices ${release.label} + this build, first updates`, server: release, first: release, second: current, after: current, upgrades: false },
      { name: `${upgraded}, first updates`, server: release, first: release, second: release, after: current, upgrades: true },
      { name: `${upgraded}, both stay`, server: release, first: release, second: release, after: release, upgrades: true },
      { name: `server this build, devices ${release.label} + this build, first updates`, server: current, first: release, second: current, after: current, upgrades: false },
    ]
  })

  return [...pairs, { name: 'control: server and devices on this build', server: current, first: current, second: current, after: current, upgrades: false }]
}

interface IResult {
  label: string
  seconds: number
  problems: string[]
}

interface IPlace {
  current: IRelease
  url: string
  folder: string
}

async function runCombination({ name, server, first, second, after, upgrades }: ICombination, { current, url, folder }: IPlace): Promise<IResult> {
  const startedAt = performance.now()
  let problems: string[]

  try {
    const project = await provisionProject({ url, workdir: join(folder, 'project') }, server.cli)
    const upgradeServer = () => upgradeProject(project, current.cli, { reapply: shouldReapply(server.version, current.version) })

    problems = await runScenario({ url, folder, first, second, after, upgradeServer: upgrades ? upgradeServer : undefined })
  } catch (error) {
    problems = [`setup: ${error instanceof Error ? error.message : String(error)}`]
  }

  return { label: name, seconds: (performance.now() - startedAt) / 1000, problems }
}

async function runPooled<T>(tasks: Array<() => Promise<T>>, size: number): Promise<T[]> {
  const results: T[] = []
  let next = 0
  const takeTasks = async (): Promise<void> => {
    for (let index = next++; index < tasks.length; index = next++) {
      results[index] = await tasks[index]!()
    }
  }

  await Promise.all(Array.from({ length: Math.min(size, tasks.length) }, takeTasks))

  return results
}

function buildDatabaseUrl(url: string, database: string): string {
  const target = new URL(url)

  target.pathname = `/${database}`

  return target.toString()
}

interface IRunPlan {
  releases: IRelease[]
  current: IRelease
  work: string
}

async function runOnDatabase(url: string, { releases, current, work }: IRunPlan): Promise<IResult[]> {
  const adminUrl = new URL(url).pathname.length > 1 ? url : buildDatabaseUrl(url, 'postgres')
  const readSchema = await createSchemaReader(adminUrl)
  const combinations = listCombinations(releases, current)
  const admin = new SQL(adminUrl, { max: 1 })
  const databases: string[] = []

  try {
    for (let index = 1; index <= combinations.length; index += 1) {
      await admin.unsafe(`create database kizunasync_compat_${index}`)
      databases.push(`kizunasync_compat_${index}`)
    }
    const tasks = combinations.map((combination, index) => () => runCombination(combination, { current, url: buildDatabaseUrl(url, databases[index]!), folder: join(work, databases[index]!) }))
    const results = await runPooled(tasks, PARALLEL_COMBINATIONS)
    const dumpOf = (index: number) => readSchema(buildDatabaseUrl(url, databases[index]!))
    const fresh = dumpOf(combinations.length - 1)

    for (const [index, { upgrades }] of combinations.entries()) {
      results[index]!.problems.push(...(upgrades ? compareDumps(dumpOf(index), fresh) : []))
    }
    return results
  } finally {
    for (const database of databases) {
      await admin.unsafe(`drop database if exists ${database} with (force)`)
    }
    await admin.end()
  }
}

async function runInBrowsers(browsers: string[], { releases, current, work }: IRunPlan): Promise<IResult[]> {
  const plan = {
    browsers,
    work,
    checkout: REPO_ROOT,
    current: { core: current.entry, web: current.web },
    releases: releases.map(({ version, entry, web }) => ({ version, core: entry, web, hasCurrentStorageFormat: hasCurrentStorageFormat(version) })),
  }

  try {
    const stdout = await run({ args: [process.execPath, BROWSER_PROGRAM, JSON.stringify(plan)], cwd: REPO_ROOT, env: process.env })

    return stdout.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line) as IResult)
  } catch (error) {
    // The report still has to print what the database part found.
    return [{ label: 'browser part', seconds: 0, problems: [error instanceof Error ? error.message : String(error)] }]
  }
}

// MARK: - Report

function printReport(results: IResult[]): number {
  const failed = results.filter((result) => result.problems.length > 0)

  console.log('')

  for (const { label, seconds, problems } of results) {
    console.log(`${problems.length === 0 ? 'ok  ' : 'FAIL'} ${label} (${seconds.toFixed(1)}s)`)
  }
  for (const { label, problems } of failed) {
    console.error(`\n${label}\n${problems.map((problem) => `  ${problem}`).join('\n')}`)
  }
  console.log(`\n${results.length - failed.length} of ${results.length} combinations passed`)

  return failed.length
}

async function runParts({ database, versions, browsers }: IOptions, work: string): Promise<IResult[]> {
  const env = createIsolatedEnv(work, UPSTREAM_REGISTRY)
  const current = describeBuild(env)

  if (database !== undefined && !existsSync(current.cli.command[0]!)) {
    throw new Error(`${current.cli.command[0]} is missing: cargo build -p kizunasync-cli`)
  }
  const chosen = versions ?? (await listReleases(work, env))

  console.log(`releases: ${chosen.join(', ')}`)
  const releases = await Promise.all(chosen.map((version) => installRelease(work, env, version)))
  const plan: IRunPlan = { releases, current, work }
  const results = database === undefined ? [] : await runOnDatabase(database, plan)

  return browsers.length === 0 ? results : [...results, ...(await runInBrowsers(browsers, plan))]
}

async function main(): Promise<void> {
  const options = readOptions(process.argv.slice(2))
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'kizunasync-compat-')))
  let results: IResult[]

  try {
    results = await runParts(options, work)
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  }
  process.exit(printReport(results) === 0 && results.length > 0 ? 0 : 1)
}

if (import.meta.main) {
  await main()
}
