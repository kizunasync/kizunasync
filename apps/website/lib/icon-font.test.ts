/// <reference types="bun" />
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ICONS } from '@kizunasync/ui'
import { REPO_ROOT } from './doc-code-blocks'
import { FRAMEWORKS, SUPABASE_GLYPH } from './frameworks'

describe('icon font', () => {
  test('the icon font holds every icon in use and no other', () => {
    const inUse = [...Object.values(ICONS), ...FRAMEWORKS.map((framework) => framework.glyph), SUPABASE_GLYPH].map(
      (glyph) => `U+${glyph.codePointAt(0)!.toString(16).toUpperCase()}`,
    )
    const css = readFileSync(join(REPO_ROOT, 'packages/ui/src/icons.css'), 'utf8')
    // The space makes the icon font supply the line metrics of `.nf`.
    const declared = /unicode-range:\s*([^;]+);/
      .exec(css)![1]!
      .split(',')
      .map((code) => code.trim())
      .filter((code) => code !== 'U+20')

    expect([...declared].sort()).toEqual([...new Set(inUse)].sort())
  })
})
