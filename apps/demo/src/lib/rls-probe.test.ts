/// <reference types="bun" />
/** The staging client is the real one; only `fetch` stands in for the server, so no request leaves the process. */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import * as demoConfig from '../runtime/demo-config'
import { createWireLog } from '../runtime/wire-log'

// Bun does not read the `@/` alias from tsconfig.app.json, so the modules rls-probe.ts imports through it resolve to the real ones.
mock.module('@/runtime/demo-config', () => demoConfig)

const supabaseClient = await import('../runtime/supabase-client')

mock.module('@/runtime/supabase-client', () => supabaseClient)

const { stageForeignRow } = await import('./rls-probe')

const STUB_ENV = { VITE_DEMO_SUPABASE_URL: 'http://stub.invalid', VITE_DEMO_SUPABASE_PUBLISHABLE_KEY: 'stub-key' }
const savedEnv = { ...process.env }
const savedFetch = globalThis.fetch

interface IServer {
  refusesSignIn: boolean
  storedTitle: string | null
}

const serve = ({ refusesSignIn, storedTitle }: IServer): void => {
  const answer = (input: string | URL | Request): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input)

    if (url.includes('/auth/v1/token')) {
      return Promise.resolve(
        refusesSignIn
          ? Response.json({ error: 'invalid_grant' }, { status: 400 })
          : Response.json({ access_token: 'token', refresh_token: 'refresh', expires_in: 3600, user: { id: 'mary' } }),
      )
    }

    if (url.includes('/rest/v1/todos?')) {
      return Promise.resolve(Response.json(storedTitle === null ? [] : [{ title: storedTitle }]))
    }

    return Promise.resolve(new Response(null, { status: 201 }))
  }

  globalThis.fetch = Object.assign(answer, { preconnect: savedFetch.preconnect })
}

beforeAll(() => {
  Object.assign(process.env, STUB_ENV)
})

afterAll(() => {
  for (const name of Object.keys(STUB_ENV)) {
    if (savedEnv[name] === undefined) {
      delete process.env[name]
    } else {
      process.env[name] = savedEnv[name]
    }
  }
  globalThis.fetch = savedFetch
})

describe('stageForeignRow', () => {
  test('answers true when it writes the missing row', async () => {
    serve({ refusesSignIn: false, storedTitle: null })

    expect(await stageForeignRow(createWireLog())).toBe(true)
  })

  test('answers false when the row is already there', async () => {
    serve({ refusesSignIn: false, storedTitle: demoConfig.FOREIGN_ROW_TITLE })

    expect(await stageForeignRow(createWireLog())).toBe(false)
  })

  test('answers false when the seed owner is refused', async () => {
    serve({ refusesSignIn: true, storedTitle: null })

    expect(await stageForeignRow(createWireLog())).toBe(false)
  })
})
