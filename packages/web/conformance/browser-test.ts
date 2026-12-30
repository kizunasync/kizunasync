import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as base, type BrowserContext } from '@playwright/test'
import { PAGE_PATH } from './harness'

/** How long a closed page may keep its files locked. */
const RELEASE_MS = 5_000

/**
 * Removes every file and database of the test origin. The pages of the test close first, because a file that a worker
 * still holds open cannot be removed.
 */
export async function clearStorage(context: BrowserContext): Promise<void> {
  const page = await context.newPage()

  await Promise.all(context.pages().filter((other) => other !== page).map((other) => other.close()))
  await page.goto(PAGE_PATH)
  await page.evaluate(async (releaseMs) => {
    const root = await navigator.storage.getDirectory()
    const deadline = performance.now() + releaseMs
    const remove = async (name: string): Promise<void> => {
      try {
        await root.removeEntry(name, { recursive: true })
      } catch (error) {
        if ((error as DOMException).name !== 'NoModificationAllowedError' || performance.now() > deadline) {
          throw error
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
        await remove(name)
      }
    }
    const names: string[] = []

    for await (const name of (root as unknown as { keys: () => AsyncIterable<string> }).keys()) {
      names.push(name)
    }
    await Promise.all(names.map(remove))
    const databases = await indexedDB.databases()

    await Promise.all(databases.map(({ name }) => new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase(name ?? '')

      request.onsuccess = () => resolve()
      request.onerror = () => resolve()
      request.onblocked = () => resolve()
    })))
  }, RELEASE_MS)
}

/**
 * `test` over a context that keeps its storage on disk where the engine needs one. WebKit gives an ephemeral context
 * no origin-private file system, as Safari does in a private window. Its persistent contexts share one storage folder
 * on macOS whatever profile they open, so each test clears the origin before and after it runs.
 */
export const test = base.extend({
  context: async ({ playwright, browserName, context, baseURL }, use) => {
    if (browserName !== 'webkit') {
      await use(context)

      return
    }
    const profile = await mkdtemp(join(tmpdir(), 'kizunasync-webkit-'))
    const persistent = await playwright.webkit.launchPersistentContext(profile, baseURL === undefined ? {} : { baseURL })

    try {
      await clearStorage(persistent)
      await use(persistent)
      await clearStorage(persistent)
    } finally {
      await persistent.close()
      await rm(profile, { recursive: true, force: true })
    }
  },
})

export { expect, type Page } from '@playwright/test'
