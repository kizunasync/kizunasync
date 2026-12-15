import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { REPO_ROOT } from './doc-code-blocks'
import { DOCS } from './docs-registry'
import { REFERENCE_LIBRARIES, referencePageFile } from './reference-registry'

const DRY_RUN_TIMEOUT_MS = 60_000

interface IDryRun {
  tasks: Array<{ taskId: string; inputs: Record<string, string> }>
}

function listBuildInputs(): string[] {
  const cacheDir = mkdtempSync(join(tmpdir(), 'turbo-inputs-'))

  try {
    const output = execFileSync(
      join(REPO_ROOT, 'node_modules/.bin/turbo'),
      ['run', 'build', '--filter=@kizunasync/website', '--dry=json', '--cache-dir', cacheDir],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { ...process.env, TURBO_TELEMETRY_DISABLED: '1' },
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
    const build = (JSON.parse(output) as IDryRun).tasks.find((task) => task.taskId === '@kizunasync/website#build')

    return Object.keys(build?.inputs ?? {}).map((input) => resolve(REPO_ROOT, 'apps/website', input))
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
}

test('the website build hashes every registered docs page', () => {
  const inputs = new Set(listBuildInputs())
  const pages = [
    'GOVERNANCE.md',
    ...DOCS.map((doc) => doc.file),
    ...REFERENCE_LIBRARIES.flatMap((library) => library.pages.map((page) => referencePageFile(library.id, page.slug))),
  ]

  expect(pages.filter((page) => !inputs.has(join(REPO_ROOT, page)))).toEqual([])
}, DRY_RUN_TIMEOUT_MS)
