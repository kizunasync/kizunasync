/// <reference types="bun" />
/**
 * Pins `scripts/release-guard.sh`: one annotated tag on origin/main whose
 * version matches Cargo.toml, package.json and a dated CHANGELOG section.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, test } from 'bun:test'
import { listWorkflowJobs, type IWorkflowJob, type IWorkflowStep } from './lib/workflows'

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

const guardEnv = (repo: string, tag: string, output: string): NodeJS.ProcessEnv => ({
  ...process.env,
  GITHUB_REF: `refs/tags/${tag}`,
  GITHUB_SHA: git(repo, ['rev-parse', 'HEAD']),
  GITHUB_OUTPUT: output,
})

const runGuard = (repo: string, tag: string, overrides: Record<string, string | undefined> = {}): IGuardRun => {
  const outputPath = join(repo, 'github-output')

  writeFileSync(outputPath, '')
  const result = spawnSync('bash', [GUARD, tag], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...guardEnv(repo, tag, outputPath), ...overrides },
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

  test('the workflow must run on the same tag and revision as the checkout', () => {
    const repo = stageRepo('1.0.0')

    for (const overrides of [
      { GITHUB_REF: 'refs/heads/main' },
      { GITHUB_REF: 'refs/tags/v1.0.0-rc.1' },
      { GITHUB_SHA: git(repo, ['rev-parse', 'HEAD~1']) },
      { GITHUB_SHA: '' },
      { GITHUB_REF: '' },
    ]) {
      const run = runGuard(repo, 'v1.0.0', overrides)

      expect(run.status).toBe(1)
      expect(run.output).toBe('')
    }

    const annotated = git(repo, ['rev-parse', 'refs/tags/v1.0.0'])

    expect(runGuard(repo, 'v1.0.0', { GITHUB_SHA: annotated }).status).toBe(0)
  })

  test('a tag off origin/main is refused and writes no output', () => {
    const repo = stageRepo('1.0.0', { onMain: false })
    const run = runGuard(repo, 'v1.0.0')

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('v1.0.0 is not on origin/main')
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

// MARK: - One version

const VERSIONS = ['0.3.0-alpha.1', '0.3.0-alpha.2', '0.3.0']

interface IVersionCase {
  requested: string
  cargo: string
  manifest: string
}

/** One commit that carries an annotated tag and a dated CHANGELOG section for every version, on origin/main. */
const stageEveryTag = (): string => {
  const repo = tempRoot()
  const changelog = VERSIONS.map((version) => `## [${version}] - 2026-12-23\n`).join('')

  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.name', 'Guard test'])
  git(repo, ['config', 'user.email', 'test@example.invalid'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
  git(repo, ['config', 'tag.gpgsign', 'false'])
  writeFileSync(join(repo, 'CHANGELOG.md'), changelog)
  git(repo, ['add', 'CHANGELOG.md'])
  git(repo, ['commit', '-qm', 'release'])
  git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])

  for (const version of VERSIONS) {
    git(repo, ['tag', '-a', `v${version}`, '-m', 'release'])
  }

  return repo
}

/** Runs the guard for one tag over manifests in their own folder of `repo`. */
const runVersionCase = async (repo: string, index: number, { requested, cargo, manifest }: IVersionCase): Promise<IGuardRun> => {
  const folder = join(repo, `case-${index}`)
  const outputPath = join(folder, 'github-output')

  mkdirSync(folder)
  writeReleaseTree(folder, cargo, readFileSync(join(repo, 'CHANGELOG.md'), 'utf8'))
  writeFileSync(join(folder, 'package.json'), `{"version":"${manifest}"}\n`)
  writeFileSync(outputPath, '')

  const child = Bun.spawn(['bash', GUARD, `v${requested}`], { cwd: folder, env: guardEnv(repo, `v${requested}`, outputPath), stdout: 'ignore', stderr: 'pipe' })
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])

  return { status, stderr, output: readFileSync(outputPath, 'utf8') }
}

