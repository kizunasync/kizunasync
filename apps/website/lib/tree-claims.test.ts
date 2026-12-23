import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { listTrackedFiles, readRepoFile } from './repo-files'

interface ILine {
  file: string
  line: number
  text: string
}

interface IClaim {
  fact: string
  holds: () => boolean
  repeats: (line: ILine) => boolean
}

const SCANNED = /\.md$|^apps\/website\/(?:app|components|lib)\/(?!.*\.test\.).*\.tsx?$|^\.github\/.*\.yml$/
/** A negation governs the phrase only when at most three words stand between them. */
const NEGATED_BEFORE = /\b(?:no|not|never|without|neither|nor)(?:\s+[\w-]+){0,3}\s+$/i
const ENGINE_CLAIM = /\b(?:TypeScript|JavaScript) engines?\b|\b(?:two|both|dual|second|fallback) engines?\b/gi
const OTHER_PAIR = /\b(?:two|both|second) (?:[\w-]+ )?(?:databases?|clients?|replicas?)\b/i

const CLAIMS: IClaim[] = [
  {
    fact: 'bunfig.toml sets the isolated linker',
    holds: () => /^linker = "isolated"$/m.test(readRepoFile('bunfig.toml')),
    repeats: ({ text }) => /hoisted linker/i.test(text),
  },
  {
    fact: 'a release workflow is tracked',
    holds: () => listTrackedFiles().some((file) => /^\.github\/workflows\/release(?:-[\w-]+)?\.yml$/.test(file)),
    repeats: ({ text }) => /no (?:public )?release automation|until the release tooling lands/i.test(text),
  },
  {
    fact: 'ci.yml installs the Rust toolchain',
    holds: () => readRepoFile('.github/workflows/ci.yml').includes('actions/wasm-toolchain'),
    repeats: ({ file, text }) => (file === '.github/workflows/ci.yml' || /ci\.yml|`quality`/.test(text)) && /\b(?:JS|JavaScript)-only\b|no Rust toolchain/i.test(text),
  },
  {
    fact: 'the pack manifest lists one migration',
    holds: () => (JSON.parse(readRepoFile('packages/supabase-pack/pack.manifest.json')) as { pack: string[] }).pack.length === 1,
    repeats: ({ text }) => /\b(?:historical|pre-squash)\b/i.test(text) && /\bmigrations?\b/i.test(text),
  },
  {
    fact: "TEngineKind has the one member 'rust'",
    holds: () => /^export type TEngineKind = 'rust'$/m.test(readRepoFile('packages/core/src/query/select-engine.ts')),
    repeats: ({ text }) => !OTHER_PAIR.test(text) && [...text.matchAll(ENGINE_CLAIM)].some((match) => !NEGATED_BEFORE.test(text.slice(0, match.index))),
  },
  {
    fact: 'examples/todo-expo depends on Expo 57 or later',
    holds: () => Number(/"expo": "\D*(\d+)/.exec(readRepoFile('examples/todo-expo/package.json'))?.[1]) >= 57,
    repeats: ({ text }) => text.includes('EXPO_NO_METRO_LAZY=1'),
  },
  {
    fact: 'the sync engine is crates/kizunasync-engine',
    holds: () => listTrackedFiles().includes('crates/kizunasync-engine/Cargo.toml'),
    repeats: ({ text }) => /packages\/core\b[^.]*\bsync engine\b/i.test(text) || /\bsync engine (?:lives in|is|in) `?packages\/core\b/i.test(text),
  },
  {
    fact: 'render_install writes the pack-file ledger rows',
    holds: () => (readRepoFile('crates/kizunasync-cli/src/provision.rs').split('pub fn render_install(')[1]?.split('\n}\n')[0] ?? '').includes('render_pack_file_ledger_sql('),
    repeats: ({ text }) => /\bunversioned\b[^.]*\buntil\b[^.]*\bupgrade\b/i.test(text),
  },
]

/** CHANGELOG.md counts only for its [Unreleased] section; released entries record what was true then. */
function readPublicLines(file: string): ILine[] {
  const source = readRepoFile(file)
  const lines = source.split('\n').map((text, index) => ({ file, line: index + 1, text }))

  if (file !== 'CHANGELOG.md') {
    return lines
  }
  const start = lines.findIndex(({ text }) => text.startsWith('## [Unreleased]'))
  const end = lines.findIndex(({ text }, index) => index > start && text.startsWith('## ['))

  return start < 0 ? [] : lines.slice(start, end < 0 ? lines.length : end)
}

describe('claims the tree can contradict', () => {
  test('no public text states what the tree contradicts', () => {
    const lines = listTrackedFiles().filter((file) => SCANNED.test(file)).flatMap(readPublicLines)

    for (const claim of CLAIMS) {
      assert.ok(claim.holds(), `false in the tree, delete the claim row: ${claim.fact}`)
      assert.deepEqual(lines.filter(claim.repeats).map(({ file, line, text }) => `${file}:${line} -> ${text.trim()}`), [], claim.fact)
    }
    const generated = readRepoFile('packages/core/src/wire/engine-error-codes.generated.ts')
    const codes = [...new Set([...generated.matchAll(/^\s+((?:STORE|ENGINE)_[A-Z_]+):/gm)].map((match) => match[1] ?? ''))]
    const page = readRepoFile('docs/operations/troubleshooting.md')

    assert.ok(codes.length > 0)
    assert.deepEqual(codes.filter((code) => !page.includes(`\`${code}\``)), [], 'open errors missing from the troubleshooting page')
  })
})
