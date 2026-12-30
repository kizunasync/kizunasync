/** The published package as an app builds it: type-checked, bundled by Vite and run in Chrome, and exported by Expo. */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { copyFixtures, buildManifest, readPinnedSpec, toJson, writeProjectFiles } from './project'
import { capture, CommandFailure, run, type ICommand, type TEnv } from './shell'

export interface IAppsRun {
  /** The folder the three app projects are created in. */
  folder: string

  env: TEnv
  version: string
}

type TReport = (label: string, part: () => Promise<void>) => Promise<boolean>

/** A new project in `folder` with `specs` installed by npm. */
async function installProject(folder: string, env: TEnv, specs: string[], manifest: Record<string, unknown> = {}): Promise<void> {
  writeProjectFiles(folder, { 'package.json': buildManifest(manifest) })
  await run({ args: ['npm', 'install', ...specs], cwd: folder, env })
}

// MARK: - Types

/** The compiler options of Vite's `react-ts` template, with `skipLibCheck` off so the published declarations are checked. */
const VITE_OPTIONS = {
  target: 'ES2023',
  lib: ['ES2023', 'DOM'],
  module: 'ESNext',
  moduleResolution: 'bundler',
  types: [],
  jsx: 'react-jsx',
  allowImportingTsExtensions: true,
  verbatimModuleSyntax: true,
  moduleDetection: 'force',
  noEmit: true,
  strict: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  erasableSyntaxOnly: true,
  noFallthroughCasesInSwitch: true,
  skipLibCheck: false,
}

const NODE_OPTIONS = { ...VITE_OPTIONS, module: 'nodenext', moduleResolution: 'nodenext', allowImportingTsExtensions: false }

const COMPILES = [
  { file: 'every-subpath.mts', compilerOptions: VITE_OPTIONS },
  { file: 'compiled-subpaths.mts', compilerOptions: NODE_OPTIONS },
]

function listTypeSpecs(version: string): string[] {
  return [
    `kizunasync@${version}`,
    readPinnedSpec('packages/supabase', '@supabase/supabase-js'),
    readPinnedSpec('packages/react', 'react'),
    readPinnedSpec('packages/react', '@types/react'),
    readPinnedSpec('packages/vue', 'vue'),
    readPinnedSpec('.', 'typescript'),
    readPinnedSpec('examples/todo-expo', 'expo'),
    readPinnedSpec('examples/todo-expo', 'react-native'),
    readPinnedSpec('examples/todo-expo', 'expo-file-system'),
    readPinnedSpec('packages/expo', 'expo-modules-core'),
    readPinnedSpec('packages/expo', 'expo-asset'),
    readPinnedSpec('packages/expo', '@react-native-community/netinfo'),
  ]
}

/** One entry per compiler message, its indented continuation lines included. */
function splitMessages(output: string): string[] {
  return output.split(/\r?\n(?=\S)/).filter((message) => /error TS\d+/.test(message))
}

/** A message about the published package, about the compiled file, or about the compile as a whole. */
function isOurs(message: string, file: string): boolean {
  const path = message.replaceAll('\\', '/')

  return path.startsWith('node_modules/kizunasync/') || path.startsWith(file) || path.startsWith('error TS')
}

/** Type-checks `file` and returns the report of its failure, when it has one. */
async function compile(project: string, env: TEnv, file: string): Promise<string[]> {
  const command = { args: ['npx', '--no', '--', 'tsc', '-p', `tsconfig.${file}.json`, '--pretty', 'false'], cwd: project, env }
  const { code, output } = await capture(command)
  const messages = splitMessages(output)
  const ours = messages.filter((message) => isOurs(message, file))

  if (code !== 0 && messages.length === 0) {
    throw new CommandFailure(command, `exit code: ${code}, and tsc printed no message`, output)
  }
  console.log(`${file}: ${messages.length} compiler messages, ${ours.length} about kizunasync`)

  return ours.length === 0 ? [] : [new CommandFailure(command, `exit code: ${code}`, ours.join('\n')).message]
}

