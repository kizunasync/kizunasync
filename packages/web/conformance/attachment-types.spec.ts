/**
 * What a browser does with a URL from the web file store. The bytes of a stored file may come from another user, and a
 * blob URL has the origin of the app, so bytes that are HTML must never open as a page, while images, audio and video
 * keep working in their elements. Unit tests see only the type of the blob; what an engine sniffs is visible here.
 */

import type { IFileStore } from '@kizunasync/core'
import { expect, test, type Page } from './browser-test'
import { PAGE_PATH } from './harness'

// MARK: - Fixtures

const HTML = Buffer.from('<!doctype html><script>parent.postMessage("script-ran", "*")</script>').toString('base64')

const XHTML = Buffer.from('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><script>parent.postMessage("script-ran", "*")</script></head><body/></html>').toString('base64')

/** The two kinds of page a peer could upload, and the type each one runs under. */
const PAGES = [
  { name: 'HTML', base64: HTML, pageType: 'text/html' },
  { name: 'XHTML', base64: XHTML, pageType: 'application/xhtml+xml' },
]

/** Audio and video types an engine may not know as media, and then reads as a page. */
const HOSTILE_MEDIA_TYPES = ['audio/foo', 'audio/opus', 'audio/x+xml', 'video/x-matroska', 'video/x+xml']

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/** Half a second of black VP8, 16 by 16. */
const WEBM = 'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAHREU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHGTbuMU6uEElTDZ1OsggEiTbuMU6uEHFO7a1OsggG77AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrXsYMPQkBNgIRMYXZmV0GETGF2ZkSJiEB/QAAAAAAAFlSua9euAQAAAAAAAE7XgQFzxYgAAAAAAAAAAZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhA7msoDgkLCBELqBEJqBAlWwhFW5gQFV7oEA7AEAAAAAAAACAAASVMNn0HNzzWPAi2PFiAAAAAAAAAABZ8iYRaOHRU5DT0RFUkSHi0xhdmMgbGlidnB4Z8ihRaOIRFVSQVRJT05Eh5MwMDowMDowMC41MDAwMDAwMDAAH0O2db/ngQCjo4EAAIAQAgCdASoQABAAAEcIhYWIhYSIAgIADA1gAP7/q1CAo5WBAPoAsQEABRCsABgAGFgv9AAIAAAcU7trkbuPs4EAt4r3gQHxggF38IED'

/** A tenth of a second of silence: 8 kHz, mono, 8 bit. */
function encodeSilentWav(): string {
  const samples = 800
  const wav = Buffer.alloc(44 + samples, 128)

  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + samples, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24)
  wav.writeUInt32LE(8000, 28)
  wav.writeUInt16LE(1, 32)
  wav.writeUInt16LE(8, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(samples, 40)

  return wav.toString('base64')
}

// MARK: - Page helpers

/** Pages that may freeze over one file before the test fails. */
const PROBE_ATTEMPTS = 3

/** Far above the three seconds a probe takes. */
const PROBE_LIMIT_MS = 30_000

type TStored = { path: string; base64: string; contentType?: string }

/** Loads the conformance page with the file store on it. */
async function openStorePage(page: Page): Promise<void> {
  await page.goto(PAGE_PATH)
  await page.addScriptTag({ type: 'module', url: '/attachment-store.ts' })
  await page.waitForFunction(() => 'attachmentStore' in globalThis)
}

/** Writes the bytes through the store and answers the URL it hands out for them. */
async function storeAndLink(page: Page, stored: TStored): Promise<string> {
  await openStorePage(page)

  return page.evaluate(async ({ path, base64, contentType }) => {
    const store = (globalThis as unknown as { attachmentStore: IFileStore }).attachmentStore
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))

    await store.writeAtomic(path, bytes.buffer)

    return store.toUri(path, contentType)
  }, stored)
}

/** Opens the URL in an iframe and answers whether a script in it ran. */
async function runsScript(page: Page, url: string): Promise<boolean> {
  return page.evaluate(async (source) => {
    let ran = false
    const listen = (event: MessageEvent): void => {
      ran ||= event.data === 'script-ran'
    }
    const frame = document.createElement('iframe')
    const loaded = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }))

    addEventListener('message', listen)
    frame.src = source
    document.body.append(frame)
    // A URL the browser downloads instead of showing never fires load.
    await Promise.race([loaded, new Promise((resolve) => setTimeout(resolve, 2000))])
    await new Promise((resolve) => setTimeout(resolve, 500))
    removeEventListener('message', listen)
    frame.remove()

    return ran
  }, url)
}

