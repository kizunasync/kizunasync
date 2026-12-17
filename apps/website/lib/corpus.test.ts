import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { corpusCaseCount, executedCaseCount } from './corpus'
import { listRepositoryFiles } from './doc-code-blocks'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../../..')
const manifestPath = resolve(repo, 'packages/protocol/cases/manifest.json')
const scenariosPath = resolve(repo, 'crates/kizunasync-scenarios/scenarios.json')

interface IManifestCase {
  file: string | null
}

interface IScenariosFile {
  scenarios: unknown[]
}

// MARK: - Stated counts

interface IClaim {
  source: string
  stated: number
  expected: number
}

type TCorpusCount = 'executed' | 'entries'

/** The phrases that count the corpus; each capture group is one count, in the order of `counts`. */
const CORPUS_PHRASES: ReadonlyArray<{ pattern: RegExp; counts: TCorpusCount[] }> = [
  { pattern: /(\d+) (?:executable cases )?of the (\d+) (?:manifest entries|cases|in the manifest)/g, counts: ['executed', 'entries'] },
  { pattern: /(\d+) executable (?:cases|runs)/g, counts: ['executed'] },
  { pattern: /(?:manifest|corpus)\b.*?\b(?:holds|registers|contains) (\d+) (?:entries|cases)/g, counts: ['entries'] },
  { pattern: /(\d+)-entry corpus manifest/g, counts: ['entries'] },
  { pattern: /(\d+) (?:cases|of them) execute\b/g, counts: ['executed'] },
  { pattern: /of which (\d+) execute\b/g, counts: ['executed'] },
  { pattern: /execute (\d+) and skip/g, counts: ['executed'] },
  { pattern: /resolves (\d+) runs/g, counts: ['executed'] },
  { pattern: /passed=(\d+) failed=0/g, counts: ['executed'] },
  { pattern: /(\d+)-case corpus\b/g, counts: ['entries'] },
  { pattern: /(\d+) passed, 0 failed/g, counts: ['executed'] },
]

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
const NUMBER_WORD = `(${NUMBER_WORDS.join('|')})`
const SLICES = new RegExp(`\\b${NUMBER_WORD} slices\\b`, 'gi')
const CANDIDATES = new RegExp(`\\b(?:${NUMBER_WORD} candidates|none of the ${NUMBER_WORD})\\b`, 'gi')
const SELECT_ENGINE = 'packages/core/src/query/select-engine.ts'

function read(file: string): string {
  return readFileSync(resolve(repo, file), 'utf8')
}

function listMarkdown(): string[] {
  return listRepositoryFiles(['*.md']).filter((file) => file !== 'CHANGELOG.md')
}

function listCorpusClaims(): IClaim[] {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { cases: IManifestCase[] }
  const expected = { executed: manifest.cases.filter((entry) => entry.file !== null).length, entries: manifest.cases.length }

  return listMarkdown().flatMap((file) =>
    read(file).split('\n').flatMap((text, index) =>
      CORPUS_PHRASES.flatMap(({ pattern, counts }) =>
        [...text.matchAll(pattern)].flatMap((match) =>
          counts.map((count, group) => ({
            source: `${file}:${index + 1}`,
            stated: Number(match[group + 1]),
            expected: expected[count],
          })),
        ),
      ),
    ),
  )
}

function listWordClaims(options: { file: string; text: string; firstLine: number; pattern: RegExp; expected: number }): IClaim[] {
  const { file, text, firstLine, pattern, expected } = options

  return text.split('\n').flatMap((line, index) =>
    [...line.matchAll(pattern)].map((match) => ({
      source: `${file}:${firstLine + index}`,
      stated: NUMBER_WORDS.indexOf((match[1] ?? match[2] ?? '').toLowerCase()),
      expected,
    })),
  )
}

function listSliceClaims(): IClaim[] {
  const call = /xcodebuild -create-xcframework(?:.*\\\n)*.*/.exec(read('scripts/build-xcframework.sh'))?.[0] ?? ''
  const expected = [...call.matchAll(/^\s*-library /gm)].length

  return listMarkdown().flatMap((file) => listWordClaims({ file, text: read(file), firstLine: 1, pattern: SLICES, expected }))
}

