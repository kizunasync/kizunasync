/// <reference types="bun" />
/**
 * Pins what the GitHub workflows promise about the published files: which steps
 * hold credentials, which commit the publishing jobs build, which run a manual
 * release accepts, and that Gradle retries its downloads.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { afterAll, describe, expect, test } from 'bun:test'
import { requiredChecks } from './check-ci-results'
import { parseWorkflow, type IWorkflowJob } from './lib/workflows'

const ROOT = resolve(import.meta.dir, '..')
const WORKFLOWS = join(ROOT, '.github/workflows')
const APPROVED_COMMIT = '${{ needs.guard.outputs.commit }}'
const PUBLISHERS = ['swift', 'kotlin', 'npm']
const RETRY_OPTIONS = ['-Dorg.gradle.internal.network.retry.max.attempts=8', '-Dorg.gradle.internal.network.retry.initial.backOff=2000']
const GRADLE_STEP = /gradlew|setup-gradle|build-android-aar\.sh --prebuilt|test-(expo-)?android-device\.sh/
const VERCEL_BIN = '"$GITHUB_WORKSPACE"/node_modules/.bin/vercel'

const readText = (file: string): string => readFileSync(join(WORKFLOWS, file), 'utf8')

const readJob = (file: string, name: string): IWorkflowJob => {
  const job = parseWorkflow(file).jobs[name]

  if (job === undefined) {
    throw new Error(`${file} has no job ${name}`)
  }

  return job
}

const listCheckoutRefs = (job: IWorkflowJob): unknown[] => {
  const checkouts = (job.steps ?? []).filter((step) => step.uses?.startsWith('actions/checkout@') === true && step.with?.repository === undefined)

  return checkouts.map((step) => step.with?.ref)
}

const workflowFiles = readdirSync(WORKFLOWS)

describe('build cache token', () => {
  test('no workflow hands the Turbo token to every job', () => {
    for (const file of workflowFiles) {
      expect(Object.keys(parseWorkflow(file).env ?? {}).filter((name) => name.startsWith('TURBO_TOKEN') || name === 'TURBO_TEAM')).toEqual([])
    }
  })

  test('only the turbo step of the js job receives the token', () => {
    const holders = Object.entries(parseWorkflow('ci.yml').jobs).flatMap(([name, job]) => [
      ...(job.env?.TURBO_TOKEN ? [`${name}: job env`] : []),
      ...(job.steps ?? []).filter((step) => step.env?.TURBO_TOKEN !== undefined).map((step) => `${name}: ${step.run ?? ''}`),
    ])

    expect(holders).toEqual(["js: bun run turbo run type-check test build --ui stream --filter='!kizunasync-cargo'"])
  })

  test('the published packages are built without a Turbo cache', () => {
    const job = readJob('ci.yml', 'package')

    expect(job.env).toMatchObject({ TURBO_TOKEN: '', TURBO_TEAM: '' })
    expect(job.steps?.map((step) => step.run ?? '').join('\n')).toContain('turbo run build --filter=kizunasync... --force\n')
  })
})

describe('publishing jobs', () => {
  test('the three publishing jobs name the release environment', () => {
    for (const name of PUBLISHERS) {
      expect(readJob('release.yml', name).environment).toBe('release')
    }
  })

  test('every publishing checkout uses the commit the guard approved', () => {
    expect(listCheckoutRefs(readJob('release.yml', 'stage'))).toEqual([APPROVED_COMMIT])
    expect(listCheckoutRefs(readJob('release.yml', 'swift'))).toEqual([APPROVED_COMMIT])
    expect(listCheckoutRefs(readJob('release.yml', 'kotlin'))).toEqual([APPROVED_COMMIT])
    expect(listCheckoutRefs(readJob('release.yml', 'npm'))).toEqual([])
  })

  test('the guard checks out the tag by its full name and hands on its commit', () => {
    const guard = readJob('release.yml', 'guard')

    expect(listCheckoutRefs(guard)).toEqual(['refs/tags/${{ env.TAG }}'])
    expect(guard.outputs?.commit).toBe('${{ steps.guard.outputs.commit }}')
  })
})

// MARK: - Manual release path

const APPROVED_SHA = 'a'.repeat(40)
const fakeBin = mkdtempSync(join(tmpdir(), 'release-workflows-'))

writeFileSync(join(fakeBin, 'gh'), '#!/bin/sh\ncase "$*" in *jobs*) printf \'%s\\n\' "$FAKE_OK" ;; *) printf \'%s\\n\' "$FAKE_RUN" ;; esac\n')
chmodSync(join(fakeBin, 'gh'), 0o755)

afterAll(() => {
  rmSync(fakeBin, { recursive: true, force: true })
})

test('js-engine saves the complete artifact before Cargo cleans the target directory', () => {
  const steps = readJob('ci.yml', 'js-engine').steps ?? []
  const restore = steps.findIndex(({ uses }) => uses?.startsWith('actions/cache/restore@'))
  const build = steps.findIndex(({ run }) => run?.includes('cargo build -p kizunasync-napi'))
  const check = steps.findIndex(({ run }) => run?.includes('test -s target/debug/libkizunasync_napi.so'))
  const save = steps.findIndex(({ uses }) => uses?.startsWith('actions/cache/save@'))
  const upload = steps.find(({ uses }) => uses?.startsWith('actions/upload-artifact@'))

  expect(restore).toBeGreaterThanOrEqual(0)
  expect(build).toBeGreaterThan(restore)
  expect(check).toBeGreaterThan(build)
  expect(save).toBeGreaterThan(check)
  expect(steps[check]?.if).toBeUndefined()
  expect(steps[save]?.with?.key).toBe('${{ steps.built.outputs.cache-primary-key }}')
  expect(steps[save]?.with?.path).toBe(steps[restore]?.with?.path)
  expect(steps[save]?.with?.path).toBe(upload?.with?.path)

  const files = [
    'target/debug/libkizunasync_napi.so',
    'packages/web/src/wasm/kizunasync_wasm.js',
    'packages/web/src/wasm/kizunasync_wasm_bg.wasm',
    'packages/web/src/wasm/snippets/kizunasync-db-abc/src/browser-storage.js',
  ]

  for (const file of files) {
    expect(upload?.with?.path).toContain(file.split('/kizunasync-db-')[0])
  }
  const complete = (1 << files.length) - 1

  for (let mask = 0; mask <= complete; mask += 1) {
    const cwd = mkdtempSync(join(fakeBin, 'engine-'))

    for (const [index, file] of files.entries()) {
      if ((mask & (1 << index)) === 0) continue
      mkdirSync(dirname(join(cwd, file)), { recursive: true })
      writeFileSync(join(cwd, file), 'engine')
    }
    const result = spawnSync('bash', ['-e', '-c', steps[check]?.run ?? ''], { cwd })

    expect(result.status === 0).toBe(mask === complete)
  }
})

test('the iOS build rejects a changed XcodeGen download before unpacking it', () => {
  const step = readJob('ci.yml', 'apple-xcframework').steps?.find(({ run }) => run?.includes('xcodegen.artifactbundle'))?.run ?? ''
  const script = [
    'curl() { printf "changed" > "$work/xcodegen.zip"; }',
    'unzip() { echo "unpacked"; exit 0; }',
    step
  ].join('\n')
  const result = spawnSync('bash', ['-c', script], { env: { ...process.env, RUNNER_TEMP: fakeBin }, encoding: 'utf8' })

  expect(result.status).toBe(1)
  expect(result.stdout).toContain('xcodegen.zip: FAILED')
  expect(result.stdout).not.toContain('unpacked')
})

const TAG_RUN = { event: 'push', path: '.github/workflows/release.yml', head_branch: 'v1.0.0', head_sha: APPROVED_SHA }

const RECOVERY_JOBS = requiredChecks({ full: true, release: true, recovery: true, changes: {} })

const checkRun = (run: Partial<typeof TAG_RUN>, ciOk = 'success', runId = '1', lost?: string): number | null => {
  const script = readJob('release.yml', 'stage').steps?.find((step) => step.if === "inputs.run_id != ''" && step.run !== undefined)?.run ?? 'exit 99'
  const jobs = RECOVERY_JOBS.map((name) => ({
    name,
    status: 'completed',
    conclusion: name === lost ? 'cancelled' : name === 'ci / ok' ? ciOk : 'success',
  }))
  const fakes = { FAKE_RUN: JSON.stringify({ ...TAG_RUN, ...run }), FAKE_OK: JSON.stringify([{ jobs }]) }
  const env = { ...process.env, ...fakes, PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`, GITHUB_REPOSITORY: 'owner/repo', RUN_ID: runId, TAG: 'v1.0.0', COMMIT: APPROVED_SHA }

  return spawnSync('bash', ['-eo', 'pipefail', '-c', script], { cwd: ROOT, env, encoding: 'utf8' }).status
}

describe('the run a manual release takes its files from', () => {
  test('the tag push of release.yml at the approved commit is accepted', () => {
    expect(checkRun({})).toBe(0)
    expect(checkRun({ path: '.github/workflows/release.yml@refs/tags/v1.0.0' })).toBe(0)
  })

  test('a pull request run is refused', () => {
    expect(checkRun({ event: 'pull_request' })).toBe(1)
  })

  test('a run of another workflow is refused', () => {
    expect(checkRun({ path: '.github/workflows/other.yml' })).toBe(1)
    expect(checkRun({ path: '.github/workflows/release.yml.yml@main' })).toBe(1)
  })

  test('manual retries only accept a positive numeric run ID', () => {
    for (const runId of ['0', '-1', '', '1/jobs', '1?filter=all']) {
      expect(checkRun({}, 'success', runId)).toBe(1)
    }
  })

  test('a run of another ref is refused', () => {
    expect(checkRun({ head_branch: 'main' })).toBe(1)
  })

  test('a run of another commit is refused', () => {
    expect(checkRun({ head_sha: 'b'.repeat(40) })).toBe(1)
  })

  test('a green ci / ok cannot mask a cancelled simulator or installation check', () => {
    expect(RECOVERY_JOBS).toContain('ci / ok')
    expect(checkRun({}, 'success', '1', 'ci / apple-expo')).toBe(1)
    expect(checkRun({}, 'success', '1', 'ci / installed (macos-latest)')).toBe(1)
  })

  test('a run whose ci / ok did not succeed is refused', () => {
    expect(checkRun({}, 'failure')).toBe(1)
  })
})

// MARK: - Lost runners

interface ICompletedJob {
  name: string
  conclusion: string
  lost?: boolean
}

const shouldRetry = (results: ICompletedJob[], attempt = 1): boolean => {
  const source = readJob('rerun.yml', 'rerun').steps?.[0]?.run ?? ''
  const decision = source.split('fetch_annotations() {')[0]
  const jobs = results.map(({ name, conclusion, lost }, i) => ({ name, conclusion, id: i, check_run_url: lost ? 'checks/lost' : 'checks/other' }))
  const env = { ...process.env, RUN_ATTEMPT: String(attempt), JOBS: JSON.stringify(jobs) }
  const script = `${decision}
    annotations() {
      if [ "$1" = lost ]; then
        echo '[{"message":"The job was not acquired by Runner of type hosted even after multiple attempts"}]'
      else
        echo '[]'
      fi
    }
    if decide_rerun "$JOBS" annotations; then echo retry; else echo stop; fi`
  const result = spawnSync('bash', ['-c', script], { env, encoding: 'utf8' })

  expect(result.status).toBe(0)

  return result.stdout.trim().endsWith('retry')
}

test('only a lost runner merits a retry, including when the final check itself lost the runner', () => {
  const lost = { name: 'apple-expo', conclusion: 'cancelled', lost: true }

  for (const name of ['ok', 'ci / ok']) {
    const aggregate = { name, conclusion: 'failure' }

    expect(shouldRetry([{ ...lost, name }])).toBe(true)
    expect(shouldRetry([lost, aggregate], 3)).toBe(true)
    expect(shouldRetry([lost, aggregate], 4)).toBe(false)
    expect(shouldRetry([aggregate])).toBe(false)
  }

  for (const conclusion of ['cancelled', 'failure', 'timed_out']) {
    expect(shouldRetry([lost, { name: 'rust-test', conclusion }])).toBe(false)
  }
}, 15_000)

// MARK: - Downloads

describe('the deploy CLI', () => {
  test('package.json pins one exact vercel version', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> }

    expect(manifest.devDependencies.vercel).toMatch(/^\d+\.\d+\.\d+$/)
  })

  test('no workflow asks npm for vercel at run time or passes the token as an argument', () => {
    for (const file of workflowFiles) {
      expect(readText(file)).not.toMatch(/bunx\s+vercel|npx\s+vercel|--token/)
    }
  })

  test('the four deploy commands run the locked binary', () => {
    const commands = [readText('deploy-demo.yml'), readText('deploy-website.yml')].join('\n').split(VERCEL_BIN)

    expect(commands.length - 1).toBe(4)
  })
})

describe('Gradle downloads', () => {
  test('every job that runs Gradle retries a refused download', () => {
    const gradleJobs = ['ci.yml', 'release.yml'].flatMap((file) =>
      Object.entries(parseWorkflow(file).jobs).filter(([, job]) => (job.steps ?? []).some((step) => GRADLE_STEP.test(`${step.uses ?? ''} ${step.run ?? ''}`))),
    )

    expect(gradleJobs.map(([name]) => name)).toEqual(expect.arrayContaining(['bindings', 'android', 'android-device', 'expo-android', 'kotlin']))

    for (const [name, job] of gradleJobs) {
      for (const option of RETRY_OPTIONS) {
        expect(`${name}: ${job.env?.GRADLE_OPTS ?? ''}`).toContain(option)
      }
    }
  })
})
