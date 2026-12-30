/// <reference types="bun" />
import { existsSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { expect, test } from 'bun:test'
import { listRepositoryFiles, listWorkspaces, readRepoText, REPO_ROOT } from './lib/repository'

interface ITurboTasks {
  tasks: Record<string, { inputs?: string[]; dependsOn?: string[] }>
}

const TASK = 'kizunasync-cargo#test'
const ROOT_FILES = ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml']
const PARENT_LITERAL = /"((?:[^"\\\n]|\\.)*\.\.\/(?:[^"\\\n]|\\.)*)"/g
const ONLY_PARENTS = /^[./]*$/

/** Every literal of the crates that climbs to a file or folder; a literal of dots alone is a base to join, not a read. */
function listReadPaths(): string[] {
  return listRepositoryFiles('crates/**/*.rs', 'crates/**/*.toml').flatMap((file) => {
    const crate = file.split('/').slice(0, 2).join('/')
    const bases = [dirname(file), crate, `${crate}/src`]

    return [...readRepoText(file).matchAll(PARENT_LITERAL)]
      .filter((literal) => !ONLY_PARENTS.test(literal[1]!))
      .flatMap((literal) => bases.map((base) => join(REPO_ROOT, base, literal[1]!)))
      .filter((path) => existsSync(path))
      .map((path) => relative(REPO_ROOT, path))
  })
}

/** The `path` of every dependency and `[patch]` entry under `table`. */
function listDependencyPaths(table: object, key = ''): string[] {
  return Object.entries(table).flatMap(([name, value]) => {
    if (typeof value !== 'object' || value === null) {
      return []
    }
    const isSource = key.endsWith('dependencies') || key.startsWith('patch.')
    const path = isSource ? (value as { path?: string }).path : undefined

    return path === undefined ? listDependencyPaths(value as object, key === 'patch' ? `patch.${name}` : name) : [path]
  })
}

function listManifestPaths(): string[] {
  return listRepositoryFiles('Cargo.toml', '**/Cargo.toml').flatMap((manifest) =>
    listDependencyPaths(Bun.TOML.parse(readRepoText(manifest)) as object).map((path) => relative(REPO_ROOT, resolve(REPO_ROOT, dirname(manifest), path))),
  )
}

/** Whether a file is hashed for the task: by one of its inputs, or by a task it depends on. */
function createKeyMatcher(): (file: string) => boolean {
  const task = (JSON.parse(readRepoText('turbo.json')) as ITurboTasks).tasks[TASK]
  const inputs = (task?.inputs ?? []).filter((input) => input !== '$TURBO_DEFAULT$').map((input) => input.replace('$TURBO_ROOT$/', ''))
  const included = inputs.filter((input) => !input.startsWith('!')).map((input) => new Bun.Glob(input))
  const excluded = inputs.filter((input) => input.startsWith('!')).map((input) => new Bun.Glob(input.slice(1)))
  const needed = (task?.dependsOn ?? []).map((dependency) => dependency.split('#')[0])
  const folders = listWorkspaces().filter((workspace) => needed.includes(workspace.manifest.name)).map((workspace) => `${workspace.dir}/`)

  return (file) => folders.some((folder) => file.startsWith(folder)) || (included.some((glob) => glob.match(file)) && !excluded.some((glob) => glob.match(file)))
}

test('the cargo test task is keyed on every file the crates read', () => {
  const read = [...new Set([...listReadPaths(), ...listManifestPaths(), ...ROOT_FILES])].sort()
  const isKeyed = createKeyMatcher()
  const files = listRepositoryFiles()
  const unkeyed = read.filter((path) => !files.filter((file) => file === path || file.startsWith(`${path}/`)).every(isKeyed))

  expect(read.length).toBeGreaterThan(60)
  expect(unkeyed).toEqual([])
})
