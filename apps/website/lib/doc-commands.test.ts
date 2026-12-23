/**
 * Every repository command a Markdown page shows names a script, package, crate, or path that exists, and builds what
 * it needs before it runs an example suite.
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { listRepositoryFiles, parseDocBlocks, REPO_ROOT, type IDocBlock } from './doc-code-blocks'

const SHELL_LANGUAGES = new Set(['bash', 'sh', 'shell', 'zsh', 'console'])
const COMMAND = /^(?:bun run|bun test|bunx turbo|cargo)\b/

/** `bun run turbo` runs the installed binary; no script carries that name. */
const BINARIES = new Set(['turbo'])

const read = (file: string): string => readFileSync(join(REPO_ROOT, file), 'utf8')

interface IRepository {
  scripts: Set<string>
  packages: Set<string>
  crates: Set<string>
}

interface ICommand {
  at: string
  text: string
  folder: string
}

function readRepository(): IRepository {
  const manifests = listRepositoryFiles(['package.json', '*/package.json']).map((file) => JSON.parse(read(file)) as { name?: string; scripts?: Record<string, string> })
  const crates = listRepositoryFiles(['crates/*/Cargo.toml']).map((file) => /^name\s*=\s*"([^"]+)"/m.exec(read(file))?.[1] ?? '')

  return {
    scripts: new Set(manifests.flatMap((manifest) => Object.keys(manifest.scripts ?? {}))),
    packages: new Set([...manifests.map((manifest) => manifest.name ?? ''), ...crates]),
    crates: new Set(crates),
  }
}

/** The command lines of a shell block, with continuations joined and trailing comments cut. */
function readCommands(block: IDocBlock): ICommand[] {
  const lines = block.lines.join('\n').replace(/\\\n\s*/g, ' ').split('\n')

  return lines.map((line, index) => ({ at: `${block.file}:${block.line + index}`, text: line.replace(/\s+#.*$/, '').trim(), folder: posix.dirname(block.file) }))
}

function findFilterFaults(command: ICommand, packages: Set<string>): string[] {
  return [...command.text.matchAll(/--filter[= ]['"]?!?([^\s'"]+)/g)]
    .map((match) => match[1] ?? '')
    .filter((filter) => !filter.startsWith('./') && !packages.has(filter))
    .map((filter) => `${command.at} filters on ${filter}, which no package or crate has`)
}

function findScriptFaults(command: ICommand, scripts: Set<string>): string[] {
  const script = /^bun run (?:--filter(?:=\S+| \S+) )?([^\s-]\S*)/.exec(command.text)?.[1]

  return script === undefined || scripts.has(script) || BINARIES.has(script) ? [] : [`${command.at} runs ${script}, which no package.json has`]
}

function findCrateFaults(command: ICommand, crates: Set<string>): string[] {
  const named = command.text.startsWith('cargo ') ? [...command.text.matchAll(/ (?:-p|--package) ([\w-]+)/g)] : []

  return named.map((match) => match[1] ?? '').filter((crate) => !crates.has(crate)).map((crate) => `${command.at} names the crate ${crate}, which the workspace lacks`)
}

function findPathFaults(command: ICommand): string[] {
  const paths = command.text.startsWith('bun test ') ? command.text.slice('bun test '.length).split(' ').filter((word) => !word.startsWith('-')) : []

  return paths
    .filter((path) => !existsSync(join(REPO_ROOT, path)) && !existsSync(join(REPO_ROOT, command.folder, path)))
    .map((path) => `${command.at} tests ${path}, which does not exist`)
}

/** The example suites open the engine through the N-API addon, so their block builds it first. */
function findOrderFaults(commands: ICommand[]): string[] {
  return commands.flatMap((command, index) => {
    const isExampleSuite = /^bun test examples\//.test(command.text)

    return !isExampleSuite || commands.slice(0, index).some((earlier) => earlier.text === 'bun run cargo:napi') ? [] : [`${command.at} runs ${command.text} with no \`bun run cargo:napi\` before it`]
  })
}

describe('documented commands', () => {
  test('documented repository commands exist and example suites follow the addon build', () => {
    const { scripts, packages, crates } = readRepository()
    const blocks = listRepositoryFiles(['*.md'])
      .flatMap((file) => parseDocBlocks(file, read(file)))
      .filter((block) => SHELL_LANGUAGES.has(block.lang))
      .map(readCommands)
    const commands = blocks.flat().filter((command) => COMMAND.test(command.text))
    const faults = [
      ...commands.flatMap((command) => [...findFilterFaults(command, packages), ...findScriptFaults(command, scripts), ...findCrateFaults(command, crates), ...findPathFaults(command)]),
      ...blocks.flatMap(findOrderFaults),
    ]

    expect(commands.length).toBeGreaterThan(100)
    expect(commands.filter((command) => command.text.startsWith('bun test examples/')).length).toBeGreaterThan(3)
    expect(faults).toEqual([])
  })
})
