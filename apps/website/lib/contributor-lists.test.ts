/**
 * The lists the contributor docs spell out, each against the file that owns the list.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { listRepositoryFiles, parseDocBlocks, REPO_ROOT } from './doc-code-blocks'
import { NUMBER_WORDS, readTableRows } from './markdown-tables'
import { listHookExports } from './source-text'

/** The bridge each `cdylib` crate is; a new one has to be named here and in the docs. */
const BRIDGES: Record<string, string> = { 'kizunasync-napi': 'N-API', 'kizunasync-ffi': 'UniFFI', 'kizunasync-wasm': 'WebAssembly' }

const CONTRIBUTOR_PAGES = ['CONTRIBUTING.md', 'docs/resources/contribute.md']

const read = (file: string): string => readFileSync(join(REPO_ROOT, file), 'utf8')

const readScripts = (file: string): Record<string, string | undefined> => (JSON.parse(read(file)) as { scripts: Record<string, string> }).scripts

const readRow = (page: string, header: string, path: string): string => readTableRows(read(page), header).find(([first]) => first === `\`${path}\``)?.[1] ?? ''

function readCommentedCommands(page: string): Array<{ at: string; script: string; comment: string }> {
  return parseDocBlocks(page, read(page))
    .filter((block) => block.lang === 'bash')
    .flatMap((block) =>
      block.lines.flatMap((line, index) => {
        const match = /^bun run (test|type-check|build)\s+#(.*)$/.exec(line)

        return match === null ? [] : [{ at: `${page}:${block.line + index}`, script: match[1] ?? '', comment: match[2] ?? '' }]
      }),
    )
}

/** The words a `bun run` comment owes: cargo when the Cargo adapter has the script, and each cargo-gate step of the root one. */
function listOwedWords(script: string): string[] {
  const root = readScripts('package.json')[script] ?? ''
  const steps = [...root.matchAll(/cargo-gate\.ts ([a-z-]+)/g)].map((match) => match[1] ?? '')

  return [...(readScripts('tools/cargo/package.json')[script] === undefined ? [] : ['cargo']), ...steps]
}

describe('contributor lists', () => {
  test('contributor lists name every hook, bridge, script step and engine value', () => {
    const hooks = listHookExports(read('packages/react/src/index.ts'))
    const hookRow = readRow('CONTRIBUTING.md', 'Path', 'packages/react')
    const crates = listRepositoryFiles(['crates/*/Cargo.toml']).filter((manifest) => /^crate-type\s*=.*"cdylib"/m.test(read(manifest)))
    const crateRow = readRow('docs/resources/contribute.md', 'Path', 'crates/')
    const commands = CONTRIBUTOR_PAGES.flatMap(readCommentedCommands)
    const union = /^export type TEngineKind = (.+)$/m.exec(read('packages/core/src/query/select-engine.ts'))?.[1] ?? ''
    const engines = union.split('|').map((member) => member.trim())
    const enginePages = listRepositoryFiles(['*.md', ':!CHANGELOG.md']).filter((page) => read(page).includes('kizunasync.engine'))

    expect([...hookRow.matchAll(/`(use\w+)`/g)].map((match) => match[1]).sort()).toEqual([...hooks].sort())
    expect(hookRow).toContain(`${NUMBER_WORDS[hooks.length]} hooks`)

    expect(crates.length).toBeGreaterThan(0)

    for (const manifest of crates) {
      const crate = dirname(manifest).replace('crates/', '')

      expect(Object.keys(BRIDGES)).toContain(crate)
      expect(crateRow).toContain(BRIDGES[crate] ?? crate)
    }
    expect(commands.length).toBeGreaterThanOrEqual(3)

    const unnamed = commands.flatMap(({ at, script, comment }) => listOwedWords(script).filter((word) => !comment.toLowerCase().includes(word)).map((word) => `${at}: the ${script} comment omits ${word}`))

    expect(unnamed).toEqual([])
    expect(engines.length).toBeGreaterThan(0)
    expect(enginePages.length).toBeGreaterThan(3)
    expect(enginePages.flatMap((page) => engines.filter((value) => !read(page).includes(value)).map((value) => `${page} names kizunasync.engine without ${value}`))).toEqual([])
  })
})
