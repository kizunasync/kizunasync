import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { expect, test } from 'bun:test'
import { ESLint } from 'eslint'

const ROOT = resolve(import.meta.dir, '../..')
const LINTED_FILE = /\.(ts|tsx|mts|cts|js|mjs|cjs|vue)$/
const eslint = new ESLint({ cwd: ROOT, overrideConfig: { linterOptions: { reportUnusedDisableDirectives: 'error' } } })

/** The files ESLint lints that mention a disable comment, this one apart. */
async function listFilesWithDirectives() {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' }).split('\0')
  const self = relative(ROOT, import.meta.path)
  const mentioning = listed.filter((file) => LINTED_FILE.test(file) && file !== self && readFileSync(resolve(ROOT, file), 'utf8').includes('eslint-disable'))
  const ignored = await Promise.all(mentioning.map((file) => eslint.isPathIgnored(file)))

  return mentioning.filter((_, index) => !ignored[index])
}

test('every eslint-disable comment suppresses a report', async () => {
  const files = await listFilesWithDirectives()

  expect(files.length).toBeGreaterThan(0)

  const results = await eslint.lintFiles(files)
  const failures = results.flatMap(({ filePath, messages }) =>
    messages.filter((message) => message.fatal === true || message.message.startsWith('Unused eslint-disable directive')).map((message) => `${relative(ROOT, filePath)}:${message.line} ${message.message}`),
  )

  expect(failures).toEqual([])
})
