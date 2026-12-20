/** For repository checks: the repository root and the files git tracks under it. */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const REPO_ROOT = join(import.meta.dir, '../../../..')

/** Tracked paths that match the git pathspecs, relative to the repository root. */
export function listTrackedFiles(...pathspecs: string[]): string[] {
  return execFileSync('git', ['ls-files', '-z', '--', ...pathspecs], { cwd: REPO_ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((file) => file.length > 0)
}

export function readRepoFile(path: string): string {
  return readFileSync(join(REPO_ROOT, path), 'utf8')
}
