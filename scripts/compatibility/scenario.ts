/**
 * What happens to one server project: a CLI installs and upgrades it, two devices run the same scenario against it, each stage ending in a comparison with the server, and its schema is dumped for comparison with another project.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { SQL } from 'bun'
import { REPO_ROOT, writeProjectFiles } from '../npm-install/project'
import { run, type TEnv } from '../npm-install/shell'
import type { TAnswer, TCommand, TRow } from './device'

// MARK: - Server project

/** A migration file is named after the second it was written in, so two CLI runs never share one. */
const MIGRATION_NAME_MS = 1100

const SYNCED_TABLES = [
  ['--add', 'notes', '--add', 'items', '--sync', 'read-write', '--bucket-column', 'user_id', '--conflict-journal'],
  ['--add', 'cards', '--sync', 'read-write', '--bucket-column', 'user_id', '--conflict', 'hlc'],
  ['--add', 'gone', '--sync', 'read-write', '--bucket-column', 'user_id', '--soft-delete', 'deleted_at'],
]

export interface ICli {
  /** The program and its leading arguments. */
  command: string[]

  env: TEnv
}

export interface IProject {
  url: string
  workdir: string

  /** The migration files already applied to the database. */
  applied: Set<string>
}

let lastPackWrite: Promise<unknown> = Promise.resolve()

/** The pack creates and grants a role, which belongs to the whole server: two databases never write a pack at the same time. */
function writePackInTurn<T>(write: () => Promise<T>): Promise<T> {
  const turn = lastPackWrite.then(write)

  lastPackWrite = turn.catch(() => undefined)

  return turn
}

async function runCli({ url, workdir }: IProject, cli: ICli, args: string[]): Promise<void> {
  await run({ args: [...cli.command, ...args, '--yes', '--db-url', url, '--workdir', workdir], cwd: workdir, env: cli.env })
}

async function applyMigrations({ url, workdir, applied }: IProject): Promise<void> {
  const migrations = join(workdir, 'supabase/migrations')
  const db = new SQL(url, { max: 1 })

  for (const file of readdirSync(migrations).sort().filter((name) => name.endsWith('.sql') && !applied.has(name))) {
    await db.unsafe(readFileSync(join(migrations, file), 'utf8'))
    applied.add(file)
  }
  await db.end()
}

/** Runs a command that writes its change as migration files, then applies them. */
async function emitAndApply(project: IProject, cli: ICli, args: string[]): Promise<void> {
  await runCli(project, cli, [...args, '--local-only'])
  await writePackInTurn(() => applyMigrations(project))
  await Bun.sleep(MIGRATION_NAME_MS)
}

/** A new project in an empty database: the vendor stub and the application tables, then `init` and `sync` from `cli`. */
export async function provisionProject({ url, workdir }: { url: string; workdir: string }, cli: ICli): Promise<IProject> {
  const project: IProject = { url, workdir, applied: new Set() }
  const db = new SQL(url, { max: 1 })

  await db.unsafe(readFileSync(join(REPO_ROOT, 'scripts/pg-vendor-stub.sql'), 'utf8'))
  await db.unsafe(readFileSync(resolve(import.meta.dir, 'project.sql'), 'utf8'))
  await db.end()
  writeProjectFiles(workdir, { 'supabase/config.toml': 'project_id = "compat"\n', 'supabase/migrations/.gitkeep': '' })
  await emitAndApply(project, cli, ['init', '--allow-no-cron'])

  for (const table of SYNCED_TABLES) {
    await emitAndApply(project, cli, ['sync', ...table])
  }
  return project
}

/** `upgrade` applies the pack to the database itself. */
export async function upgradeProject(project: IProject, cli: ICli, { reapply }: { reapply: boolean }): Promise<void> {
  await writePackInTurn(() => runCli(project, cli, ['upgrade', '--allow-no-cron', ...(reapply ? ['--reapply'] : [])]))
}

