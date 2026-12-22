/**
 * One device of client-kill-recovery.test.ts. Writes offline-first and syncs in
 * a loop until the parent kills the process. At start it reloads its own
 * acknowledgement log so a later process still updates and deletes rows written
 * before the kill.
 */

import { createKizunaSync, defineConfig } from '@kizunasync/core'
import { readKillLog, writeKillLog } from './kill-log'
import { sqlRemote } from './sql-remote'

const [databasePath, ackLog, faultLog, user, table, shared] = process.argv.slice(2) as [string, string, string, string, string, string]

const config = defineConfig({ tables: { [table]: { sync: 'read-write' } } })
const app = createKizunaSync({ databasePath }, sqlRemote({ user, faultLog }), config, {
  shouldSyncAutomatically: () => false,
})

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

void (async () => {
  for (;;) {
    await app.sync().catch(() => undefined)
    await pause(5)
  }
})()

/**
 * An acknowledgement is logged only after the local write resolved, so every
 * line of the log is a write the app was told is saved.
 */
const mine: Array<{ id: string; version: number }> = [...readKillLog(ackLog).versions].map(([id, version]) => ({
  id,
  version,
}))

for (let turn = 0; ; turn++) {
  if (turn % 8 === 1) {
    await app.from(table).update({ body: crypto.randomUUID() }).eq('id', shared)
  } else if (turn % 8 === 2 && mine.length > 0) {
    const index = Math.floor(Math.random() * mine.length)
    const row = mine[index]

    if (row !== undefined) {
      writeKillLog({ path: ackLog, id: row.id, mark: 'deleting' })
      const { error } = await app.from(table).delete().eq('id', row.id)

      if (error === null) {
        writeKillLog({ path: ackLog, id: row.id, mark: 'deleted' })
      }
      mine.splice(index, 1)
    }
  } else {
    const row = mine[Math.floor(Math.random() * mine.length)]

    if (row !== undefined && turn % 3 === 0) {
      const version = row.version + 1
      const { error } = await app.from(table).update({ body: `v${version}` }).eq('id', row.id)

      if (error === null) {
        row.version = version
        writeKillLog({ path: ackLog, id: row.id, mark: version })
      }
    } else {
      const id = crypto.randomUUID()
      const { error } = await app.from(table).insert({ id, user_id: user, body: 'v1' })

      if (error === null) {
        mine.push({ id, version: 1 })
        writeKillLog({ path: ackLog, id, mark: 1 })
      }
    }
  }
  await pause(2)
}
