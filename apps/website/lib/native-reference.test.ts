/**
 * The Swift and Kotlin method pages against the functions they document: parameter names, which ones are required, and
 * the error codes, which have to be in the catalog the engine crate generates.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { listRepositoryFiles, REPO_ROOT } from './doc-code-blocks'
import { splitCells } from './markdown-tables'
import { listFunctions, readNativeCode, type INativeFunction, type TNativeLanguage } from './native-sources'

const CLIENT_TYPES = ['KizunaSyncClient', 'KizunaSyncTable']

/** Pages whose function does not carry the page's name. */
const PAGE_FUNCTIONS: Record<string, string> = { 'fetch-data': 'query' }

/** Operation pages show the low-level `apply` with only the parameters that operation reads. */
const OPERATION_PAGES = new Set(['insert-data', 'update-data', 'delete-data'])

const read = (file: string): string => readFileSync(join(REPO_ROOT, file), 'utf8')

const toCamelCase = (slug: string): string => slug.replace(/-(\w)/g, (_match, letter: string) => letter.toUpperCase())

const readSection = (page: string, title: string): string => page.split(`\n## ${title}\n`)[1]?.split('\n## ')[0] ?? ''

interface ISignature {
  heading: string | null

  /** `null` when a signature heading has no table under it. */
  rows: Array<{ name: string; isRequired: boolean }> | null
}

/** The first table under `## Parameters` and under each signature heading in it. */
function readSignatures(page: string): ISignature[] {
  return readSection(page, 'Parameters')
    .split(/^(?=###)/m)
    .flatMap((part) => {
      const heading = /^### `([^`]+)`/.exec(part)?.[1] ?? null
      const table = /(?:^\|.*\n?)+/m.exec(part)?.[0].trim().split('\n') ?? []

      if (part.startsWith('###') && heading === null) {
        return []
      }

      if (table.length === 0) {
        return heading === null ? [] : [{ heading, rows: null }]
      }
      const rows = table
        .slice(2)
        .map(splitCells)
        .map(([name = '', , required = '']) => ({ name: name.replaceAll('`', ''), isRequired: required === 'Yes' }))

      return [{ heading, rows: rows.filter(({ name }) => name !== '(none)' && !/[.[]/.test(name)) }]
    })
}

/** `from(_:).insert(_:)` names `insert`. */
const nameSignature = (heading: string): string => /(\w+)\([^()]*\)$/.exec(heading)?.[1] ?? heading

/** What differs between a signature's table and its function. */
function findMismatch(signature: ISignature & { rows: NonNullable<ISignature['rows']> }, target: INativeFunction, mayOmit: boolean): string | null {
  const listed = new Set(signature.rows.map((row) => row.name))
  const expected = target.parameters.filter(({ name, hasDefault }) => listed.has(name) || !(mayOmit && hasDefault))
  const shape = (rows: Array<{ name: string; isRequired: boolean }>): string => rows.map(({ name, isRequired }) => `${name}${isRequired ? '' : '?'}`).join(', ')
  const wanted = shape(expected.map(({ name, hasDefault }) => ({ name, isRequired: !hasDefault })))
  const documented = shape(signature.rows)

  return wanted === documented ? null : `${target.name} takes (${wanted}) and the table lists (${documented})`
}

function listCodes(page: string): string[] {
  return readSection(page, 'Errors')
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .flatMap((line) => [...(splitCells(line)[0] ?? '').matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? ''))
}

describe('native method pages', () => {
  test('native method pages match the functions and error codes they document', () => {
    const catalog = new Set((JSON.parse(read('packages/protocol/spec/engine-errors.json')) as Array<{ code: string }>).map((entry) => entry.code))
    const faults: string[] = []
    let signatureCount = 0
    let codeCount = 0

    for (const language of ['swift', 'kotlin'] satisfies TNativeLanguage[]) {
      const code = readNativeCode(language)
      const functions = CLIENT_TYPES.flatMap((type) => listFunctions(code, language, type))
      const pages = listRepositoryFiles([`docs/reference/${language}/*.md`]).filter((file) => /^pageKind: method$/m.test(read(file)))

      for (const file of pages) {
        const page = read(file)
        const slug = posix.basename(file, '.md')
        const signatures = readSignatures(page)
        const codes = listCodes(page)

        for (const { heading, rows } of signatures) {
          if (rows === null) {
            faults.push(`${file}: ${heading} has no parameters table`)
            continue
          }
          const name = heading === null ? (PAGE_FUNCTIONS[slug] ?? toCamelCase(slug)) : nameSignature(heading)
          const target = functions.find((candidate) => candidate.name === name)
          const mayOmit = name === 'apply' && OPERATION_PAGES.has(slug)
          const fault = target === undefined ? `no function ${name}` : findMismatch({ heading, rows }, target, mayOmit)

          if (fault !== null) {
            faults.push(`${file}: ${fault}`)
          }
        }
        if (signatures.length === 0) {
          faults.push(`${file}: no parameters table`)
        }
        faults.push(...codes.filter((documented) => !catalog.has(documented)).map((documented) => `${file}: ${documented} is not in the error catalog`))
        signatureCount += signatures.length
        codeCount += codes.length
      }
    }

    expect(signatureCount).toBeGreaterThanOrEqual(50)
    expect(codeCount).toBeGreaterThanOrEqual(100)
    expect(faults).toEqual([])
  })
})
