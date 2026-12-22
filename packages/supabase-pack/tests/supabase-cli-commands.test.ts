/**
 * Every `supabase <verb> [subverb]` the product runs, or tells a reader to run,
 * against the help of the CLI this workspace pins. A parent may print its own
 * help for a word it does not know and exit zero, so the check reads the list of
 * subcommands.
 */

import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listTrackedFiles, readRepoFile, REPO_ROOT } from './support/repo'

const BINARY = join(REPO_ROOT, 'packages/supabase-pack/node_modules/.bin/supabase')
const COMMAND = /(?<![\w./@-])supabase +([a-z][a-z-]*)(?: +([a-z][a-z-]*))?/g

/** The code of a document: its shell blocks without their comments, and its inline code spans. */
function readDocumentCode(source: string): string[] {
  const fence = /^[ \t]*```([\w-]*)[^\n]*\n([\s\S]*?)^[ \t]*```/gm
  const shell = [...source.matchAll(fence)].filter((block) => /^(?:bash|sh|shell|zsh|console)$/.test(block[1] ?? '')).map((block) => (block[2] ?? '').replace(/(^|\s)#.*$/gm, '$1'))
  const spans = [...source.replace(fence, '').matchAll(/`([^`\n]+)`/g)].map((span) => span[1] ?? '')

  return [...shell, ...spans]
}

/** The words the argv builders of the CLI start a command with. */
function readArgvCommands(source: string): string[] {
  const runtime = source.split('#[cfg(test)]')[0] ?? ''
  const built = [...runtime.matchAll(/vec!\[\s*((?:"[a-z][a-z-]*"\.to_owned\(\),\s*)+)/g)].map((match) => [...(match[1] ?? '').matchAll(/"([a-z-]+)"/g)].map((word) => word[1]).join(' '))
  const spawned = [...runtime.matchAll(/\.arg\("([a-z][a-z-]*)"\)/g)].map((match) => match[1] ?? '')

  return [...built, ...spawned].map((words) => `supabase ${words}`)
}

function readCode(file: string): string[] {
  const source = readRepoFile(file)

  if (file.endsWith('.md')) {
    return readDocumentCode(source)
  }
  if (file.endsWith('package.json')) {
    return Object.values((JSON.parse(source) as { scripts?: Record<string, string> }).scripts ?? {})
  }
  if (file.endsWith('.rs')) {
    const literals = [...source.matchAll(/"((?:[^"\\]|\\[\s\S])*)"/g)].map((match) => match[1] ?? '')

    return file.endsWith('/supabase_cli.rs') ? [...literals, ...readArgvCommands(source)] : literals
  }
  return [source.replace(/(^|\s)#.*$/gm, '$1')]
}

/** Each distinct command the repository names, as its verb and, when a word follows, its subverb. */
function readNamedCommands(): [string, string | undefined][] {
  const files = listTrackedFiles('docs/*.md', 'README.md', '*/README.md', 'skills/*.md', 'package.json', '*/package.json', '.github/workflows', 'crates/kizunasync-cli/src/*.rs')
  const named = files.flatMap(readCode).flatMap((code) => [...code.matchAll(COMMAND)].map((match) => [match[1] ?? '', match[2]].join(' ').trim()))

  return [...new Set(named)].sort().map((command) => {
    const [verb = '', subverb] = command.split(' ')

    return [verb, subverb]
  })
}

/** The names under SUBCOMMANDS in `supabase <parent> --help`, or null for a command that takes none. */
async function readSubcommands(home: string, parent: string[]): Promise<Set<string> | null> {
  // The experimental switch is the one packages/supabase-pack/supabase/config.toml turns on, which adds the `stack` commands.
  const env = { PATH: process.env.PATH ?? '', HOME: home, SUPABASE_HOME: home, SUPABASE_EXPERIMENTAL_STACK: '1', SUPABASE_NO_UPDATE_NOTIFIER: '1', SUPABASE_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1' }
  const child = Bun.spawn([BINARY, ...parent, '--help'], { cwd: home, env, stdout: 'pipe', stderr: 'ignore' })
  const help = await new Response(child.stdout).text()
  const listed = help.split(/^SUBCOMMANDS$/m)[1]

  return listed === undefined ? null : new Set([...listed.matchAll(/^ {2}([a-z][a-z-]*(?:, [a-z-]+)*) +/gm)].flatMap((match) => (match[1] ?? '').split(', ')))
}

describe('supabase CLI commands', () => {
  test('each supabase command in the CLI source, the docs, the skills and the package scripts is known to the pinned binary', async () => {
    const commands = readNamedCommands()
    const home = await mkdtemp(join(tmpdir(), 'kz-supabase-home-'))

    try {
      // One round of processes: the help of a verb the root does not list is read and then ignored.
      const nested = [...new Set(commands.filter(([, subverb]) => subverb !== undefined).map(([verb]) => verb))]
      const [verbs, ...listings] = await Promise.all([[], ...nested.map((verb) => [verb])].map((parent) => readSubcommands(home, parent)))
      const subcommands = new Map(nested.map((verb, index) => [verb, listings[index]]))
      const unknown = commands.filter(([verb, subverb]) => {
        const listed = subcommands.get(verb)

        return !verbs?.has(verb) || (subverb !== undefined && listed !== null && listed !== undefined && !listed.has(subverb))
      })

      expect(commands.map((command) => command.join(' ').trim())).toEqual(expect.arrayContaining(['db push', 'login', 'migration repair']))
      expect(unknown.map((command) => `supabase ${command.join(' ').trim()}`)).toEqual([])
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})
