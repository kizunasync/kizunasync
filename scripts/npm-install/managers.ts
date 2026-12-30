/** What each package manager runs to give an app `kizunasync`: the one-shot command, the install, and the two ways to start something in the project. */

import { copyFixtures, buildManifest, readPinnedSpec, writeProjectFiles } from './project'
import { expectOutput, run, type TEnv } from './shell'

/** The versions this test starts; npm and Bun are the ones already running. Deno falls back to this one when `PATH` has none. */
const PINNED = {
  pnpm: '12.30.1',
  yarn: '4.19.0',
  deno: '2.9.10',
}

export const MANAGER_NAMES = ['npm', 'pnpm', 'yarn', 'bun', 'deno'] as const

export type TManagerName = (typeof MANAGER_NAMES)[number]

interface IManager {
  /** The command the docs give to run `kizunasync` without installing it. */
  oneShot: (spec: string) => string[]

  install: (specs: string[]) => string[]

  /** Starts a script of the project. */
  script: (file: string) => string[]

  /** Starts the installed `kizunasync` command. */
  installed: string[]

  /** Project files that switch off the manager's minimum release age, for an install from npm. */
  ageSettings?: Record<string, string>
}

const PNPM = ['npx', '--yes', `pnpm@${PINNED.pnpm}`]

const YARN = ['npx', '--yes', '-p', `@yarnpkg/cli-dist@${PINNED.yarn}`, 'yarn']

function startDeno(): string[] {
  return Bun.which('deno') === null ? ['npx', '--yes', `deno@${PINNED.deno}`] : ['deno']
}

const MANAGERS: Record<TManagerName, () => IManager> = {
  npm: () => ({
    oneShot: (spec) => ['npx', '--yes', spec, '--version'],
    install: (specs) => ['npm', 'install', ...specs],
    script: (file) => ['node', file],
    installed: ['npx', '--no', '--', 'kizunasync'],
  }),
  pnpm: () => ({
    oneShot: (spec) => [...PNPM, 'dlx', spec, '--version'],
    install: (specs) => [...PNPM, 'add', ...specs],
    script: (file) => ['node', file],
    installed: [...PNPM, 'exec', 'kizunasync'],
    ageSettings: { 'pnpm-workspace.yaml': 'minimumReleaseAge: 0\n' },
  }),
  yarn: () => ({
    oneShot: (spec) => [...YARN, 'dlx', spec, '--version'],
    install: (specs) => [...YARN, 'add', ...specs],
    script: (file) => [...YARN, 'node', file],
    installed: [...YARN, 'kizunasync'],
    ageSettings: { '.yarnrc.yml': 'npmMinimalAgeGate: 0\n' },
  }),
  bun: () => ({
    oneShot: (spec) => [process.execPath, 'x', spec, '--version'],
    install: (specs) => [process.execPath, 'add', ...specs],
    script: (file) => [process.execPath, file],
    installed: [process.execPath, 'run', 'kizunasync'],
  }),
  deno: () => {
    const deno = startDeno()

    return {
      oneShot: (spec) => [...deno, 'run', '-A', `npm:${spec}`, '--version'],
      install: (specs) => [...deno, 'install', ...specs.map((spec) => `npm:${spec}`)],
      script: (file) => [...deno, 'run', '-A', file],
      installed: [...deno, 'run', '-A', 'npm:kizunasync'],
    }
  },
}

export interface IManagerRun {
  name: TManagerName

  /** The folder the project of this manager is created in. */
  project: string

  env: TEnv
  version: string
  isFromNpm: boolean
}

/** Runs the one-shot command, installs `kizunasync` in a new project, then runs the client program and the installed command. */
export async function testManager({ name, project, env, version, isFromNpm }: IManagerRun): Promise<void> {
  const manager = MANAGERS[name]()
  const command = (args: string[]) => ({ args, cwd: project, env })
  const specs = [`kizunasync@${version}`, readPinnedSpec('packages/supabase', '@supabase/supabase-js'), readPinnedSpec('packages/react', 'react'), readPinnedSpec('packages/vue', 'vue')]

  copyFixtures(project, ['client.mjs', 'scenario.mjs'])
  writeProjectFiles(project, isFromNpm ? manager.ageSettings ?? {} : {})

  await expectOutput(command(manager.oneShot(`kizunasync@${version}`)), `it did not print ${version}`, (stdout) => stdout.split('\n').some((line) => line.trim() === version))
  writeProjectFiles(project, { 'package.json': buildManifest() })
  await run(command(manager.install(specs)))
  await run(command(manager.script('client.mjs')))
  await expectOutput(command([...manager.installed, 'mock', 'seed', '--table', 'todos', '--dry-run']), 'it printed no SQL', (stdout) => /insert into/i.test(stdout))
}
