/// <reference types="bun" />
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { Glob } from 'bun'
import turbo from '../turbo.json'
import { nameImportedFiles } from './build-package'

const REPO_ROOT = join(import.meta.dir, '..')

let dist = ''

beforeAll(() => {
  dist = mkdtempSync(join(tmpdir(), 'kizunasync-declarations-'))

  for (const file of ['index.d.ts', 'types.d.ts', 'query/index.d.ts', 'query/filter.d.ts', 'both.d.ts', 'both/index.d.ts']) {
    mkdirSync(dirname(join(dist, file)), { recursive: true })
    writeFileSync(join(dist, file), '')
  }
})

afterAll(() => rmSync(dist, { recursive: true, force: true }))

test.each([
  ['', "export * from './types';", "export * from './types.js';"],
  ['', "import type { IRow } from './query';", "import type { IRow } from './query/index.js';"],
  ['', "export {\n  A,\n} from \"./both\";", "export {\n  A,\n} from \"./both.js\";"],
  ['', "row: import('./types').IRow | import('./query').IRow", "row: import('./types.js').IRow | import('./query/index.js').IRow"],
  ['query', "import { IRow } from '../types';", "import { IRow } from '../types.js';"],
  ['query', "import { IRow } from '.';", "import { IRow } from './index.js';"],
  ['query', "import { IRow } from '..';", "import { IRow } from '../index.js';"],
])('in %p, %j names its file', (dir, text, named) => {
  expect(nameImportedFiles(text, join(dist, dir))).toBe(named)
})

test.each([
  "import type { SupabaseClient } from '@supabase/supabase-js';",
  "import { IRow } from 'kizunasync';",
  "/** import { rows } from './rows' */",
  " * import { rows } from './rows'",
  "// from './rows'",
  "export declare const NOTE = './rows';",
])('%j stays as written', (text) => {
  expect(nameImportedFiles(text, dist)).toBe(text)
})

test('an import with no declaration file stops the build', () => {
  expect(() => nameImportedFiles("export * from './rows';", dist)).toThrow('./rows has no declaration file')
})

test('a shared build script is part of the cache key of every package it builds', () => {
  const scripts = [...new Glob('packages/*/package.json').scanSync(REPO_ROOT)].flatMap((path) => {
    const { build = '' } = (JSON.parse(readFileSync(join(REPO_ROOT, path), 'utf8')) as { scripts?: { build?: string } }).scripts ?? {}

    return [...build.matchAll(/\.\.\/\.\.\/(scripts\/[\w./-]+)/g)].map(([, script]) => script)
  })

  expect(new Set(scripts)).toEqual(new Set(['scripts/build-package.ts']))
  expect(turbo.tasks.build.inputs).toEqual(expect.arrayContaining(scripts.map((script) => `$TURBO_ROOT$/${script}`)))
  expect(turbo.globalDependencies).toContain('tsconfig.base.json')
})
