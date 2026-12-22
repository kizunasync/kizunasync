/// <reference types="bun" />
/**
 * Pins `scripts/release-guard.sh`: one annotated tag on origin/main whose
 * version matches Cargo.toml, package.json and a dated CHANGELOG section.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, test } from 'bun:test'

const GUARD = resolve(import.meta.dir, 'release-guard.sh')
const TEMP_ROOTS: string[] = []

interface IGuardRun {
  status: number | null
  stderr: string
  output: string
}

const tempRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'release-guard-'))

  TEMP_ROOTS.push(root)

  return root
}

const git = (repo: string, args: string[]): string => {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })

  if (result.status !== 0) {
    throw new Error(result.stderr)
  }

  return result.stdout.trim()
}

const writeReleaseTree = (repo: string, version: string, changelog: string): void => {
  writeFileSync(join(repo, 'Cargo.toml'), `[workspace.package]\nversion = "${version}"\n`)
  writeFileSync(join(repo, 'package.json'), `{"version":"${version}"}\n`)
  writeFileSync(join(repo, 'CHANGELOG.md'), changelog)
}

const stageRepo = (version: string, options: { annotated?: boolean; changelog?: string; onMain?: boolean } = {}): string => {
  const repo = tempRoot()
  const annotated = options.annotated ?? true
  const onMain = options.onMain ?? true
  const changelog = options.changelog ?? `# Changelog\n\n## [${version}] - 2026-12-23\n`

  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.name', 'Guard test'])
  git(repo, ['config', 'user.email', 'test@example.invalid'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
  git(repo, ['commit', '--allow-empty', '-qm', 'base'])

  if (!onMain) {
    git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  }

  writeReleaseTree(repo, version, changelog)
  git(repo, ['add', 'Cargo.toml', 'package.json', 'CHANGELOG.md'])
  git(repo, ['commit', '-qm', 'release'])

  if (onMain) {
    git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  }

  if (annotated) {
    git(repo, ['tag', '-a', `v${version}`, '-m', 'release'])
  } else {
    git(repo, ['tag', `v${version}`])
  }

  return repo
}

const runGuard = (repo: string, tag: string): IGuardRun => {
  const outputPath = join(repo, 'github-output')

  writeFileSync(outputPath, '')
  const result = spawnSync('bash', [GUARD, tag], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_OUTPUT: outputPath },
  })

  return { status: result.status, stderr: result.stderr, output: readFileSync(outputPath, 'utf8') }
}

afterEach(() => {
  for (const root of TEMP_ROOTS.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('release guard', () => {
  test('a plain version on origin/main writes latest and prerelease false', () => {
    const repo = stageRepo('1.0.0')
    const run = runGuard(repo, 'v1.0.0')

    expect(run.status).toBe(0)
    expect(run.output).toBe(`version=1.0.0\nnpm_tag=latest\nprerelease=false\ncommit=${git(repo, ['rev-parse', 'HEAD'])}\n`)
  })

  test('v1.0.0-rc.1 writes npm_tag rc and prerelease true', () => {
    const repo = stageRepo('1.0.0-rc.1')
    const run = runGuard(repo, 'v1.0.0-rc.1')

    expect(run.status).toBe(0)
    expect(run.output).toBe(`version=1.0.0-rc.1\nnpm_tag=rc\nprerelease=true\ncommit=${git(repo, ['rev-parse', 'HEAD'])}\n`)
  })

  test('an alpha prerelease writes npm_tag alpha', () => {
    const repo = stageRepo('1.0.0-alpha.1')
    const run = runGuard(repo, 'v1.0.0-alpha.1')

    expect(run.status).toBe(0)
    expect(run.output).toBe(`version=1.0.0-alpha.1\nnpm_tag=alpha\nprerelease=true\ncommit=${git(repo, ['rev-parse', 'HEAD'])}\n`)
  })

  test('a tag off origin/main is refused and writes no output', () => {
    const repo = stageRepo('1.0.0', { onMain: false })
    const run = runGuard(repo, 'v1.0.0')

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('v1.0.0 is not on origin/main')
    expect(run.output).toBe('')
  })

  test('a tag whose version is not in Cargo.toml is refused and writes no output', () => {
    const repo = stageRepo('1.0.0')

    writeReleaseTree(repo, '1.0.1', '# Changelog\n\n## [1.0.0] - 2026-12-23\n')
    const run = runGuard(repo, 'v1.0.0')

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('Cargo.toml does not carry 1.0.0')
    expect(run.output).toBe('')
  })

  test('a tag whose version is not in package.json is refused and writes no output', () => {
    const repo = stageRepo('1.0.0')

    writeFileSync(join(repo, 'package.json'), '{"version":"1.0.1"}\n')
    const run = runGuard(repo, 'v1.0.0')

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('package.json does not carry 1.0.0')
    expect(run.output).toBe('')
  })

  test('a checkout that is not at the tag is refused and writes no output', () => {
    const repo = stageRepo('1.0.0')

    git(repo, ['commit', '--allow-empty', '-qm', 'later'])
    git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
    const run = runGuard(repo, 'v1.0.0')

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('The checkout is not at v1.0.0')
    expect(run.output).toBe('')
  })

  test('a tag argument without the v prefix is refused and writes no output', () => {
    const repo = stageRepo('1.0.0')
    const run = runGuard(repo, '1.0.0')

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('Invalid version tag: 1.0.0')
    expect(run.output).toBe('')
  })

  test('a prerelease that does not start with a word is refused and writes no output', () => {
    const repo = stageRepo('1.0.0-1')
    const run = runGuard(repo, 'v1.0.0-1')

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('The prerelease must start with a word, as in 1.0.0-rc.1')
    expect(run.output).toBe('')
  })

  test('a lightweight tag is refused and writes no output', () => {
    const repo = stageRepo('1.0.0', { annotated: false })
    const run = runGuard(repo, 'v1.0.0')

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('v1.0.0 must be an annotated tag')
    expect(run.output).toBe('')
  })

  test('a missing CHANGELOG section is refused and writes no output', () => {
    const repo = stageRepo('1.0.0', { changelog: '# Changelog\n\n## [Unreleased]\n' })
    const run = runGuard(repo, 'v1.0.0')

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('CHANGELOG.md has no dated 1.0.0 section')
    expect(run.output).toBe('')
  })

  test('a missing tag argument is refused with the usage line', () => {
    const repo = stageRepo('1.0.0')
    const result = spawnSync('bash', [GUARD], { cwd: repo, encoding: 'utf8' })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('usage: release-guard.sh')
  })
})
