import { describe, expect, test } from 'bun:test'
import { NextRequest } from 'next/server'
import * as proxyModule from './proxy'

function answer(host: string, path = '/'): number {
  return proxyModule.proxy(new NextRequest(`http://127.0.0.1:3001${path}`, { headers: { host } })).status
}

describe('proxy', () => {
  test('refuses a foreign host on every path', () => {
    expect(answer('evil.example:3001')).toBe(403)
    expect(answer('evil.example:3001', '/_next/static/chunks/main.js')).toBe(403)
    expect(Object.keys(proxyModule)).toEqual(['proxy'])
  })

  test('lets both local names through', () => {
    expect(answer('127.0.0.1:3001')).toBe(200)
    expect(answer('localhost:3001')).toBe(200)
  })

  test('refuses a local name on another port', () => {
    expect(answer('localhost:3000')).toBe(403)
    expect(answer('127.0.0.1')).toBe(403)
  })
})
