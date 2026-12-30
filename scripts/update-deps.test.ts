/// <reference types="bun" />
import { execSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expect, test } from 'bun:test'
import { listWorkspaces, REPO_ROOT } from './lib/repository'

const NCU_STUB = '#!/bin/sh\nprintf \'%s\\t%s\\n\' "$(pwd -P)" "$*" >> "$NCU_LOG"\n'

test('update-deps visits the root and every workspace exactly once', () => {
  const folder = mkdtempSync(join(tmpdir(), 'kizunasync-update-deps-'))
  const stub = join(folder, 'ncu')
  const log = join(folder, 'calls.log')
  const env = { ...process.env, PATH: `${folder}${delimiter}${process.env.PATH}`, NCU_LOG: log, KSYNC_SKIP_RUST: '1' }

  try {
    writeFileSync(stub, NCU_STUB)
    chmodSync(stub, 0o755)

    // A real ncu would rewrite every manifest, so the script runs only once the stub is the one that answers.
    expect(execSync('command -v ncu', { env, encoding: 'utf8' }).trim()).toBe(stub)
    expect(spawnSync('bun', ['scripts/update-deps.ts'], { cwd: REPO_ROOT, env, encoding: 'utf8' }).status).toBe(0)

    const calls = readFileSync(log, 'utf8').trim().split('\n').map((line) => line.split('\t') as [string, string])
    const workspaces = listWorkspaces()
    const names = workspaces.map((workspace) => workspace.manifest.name!).sort()

    expect(calls.map(([directory]) => directory).sort()).toEqual([REPO_ROOT, ...workspaces.map((workspace) => join(REPO_ROOT, workspace.dir))].sort())
    expect(calls.map(([, args]) => args.split('--reject ')[1]?.split(',').sort())).toEqual(calls.map(() => names))
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})
