/// <reference types="bun" />
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, expect, test } from 'bun:test'
import { listMatrixLegs, listWorkflowJobs, parseWorkflow } from './lib/workflows'

const VERSION = '0.0.0-test.1'
const PACKAGES = [
  { name: '@kizunasync/linux-x64-gnu', file: `kizunasync-linux-x64-gnu-${VERSION}.tgz` },
  { name: 'kizunasync', file: `kizunasync-${VERSION}.tgz` },
]
/** How `npm view <name>@<version> version` can answer. */
const ANSWERS = ['E404', 'no such version', 'the version'] as const
const TAGS = ['alpha', 'rc', 'latest']

/** `publish` takes a path that starts with `./` and names a file, never a registry name. */
const NPM_STUB = `#!/bin/sh
if [ "$1" = view ]; then
  name="\${2%@*}"
  case " $NOT_FOUND " in *" $name "*) echo 'npm error code E404' >&2; exit 1 ;; esac
  case " $PUBLISHED " in *" $name "*) echo "$VERSION" ;; esac
  exit 0
fi
case "$2" in ./*) ;; *) echo "npm error: $2 is read as a registry name" >&2; exit 1 ;; esac
[ -f "$2" ] || exit 1
echo "$*" >> "$LOG"
`

type TAnswer = (typeof ANSWERS)[number]

interface ICase {
  answers: TAnswer[]
  tag: string
}

const root = mkdtempSync(join(tmpdir(), 'release-steps-'))

writeFileSync(join(root, 'npm'), NPM_STUB)
chmodSync(join(root, 'npm'), 0o755)

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

const findPublishStep = (): { run: string; directory: string } => {
  const steps = listWorkflowJobs().flatMap(({ job }) => job.steps ?? []).filter((step) => /\bnpm publish\b/.test(step.run ?? ''))

  expect(steps).toHaveLength(1)

  return { run: steps[0]?.run ?? '', directory: steps[0]?.['working-directory'] ?? '' }
}

const stageTarballs = (folder: string): void => {
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'publish-order.txt'), PACKAGES.map(({ name, file }) => `${name} ${file}\n`).join(''))

  for (const { file } of PACKAGES) {
    writeFileSync(join(folder, file), '')
  }
}

const listNames = (answers: TAnswer[], wanted: TAnswer): string => PACKAGES.filter((_, index) => answers[index] === wanted).map(({ name }) => name).join(' ')

/** Runs the step as GitHub does, from its own folder of a fresh workspace. */
const runStep = async (step: { run: string; directory: string }, index: number, { answers, tag }: ICase): Promise<{ succeeded: boolean; calls: string[] }> => {
  const workspace = join(root, `case-${index}`)
  const log = join(workspace, 'publish.log')

  stageTarballs(join(workspace, 'tarballs'))
  mkdirSync(join(workspace, step.directory), { recursive: true })

  const env = { PATH: `${root}:/usr/bin:/bin`, VERSION, NPM_TAG: tag, NOT_FOUND: listNames(answers, 'E404'), PUBLISHED: listNames(answers, 'the version'), LOG: log }
  const child = Bun.spawn(['bash', '-e', '-c', step.run], { cwd: join(workspace, step.directory), env, stdout: 'ignore', stderr: 'ignore' })
  const status = await child.exited

  return { succeeded: status === 0, calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] }
}

/** Every package npm does not report at this version, in file order. */
const expectedRun = ({ answers, tag }: ICase): { succeeded: boolean; calls: string[] } => {
  const pending = PACKAGES.filter((_, index) => answers[index] !== 'the version')

  return { succeeded: true, calls: pending.map(({ file }) => `publish ./${file} --access public --tag ${tag}`) }
}

test('the npm publish step publishes each tarball npm does not have, from its own file', async () => {
  const step = findPublishStep()
  const cases = ANSWERS.flatMap((first) => ANSWERS.flatMap((second) => TAGS.map((tag) => ({ answers: [first, second], tag }))))
  const runs = await Promise.all(cases.map((input, index) => runStep(step, index, input)))
  const wrong = cases.flatMap((input, index) => (Bun.deepEquals(runs[index], expectedRun(input)) ? [] : [{ ...input, expected: expectedRun(input), actual: runs[index] }]))

  expect(cases).toHaveLength(27)
  expect(wrong).toEqual([])
})

// MARK: - GitHub release assets

const GH_STUB = `#!/bin/bash
set -eu
[[ "$1" == release && "$3" == "$TAG" ]] || exit 1
echo "$2" >> requests
case "$2" in
  view) test -d published ;;
  create)
    [[ "$*" == *"--verify-tag"* && "$*" == *"--prerelease=true"* ]] || exit 1
    mkdir published
    for file in "$@"; do case "$file" in dist/release/*) cp "$file" published/ ;; esac; done
    ;;
  download) [[ "$4" == --dir ]] && mkdir -p "$5" && cp published/* "$5" ;;
  *) exit 1 ;;
esac
`

function releaseAssets(): Map<string, string> {
  const assets = new Map<string, string>()
  const binaries = parseWorkflow('ci.yml').jobs.binaries

  if (binaries === undefined) {
    throw new Error('ci.yml has no binary matrix')
  }
  for (const leg of listMatrixLegs(binaries)) {
    for (const pair of String(leg.triples).split(' ')) {
      const target = pair.split('=')[0] ?? ''
      const extension = target.startsWith('win32-') ? '.exe' : ''

      assets.set(`kizunasync-${VERSION}-${target}${extension}`, `binaries-${String(leg.os)}/${target}/kizunasync${extension}`)
    }
  }
  for (const module of ['engine', 'android']) {
    const library = module === 'android' ? 'kizunasync' : 'kizunasync-engine'

    assets.set(`${library}-${VERSION}.aar`, `aar/${module}/build/outputs/aar/${module}-release.aar`)
  }
  for (const file of ['KizunaSyncFfi.xcframework.zip', 'KizunaSyncFfi.xcframework.zip.checksum']) {
    assets.set(file, `xcframework/${file}`)
  }

  return assets
}

