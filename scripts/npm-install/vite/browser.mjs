/** Opens the built page in the installed Chrome, waits for its outcome, reloads and waits again. */

import { chromium } from 'playwright-core'

const OUTCOME_TIMEOUT_MS = 60_000

const url = process.argv[2]
const messages = []

const expectOutcome = async (page, isReload) => {
  const handle = await page.waitForFunction(() => window.outcome, undefined, { timeout: OUTCOME_TIMEOUT_MS })
  const outcome = await handle.jsonValue()

  if (!outcome.passed || outcome.isReload !== isReload) {
    throw new Error(`the page ${isReload ? 'after a reload' : 'on first load'} reported ${JSON.stringify(outcome)}`)
  }
}

const browser = await chromium.launch({ channel: 'chrome' })

try {
  const page = await browser.newPage()

  page.on('console', (message) => messages.push(message.text()))
  page.on('pageerror', (error) => messages.push(String(error)))
  await page.goto(url)
  await expectOutcome(page, false)
  await page.reload()
  await expectOutcome(page, true)

  console.log('the page passed, before and after a reload')
} catch (error) {
  console.error(messages.join('\n'))

  throw error
} finally {
  await browser.close()
}
