/// <reference types="bun" />
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { expect, test } from 'bun:test'
import { listRepositoryFiles, listWorkspaces, readRepoText, readRootManifest, REPO_ROOT, type IManifest, type IWorkspace } from './lib/repository'

interface ICommand {
  source: string
  text: string
  env?: Record<string, unknown>
}

interface IWorkflow {
  jobs: Record<string, { steps?: { run?: string; env?: Record<string, unknown> }[] }>
}

interface ITurboConfig {
  tasks?: Record<string, { cache?: boolean; dependsOn?: string[] }>
}

interface ILockfile {
  workspaces: Record<string, IManifest>
  packages: Record<string, [string, ...unknown[]]>
}

const ROOT: IWorkspace = { dir: '.', manifest: readRootManifest() }
const WORKSPACES = listWorkspaces()
const MANIFESTS = [ROOT, ...WORKSPACES]
const LOCKFILE = Bun.JSONC.parse(readRepoText('bun.lock')) as ILockfile
const COMMAND_BREAK = /&&|\|\||;|\n/

const listScripts = (): (ICommand & { dir: string })[] =>
  MANIFESTS.flatMap(({ dir, manifest }) => Object.entries(manifest.scripts ?? {}).map(([name, text]) => ({ dir, source: `${dir}/package.json ${name}`, text })))

// MARK: - Programs

