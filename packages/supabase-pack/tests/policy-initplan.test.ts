/**
 * Postgres evaluates an auth or Realtime helper once per statement when a policy
 * wraps the call in a scalar subquery, and once per row when it does not. Every
 * policy the repository ships, in its SQL files and in the SQL blocks of its
 * documents, takes the first form.
 */

import { describe, expect, test } from 'bun:test'
import { listTrackedFiles, readRepoFile } from './support/repo'
import { stripSqlComments } from './support/sql-text'

const MIGRATIONS = ['0001_kizuna_init.sql', '0002_example.sql'].map((name) => `packages/supabase-pack/supabase/migrations/${name}`)
const HELPER_CALL = /\b(?:auth\.(?:uid|jwt|role)|current_setting|realtime\.topic)\s*\(/gi

/** The SQL a file holds: all of a `.sql` file, the ```sql blocks of a document. */
function readSql(file: string): string[] {
  const source = readRepoFile(file)

  return file.endsWith('.sql') ? [source] : [...source.matchAll(/^[ \t]*```sql\b[^\n]*\n([\s\S]*?)^[ \t]*```/gm)].map((match) => match[1] ?? '')
}

const readPolicies = (file: string): { file: string; statement: string }[] =>
  readSql(file)
    .flatMap((sql) => stripSqlComments(sql).match(/\bcreate\s+policy\b[^;]*/gi) ?? [])
    .map((statement) => ({ file, statement }))

const findBareCalls = ({ file, statement }: { file: string; statement: string }): string[] =>
  [...statement.matchAll(HELPER_CALL)]
    .filter((call) => !/\(\s*select\s+$/i.test(statement.slice(0, call.index)))
    .map((call) => `${file}: ${statement.split('\n')[0]?.trim()}: ${call[0]}`)

describe('RLS policies', () => {
  test('every policy wraps its auth and realtime calls in a select', () => {
    const policies = listTrackedFiles('*.sql', '*.md').flatMap(readPolicies)
    const found = new Set(policies.map((policy) => policy.file))

    expect(MIGRATIONS.filter((migration) => !found.has(migration))).toEqual([])
    expect(policies.flatMap(findBareCalls)).toEqual([])
  })
})
