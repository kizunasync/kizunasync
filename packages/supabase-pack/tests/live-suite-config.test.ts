/** A suite that reads a database must run on every `turbo` run and must not be cut off by the five-second default. */

import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { listTrackedFiles, readRepoFile, REPO_ROOT } from './support/repo'

const MIN_TIMEOUT_MS = 30_000
const USES_POSTGRES = /env(?:\.|\[\s*['"])SUPABASE_DB_URL|from\s+['"][^'"]*support\/pg['"]/

interface ITurboConfig {
  tasks?: { test?: { cache?: boolean } }
}

function listWorkspaces(): string[] {
  const { workspaces } = JSON.parse(readRepoFile('package.json')) as { workspaces: string[] }

  return workspaces
    .flatMap((entry) => (entry.endsWith('/*') ? readdirSync(join(REPO_ROOT, entry.slice(0, -2))).map((name) => `${entry.slice(0, -2)}/${name}`) : [entry]))
    .filter((workspace) => existsSync(join(REPO_ROOT, workspace, 'package.json')))
}

function findFaults(workspace: string): string[] {
  const turboPath = `${workspace}/turbo.json`
  const turbo = existsSync(join(REPO_ROOT, turboPath)) ? (Bun.JSONC.parse(readRepoFile(turboPath)) as ITurboConfig) : {}
  const { scripts = {} } = JSON.parse(readRepoFile(`${workspace}/package.json`)) as { scripts?: Record<string, string> }
  const cached = turbo.tasks?.test?.cache === false ? [] : [`${workspace}: its test task is cached`]
  const unlimited = Object.entries(scripts)
    .filter(([name, command]) => /^test(?::|$)/.test(name) && /\bbun test\b/.test(command))
    .filter(([, command]) => Number(/--timeout[ =](\d+)/.exec(command)?.[1] ?? 0) < MIN_TIMEOUT_MS)
    .map(([name]) => `${workspace}: the "${name}" script has no time limit of at least ${MIN_TIMEOUT_MS} ms`)

  return [...cached, ...unlimited]
}

describe('live suite configuration', () => {
  test('a workspace with Postgres tests never caches them and allows each 30 seconds', () => {
    const testFiles = listTrackedFiles('*.test.ts', '*.test.tsx')
    const live = listWorkspaces().filter((workspace) => testFiles.some((file) => file.startsWith(`${workspace}/`) && USES_POSTGRES.test(readRepoFile(file))))

    expect(live).not.toEqual([])
    expect(live.flatMap(findFaults)).toEqual([])
  })
})
