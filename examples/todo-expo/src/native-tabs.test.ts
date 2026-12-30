/// <reference types="bun" />
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

test('Expo Router can load the SDK version of expo-symbols for Android tab icons', () => {
  const app = createRequire(import.meta.url)
  const layout = readFileSync(new URL('../app/(tabs)/_layout.tsx', import.meta.url), 'utf8')
  const router = createRequire(app.resolve('expo-router/package.json'))

  expect(layout).toMatch(/<NativeTabs\.Trigger\.Icon\b[^>]*\bmd=/)
  expect(app('../package.json').dependencies['expo-symbols']).toBe(app('expo/bundledNativeModules.json')['expo-symbols'])
  expect(router.resolve('expo-symbols')).toBe(app.resolve('expo-symbols'))
})
