import { randomUUID } from 'node:crypto'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

const ALPHA = '0.2.7-turso.2'
const CRATES_IO = 'registry+https://github.com/rust-lang/crates.io-index'

interface ILockedCrate {
  name: string
  version: string
  dependencies?: string[]
  source?: string
  checksum?: string
}

/** Every reverse edge up to the workspace boundary must match the reviewed Cargo.lock. */
const chains: Record<string, [string, string[]]> = {
  chrono: ['0.4.45', ['turso_core', 'turso_ext']],
  turso_core: ['0.8.3', ['kizunasync-db', 'turso', 'turso_sdk_kit', 'turso_sync_engine', 'turso_sync_sdk_kit']],
  turso_ext: ['0.8.3', ['turso_core', 'turso_sdk_kit']],
  turso_sdk_kit: ['0.8.3', ['turso', 'turso_sync_sdk_kit']],
  turso_sync_engine: ['0.8.3', ['turso_sync_sdk_kit']],
  turso_sync_sdk_kit: ['0.8.3', ['turso']],
  turso: ['0.8.3', ['kizunasync-db']],
  'basic-toml': ['0.1.10', ['askama_derive']],
  askama_derive: ['0.14.0', ['askama']],
  askama: ['0.14.0', ['uniffi_bindgen']],
  uniffi_bindgen: ['0.31.2', ['uniffi']],
  uniffi: ['0.31.2', ['kizunasync-bindgen', 'kizunasync-ffi']],
}

const checksums = new Map([
  ['chrono', '1aa79e62e7697b8e29b513a68abacf485adcd1fe8284a4316c5ae868e6633327'],
  ['basic-toml', 'ba62675e8242a4c4e806d12f11d136e626e6c8361d6b829310732241652a178a'],
])

function matchesSource(pkg: ILockedCrate): boolean {
  if (pkg.name === 'turso_core') return pkg.source === undefined

  const checksum = checksums.get(pkg.name)

  return pkg.source === CRATES_IO && (checksum === undefined || pkg.checksum === checksum)
}

export function auditConfig(version: string, packages: ILockedCrate[], policy: string): string {
  if (version !== ALPHA) return policy

  for (const [name, [expected, parents]] of Object.entries(chains)) {
    const matches = packages.filter(pkg => pkg.name === name)
    const pkg = matches[0]
    const users = packages
      .filter(p => p.dependencies?.some(dep => dep.split(' ')[0] === name))
      .map(p => p.name)
      .sort()

    if (matches.length !== 1 || pkg?.version !== expected || !matchesSource(pkg) || users.join(',') !== parents.join(',')) {
      throw new Error(`Review the Turso maintenance exceptions after the dependency change to ${name}`)
    }
  }

  return policy.replace(/^ignore = \[\]$/m, `ignore = [
  { id = "RUSTSEC-2026-0543", reason = "Turso 0.8.3 requires chrono 0.4.45" },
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
