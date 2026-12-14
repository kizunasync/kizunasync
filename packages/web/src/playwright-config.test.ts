/// <reference types="bun" />

import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const DEMO_SRC = join(import.meta.dir, '../../../apps/demo/src')

const captchaEnvNames = (): string[] => {
  const names = new Set<string>()
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      const path = join(directory, entry)

      if (statSync(path).isDirectory()) {
        walk(path)
        continue
      }
      if (!/\.(ts|tsx|js|vue)$/.test(entry)) {
        continue
      }
      const source = readFileSync(path, 'utf8')

      for (const match of source.matchAll(/import\.meta\.env\.(VITE_[A-Z0-9_]+)/g)) {
        const name = match[1]

        if (name !== undefined && (name.includes('TURNSTILE') || name.includes('CAPTCHA'))) {
          names.add(name)
        }
      }
    }
  }

  walk(DEMO_SRC)

  return [...names]
}

describe('demo browser lane', () => {
  test('the demo lane blanks every captcha key the demo reads', async () => {
    const names = captchaEnvNames()
    const previous = new Map<string, string | undefined>()

    expect(names.length).toBeGreaterThan(0)
    previous.set('KSYNC_DEMO_LANE', process.env.KSYNC_DEMO_LANE)
    process.env.KSYNC_DEMO_LANE = '1'

    for (const name of names) {
      previous.set(name, process.env[name])
      process.env[name] = 'polluted-captcha-key'
    }

    try {
      const loaded = await import(`../playwright.config.ts?lane=${Date.now()}`)
      const config = loaded.default as {
        webServer?: { env?: Record<string, string> } | Array<{ env?: Record<string, string> }>
      }
      const servers = Array.isArray(config.webServer) ? config.webServer : [config.webServer]
      const demo = servers.find((server) => server?.env !== undefined)

      expect(demo?.env).toBeDefined()

      for (const name of names) {
        expect(demo?.env?.[name]).toBe('')
      }
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) {
          delete process.env[name]
        } else {
          process.env[name] = value
        }
      }
    }
  })
})
