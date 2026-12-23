/** The page of the Vite app: the offline scenario on first load, and the stored rows after a reload. */

import { createWebWorkerDriver } from 'kizunasync/web'
import { readStoredRows, runScenario } from './scenario.mjs'

const check = (label, actual, expected) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
  }
}

const isReload = sessionStorage.getItem('installed') !== null
const run = isReload ? readStoredRows : runScenario

try {
  await run(createWebWorkerDriver('installed.db'), check)
  sessionStorage.setItem('installed', 'yes')
  window.outcome = { passed: true, isReload }
} catch (error) {
  window.outcome = { passed: false, isReload, message: `${error}\n${error?.stack ?? ''}` }
}
