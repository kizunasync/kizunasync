/// <reference types="bun" />
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, test } from 'bun:test'
import { listRepositoryFiles, readRepoText, REPO_ROOT } from './lib/repository'

const REFERENCING_FILES = [':(glob).github/**/*.yml', 'scripts', 'turbo.json', 'deny.toml', 'eslint.config.js', '.env.example']
const COMMENTS = /\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm
const ROOT_PREFIX = /\$TURBO_ROOT\$\/|\$\{?[A-Z_]+\}?"?\/|(?<![\w.])\.\//g
/** A comment may cite a file as `@` plus a path relative to its own folder. */
const RELATIVE_CITATION = /@(\.\.?\/[\w./-]*\w)/g
const WORKFLOW_NAME = /(?<![\w./*-])[\w-]+\.yml\b/g
const SECTION_HEADING = /^# --- .+? \(([^,)]+)[^)]*\) ---$/gm
const ENV_VARIABLE = /^#?\s*([A-Z][A-Z0-9_]+)=/gm
const STACK_PORTS = /^55\d{3}$/

const REPOSITORY_FILES = listRepositoryFiles()
/** The files and every folder above one, which a glob such as `crates/*` names. */
const REPOSITORY_ENTRIES = [...new Set(REPOSITORY_FILES.flatMap((file) => file.split('/').map((_, index, parts) => parts.slice(0, index + 1).join('/'))))]

function listTopDirectories(): string[] {
  return [...new Set(REPOSITORY_FILES.filter((file) => file.includes('/')).map((file) => file.slice(0, file.indexOf('/'))))]
}

function listPathTokens(text: string, pathToken: RegExp): string[] {
  return [...text.replaceAll(ROOT_PREFIX, '').matchAll(pathToken)].map(([token]) => token.replace(/[.,]+$/, ''))
}

/** The paths git ignores; a glob is asked about one name it could match. */
function listIgnored(paths: string[]): Set<string> {
  const probes = new Map(paths.flatMap((path) => [path, `${path.replace(/\/$/, '')}/`].map((form) => [form.replace(/\*+/g, 'x'), path])))
  const input = [...probes.keys()].join('\n')
  const { stdout } = spawnSync('git', ['check-ignore', '--stdin'], { cwd: REPO_ROOT, input, encoding: 'utf8' })

  return new Set(stdout.split('\n').map((probe) => probes.get(probe) ?? ''))
}

function isMatched(path: string): boolean {
  const glob = new Bun.Glob(path)

  return existsSync(join(REPO_ROOT, path)) || (/[*{]/.test(path) && REPOSITORY_ENTRIES.some((entry) => glob.match(entry)))
}

/** The paths a test builds in its temporary trees are fixtures, so only its comments name files of the repository. */
function readClaims(file: string): string {
  const text = readRepoText(file)

  return file.endsWith('.test.ts') ? (text.match(COMMENTS) ?? []).join('\n') : text
}

/** A glob is also a build output when it covers a directory the root .gitignore names, as turbo exclusions do. */
function coversIgnoredDirectory(path: string): boolean {
  const entries = readRepoText('.gitignore').split('\n').filter((line) => line.endsWith('/'))

  return path.includes('*') && entries.some((entry) => new Bun.Glob(path).match(`${entry}x`))
}

test('every path named in a workflow or script exists', () => {
  const directories = listTopDirectories().map((directory) => directory.replaceAll('.', '\\.'))
  const pathToken = new RegExp(`(?<![\\w./@$}{*-])(?:${directories.join('|')})/[\\w.*{},/-]*`, 'g')
  const automation = listRepositoryFiles('.github/workflows', '.github/actions').map((file) => file.split('/').at(-1))
  const references = listRepositoryFiles(...REFERENCING_FILES).flatMap((file) => {
    const text = readClaims(file)

    return [
      ...listPathTokens(text, pathToken).map((path) => ({ file, path, isWorkflowName: false })),
      ...[...text.matchAll(RELATIVE_CITATION)].map((citation) => ({ file, path: join(dirname(file), citation[1]!), isWorkflowName: false })),
      ...[...text.matchAll(WORKFLOW_NAME)].map(([name]) => ({ file, path: name, isWorkflowName: true })),
    ]
  })
  const found = new Map([...new Set(references.map((reference) => reference.path))].map((path) => [path, isMatched(path)]))
  const missing = references.filter((reference) => !reference.isWorkflowName ? !found.get(reference.path) : !automation.includes(reference.path))
  const ignored = listIgnored(missing.map((reference) => reference.path))

  expect(references.length).toBeGreaterThan(100)
  expect(missing.filter((reference) => !ignored.has(reference.path) && !coversIgnoredDirectory(reference.path)).map((reference) => `${reference.file}: ${reference.path}`)).toEqual([])
})

/** The ports of the tables of a Supabase config, at any depth. */
function listPorts(table: object): number[] {
  return Object.entries(table).flatMap(([key, value]) => {
    if (typeof value === 'object' && value !== null) {
      return listPorts(value as object)
    }
    return /(^|_)port$/.test(key) ? [Number(value)] : []
  })
}

function listSections(): { directory: string; variables: string[] }[] {
  const template = readRepoText('.env.example')
  const headings = [...template.matchAll(SECTION_HEADING)]

  return headings.map((heading, index) => {
    const body = template.slice(heading.index, headings[index + 1]?.index)

    return { directory: heading[1]!, variables: [...body.matchAll(ENV_VARIABLE)].map((match) => match[1]!) }
  })
}

function findSectionFaults({ directory, variables }: { directory: string; variables: string[] }, isStack: boolean): string[] {
  const sources = listRepositoryFiles(directory).filter((file) => !file.endsWith('.md')).map(readRepoText).join('\n')
  const unread = variables.filter((variable) => !new RegExp(`\\b${variable}\\b`).test(sources))

  if (!isStack) {
    return unread.map((variable) => `${directory} does not name ${variable}`)
  }
  const config = `${directory}/supabase/config.toml`

  if (!existsSync(join(REPO_ROOT, config))) {
    return [`${directory} has no supabase/config.toml`]
  }
  const ports = listPorts(Bun.TOML.parse(readRepoText(config)) as object)
  const outside = ports.filter((port) => !STACK_PORTS.test(String(port))).map((port) => `${config}: port ${port} is outside 55xxx`)

  return [...outside, ...(ports.length === 0 || unread.length === variables.length ? [`${directory} holds no stack`] : [])]
}

test('every environment section names the directory that reads it', () => {
  const sections = listSections()
  const isStackHeading = /^# --- Local Supabase stack \(.+, ports 55xxx\) ---$/m.test(readRepoText('.env.example'))

  expect(isStackHeading).toBe(true)
  expect(sections).toHaveLength(7)
  expect(sections.filter((section) => section.variables.length === 0)).toEqual([])
  expect(sections.flatMap((section, index) => findSectionFaults(section, index === 0))).toEqual([])
})
