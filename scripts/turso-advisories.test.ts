import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from 'bun:test'
import { auditArgs, auditConfig } from './lib/turso-advisories'

const root = resolve(import.meta.dir, '..')
const read = (file: string): string => readFileSync(resolve(root, file), 'utf8')
const policy = read('deny.toml')
const alpha = '0.2.7-turso.2'
const source = 'registry+https://github.com/rust-lang/crates.io-index'

/** Only the edges into the reviewed crates from v0.2.7-turso.2. The live lockfile moves on with every release. */
const pilot: Parameters<typeof auditConfig>[1] = [
  { name: 'askama', version: '0.14.0', source, dependencies: ['askama_derive'] },
  { name: 'askama_derive', version: '0.14.0', source, dependencies: ['basic-toml'] },
  { name: 'basic-toml', version: '0.1.10', source, checksum: 'ba62675e8242a4c4e806d12f11d136e626e6c8361d6b829310732241652a178a' },
  { name: 'chrono', version: '0.4.45', source, checksum: '1aa79e62e7697b8e29b513a68abacf485adcd1fe8284a4316c5ae868e6633327' },
  { name: 'kizunasync-bindgen', version: alpha, dependencies: ['uniffi'] },
  { name: 'kizunasync-db', version: alpha, dependencies: ['turso', 'turso_core'] },
  { name: 'kizunasync-ffi', version: alpha, dependencies: ['uniffi'] },
  { name: 'turso', version: '0.8.3', source, dependencies: ['turso_core', 'turso_sdk_kit', 'turso_sync_sdk_kit'] },
  { name: 'turso_core', version: '0.8.3', dependencies: ['chrono', 'turso_ext'] },
  { name: 'turso_ext', version: '0.8.3', source, dependencies: ['chrono'] },
  { name: 'turso_sdk_kit', version: '0.8.3', source, dependencies: ['turso_core', 'turso_ext'] },
  { name: 'turso_sync_engine', version: '0.8.3', source, dependencies: ['turso_core'] },
  { name: 'turso_sync_sdk_kit', version: '0.8.3', source, dependencies: ['turso_core', 'turso_sdk_kit', 'turso_sync_engine'] },
  { name: 'uniffi', version: '0.31.2', source, dependencies: ['uniffi_bindgen'] },
  { name: 'uniffi_bindgen', version: '0.31.2', source, dependencies: ['askama'] },
]

test('the mainline workspace runs the locked audit without an exception file', () => {
  const lock = Bun.TOML.parse(read('Cargo.lock')) as { package: Parameters<typeof auditConfig>[1] }

  expect(auditArgs(root)).toEqual(['--locked', 'check'])
  expect(auditConfig('0.3.0-alpha.1', lock.package, policy)).toBe(policy)
  expect(() => auditConfig(alpha, lock.package, policy)).toThrow('Review the Turso maintenance exceptions')
})

test('only the two maintenance IDs change the policy for the reviewed alpha', () => {
  const parsed = (config: string): { advisories: { ignore: { id: string }[] } } =>
    Bun.TOML.parse(config) as { advisories: { ignore: { id: string }[] } }
  const config = parsed(auditConfig(alpha, pilot, policy))

  expect(config.advisories.ignore.map(entry => entry.id).sort()).toEqual(['RUSTSEC-2026-0374', 'RUSTSEC-2026-0543'])
  config.advisories.ignore = []
  expect(config).toEqual(parsed(policy))
  expect(auditConfig('0.2.7', pilot, policy)).toBe(policy)
  expect(auditConfig('0.2.7-turso.3', pilot, policy)).toBe(policy)
  expect(auditConfig('0.3.0-alpha.1', pilot, policy)).toBe(policy)
})

test('a different checksum, version, duplicate or new caller stops the audit', () => {
  for (const change of [{ name: 'chrono', checksum: 'changed' }, { name: 'askama', version: '0.15.0' }]) {
    const changed = pilot.map(pkg => pkg.name === change.name ? { ...pkg, ...change } : pkg)

    expect(() => auditConfig(alpha, changed, policy)).toThrow(change.name)
  }
  const added = { name: 'other', version: '1', dependencies: ['basic-toml'] }

  expect(() => auditConfig(alpha, [...pilot, added], policy)).toThrow('basic-toml')
  expect(() => auditConfig(alpha, [...pilot, { name: 'chrono', version: '0.5.0' }], policy)).toThrow('chrono')
})