async function testTypes({ folder, env, version }: IAppsRun): Promise<void> {
  const project = join(folder, 'types')

  await installProject(project, env, listTypeSpecs(version))
  copyFixtures(project, COMPILES.map(({ file }) => `types/${file}`))

  const failures: string[] = []

  for (const { file, compilerOptions } of COMPILES) {
    writeProjectFiles(project, { [`tsconfig.${file}.json`]: toJson({ compilerOptions, files: [file] }) })
    failures.push(...(await compile(project, env, file)))
  }
  if (failures.length > 0) {
    throw new Error(failures.join('\n'))
  }
}

// MARK: - Vite

async function openInChrome(project: string, env: TEnv): Promise<void> {
  const dist = join(project, 'dist')
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url)
      const file = join(dist, pathname === '/' ? 'index.html' : pathname)

      return existsSync(file) ? new Response(Bun.file(file)) : new Response(null, { status: 404 })
    },
  })

  try {
    await run({ args: ['node', 'browser.mjs', `http://127.0.0.1:${server.port}/`], cwd: project, env })
  } finally {
    await server.stop(true)
  }
}

async function testVite({ folder, env, version }: IAppsRun): Promise<void> {
  const project = join(folder, 'vite')

  await installProject(project, env, [`kizunasync@${version}`, readPinnedSpec('examples/todo-react', 'vite'), readPinnedSpec('packages/web', '@playwright/test', 'playwright-core')])
  copyFixtures(project, ['scenario.mjs', 'vite/index.html', 'vite/main.js', 'vite/browser.mjs'])
  await run({ args: ['npx', '--no', '--', 'vite', 'build'], cwd: project, env })
  await openInChrome(project, env)
}

// MARK: - Expo

function listExpoSpecs(version: string): string[] {
  return [
    `kizunasync@${version}`,
    ...['expo', 'react', 'react-native', 'expo-file-system', 'react-native-url-polyfill', '@react-native-async-storage/async-storage', '@supabase/supabase-js'].map((name) => readPinnedSpec('examples/todo-expo', name)),
    readPinnedSpec('packages/expo', 'expo-modules-core'),
    readPinnedSpec('packages/expo', '@react-native-community/netinfo'),
  ]
}

interface IExpoExport {
  project: string

  /** The export that exited 0, and everything it printed. */
  command: ICommand

  output: string
}

/** Fails unless the export lists a bundle file for both native platforms. */
function assertBundles({ project, command, output }: IExpoExport): void {
  const dist = join(project, 'dist')
  const metadata = join(dist, 'metadata.json')

  if (!existsSync(metadata)) {
    throw new CommandFailure(command, 'exit code: 0, but expo export wrote no dist/metadata.json', output)
  }
  const { fileMetadata } = JSON.parse(readFileSync(metadata, 'utf8')) as { fileMetadata: Record<string, { bundle?: string } | undefined> }

  for (const platform of ['android', 'ios']) {
    const bundle = fileMetadata[platform]?.bundle

    if (bundle === undefined || !existsSync(join(dist, bundle))) {
      throw new CommandFailure(command, `exit code: 0, but expo export wrote no ${platform} bundle`, output)
    }
  }
}

async function testExpo({ folder, env, version }: IAppsRun): Promise<void> {
  const project = join(folder, 'expo')

  await installProject(project, env, listExpoSpecs(version), { main: 'App.tsx' })
  copyFixtures(project, ['expo/App.tsx', 'expo/app.json'])

  const command = { args: ['npx', '--no', '--', 'expo', 'export', '--platform', 'android', '--platform', 'ios'], cwd: project, env }
  const { code, output } = await capture(command)

  if (code !== 0) {
    throw new CommandFailure(command, `exit code: ${code}`, output)
  }
  assertBundles({ project, command, output })
}

export async function testApps(context: IAppsRun, report: TReport): Promise<void> {
  await report('types', () => testTypes(context))
  await report('vite', () => testVite(context))
  await report('expo', () => testExpo(context))
}
