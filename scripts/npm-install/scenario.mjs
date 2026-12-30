/**
 * The offline scenario an installed `kizunasync` runs: local writes while the
 * server refuses every call, a sync that delivers them, and a second client that
 * reads them back from the same store. It takes the store's driver and a check
 * function, so Node, Bun, Deno and a browser page run the same steps.
 */

import { createKizunaSync, defineConfig } from 'kizunasync'

const TABLE = 'todos'

const config = defineConfig({ tables: { [TABLE]: { sync: 'read-write' } } })

/** Nothing syncs on its own, so every call to the remote is one the scenario made. */
const CLIENT_OPTIONS = { pollIntervalMs: 0, shouldSyncAutomatically: () => false }

/** Rows in a Map, each stamped with the sequence of its last change, refusing every call while `offline` is true. */
const createMemoryServer = () => {
  const server = { offline: true, calls: 0, sequence: 0, rows: new Map(), removed: new Map() }

  server.put = (row) => {
    server.sequence += 1
    server.rows.set(row.id, { row, seq: server.sequence })
  }
  server.remove = (pk) => {
    server.sequence += 1
    server.rows.delete(pk)
    server.removed.set(pk, server.sequence)
  }

  const answer = (build) => {
    server.calls += 1

    return server.offline ? Promise.reject(new TypeError('the server is offline')) : Promise.resolve(build())
  }

  server.remote = {
    pull: (request) => answer(() => readChanges(server, Number(request.cursor || 0))),
    push: (request) => answer(() => ({ verdicts: request.batch.mutations.map((mutation) => applyMutation(server, mutation)) })),
  }

  return server
}

const readChanges = (server, since) => ({
  cursor: String(server.sequence),
  has_more: false,
  signal: null,
  rows: [...server.rows].filter(([, { seq }]) => seq > since).map(([pk, { row, seq }]) => ({ pk, row, seq: String(seq), table: TABLE })),
  tombstones: [...server.removed].filter(([, seq]) => seq > since).map(([pk, seq]) => ({ pk, seq: String(seq), table: TABLE, deleted_at: new Date().toISOString() })),
})

const applyMutation = (server, mutation) => {
  if (mutation.op === 'delete') {
    server.remove(mutation.pk)
  } else {
    server.put({ ...server.rows.get(mutation.pk)?.row, ...mutation.columns, id: mutation.pk })
  }
  return { mutation_id: mutation.mutation_id, verdict: 'applied' }
}

const describeRows = (rows) => rows.map((row) => `${row.id}:${row.title}:${row.rank}`)

const readRanked = async (client) => {
  const { data, error } = await client.from(TABLE).select().eq('done', false).order('rank')

  if (error) {
    throw error
  }
  return describeRows(data)
}

const EDITED = 'todo-a:alpha, edited:2'

const FINAL_ROWS = [EDITED, 'todo-c:from the server:3']

const writeOffline = async ({ client, server, check }) => {
  await client.from(TABLE).insert({ id: 'todo-a', title: 'alpha', rank: 2, done: false })
  await client.from(TABLE).insert({ id: 'todo-b', title: 'beta', rank: 1, done: false })
  check('both offline inserts are read back in rank order', await readRanked(client), ['todo-b:beta:1', 'todo-a:alpha:2'])

  await client.from(TABLE).update({ title: 'alpha, edited' }).eq('id', 'todo-a')
  await client.from(TABLE).delete().eq('id', 'todo-b')
  check('the offline update and delete are read back', await readRanked(client), [EDITED])

  const queued = await client.getOutboxDepth()

  check('the four offline writes are queued', queued, 4)
  // The server is offline, so this run fails or records its failure; either way the queue keeps the writes.
  await client.sync().catch(() => {})
  check('a sync without a server leaves them queued', await client.getOutboxDepth(), queued)
  check('the server holds nothing yet', server.rows.size, 0)
}

const deliver = async ({ client, server, check }) => {
  server.offline = false
  await client.sync()
  check('a sync with the server empties the queue', await client.getOutboxDepth(), 0)
  check('the server holds exactly the final row', describeRows([...server.rows.values()].map(({ row }) => row)), [EDITED])

  server.put({ id: 'todo-c', title: 'from the server', rank: 3, done: false })
  await client.sync()
  check('a row that appears on the server arrives with the next sync', await readRanked(client), FINAL_ROWS)
}

/** A new client on `driver` reads the rows the scenario left, without a call to the server. */
export const readStoredRows = async (driver, check) => {
  const server = createMemoryServer()
  const client = createKizunaSync(driver, server.remote, config, CLIENT_OPTIONS)

  try {
    check('the rows come back from the store', await readRanked(client), FINAL_ROWS)
    check('reading them calls no server', server.calls, 0)
  } finally {
    client.dispose()
  }
}

/** Runs the whole scenario on `driver`; `check(label, actual, expected)` throws when the two differ. */
export const runScenario = async (driver, check) => {
  const server = createMemoryServer()
  const client = createKizunaSync(driver, server.remote, config, CLIENT_OPTIONS)

  try {
    check('the client runs the Rust engine', client.engine, 'rust')
    await writeOffline({ client, server, check })
    await deliver({ client, server, check })
  } finally {
    client.dispose()
  }
  await readStoredRows(driver, check)
}
