import { randomUUID } from 'node:crypto'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

const reviewed = new Map([
  ['0.2.7-turso.2', { turso: '0.8.3', chrono: '0.4.45', checksum: '1aa79e62e7697b8e29b513a68abacf485adcd1fe8284a4316c5ae868e6633327' }],
  ['0.3.0-alpha.1', { turso: '0.8.4', chrono: '0.4.46', checksum: '5431821880927e54cba8ee9780c01a498b96e7ae3e8fc9916bdd85c073c1e8cb' }],
])
const BASIC_TOML_CHECKSUM = 'ba62675e8242a4c4e806d12f11d136e626e6c8361d6b829310732241652a178a'
const CRATES_IO = 'registry+https://github.com/rust-lang/crates.io-index'

interface ILockedCrate {
  name: string
  version: string
  dependencies?: string[]
  source?: string
  checksum?: string
}

function matchesSource(pkg: ILockedCrate, chronoChecksum: string): boolean {
  if (pkg.name === 'turso_core') return pkg.source === undefined

  if (pkg.source !== CRATES_IO) return false

  if (pkg.name === 'chrono') return pkg.checksum === chronoChecksum

  if (pkg.name === 'basic-toml') return pkg.checksum === BASIC_TOML_CHECKSUM

  return true
}

export function auditConfig(version: string, packages: ILockedCrate[], policy: string): string {
  const release = reviewed.get(version)

  if (!release) return policy

  const { turso, chrono, checksum } = release

  // Check every reverse edge up to the workspace boundary.
  const chains: Record<string, [string, string[]]> = {
    chrono: [chrono, ['turso_core', 'turso_ext']],
    turso_core: [turso, ['kizunasync-db', 'turso', 'turso_sdk_kit', 'turso_sync_engine', 'turso_sync_sdk_kit']],
    turso_ext: [turso, ['turso_core', 'turso_sdk_kit']],
    turso_sdk_kit: [turso, ['turso', 'turso_sync_sdk_kit']],
    turso_sync_engine: [turso, ['turso_sync_sdk_kit']],
    turso_sync_sdk_kit: [turso, ['turso']],
    turso: [turso, ['kizunasync-db']],
    'basic-toml': ['0.1.10', ['askama_derive']],
    askama_derive: ['0.14.0', ['askama']],
    askama: ['0.14.0', ['uniffi_bindgen']],
    uniffi_bindgen: ['0.31.2', ['uniffi']],
    uniffi: ['0.31.2', ['kizunasync-bindgen', 'kizunasync-ffi']],
  }

  for (const [name, [expected, parents]] of Object.entries(chains)) {
    const matches = packages.filter(pkg => pkg.name === name)
    const pkg = matches[0]
    const users = packages
      .filter(p => p.dependencies?.some(dep => dep.split(' ')[0] === name))
      .map(p => p.name)
      .sort()

    if (matches.length !== 1 || pkg?.version !== expected || !matchesSource(pkg, checksum) || users.join(',') !== parents.join(',')) {
      throw new Error(`Review the Turso maintenance exceptions after the dependency change to ${name}`)
    }
  }

  return policy.replace(/^ignore = \[\]$/m, `ignore = [
  { id = "RUSTSEC-2026-0543", reason = "Turso ${turso} requires chrono ${chrono}" },
  { id = "RUSTSEC-2026-0374", reason = "UniFFI 0.31.2 binding generation requires basic-toml 0.1.10 via Askama" },
]`)
}

export function auditArgs(root: string): string[] {
  const read = (file: string): string => readFileSync(resolve(root, file), 'utf8')
  const manifest = Bun.TOML.parse(read('Cargo.toml')) as { workspace: { package: { version: string } } }
  const lock = Bun.TOML.parse(read('Cargo.lock')) as { package: ILockedCrate[] }
  const policy = read('deny.toml')
  const config = auditConfig(manifest.workspace.package.version, lock.package, policy)

  if (config === policy) return ['--locked', 'check']

  const path = resolve(tmpdir(), `kizunasync-deny-${randomUUID()}.toml`)

  writeFileSync(path, config, { flag: 'wx', mode: 0o600 })
  process.on('exit', () => unlinkSync(path))

  return ['--locked', '--config', path, 'check']
}
