/**
 * The hand-written Swift and Kotlin client sources, read as text for the tests that compare the native docs with them.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listRepositoryFiles, REPO_ROOT } from './doc-code-blocks'
import { readBalanced, splitTopLevel, stripCommentsAndStrings } from './source-text'

export type TNativeLanguage = 'swift' | 'kotlin'

export interface INativeParameter {
  name: string
  hasDefault: boolean
}

export interface INativeFunction {
  name: string
  parameters: INativeParameter[]
}

const BINDINGS = 'crates/kizunasync-ffi/bindings'

const SOURCE_GLOBS: Record<TNativeLanguage, string[]> = {
  swift: [`${BINDINGS}/swift/Sources/KizunaSync/*.swift`],
  kotlin: [`${BINDINGS}/kotlin/src/main/*.kt`, `${BINDINGS}/kotlin/android/src/main/*.kt`],
}

/** A public function: Swift says `public`, Kotlin leaves it unsaid and marks the rest `private` or `internal`. */
const FUNCTION: Record<TNativeLanguage, RegExp> = {
  swift: /^[ \t]*(?:@\w+[ \t]+)*public[ \t]+(?:static[ \t]+)?func[ \t]+`?(\w+)`?[ \t]*(?:<[^>]*>)?\(/gm,
  kotlin: /^[ \t]*(?:(?:public|override|suspend|inline|operator)[ \t]+)*fun[ \t]+(?:<[^>]*>[ \t]*)?`?(\w+)`?[ \t]*\(/gm,
}

/** The repository paths of the hand-written client sources of one language. */
export function listNativeSources(language: TNativeLanguage): string[] {
  return listRepositoryFiles(SOURCE_GLOBS[language])
}

/** The code of every source of one language, without comments and string contents. */
export function readNativeCode(language: TNativeLanguage): string {
  return listNativeSources(language)
    .map((file) => stripCommentsAndStrings(readFileSync(join(REPO_ROOT, file), 'utf8').replaceAll('`', '')))
    .join('\n')
}

/** The brace bodies of the type and of its extensions. */
function readTypeBodies(code: string, type: string): string[] {
  const declarations = code.matchAll(new RegExp(`^(?:public )?(?:final )?(?:class|object|enum|extension) ${type}\\b[^{]*\\{`, 'gm'))

  return [...declarations].map((match) => readBalanced(code, match.index + match[0].length - 1) ?? '')
}

/** The body without what sits in nested braces, so that only the type's own members match. */
function cutNestedBodies(body: string): string {
  let depth = 0
  let members = ''

  for (const character of body) {
    depth -= character === '}' ? 1 : 0

    if (depth === 0) {
      members += character
    }
    depth += character === '{' ? 1 : 0
  }

  return members
}

function parseParameter(declaration: string): INativeParameter {
  const head = declaration.split(':')[0] ?? ''
  const words = head.replace(/`/g, '').trim().split(/\s+/)
  const [first = '', second] = words.filter((word) => word !== 'vararg')

  return { name: first === '_' ? (second ?? '') : first, hasDefault: /=(?!>)/.test(declaration) || words.includes('vararg') }
}

export function listFunctions(code: string, language: TNativeLanguage, type: string): INativeFunction[] {
  return readTypeBodies(code, type).flatMap((body) => {
    const members = cutNestedBodies(body)

    return [...members.matchAll(FUNCTION[language])].map((match) => ({
      name: match[1] ?? '',
      parameters: splitTopLevel(readBalanced(members, match.index + match[0].length - 1) ?? '').map(parseParameter),
    }))
  })
}
