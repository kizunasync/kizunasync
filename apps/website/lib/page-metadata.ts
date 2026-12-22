import type { Metadata } from 'next'
import { OG_SIZE } from './og-image'
import { SHARE_IMAGE_ALT, SITE_FULL_NAME } from './site'

interface IPageMetadataInput {
  title: string
  description: string
  path: string

  /** Next applies a route's opengraph-image file only when that segment's config sets no `openGraph.images`, so a route with its own file must not get the fallback. */
  hasOwnImage?: boolean
}

const ROOT_SHARE_IMAGE = { url: '/opengraph-image', ...OG_SIZE, alt: SHARE_IMAGE_ALT }

/** Share cards do not use the layout title template, so they repeat the document title (`page · Kizuna Sync`). */
function shareTitle(title: string): string {
  return title.endsWith(SITE_FULL_NAME) ? title : `${title} · ${SITE_FULL_NAME}`
}

/** Per-page canonical URL, Open Graph, and Twitter card, so no page inherits the home page's URL or copy from the root layout. */
export function pageMetadata({ title, description, path, hasOwnImage }: IPageMetadataInput): Metadata {
  const shared = shareTitle(title)

  return {
    title,
    description,
    alternates: { canonical: path },
    openGraph: {
      type: 'website',
      siteName: SITE_FULL_NAME,
      title: shared,
      description,
      url: path,
      ...(hasOwnImage === true ? {} : { images: [ROOT_SHARE_IMAGE] }),
    },
    twitter: { card: 'summary_large_image', title: shared, description },
  }
}
