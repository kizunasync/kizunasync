/** The program a new project runs on Node, Bun or Deno after installing `kizunasync` beside its peers. */

import { deepStrictEqual, strictEqual } from 'node:assert/strict'
import { byOwner } from 'kizunasync/config'
import { SCHEMA } from 'kizunasync/constants'
import { useQuery as useReactQuery } from 'kizunasync/react'
import { createSupabaseKizunaSync } from 'kizunasync/supabase'
import { createTempDatabase } from 'kizunasync/testing'
import { useQuery as useVueQuery } from 'kizunasync/vue'
import { runScenario } from './scenario.mjs'

for (const [name, exported] of Object.entries({ byOwner, createSupabaseKizunaSync, createTempDatabase, useReactQuery, useVueQuery })) {
  strictEqual(typeof exported, 'function', `${name} is exported`)
}
strictEqual(SCHEMA, 'kizunasync', 'kizunasync/constants exports the schema name')

const database = createTempDatabase()

try {
  await runScenario(database.driver, (label, actual, expected) => deepStrictEqual(actual, expected, label))
  console.log('the offline scenario passed')
} finally {
  database.remove()
}
