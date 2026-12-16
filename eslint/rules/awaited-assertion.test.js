import { RuleTester } from 'eslint'
import rule from './awaited-assertion.js'
import { languageOptions } from './test-support.js'

const ruleTester = new RuleTester({ languageOptions })

const PROMISE_CHAINS = [
  { name: 'rejects', chain: `expect(sync()).rejects.toThrow('offline')`, messageId: 'assertion' },
  { name: 'resolves', chain: `expect(sync()).resolves.toBe(1)`, messageId: 'assertion' },
  { name: '.not', chain: `expect(sync()).rejects.not.toThrow()`, messageId: 'assertion' },
  { name: 'expect.poll', chain: `expect.poll(() => count()).toBe(2)`, messageId: 'assertion' },
  { name: 'toBeVisible', chain: `expect(page.getByRole('list')).toBeVisible()`, messageId: 'assertion' },
  { name: 'toHaveText under .not', chain: `expect(row).not.toHaveText('done')`, messageId: 'assertion' },
  { name: 'toPass', chain: `expect(async () => check()).toPass()`, messageId: 'assertion' },
  { name: 'expect.soft', chain: `expect.soft(row).toContainText('milk')`, messageId: 'assertion' },
  { name: 'fc.assert', chain: `fc.assert(fc.property(fc.integer(), check))`, messageId: 'property' },
]

const CONSUMED = [
  (chain) => `async function run() { await ${chain} }`,
  (chain) => `function run() { return ${chain} }`,
  (chain) => `const run = () => ${chain}`,
  (chain) => `async function run() { await Promise.all([${chain}]) }`,
  (chain) => `function run() { return Promise.all([${chain}]) }`,
]

const DROPPED = [
  (chain) => `async function run() { ${chain} }`,
  (chain) => `async function run() { const pending = ${chain} }`,
  (chain) => `function run() { Promise.all([${chain}]) }`,
]

ruleTester.run('awaited-assertion', rule, {
  valid: [
    // A synchronous matcher answers nothing to await.
    `expect(count()).toBe(2)`,
    `expect(value).not.toEqual(expect.objectContaining({ id: 1 }))`,
    `expect(() => open()).toThrow()`,
    ...PROMISE_CHAINS.flatMap(({ name, chain }) => CONSUMED.map((wrap) => ({ name, code: wrap(chain) }))),
  ],
  invalid: PROMISE_CHAINS.flatMap(({ name, chain, messageId }) => DROPPED.map((wrap) => ({ name, code: wrap(chain), errors: [{ messageId }] }))),
})
