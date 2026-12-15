/**
 * Reads TypeScript, Swift, and Kotlin source as text, for the tests that compare the docs with the declarations.
 */

const STRINGS_AND_COMMENTS = /("""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g

const OPENERS = new Set(['(', '[', '{', '<'])
const CLOSERS = new Set([')', ']', '}', '>'])

/** The source without comments and with every string literal emptied, so that brackets and commas count only in code. */
export function stripCommentsAndStrings(source: string): string {
  return source.replace(STRINGS_AND_COMMENTS, (_match, literal: string | undefined) => (literal === undefined ? ' ' : '""'))
}

/** The `use*` names a barrel exports as values; `export type` lines are not read. */
export function listHookExports(source: string): string[] {
  return [...source.matchAll(/^export \{([^}]*)\}/gm)]
    .flatMap((match) => (match[1] ?? '').split(','))
    .map((name) => name.trim())
    .filter((name) => /^use[A-Z]\w*$/.test(name))
}

/** The text between the bracket at `open` and the one that closes it, or null when it never closes. */
export function readBalanced(source: string, open: number): string | null {
  const opener = source[open] ?? ''
  const closer = { '(': ')', '[': ']', '{': '}' }[opener]
  let depth = 0

  for (let index = open; index < source.length; index += 1) {
    if (source[index] === opener) {
      depth += 1
    } else if (source[index] === closer) {
      depth -= 1

      if (depth === 0) {
        return source.slice(open + 1, index)
      }
    }
  }

  return null
}

/** `<` and `>` are brackets only as generics: the `>` of `->` and `=>` closes nothing. */
function measureDepthChange(source: string, index: number): number {
  const character = source[index] ?? ''

  if (OPENERS.has(character)) {
    return 1
  }
  const isArrow = character === '>' && (source[index - 1] === '-' || source[index - 1] === '=')

  return CLOSERS.has(character) && !isArrow ? -1 : 0
}

/** The non-empty parts of a list, split on the commas that sit outside every bracket. */
export function splitTopLevel(list: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0

  for (let index = 0; index < list.length; index += 1) {
    depth += measureDepthChange(list, index)

    if (list[index] === ',' && depth === 0) {
      parts.push(list.slice(start, index))
      start = index + 1
    }
  }
  parts.push(list.slice(start))

  return parts.map((part) => part.trim()).filter((part) => part.length > 0)
}
