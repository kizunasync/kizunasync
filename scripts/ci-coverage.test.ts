/// <reference types="bun" />
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, resolve } from 'node:path'
import { afterAll, expect, test } from 'bun:test'
import { listMatrixLegs, listWorkflowJobs, type IWorkflowEntry, type IWorkflowStep } from './lib/workflows'

const ROOT = resolve(import.meta.dir, '..')

interface IManifest {
  name: string
  workspaces?: string[]
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

interface IWorkspace {
  /** Empty for the repository root. */
  dir: string

  manifest: IManifest
}

interface ICommand {
  text: string
  cwd: string
}

const readRepoFile = (path: string): string => readFileSync(join(ROOT, path), 'utf8')

const readManifest = (dir: string): IManifest => JSON.parse(readRepoFile(posix.join(dir, 'package.json'))) as IManifest

const listWorkspaces = (): IWorkspace[] => {
  const root = readManifest('')
  const dirs = (root.workspaces ?? []).flatMap((pattern) => [...new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: ROOT })].map((path) => posix.dirname(path)))

  return [{ dir: '', manifest: root }, ...dirs.map((dir) => ({ dir, manifest: readManifest(dir) }))]
}

const WORKSPACES = listWorkspaces()
const JOBS = listWorkflowJobs()

const splitCommands = (run: string, cwd: string): ICommand[] =>
  run
    .replaceAll('\\\n', ' ')
    .split(/\n|&&|\|\||;|\|/)
    .map((text) => ({ text: text.trim(), cwd }))
    .filter(({ text }) => text !== '' && !text.startsWith('#'))

/** The root manifest carries the published package's name, so a name always means a workspace below it. */
const findWorkspaceByName = (name: string): IWorkspace | undefined => WORKSPACES.find(({ dir, manifest }) => dir !== '' && manifest.name === name)

/** The manifest script a `bun run` command starts, keyed `<workspace dir>:<script>`. */
const findScript = ({ text, cwd }: ICommand): { key: string; dir: string; body: string } | undefined => {
  const match = /(?:^|\s)bun run (?:--filter[ =]['"]?([^\s'"]+)['"]? )?([\w:.-]+)/.exec(text)
  const script = match?.[2] ?? ''
  const workspace = match?.[1] === undefined ? WORKSPACES.find(({ dir }) => dir === cwd) : findWorkspaceByName(match[1])
  const body = workspace?.manifest.scripts?.[script]

  return workspace === undefined || body === undefined ? undefined : { key: `${workspace.dir || '.'}:${script}`, dir: workspace.dir, body }
}

/** `commands` plus the body of every manifest script they run, and the keys of those scripts. */
const expandCommands = (commands: ICommand[]): { commands: ICommand[]; ran: Set<string> } => {
  const queue = [...commands]
  const ran = new Set<string>()

  for (const command of queue) {
    const script = findScript(command)

    if (script !== undefined && !ran.has(script.key)) {
      ran.add(script.key)
      queue.push(...splitCommands(script.body, script.dir))
    }
  }

  return { commands: queue, ran }
}

const listStepCommands = (step: IWorkflowStep): ICommand[] => splitCommands(step.run ?? '', step['working-directory'] ?? '')

const WORKFLOW = expandCommands(JOBS.flatMap(({ job }) => (job.steps ?? []).flatMap(listStepCommands)))

// MARK: - Test files and check scripts

const SCRIPT_EXCEPTIONS: Record<string, string> = { 'packages/protocol:check:tla': 'needs a Java TLC install' }
const OPTIONS_WITH_VALUE = new Set(['--timeout', '--preload'])

/** The path arguments of a `bun test` command, or null when the command is another one. */
const listTestPaths = (text: string): string[] | null => {
  const match = /(?:^|\s)bun test(?:\s+(.*))?$/.exec(text)

  if (match === null) {
    return null
  }
  const tokens = (match[1] ?? '').split(/\s+/).filter(Boolean)

  return tokens.filter((token, index) => !token.startsWith('-') && !OPTIONS_WITH_VALUE.has(tokens[index - 1] ?? ''))
}

const containsPath = (parent: string, file: string): boolean => {
  const path = posix.normalize(parent).replace(/\/$/, '')

  return file === path || file.startsWith(`${path}/`)
}

const findOwner = (file: string): IWorkspace | undefined => WORKSPACES.find(({ dir }) => dir !== '' && file.startsWith(`${dir}/`))

