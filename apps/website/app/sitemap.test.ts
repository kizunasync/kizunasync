/// <reference types="bun" />
import { afterAll, expect, setSystemTime, test } from 'bun:test'
import { listRepositoryFiles } from '@/lib/doc-code-blocks'
import { DOCS } from '@/lib/docs-registry'
import { SITE_URL } from '@/lib/site'

const APP_PAGE = /^apps\/website\/app\/((?:.*\/)?)page\.tsx$/
const REFERENCE_PAGE = /^docs\/(reference\/[^/]+\/[^/]+)\.md$/

function listStaticRoutes(): string[] {
  return listRepositoryFiles(['apps/website/app'])
    .map((file) => APP_PAGE.exec(file)?.[1])
    .filter((folder) => folder !== undefined && !folder.includes('['))
    .map((folder) => (folder ?? '').split('/').filter((part) => part.length > 0 && !part.startsWith('(')))
    .map((parts) => parts.map((part) => `/${part}`).join(''))
}

function listReferenceRoutes(): string[] {
  return listRepositoryFiles(['docs/reference'])
    .map((file) => REFERENCE_PAGE.exec(file)?.[1])
    .filter((path) => path !== undefined)
    .map((path) => `/docs/${path}`)
}

/** The query makes each import a new module, so a clock read at module load is seen too. */
async function readSitemapAt(time: string, query: string): Promise<Array<{ url: string }>> {
  setSystemTime(new Date(time))
  const { default: sitemap } = (await import(`./sitemap?${query}`)) as typeof import('./sitemap')

  return sitemap()
}

afterAll(() => {
  setSystemTime()
})

test('the sitemap lists every page once and is the same at any time', async () => {
  const first = await readSitemapAt('2031-03-04T05:06:07Z', 'first')
  const later = await readSitemapAt('2032-03-04T05:06:07Z', 'later')
  const urls = first.map((entry) => entry.url)
  const expected = [
    ...listStaticRoutes(),
    ...DOCS.map((doc) => `/docs/${doc.slug}`),
    ...listReferenceRoutes(),
    '/agent-setup.md',
  ].map((route) => `${SITE_URL}${route}`)

  expect(later).toEqual(first)
  expect(new Set(urls).size).toBe(urls.length)
  expect([...urls].sort()).toEqual(expected.sort())
})
