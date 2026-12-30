/** The addresses the website serves and the ids a fragment can land on, read from the app tree and the registries. */
import { DOCS } from './docs-registry'
import { REFERENCE_LIBRARIES, referenceHref, referencePageFile } from './reference-registry'
import { collectMarkdownAnchors, listTrackedFiles, readRepoFile } from './repo-files'

const APP_ROUTE_FILE = /^apps\/website\/app\/(?:(.*)\/)?(?:page\.tsx|route\.ts)$/
const COMPARE_PAGE = 'docs/resources/comparison-with-alternatives.md'

function listAppRoutes(): string[] {
  return listTrackedFiles().flatMap((file) => {
    const match = APP_ROUTE_FILE.exec(file)

    if (match === null) {
      return []
    }
    const segments = (match[1] ?? '').split('/').filter((segment) => segment.length > 0 && !/^\(.*\)$/.test(segment))

    return segments.some((segment) => segment.startsWith('[')) ? [] : [`/${segments.join('/')}`]
  })
}

function listMarkdownRoutes(): Array<[string, string]> {
  const docs = DOCS.map((doc): [string, string] => [`/docs/${doc.slug}`, doc.file])
  const reference = REFERENCE_LIBRARIES.flatMap((library) => library.pages.map((page): [string, string] => [referenceHref(library.id, page.slug), referencePageFile(library.id, page.slug)]))

  return [...docs, ...reference, ['/compare', COMPARE_PAGE]]
}

function collectComponentIds(directory: string): Set<string> {
  const components = listTrackedFiles().filter((file) => file.startsWith(directory) && file.endsWith('.tsx') && !file.includes('.test.'))

  return new Set(components.flatMap((file) => [...readRepoFile(file).matchAll(/\bid="([^"]+)"/g)].map((match) => match[1] ?? '')))
}

/** A check of one path and fragment: the reason it is broken, or null. */
export function createRouteResolver(): (path: string, fragment: string) => string | null {
  const pages = new Map(listMarkdownRoutes())
  const appRoutes = new Set(listAppRoutes())
  const publicFiles = new Set(listTrackedFiles().filter((file) => file.startsWith('apps/website/public/')).map((file) => file.slice('apps/website/public'.length)))
  const homeIds = collectComponentIds('apps/website/components/home/')
  const componentIds = collectComponentIds('apps/website/components/')
  const anchors = new Map<string, Set<string>>()
  const readAnchors = (markdown: string): Set<string> => {
    const ids = anchors.get(markdown) ?? collectMarkdownAnchors(readRepoFile(markdown))

    anchors.set(markdown, ids)

    return ids
  }

  return (path, fragment) => {
    const route = path.length > 1 ? path.replace(/\/$/, '') : '/'
    const file = pages.get(route)

    if (file === undefined && !appRoutes.has(route) && !publicFiles.has(route)) {
      return `unknown route ${route}`
    }
    if (fragment.length === 0) {
      return null
    }
    const ids = file !== undefined ? readAnchors(file) : route === '/' ? homeIds : componentIds

    return ids.has(fragment) ? null : `no id \`${fragment}\` on ${route}`
  }
}
