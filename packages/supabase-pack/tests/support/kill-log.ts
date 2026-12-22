/**
 * Owns the acknowledgement log format for client-kill-recovery: one writer and
 * one reader shared by the device process and the test. A missing file reads as
 * empty. A row that only has a `deleting` line is in neither result, because a
 * kill between the two delete lines leaves its outcome unknown to the app.
 */

import { appendFileSync, existsSync, readFileSync } from 'node:fs'

/** Appends one acknowledgement line: a saved version, `deleting`, or `deleted`. */
export function writeKillLog(entry: { path: string; id: string; mark: number | 'deleting' | 'deleted' }): void {
  appendFileSync(entry.path, `${entry.id} ${entry.mark}\n`)
}

/** Highest saved version of each row with no `deleting` line, plus ids that have a `deleted` line. */
export function readKillLog(path: string): { versions: Map<string, number>; deleted: Set<string> } {
  const versions = new Map<string, number>()
  const deleted = new Set<string>()
  const deleting = new Set<string>()

  if (!existsSync(path)) {
    return { versions, deleted }
  }

  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const [id, mark] = line.split(' ')

    if (id === undefined || id === '' || mark === undefined) {
      continue
    }
    if (mark === 'deleting') {
      deleting.add(id)
      versions.delete(id)
    } else if (mark === 'deleted') {
      deleted.add(id)
    } else if (!deleting.has(id)) {
      versions.set(id, Math.max(versions.get(id) ?? 0, Number(mark)))
    }
  }

  return { versions, deleted }
}
