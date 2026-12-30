/** How the repository-wide tests read the files and the workspaces of the checkout. */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const REPO_ROOT = resolve(import.meta.dir, '../..')

export interface IManifest {
  name?: string
  version?: string
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  workspaces?: string[]
  private?: boolean
}

export interface IWorkspace {
  dir: string
  manifest: IManifest
}

export function readRepoText(file: string): string {
  return readFileSync(join(REPO_ROOT, file), 'utf8')
}

/** Tracked files and new files git does not ignore, limited to `patterns`. */
export function listRepositoryFiles(...patterns: string[]): string[] {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...patterns], { cwd: REPO_ROOT, encoding: 'utf8' })

  return listed.split('\0').filter((file) => file !== '' && existsSync(join(REPO_ROOT, file)))
}

/** The files of the index that are on disk. */
export function listTrackedFiles(): string[] {
  const listed = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8' })

  return listed.split('\0').filter((file) => file !== '' && existsSync(join(REPO_ROOT, file)))
}

export function readRootManifest(): IManifest {
  return JSON.parse(readRepoText('package.json')) as IManifest
}

/** Every directory with a package.json that the root `workspaces` globs match. */
export function listWorkspaces(): IWorkspace[] {
  const globs = readRootManifest().workspaces ?? []
  const files = globs.flatMap((glob) => [...new Bun.Glob(`${glob}/package.json`).scanSync({ cwd: REPO_ROOT })])

  return files.sort().map((file) => ({ dir: dirname(file), manifest: JSON.parse(readRepoText(file)) as IManifest }))
}
