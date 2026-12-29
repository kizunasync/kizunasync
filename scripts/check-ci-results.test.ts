/// <reference types="bun" />
import { expect, test } from 'bun:test'
import { incompleteChecks, requiredChecks, type IJobResult } from './check-ci-results'
import { parseWorkflow } from './lib/workflows'

const CI = parseWorkflow('ci.yml').jobs
const FLAGS = ['rust', 'pack', 'db', 'browser', 'engine', 'expo']
const flags = (active: string[]): Record<string, string> =>
  Object.fromEntries(FLAGS.map((key) => [key, String(active.includes(key))]))

const selected = (active: string[]) => requiredChecks({ full: false, release: false, recovery: false, changes: flags(active) })
const full = requiredChecks({ full: true, release: false, recovery: false, changes: flags(FLAGS) })
const successful = (name: string): IJobResult => ({ name, status: 'completed', conclusion: 'success' })

test('the final job sees every selector and waits for every job, including the dynamic database matrix', () => {
  expect(CI.ok?.if).toBe('always()')
  expect(CI.ok?.needs).toEqual(Object.keys(CI).filter((name) => name !== 'ok'))
  expect(Object.keys(CI.changes?.outputs ?? {})).toEqual(FLAGS)
  expect(CI.db?.strategy?.matrix?.postgres).toBe("${{ fromJSON(inputs.full && '[17, 15]' || '[17]') }}")
  expect(full).toHaveLength(32)
  expect(new Set(full).size).toBe(full.length)
  expect(full.filter((name) => name.startsWith('db '))).toEqual(['db (17)', 'db (15)'])
})

test('a lost runner blocks the PR even when GitHub reports a successful aggregate check', () => {
  const required = selected(FLAGS)
  const lost = { ...successful('apple-expo'), conclusion: 'cancelled' }
  const jobs = required.map((name) => name === 'apple-expo' ? lost : successful(name))

  expect(required).toHaveLength(18)
  expect(incompleteChecks(required, [...jobs, successful('ok')])).toEqual(['apple-expo ended with cancelled'])
  expect(incompleteChecks(required, required.map(successful))).toEqual([])
})

test('path filters can omit unselected work but a missing selector fails closed', () => {
  const base = ['changes', 'js-engine', 'js']

  expect(selected([])).toEqual(base)
  expect(selected(['db'])).toEqual([...base, 'db (17)'])
  expect(selected(['expo'])).toContain('apple-expo')
  expect(selected(['expo']).filter((name) => name.startsWith('android-engine ('))).toHaveLength(3)
  expect(selected(['engine'])).not.toContain('apple-expo')
  expect(() => requiredChecks({ full: false, release: false, recovery: false, changes: {} })).toThrow(/selector/)
})

test('the database job cannot silently omit the CLI or the scale tests in a full run', () => {
  const selection = { full: true, release: false, recovery: false }
  const { pack, ...others } = flags(FLAGS)

  expect(pack).toBe('true')
  expect(() => requiredChecks({ ...selection, changes: others })).toThrow(/pack/)
  expect(() => requiredChecks({ ...selection, changes: { ...others, pack: 'false' } })).toThrow(/pack/)
  expect(() => selected(['pack'])).toThrow(/database/)
})

test('every selected matrix result must be present once and successful, also in a reusable workflow', () => {
  const release = requiredChecks({ full: true, release: true, recovery: false, changes: flags(FLAGS) })

  expect(release).toEqual(full.map((name) => 'ci / ' + name))

  for (const required of [full, release]) {
    const results = required.map(successful)

    expect(incompleteChecks(required, results)).toEqual([])

    for (const job of results) {
      const rest = results.filter((entry) => entry !== job)

      expect(incompleteChecks(required, rest)).toHaveLength(1)
      expect(incompleteChecks(required, [...results, job])).toHaveLength(1)

      for (const conclusion of [null, 'cancelled', 'failure', 'skipped', 'neutral', 'timed_out']) {
        expect(incompleteChecks(required, [...rest, { ...job, conclusion }])).toHaveLength(1)
      }

      expect(incompleteChecks(required, [...rest, { ...job, status: 'in_progress' }])).toHaveLength(1)
    }
  }
})
