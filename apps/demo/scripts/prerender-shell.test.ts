/// <reference types="bun" />
import { describe, expect, test } from 'bun:test'
import { insertShell } from './prerender-shell'

const ROOT = '<div id="root"></div>'
const SHELL = '<main>first view $& $1</main>'
const PAGES: ReadonlyArray<readonly [before: string, after: string]> = [
  ['', ''],
  ['<!doctype html><body>', '</body>'],
  ['<head><title>Live demo</title></head><body>', '<script type="module" src="/a.js"></script></body>'],
  ['\n  ', '\n  '],
  ['<p>$& $1 $$</p>', '<p>$`</p>'],
  ['<div id="rootling"></div>', '<div id="other"></div>'],
  ['<div></div>', '<div id="root">taken</div>'],
  ['絆 « » ', ' 絆'],
  ['<!-- root -->', '<!-- /root -->'],
  ['a'.repeat(5000), 'b'.repeat(5000)],
]

describe('insertShell', () => {
  test('puts the shell inside the empty root and leaves the rest of the page unchanged', () => {
    for (const [before, after] of PAGES) {
      expect(insertShell(`${before}${ROOT}${after}`, SHELL)).toBe(`${before}<div id="root">${SHELL}</div>${after}`)
    }
  })

  test('refuses a page that does not hold exactly one empty root', () => {
    for (const [before, after] of PAGES) {
      expect(() => insertShell(`${before}${after}`, SHELL)).toThrow('expected one empty #root in index.html, found 0')
      expect(() => insertShell(`${before}${ROOT}${after}${ROOT}`, SHELL)).toThrow(
        'expected one empty #root in index.html, found 2',
      )
    }
  })
})