async function readDuration(page: Page, tag: 'audio' | 'video', url: string): Promise<number> {
  return page.evaluate(async ({ element, source }) => {
    const media = document.createElement(element)

    media.preload = 'metadata'
    await new Promise((resolve, reject) => {
      media.onloadedmetadata = resolve
      media.onerror = () => reject(new Error(`${element} refused the URL: ${media.error?.message ?? 'unknown'}`))
      media.src = source
      document.body.append(media)
    })

    return media.duration
  }, { element: tag, source: url })
}

// MARK: - Specs

for (const { name, base64, pageType } of PAGES) {
  test(`${name} bytes opened as a page would run their script`, async ({ page }) => {
    await page.goto(PAGE_PATH)
    const url = await page.evaluate(({ bytes, type }) => URL.createObjectURL(new Blob([atob(bytes)], { type })), { bytes: base64, type: pageType })

    expect(await runsScript(page, url)).toBe(true)
  })
}

for (const contentType of [undefined, 'text/html']) {
  test(`stored HTML bytes declared as ${contentType ?? 'nothing'} do not run a script`, async ({ page }) => {
    const url = await storeAndLink(page, { path: 'spec/page', base64: HTML, ...(contentType === undefined ? {} : { contentType }) })

    expect(await runsScript(page, url)).toBe(false)
  })
}

/**
 * Whether a script in the stored bytes runs, asked on a page of its own. WebKit
 * on Linux can freeze a page over bytes that are not the media their type names,
 * so a page that stops answering is closed and the question asked again.
 */
async function runsStoredScript(page: Page, stored: TStored): Promise<boolean> {
  for (let attempt = 1; attempt <= PROBE_ATTEMPTS; attempt += 1) {
    const probe = await page.context().newPage()
    const answer = await Promise.race([
      storeAndLink(probe, stored).then((url) => runsScript(probe, url)),
      new Promise<undefined>((resolve) => setTimeout(resolve, PROBE_LIMIT_MS)),
    ])

    await probe.close()

    if (answer !== undefined) {
      return answer
    }
  }
  throw new Error(`no page answered for ${stored.path} as ${stored.contentType}`)
}

/** Stores each page and answers which of the declared types let its script run. */
async function findRunningTypes(page: Page, contentTypes: string[]): Promise<string[]> {
  const running: string[] = []

  for (const { name, base64 } of PAGES) {
    for (const contentType of contentTypes) {
      if (await runsStoredScript(page, { path: `spec/${name}`, base64, contentType })) {
        running.push(`${name} as ${contentType}`)
      }
    }
  }
  return running
}

test('no type the store keeps runs a script in HTML or XHTML bytes', async ({ page }) => {
  await openStorePage(page)
  const kept = await page.evaluate(() => (globalThis as unknown as { inertTypes: string[] }).inertTypes)

  expect(kept).toContain('image/png')
  expect(await findRunningTypes(page, kept)).toEqual([])
})

test('no unlisted audio or video type runs a script in HTML or XHTML bytes', async ({ page }) => {
  expect(await findRunningTypes(page, HOSTILE_MEDIA_TYPES)).toEqual([])
})

test('a stored PNG renders in an img element', async ({ page }) => {
  const url = await storeAndLink(page, { path: 'spec/image', base64: PNG, contentType: 'image/png' })
  const width = await page.evaluate(async (source) => {
    const image = new Image()

    image.src = source
    await image.decode()

    return image.naturalWidth
  }, url)

  expect(width).toBe(1)
})

test('a stored WAV reports its duration in an audio element', async ({ page }) => {
  const url = await storeAndLink(page, { path: 'spec/sound', base64: encodeSilentWav(), contentType: 'audio/wav' })

  expect(await readDuration(page, 'audio', url)).toBeCloseTo(0.1, 1)
})

test('a stored WebM reports its duration in a video element', async ({ page }) => {
  const url = await storeAndLink(page, { path: 'spec/clip', base64: WEBM, contentType: 'video/webm' })

  expect(await readDuration(page, 'video', url)).toBeCloseTo(0.5, 1)
})
