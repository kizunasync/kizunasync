/**
 * No lane builds and drives the native app shells, so these source rules are what keeps them releasing a replaced
 * client and showing every scheduler and token failure.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listRepositoryFiles, REPO_ROOT } from './doc-code-blocks'
import { readBalanced, splitTopLevel, stripCommentsAndStrings } from './source-text'

const TEST_FOLDER = /\/(?:Tests|test|androidTest)\//

const CLIENT = 'KizunaSyncClient()'

/** A token handed over where its failure is dropped: behind `try?`, or inside a `runCatching` block. */
const SWALLOWED_TOKEN = /\btry\?\s+(?:await\s+)?[\w.?!]*setAccessToken\(/

interface IBody {
  name: string
  body: string
}

/** Every function and class of a source with a brace body. */
function readBodies(code: string, declaration: RegExp): IBody[] {
  return [...code.matchAll(declaration)].flatMap((match) => {
    const parameters = match.index + match[0].length - 1
    const afterParameters = parameters + (readBalanced(code, parameters)?.length ?? 0) + 2
    const open = code.indexOf('{', afterParameters)

    return open < 0 ? [] : [{ name: match[1] ?? '', body: readBalanced(code, open) ?? '' }]
  })
}

function findSchedulerFaults(code: string): { count: number; faults: string[] } {
  const calls = [...code.matchAll(/(?<!class )\bKizunaSyncScheduler\(/g)].map((match) => splitTopLevel(readBalanced(code, match.index + match[0].length - 1) ?? ''))

  return { count: calls.length, faults: calls.filter((argumentList) => !argumentList.some((argument) => /^onError\s*[:=]/.test(argument))).map(() => 'scheduler without onError') }
}

function findTokenFaults(code: string): string[] {
  const caught = [...code.matchAll(/\brunCatching\s*\{/g)].map((match) => readBalanced(code, match.index + match[0].length - 1) ?? '')

  return SWALLOWED_TOKEN.test(code) || caught.some((body) => body.includes('setAccessToken(')) ? ['a failed setAccessToken is swallowed'] : []
}

/** A function that opens a client disposes the previous one first, and a ViewModel disposes its own when cleared. */
function findLifetimeFaults(code: string): string[] {
  const functions = readBodies(code, /\b(?:func|fun)\s+(\w+)\s*\(/g)
  const leaks = functions
    .filter(({ body }) => body.includes(CLIENT) && !body.slice(0, body.indexOf(CLIENT)).includes('dispose()'))
    .map(({ name }) => `${name} opens a client without disposing the previous one`)
  const models = [...code.matchAll(/\bclass (\w+)[^\n{]*:\s*ViewModel\(\)[^{]*\{/g)]
    .map((match) => ({ name: match[1] ?? '', body: readBalanced(code, match.index + match[0].length - 1) ?? '' }))
    .filter(({ body }) => body.includes('KizunaSyncClient'))
  const unreleased = models
    .filter(({ body }) => !readBodies(body, /\bfun (onCleared)\s*\(/g).some((cleared) => cleared.body.includes('dispose()')))
    .map(({ name }) => `${name} never disposes its client`)

  return [...leaks, ...unreleased]
}

describe('native example apps', () => {
  test('every example app releases its old client and reports scheduler and token failures', () => {
    for (const extension of ['swift', 'kt']) {
      const sources = listRepositoryFiles([`examples/*.${extension}`]).filter((file) => !TEST_FOLDER.test(file))
      const codes = sources.map((file) => ({ file, code: stripCommentsAndStrings(readFileSync(join(REPO_ROOT, file), 'utf8')) }))
      let schedulers = 0

      const faults = codes.flatMap(({ file, code }) => {
        const scheduled = findSchedulerFaults(code)

        schedulers += scheduled.count

        return [...scheduled.faults, ...findTokenFaults(code), ...findLifetimeFaults(code)].map((fault) => `${file}: ${fault}`)
      })

      expect(schedulers).toBeGreaterThan(0)
      expect(codes.filter(({ code }) => code.includes(CLIENT)).length).toBeGreaterThan(0)
      expect(faults).toEqual([])
    }
  })
})
