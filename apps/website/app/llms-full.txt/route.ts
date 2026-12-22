import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DOCS, absoluteDocLinks } from '@/lib/docs-registry'
import { parseDocSource, repoRoot } from '@/lib/docs'
import { REFERENCE_LIBRARIES, referenceHref, referencePageFile } from '@/lib/reference-registry'
import { SITE_URL } from '@/lib/site'

/**
 * The docs tree is present at build and is not traced into the serverless bundle.
 * A request-time read would 500 in production, same as /agent-setup.md.
 */
export const dynamic = 'force-static'

interface IPublishedDoc {
  file: string
  href: string
}

function publishedDocs(): IPublishedDoc[] {
  const narrative = DOCS.map((doc) => ({ file: doc.file, href: `/docs/${doc.slug}` }))
  const reference = REFERENCE_LIBRARIES.flatMap((library) =>
    library.pages.map((page) => ({
      file: referencePageFile(library.id, page.slug),
      href: referenceHref(library.id, page.slug),
    })),
  )

  return [...narrative, ...reference]
}

function publishedMarkdown(): string {
  const root = repoRoot()

  return publishedDocs()
    .map((doc) => {
      const body = parseDocSource(readFileSync(join(root, doc.file), 'utf8')).content

      return `Source: ${SITE_URL}${doc.href}\n\n${absoluteDocLinks(body, doc.file).trim()}`
    })
    .join('\n\n')
}

/** The Markdown of the docs this site already publishes, in registry order. Each page starts with its URL. */
export function GET(): Response {
  return new Response(publishedMarkdown(), {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}
