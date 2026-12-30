/// <reference types="bun" />
import { dirname, join } from 'node:path'
import { expect, test } from 'bun:test'
import { listRepositoryFiles, readRepoText, REPO_ROOT } from './lib/repository'

interface ICargoManifest {
  workspace?: { members?: string[]; lints?: { clippy?: Record<string, unknown> } }
  lints?: { workspace?: boolean }
}

interface ISpan {
  start: number
  end: number
}

const DENIED = ['unwrap_used', 'expect_used', 'panic']
const OPAQUE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|b?r(#*)"[\s\S]*?"\1|b?"(?:\\[\s\S]|[^"\\])*"|b?'(?:\\[^\n]+?|[^'\\\n])'/g
const OPT_OUT = /#!?\[(?:cfg_attr\([^\]]*?,\s*)?(?:allow|expect)\([^\]]*?clippy::(?:unwrap_used|expect_used|panic)\b[^\]]*\]/g
const TEST_ONLY = /#!?\[cfg(?:_attr)?\((?:test\b|all\(test\b)/
const TEST_ITEM = /#!?\[cfg\((?:test\b|all\(test\b)/
const ATTRIBUTE_RUN = /(?:#!?\[[^\]]*\]\s*)+/g

function readCargo(file: string): ICargoManifest {
  return Bun.TOML.parse(readRepoText(file)) as ICargoManifest
}

/** The source with comments and literals blanked, so that only code has braces, attributes and lint names. */
function maskRust(source: string): string {
  return source.replace(OPAQUE, (literal) => literal.replace(/[^\n]/g, ' '))
}

/** Where the item that starts at `from` ends: its `;` or `,`, the brace that closes its body, or the brace of the block that holds it. */
function findItemEnd(code: string, from: number): number {
  let depth = 0
  let isBody = false

  for (let index = from; index < code.length; index++) {
    const char = code[index]!

    isBody ||= char === '{' && depth === 0
    depth += '([{'.includes(char) ? 1 : ')]}'.includes(char) ? -1 : 0

    if (depth < 0) {
      return index
    }
    if (depth === 0 && (char === ';' || (isBody ? char === '}' : char === ','))) {
      return index
    }
  }
  return code.length
}

/** The spans of the items compiled for tests alone. */
function listTestSpans(code: string): ISpan[] {
  return [...code.matchAll(ATTRIBUTE_RUN)]
    .filter((run) => TEST_ITEM.test(run[0]))
    .map((run) => ({ start: run.index, end: TEST_ITEM.exec(run[0])![0].startsWith('#!') ? code.length : findItemEnd(code, run.index + run[0].length) }))
}

const isInside = (spans: ISpan[], offset: number): boolean => spans.some((span) => offset >= span.start && offset <= span.end)

/** The folder that holds the child modules of `file`. */
function getModuleFolder(file: string): string {
  return /(^|\/)(lib|main|mod)\.rs$/.test(file) ? dirname(file) : file.replace(/\.rs$/, '')
}

/** The files and folders reached only through a `mod` that is compiled for tests alone. */
function listTestModules(sources: Map<string, string>): string[] {
  return [...sources].flatMap(([file, code]) => {
    const spans = listTestSpans(code)

    return [...code.matchAll(/\bmod\s+(\w+)\s*;/g)]
      .filter((declaration) => isInside(spans, declaration.index))
      .flatMap((declaration) => {
        const path = join(getModuleFolder(file), declaration[1]!)

        return [`${path}.rs`, `${path}/`]
      })
  })
}

test('every crate denies unwrap, expect and panic outside tests', () => {
  const { workspace } = readCargo('Cargo.toml')
  const manifests = (workspace?.members ?? []).flatMap((member) => [...new Bun.Glob(`${member}/Cargo.toml`).scanSync({ cwd: REPO_ROOT })])
  const sources = new Map(listRepositoryFiles('crates/*/src/*.rs').map((file) => [file, maskRust(readRepoText(file))]))
  const testModules = listTestModules(sources)
  const isTestFile = (file: string): boolean => testModules.some((module) => file === module || (module.endsWith('/') && file.startsWith(module)))
  const optOuts = [...sources].flatMap(([file, code]) => {
    const spans = listTestSpans(code)

    return [...code.matchAll(OPT_OUT)].map((optOut) => ({ file, line: code.slice(0, optOut.index).split('\n').length, isTestOnly: isTestFile(file) || TEST_ONLY.test(optOut[0]) || isInside(spans, optOut.index) }))
  })

  expect(DENIED.map((lint) => [lint, workspace?.lints?.clippy?.[lint]])).toEqual(DENIED.map((lint) => [lint, 'deny']))
  expect(manifests.length).toBeGreaterThanOrEqual(13)
  expect(manifests.filter((manifest) => readCargo(manifest).lints?.workspace !== true)).toEqual([])
  expect(optOuts.length).toBeGreaterThan(80)
  expect(optOuts.filter((optOut) => !optOut.isTestOnly).map((optOut) => `${optOut.file}:${optOut.line}`)).toEqual([])
})
