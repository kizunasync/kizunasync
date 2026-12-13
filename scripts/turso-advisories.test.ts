import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from 'bun:test'
import { auditConfig } from './lib/turso-advisories'

const read = (file: string): string => readFileSync(resolve(import.meta.dir, '..', file), 'utf8')
const policy = read('deny.toml')
const alpha = '0.2.7-turso.2'
const lock = Bun.TOML.parse(read('Cargo.lock')) as { package: Parameters<typeof auditConfig>[1] }

test('only the two maintenance IDs change the policy for the reviewed alpha', () => {
  const parsed = (config: string): { advisories: { ignore: { id: string }[] } } =>
    Bun.TOML.parse(config) as { advisories: { ignore: { id: string }[] } }
  const config = parsed(auditConfig(alpha, lock.package, policy))

  expect(config.advisories.ignore.map(entry => entry.id).sort()).toEqual(['RUSTSEC-2026-0374', 'RUSTSEC-2026-0543'])
  config.advisories.ignore = []
  expect(config).toEqual(parsed(policy))
  expect(auditConfig('0.2.7', lock.package, policy)).toBe(policy)
  expect(auditConfig('0.2.7-turso.3', lock.package, policy)).toBe(policy)
})

test('a different checksum, version, duplicate or new caller stops the audit', () => {
  for (const change of [{ name: 'chrono', checksum: 'changed' }, { name: 'askama', version: '0.15.0' }]) {
    const changed = lock.package.map(pkg => pkg.name === change.name ? { ...pkg, ...change } : pkg)

    expect(() => auditConfig(alpha, changed, policy)).toThrow(change.name)
  }
  const added = { name: 'other', version: '1', dependencies: ['basic-toml'] }

  expect(() => auditConfig(alpha, [...lock.package, added], policy)).toThrow('basic-toml')
  expect(() => auditConfig(alpha, [...lock.package, { name: 'chrono', version: '0.5.0' }], policy)).toThrow('chrono')
})