test('staging requires every asset before publication and checks each one again on retry', () => {
  const command = parseWorkflow('release.yml').jobs.stage?.steps?.find(({ run }) => run?.includes('gh release create'))?.run
  const step = command?.replace(/\$\{\{\s*needs\.guard\.outputs\.prerelease\s*\}\}/g, 'true') ?? ''
  const assets = releaseAssets()
  const cases = ['new', 'same', 'extra', 'wrong-checksum', ...[...assets.keys()].flatMap((name) => [`absent-${name}`, `empty-${name}`, `missing-${name}`, `changed-${name}`])]
  const contents = (file: string): string => file.endsWith('.checksum')
    ? createHash('sha256').update(file.slice(0, -'.checksum'.length)).digest('hex') + '\n'
    : file

  expect(assets.size).toBe(9)
  expect(step).not.toContain('--clobber')
  writeFileSync(join(root, 'gh'), GH_STUB, { mode: 0o700 })

  for (const scenario of cases) {
    const cwd = join(root, scenario)
    const env = { PATH: `${root}:/usr/bin:/bin`, VERSION, TAG: `v${VERSION}` }
    const published = join(cwd, 'published')
    const invalidSource = scenario.startsWith('absent-') || scenario.startsWith('empty-') || scenario === 'wrong-checksum'

    for (const [name, file] of assets) {
      const source = join(cwd, 'dist/run', file)
      const value = contents(file)

      if (scenario !== `absent-${name}`) {
        mkdirSync(dirname(source), { recursive: true })
        const corrupted = scenario === 'wrong-checksum' && file.endsWith('.zip')

        writeFileSync(source, scenario === `empty-${name}` ? '' : corrupted ? 'corrupt' : value)
      }

      if (!invalidSource && scenario !== 'new' && scenario !== `missing-${name}`) {
        mkdirSync(published, { recursive: true })
        writeFileSync(join(published, name), scenario === `changed-${name}` ? 'different' : value)
      }
    }
    if (scenario === 'extra') {
      writeFileSync(join(published, 'extra'), 'extra')
    }
    const result = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', step], { cwd, env })

    if (invalidSource) {
      expect(result.exitCode).not.toBe(0)
      expect(existsSync(join(cwd, 'requests'))).toBe(false)
      continue
    }

    const requests = readFileSync(join(cwd, 'requests'), 'utf8').trim().split('\n')

    expect(requests).toEqual(scenario === 'new' ? ['view', 'create', 'download'] : ['view', 'download'])
    expect(result.exitCode === 0).toBe(scenario === 'new' || scenario === 'same')

    for (const [name, file] of assets) {
      expect(readFileSync(join(cwd, 'dist/release', name), 'utf8')).toBe(contents(file))
    }
  }
}, 20_000)

// MARK: - Expo release launch

const ADB_STUB = `#!/bin/bash
set -eu
case "$*" in
  root|wait-for-device|"install -r app.apk") ;;
  "shell test ! -e $PROBE") [[ "$CASE" != stale ]] ;;
  "shell am start -W -n $APP/.MainActivity"*)
    touch started
    if [[ "$CASE" == timeout ]]; then echo 'Status: timeout'; else echo 'Status: ok'; fi ;;
  "shell pidof $APP")
    [[ -f started && ! -f stopped && "$CASE" != crash ]] || exit 1
    if [[ -f read && "$CASE" == restart ]]; then echo 43; else echo 42; fi ;;
  "shell cat $PROBE")
    if [[ ! -f read ]]; then touch read; exit 1; fi
    case "$CASE" in
      late-crash|lost-probe)
        if [[ -f reported ]]; then
          [[ "$CASE" == late-crash ]] || exit 1
          touch stopped
        fi
        touch reported
        echo rust ;;
      missing) exit 1 ;;
      invalid) echo not-rust ;;
      *) echo rust ;;
    esac ;;
  logcat*) echo "diagnostics $*" ;;
  *) exit 2 ;;
esac
`

test('the Expo APK must report the Rust engine on this launch and keep its process', () => {
  const app = 'com.kizunasync.exampletodo'
  const probe = `/data/data/${app}/files/kizunasync-engine.txt`

  writeFileSync(join(root, 'adb'), ADB_STUB, { mode: 0o700 })
  writeFileSync(join(root, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })

  for (const scenario of ['fresh', 'timeout', 'stale', 'crash', 'late-crash', 'lost-probe', 'restart', 'invalid', 'missing']) {
    const cwd = join(root, `expo-${scenario}`)
    const env = { PATH: `${root}:/usr/bin:/bin`, CASE: scenario, APP: app, PROBE: probe }

    mkdirSync(cwd)
    const result = Bun.spawnSync(['bash', join(import.meta.dir, 'test-expo-android-device.sh'), 'app.apk'], { cwd, env, timeout: 4000 })

    expect(result.exitCode).toBe(scenario === 'fresh' ? 0 : 1)

    if (scenario === 'fresh') {
      expect(result.stdout.toString()).toContain('runs the rust engine')
    } else {
      expect(result.stderr.toString()).toContain('diagnostics')
    }
  }
}, 10_000)
