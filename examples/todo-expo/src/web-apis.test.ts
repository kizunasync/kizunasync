/// <reference types="bun" />
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, test } from 'bun:test'

// MARK: - What the app imports from react-native

const APP_ROOT = join(import.meta.dir, '..')

const sources = [...new Bun.Glob('{app,src}/**/*.{ts,tsx}').scanSync(APP_ROOT)].filter((path) => !/\.(?:test|ios|android|native)\.tsx?$/.test(path))

const statements = sources.flatMap((path) => readFileSync(join(APP_ROOT, path), 'utf8').match(/^(?:import|export)\b.* from 'react-native'$/gm) ?? [])

const valueStatements = statements.filter((statement) => !statement.startsWith('import type '))

const listNames = (statement: string): string[] => {
  const specifiers = /^import \{([^}]*)\} /.exec(statement)?.[1]

  if (specifiers === undefined) {
    throw new Error(`cannot list the names of: ${statement}`)
  }

  return specifiers.split(',').map((specifier) => specifier.trim()).filter((specifier) => specifier !== '' && !specifier.startsWith('type ')).map((specifier) => specifier.split(' ')[0]!)
}

// MARK: - What react-native-web does with a name

const webExports = join(dirname(Bun.resolveSync('react-native-web/package.json', APP_ROOT)), 'dist/exports')

/** Inert: the module renders the placeholder view, or declares a static method that does nothing. */
const classify = (name: string): 'working' | 'inert' => {
  const source = readFileSync(join(webExports, name, 'index.js'), 'utf8')

  return /UnimplementedView|\bstatic\s+(?:async\s+)?\w+\s*\([^)]*\)\s*\{\s*\}/.test(source) ? 'inert' : 'working'
}

// MARK: - Tests

describe('react-native APIs on the web', () => {
  test('every react-native import has a working web implementation', () => {
    const names = [...new Set(valueStatements.flatMap(listNames))].sort()

    expect(classify('Alert')).toBe('inert')
    expect(names.length).toBeGreaterThan(0)
    expect(names.filter((name) => classify(name) === 'inert')).toEqual([])
  })
})
