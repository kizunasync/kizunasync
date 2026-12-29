/// <reference types="bun" />
/**
 * Pins `scripts/set-version.ts`: one command moves every tracked version
 * literal the release rules name, and leftover copies fail the run.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, test } from 'bun:test'

const SCRIPT = resolve(import.meta.dir, 'set-version.ts')
const REPO = resolve(import.meta.dir, '..')
const TEMP_ROOTS: string[] = []

const tempRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'set-version-'))

  TEMP_ROOTS.push(root)

  return root
}

const git = (repo: string, args: string[]): void => {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })

  if (result.status !== 0) {
    throw new Error(result.stderr)
  }
}

const write = (repo: string, path: string, text: string): void => {
  mkdirSync(dirname(join(repo, path)), { recursive: true })
  writeFileSync(join(repo, path), text)
}

const stageFixture = (version: string): string => {
  const repo = tempRoot()

  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.name', 'Version test'])
  git(repo, ['config', 'user.email', 'test@example.invalid'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
  write(repo, 'package.json', `{\n  "name": "kizunasync",\n  "version": "${version}"\n}\n`)
  write(repo, 'Cargo.toml', `[workspace]\nmembers = ["crates/kizunasync-cli"]\n\n[workspace.package]\nversion = "${version}"\n`)
  write(repo, 'crates/kizunasync-cli/Cargo.toml', `[package]\nname = "kizunasync-cli"\nversion.workspace = true\n`)
  write(repo, 'Cargo.lock', `[[package]]\nname = "kizunasync-cli"\nversion = "${version}"\n\n[[package]]\nname = "serde"\nversion = "${version}"\n`)
  write(repo, 'packages/core/package.json', `{\n  "name": "@kizunasync/core",\n  "version": "${version}"\n}\n`)
  write(repo, 'bun.lock', `{\n  "workspaces": {\n    "": { "name": "kizunasync" },\n    "packages/core": {\n      "name": "@kizunasync/core",\n      "version": "${version}"\n    }\n  },\n  "packages": {\n    "left-pad": ["left-pad@${version}", "", {}, "sha512-test"]\n  }\n}\n`)
  write(repo, 'packages/supabase-pack/supabase/migrations/0001.sql', `select '${version}';\nselect '11.0.0';\nselect '1.0.0-rc.1';\nselect '1.0.01';\n`)
  write(repo, 'crates/kizunasync-cli/tests/golden/panel.txt', `Pack ${version}\n`)
  write(repo, 'docs/cli.md', `Install ${version}.\nKeep 11.0.0 and 1.0.0-rc.1 and 1.0.01.\nPolyForm Shield 1.0.0\n`)
  write(repo, 'skills/kizunasync/SKILL.md', `KizunaSync ${version} reads config.\n`)
  write(repo, 'packages/core/README.md', `Version \`${version}\`.\n`)
  write(repo, 'examples/todo-expo/README.md', `npx kizunasync@${version} init\n`)
  write(repo, 'crates/kizunasync-cli/README.md', `CLI ${version}\n`)
  write(repo, 'CHANGELOG.md', `## [${version}] - 2026-12-23\n`)
  write(repo, 'crates/kizunasync-cli/src/version.rs', `const PIN: &str = "${version}";\n`)
  write(repo, 'notes.txt', version === '1.0.0' ? 'decoy 11.0.0 1.0.0-rc.1 1.0.01\n' : 'decoy 11.0.0 1.0.01\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-qm', 'fixture'])

  return repo
}

const runSet = (repo: string, args: string[]): { status: number | null; stdout: string; stderr: string } => {
  const result = spawnSync('bun', [SCRIPT, ...args], { cwd: repo, encoding: 'utf8' })

  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

const read = (repo: string, path: string): string => readFileSync(join(repo, path), 'utf8')

afterEach(() => {
  for (const root of TEMP_ROOTS.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('set-version', () => {
  test('every rule rewrites the current version and leaves neighbouring literals alone', () => {
    const repo = stageFixture('1.0.0')
    const run = runSet(repo, ['2.0.0'])

    expect(run.status).toBe(0)
    expect(read(repo, 'Cargo.toml')).toContain('version = "2.0.0"')
    expect(read(repo, 'Cargo.lock')).toContain('name = "kizunasync-cli"\nversion = "2.0.0"')
    expect(read(repo, 'Cargo.lock')).toContain('name = "serde"\nversion = "1.0.0"')
    expect(read(repo, 'package.json')).toContain('"version": "2.0.0"')
    expect(read(repo, 'packages/core/package.json')).toContain('"version": "2.0.0"')
    expect(read(repo, 'bun.lock')).toContain('"version": "2.0.0"')
    expect(read(repo, 'bun.lock')).toContain('left-pad@1.0.0')
    expect(read(repo, 'packages/supabase-pack/supabase/migrations/0001.sql')).toContain("'2.0.0'")
    expect(read(repo, 'packages/supabase-pack/supabase/migrations/0001.sql')).toContain("'11.0.0'")
    expect(read(repo, 'packages/supabase-pack/supabase/migrations/0001.sql')).toContain("'1.0.0-rc.1'")
    expect(read(repo, 'packages/supabase-pack/supabase/migrations/0001.sql')).toContain("'1.0.01'")
    expect(read(repo, 'crates/kizunasync-cli/tests/golden/panel.txt')).toContain('Pack 2.0.0')
    expect(read(repo, 'docs/cli.md')).toContain('Install 2.0.0.')
    expect(read(repo, 'docs/cli.md')).toContain('Keep 11.0.0 and 1.0.0-rc.1 and 1.0.01.')
    expect(read(repo, 'docs/cli.md')).toContain('PolyForm Shield 1.0.0')
    expect(read(repo, 'skills/kizunasync/SKILL.md')).toContain('KizunaSync 2.0.0')
    expect(read(repo, 'packages/core/README.md')).toContain('`2.0.0`')
    expect(read(repo, 'examples/todo-expo/README.md')).toContain('npx kizunasync@2.0.0 init')
    expect(read(repo, 'crates/kizunasync-cli/README.md')).toContain('CLI 2.0.0')
    expect(read(repo, 'CHANGELOG.md')).toContain('## [1.0.0]')
    expect(read(repo, 'crates/kizunasync-cli/src/version.rs')).toContain('"1.0.0"')
    expect(read(repo, 'notes.txt')).toBe('decoy 11.0.0 1.0.0-rc.1 1.0.01\n')
  })

  test('a leftover whole-word copy of the old version fails and names path:line', () => {
    const repo = stageFixture('1.0.0')

    write(repo, 'notes.txt', 'still 1.0.0 here\n')
    git(repo, ['add', 'notes.txt'])
    const run = runSet(repo, ['2.0.0'])

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('notes.txt:1')
    expect(run.stderr).toContain('The old version 1.0.0 is still written in the lines above. Add a rule for them in scripts/set-version.ts or remove the literal.')
  })

  test('licence, TUS, fixture and suite literals survive 1.0.0-rc.1 to 1.0.0 to 1.0.1', () => {
    const repo = stageFixture('1.0.0-rc.1')

    write(repo, 'packages/supabase-pack/LICENSE', 'PolyForm Shield 1.0.0\n')
    write(repo, 'crates/kizunasync-remote-http/src/tus/mod.rs', 'const TUS: &str = "1.0.0";\n')
    write(repo, 'crates/kizunasync-remote-http/src/tus/tests.rs', 'assert_eq!(version, "1.0.0");\n')
    write(repo, 'packages/supabase/src/tus-client.ts', "const TUS_VERSION = '1.0.0'\n")
    write(repo, 'crates/kizunasync-cli/src/detect.rs', 'const FIXTURE: &str = "1.0.0";\n')
    write(repo, 'crates/kizunasync-cli/src/provision.rs', 'const FIXTURE: &str = "1.0.0";\n')
    write(repo, 'scripts/release-guard.sh', 'refuse "as in 1.0.0-rc.1"\n')
    write(repo, 'scripts/release-guard.test.ts', "const VERSION = '1.0.0'\n")
    write(repo, 'scripts/check-maven.test.ts', "const VERSION = '1.0.0'\n")
    write(repo, 'scripts/set-version.test.ts', "const VERSION = '1.0.0'\n")
    write(repo, 'scripts/test-compatibility.test.ts', "const VERSION = '1.0.0'\n")
    write(repo, 'README.md', 'Licensed under PolyForm Shield 1.0.0.\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'exempt literals'])

    expect(runSet(repo, ['1.0.0']).status).toBe(0)
    expect(runSet(repo, ['1.0.1']).status).toBe(0)
    expect(read(repo, 'package.json')).toContain('"version": "1.0.1"')
    expect(read(repo, 'README.md')).toContain('PolyForm Shield 1.0.0')
    expect(read(repo, 'packages/supabase-pack/LICENSE')).toContain('PolyForm Shield 1.0.0')
  })

  test('--check prints the files it would change and writes nothing', () => {
    const repo = stageFixture('1.0.0')
    const before = read(repo, 'package.json')
    const run = runSet(repo, ['--check', '2.0.0'])

    expect(run.status).toBe(0)
    expect(run.stdout).toContain('package.json')
    expect(read(repo, 'package.json')).toBe(before)
    expect(read(repo, 'Cargo.toml')).toContain('version = "1.0.0"')
  })

  test('a second move from 1.0.0-rc.1 to 1.0.0 rewrites the prerelease', () => {
    const repo = stageFixture('1.0.0-rc.1')
    const first = runSet(repo, ['1.0.0'])

    expect(first.status).toBe(0)
    expect(read(repo, 'package.json')).toContain('"version": "1.0.0"')
    expect(read(repo, 'docs/cli.md')).toContain('Install 1.0.0.')
    expect(read(repo, 'docs/cli.md')).not.toContain('1.0.0-rc.1')
  })

  test('an invalid version is refused with exit 2', () => {
    const repo = stageFixture('1.0.0')
    const run = runSet(repo, ['1.0'])

    expect(run.status).toBe(2)
  })

  test('the current version is refused with exit 2', () => {
    const repo = stageFixture('1.0.0')
    const run = runSet(repo, ['1.0.0'])

    expect(run.status).toBe(2)
  })

  test('--check 9.9.9 on this repository finds no leftover of the current version', () => {
    const run = runSet(REPO, ['--check', '9.9.9'])

    expect(run.status).toBe(0)
  })
})