const isExpectedRun = ({ requested, cargo, manifest }: IVersionCase, { status, stderr, output }: IGuardRun): boolean => {
  if (cargo === requested && manifest === requested) {
    return status === 0 && output.startsWith(`version=${requested}\n`)
  }
  const differing = [...(cargo === requested ? [] : ['Cargo.toml']), ...(manifest === requested ? [] : ['package.json'])]

  return status === 1 && output === '' && differing.some((name) => stderr.includes(`${name} does not carry ${requested}`))
}

// MARK: - Publishing jobs

const PUBLISH_COMMANDS = /\bnpm publish\b|\bgh release (upload|create)\b|publish\w*ToMavenCentral|gradlew[^\n]*[\s:]publish(?![\w:])/

const runsGuard = (step: IWorkflowStep): boolean => /\brelease-guard\.sh\b/.test(step.run ?? '')

const findPublishStep = (job: IWorkflowJob): number => {
  const steps = job.steps ?? []
  const checksOutSwift = steps.some((step) => String(step.with?.repository ?? '').endsWith('/kizunasync-swift'))

  return steps.findIndex((step) => PUBLISH_COMMANDS.test(step.run ?? '') || (checksOutSwift && /\bgit\b[^\n]*\bpush\b/.test(step.run ?? '')))
}

/** The needed jobs that must have succeeded before `job` starts: every one, unless its `if` brings a status function. */
const listRequiredNeeds = ({ needs, if: condition = '' }: IWorkflowJob): string[] => {
  if (!/\b(success|always|failure|cancelled)\(\)/.test(condition)) {
    return [needs ?? []].flat()
  }
  let topLevel = condition.replaceAll(/\$\{\{|\}\}/g, '')

  while (/\([^()]*\)/.test(topLevel)) {
    topLevel = topLevel.replaceAll(/\([^()]*\)/g, '_')
  }

  return topLevel.includes('||') ? [] : topLevel.split('&&').flatMap((term) => /^\s*needs\.([\w-]+)\.result == 'success'\s*$/.exec(term)?.[1] ?? [])
}

const isBehindGuard = (job: IWorkflowJob, siblings: Record<string, IWorkflowJob>): boolean =>
  listRequiredNeeds(job).some((name) => {
    const needed = siblings[name]

    return needed !== undefined && (needed.steps?.some(runsGuard) === true || isBehindGuard(needed, siblings))
  })

const listPublishingJobs = (): Array<{ name: string; guarded: boolean }> =>
  listWorkflowJobs().flatMap(({ file, name, job, siblings }) => {
    const publish = findPublishStep(job)
    const guardedHere = (job.steps ?? []).slice(0, Math.max(publish, 0)).some(runsGuard)

    return publish < 0 ? [] : [{ name: `${file} ${name}`, guarded: guardedHere || isBehindGuard(job, siblings) }]
  })

test('a release needs one version in the tag and both manifests', async () => {
  const repo = stageEveryTag()
  const cases = VERSIONS.flatMap((requested) => VERSIONS.flatMap((cargo) => VERSIONS.map((manifest) => ({ requested, cargo, manifest }))))
  const runs = await Promise.all(cases.map((versions, index) => runVersionCase(repo, index, versions)))
  const wrong = cases.flatMap((versions, index) => {
    const run = runs[index]

    return run !== undefined && isExpectedRun(versions, run) ? [] : [{ ...versions, ...run }]
  })

  expect(cases).toHaveLength(27)
  expect(wrong).toEqual([])

  const publishers = listPublishingJobs()

  expect(publishers.map(({ name }) => name)).toEqual(expect.arrayContaining(['release.yml stage', 'release.yml swift', 'release.yml kotlin', 'release.yml npm']))
  expect(publishers.filter(({ guarded }) => !guarded).map(({ name }) => `${name} publishes without the release guard`)).toEqual([])
})
