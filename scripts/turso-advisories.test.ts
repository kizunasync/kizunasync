/// <reference types="bun" />
import { expect, test } from 'bun:test'
import { readRepoText } from './lib/repository'

interface IAdvisoryPolicy {
  unmaintained?: string
  yanked?: string
  ignore?: { id?: string; reason?: string }[]
}

const ADVISORY_ID = /RUSTSEC-\d{4}-\d{4}/g

test('the audit ignores only the advisories the CI page documents, each with a reason', () => {
  const { advisories } = Bun.TOML.parse(readRepoText('deny.toml')) as { advisories: IAdvisoryPolicy }
  const documented = new Set(readRepoText('docs/operations/ci-cd.md').match(ADVISORY_ID))
  const ignored = advisories.ignore ?? []

  expect({ unmaintained: advisories.unmaintained, yanked: advisories.yanked }).toEqual({ unmaintained: 'all', yanked: 'deny' })
  expect(ignored.filter((entry) => entry.id?.match(ADVISORY_ID)?.[0] !== entry.id || !entry.reason?.trim())).toEqual([])
  expect(ignored.map((entry) => entry.id).sort()).toEqual([...documented].sort())
})