// MARK: - Schema dump

const PG_DUMP_VERSION = /\(PostgreSQL\) (\d+)/
const SERVER_VERSION_STEP = 10_000

/** The schema as `pg_dump` prints it, without blank lines, comments, its `SET` lines and the `\restrict` lines whose key changes on every run. */
export function stripDump(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '' && !/^\s*--/.test(line) && !/^SET /.test(line) && !/^\\(un)?restrict /.test(line))
}

/** How to run `pg_dump` for a database of the server at `url`: in the container `KSYNC_DB_CONTAINER` names, else the one on `PATH` when it is not older than the server. */
async function findDumpCommand(url: string): Promise<(databaseUrl: string) => string[]> {
  const container = process.env.KSYNC_DB_CONTAINER

  if (container) {
    const probe = Bun.spawnSync(['docker', 'exec', container, 'pg_dump', '--version'], { stdout: 'pipe', stderr: 'pipe' })

    if (probe.exitCode !== 0) {
      throw new Error(`pg_dump does not run in the container ${container} that KSYNC_DB_CONTAINER names: ${probe.stderr.toString()}`)
    }
    return (databaseUrl) => ['docker', 'exec', container, 'pg_dump', '-U', 'postgres', '--schema-only', '-d', new URL(databaseUrl).pathname.slice(1)]
  }
  const db = new SQL(url, { max: 1 })
  const [server] = await db`select current_setting('server_version_num')::int as version`

  await db.end()
  const serverMajor = Math.floor(Number(server?.version) / SERVER_VERSION_STEP)
  const local = Bun.which('pg_dump') === null ? null : PG_DUMP_VERSION.exec(Bun.spawnSync(['pg_dump', '--version']).stdout.toString())

  if (local === null || Number(local[1]) < serverMajor) {
    throw new Error(`no pg_dump of PostgreSQL ${serverMajor} or newer: name the database container in KSYNC_DB_CONTAINER, or put that pg_dump on PATH`)
  }
  return (databaseUrl) => ['pg_dump', '--schema-only', databaseUrl]
}

/** Reads the schema of a database of the server at `url`; throws before any use when no `pg_dump` can read that server. */
export async function createSchemaReader(url: string): Promise<(databaseUrl: string) => string[]> {
  const buildCommand = await findDumpCommand(url)

  return (databaseUrl) => {
    const dump = Bun.spawnSync(buildCommand(databaseUrl), { stdout: 'pipe', stderr: 'pipe' })

    if (dump.exitCode !== 0) {
      throw new Error(`pg_dump of ${new URL(databaseUrl).pathname.slice(1)} failed: ${dump.stderr.toString()}`)
    }
    return stripDump(dump.stdout.toString())
  }
}

const SHOWN_LINES = 6

/** Nothing when both schemas are equal, else what only one of them holds. */
export function compareDumps(upgraded: string[], fresh: string[]): string[] {
  if (upgraded.join('\n') === fresh.join('\n')) {
    return []
  }
  const differsAt = Array.from({ length: Math.max(upgraded.length, fresh.length) }, (_, index) => index).find((index) => upgraded[index] !== fresh[index]) ?? 0
  const listOnly = (lines: string[], others: string[]) => JSON.stringify(lines.filter((line) => !others.includes(line)).slice(0, SHOWN_LINES))

  return [`schema dump: the upgraded project differs from a fresh one from line ${differsAt + 1} (${upgraded[differsAt]} | ${fresh[differsAt]}); only upgraded: ${listOnly(upgraded, fresh)}; only fresh: ${listOnly(fresh, upgraded)}`]
}

// MARK: - Devices

const DEVICE_PROGRAM = resolve(import.meta.dir, 'device.ts')
const SHOWN_STDERR = 900
/** The whole life of a device: one whose call never settles is killed, so the run still ends with its report. */
const DEVICE_TIMEOUT_MS = 120_000

