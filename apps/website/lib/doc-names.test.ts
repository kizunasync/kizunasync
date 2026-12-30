/**
 * A docs page that puts a path or a TypeScript name in inline code sends the reader to it, so the repository has to
 * hold it.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { listRepositoryFiles, REPO_ROOT } from './doc-code-blocks'
import { readProse } from './markdown-tables'

const PLACEHOLDER = /[\s*<>{}[\]$…]|\.\.\./

/** A type, interface, or enum prefix followed by a mixed-case name, or a hook; a `.member` or call may follow. */
const IDENTIFIER = /^([ITE][A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*|use[A-Z][A-Za-z0-9]*)(?:[.(].*)?$/

const DECLARATION = /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:interface|type|class|function\*?|const)\s+([A-Za-z_$][\w$]*)/gm

const EXEMPT = new Map([
  ['useEffect', 'React built-in'],
  ['useCallback', 'React built-in'],
  ['useMemo', 'React built-in'],
  ['apps/demo/dist', 'build output'],
])

const read = (file: string): string => readFileSync(join(REPO_ROOT, file), 'utf8')

interface ISpan {
  at: string
  token: string
  before: string
  after: string
}

/** Every inline code span outside fences that holds one token, with the text around it on its line. */
function readSpans(page: string): ISpan[] {
  const spans: ISpan[] = []

  for (const [index, line] of readProse(page).entries()) {
    for (const match of line.matchAll(/(?<!`)`([^`]+)`(?!`)/g)) {
      const token = match[1] ?? ''

      if (!PLACEHOLDER.test(token) && !EXEMPT.has(token)) {
        spans.push({ at: `${page}:${index + 1}`, token, before: line.slice(0, match.index), after: line.slice(match.index + match[0].length) })
      }
    }
  }

  return spans
}

function listPathsAndFolders(files: string[]): Set<string> {
  const paths = new Set(files)

  for (const file of files) {
    for (let folder = posix.dirname(file); folder !== '.'; folder = posix.dirname(folder)) {
      paths.add(folder)
    }
  }

  return paths
}

describe('names in inline code', () => {
  const files = listRepositoryFiles([])
  const paths = listPathsAndFolders(files)
  const topFolders = new Set(files.filter((file) => file.includes('/')).map((file) => file.split('/')[0]))
  const declared = new Set(files.filter((file) => /^(?:packages|apps|examples)\/.*\.(?:tsx?|vue)$/.test(file)).flatMap((file) => [...read(file).matchAll(DECLARATION)].map((match) => match[1])))
  const spans = listRepositoryFiles(['docs/**/*.md', 'README.md', 'CONTRIBUTING.md']).flatMap(readSpans)

  const isPath = (token: string): boolean => /^[A-Z][A-Z_-]*\.md$/.test(token) || (token.includes('/') && topFolders.has(token.split('/')[0]))

  const findPathFault = (span: ISpan): string | null => {
    const path = span.token.replace(/[#:].*$/, '').replace(/\/$/, '')

    if (/No root $/.test(span.before) && /^ exists/.test(span.after)) {
      return paths.has(path) ? `${span.at} denies a tracked root ${path}` : null
    }
    if (/^[^/]+\.md$/.test(path) && /\bnested $/.test(span.before)) {
      return null
    }
    const page = span.at.split(':')[0] ?? ''

    return paths.has(path) || paths.has(posix.join(posix.dirname(page), path)) ? null : `${span.at} names an untracked ${path}`
  }

  test('inline code names only paths and identifiers the repository has', () => {
    const named = spans.filter((span) => isPath(span.token))
    const identifiers = spans.flatMap((span) => {
      const name = IDENTIFIER.exec(span.token)?.[1]

      return name === undefined || EXEMPT.has(name) ? [] : [{ at: span.at, name }]
    })
    const faults = [
      ...named.map(findPathFault).filter((fault) => fault !== null),
      ...identifiers.filter(({ name }) => !declared.has(name)).map(({ at, name }) => `${at}: ${name} has no declaration`),
    ]

    expect(named.length).toBeGreaterThan(100)
    expect(identifiers.length).toBeGreaterThan(300)
    expect(faults).toEqual([])
  })
})