function listCandidateClaims(): IClaim[] {
  const engine = read(SELECT_ENGINE)
  const expected = [...(engine.split('export const selectEngine')[1] ?? '').matchAll(/kind: 'rust'/g)].length
  const header = /\/\*\*[\s\S]*?\*\//.exec(engine)
  const firstLine = engine.slice(0, header?.index ?? 0).split('\n').length
  const pages = listMarkdown()
    .map((file) => ({ file, text: read(file), firstLine: 1 }))
    .filter((page) => page.text.includes('ENGINE_UNAVAILABLE'))

  return [...pages, { file: SELECT_ENGINE, text: header?.[0] ?? '', firstLine }].flatMap((page) =>
    listWordClaims({ ...page, pattern: CANDIDATES, expected }),
  )
}

function reportStale(claims: IClaim[]): string[] {
  return claims
    .filter((claim) => claim.stated !== claim.expected)
    .map((claim) => `${claim.source} states ${claim.stated}, expected ${claim.expected}`)
}

describe('protocol corpus stats', () => {
  test('corpusCaseCount and executedCaseCount match the manifest', () => {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { cases: IManifestCase[] }

    expect(corpusCaseCount()).toBe(manifest.cases.length)
    expect(executedCaseCount()).toBe(manifest.cases.filter((entry) => entry.file !== null).length)
    expect(executedCaseCount()).toBeLessThanOrEqual(corpusCaseCount())
    expect(corpusCaseCount() - executedCaseCount()).toBe(1)
  })

  test('the landing page reads the count from the helper, not a literal', () => {
    const source = readFileSync(resolve(repo, 'apps/website/components/home/key-numbers-section.tsx'), 'utf8')

    expect(source).toContain('corpusCaseCount()')
    expect(/value=\{\d+\}\s*label="protocol corpus cases"/.test(source)).toBe(false)
  })

  test('protocol-overview pins the shared scenario count from scenarios.json', () => {
    const scenarios = JSON.parse(readFileSync(scenariosPath, 'utf8')) as IScenariosFile
    const count = scenarios.scenarios.length
    const overview = readFileSync(resolve(repo, 'docs/sync/protocol-overview.md'), 'utf8')

    expect(overview).toContain(
      `replay the ${count} shared scenarios in \`crates/kizunasync-scenarios/scenarios.json\``,
    )
  })

  test('status.md TLA count matches properties/index.json', () => {
    const index = JSON.parse(
      readFileSync(resolve(repo, 'packages/protocol/properties/index.json'), 'utf8'),
    ) as Record<string, { tla?: string }>
    const count = Object.values(index).filter((entry) => typeof entry.tla === 'string').length
    const status = readFileSync(resolve(repo, 'docs/getting-started/status.md'), 'utf8')
    const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine']

    expect(status).toContain(`${words[count]} TLA+`)
  })

  test('the landing page RPC count matches the protocol reference table', () => {
    const protocol = readFileSync(resolve(repo, 'docs/reference/protocol.md'), 'utf8')
    const surface = protocol.split('## Authenticated SQL surface')[1]?.split('\n## ')[0] ?? ''
    const rpcCount = [...surface.matchAll(/^\| \[`kizunasync\.\w+`\]/gm)].length
    const source = readFileSync(resolve(repo, 'apps/website/components/home/key-numbers-section.tsx'), 'utf8')
    const match = source.match(/value=\{(\d+)\}\s*label="authenticated public RPCs"/)

    expect(match).not.toBeNull()
    expect(Number(match?.[1])).toBe(rpcCount)
  })

  test('every document that counts the corpus agrees with the manifest', () => {
    const claims = listCorpusClaims()

    expect(claims.length).toBeGreaterThanOrEqual(10)
    expect(reportStale(claims)).toEqual([])
  })

  test('every stated count of cases, slices and engine candidates matches its source', () => {
    const slices = listSliceClaims()
    const candidates = listCandidateClaims()

    expect(slices.length).toBeGreaterThan(0)
    expect(candidates.length).toBeGreaterThan(0)
    expect(reportStale([...listCorpusClaims(), ...slices, ...candidates])).toEqual([])
  })
})
