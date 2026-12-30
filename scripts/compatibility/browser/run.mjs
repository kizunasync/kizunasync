/**
 * The browser part of the compatibility run: a database a release wrote in a page, opened by this build and then by the release again, in a persistent profile of each browser. The first argument is the plan as JSON; each release in each browser is one JSON line on stdout.
 */

import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'

const WRITTEN_ROWS = 119
const PAGE_TIMEOUT_MS = 30_000
/** The whole task of one page: `page.evaluate` has no limit of its own, and a page that never settles must cost its own line only. */
const TASK_TIMEOUT_MS = 60_000
/** The time a closed page's worker takes to release its database. */
const RELEASE_MS = 300
/** `adze`, which the client logs through, imports the CommonJS `picocolors`, which a server that pre-bundles nothing hands to the page as written. */
const PLAIN_COLORS = 'export default new Proxy({}, { get: () => (text) => String(text) })'
const PLAIN_COLORS_ID = '\0plain-colors'

const plan = JSON.parse(process.argv[2])
const require = createRequire(join(plan.checkout, 'packages/web/package.json'))
const { createServer } = require('vite')
const playwright = require('@playwright/test')

const plainColors = {
  name: 'plain-colors',
  enforce: 'pre',
  resolveId: (id) => (id === 'picocolors' ? PLAIN_COLORS_ID : undefined),
  load: (id) => (id === PLAIN_COLORS_ID ? PLAIN_COLORS : undefined),
}

async function startServer() {
  const server = await createServer({ configFile: false, root: import.meta.dirname, logLevel: 'error', cacheDir: join(plan.work, 'vite'), server: { fs: { strict: false } }, optimizeDeps: { noDiscovery: true }, plugins: [plainColors] })

  await server.listen()

  return server
}

async function runInTime(task) {
  let timer
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`did not finish in ${TASK_TIMEOUT_MS / 1000} s`)), TASK_TIMEOUT_MS)
  })

  try {
    return await Promise.race([task, limit])
  } finally {
    clearTimeout(timer)
  }
}

/** Opens the page with one client build, runs `task` there and closes it, so the next build finds the database released. */
async function visit(context, url, task) {
  const page = await context.newPage()
  const errors = []

  page.on('pageerror', (error) => errors.push(String(error)))

  try {
    await page.goto(url)
    await page.waitForFunction(() => document.title === 'ready', undefined, { timeout: PAGE_TIMEOUT_MS })

    return await runInTime(task(page))
  } catch (error) {
    throw new Error(`${new URL(url).searchParams.get('label')}: ${String(error).slice(0, 500)} ${errors.join(' | ').slice(0, 300)}`, { cause: error })
  } finally {
    await page.close()
    await new Promise((done) => setTimeout(done, RELEASE_MS))
  }
}

const readState = (page, file) =>
  page.evaluate(async (name) => {
    await window.kz.open(name)
    const state = await window.kz.read()

    window.kz.close()

    return state
  }, file)

const writeState = (page, file) =>
  page.evaluate(async (name) => {
    await window.kz.open(name)
    await window.kz.write(1, 120)
    const state = await window.kz.read()

    window.kz.close()

    return state
  }, file)

const appendState = (page, file) =>
  page.evaluate(async (name) => {
    await window.kz.open(name)
    const opened = await window.kz.read()

    await window.kz.write(1000, 20)
    const after = await window.kz.read()

    window.kz.close()

    return { opened, after }
  }, file)

function compareStates(stage, actual, expected) {
  if (actual.depth === expected.depth && actual.rows.join() === expected.rows.join()) {
    return []
  }
  const extra = actual.rows.filter((row) => !expected.rows.includes(row)).slice(0, 2)
  const missing = expected.rows.filter((row) => !actual.rows.includes(row)).slice(0, 2)

  return [`${stage}, notes differs (${actual.rows.length} rows and ${actual.depth} queued, expected ${expected.rows.length} and ${expected.depth}); only in the page: ${extra.join(' ').slice(0, 300)}; missing: ${missing.join(' ').slice(0, 300)}`]
}

async function takeTurns(context, origin, release) {
  const buildUrl = (label, { core, web }) => `${origin}/page.html?${new URLSearchParams({ label, core: `/@fs${core}`, web: `/@fs${web}` })}`
  const releaseUrl = buildUrl(release.version, release)
  // WebKit keeps one storage for every profile and from one run to the next, so each run names its own database.
  const file = `${basename(plan.work)}-${release.version}.db`
  const wrote = await visit(context, releaseUrl, (page) => writeState(page, file))
  const problems = wrote.rows.length === WRITTEN_ROWS && wrote.depth > 0 ? [] : [`written by ${release.version}, notes: ${wrote.rows.length} rows and ${wrote.depth} queued, expected ${WRITTEN_ROWS} rows and a queue`]
  const current = await visit(context, buildUrl('this build', plan.current), (page) => appendState(page, file))
  const back = await visit(context, releaseUrl, (page) => readState(page, file))
  const expectedBack = release.hasCurrentStorageFormat ? current.after : wrote

  return [...problems, ...compareStates('opened by this build', current.opened, wrote), ...compareStates(`back on ${release.version}`, back, expectedBack)]
}

async function testBrowser(name, origin) {
  for (const release of plan.releases) {
    const startedAt = performance.now()
    let context
    let problems

    try {
      context = await playwright[name].launchPersistentContext(mkdtempSync(join(plan.work, `${name}-`)))
      problems = await takeTurns(context, origin, release)
    } catch (error) {
      problems = [`stopped: ${error.message}`]
    }
    await context?.close()
    console.log(JSON.stringify({ label: `${name}: database of ${release.version}, opened by this build, then by ${release.version} again`, seconds: (performance.now() - startedAt) / 1000, problems }))
  }
}

const server = await startServer()
const origin = server.resolvedUrls.local[0].replace(/\/$/, '')

for (const name of plan.browsers) {
  await testBrowser(name, origin)
}
await server.close()
process.exit(0)
