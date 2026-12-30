/// <reference types="bun" />
import { describe, expect, mock, test } from 'bun:test'
import { createKizunaSync, defineConfig, EEngineErrorCode, TEngineError, type IKizunaSync } from '@kizunasync/core'
import type { IKizunaExpoModule } from './native-module.types'

let paths = 0
let nativeLoads = 0
const path = '/tmp/expo/todos.db'
let lookUpModule = (): IKizunaExpoModule | null => native
let netInfoSubscriptions = 0
let appStateSubscriptions = 0
const native: IKizunaExpoModule = {
  newEngineId: () => crypto.randomUUID(),
  databasePath: () => {
    paths += 1

    return path
  },
  createEngine: async () => undefined,
  call: () => '{"ok":true,"value":null}',
  callAsync: async () => '{"ok":true,"value":null}',
  closeEngine: async () => undefined,
  addListener: () => ({ remove: () => undefined }),
}

mock.module('./native-module', () => ({ getNativeModule: () => { nativeLoads += 1;

 return lookUpModule() } }))
mock.module('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: {
    currentState: 'active',
    addEventListener: () => { appStateSubscriptions += 1;

 return { remove: () => undefined } },
  },
}))
mock.module('@react-native-community/netinfo', () => ({ default: {
  addEventListener: () => { netInfoSubscriptions += 1;

 return () => undefined },
  fetch: async () => ({ isConnected: true, isInternetReachable: true }),
} }))
mock.module('@kizunasync/web', () => ({ createWebWorkerDriver: () => { throw new Error('unexpected browser driver') } }))
const { openExpoDriver } = await import('./expo-driver')

const remote = {
  pull: () => Promise.reject(new Error('failed open must not use the remote')),
  push: () => Promise.reject(new Error('failed open must not use the remote')),
}
const config = defineConfig({ tables: { todos: { sync: 'read-write' } } })

describe('Expo Modules API 2.0 store locator', () => {
  test('builds synchronously, resolves the legacy path lazily, and caches it', () => {
    paths = 0
    nativeLoads = 0
    const driver = openExpoDriver('todos.db')

    expect(driver).not.toBeInstanceOf(Promise)
    expect(nativeLoads).toBe(0)
    expect(paths).toBe(0)
    expect(driver.databasePath).toBe('/tmp/expo/todos.db')
    expect(driver.databasePath).toBe('/tmp/expo/todos.db')
    expect(paths).toBe(1)
  })

  test('carries lazy native connectivity and foreground subscriptions', () => {
    netInfoSubscriptions = 0
    appStateSubscriptions = 0
    const driver = openExpoDriver('todos.db')

    expect(netInfoSubscriptions + appStateSubscriptions).toBe(0)
    const stopNetwork = driver.platformPorts?.connectivity?.subscribe(() => {})
    const stopForeground = driver.platformPorts?.foreground?.subscribe(() => {})

    expect(netInfoSubscriptions).toBe(1)
    expect(appStateSubscriptions).toBe(1)
    stopNetwork?.()
    stopForeground?.()
  })

  test('loads the Expo module and reports a missing native rebuild clearly', () => {
    expect(openExpoDriver('todos.db').loadNativeEngine?.()?.ok).toBe(true)
    lookUpModule = () => null

    try {
      expect(openExpoDriver('todos.db').loadNativeEngine?.()).toMatchObject({ ok: false, message: expect.stringContaining('Rebuild the native app with Expo SDK 58') })
    } finally { lookUpModule = () => native }
  })

  test('every call answers ENGINE_UNAVAILABLE for every way the native module can be missing or broken', async () => {
    const broken = (part: string) => (): never => {
      throw new Error(`${part} failed`)
    }
    const faults: Record<string, () => IKizunaExpoModule | null> = {
      'module null': () => null,
      'module lookup throws': broken('the module lookup'),
      'databasePath throws': () => ({ ...native, databasePath: broken('databasePath') }),
      'databasePath is empty': () => ({ ...native, databasePath: () => '' }),
      'newEngineId throws': () => ({ ...native, newEngineId: broken('newEngineId') }),
      'addListener throws': () => ({ ...native, addListener: broken('addListener') }),
    }
    const calls: Record<string, (client: IKizunaSync) => PromiseLike<unknown>> = {
      sync: (client) => client.sync(),
      getOutboxDepth: (client) => client.getOutboxDepth(),
      select: (client) => client.from('todos').select(),
      insert: (client) => client.from('todos').insert({ id: 'todo-a' }),
      rejections: (client) => client.rejections(),
      pullOnce: (client) => client.pullOnce(),
      pushOnce: (client) => client.pushOnce(),
      reset: (client) => client.reset(),
    }
    // The failure a call rejects with, or the one its result carries.
    const failureOfCall = (pending: PromiseLike<unknown>): PromiseLike<unknown> =>
      pending.then(
        (answered) => (answered as { error?: unknown } | null | undefined)?.error,
        (rejected: unknown) => rejected,
      )

    for (const [fault, lookUp] of Object.entries(faults)) {
      for (const [name, call] of Object.entries(calls)) {
        lookUpModule = lookUp
        const client = createKizunaSync(openExpoDriver('todos.db'), remote, config, { inspector: false, nativeHttpRemote: { url: 'https://abc.supabase.co', publishableKey: 'pub-key' } })

        try {
          // The second call shows the failure outlives the open that hit it.
          for (const operation of [call, calls.getOutboxDepth!]) {
            const failure = await failureOfCall(operation(client))
            const code = failure instanceof TEngineError ? failure.code : String(failure)

            expect({ fault, name, code }).toEqual({ fault, name, code: EEngineErrorCode.ENGINE_UNAVAILABLE })

            if (fault === 'module null') {
              expect((failure as TEngineError).message).toContain('Rebuild the native app with Expo SDK 58')
            }
          }
        } finally {
          client.dispose()
          lookUpModule = () => native
        }
      }
    }
  })
})
