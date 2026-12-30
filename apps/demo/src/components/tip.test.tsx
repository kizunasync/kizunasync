/// <reference types="bun" />
import { describe, expect, test } from 'bun:test'
import type { ReactElement, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Tip } from './tip'

// MARK: - Controls

const CONTENTS: ReactNode[] = [
  'Sync now',
  <span key="nested">
    <strong>Sync now</strong>
  </span>,
  ['Sync now ', <span key="count">3</span>, <span key="unit">pending</span>],
  <input key="input" type="checkbox" name="done" defaultChecked />,
]

const CLASS_NAMES = [undefined, 'flex items-center']

const ARIA_LABELS = [undefined, 'Sync this pane']

type TControlProps = { className: string | undefined; 'aria-label': string | undefined; children: ReactNode }

const ELEMENTS: ((props: TControlProps) => ReactElement)[] = [
  (props) => <button type="button" {...props} />,
  (props) => <a href="/docs" {...props} />,
  (props) => <label {...props} />,
]

const CONTROLS = ELEMENTS.flatMap((renderElement) =>
  CONTENTS.flatMap((children) =>
    CLASS_NAMES.flatMap((className) => ARIA_LABELS.map((ariaLabel) => renderElement({ className, 'aria-label': ariaLabel, children }))),
  ),
)

// MARK: - Markup

const parseRoot = (markup: string) => {
  const match = /^<([a-z]+)((?: [^ =>/]+(?:="[^"]*")?)*)>(.*)<\/\1>$/s.exec(markup)

  if (match === null) {
    throw new Error(`not a single element: ${markup}`)
  }
  const [, tag, attributeList = '', inner] = match
  const attributes = Object.fromEntries([...attributeList.matchAll(/ ([^ =>/]+)(?:="([^"]*)")?/g)].map(([, name, value]) => [name!, value ?? '']))

  return { tag, inner, attributes }
}

// MARK: - Tests

describe('Tip', () => {
  test('a tooltip adds attributes to a control and changes nothing else', () => {
    expect(CONTROLS).toHaveLength(48)

    for (const control of CONTROLS) {
      const bare = parseRoot(renderToStaticMarkup(control))
      const wrapped = parseRoot(renderToStaticMarkup(<Tip text="Runs a sync">{control}</Tip>))
      const kept = Object.fromEntries(Object.keys(bare.attributes).map((name) => [name, wrapped.attributes[name]]))

      expect({ ...wrapped, attributes: kept }).toEqual(bare)
    }
  })
})
