/**
 * The calls and versions the Markdown pages show: the reference tables say which options a call needs, and the
 * manifests say which versions the repository pins.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listRepositoryFiles, parseDocBlocks, REPO_ROOT } from './doc-code-blocks'
import { splitCells } from './markdown-tables'
import { readBalanced, splitTopLevel, stripCommentsAndStrings } from './source-text'

const SCRIPT_LANGUAGES = new Set(['ts', 'typescript', 'tsx', 'vue'])

const read = (file: string): string => readFileSync(join(REPO_ROOT, file), 'utf8')

// MARK: - Reference pages

interface IRequirement {
  name: string
  position: number
  options: string[]
}

/** The first table under `## Parameters`, as `[name, required]` pairs. */
function readParameters(page: string): string[][] {
  const lines = (page.split('\n## Parameters\n')[1] ?? '').split('\n')
  const header = lines.findIndex((line) => line.startsWith('|'))
  const end = lines.findIndex((line, index) => index > header && !line.startsWith('|'))

  return lines.slice(header + 2, end).map((line) => {
    const [name = '', , required = ''] = splitCells(line)

    return [name.replaceAll('`', ''), required]
  })
}

/** The function a page documents and the options its table marks required; `position` is the options argument's. */
function readRequirement(file: string): IRequirement | null {
  const page = read(file)
  const rows = readParameters(page)
  const options = rows.filter(([name = '', required]) => name.startsWith('options.') && required === 'Yes').map(([name = '']) => name.slice('options.'.length))
  const name = /^(?!---|#|\||\s|\w+:)[^\n]*?`([a-z]\w*)(?:\([^`]*\))?`/m.exec(page.replace(/^---\n[\s\S]*?\n---\n/, ''))?.[1]
  const position = rows.findIndex(([row = '']) => /^options\b/.test(row))

  return options.length === 0 || name === undefined ? null : { name, position, options }
}

// MARK: - Calls

/** The required options a call leaves out; an identifier or a spread as the options argument may carry any of them. */
function findMissing(argument: string | undefined, required: string[]): string[] {
  if (argument === undefined) {
    return required
  }
  if (!argument.startsWith('{')) {
    return []
  }
  const members = splitTopLevel(argument.slice(1, -1))

  if (members.some((member) => member.startsWith('...'))) {
    return []
  }
  const keys = new Set(members.map((member) => /^[\w$]+/.exec(member)?.[0]))

  return required.filter((option) => !keys.has(option))
}

function findCalls(code: string, name: string): string[][] {
  return [...code.matchAll(new RegExp(`(?<![.\\w]|function )${name}\\(`, 'g'))].map((match) => splitTopLevel(readBalanced(code, match.index + match[0].length - 1) ?? ''))
}

// MARK: - Versions

const readDependency = (manifest: string, name: string): string => {
  const { dependencies, devDependencies } = JSON.parse(read(manifest)) as Record<string, Record<string, string> | undefined>

  return (dependencies?.[name] ?? devDependencies?.[name] ?? '').replace(/^[~^]/, '')
}

function listPinnedVersions(): Array<{ pattern: RegExp; pinned: string }> {
  const example = 'examples/todo-expo/package.json'
  const expo = readDependency(example, 'expo')
  const published = (JSON.parse(read('packages/kizunasync/package.json')) as { version: string }).version

  return [
    { pattern: /\bExpo SDK (\d+)/g, pinned: expo.split('.')[0] ?? '' },
    { pattern: /\bExpo (\d+\.\d+\.\d+)/g, pinned: expo },
    { pattern: /\bReact Native (\d+\.\d+\.\d+)/g, pinned: readDependency(example, 'react-native') },
    { pattern: /\bReact (\d+\.\d+\.\d+)/g, pinned: readDependency(example, 'react') },
    { pattern: /\bubrn (\d+(?:\.\d+)*(?:-\d+)?)/g, pinned: readDependency('packages/rn-uniffi/package.json', 'uniffi-bindgen-react-native') },
    { pattern: /\bkizunasync@(\d+(?:\.\d+)*(?:-[a-z]+(?:\.\d+)?)?)/g, pinned: published },
  ]
}

describe('documented calls and versions', () => {
  test('documented calls pass every option their reference page marks required', () => {
    const requirements = listRepositoryFiles(['docs/reference/**/*.md', ':!docs/reference/swift/*', ':!docs/reference/kotlin/*'])
      .map(readRequirement)
      .filter((requirement) => requirement !== null)
    const blocks = listRepositoryFiles(['docs/**/*.md', 'README.md', 'packages/*/README.md', 'examples/*/README.md'])
      .flatMap((file) => parseDocBlocks(file, read(file)))
      .filter((block) => SCRIPT_LANGUAGES.has(block.lang))
    const faults = blocks.flatMap((block) => {
      const code = stripCommentsAndStrings(block.lines.join('\n'))

      return requirements.flatMap(({ name, position, options }) =>
        findCalls(code, name).flatMap((call) => findMissing(call[position], options).map((option) => `${block.file}:${block.line} calls ${name} without the required option \`${option}\``)),
      )
    })

    const versions = listPinnedVersions()
    let mentions = 0
    const stale = listRepositoryFiles(['*.md', ':!CHANGELOG.md']).flatMap((file) => {
      const page = read(file)

      return versions.flatMap(({ pattern, pinned }) =>
        [...page.matchAll(pattern)].flatMap((match) => {
          mentions += 1

          return match[1] === pinned ? [] : [`${file} names ${match[0]} and the repository pins ${pinned}`]
        }),
      )
    })

    expect(requirements.map((requirement) => requirement.name)).toEqual(expect.arrayContaining(['openOpSqliteDriver', 'createExpoSupabaseDownload', 'createSupabaseTransfer', 'createRealtimeWakeup', 'withDeadline']))
    expect(faults).toEqual([])
    expect(mentions).toBeGreaterThan(20)
    expect(stale).toEqual([])
  })
})
