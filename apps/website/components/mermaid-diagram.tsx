'use client'

import { useEffect, useRef, useState } from 'react'

// MARK: - Mermaid diagram

type TMermaid = typeof import('mermaid').default

let mermaidPromise: Promise<TMermaid> | null = null

function loadMermaid(): Promise<TMermaid> {
  mermaidPromise ??= import('mermaid').then(
    ({ default: mermaid }) => {
      mermaid.initialize({ startOnLoad: false, theme: 'classic-dark', securityLevel: 'strict' })

      return mermaid
    },
    (cause: unknown) => {
      // A failed download is not remembered, so the next diagram asks again.
      mermaidPromise = null

      throw cause
    },
  )

  return mermaidPromise
}

/**
 * Renders a ```mermaid fenced block as SVG in the browser. mermaid runs only
 * client-side (the diagram is drawn after hydration), so this is a client component embedded by
 * the server-rendered DocMarkdown. securityLevel 'strict' disables script/click
 * directives; on a parse error or a failed download we fall back to the raw source
 * so the page never breaks.
 */
export function MermaidDiagram({ chart }: { chart: string }) {
  const [svg, setSvg] = useState<string | null>(null)
  const idRef = useRef(`mermaid-${Math.random().toString(36).slice(2)}`)

  useEffect(() => {
    let active = true

    loadMermaid()
      .then((mermaid) => mermaid.render(idRef.current, chart))
      .then((result) => {
        if (active) {
          setSvg(result.svg)
        }
      })
      .catch(() => {
        if (active) {
          setSvg(null)
        }
      })

    return () => {
      active = false
    }
  }, [chart])

  if (svg === null) {
    return (
      <pre className="docs-mermaid-fallback">
        <code>{chart}</code>
      </pre>
    )
  }
  return <div className="docs-mermaid" dangerouslySetInnerHTML={{ __html: svg }} />
}
