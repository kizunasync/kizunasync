/// <reference types="bun" />
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, test } from 'bun:test'
import { listWorkflowJobs } from './lib/workflows'

const VERSION = '0.0.0-test.1'
const PACKAGES = [
  { name: '@kizunasync/linux-x64-gnu', file: `kizunasync-linux-x64-gnu-${VERSION}.tgz` },
  { name: 'kizunasync', file: `kizunasync-${VERSION}.tgz` },
]
/** How `npm view <name>@<version> version` can answer. */
const ANSWERS = ['E404', 'no such version', 'the version'] as const
const TAGS = ['alpha', 'latest']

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

  expect(cases).toHaveLength(18)
  expect(wrong).toEqual([])
})
