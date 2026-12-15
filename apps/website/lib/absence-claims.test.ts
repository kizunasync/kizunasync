import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { listProseLines, listTextSources, listTrackedFiles, readRepoFile } from './repo-files'

interface ISentence {
  file: string
  line: number
  text: string
}

const SITE_COPY = /^apps\/website\/(?:app|components|lib)\/(?!.*\.test\.).*\.tsx?$/
const NEGATION = /\b(?:no|not|never|without|neither|nor|nothing)\b|n['’]t\b/i
const RUST_DENIAL = /\b(?:no|not|never|without|neither|nor)(?:\s+[\w`-]+){0,3}\s+`?(?:Rust|cargo)\b/i
const ISOLATION = /[Ss]ervice[- ][Ww]orkers?|[Cc]ross-[Oo]rigin[- ][Ii]solat|SharedArrayBuffer|\bCOOP\b|\bCOEP\b/
const ISOLATION_IN_CODE = /Cross-Origin-(?:Opener|Embedder)-Policy|serviceWorker\s*\.\s*register/
const TELEMETRY_STATE = /\btelemetry\b[^.]*?\b(?:is|are|stays?|as|turned|switched) (?:on|off)\b|\bby default\b|\bopt(?:s|ed)?[- ](?:in|out)\b|\b(?:turn|switch)(?:s|es|ed)? (?:telemetry )?(?:on|off)\b|\btelemetry (?:on|off)\b/i

function splitSentences(file: string, lines: Array<[number, string]>): ISentence[] {
  return lines.flatMap(([line, content]) => content.split(/\||(?<=[.!?])\s+(?=[A-Z`[])/).map((text) => ({ file, line, text })))
}

function listSentences(): ISentence[] {
  const markdown = listTrackedFiles().filter((file) => file.endsWith('.md') && file !== 'CHANGELOG.md')
  const copy = listTrackedFiles().filter((file) => SITE_COPY.test(file))
  const isComment = (line: string): boolean => /^\s*(?:\/\/|\/\*|\*)/.test(line)

  return [
    ...markdown.flatMap((file) => splitSentences(file, listProseLines(readRepoFile(file)))),
    ...copy.flatMap((file) => splitSentences(file, readRepoFile(file).split('\n').map((line, index): [number, string] => [index + 1, line]).filter(([, line]) => !isComment(line)))),
  ]
}

const describeSentence = ({ file, line, text }: ISentence): string => `${file}:${line} -> ${text.trim()}`

describe('claims of absence', () => {
  test('sentences about the Rust toolchain, page isolation and telemetry agree with the tree', () => {
    const workflow = readRepoFile('.github/workflows/ci.yml')
    const qualityJob = workflow.split('\n  quality:\n')[1]?.split(/^ {2}[\w-]+:$/m)[0] ?? ''

    assert.match(qualityJob, /actions\/wasm-toolchain|\bcargo /, 'the quality job of ci.yml runs no Rust: update the toolchain half')
    const registering = listTextSources().filter((file) => !file.endsWith('.md') && ISOLATION_IN_CODE.test(readRepoFile(file)))

    assert.deepEqual(registering, [], 'a source isolates the page or registers a service worker: update the isolation half')
    const reporting = listTextSources().filter((file) => !file.endsWith('.md') && !SITE_COPY.test(file) && /\btelemetry\b/i.test(readRepoFile(file)))

    assert.deepEqual(reporting, [], 'a source names telemetry: update the telemetry half')
    const page = readRepoFile('docs/operations/ci-cd.md')
    const section = page.split('## Bun/Turbo quality job\n')[1]?.split('\n## ')[0] ?? ''
    const toolchain = splitSentences('docs/operations/ci-cd.md (quality job)', listProseLines(section))
    const sentences = listSentences()

    assert.ok(toolchain.some(({ text }) => /Rust toolchain/.test(text)), 'the quality-job section names no Rust toolchain')
    assert.deepEqual(toolchain.filter(({ text }) => RUST_DENIAL.test(text)).map(describeSentence), [])
    assert.deepEqual(sentences.filter(({ text }) => ISOLATION.test(text) && !NEGATION.test(text)).map(describeSentence), [])
    assert.deepEqual(sentences.filter(({ text }) => /\btelemetry\b/i.test(text) && TELEMETRY_STATE.test(text)).map(describeSentence), [])
  })
})
