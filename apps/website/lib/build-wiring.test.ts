import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listRepositoryFiles, REPO_ROOT } from './doc-code-blocks'
import { readWorkflows } from './workflow-files'

/** These modules read the repository tree, which the serverless bundle does not contain. */
const READS_REPOSITORY = /from ['"](?:node:fs|@\/lib\/(?:docs|corpus|faq|comparison))['"]/
const FORCE_STATIC = /^export const dynamic = 'force-static'$/m
const ROOT_ERROR_PAGE = 'apps/website/app/global-error.tsx'

function read(file: string): string {
  return readFileSync(join(REPO_ROOT, file), 'utf8')
}

function listNextestRuns(): string[] {
  return readWorkflows()
    .flatMap((workflow) => Object.values(workflow.jobs))
    .flatMap((job) => job.steps ?? [])
    .flatMap((step) => (step.run ?? '').split('\n'))
    .filter((line) => line.includes('cargo nextest run'))
}

test('file-reading routes are static and every nextest profile is used', () => {
  const readers = listRepositoryFiles(['apps/website/app'])
    .filter((file) => file.endsWith('/route.ts'))
    .filter((file) => READS_REPOSITORY.test(read(file)))

  expect(readers.length).toBeGreaterThan(0)
  expect(readers.filter((file) => !FORCE_STATIC.test(read(file))), 'routes that read node:fs without force-static').toEqual([])

  expect(existsSync(join(REPO_ROOT, ROOT_ERROR_PAGE)), `the root error page is missing: ${ROOT_ERROR_PAGE}`).toBe(true)
  expect(read(ROOT_ERROR_PAGE).startsWith("'use client'")).toBe(true)
  expect(read(ROOT_ERROR_PAGE)).toContain('<html')
  expect(read(ROOT_ERROR_PAGE)).toContain('<body')

  const declared = [...read('.config/nextest.toml').matchAll(/^\[profile\.([^.\]]+)/gm)].map((match) => match[1] ?? '')
  const runs = listNextestRuns()
  const passed = runs.map((line) => /--profile[ =](\S+)/.exec(line)?.[1])

  expect(runs.length).toBeGreaterThan(0)
  expect(declared.filter((name) => name !== 'default' && !passed.includes(name)), 'unused nextest profiles').toEqual([])
  expect(runs.filter((_, index) => passed[index] !== 'ci'), 'nextest runs without --profile ci').toEqual([])
})
