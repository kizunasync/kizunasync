import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listRepositoryFiles, REPO_ROOT } from './doc-code-blocks'
import { readWorkflows } from './workflow-files'

const NEXT_BUILD = /\b(?:next|vercel) build\b/
const INLINE_PIN = /(?:^|\s)NODE_ENV=production\s(?:.*\s)?(?:next|vercel) build\b/

interface ICommand {
  source: string
  text: string
  env: Record<string, unknown>
}

function listScripts(): ICommand[] {
  return listRepositoryFiles(['package.json', '*/package.json']).flatMap((file) => {
    const { scripts = {} } = JSON.parse(readFileSync(join(REPO_ROOT, file), 'utf8')) as { scripts?: Record<string, string> }

    return Object.entries(scripts).map(([name, text]) => ({ source: `${file} ${name}`, text, env: {} }))
  })
}

function listRunSteps(): ICommand[] {
  return readWorkflows().flatMap((workflow) =>
    Object.entries(workflow.jobs).flatMap(([name, job]) =>
      (job.steps ?? []).map((step) => ({
        source: `${workflow.file} ${name}`,
        text: step.run ?? '',
        env: { ...workflow.env, ...job.env, ...step.env },
      })),
    ),
  )
}

test('every next build and vercel build runs with NODE_ENV=production', () => {
  const builds = [...listScripts(), ...listRunSteps()].flatMap((command) =>
    command.text
      .split(/&&|\|\||;|\n/)
      .filter((part) => NEXT_BUILD.test(part))
      .map((part) => ({ source: command.source, isPinned: INLINE_PIN.test(part) || command.env.NODE_ENV === 'production' })),
  )

  expect(builds.length).toBeGreaterThanOrEqual(3)
  expect(builds.filter((build) => !build.isPinned).map((build) => build.source)).toEqual([])
})
