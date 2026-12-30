import { randomUUID } from 'node:crypto'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

const CANDIDATE = '1.0.0-rc.1'
const REGISTRY = 'registry+https://github.com/rust-lang/crates.io-index'

export interface ILockedCrate {
  name: string
  version: string
  dependencies?: string[]
  source?: string
  checksum?: string
}

/** Every reverse edge from the two notices to the first workspace crate. */
const REVIEWED: Record<string, [version: string, checksum: string, callers: string[]]> = {
  chrono: ['0.4.46', '5431821880927e54cba8ee9780c01a498b96e7ae3e8fc9916bdd85c073c1e8cb', ['turso_core', 'turso_ext']],
  turso_core: ['0.8.4', '3786ce9ed03037eb79100e9927779b6dd004c26193ea4a6e075845f95a68191f', ['kizunasync-db']],
  turso_ext: ['0.8.4', '8f2365cdf9792e6587fb2a555374a5690dd2f0cd0b3dca63352002722917978e', ['turso_core']],
  'basic-toml': ['0.1.10', 'ba62675e8242a4c4e806d12f11d136e626e6c8361d6b829310732241652a178a', ['askama_derive']],
  askama_derive: ['0.14.0', '129397200fe83088e8a68407a8e2b1f826cf0086b21ccdb866a722c8bcd3a94f', ['askama']],
  askama: ['0.14.0', 'f75363874b771be265f4ffe307ca705ef6f3baa19011c149da8674a87f1b75c4', ['uniffi_bindgen']],
  uniffi_bindgen: ['0.31.2', 'c4a0c9b375d32e1365cdb2bdd7cb495eecf6fac851ddbad077412b4ee1888514', ['uniffi']],
  uniffi: ['0.31.2', '46eefd5468602930da46b1f49d3448c6dfc2e81295f93120f23f8174fd70267f', ['kizunasync-bindgen', 'kizunasync-ffi']],
}

export function auditConfig(version: string, packages: ILockedCrate[], policy: string): string {
  if (version !== CANDIDATE) {
    return policy
  }

  for (const [name, [expected, checksum, callers]] of Object.entries(REVIEWED)) {
    const matches = packages.filter((pkg) => pkg.name === name)
    const pkg = matches[0]
    const users = packages.filter((p) => p.dependencies?.some((dep) => dep.split(' ')[0] === name))
    const local = users.filter((p) => p.name.startsWith('kizunasync-'))

    if (matches.length !== 1 || pkg?.version !== expected || pkg.source !== REGISTRY || pkg.checksum !== checksum
      || users.map((p) => p.name).sort().join(',') !== callers.join(',')
      || local.some((p) => p.version !== CANDIDATE || p.source !== undefined || p.checksum !== undefined)) {
      throw new Error(`Review the maintenance exceptions after the dependency change to ${name}`)
    }
  }

  return policy.replace(/^ignore = \[\]$/m, `ignore = [
  { id = "RUSTSEC-2026-0543", reason = "Turso 0.8.4 requires chrono 0.4.46" },
  { id = "RUSTSEC-2026-0374", reason = "UniFFI 0.31.2 requires basic-toml 0.1.10 through Askama" },
]`)
}

export function auditArgs(root: string): string[] {
  const read = (file: string): string => readFileSync(resolve(root, file), 'utf8')
  const manifest = Bun.TOML.parse(read('Cargo.toml')) as { workspace: { package: { version: string } } }
  const { version } = manifest.workspace.package
  const npm = JSON.parse(read('package.json')) as { version: string }

  if (version !== npm.version) {
    throw new Error('Cargo.toml and package.json must name the same release')
  }

  const lock = Bun.TOML.parse(read('Cargo.lock')) as { package: ILockedCrate[] }
  const policy = read('deny.toml')
  const config = auditConfig(version, lock.package, policy)

  if (config === policy) {
    return ['--locked', 'check']
  }

  const path = resolve(tmpdir(), `kizunasync-deny-${randomUUID()}.toml`)

  writeFileSync(path, config, { flag: 'wx', mode: 0o600 })
  process.on('exit', () => unlinkSync(path))

  return ['--locked', '--config', path, 'check']
}