export interface IBuild {
  /** `this build`, or the release's version. */
  label: string

  /** The client module a device imports. */
  entry: string
}

interface IDevice {
  name: string
  ask(command: TCommand): Promise<unknown>

  /** Ends the device and says what went wrong with its end, nothing when it closed cleanly or `ask` already told. */
  close(): Promise<string | undefined>
}

async function* readAnswers(stdout: ReadableStream<Uint8Array>): AsyncGenerator<TAnswer> {
  const reader = stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    const lines = `${buffer}${decoder.decode(chunk.value, { stream: true })}`.split('\n')

    buffer = lines.pop() ?? ''
    yield* lines.filter((line) => line.startsWith('{')).map((line) => JSON.parse(line) as TAnswer)
  }
}

interface IDeviceSpec {
  role: string
  build: IBuild
  file: string
  url: string
}

function openDevice({ role, build, file, url }: IDeviceSpec): IDevice {
  const child = Bun.spawn([process.execPath, DEVICE_PROGRAM, build.entry, file, url, USER], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', timeout: DEVICE_TIMEOUT_MS })
  const stderr = new Response(child.stderr).text()
  const answers = readAnswers(child.stdout)
  const name = `${role} device on ${build.label}`
  let hasToldEnd = false
  const describeEnd = async (): Promise<string> => {
    await child.exited
    const outcome = child.signalCode === null ? `exit code ${child.exitCode}` : `${child.signalCode}, its limit is ${DEVICE_TIMEOUT_MS / 1000} s`

    return `(${outcome}) ${(await stderr).slice(-SHOWN_STDERR)}`.trimEnd()
  }
  const send = (command: TCommand): void => {
    try {
      child.stdin.write(`${JSON.stringify(command)}\n`)
      child.stdin.flush()
    } catch {
      // A device that already ended has no pipe left, and `ask` then reads why from the end of its answers.
    }
  }

  return {
    name,
    ask: async (command) => {
      send(command)
      const next = await answers.next()

      if (next.done) {
        hasToldEnd = true

        throw new Error(`${name} ended during ${command.do} ${await describeEnd()}`)
      }
      if ('error' in next.value) {
        throw new Error(`${name} ${command.do} ${'table' in command ? command.table : ''}: ${next.value.error}`)
      }
      return next.value.ok
    },
    close: async () => {
      if (child.exitCode === null) {
        send({ do: 'close' })
      }
      const isClean = (await child.exited) === 0

      return isClean || hasToldEnd ? undefined : `${name} did not close cleanly ${await describeEnd()}`
    },
  }
}

// MARK: - Comparison

const USER = '6f1f6f0e-0000-4000-8000-000000000001'
const OTHER_USER = '6f1f6f0e-0000-4000-8000-000000000002'
const TABLES = ['notes', 'cards', 'items', 'gone']
const TIMESTAMP = /^\d{4}-\d\d-\d\d[T ]/
const SHOWN_ROWS = 2
const SHOWN_PROBLEM = 2000

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys)
  }
  if (typeof value !== 'object' || value === null) {
    return value
  }
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, sortKeys(entry)]))
}

/** One spelling for a value that the server and a device write differently. */
function normalizeValue(column: string, value: unknown): unknown {
  if (value === null) {
    return value
  }
  if (typeof value === 'string' && TIMESTAMP.test(value)) {
    return new Date(value).toISOString()
  }
  if (column === 'amount') {
    return Number(value)
  }
  if (column === 'meta') {
    return sortKeys(typeof value === 'string' ? JSON.parse(value) : value)
  }
  return value
}

function normalizeRows(rows: unknown): string[] {
  return (rows as TRow[]).map((row) => JSON.stringify(Object.keys(row).sort().map((column) => [column, normalizeValue(column, row[column])]))).sort()
}

// MARK: - Run

export interface IScenario {
  url: string
  folder: string
  first: IBuild
  second: IBuild

