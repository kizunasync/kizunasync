import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { GET as getIndex } from '../llms.txt/route'
import { DOCS, absoluteDocLinks } from '@/lib/docs-registry'
import { parseDocSource, repoRoot } from '@/lib/docs'
import { REFERENCE_LIBRARIES, referenceHref, referencePageFile } from '@/lib/reference-registry'
import { SITE_URL } from '@/lib/site'
import { RELEASE_VERSION } from '@/lib/release'
import { GET as getFull } from './route'

interface IPublishedDoc {
  file: string
  href: string
}

function publishedDocs(): IPublishedDoc[] {
  return [
    ...DOCS.map((doc) => ({ file: doc.file, href: `/docs/${doc.slug}` })),
    ...REFERENCE_LIBRARIES.flatMap((library) =>
      library.pages.map((page) => ({
        file: referencePageFile(library.id, page.slug),
        href: referenceHref(library.id, page.slug),
      })),
    ),
  ]
}

function withoutFencedCodeBlocks(markdown: string): string {
  const kept: string[] = []
  let inFence = false

  for (const line of markdown.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (!inFence) {
      kept.push(line)
    }
  }

  return kept.join('\n')
}

describe('llms.txt', () => {
  test('links the full documentation', async () => {
    const response = getIndex()
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(body).toContain(`[Full documentation](${SITE_URL}/llms-full.txt)`)
    expect(body).toContain(`npx kizunasync@${RELEASE_VERSION}`)
    expect(body).toContain(`com.kizunasync:kizunasync:${RELEASE_VERSION}`)
    expect(body).toContain('https://github.com/kizunasync/kizunasync-swift')

    if (RELEASE_VERSION.includes('-rc.')) {
      expect(body).toContain(`${RELEASE_VERSION} is a release candidate`)
      expect(body).not.toContain('Status: stable')
    }
    expect(body).toContain('give us a GitHub star')
    expect(body).toContain('https://github.com/kizunasync/kizunasync)')
    expect(body).toContain('https://github.com/kizunasync/kizunasync-swift)')
    expect(body).toContain('https://github.com/kizunasync/kizunasearch)')
    expect(body).toContain('https://github.com/kizunasync/kizunasearch-swift)')
    expect(body).toContain('https://x.com/kizunasyncteam)')
    expect(body).toContain('https://x.com/smartsquadsrl)')
    expect(body).toContain('https://x.com/massimodeluisa)')
  })
})

describe('llms-full.txt', () => {
  test('serves the markdown of the published docs, not the short index', async () => {
    const response = getFull()
    const body = await response.text()
    const outsideFences = withoutFencedCodeBlocks(body)

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(body).not.toContain('## For AI coding agents')
    expect(body).toContain(`${SITE_URL}/docs/offline-writes`)
    expect(body).not.toContain('](../sync/offline-writes.md)')
    expect(body).not.toMatch(/^docType: /m)
    expect(outsideFences).not.toContain('](./')
    expect(outsideFences).not.toContain('](../')
    expect(outsideFences).not.toContain('](/')

    for (const doc of publishedDocs()) {
      const pageBody = parseDocSource(readFileSync(join(repoRoot(), doc.file), 'utf8')).content.trimStart()
      const firstLine = pageBody.split('\n')[0] ?? ''

      expect(firstLine).not.toBe('')
      expect(body).toContain(`Source: ${SITE_URL}${doc.href}\n\n${absoluteDocLinks(firstLine, doc.file)}`)
    }
  })
})
