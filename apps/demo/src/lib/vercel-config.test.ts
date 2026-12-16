/// <reference types="bun" />
import { describe, expect, test } from 'bun:test'
import config from '../../public/vercel.json'

const rewrite = new RegExp(`^${config.rewrites[0]!.source}$`)

describe('vercel.json', () => {
  test('answers a page path with index.html and leaves a missing asset to answer 404', () => {
    for (const path of ['/', '/pane', '/assetsx']) {
      expect(rewrite.test(path)).toBe(true)
    }
    expect(rewrite.test('/assets/none.js')).toBe(false)
  })

  test('caches the files under assets for good', () => {
    const rule = config.headers.find((header) => header.source === '/assets/(.*)')

    expect(rule?.headers).toEqual([{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }])
  })
})
