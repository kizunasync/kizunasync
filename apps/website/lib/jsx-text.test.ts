import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseSync } from '@babel/core'
import { listRepositoryFiles, REPO_ROOT } from './doc-code-blocks'

interface IJsxText {
  value: string
  line: number
}

function collectJsxText(node: unknown, found: IJsxText[]): void {
  if (typeof node !== 'object' || node === null) {
    return
  }
  const { type, value, loc } = node as { type?: string; value?: string; loc?: { start: { line: number } } }

  if (type === 'JSXText') {
    found.push({ value: value ?? '', line: loc?.start.line ?? 0 })

    return
  }
  for (const child of Object.values(node)) {
    collectJsxText(child, found)
  }
}

function readJsxText(file: string): IJsxText[] {
  const tree = parseSync(readFileSync(join(REPO_ROOT, file), 'utf8'), {
    babelrc: false,
    configFile: false,
    filename: join(REPO_ROOT, file),
    presets: [['@babel/preset-typescript', { ignoreExtensions: true }]],
    plugins: ['@babel/plugin-syntax-jsx'],
  })
  const found: IJsxText[] = []

  collectJsxText(tree, found)

  return found
}

test('no JSX text prints a literal backtick', () => {
  const nodes = listRepositoryFiles(['apps/*.tsx', 'packages/*.tsx'])
    .filter((file) => !file.includes('.test.'))
    .flatMap((file) => readJsxText(file).map((node) => ({ ...node, file })))
  const printed = nodes
    .filter((node) => node.value.includes('`'))
    .map((node) => `${node.file}:${node.line + node.value.slice(0, node.value.indexOf('`')).split('\n').length - 1}`)

  expect(nodes.length).toBeGreaterThan(0)
  expect(printed).toEqual([])
})
