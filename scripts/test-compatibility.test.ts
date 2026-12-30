import { describe, expect, test } from 'bun:test'
import { hasCurrentStorageFormat, pickReleases, shouldReapply } from './test-compatibility'

/** Publication times in the order the versions are listed. */
const publishInOrder = (versions: string[]): Record<string, string> => Object.fromEntries(versions.map((version, index) => [version, new Date(Date.UTC(2000, 0, index + 1)).toISOString()]))

describe('pickReleases', () => {
  const cases: Array<{ name: string; published: string[]; chosen: string[] }> = [
    { name: 'keeps every release when there are five or fewer', published: ['0.1.0-alpha.1', '0.1.0', '0.2.0-rc.1'], chosen: ['0.1.0-alpha.1', '0.1.0', '0.2.0-rc.1'] },
    { name: 'keeps the five newest by publication time', published: ['0.1.0-a.1', '0.1.0-a.2', '0.1.0-a.3', '0.1.0-a.4', '0.1.0-a.5', '0.1.0-a.6'], chosen: ['0.1.0-a.2', '0.1.0-a.3', '0.1.0-a.4', '0.1.0-a.5', '0.1.0-a.6'] },
    { name: 'adds the first stable release of every major', published: ['0.9.0', '0.9.1', '1.0.0-rc.1', '1.0.0', '1.0.1', '2.0.0', '2.1.0', '2.2.0', '2.3.0', '2.4.0', '2.5.0'], chosen: ['0.9.0', '1.0.0', '2.0.0', '2.1.0', '2.2.0', '2.3.0', '2.4.0', '2.5.0'] },
    { name: 'takes no prerelease as the first stable one of its major', published: ['1.0.0-rc.1', '1.0.0', '2.0.0-a.1', '2.0.0-a.2', '2.0.0-a.3', '2.0.0-a.4', '2.0.0-a.5'], chosen: ['1.0.0', '2.0.0-a.1', '2.0.0-a.2', '2.0.0-a.3', '2.0.0-a.4', '2.0.0-a.5'] },
  ]

  for (const { name, published, chosen } of cases) {
    test(name, () => {
      expect(pickReleases([...published].reverse(), publishInOrder(published))).toEqual(chosen)
    })
  }
})

describe('shouldReapply', () => {
  test.each([
    ['1.2.3', '1.2.3', true],
    ['1.2.3-rc.1', '1.2.3-rc.1', true],
    ['1.2.3', '1.2.4', false],
    ['1.2.3-rc.1', '1.2.3', false],
  ])('a project installed by %s and a build at %s re-apply the pack: %p', (release, build, isReapplied) => {
    expect(shouldReapply(release, build)).toBe(isReapplied)
  })
})

describe('hasCurrentStorageFormat', () => {
  test.each([
    ['0.2.6-alpha.3', false],
    ['0.2.7-turso.2', true],
    ['0.2.7', true],
    ['0.10.0', true],
    ['1.0.0', true],
  ])('a browser database of %s is opened in place: %p', (version, isInPlace) => {
    expect(hasCurrentStorageFormat(version)).toBe(isInPlace)
  })
})
