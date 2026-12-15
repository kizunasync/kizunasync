import assert from 'node:assert/strict'
import { posix } from 'node:path'
import { describe, test } from 'node:test'
import { DOCS } from './docs-registry'
import { listTrackedFiles, readRepoFile } from './repo-files'
import { createRouteResolver } from './site-routes'

const SITE_SOURCE = /^apps\/website\/(?:app|components|lib)\/(?!.*\.test\.).*\.tsx?$/
const HREF_LITERAL = /\bhref\s*[=:]\s*\{?\s*(['"`])(\/(?:(?!\1).)*)\1/g

/** Template expressions that iterate the docs registry, so each stands for every registered slug. */
const REGISTRY_SLUGS = new Set(['doc.slug', 'entry.slug', 'item.slug', 'prev.slug', 'next.slug'])

/** Every address a literal stands for, or null when an expression in it names no constant. */
function expandTemplate(literal: string, constants: Map<string, string>): string[] | null {
  const expression = /\$\{([^}]*)\}/.exec(literal)

  if (expression === null) {
    return [literal]
  }
  const name = expression[1] ?? ''
  const constant = constants.get(name)
  const values = REGISTRY_SLUGS.has(name) ? DOCS.map((doc) => doc.slug) : constant === undefined ? null : [constant]

  if (values === null) {
    return null
  }
  const expanded = values.map((value) => expandTemplate(literal.replace(expression[0], value), constants))

  return expanded.some((entry) => entry === null) ? null : expanded.flatMap((entry) => entry ?? [])
}

function listRedirectSources(): RegExp[] {
  const config = readRepoFile('apps/website/next.config.ts')
  const redirects = config.split('async redirects()')[1]?.split('async headers()')[0] ?? ''

  return [...redirects.matchAll(/source: '([^']+)'/g)].map((match) => new RegExp(`^${(match[1] ?? '').replace(/:\w+(?:\(([^)]*)\))?/g, (_parameter, pattern: string | undefined) => pattern ?? '[^/]+')}$`))
}

describe('internal site links', () => {
  test('every internal link in the site sources resolves to a served route and an existing anchor', () => {
    const files = listTrackedFiles().filter((file) => SITE_SOURCE.test(file))
    const constants = new Map(files.flatMap((file) => [...readRepoFile(file).matchAll(/\bconst (\w+) = '([^']*)'/g)].map((match): [string, string] => [match[1] ?? '', match[2] ?? ''])))
    const links = files.flatMap((file) => [...readRepoFile(file).matchAll(HREF_LITERAL)].map((match) => ({ file, literal: match[2] ?? '' })))
    const redirects = listRedirectSources()
    const resolve = createRouteResolver()
    const problems = links.flatMap(({ file, literal }) => {
      const addresses = expandTemplate(literal, constants)

      if (addresses === null) {
        return [`${file}: cannot resolve ${literal}`]
      }

      return addresses.flatMap((address) => {
        const [path = '', fragment = ''] = address.split('#')
        const problem = redirects.some((source) => source.test(path)) ? null : resolve(path, fragment)

        return problem === null ? [] : [`${file}: ${address}: ${problem}`]
      })
    })

    assert.ok(links.length >= 20, `only ${links.length} internal links found`)
    assert.deepEqual(problems, [])
  })

  test('every migration file the docs name is tracked', () => {
    const names = new Set(listTrackedFiles().map((file) => posix.basename(file)))
    const pages = listTrackedFiles().filter((file) => /^(?:docs\/.*|README|CONTRIBUTING)\.md$/.test(file))
    const cited = pages.flatMap((file) => [...readRepoFile(file).matchAll(/\b\d{4}_\w+\.sql\b/g)].map((match) => ({ file, name: match[0] })))

    assert.ok(cited.length > 0)
    assert.deepEqual(cited.filter(({ name }) => !names.has(name)), [])
  })
})
