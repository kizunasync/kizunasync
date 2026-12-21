// MARK: - One device of client-kill-recovery.test.ts
// Writes offline-first and syncs in a loop until the parent kills the process.

import { appendFileSync } from 'node:fs'
import { createKizunaSync, defineConfig } from '@kizunasync/core'
import { sqlRemote } from './sql-remote'

const [databasePath, ackLog, user, table] = process.argv.slice(2) as [string, string, string, string]

const config = defineConfig({ tables: { [table]: { sync: 'read-write' } } })
const app = createKizunaSync({ databasePath }, sqlRemote({ user, faults: true }), config, {
  shouldSyncAutomatically: () => false,
})

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

void (async () => {
  for (;;) {
    await app.sync().catch(() => undefined)
    await pause(5)
  }
})()

// An acknowledgement is logged only after the local write resolved, so every
// line of the log is a write the app was told is saved.
const mine: Array<{ id: string; version: number }> = []

for (let turn = 0; ; turn++) {
  const row = mine[Math.floor(Math.random() * mine.length)]

  if (row !== undefined && turn % 3 === 0) {
    const version = row.version + 1
    const { error } = await app.from(table).update({ body: `v${version}` }).eq('id', row.id)

    if (error === null) {
      row.version = version
      appendFileSync(ackLog, `${row.id} ${version}\n`)
    }
  } else {
    const id = crypto.randomUUID()
    const { error } = await app.from(table).insert({ id, user_id: user, body: 'v1' })

    if (error === null) {
      mine.push({ id, version: 1 })
      appendFileSync(ackLog, `${id} 1\n`)
    }
  }
  await pause(2)
}
