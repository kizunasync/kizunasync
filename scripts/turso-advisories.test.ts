/// <reference types="bun" />
import { expect, test } from 'bun:test'
import { readRepoText, readRootManifest } from './lib/repository'
import { auditConfig, type ILockedCrate } from './lib/turso-advisories'
import { parseWorkflow } from './lib/workflows'

const CANDIDATE = '1.0.0-rc.1'
const POLICY = readRepoText('deny.toml')
const LOCK = (Bun.TOML.parse(readRepoText('Cargo.lock')) as { package: ILockedCrate[] }).package
const NOTICES = ['RUSTSEC-2026-0374', 'RUSTSEC-2026-0543']

interface IAdvisoryPolicy {
  unmaintained: string
  yanked: string
  ignore: { id: string; reason: string }[]
}

function advisories(config: string): IAdvisoryPolicy {
  return (Bun.TOML.parse(config) as { advisories: IAdvisoryPolicy }).advisories
}

test('the checked-in policy grants no exceptions, including for stable and future candidates', () => {
  expect(advisories(POLICY)).toMatchObject({ unmaintained: 'all', yanked: 'deny', ignore: [] })

  for (const version of ['0.3.0-alpha.1', '1.0.0', '1.0.0-rc.2', '1.0.0-rc.10', '1.0.0-rc.1+test', '1.0.1', '']) {
    expect(auditConfig(version, LOCK, POLICY)).toBe(POLICY)
  }
})

test('only the reviewed candidate receives both documented notices', () => {
  const version = readRootManifest().version ?? ''
  const { ignore } = advisories(auditConfig(version, LOCK, POLICY))
  const documented = new Set(readRepoText('docs/operations/ci-cd.md').match(/RUSTSEC-\d{4}-\d{4}/g))

  expect(ignore.map(({ id }) => id).sort()).toEqual(version === CANDIDATE ? NOTICES : [])
  expect(ignore.every(({ reason }) => reason.trim().length > 0)).toBe(true)
  expect([...documented].sort()).toEqual(ignore.map(({ id }) => id).sort())
})

test('a changed source, checksum, version, duplicate, missing crate or new caller closes the exception', () => {
  for (const name of ['chrono', 'turso_core', 'turso_ext', 'basic-toml', 'askama_derive', 'askama', 'uniffi_bindgen', 'uniffi']) {
    const original = LOCK.find((pkg) => pkg.name === name)

    if (!original) {
      throw new Error(`Missing reviewed dependency ${name}`)
    }

    const others = LOCK.filter((pkg) => pkg !== original)
    const extra = { name: 'other', version: '1.0.0', dependencies: [`${name} ${original.version}`] }

    for (const changed of [
      [...others, { ...original, checksum: '0'.repeat(64) }],
      [...others, { ...original, source: 'registry+https://example.invalid' }],
      [...others, { ...original, version: '99.0.0' }],
      [...LOCK, original],
      others,
      [...LOCK, extra],
    ]) {
      expect(() => auditConfig(CANDIDATE, changed, POLICY)).toThrow('Review the maintenance exceptions')
    }
  }
})

test('the callers at the workspace boundary must be local crates at the reviewed version', () => {
  for (const name of ['kizunasync-db', 'kizunasync-ffi', 'kizunasync-bindgen']) {
    for (const change of [{ source: 'git+https://example.invalid' }, { version: '1.0.0' }, { dependencies: [] }]) {
      const changed = LOCK.map((pkg) => pkg.name === name ? { ...pkg, ...change } : pkg)

      expect(() => auditConfig(CANDIDATE, changed, POLICY)).toThrow('Review the maintenance exceptions')
    }
  }
})

test('the required CI audit cannot inherit a Rust skip from another job', () => {
  const job = parseWorkflow('ci.yml').jobs['rust-lint']
  const audit = job?.steps?.find((step) => step.run === 'bun run cargo:deny')

  expect(audit?.env).toMatchObject({ KSYNC_REQUIRE_RUST: '1', KSYNC_SKIP_RUST: '0' })
  expect(audit?.if).toBeUndefined()
})
