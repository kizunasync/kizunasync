import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDocBlocks } from './doc-code-blocks'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../../..')
const componentSource = readFileSync(resolve(repo, 'apps/website/components/quickstart-tabs.tsx'), 'utf8')

/** Every quickstart tab's real client-bootstrap guide, by label. */
const GUIDE_FILES: Record<string, string> = {
  React: 'docs/getting-started/react.md',
  Vue: 'docs/getting-started/vue.md',
  'Expo/React Native': 'docs/getting-started/expo.md',
  Swift: 'docs/getting-started/native-clients.md',
  Kotlin: 'docs/getting-started/native-clients.md',
  'Vanilla / other': 'docs/getting-started/vanilla-js.md',
}

function parseSnippets(source: string): Array<[string, string]> {
  const pattern = /label:\s*'([^']+)'[\s\S]*?code:\s*`([\s\S]*?)`,\n {2}\},/g

  return [...source.matchAll(pattern)].map((match) => [match[1]!, match[2]!])
}

/** The text a template literal holds, with its escapes undone. */
const unescapeTemplate = (code: string): string => code.replace(/\\([`$\\])/g, '$1')

/** A JavaScript tab holds one file per `// path.ext` label line. */
const splitFiles = (code: string): string[] => code.split(/\n+(?=\/\/ [\w./-]+\.\w+\n)/)

const findMissingLine = (lines: string[], block: string[]): string | undefined => {
  let next = 0

  return lines.find((line) => {
    const found = block.indexOf(line, next)

    next = found + 1

    return found < 0
  })
}

/** camelCase, PascalCase, or snake_case tokens; skips plain lowercase prose words. */
function extractIdentifiers(code: string): string[] {
  const tokens = code.match(/[A-Za-z_][A-Za-zA-Z0-9_]*/g) ?? []
  const identifiers = tokens.filter(
    (token) => token.length > 2 && (/[a-z][A-Z]/.test(token) || /^[A-Z]/.test(token) || token.includes('_')),
  )

  return [...new Set(identifiers)]
}

describe('quickstart tabs follow their runtime guides', () => {
  const snippets = parseSnippets(componentSource)

  test('every snippet label has a known guide', () => {
    expect(snippets.length).toBeGreaterThan(0)

    for (const [label] of snippets) {
      expect(Object.keys(GUIDE_FILES)).toContain(label)
    }
  })

  for (const [label, code] of snippets) {
    test(`${label} tab: every identifier appears in its guide`, () => {
      const guideFile = GUIDE_FILES[label]

      expect(guideFile).toBeDefined()
      const guide = readFileSync(resolve(repo, guideFile!), 'utf8')
      const identifiers = extractIdentifiers(code)

      expect(identifiers.length).toBeGreaterThan(0)

      for (const identifier of identifiers) {
        expect(guide.includes(identifier)).toBe(true)
      }
    })
  }
  test('each file in a homepage tab is the block its runtime guide shows for the same path', () => {
    expect(snippets.map(([label]) => label).sort()).toEqual(Object.keys(GUIDE_FILES).sort())

    for (const [label, template] of snippets) {
      const guideFile = GUIDE_FILES[label] ?? ''
      const blocks = parseDocBlocks(guideFile, readFileSync(resolve(repo, guideFile), 'utf8'))
      const code = unescapeTemplate(template)

      if (label === 'Swift' || label === 'Kotlin') {
        const file = label === 'Swift' ? 'TodoSync.swift' : 'TodoSync.kt'
        const final = blocks.findLast((block) => block.lines[0]?.endsWith(file))?.lines ?? []

        expect({ label, lineTheGuideLacks: findMissingLine(code.split('\n'), final) }).toEqual({ label, lineTheGuideLacks: undefined })
        continue
      }
      for (const segment of splitFiles(code)) {
        const path = segment.split('\n')[0] ?? ''
        const shown = blocks.filter((block) => block.lines[0] === path).map((block) => block.lines.join('\n').trimEnd())

        expect(path).toStartWith('// ')
        expect(shown.length).toBeGreaterThan(0)
        expect(shown.includes(segment) ? segment : shown[0]).toBe(segment)
      }
    }
  })
})
