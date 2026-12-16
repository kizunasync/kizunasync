/// <reference types="node" />
/**
 * Writes the view `app.tsx` shows while the two databases open into the built
 * index.html, so the page paints it before any script arrives.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { renderToStaticMarkup } from 'react-dom/server'

const EMPTY_ROOT = '<div id="root"></div>'

export function insertShell(page: string, shell: string): string {
  const parts = page.split(EMPTY_ROOT)

  if (parts.length !== 2) {
    throw new Error(`expected one empty #root in index.html, found ${parts.length - 1}`)
  }

  return parts.join(`<div id="root">${shell}</div>`)
}

/** The views load on use: the `@/` alias reaches only a run that names tsconfig.app.json, and `insertShell` is tested without it. */
async function renderShell(): Promise<string> {
  const [{ DemoFooter }, { DemoHeader }, { DemoMain }, { INITIAL_STATUS }] = await Promise.all([
    import('@/components/demo-footer'),
    import('@/components/demo-header'),
    import('@/components/demo-main'),
    import('@/lib/demo-status'),
  ])
  const ignore = (): void => {}

  return renderToStaticMarkup(
    <div className="flex min-h-screen flex-col">
      <DemoHeader
        disabled
        runningScenario={false}
        status={INITIAL_STATUS}
        onRunConflict={ignore}
        onRunEditAndSoftDelete={ignore}
      />
      <DemoMain demo={null} bootError={null} onStatus={ignore} />
      <DemoFooter />
    </div>,
  )
}

if (import.meta.main) {
  const page = new URL('../dist/index.html', import.meta.url)

  await writeFile(page, insertShell(await readFile(page, 'utf8'), await renderShell()))
}