/** What a script may start without a manifest declaring it. */
const PREREQUISITES: Record<string, string> = {
  bun: 'CONTRIBUTING.md: the package manager and runtime',
  bunx: 'ships with Bun',
  node: 'package.json engines; vue-tsc runs under Node',
  npm: 'ships with Node; packs and publishes the package',
  git: 'the checkout',
  bash: 'runs the shell scripts',
  env: 'POSIX',
  rm: 'POSIX',
  tar: 'POSIX; unpacks the npm tarball',
  gh: 'the maintainer script that stores the release secrets',
  cargo: 'CONTRIBUTING.md: the Rust toolchain',
  swift: 'the Swift package tests',
  docker: 'CONTRIBUTING.md: the local Supabase stack',
  pg_dump: 'the compatibility run, when KSYNC_DB_CONTAINER names no container',
}
const SHELL_BUILTINS = new Set(['[', 'export'])
const LEADING_ASSIGNMENTS = /^(?:[A-Za-z_]\w*=(?:\$\([^)]*\)|"[^"]*"|'[^']*'|[^\s"']*)\s*)+/
const SPAWN_CALL = /\b(?:spawnSync|execFileSync|Bun\.spawn)\(\s*\[?\s*['"]([^'"\s]+)['"]/g
const BUNX_ARGUMENT = /['"]bunx['"],\s*\[\s*['"]([^'"]+)['"]/g
const RUN_CALL = /(?<!function )\brunInDirectory\([^,()]+,\s*([^()\n]+)\)/g

function listCommandPrograms(command: string): string[] {
  const text = command.trim().replace(LEADING_ASSIGNMENTS, '')
  const [program = '', ...words] = text.split(/\s+/)

  if (program === '') {
    return []
  }
  if (program === 'env') {
    return [program, ...listCommandPrograms(text.replace(/^env(\s+-u\s+\S+)*\s*/, ''))]
  }
  if (program === 'exits') {
    return [program, ...[...text.matchAll(/'([^']*)'/g)].flatMap((quoted) => listPrograms(quoted[1]!))]
  }
  if (program === 'dotenv') {
    return [program, ...listCommandPrograms(text.slice(text.indexOf(' -- ') + ' -- '.length))]
  }
  return program === 'bunx' ? [program, words.find((word) => !word.startsWith('-'))!] : [program]
}

function listPrograms(script: string): string[] {
  const substitutions = [...script.matchAll(/\$\(([^()]*)\)/g)].map((match) => match[1]!)

  return [...script.split(COMMAND_BREAK), ...substitutions].flatMap(listCommandPrograms)
}

/** The first word of the command `expression` stands for, through the constants and the local functions of `source`. */
function resolveCommandWords(source: string, expression: string): string[] {
  const literal = /^['"`]([^'"`\s$]+)/.exec(expression)?.[1]

  if (literal !== undefined) {
    return [literal]
  }
  const name = /^(?:`\$\{)?(\w+)/.exec(expression)?.[1]
  const constant = new RegExp(`\\bconst ${name} = (.+)`).exec(source)?.[1]

  if (constant !== undefined) {
    return resolveCommandWords(source, constant)
  }
  const body = new RegExp(`\\bfunction ${name}\\([\\s\\S]*?\\n}`).exec(source)?.[0] ?? ''

  return [...body.matchAll(/^\s*return (.+)$/gm)].flatMap((returned) => resolveCommandWords(source, returned[1]!))
}

function listSpawnedPrograms(source: string): string[] {
  const literals = [...source.matchAll(SPAWN_CALL), ...source.matchAll(BUNX_ARGUMENT)].map((match) => match[1]!)

  return [...new Set([...literals, ...[...source.matchAll(RUN_CALL)].flatMap((call) => resolveCommandWords(source, call[1]!))])]
}

function listBins(dir: string, manifest: IManifest): string[] {
  return Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies }).flatMap((dependency) => {
    const installed = join(REPO_ROOT, dir, 'node_modules', dependency, 'package.json')

    if (!existsSync(installed)) {
      return []
    }
    const { bin } = JSON.parse(readFileSync(installed, 'utf8')) as { bin?: string | Record<string, string> }

    return typeof bin === 'string' ? [dependency.split('/').at(-1)!] : Object.keys(bin ?? {})
  })
}

test('every program a script starts is declared', () => {
  const started = [
    ...listScripts().flatMap(({ dir, source, text }) => listPrograms(text).map((program) => ({ dir, source, program }))),
    ...listRepositoryFiles(':(glob)scripts/**/*.ts').flatMap((file) => listSpawnedPrograms(readRepoText(file)).map((program) => ({ dir: '.', source: file, program }))),
  ].filter(({ program }) => !SHELL_BUILTINS.has(program))
  const bins = new Map(MANIFESTS.map(({ dir, manifest }) => [dir, new Set(listBins(dir, manifest))]))
  const isDeclared = ({ dir, program }: { dir: string; program: string }): boolean =>
    program in PREREQUISITES || bins.get(dir)!.has(program) || bins.get('.')!.has(program) || (program.includes('/') && existsSync(join(REPO_ROOT, dir, program)))

  expect(started.filter((entry) => !isDeclared(entry)).map((entry) => `${entry.source}: ${entry.program}`)).toEqual([])
  expect(Object.keys(PREREQUISITES).filter((prerequisite) => !started.some((entry) => entry.program === prerequisite))).toEqual([])
})

// MARK: - Next.js commands

const NEXT_COMMAND = /(?:^|[\s/'"])(next dev|next build|vercel"? build)\b/
const PINNED_BUILD = /(?:^|[\s'"])NODE_ENV=production\s(?:.*[\s/])?(?:next|vercel"?) build\b/

/** Every tracked manifest, a workspace or not. */
function listManifestScripts(): ICommand[] {
  return listRepositoryFiles('package.json', '*/package.json').flatMap((file) =>
    Object.entries((JSON.parse(readRepoText(file)) as IManifest).scripts ?? {}).map(([name, text]) => ({ source: `${file} ${name}`, text })),
  )
}

function listWorkflowSteps(): ICommand[] {
  return listRepositoryFiles('.github/workflows/*.yml').flatMap((file) =>
    Object.values((Bun.YAML.parse(readRepoText(file)) as IWorkflow).jobs)
      .flatMap((job) => job.steps ?? [])
      .map((step) => ({ source: file, text: step.run ?? '', env: step.env })),
  )
}

/** A step's own `env` replaces whatever the runner's shell exports, as a prefix on the command does. */
function findNextFaults({ source, text, env }: ICommand, kind: string): string[] {
  const bundler = kind.startsWith('next') && !text.includes('--webpack') ? [`${source}: ${kind} names no --webpack`] : []
  const isPinned = PINNED_BUILD.test(text) || env?.NODE_ENV === 'production'

  return [...bundler, ...(kind.endsWith('build') && !isPinned ? [`${source}: ${kind} runs without NODE_ENV=production`] : [])]
}

test('every next command names its bundler and production builds pin NODE_ENV', () => {
  const commands = [...listManifestScripts(), ...listWorkflowSteps()].flatMap((command) =>
    command.text.split(COMMAND_BREAK).flatMap((part) => {
      const kind = NEXT_COMMAND.exec(part)?.[1]?.replace('"', '')

      return kind === undefined ? [] : [{ kind, command: { ...command, text: part } }]
    }),
  )

  expect([...new Set(commands.map(({ kind }) => kind))].sort()).toEqual(['next build', 'next dev', 'vercel build'])
  expect(commands.length).toBeGreaterThanOrEqual(6)
  expect(commands.filter(({ kind }) => kind.endsWith('build')).length).toBeGreaterThanOrEqual(3)
  expect(commands.flatMap(({ kind, command }) => findNextFaults(command, kind))).toEqual([])
})

// MARK: - Root scripts

test('root dev starts every workspace that has a dev script', () => {
  const filters = [...ROOT.manifest.scripts!.dev!.matchAll(/--filter=(?:\.\/)?([^\s']+)/g)].map((match) => new Bun.Glob(match[1]!))
  const developed = WORKSPACES.filter(({ manifest }) => manifest.scripts?.dev !== undefined).map(({ dir }) => dir)
  const turbo = JSON.parse(readRepoText('turbo.json')) as ITurboConfig
  const stack = WORKSPACES.find(({ manifest }) => manifest.name === '@kizunasync/supabase-pack')

  expect(developed.length).toBeGreaterThanOrEqual(6)
  expect(developed.filter((dir) => filters.some((filter) => filter.match(dir)))).toEqual(developed)
  expect(turbo.tasks?.dev?.dependsOn).toContain('@kizunasync/supabase-pack#start')
  expect(stack?.manifest.scripts?.start).toBeString()
})

test('no script is an implicit hook of another', () => {
  const hooks = MANIFESTS.flatMap(({ dir, manifest: { scripts = {} } }) =>
    Object.keys(scripts).flatMap((name) => [`pre${name}`, `post${name}`].filter((hook) => hook in scripts).map((hook) => `${dir}: ${hook} runs with ${name}`)),
  )

  expect(hooks).toEqual([])
})

// MARK: - Clean

/** Where each build tool or release script writes, by the command or the workspace that runs it. */
const BUILD_OUTPUTS: { isBuiltBy: (dir: string, script: string) => boolean; outputs: string[] }[] = [
  { isBuiltBy: (_, script) => /\bnext build\b/.test(script), outputs: ['.next'] },
  { isBuiltBy: (_, script) => /\bvite build\b|build-package\.ts\b/.test(script), outputs: ['dist'] },
  { isBuiltBy: (dir) => dir === 'packages/kizunasync', outputs: ['dist', 'pack'] },
  { isBuiltBy: (dir) => dir === '.', outputs: ['dist/npm', 'dist/binaries'] },
]

function writeFixture(path: string, text = ''): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function findCleanFaults({ dir, manifest }: IWorkspace, stubs: string): string[] {
  const script = manifest.scripts!.build!
  const outputs = BUILD_OUTPUTS.filter((tool) => tool.isBuiltBy(dir, script)).flatMap((tool) => tool.outputs)

  if (outputs.length === 0) {
    return [`${dir}: no known output for "${script}"`]
  }
  const folder = mkdtempSync(join(stubs, 'workspace-'))

  for (const file of ['src/keep.ts', ...outputs.map((output) => `${output}/built.js`)]) {
    writeFixture(join(folder, file))
  }
  spawnSync('bash', ['-c', manifest.scripts?.clean ?? ':'], { cwd: folder, env: { ...process.env, PATH: `${stubs}${delimiter}${process.env.PATH}` } })

  const kept = existsSync(join(folder, 'src/keep.ts')) ? [] : [`${dir}: clean removes the sources`]

  return [...kept, ...outputs.filter((output) => existsSync(join(folder, output))).map((output) => `${dir}: clean leaves ${output}`)]
}

test('clean removes every build output', () => {
  const built = MANIFESTS.filter(({ manifest }) => manifest.scripts?.build !== undefined && !/\bcargo build\b/.test(manifest.scripts.build))
  const stubs = mkdtempSync(join(tmpdir(), 'kizunasync-clean-'))

  try {
    writeFileSync(join(stubs, 'turbo'), '#!/bin/sh\n', { mode: 0o755 })

    expect(built.length).toBeGreaterThanOrEqual(11)
    expect(built.flatMap((workspace) => findCleanFaults(workspace, stubs))).toEqual([])
  } finally {
    rmSync(stubs, { recursive: true, force: true })
  }
})

// MARK: - Lockfile

const LOCKED_FIELDS = ['name', 'version', 'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const

/** Bun records no version for the root workspace, and no empty dependency table. */
function pickLockedFields(manifest: IManifest | undefined, dir: string): Record<string, unknown> {
  const fields = LOCKED_FIELDS.filter((field) => dir !== '' || field !== 'version').map((field) => [field, manifest?.[field]] as const)

  return Object.fromEntries(fields.filter(([, value]) => value !== undefined && Object.keys(value).length > 0))
}

test('the lockfile describes every workspace as its manifest does', () => {
  const manifests = new Map(MANIFESTS.map(({ dir, manifest }) => [dir === '.' ? '' : dir, manifest]))
  const directories = [...manifests.keys()].sort()

  expect(Object.keys(LOCKFILE.workspaces).sort()).toEqual(directories)
  expect(directories.map((dir) => ({ dir, ...pickLockedFields(LOCKFILE.workspaces[dir], dir) }))).toEqual(directories.map((dir) => ({ dir, ...pickLockedFields(manifests.get(dir), dir) })))
})

// MARK: - Shipped imports

const SOURCE_FILE = /\.(tsx?|jsx?|mjs)$/
const UNSHIPPED = /\.(test|spec|config)\.|\.d\.ts$|(^|\/)(tests?|conformance|scripts|testing|harness|generated|happydom)\/|(^|\/)happydom\.ts$|^lib\/doc-snippets-fixtures\/|^spec\/cursor-token-cases\.ts$/
const BUILT_IN = /^(node|bun):|^bun$|^[./#]|^@\//

function listUndeclaredImports({ dir, manifest }: IWorkspace, files: string[]): string[] {
  const isApplication = manifest.private === true && /^(apps|examples)\//.test(dir)
  const declared = new Set([manifest.name, ...Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies, ...(isApplication ? manifest.devDependencies : {}) })])

  return files.flatMap((file) => {
    const loader = file.endsWith('x') ? 'tsx' : file.endsWith('ts') ? 'ts' : 'js'

    return new Bun.Transpiler({ loader })
      .scanImports(readRepoText(file))
      .filter(({ path }) => !BUILT_IN.test(path) && !builtinModules.includes(path))
      .map(({ path }) => path.split('/').slice(0, path.startsWith('@') ? 2 : 1).join('/'))
      .filter((name) => !declared.has(name))
      .map((name) => `${file}: ${name}`)
  })
}

test('shipped source imports only packages its own manifest declares', () => {
  const sources = WORKSPACES.map((workspace) => ({
    workspace,
    files: listRepositoryFiles(workspace.dir).filter((file) => SOURCE_FILE.test(file) && !UNSHIPPED.test(file.slice(workspace.dir.length + 1))),
  }))

  expect(sources.flatMap(({ files }) => files).length).toBeGreaterThanOrEqual(400)
  expect(sources.flatMap(({ workspace, files }) => listUndeclaredImports(workspace, files))).toEqual([])
})

// MARK: - Expo

const readInstalled = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T
const readMajor = (range: string | undefined): string | undefined => /\d+/.exec(range ?? '')?.[0]

test('every Metro workspace pins the Expo SDK versions and declares the Babel major of Metro', () => {
  const metro = WORKSPACES.filter(({ dir }) => listRepositoryFiles(`${dir}/metro.config.*`).length > 0)

  expect(metro.map(({ dir }) => dir)).toContain('examples/todo-expo')

  for (const { dir, manifest } of metro) {
    const expo = realpathSync(join(REPO_ROOT, dir, 'node_modules/expo'))
    const bundled = readInstalled<Record<string, string>>(join(expo, 'bundledNativeModules.json'))
    const metroConfig = readInstalled<IManifest>(Bun.resolveSync('@expo/metro-config/package.json', expo))
    const declared = { ...manifest.dependencies, ...manifest.devDependencies }
    const pinned = Object.keys(declared).filter((dependency) => dependency in bundled)

    expect(pinned.length).toBeGreaterThanOrEqual(20)
    expect(Object.fromEntries(pinned.map((dependency) => [dependency, declared[dependency]]))).toEqual(Object.fromEntries(pinned.map((dependency) => [dependency, bundled[dependency]])))
    expect({ dir, babel: readMajor(declared['@babel/core']) }).toEqual({ dir, babel: readMajor(metroConfig.dependencies?.['@babel/core']) })
  }
})

// MARK: - Engine tests

const OPENS_ENGINE = /\b(createTempDatabase|testTodoSyncFlow)\(|\bcreateKizunaSync\(\s*(MEMORY_STORE\b|\{ databasePath\b)/

test('tests that open the engine are uncached and follow the addon build', () => {
  const opening = WORKSPACES.filter(({ dir }) => listRepositoryFiles(`:(glob)${dir}/**/*.test.ts`, `:(glob)${dir}/**/*.test.tsx`).some((file) => OPENS_ENGINE.test(readRepoText(file)))).map(({ dir }) => dir)
  const faults = opening.filter((dir) => {
    const path = `${dir}/turbo.json`
    const task = existsSync(join(REPO_ROOT, path)) ? (Bun.JSONC.parse(readRepoText(path)) as ITurboConfig).tasks?.test : undefined

    return task?.cache !== false || !task.dependsOn?.includes('kizunasync-napi#build')
  })

  expect(opening).toEqual(expect.arrayContaining(['packages/core', 'packages/react', 'packages/supabase', 'packages/supabase-pack', 'packages/vue', 'examples/todo-react', 'examples/todo-vue', 'examples/todo-expo']))
  expect(faults).toEqual([])
})

// MARK: - Shared ranges

const EXCEPTIONS: { workspace: string; dependency: string; reason: string }[] = [
  ...['typescript', 'react', 'react-dom', '@types/react', '@babel/core'].map((dependency) => ({ workspace: 'examples/todo-expo', dependency, reason: 'the Expo SDK decides it' })),
  { workspace: 'examples/todo-vue', dependency: 'typescript', reason: 'vue-tsc needs typescript/lib/tsc' },
  { workspace: 'examples/todo-expo', dependency: '@types/node', reason: 'the Node line of the Expo SDK' },
]

test('every shared dependency has one range across the workspaces', () => {
  const declared = MANIFESTS.flatMap(({ dir, manifest }) =>
    [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies].flatMap((table) => Object.entries(table ?? {})).map(([dependency, range]) => ({ dir, dependency, range })),
  )
  const isException = (entry: { dir: string; dependency: string }): boolean => EXCEPTIONS.some(({ workspace, dependency }) => workspace === entry.dir && dependency === entry.dependency)
  const shared = new Map<string, typeof declared>()

  for (const entry of declared.filter((candidate) => !isException(candidate))) {
    shared.set(entry.dependency, [...(shared.get(entry.dependency) ?? []), entry])
  }
  const split = [...shared.values()].filter((entries) => new Set(entries.map((entry) => entry.range)).size > 1)
  const expired = EXCEPTIONS.filter(({ workspace, dependency }) => {
    const own = declared.find((entry) => entry.dir === workspace && entry.dependency === dependency)?.range
    const others = shared.get(dependency)?.map((entry) => entry.range) ?? []

    return own === undefined || others.length === 0 || others.includes(own)
  })

  expect(split.map((entries) => entries.map((entry) => `${entry.dir} ${entry.dependency} ${entry.range}`))).toEqual([])
  expect(expired).toEqual([])
  expect(Object.keys(LOCKFILE.packages).filter((key) => /(^|\/)@supabase\/supabase-js$/.test(key))).toEqual(['@supabase/supabase-js'])
})
