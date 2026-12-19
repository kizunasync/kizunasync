/** The new project an install test starts from, and the versions it installs beside `kizunasync`. */

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const REPO_ROOT = resolve(import.meta.dir, '../..')

interface IManifest {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

/** The `name@range` that the manifest of `workspace` declares for `name`, so this folder names no version. */
export function readPinnedSpec(workspace: string, name: string, as: string = name): string {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, workspace, 'package.json'), 'utf8')) as IManifest
  const range = manifest.dependencies?.[name] ?? manifest.devDependencies?.[name]

  if (range === undefined) {
    throw new Error(`${workspace}/package.json declares no ${name}`)
  }
  return `${as}@${range}`
}

export function writeProjectFiles(project: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true })
    writeFileSync(join(project, path), text)
  }
}

/** Copies files of this folder into `project`, under their own names. */
export function copyFixtures(project: string, fixtures: string[]): void {
  mkdirSync(project, { recursive: true })

  for (const fixture of fixtures) {
    copyFileSync(join(import.meta.dir, fixture), join(project, fixture.slice(fixture.lastIndexOf('/') + 1)))
  }
}

export function toJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

/** The manifest of a new app project. */
export function buildManifest(extra: Record<string, unknown> = {}): string {
  return toJson({ private: true, type: 'module', ...extra })
}
