import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listRepositoryFiles, REPO_ROOT } from './doc-code-blocks'

const WORKSPACE_MANIFEST = /^(?:apps|packages)\/[^/]+\/package\.json$/
const APACHE_CLAIM = /Apache[- ]2\.0/
const NAMES_THE_EXCEPTION = /PolyForm|Apache[- ]2\.0\W{0,3}clients\b/

function read(file: string): string {
  return readFileSync(join(REPO_ROOT, file), 'utf8')
}

function listBlocks(file: string): Array<{ source: string; text: string }> {
  const parts = read(file).split(/(\n[ \t]*\n)/)

  return parts.map((part, index) => ({
    source: `${file}:${parts.slice(0, index).join('').split('\n').length}`,
    text: part.replace(/<img\b[^>]*>/g, ''),
  }))
}

test('an Apache-2.0 claim always names the SQL pack exception', () => {
  const licences = listRepositoryFiles(['apps/*package.json', 'packages/*package.json'])
    .filter((file) => WORKSPACE_MANIFEST.test(file))
    .map((file) => (JSON.parse(read(file)) as { license?: string }).license)

  expect(
    licences.some((licence) => licence !== 'Apache-2.0'),
    'every workspace is Apache-2.0, so this rule is obsolete',
  ).toBe(true)

  const sources = listRepositoryFiles(['apps/website/app', 'apps/website/components', 'apps/website/lib', 'apps/website/next.config.ts'])
    .filter((file) => /\.(?:tsx?|css)$/.test(file) && !file.includes('.test.'))
  const claims = [...listRepositoryFiles(['docs/*.md', 'README.md']), ...sources]
    .flatMap(listBlocks)
    .filter((block) => APACHE_CLAIM.test(block.text))

  expect(claims.length).toBeGreaterThan(0)
  expect(claims.filter((block) => !NAMES_THE_EXCEPTION.test(block.text)).map((block) => block.source)).toEqual([])
})
