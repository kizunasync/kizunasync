import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { HeroSection } from '@/components/home/hero-section'

test('the homepage hero links to KizunaSearch in a single banner without JavaScript', () => {
  const html = renderToStaticMarkup(<HeroSection />)
  const links = html.match(/<a [^>]*href="https:\/\/search\.kizunasync\.com\/"[^>]*>.*?<\/a>/gs) ?? []

  expect(links).toHaveLength(1)
  expect(links[0]).toContain('target="_blank"')
  expect(links[0]).toContain('rel="noopener noreferrer"')
  expect(links[0]).toContain('full-text search')
  expect(links[0]).toContain('Try KizunaSearch for free')
})
