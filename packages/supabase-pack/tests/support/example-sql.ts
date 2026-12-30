/** The example fixture 0002_example.sql, for the suites that run one section of it again. */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const EXAMPLE_SQL = readFileSync(join(import.meta.dir, '../../supabase/migrations/0002_example.sql'), 'utf8')

/** The statements between two MARK lines of the example fixture. */
export function exampleSection(from: string, to: string): string {
  const start = EXAMPLE_SQL.indexOf(`-- MARK: - ${from}`)
  const end = EXAMPLE_SQL.indexOf(`-- MARK: - ${to}`)

  if (start < 0 || end < start) {
    throw new Error(`0002_example.sql has no section "${from}" before "${to}"`)
  }
  return EXAMPLE_SQL.slice(start, end)
}
