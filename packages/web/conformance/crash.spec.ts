import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { clearStorage } from './browser-test'
import { callEngineOn, openEngine, PAGE_PATH, readRowIds, readStoreKindOn } from './harness'

// MARK: - A killed browser keeps every write it acknowledged

/**
 * `full` durability is a promise about the write whose call has returned. Each
 * round writes rows one after the other, kills every process of the browser in
 * the middle of them, and opens the same profile again.
 */
const DATABASE = 'crash-store'

const TABLE = 'items'

/** The bucket the page's table config declares, so the rows are inside it. */
const OWNER = 'u1'

const ROUNDS = 3

const ROWS_BEFORE_THE_KILL = 40

const rowId = (round: number, index: number): string => `${round}-${String(index).padStart(5, '0')}`

/** Every process of a browser names its profile folder on its command line. */
function killBrowser(profile: string): void {
  const pids = execFileSync('pgrep', ['-f', profile], { encoding: 'utf8' }).split('\n').filter((pid) => pid !== '')

  for (const pid of pids) {
    try {
      process.kill(Number(pid), 'SIGKILL')
    } catch {
      // A child that ended with its parent.
    }
  }
}

/** Inserts rows without a pause, and counts each one once its call has returned. */
async function writeUntilKilled(page: Page, round: number): Promise<() => number> {
  let acknowledged = 0

  await page.exposeFunction('acknowledge', () => {
    acknowledged += 1
  })
  const ids = Array.from({ length: 5_000 }, (_, index) => rowId(round, index))
  const writing = page.evaluate(async (target) => {
    const { acknowledge } = window as unknown as { acknowledge: () => void }

    for (const id of target.ids) {
      await window.__kizunasync.insertOn(target.name, target.table, { id, user_id: target.owner, title: id })
      acknowledge()
    }
  }, { name: DATABASE, table: TABLE, owner: OWNER, ids })

  writing.catch(() => undefined)
  await expect.poll(() => acknowledged).toBeGreaterThan(ROWS_BEFORE_THE_KILL)

  return () => acknowledged
}

test('a killed browser keeps every write it acknowledged', async ({ playwright, browserName, baseURL }) => {
  const profile = await mkdtemp(join(tmpdir(), 'kizunasync-crash-'))
  const launch = (): Promise<BrowserContext> => playwright[browserName].launchPersistentContext(profile, { baseURL })
  const kept: string[] = []
  let context = await launch()

  try {
    await clearStorage(context)

    for (let round = 0; round < ROUNDS; round += 1) {
      const page = await context.newPage()

      await page.goto(PAGE_PATH)
      await openEngine(page, { name: DATABASE, databasePath: DATABASE, table: TABLE })
      expect(await readStoreKindOn(page, DATABASE)).toEqual({ kind: 'opfs-sahpool', durability: 'full' })
      const acknowledged = await writeUntilKilled(page, round)

      killBrowser(profile)
      await context.close().catch(() => undefined)
      context = await launch()
      const reopened = await context.newPage()

      await reopened.goto(PAGE_PATH)
      await openEngine(reopened, { name: DATABASE, databasePath: DATABASE, table: TABLE })
      const stored = await readRowIds(reopened, DATABASE, TABLE)
      const written = stored.length - kept.length

      // The rows are written one at a time, so those of this round have no hole. The last few can be stored without their answer having arrived.
      expect(stored).toEqual([...kept, ...Array.from({ length: written }, (_, index) => rowId(round, index))])
      expect(written).toBeGreaterThanOrEqual(acknowledged())
      expect(await callEngineOn(reopened, DATABASE, 'outbox_depth')).toBe(stored.length)
      kept.splice(0, kept.length, ...stored)
      await reopened.close()
    }
    await clearStorage(context)
  } finally {
    await context.close()
    await rm(profile, { recursive: true, force: true })
  }
})
