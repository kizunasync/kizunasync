/**
 * The CLI pages against the committed help of every command, which the Rust suite compares with the binary byte for
 * byte.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listRepositoryFiles, REPO_ROOT } from './doc-code-blocks'
import { readTableRows } from './markdown-tables'

const GOLDEN = /^crates\/kizunasync-cli\/tests\/golden\/help(?:-([a-z-]+))?\.txt$/

/** The command whose page section documents a golden's flags: `jobs-run` belongs to `jobs`, `mock-seed` to `mock seed`. */
const toSection = (golden: string): string => (golden.startsWith('jobs') ? 'jobs' : golden.replace('-', ' '))

/** Columns no flag writes. */
const UNWRITTEN_COLUMNS = new Set(['table_name', 'id', 'created_at'])

const read = (file: string): string => readFileSync(join(REPO_ROOT, file), 'utf8')

const sortUnique = (values: Iterable<string>): string[] => [...new Set(values)].sort()

function readHelpFlags(help: string): string[] {
  return [...help.matchAll(/^(?: {2}-\w, | {6})(--[a-z][a-z-]*)/gm)].map((match) => match[1] ?? '').filter((flag) => flag !== '--help')
}

const goldens = listRepositoryFiles(['crates/kizunasync-cli/tests/golden/help*.txt']).map((file) => ({ name: GOLDEN.exec(file)?.[1] ?? '', flags: readHelpFlags(read(file)) }))
const globalFlags = new Set(goldens.find((golden) => golden.name === '')?.flags)

/** Each command's own flags: its golden and its subcommands', without the global ones. */
function collectCommandFlags(): Map<string, string[]> {
  const commands = new Map<string, string[]>()

  for (const { name, flags } of goldens.filter((golden) => golden.name !== '')) {
    const section = toSection(name)

    commands.set(section, sortUnique([...(commands.get(section) ?? []), ...flags.filter((flag) => !globalFlags.has(flag))]))
  }

  return commands
}

/** The flags in the first table under the heading of a command, or of the global options. */
function readTableFlags(page: string, heading: RegExp): string[] {
  const start = page.search(heading)
  const section = start < 0 ? '' : page.slice(start).split(/\n#{2,3} /)[0] ?? ''

  return sortUnique(readTableRows(section, 'Name').flatMap(([name = '']) => [...name.matchAll(/`(--[a-z-]+)`/g)].map((match) => match[1] ?? '')))
}

/** The commands the `--project-ref` paragraph links, leaving out the sentence about those that need a direct connection. */
function readProjectRefCommands(page: string): string[] {
  const paragraph = page.split('\n').find((line) => line.includes('accept either') && line.includes('`--project-ref`')) ?? ''
  const sentences = paragraph.split(/(?<=\.) (?=[A-Z[])/).filter((sentence) => !sentence.includes('require a direct connection'))

  return sortUnique(sentences.flatMap((sentence) => [...sentence.matchAll(/\]\(#kizunasync-([a-z]+)[a-z-]*\)/g)].map((match) => match[1] ?? '')))
}

/** What is wrong with a `Written by` cell: it names no flag, or a flag its command's help does not list. */
function findWriterFaults(column: string, writtenBy: string, commands: Map<string, string[]>): string[] {
  const spans = [...writtenBy.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? '')
  const commandOf = (span: string): string | undefined => /^(?:kizunasync )?(init|sync)\b/.exec(span)?.[1]
  const named = sortUnique(spans.map(commandOf).filter((command) => command !== undefined))
  const written = spans.flatMap((span) => [...span.matchAll(/--[a-z][a-z-]*/g)].map((match) => ({ flag: match[0], owners: commandOf(span) })))

  if (written.length === 0) {
    return [`${column} names no flag`]
  }

  return written
    .filter(({ flag, owners }) => {
      const candidates = owners === undefined ? (named.length > 0 ? named : ['init', 'sync']) : [owners]

      return !candidates.some((command) => commands.get(command)?.includes(flag))
    })
    .map(({ flag }) => `${column}: ${flag} is not in the help of the command it names`)
}

describe('CLI pages', () => {
  const cli = read('docs/cli/cli.md')
  const configuration = read('docs/cli/configuration.md')
  const commands = collectCommandFlags()

  test('the CLI pages match the committed help of every command', () => {
    const documented = [...commands].filter(([, flags]) => flags.length > 0)
    const tables = documented.map(([command]) => [command, readTableFlags(cli, new RegExp(`^#{2,3} \`(?:kizunasync )?${command}\`$`, 'm'))])
    const withProjectRef = documented.filter(([, flags]) => flags.includes('--project-ref')).map(([command]) => command)
    const columns = ['_config', '_settings'].flatMap((table) => readTableRows(configuration.split(`## kizunasync.${table}\n`)[1] ?? '', 'Column'))
    const faults = columns.flatMap(([name = '', , writtenBy = '']) => {
      const column = name.replaceAll('`', '')

      return UNWRITTEN_COLUMNS.has(column) ? [] : findWriterFaults(column, writtenBy, commands)
    })

    expect(documented.length).toBeGreaterThanOrEqual(10)
    expect(Object.fromEntries(tables)).toEqual(Object.fromEntries(documented))
    expect(readTableFlags(cli, /^## Global options$/m)).toEqual(sortUnique(globalFlags))
    expect(readProjectRefCommands(cli)).toEqual(sortUnique(withProjectRef))
    expect(columns.length).toBeGreaterThan(15)
    expect(faults).toEqual([])
  })
})
