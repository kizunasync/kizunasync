/**
 * Reads the pipe tables and the prose of a Markdown page, for the tests that compare them with the code.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_ROOT } from './doc-code-blocks'

export const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen']

/** Splits a Markdown table row on the pipes that are not escaped as `\|`. */
export function splitCells(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim())
}

/** The body rows of the first table whose header starts with `firstHeader`, one cell array per row. */
export function readTableRows(markdown: string, firstHeader: string): string[][] {
  const lines = markdown.split('\n')
  const header = lines.findIndex((line) => line.startsWith('|') && splitCells(line)[0] === firstHeader)

  if (header < 0) {
    return []
  }
  const rows: string[][] = []

  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith('|')) {
      break
    }
    rows.push(splitCells(line))
  }

  return rows
}

/** The text outside fences, one entry per line, so a mention keeps its line number. */
export function readProse(page: string): string[] {
  let isFenced = false

  return readFileSync(join(REPO_ROOT, page), 'utf8')
    .split('\n')
    .map((line) => {
      const isFence = /^\s*(?:```|~~~)/.test(line)

      isFenced = isFence ? !isFenced : isFenced

      return isFence || isFenced ? '' : line
    })
}
