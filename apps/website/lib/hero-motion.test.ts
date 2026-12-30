/// <reference types="bun" />
/**
 * The home page animations live in globals.css and in inline styles. A renamed keyframe or class fails silently in a
 * browser, so the names are matched both ways, and the status ticker is sampled over time.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { HeroSection } from '@/components/home/hero-section'
import { StatusTicker } from '@/components/status-ticker'
import { listRepositoryFiles, REPO_ROOT } from './doc-code-blocks'

const readRepositoryFile = (file: string): string => readFileSync(join(REPO_ROOT, file), 'utf8')

const CSS = readRepositoryFile('apps/website/app/globals.css')
const TSX = listRepositoryFiles(['apps/website/*.tsx'])
  .filter((file) => !file.endsWith('.test.tsx'))
  .map(readRepositoryFile)
  .join('\n')

interface IAtBlock {
  name: string
  body: string
  whole: string
}

/** The brace-matched blocks whose opening matches `opening`. */
function readBlocks(source: string, opening: RegExp): IAtBlock[] {
  return [...source.matchAll(opening)].map((match) => {
    const start = match.index + match[0].length
    let depth = 1
    let end = start

    while (depth > 0 && end < source.length) {
      depth += source[end] === '{' ? 1 : source[end] === '}' ? -1 : 0
      end += 1
    }

    return { name: match[1]!, body: source.slice(start, end - 1), whole: source.slice(match.index, end) }
  })
}

const readKeyframes = (source: string): Map<string, string> =>
  new Map(readBlocks(source, /@keyframes\s+([\w-]+)\s*\{/g).map((block) => [block.name, block.body]))

/** A conditional rule, such as the reduced-motion one, must not stand in for the base style. */
const BASE_CSS = readBlocks(CSS, /@media([^{]*)\{/g).reduce((rest, block) => rest.replace(block.whole, ''), CSS)

/** The declarations of every unconditional rule whose selector list names exactly `selector`, in source order. */
function readDeclarations(selector: string): string {
  return [...BASE_CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((rule) => rule[1]!.split(',').some((part) => part.trim() === selector))
    .map((rule) => rule[2]!)
    .join('\n')
}

const listNames = (source: string, pattern: RegExp): string[] => [...new Set([...source.matchAll(pattern)].map((match) => match[1]!))].sort()

/** Opacity of a `ticker-line` at `local` ms after its own delay ends, interpolating the declared stops. */
function sampleOpacity(stops: ReadonlyArray<readonly [number, number]>, percent: number): number {
  const next = stops.findIndex(([at]) => at >= percent)
  const [toAt, to] = stops[next]!

  if (toAt === percent) {
    return to
  }
  const [fromAt, from] = stops[next - 1]!

  return from + ((to - from) * (percent - fromAt)) / (toAt - fromAt)
}

describe('hero motion', () => {
  test('hero animations are defined and ticker lines never overlap', () => {
    const keyframes = readKeyframes(`${CSS}\n${TSX}`)
    const used = [
      ...new Set([
        ...listNames(CSS, /\banimation(?:-name)?:\s*(?!none\b)([a-z][\w-]*)/g),
        ...listNames(TSX, /\banimation:\s*[`'"]([a-z][\w-]*)/g),
      ]),
    ]

    expect(used.filter((name) => !keyframes.has(name)).map((name) => `${name} has no keyframes`)).toEqual([])
    expect([...keyframes.keys()].filter((name) => !used.includes(name)).map((name) => `${name} is never used`)).toEqual([])

    expect(listNames(TSX, /(?<![-\w/])((?:scene|ticker|term)-[a-z0-9-]+)/g)).toEqual(
      listNames(CSS, /\.((?:scene|ticker|term)-[a-z0-9-]+)/g),
    )

    const line = readDeclarations('.ticker-line')
    const duration = Number(/animation:\s*ticker-cycle\s+(\d+)s/.exec(line)![1]) * 1000
    const step = Number(/animation-delay:\s*calc\(var\(--tick, 0\) \* (\d+)s\)/.exec(line)![1]) * 1000
    const baseOpacity = Number(/(?<![-\w])opacity:\s*([\d.]+)/.exec(line)?.[1] ?? 1)
    const count = renderToStaticMarkup(createElement(StatusTicker)).match(/class="ticker-line"/g)!.length
    const stops = [...keyframes.get('ticker-cycle')!.matchAll(/(\d+)%\s*\{\s*opacity:\s*([\d.]+)/g)]
      .map((stop) => [Number(stop[1]), Number(stop[2])] as const)
      .sort((left, right) => left[0] - right[0])
    const overlaps: string[] = []

    for (let time = 0; time <= duration * 2; time += 10) {
      const visible = Array.from({ length: count }, (_, index) => index).filter((index) => {
        const local = time - step * index

        return (local < 0 ? baseOpacity : sampleOpacity(stops, ((local % duration) / duration) * 100)) > 0
      })

      if (visible.length > 1) {
        overlaps.push(`at ${time} ms lines ${visible.join(', ')} are visible at once`)
      }
    }

    expect(overlaps.slice(0, 3)).toEqual([])
    expect(duration).toBe(step * count)
  })

  test('the block with the hero title never starts transparent', async () => {
    const holders: string[] = []
    const rewriter = new HTMLRewriter()

    for (const name of ['hero-rise', 'hero-slide']) {
      rewriter.on(`.${name} h1`, {
        element: () => {
          holders.push(name)
        },
      })
    }
    await rewriter.transform(new Response(renderToStaticMarkup(createElement(HeroSection)))).text()

    expect(holders).toHaveLength(1)

    const animation = [...readDeclarations(`.${holders[0]}`).matchAll(/\banimation(?:-name)?:\s*([\w-]+)/g)].at(-1)![1]!

    expect(readKeyframes(CSS).get(animation)).not.toContain('opacity')
  })
})