const isRunByTestScript = (file: string): boolean => {
  const owner = findOwner(file)
  const script = owner?.manifest.scripts?.test ?? ''
  const paths = listTestPaths(script)

  if (owner === undefined || paths === null || !script.startsWith('bun test')) {
    return false
  }
  const local = file.slice(owner.dir.length + 1)
  const ignored = [...script.matchAll(/--path-ignore-patterns[= ]['"]?([^\s'"]+)/g)].some((match) => new Bun.Glob(match[1] ?? '').match(local))

  return !ignored && (paths.length === 0 || paths.some((path) => containsPath(path, local)))
}

const isNamedByWorkflow = (file: string): boolean =>
  WORKFLOW.commands.some(({ text, cwd }) => (listTestPaths(text) ?? []).some((path) => containsPath(posix.join(cwd, path.replaceAll(/['"]/g, '')), file)))

const isRunBrowserSpec = (file: string): boolean => {
  const owner = findOwner(file)

  return file.includes('.spec.') && [...WORKFLOW.ran].some((key) => key.startsWith(`${owner?.dir}:test:browser`))
}

const listUnreachedTests = (): string[] => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0')
  const tests = tracked.filter((file) => /\.(test|spec)\.[^/]+$/.test(file) && !/(^|\/)(node_modules|dist|\.next)\//.test(file))
  const unreached = tests.filter((file) => !isRunByTestScript(file) && !isNamedByWorkflow(file) && !isRunBrowserSpec(file))

  return tests.length === 0 ? ['git lists no test file'] : unreached.map((file) => `no workflow reaches ${file}`)
}

const listStandInScripts = (): string[] => WORKSPACES.filter(({ manifest }) => /^\s*(echo|true|exit|:)(\s|$)/.test(manifest.scripts?.test ?? '')).map(({ manifest }) => `${manifest.name} has a stand-in test script`)

const listUnrunChecks = (): string[] => {
  const checks = WORKSPACES.flatMap(({ dir, manifest }) => Object.keys(manifest.scripts ?? {}).filter((script) => /^(check|lint):/.test(script)).map((script) => `${dir || '.'}:${script}`))
  const unrun = checks.filter((key) => !WORKFLOW.ran.has(key) && SCRIPT_EXCEPTIONS[key] === undefined)
  const stale = Object.keys(SCRIPT_EXCEPTIONS).filter((key) => !checks.includes(key) || WORKFLOW.ran.has(key))

  return [...unrun.map((key) => `no workflow runs ${key}`), ...stale.map((key) => `${key} is not an unrun script, so it needs no exception`)]
}

test('every test file and check script is reached by a workflow', () => {
  expect([...listStandInScripts(), ...listUnreachedTests(), ...listUnrunChecks()]).toEqual([])
})

// MARK: - Live database suites

const CLI_SUITE = 'the kizunasync-cli postgres tests'
const DATABASE_SUITES: Record<string, RegExp> = {
  'the supabase-pack tests': /turbo run test\b.*--filter=@kizunasync\/supabase-pack(?![-\w])|bun run --filter @kizunasync\/supabase-pack test(?![:\w])/,
  'the supabase-pack scale tests': /bun run --filter @kizunasync\/supabase-pack test:scale(?![:\w])/,
  [CLI_SUITE]: /cargo test -p kizunasync-cli --test postgres(?![-\w])/,
}

const stubs = mkdtempSync(join(tmpdir(), 'ci-coverage-'))

writeFileSync(join(stubs, 'cargo'), '#!/bin/sh\necho "$CARGO_OUTPUT"\nexit "$CARGO_STATUS"\n')
chmodSync(join(stubs, 'cargo'), 0o755)

// The reachability loop calls its two stubs sixty times, so they are links to system binaries rather than shell scripts.
for (const [database, pgIsReady] of Object.entries({ ready: '/usr/bin/true', unreachable: '/usr/bin/false' })) {
  mkdirSync(join(stubs, database))
  symlinkSync(pgIsReady, join(stubs, database, 'pg_isready'))
  symlinkSync('/usr/bin/true', join(stubs, database, 'sleep'))
}

afterAll(() => {
  rmSync(stubs, { recursive: true, force: true })
})

/** The step that runs `suite` against a database its job started and found reachable. */
const findGuardedSuite = ({ job }: IWorkflowEntry, suite: RegExp): { reachability: string; run: string } | undefined => {
  const steps = job.steps ?? []
  const start = steps.findIndex((step) => step.run?.includes('db:start') === true)
  const reach = steps.findIndex((step, index) => index > start && step.run?.includes('pg_isready') === true)
  const step = steps.slice(reach + 1).find((candidate) => suite.test(candidate.run ?? '') && (candidate.env?.SUPABASE_DB_URL ?? job.env?.SUPABASE_DB_URL ?? '') !== '')

  return start < 0 || reach < 0 || step === undefined ? undefined : { reachability: steps[reach]?.run ?? '', run: step.run ?? '' }
}

/** Runs a step script with `stubDir` ahead of the system tools on PATH. */
const exitsZero = async (script: string, stubDir: string, env: Record<string, string> = {}): Promise<boolean> => {
  const child = Bun.spawn(['bash', '-e', '-c', script], { cwd: stubs, env: { ...env, PATH: `${stubDir}:/usr/bin:/bin`, RUNNER_TEMP: mkdtempSync(join(stubs, 'runner-')) }, stdout: 'ignore', stderr: 'ignore' })

  return (await child.exited) === 0
}

const CARGO_CASES: Array<{ name: string; output: string; status: number; passes: boolean }> = [
  { name: 'every test ran and passed', output: 'test result: ok', status: 0, passes: true },
  { name: 'a test printed the skip line', output: '[pg-it] SKIPPED', status: 0, passes: false },
  { name: 'cargo failed', output: 'test result: FAILED', status: 101, passes: false },
]

const listWrongReachability = async (script: string): Promise<string[]> => {
  const [ready, never] = await Promise.all([exitsZero(script, join(stubs, 'ready')), exitsZero(script, join(stubs, 'unreachable'))])

  return [...(ready ? [] : ['the reachability step fails on a ready database']), ...(never ? ['the reachability step passes on a database that is never ready'] : [])]
}

const listWrongCargoRuns = async (script: string): Promise<string[]> => {
  const wrong = await Promise.all(
    CARGO_CASES.map(async ({ name, output, status, passes }) => {
      const passed = await exitsZero(script, stubs, { CARGO_OUTPUT: output, CARGO_STATUS: String(status) })

      return passed === passes ? [] : [`the CLI step ${passes ? 'fails' : 'passes'} when ${name}`]
    }),
  )

  return wrong.flat()
}

test('the live database suites cannot be skipped in CI', async () => {
  const found = Object.entries(DATABASE_SUITES).map(([name, suite]) => ({ name, guarded: JOBS.map((entry) => findGuardedSuite(entry, suite)).filter((hit) => hit !== undefined) }))
  const unguarded = found.filter(({ guarded }) => guarded.length === 0).map(({ name }) => `no step runs ${name} against a started and reachable database`)
  const reachability = new Set(found.flatMap(({ guarded }) => guarded.map((hit) => hit.reachability)))
  const cli = new Set(found.flatMap(({ name, guarded }) => (name === CLI_SUITE ? guarded.map((hit) => hit.run) : [])))
  const wrong = await Promise.all([...[...reachability].map(listWrongReachability), ...[...cli].map(listWrongCargoRuns)])

  expect([...unguarded, ...wrong.flat()]).toEqual([])
})

// MARK: - Job setup

const WEB_PACKAGE = '@kizunasync/web'
/** The Vercel project's root directory is a dashboard setting, so no file here names it. */
const VERCEL_WORKSPACE = 'apps/website'

const dependsOnWeb = (workspace: IWorkspace): boolean => {
  const closure = new Set([workspace.manifest.name])

  for (const name of closure) {
    const manifest = findWorkspaceByName(name)?.manifest

    for (const dependency of Object.keys({ ...manifest?.dependencies, ...manifest?.devDependencies, ...manifest?.peerDependencies, ...manifest?.optionalDependencies })) {
      closure.add(dependency)
    }
  }

  return closure.has(WEB_PACKAGE)
}

const listTurboBuildTargets = (text: string): IWorkspace[] => {
  const tasks = /\bturbo run (.+)$/.exec(text)?.[1]?.split(/\s+/) ?? []
  const named = [...text.matchAll(/--filter[= ]['"]?([^\s'"]+)/g)].map((match) => match[1] ?? '').filter((filter) => !filter.startsWith('!'))

  if (!tasks.includes('build')) {
    return []
  }

  return named.length === 0 ? WORKSPACES : named.flatMap((filter) => findWorkspaceByName(filter.replace(/\.\.\.$/, '')) ?? [])
}

/** The workspaces whose app or package a command builds. */
const listBuildTargets = ({ text, cwd }: ICommand): IWorkspace[] => {
  const here = WORKSPACES.filter(({ dir }) => dir === cwd)

  if (/\b(playwright test|expo prebuild)\b/.test(text)) {
    return here
  }

  if (/\bvercel['"]? build\b/.test(text)) {
    return cwd === '' ? WORKSPACES.filter(({ dir }) => dir === VERCEL_WORKSPACE) : here
  }

  if (/\bprepare-npm-release\.ts\b/.test(text)) {
    return WORKSPACES.filter((workspace) => workspace === findWorkspaceByName('kizunasync'))
  }

  return listTurboBuildTargets(text)
}

const bringsGlue = (step: IWorkflowStep, commands: ICommand[]): boolean =>
  (step.uses?.startsWith('actions/download-artifact@') === true && step.with?.name === 'js-engine') || commands.some(({ text }) => text === 'bun run cargo:wasm')

/** The commands that build against the browser engine before the job has its wasm glue. */
const listUngluedBuilds = (): string[] => {
  let builds = 0
  const unglued = JOBS.flatMap(({ file, name, job }) => {
    let hasGlue = false

    return (job.steps ?? []).flatMap((step) => {
      const { commands } = expandCommands(listStepCommands(step))
      const web = commands.filter((command) => listBuildTargets(command).some(dependsOnWeb))

      builds += web.length
      hasGlue ||= bringsGlue(step, commands)

      return hasGlue ? [] : web.map(({ text }) => `${file} ${name} builds without the wasm glue: ${text}`)
    })
  })

  return builds === 0 ? ['no workflow step builds a workspace that imports the wasm glue'] : unglued
}

const listWrongWasmBuilds = (): string[] => {
  const crate = /'build', '-p', '([\w-]+)', '--target', 'wasm32-unknown-unknown'/.exec(readRepoFile('scripts/build-wasm.ts'))?.[1]
  const rootScripts = Object.values(readManifest('').scripts ?? {}).flatMap((body) => splitCommands(body, ''))
  const builds = [...rootScripts, ...WORKFLOW.commands].filter(({ text }) => /\bcargo build\b.*--target wasm32-unknown-unknown/.test(text))
  const wrong = builds.filter(({ text }) => [...text.matchAll(/ -p ([\w-]+)/g)].map((match) => match[1]).join() !== crate)

  return crate === undefined || builds.length === 0 ? ['no wasm crate or no wasm cargo build was found'] : wrong.map(({ text }) => `builds another crate than ${crate}: ${text}`)
}

const substitute = (template: string, scope: string, values: Record<string, unknown>): string =>
  template.replaceAll(new RegExp(`\\$\\{\\{\\s*${scope}\\.([\\w-]+)\\s*\\}\\}`, 'g'), (_, key: string) => String(values[key] ?? ''))

/** The rust-cache `shared-key` templates a step uses, directly or through a local composite action. */
const listCacheKeys = (step: IWorkflowStep): string[] => {
  if (step.uses?.startsWith('Swatinem/rust-cache@') === true) {
    return [String(step.with?.['shared-key'] ?? '')]
  }

  if (step.uses?.startsWith('./') !== true) {
    return []
  }
  const action = Bun.YAML.parse(readRepoFile(posix.join(step.uses, 'action.yml'))) as { inputs?: Record<string, { default?: string }>; runs: { steps: IWorkflowStep[] } }
  const defaults = Object.fromEntries(Object.entries(action.inputs ?? {}).map(([input, { default: value }]) => [input, value]))

  return action.runs.steps.flatMap(listCacheKeys).map((key) => substitute(key, 'inputs', { ...defaults, ...step.with }))
}

/** A conditional key, `condition && 'name' || ''`, can only ever be one of its quoted names. */
const listKeyNames = (key: string): string[] => {
  if (!key.includes('${{')) {
    return key === '' ? [] : [key]
  }
  const names = [...key.matchAll(/(?:&&|\|\|)\s*'([^']+)'/g)].map((match) => match[1] ?? '')

  return names.length === 0 ? [`unreadable ${key}`] : names
}

const listJobCaches = ({ job }: IWorkflowEntry): Array<{ key: string; release: string }> => {
  const templates = (job.steps ?? []).flatMap(listCacheKeys)

  return listMatrixLegs(job).flatMap((leg) => {
    const release = /^ubuntu-([\d.]+|latest)/.exec(substitute(job['runs-on'] ?? '', 'matrix', leg))?.[1]

    return release === undefined ? [] : templates.flatMap((template) => listKeyNames(substitute(template, 'matrix', leg))).map((key) => ({ key, release }))
  })
}

const listSharedAcrossReleases = (): string[] => {
  const releases = new Map<string, Set<string>>()

  for (const { key, release } of JOBS.flatMap(listJobCaches)) {
    releases.set(key, (releases.get(key) ?? new Set()).add(release))
  }
  const crossed = [...releases].filter(([key, seen]) => seen.size > 1 || key.startsWith('unreadable '))

  return releases.size === 0 ? ['no Rust cache key was found'] : crossed.map(([key, seen]) => `shared-key ${key} is used on Ubuntu ${[...seen].sort().join(' and ')}`)
}

const listUnlimitedJobs = (): string[] =>
  JOBS.filter(({ job }) => job.steps !== undefined && job['timeout-minutes'] === undefined).map(({ file, name }) => `${file} ${name} has no time limit`)

test('every workflow job is set up for the work it does', () => {
  expect([...listUngluedBuilds(), ...listWrongWasmBuilds(), ...listSharedAcrossReleases(), ...listUnlimitedJobs()]).toEqual([])
})
