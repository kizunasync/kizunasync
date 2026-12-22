/** The demo and example code names fixed accounts and a fixed row, and configures `todos`; the seed SQL has to agree. */

import { describe, expect, test } from 'bun:test'
import { EXAMPLE_SQL } from './support/example-sql'
import { readRepoFile } from './support/repo'
import { stripSqlComments } from './support/sql-text'

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
const EXAMPLE = stripSqlComments(EXAMPLE_SQL)
const HARDENING = stripSqlComments(readRepoFile('packages/supabase-pack/supabase/demo/0001_public_demo_hardening.sql'))

/** The source of a TypeScript config file without its comments, which may quote a config the code does not declare. */
const readConfigSource = (path: string): string => readRepoFile(path).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ')

/** The braced block that declares `todos` under `tables`, empty when there is none. */
function readTodosBlock(source: string): string {
  const header = /\btables:\s*\{\s*todos:\s*\{/.exec(source)

  if (header === null) {
    return ''
  }
  const start = header.index + header[0].length - 1
  let depth = 0

  for (let index = start; index < source.length; index++) {
    depth += source[index] === '{' ? 1 : source[index] === '}' ? -1 : 0

    if (depth === 0) {
      return source.slice(start, index + 1)
    }
  }

  return ''
}

/** The statements and lists of `sql` that put values in a table: each insert, and each `values` list a loop seeds from. */
const readSeedValues = (sql: string): string[] => [...(sql.match(/\binsert\s+into\b[^;]*;/gi) ?? []), ...(sql.match(/\(\s*values\b[\s\S]*?\)\s*as\s+\w+\s*\(/gi) ?? [])]

/** The `bucket_column` of the `todos` row the example migration writes to `_config`, as SQL spells it. */
function readTodosBucketColumn(): string | undefined {
  const insert = /insert into kizunasync\._config\s*\(([^)]*)\)\s*values\s*\(([^)]*)\)/i.exec(EXAMPLE)
  const columns = insert?.[1]?.split(',').map((column) => column.trim()) ?? []
  const values = insert?.[2]?.split(',').map((value) => value.trim()) ?? []

  expect(values[columns.indexOf('table_name')]).toBe("'todos'")

  return values[columns.indexOf('bucket_column')]
}

describe('demo seed contract', () => {
  test('the demo code and the seed SQL agree on ids and on the bucket column', () => {
    const code = ['apps/demo/src/runtime/demo-config.ts', 'packages/utilities/src/demo-accounts.ts'].map(readRepoFile).join('\n')
    const demoSource = readConfigSource('apps/demo/src/runtime/demo-config.ts')
    const foreignRowId = /\bFOREIGN_ROW_ID\s*=\s*'([^']+)'/.exec(demoSource)?.[1] ?? ''
    const foreignOwnerId = /\bFOREIGN_OWNER\s*=\s*\{\s*id:\s*'([^']+)'/.exec(demoSource)?.[1] ?? ''
    const todosBlocks = [demoSource, readConfigSource('packages/utilities/src/todo-schema.ts')].map(readTodosBlock)
    const named = [...new Set(code.match(UUID))]
    const seeded = [...readSeedValues(EXAMPLE), ...readSeedValues(HARDENING)].join('\n')
    const foreignRow = new RegExp(`insert into public\\.todos \\(id, user_id, title, done\\)\\s*values\\s*\\(\\s*'${foreignRowId}',\\s*'${foreignOwnerId}',`, 'i')
    const bucketed = readTodosBucketColumn() !== 'null'

    expect(todosBlocks).not.toContain('')
    expect(named).toContain(foreignRowId)
    expect(named).toContain(foreignOwnerId)
    expect(named.filter((id) => !seeded.includes(id))).toEqual([])
    expect(HARDENING).toMatch(foreignRow)
    expect(todosBlocks.map((block) => /\bbucket\s*:/.test(block))).toEqual([bucketed, bucketed])
  })
})
