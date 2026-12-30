/// <reference types="bun" />
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, test } from 'bun:test'

const GATE_SCRIPT = 'cargo-gate.ts'
const POSTINSTALL_SCRIPT = 'cargo-postinstall.ts'
const GATES = ['deny', 'doc'] as const
const TOOLS = ['no cargo', 'cargo without cargo-deny', 'cargo with cargo-deny'] as const
const ENVIRONMENTS: Array<Record<string, string>> = [{}, { CI: 'true' }, { KSYNC_SKIP_RUST: '1' }, { KSYNC_REQUIRE_RUST: '1' }, { KSYNC_SKIP_RUST: '1', KSYNC_REQUIRE_RUST: '1' }]
const STUB_BINARIES: Record<TTools, string[]> = {
  'no cargo': [],
  'cargo without cargo-deny': ['cargo', 'rustc'],
  'cargo with cargo-deny': ['cargo', 'rustc', 'cargo-deny'],
}

type TGate = (typeof GATES)[number]
type TTools = (typeof TOOLS)[number]

interface IRun {
  script: string
  args: string[]
  tools: TTools
  environment: Record<string, string>
  toolStatus: number
}

interface IOutcome {
  status: number
  calls: string[]
}

const root = mkdtempSync(join(tmpdir(), 'cargo-gate-'))
let runCount = 0

/** A copy of the two scripts in a tree with no `.cargo-tools`, and one PATH directory per tool set. */
const stageRoot = (): void => {
  mkdirSync(join(root, 'scripts'), { recursive: true })
  copyFileSync(join(import.meta.dir, GATE_SCRIPT), join(root, 'scripts', GATE_SCRIPT))
  copyFileSync(join(import.meta.dir, POSTINSTALL_SCRIPT), join(root, 'scripts', POSTINSTALL_SCRIPT))
  cpSync(join(import.meta.dir, 'lib'), join(root, 'scripts/lib'), { recursive: true })

  writeFileSync(join(root, 'Cargo.toml'), '[workspace.package]\nversion = "1.0.0"\n')
  writeFileSync(join(root, 'package.json'), '{"version":"1.0.0"}')
  writeFileSync(join(root, 'Cargo.lock'), 'package = []')
  writeFileSync(join(root, 'deny.toml'), '[advisories]\nignore = []\n')

  for (const tools of TOOLS) {
    mkdirSync(join(root, tools), { recursive: true })

    for (const name of STUB_BINARIES[tools]) {
      writeFileSync(join(root, tools, name), '#!/bin/sh\necho "${0##*/} $*" >> "$STUB_LOG"\ncase "$*" in *--version) exit 0 ;; esac\nexit "$TOOL_STATUS"\n')
      chmodSync(join(root, tools, name), 0o755)
    }
  }
}

/** Exit status and the calls that are not version probes. */
const spawnScript = async ({ script, args, tools, environment, toolStatus }: IRun): Promise<IOutcome> => {
  runCount += 1
  const log = join(root, `calls-${runCount}.log`)
  const env = { ...environment, PATH: join(root, tools), STUB_LOG: log, TOOL_STATUS: String(toolStatus) }
  const child = Bun.spawn([process.execPath, join(root, 'scripts', script), ...args], { cwd: root, env, stdout: 'ignore', stderr: 'ignore' })
  const status = await child.exited
  const calls = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((line) => line !== '' && !line.endsWith('--version')) : []

  return { status, calls: calls.map((line) => line.split(' ').slice(0, 2).join(' ')) }
}

const finishedRuns = new Map<string, Promise<IOutcome>>()

/** One spawn per distinct run, so the header check reuses the outcome table's runs. */
const runScript = ({ script, args, tools, environment, toolStatus }: IRun): Promise<IOutcome> => {
  const key = JSON.stringify([script, args, tools, environment, toolStatus])
  const finished = finishedRuns.get(key) ?? spawnScript({ script, args, tools, environment, toolStatus })

  finishedRuns.set(key, finished)

  return finished
}

/** The outcomes the header of cargo-gate.ts promises. */
const expectedOutcome = (gate: TGate, tools: TTools, environment: Record<string, string>, toolStatus: number): IOutcome => {
  if (environment.KSYNC_SKIP_RUST === '1') {
    return { status: 0, calls: [] }
  }

  if (tools === 'no cargo') {
    return { status: environment.KSYNC_REQUIRE_RUST === '1' ? 1 : 0, calls: [] }
  }

  if (gate === 'deny' && tools === 'cargo without cargo-deny') {
    return { status: 1, calls: [] }
  }

  return { status: toolStatus, calls: [gate === 'deny' ? 'cargo deny' : 'cargo test'] }
}

const listGateCases = (): Array<IRun & { gate: TGate }> =>
  GATES.flatMap((gate) =>
    TOOLS.flatMap((tools) =>
      ENVIRONMENTS.flatMap((environment) => {
        const statuses = expectedOutcome(gate, tools, environment, 7).calls.length > 0 ? [0, 7] : [0]

        return statuses.map((toolStatus) => ({ gate, script: GATE_SCRIPT, args: [gate], tools, environment, toolStatus }))
      }),
    ),
  )

/** The `NAME=value` pairs in a script's header comment. */
const listDocumentedVariables = (script: string): Array<[string, string]> => {
  const header = /\/\*\*[\s\S]*?\*\//.exec(readFileSync(join(import.meta.dir, script), 'utf8'))?.[0] ?? ''

  return [...header.matchAll(/\b([A-Z][A-Z0-9_]*)=(\w+)/g)].map((match) => [match[1] ?? '', match[2] ?? ''])
}

/** The documented variables that leave every combination as it is without them. */
const listIdleVariables = async (script: string, runs: IRun[]): Promise<string[]> => {
  const variables = listDocumentedVariables(script)

  if (variables.length < 2) {
    return [`${script}: the header documents fewer than two variables`]
  }
  const without = await Promise.all(runs.map(runScript))
  const idle = await Promise.all(
    variables.map(async ([name, value]) => {
      const withVariable = await Promise.all(runs.map((run) => runScript({ ...run, environment: { [name]: value } })))

      return Bun.deepEquals(withVariable, without) ? [`${script}: ${name}=${value} changes nothing`] : []
    }),
  )

  return idle.flat()
}

/** The postinstall script runs no cargo-deny, so one tool set with cargo stands for both. */
const listPostinstallRuns = (): IRun[] => {
  const run = { script: POSTINSTALL_SCRIPT, args: [], environment: {} }

  return [
    { ...run, tools: 'no cargo', toolStatus: 0 },
    { ...run, tools: 'cargo without cargo-deny', toolStatus: 0 },
    { ...run, tools: 'cargo without cargo-deny', toolStatus: 7 },
  ]
}

stageRoot()

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

test('a cargo gate never passes when its tool is missing', async () => {
  const cases = listGateCases()
  const wrong = await Promise.all(
    cases.map(async (run) => {
      const actual = await runScript(run)
      const expected = expectedOutcome(run.gate, run.tools, run.environment, run.toolStatus)

      return Bun.deepEquals(actual, expected) ? [] : [{ gate: run.gate, tools: run.tools, environment: run.environment, expected, actual }]
    }),
  )

  expect(cases).toHaveLength(39)
  expect(wrong.flat()).toEqual([])

  const bareGateRuns = cases.filter((run) => Object.keys(run.environment).length === 0)
  const idle = await Promise.all([listIdleVariables(GATE_SCRIPT, bareGateRuns), listIdleVariables(POSTINSTALL_SCRIPT, listPostinstallRuns())])

  expect(idle.flat()).toEqual([])
})
