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

const mainline = '0.3.0-alpha.1'
const lock = Bun.TOML.parse(read('Cargo.lock')) as { package: Parameters<typeof auditConfig>[1] }
const manifest = Bun.TOML.parse(read('Cargo.toml')) as { workspace: { package: { version: string } } }

test('the locked audit loads the policy for the workspace version', () => {
  const version = manifest.workspace.package.version
  const args = auditArgs(root)

  if (version === mainline || version === alpha) {
    expect(args).toEqual(['--locked', '--config', expect.any(String), 'check'])
    expect(readFileSync(args[2]!, 'utf8')).toBe(auditConfig(version, lock.package, policy))
  } else {
    expect(args).toEqual(['--locked', 'check'])
  }
})

test('the pilot and mainline dependency graphs cannot be interchanged', () => {
  expect(() => auditConfig(mainline, pilot, policy)).toThrow('chrono')

  if (manifest.workspace.package.version === mainline) {
    expect(() => auditConfig(alpha, lock.package, policy)).toThrow('chrono')
  }
})

test('unreviewed releases use the strict policy', () => {
  for (const version of ['0.2.7', '0.2.7-turso.3', '0.3.0-alpha.2', '0.3.0']) {
    expect(auditConfig(version, lock.package, policy)).toBe(policy)
  }
})

const reviewed: [string, typeof pilot][] = [[alpha, pilot]]

if (manifest.workspace.package.version === mainline) reviewed.push([mainline, lock.package])

for (const [version, packages] of reviewed) {
  test(version + ' changes only the two maintenance IDs', () => {
    const parsed = (config: string): { advisories: { ignore: { id: string }[] } } =>
      Bun.TOML.parse(config) as { advisories: { ignore: { id: string }[] } }
    const config = parsed(auditConfig(version, packages, policy))

    expect(config.advisories.ignore.map(entry => entry.id).sort()).toEqual(['RUSTSEC-2026-0374', 'RUSTSEC-2026-0543'])
    config.advisories.ignore = []
    expect(config).toEqual(parsed(policy))
  })

  test(version + ' rejects a different checksum, source, version, duplicate or caller', () => {
    for (const change of [
      { name: 'chrono', checksum: 'changed' },
      { name: 'basic-toml', checksum: 'changed' },
      { name: 'turso_ext', source: 'other' },
      { name: 'askama', version: '0.15.0' },
    ]) {
      const changed = packages.map(pkg => pkg.name === change.name ? { ...pkg, ...change } : pkg)

      expect(() => auditConfig(version, changed, policy)).toThrow(change.name)
    }
    for (const name of ['chrono', 'basic-toml', 'turso', 'uniffi']) {
      const added = { name: 'other', version: '1', dependencies: [name] }

      expect(() => auditConfig(version, [...packages, added], policy)).toThrow(name)
    }
    expect(() => auditConfig(version, [...packages, { name: 'chrono', version: '0.5.0' }], policy)).toThrow('chrono')
  })
}