  /** The build the first device opens its database with after the stage that queues writes. */
  after: IBuild

  /** Runs while the first device is closed and both devices hold synced rows. */
  upgradeServer?: () => Promise<void>
}

interface IRun {
  scenario: IScenario
  db: SQL
  stage: string
  problems: string[]
  first: IDevice
  second: IDevice
}

const createId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const createIds = (from: number, count: number): string[] => Array.from({ length: count }, (_, index) => createId(from + index))

const NOTES = createIds(100, 12)
const CARDS = createIds(200, 6)
const GONE = createIds(300, 3)
const LATER = createIds(400, 3)
const DIRECT = createId(500)
const REFUSED = createIds(600, 2)
const ORDER = 7
const FIRST_AT = 1_700_000_000_000

function report(state: IRun, problem: string): void {
  state.problems.push(problem.slice(0, SHOWN_PROBLEM))
}

function expectEqual(state: IRun, label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    report(state, `${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
  }
}

function expectRows(state: IRun, label: string, rows: { actual: string[]; expected: string[] }): void {
  const { actual, expected } = rows

  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    const extra = actual.filter((row) => !expected.includes(row)).slice(0, SHOWN_ROWS)
    const missing = expected.filter((row) => !actual.includes(row)).slice(0, SHOWN_ROWS)

    report(state, `${label} differs (${actual.length} rows, ${expected.length} expected); only on the device: ${extra.join(' ')}; missing: ${missing.join(' ')}`)
  }
}

async function closeDevice(state: IRun, device: IDevice): Promise<void> {
  const problem = await device.close()

  if (problem !== undefined) {
    report(state, `${state.stage}: ${problem}`)
  }
}

async function readDeviceRows(device: IDevice): Promise<Record<string, string[]>> {
  const rows: Record<string, string[]> = {}

  for (const table of TABLES) {
    rows[table] = normalizeRows(await device.ask({ do: 'rows', table }))
  }
  return rows
}

async function expectServerRows(state: IRun, devices: IDevice[]): Promise<void> {
  for (const table of TABLES) {
    const live = table === 'gone' ? 'and deleted_at is null' : ''
    const found = await state.db.unsafe(`select to_jsonb(t) as row from public.${table} t where user_id = '${USER}' ${live}`)
    const expected = normalizeRows(found.map((entry: { row: TRow }) => entry.row))

    for (const device of devices) {
      expectRows(state, `${state.stage}: ${device.name}, ${table}`, { actual: normalizeRows(await device.ask({ do: 'rows', table })), expected })
    }
  }
}

async function readCell(state: IRun, { table, id, column }: { table: string; id: string; column: string }): Promise<unknown> {
  const [found] = await state.db.unsafe(`select to_jsonb(t) -> '${column}' as value from public.${table} t where id = '${id}'`)

  return found?.value
}

async function syncEach(devices: IDevice[]): Promise<void> {
  for (const device of devices) {
    await device.ask({ do: 'sync' })
  }
}

// MARK: - Stages

function buildNote(id: string, index: number): TRow {
  return { id, user_id: USER, body: `n${index} è “ok” 絆`, qty: index, tags: index % 2 ? ['a', 'b'] : [], meta: { i: index, deep: [1, { x: null }] }, amount: index + 0.25, at: new Date(FIRST_AT + index * 1000).toISOString() }
}

async function insertRows(state: IRun): Promise<void> {
  const { first, second } = state
  const rows = [
    ...NOTES.map((id, index) => ['notes', buildNote(id, index)] as const),
    ...CARDS.map((id, index) => ['cards', { id, user_id: USER, title: `c${index}`, points: index, done: index % 2 === 0 }] as const),
    ...Array.from({ length: 4 }, (_, index) => ['items', { order_id: ORDER, line: `l:${index} "q"`, user_id: USER, label: `i${index}` }] as const),
    ...GONE.map((id, index) => ['gone', { id, user_id: USER, body: `g${index}` }] as const),
  ]

  for (const [table, row] of rows) {
    await first.ask({ do: 'insert', table, row })
  }
  await syncEach([first, second])
  await expectServerRows(state, [first, second])
}

async function editFromSecond(state: IRun): Promise<void> {
  const { first, second } = state
  const edits: TCommand[] = [
    { do: 'update', table: 'notes', match: { id: NOTES[0] }, set: { body: 'edited', meta: null, amount: 9.5 } },
    { do: 'update', table: 'notes', match: { id: NOTES[1] }, inc: { qty: 3 } },
    { do: 'update', table: 'notes', match: { id: NOTES[2] }, union: { tags: ['x', 'y'] } },
    { do: 'update', table: 'notes', match: { id: NOTES[9] }, remove: { tags: ['a'] } },
    { do: 'delete', table: 'notes', match: { id: NOTES[3] } },
    { do: 'update', table: 'cards', match: { id: CARDS[0] }, set: { title: 'card edited', done: true } },
    { do: 'delete', table: 'cards', match: { id: CARDS[5] } },
    { do: 'update', table: 'items', match: { order_id: ORDER, line: 'l:0 "q"' }, set: { label: 'item edited' } },
    { do: 'delete', table: 'items', match: { order_id: ORDER, line: 'l:1 "q"' } },
    { do: 'delete', table: 'gone', match: { id: GONE[0] } },
  ]

  for (const edit of edits) {
    await second.ask(edit)
  }
  await syncEach([second, first])
  await expectServerRows(state, [first, second])
  expectEqual(state, 'edit: increment', await readCell(state, { table: 'notes', id: NOTES[1]!, column: 'qty' }), 4)
}

const CARD_CLOCK_GAP_MS = 15

async function writeAtOnce({ first, second }: IRun): Promise<void> {
  const edits: Array<[IDevice, TCommand]> = [
    [first, { do: 'update', table: 'notes', match: { id: NOTES[4] }, set: { body: 'A4' } }],
    [second, { do: 'update', table: 'notes', match: { id: NOTES[4] }, set: { qty: 50 } }],
    [first, { do: 'update', table: 'notes', match: { id: NOTES[5] }, set: { body: 'A5' } }],
    [second, { do: 'update', table: 'notes', match: { id: NOTES[5] }, set: { body: 'B5' } }],
    [first, { do: 'update', table: 'notes', match: { id: NOTES[1] }, inc: { qty: 2 } }],
    [second, { do: 'update', table: 'notes', match: { id: NOTES[1] }, inc: { qty: 5 } }],
    [first, { do: 'update', table: 'notes', match: { id: NOTES[2] }, union: { tags: ['from-a'] } }],
    [second, { do: 'update', table: 'notes', match: { id: NOTES[2] }, union: { tags: ['from-b'] } }],
    [first, { do: 'update', table: 'cards', match: { id: CARDS[1] }, set: { title: 'first' } }],
  ]

  for (const [device, edit] of edits) {
    await device.ask(edit)
  }
  await Bun.sleep(CARD_CLOCK_GAP_MS)
  await second.ask({ do: 'update', table: 'cards', match: { id: CARDS[1] }, set: { title: 'second' } })
  await first.ask({ do: 'delete', table: 'notes', match: { id: NOTES[8] } })
  await second.ask({ do: 'update', table: 'notes', match: { id: NOTES[8] }, set: { body: 'too late' } })
}

async function editBoth(state: IRun): Promise<void> {
  const { first, second } = state

  await writeAtOnce(state)
  // The second device's later card title reaches the server first, and the first device's earlier one must not win.
  await syncEach([second, first, second, first])
  await expectServerRows(state, [first, second])
  const expectCell = async (label: string, table: string, cell: { id: string; column: string; value: unknown }) => expectEqual(state, `concurrent: ${label}`, await readCell(state, { table, ...cell }), cell.value)

  await expectCell('first column of a merge', 'notes', { id: NOTES[4]!, column: 'body', value: 'A4' })
  await expectCell('second column of a merge', 'notes', { id: NOTES[4]!, column: 'qty', value: 50 })
  await expectCell('same column, arrival order', 'notes', { id: NOTES[5]!, column: 'body', value: 'A5' })
  await expectCell('two increments', 'notes', { id: NOTES[1]!, column: 'qty', value: 11 })
  await expectCell('two unions', 'notes', { id: NOTES[2]!, column: 'tags', value: ['x', 'y', 'from-b', 'from-a'] })
  await expectCell('hlc keeps the later edit', 'cards', { id: CARDS[1]!, column: 'title', value: 'second' })

  if (Number(await first.ask({ do: 'overwrites' })) + Number(await second.ask({ do: 'overwrites' })) === 0) {
    report(state, 'concurrent: no device heard of the overwrite')
  }
}

async function writeOnServer(state: IRun): Promise<void> {
  const { first, second, db } = state

  await db.unsafe(`update public.notes set body = 'direct' where id = '${NOTES[6]}'; delete from public.notes where id = '${NOTES[7]}'; insert into public.notes (id, user_id, body) values ('${DIRECT}', '${USER}', 'by sql'); delete from public.cards where id = '${CARDS[4]}'`)
  await syncEach([first, second])
  await expectServerRows(state, [first, second])
}

async function refuseWrites(state: IRun): Promise<void> {
  const { first, second } = state

  for (const [index, device] of [first, second].entries()) {
    const before = (await device.ask({ do: 'rejections' })) as unknown[]

    await device.ask({ do: 'insert', table: 'notes', row: { id: REFUSED[index], user_id: OTHER_USER, body: 'not mine', qty: 1, tags: [] } })
    await device.ask({ do: 'sync' })
    const after = (await device.ask({ do: 'rejections' })) as unknown[]

    expectEqual(state, `refused write: ${device.name}, rejections added`, after.length - before.length, 1)
  }
  await syncEach([first, second])
  await expectServerRows(state, [first, second])
}

async function queueOffline(device: IDevice): Promise<void> {
  const writes: TCommand[] = [
    ...LATER.map((id): TCommand => ({ do: 'insert', table: 'notes', row: { id, user_id: USER, body: 'offline', qty: 1, tags: ['q'] } })),
    { do: 'update', table: 'notes', match: { id: LATER[0] }, inc: { qty: 4 } },
    { do: 'update', table: 'notes', match: { id: LATER[1] }, set: { body: 'offline twice' } },
    { do: 'delete', table: 'notes', match: { id: LATER[2] } },
    { do: 'update', table: 'notes', match: { id: NOTES[10] }, set: { body: 'queued', amount: 1.5 } },
    { do: 'delete', table: 'notes', match: { id: NOTES[11] } },
    { do: 'update', table: 'cards', match: { id: CARDS[2] }, set: { title: 'queued card' } },
    { do: 'update', table: 'items', match: { order_id: ORDER, line: 'l:2 "q"' }, set: { label: 'queued item' } },
    { do: 'delete', table: 'gone', match: { id: GONE[1] } },
  ]

  for (const write of writes) {
    await device.ask(write)
  }
}

interface IReopening {
  build: IBuild

  /** How the report names this reopening. */
  when: string

  /** Runs while no process holds the file. */
  whileClosed?: () => Promise<void>
}

/** Closes the first device and opens its database file with `build`, which must find the same rows, queue and rejections. */
async function reopenFirst(state: IRun, { build, when, whileClosed }: IReopening): Promise<void> {
  const { url, folder } = state.scenario
  const depth = await state.first.ask({ do: 'depth' })
  const rows = await readDeviceRows(state.first)
  const rejections = await state.first.ask({ do: 'rejections' })

  await closeDevice(state, state.first)
  await whileClosed?.()
  state.first = openDevice({ role: 'first', build, file: join(folder, 'first.db'), url })
  state.stage = `after ${when}`
  expectEqual(state, `queue after ${when} (${state.first.name})`, await state.first.ask({ do: 'depth' }), depth)
  expectEqual(state, `refusals after ${when} (${state.first.name})`, await state.first.ask({ do: 'rejections' }), rejections)
  const found = await readDeviceRows(state.first)

  for (const table of TABLES) {
    expectRows(state, `rows after ${when} (${state.first.name}), ${table}`, { actual: found[table]!, expected: rows[table]! })
  }
  if (depth === 0) {
    report(state, `queue after ${when}: nothing was queued, so reopening proves nothing`)
  }
}

async function updateFirst(state: IRun): Promise<void> {
  const { after, upgradeServer } = state.scenario
  const upgrade = async (): Promise<void> => {
    state.stage = 'upgrade of the server'
    await upgradeServer?.()
  }

  await queueOffline(state.first)
  await reopenFirst(state, { build: after, when: 'the update', whileClosed: upgrade })
}

async function drainQueue(state: IRun): Promise<void> {
  const { first, second } = state

  // The server changes while the reopened device is offline, then that device comes online.
  await second.ask({ do: 'update', table: 'notes', match: { id: NOTES[10] }, set: { qty: 77 } })
  await syncEach([second, first, second, first])
  await expectServerRows(state, [first, second])
  expectEqual(state, `queue drained (${first.name})`, await first.ask({ do: 'depth' }), 0)
  expectEqual(state, 'queued insert and increment', await readCell(state, { table: 'notes', id: LATER[0]!, column: 'qty' }), 5)
  expectEqual(state, 'queued edit, its column', await readCell(state, { table: 'notes', id: NOTES[10]!, column: 'body' }), 'queued')
  expectEqual(state, 'queued edit, the other column', await readCell(state, { table: 'notes', id: NOTES[10]!, column: 'qty' }), 77)
}

/** An updated device goes back to the release it came from, on the same file, with a write of the newer build still queued. */
async function goBack(state: IRun): Promise<void> {
  const { first: release, after } = state.scenario

  if (after === release) {
    return
  }
  await state.first.ask({ do: 'update', table: 'notes', match: { id: NOTES[0] }, set: { body: 'written after the update' } })
  await reopenFirst(state, { build: release, when: 'going back' })
  await syncEach([state.first, state.second])
  await expectServerRows(state, [state.first, state.second])
  expectEqual(state, 'going back: the write queued before it', await readCell(state, { table: 'notes', id: NOTES[0]!, column: 'body' }), 'written after the update')
}

const STAGES: Array<[string, (state: IRun) => Promise<void>]> = [
  ['insert', insertRows],
  ['edit', editFromSecond],
  ['concurrent', editBoth],
  ['direct sql', writeOnServer],
  ['refused write', refuseWrites],
  ['offline queue', updateFirst],
  ['after the update', drainQueue],
  ['going back', goBack],
]

/** Runs every stage on the provisioned project at `url` and returns the problems found, none when both devices matched throughout. */
export async function runScenario(scenario: IScenario): Promise<string[]> {
  const { url, folder, first, second } = scenario
  const db = new SQL(url, { max: 2 })

  await db`insert into auth.users (id, is_anonymous) values (${USER}::uuid, true)`
  const state: IRun = { scenario, db, stage: 'open', problems: [], first: openDevice({ role: 'first', build: first, file: join(folder, 'first.db'), url }), second: openDevice({ role: 'second', build: second, file: join(folder, 'second.db'), url }) }

  try {
    for (const [name, stage] of STAGES) {
      state.stage = name
      await stage(state)
    }
  } catch (error) {
    report(state, `${state.stage}: stopped: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    await Promise.all([closeDevice(state, state.first), closeDevice(state, state.second)])
    await db.end()
  }

  return state.problems
}
