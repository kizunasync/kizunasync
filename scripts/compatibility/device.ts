/**
 * One device of the compatibility run: it imports the client build named on its command line, syncs it with the database as one authenticated user, and takes commands as JSON lines on stdin. It calls only the client API every release has, so one program drives them all.
 */

import { createInterface } from 'node:readline'
import { SQL, type TransactionSQL } from 'bun'

// MARK: - Client contract

export type TRow = Record<string, unknown>

export interface IClientResult {
  data: unknown
  error: { message: string; code?: string } | null
}

export interface IClientFilter extends PromiseLike<IClientResult> {
  eq(column: string, value: unknown): IClientFilter
}

export interface IClientTable {
  insert(row: TRow): PromiseLike<IClientResult>
  update(set: TRow): IClientFilter
  delete(): IClientFilter
  select(columns: '*'): IClientFilter
}

export interface IClientApp {
  setBucket(params: Record<string, string>): void
  from(table: string): IClientTable
  sync(): Promise<unknown>
  getOutboxDepth(): Promise<number>
  rejections(): Promise<Array<{ reason?: string; kind?: string }>>
  overwrites(): Promise<unknown[]>
  dispose(): void
}

export interface IClientModule {
  byColumn(column: string): unknown
  defineConfig(config: { tables: Record<string, unknown> }): unknown
  increment(by: number): unknown
  arrayUnion(...values: string[]): unknown
  arrayRemove(...values: string[]): unknown
  createKizunaSync(store: unknown, remote: unknown, config: unknown, options: { shouldSyncAutomatically: () => boolean }): IClientApp
}

// MARK: - Commands

export type TCommand =
  | { do: 'insert'; table: string; row: TRow }
  | { do: 'update'; table: string; match: TRow; set?: TRow; inc?: Record<string, number>; union?: Record<string, string[]>; remove?: Record<string, string[]> }
  | { do: 'delete'; table: string; match: TRow }
  | { do: 'rows'; table: string }
  | { do: 'sync' | 'depth' | 'rejections' | 'overwrites' | 'close' }

export type TAnswer = { ok: unknown } | { error: string }

type TVerb = Exclude<TCommand['do'], 'close'>

type THandlers = { [K in TVerb]: (command: Extract<TCommand, { do: K }>) => Promise<unknown> }

interface IPullRequest {
  buckets: unknown
  cursor: unknown
  schema_version: unknown
  limit?: number
  client_id?: string
}

interface IPushRequest {
  batch: unknown
  last_mutation_id?: string
  schema_version: unknown
  client_id?: string
}

// MARK: - Remote

const PULL_LIMIT = 500

/** The server's two RPCs, one transaction at a time, with the claims and the role PostgREST would set. */
function connectRemote(db: SQL, user: string) {
  let queue: Promise<unknown> = Promise.resolve()
  const callAsUser = (query: (tx: TransactionSQL) => Promise<Array<{ response: unknown }>>): Promise<unknown> => {
    const call = queue.then(() =>
      db.begin(async (tx) => {
        await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: user, role: 'authenticated' })}, true)`
        await tx`set local role authenticated`
        const rows = await query(tx)

        return rows[0]?.response
      }),
    )

    queue = call.catch(() => undefined)

    return call
  }

  return {
    pull: (request: IPullRequest) => callAsUser((tx) => tx`select kizunasync.pull(${request.buckets}::jsonb, ${request.cursor}, ${request.schema_version}, ${request.limit ?? PULL_LIMIT}, ${request.client_id ?? null}::uuid) as response`),
    push: (request: IPushRequest) => callAsUser((tx) => tx`select kizunasync.push(${request.batch}::jsonb, ${request.last_mutation_id ?? null}::uuid, ${request.schema_version}, ${request.client_id ?? null}::uuid) as response`),
  }
}

// MARK: - Client

function openClient(kz: IClientModule, databasePath: string, remote: unknown, user: string): IClientApp {
  const bucket = kz.byColumn('user_id')
  const config = kz.defineConfig({
    tables: {
      notes: { sync: 'read-write', bucket },
      cards: { sync: 'read-write', bucket, conflict: 'hlc' },
      items: { sync: 'read-write', bucket, key: ['order_id', 'line'] },
      gone: { sync: 'read-write', bucket, softDelete: 'deleted_at' },
    },
  })
  const app = kz.createKizunaSync({ databasePath }, remote, config, { shouldSyncAutomatically: () => false })

  app.setBucket({ user_id: user })

  return app
}

function filterRows(query: IClientFilter, match: TRow): IClientFilter {
  return Object.entries(match).reduce((filtered, [column, value]) => filtered.eq(column, value), query)
}

function unwrapResult(result: IClientResult): unknown {
  if (result.error) {
    throw new Error(`${result.error.code ?? ''} ${result.error.message}`.trim())
  }
  return result.data ?? null
}

function buildPatch(kz: IClientModule, { set, inc, union, remove }: Extract<TCommand, { do: 'update' }>): TRow {
  const transforms = [
    ...Object.entries(inc ?? {}).map(([column, by]) => [column, kz.increment(by)]),
    ...Object.entries(union ?? {}).map(([column, values]) => [column, kz.arrayUnion(...values)]),
    ...Object.entries(remove ?? {}).map(([column, values]) => [column, kz.arrayRemove(...values)]),
  ]

  return { ...set, ...Object.fromEntries(transforms) }
}

function createHandlers(kz: IClientModule, app: IClientApp): THandlers {
  return {
    insert: async ({ table, row }) => unwrapResult(await app.from(table).insert(row)),
    update: async (command) => unwrapResult(await filterRows(app.from(command.table).update(buildPatch(kz, command)), command.match)),
    delete: async ({ table, match }) => unwrapResult(await filterRows(app.from(table).delete(), match)),
    rows: async ({ table }) => unwrapResult(await app.from(table).select('*')),
    sync: async () => {
      await app.sync()
    },
    depth: () => app.getOutboxDepth(),
    rejections: async () => (await app.rejections()).map((rejection) => rejection.reason ?? rejection.kind),
    overwrites: async () => (await app.overwrites()).length,
  }
}

async function answer(handlers: THandlers, command: Extract<TCommand, { do: TVerb }>): Promise<TAnswer> {
  // The verb picks the handler written for its own command, which the compiler cannot follow through the lookup.
  const handle = handlers[command.do] as (command: TCommand) => Promise<unknown>

  try {
    return { ok: (await handle(command)) ?? null }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

async function serveDevice([entry = '', databasePath = '', url = '', user = '']: string[]): Promise<void> {
  const kz = (await import(entry)) as IClientModule
  const db = new SQL(url, { max: 1 })
  const app = openClient(kz, databasePath, connectRemote(db, user), user)
  const handlers = createHandlers(kz, app)

  for await (const line of createInterface({ input: process.stdin })) {
    const command = JSON.parse(line) as TCommand

    if (command.do === 'close') {
      break
    }
    console.log(JSON.stringify(await answer(handlers, command as Extract<TCommand, { do: TVerb }>)))
  }
  app.dispose()
  await db.end()
}

if (import.meta.main) {
  await serveDevice(process.argv.slice(2))
  process.exit(0)
}
