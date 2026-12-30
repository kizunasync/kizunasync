import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_ROOT } from './doc-code-blocks'
import { type IWorkflowStep, readWorkflows } from './workflow-files'

const WEBSITE_DIR = join(REPO_ROOT, 'apps/website')
const INJECTED_DATES = ['2001-02-03', '2012-11-30', '2033-07-14']
const CONTENT_PATHS = ['apps/website', 'docs', 'README.md']

// A new process each time: both modules read their value once, at load.
function printFrom(module: string, expression: string, env: Record<string, string> = {}): string {
  const script = `const loaded = await import(${JSON.stringify(join(WEBSITE_DIR, module))}); process.stdout.write(${expression})`

  return execFileSync(process.execPath, ['-e', script], { cwd: WEBSITE_DIR, encoding: 'utf8', env: { ...process.env, ...env } })
}

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
}

function isSiteBuild(step: IWorkflowStep): boolean {
  const run = step.run ?? ''

  if (/\bvercel build\b/.test(run)) {
    return true
  }
  return /\bturbo run\b[^\n]*\bbuild\b|\bbun run build\b/.test(run) && (!run.includes('--filter') || run.includes('website'))
}

function assertCommitDateIsInjected(): void {
  if (git(['rev-parse', '--is-shallow-repository']) === 'true') {
    console.warn('shallow clone: the commit date of the site content cannot be checked')

    return
  }
  const newest = CONTENT_PATHS.flatMap((path) => git(['log', '--format=%cs', '--', path]).split('\n')).sort().at(-1)

  expect(printFrom('next.config.ts', 'loaded.default.env.NEXT_PUBLIC_WEBSITE_SITE_MODIFIED')).toBe(newest ?? '')
}

test('the JSON-LD modification date follows the injected commit date', () => {
  for (const date of INJECTED_DATES) {
    expect(printFrom('lib/site.ts', 'loaded.SITE_MODIFIED', { NEXT_PUBLIC_WEBSITE_SITE_MODIFIED: date })).toBe(date)
  }
  assertCommitDateIsInjected()

  const landing = readFileSync(join(WEBSITE_DIR, 'app/page.tsx'), 'utf8')

  expect([...landing.matchAll(/dateModified:\s*([^,\n]+)/g)].map((match) => match[1])).toEqual(['SITE_MODIFIED', 'SITE_MODIFIED'])

  const builds = readWorkflows()
    .flatMap((workflow) => Object.entries(workflow.jobs).map(([name, job]) => ({ source: `${workflow.file} ${name}`, steps: job.steps ?? [] })))
    .filter((job) => job.steps.some(isSiteBuild))
  const shallow = builds.filter((job) => job.steps.find((step) => step.uses?.startsWith('actions/checkout@'))?.with?.['fetch-depth'] !== 0)

  expect(builds.length).toBeGreaterThan(0)
  expect(shallow.map((job) => job.source)).toEqual([])
})
