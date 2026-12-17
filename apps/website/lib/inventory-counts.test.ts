/**
 * Every count of a repository inventory that a Markdown page spells out, against the inventory in the tree.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { listRepositoryFiles, REPO_ROOT } from './doc-code-blocks'
import { NUMBER_WORDS, readProse, readTableRows } from './markdown-tables'
import { listHookExports } from './source-text'

/** Counts of something other than the inventory: the hooks of one snippet, and the major version of Vue. */
const EXCEPTIONS = [
  { file: 'docs/operations/troubleshooting.md', mention: 'two hooks' },
  { file: 'packages/vue/README.md', mention: '3 composables' },
]

const read = (file: string): string => readFileSync(join(REPO_ROOT, file), 'utf8')

const listCrates = (): string[] => listRepositoryFiles(['crates/*/Cargo.toml']).map((manifest) => dirname(manifest).replace('crates/', ''))

/** Each noun a count can stand before, with the size of what it counts. */
function listInventories(): Array<{ noun: string; size: number }> {
  const published = JSON.parse(read('packages/kizunasync/package.json')) as { publishConfig: { optionalDependencies: Record<string, string> } }
  const examples = new Set(listRepositoryFiles(['examples']).map((file) => file.split('/')[1]))
  const pack = read('packages/supabase-pack/supabase/migrations/0001_kizuna_init.sql')

  return [
    { noun: 'hooks', size: listHookExports(read('packages/react/src/index.ts')).length },
    { noun: 'composables', size: listHookExports(read('packages/vue/src/index.ts')).length },
    { noun: 'crates', size: listCrates().length },
    { noun: '(?:in-repository )?(?:example|reference) apps', size: examples.size },
    { noun: 'platform packages', size: Object.keys(published.publishConfig.optionalDependencies).length },
    { noun: 'public (?:RPCs|functions)', size: [...pack.matchAll(/^grant execute on function kizunasync\.\w+\([^)]*\) to authenticated;/gm)].length },
    { noun: 'local migrations', size: listRepositoryFiles(['packages/supabase-pack/supabase/migrations/*.sql']).length },
  ]
}

const toNumber = (word: string): number => (/^\d+$/.test(word) ? Number(word) : NUMBER_WORDS.indexOf(word.toLowerCase()))

function findCounts(page: string, noun: string): Array<{ at: string; mention: string; count: number }> {
  const pattern = new RegExp(`\\b(\\d+|${NUMBER_WORDS.join('|')}) ${noun}\\b`, 'gi')

  return readProse(page).flatMap((line, index) =>
    [...line.matchAll(pattern)]
      .filter((match) => !EXCEPTIONS.some((exception) => exception.file === page && exception.mention === match[0]))
      .map((match) => ({ at: `${page}:${index + 1}`, mention: match[0], count: toNumber(match[1] ?? '') })),
  )
}

describe('inventory counts', () => {
  test('counts of hooks, composables, crates, examples, RPCs and migrations match the tree', () => {
    const pages = listRepositoryFiles(['*.md', ':!CHANGELOG.md'])
    const faults = listInventories().flatMap(({ noun, size }) => {
      const mentions = pages.flatMap((page) => findCounts(page, noun))

      expect({ noun, isCounted: mentions.length > 0 }).toEqual({ noun, isCounted: true })

      return mentions.filter(({ count }) => count !== size).map(({ at, mention }) => `${at} says ${mention} and the tree has ${size}`)
    })
    const table = readTableRows(read('docs/resources/repository-layout.md'), 'Crate').map(([crate = '']) => /`([\w-]+)`/.exec(crate)?.[1] ?? crate)

    expect(faults).toEqual([])
    expect([...table].sort()).toEqual(listCrates().sort())
  })
})
