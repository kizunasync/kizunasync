/** The tracked files and Markdown anchors that the repository checks read. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseDocSource } from './docs'
import { REPO_ROOT, listRepositoryFiles } from './doc-code-blocks'
import { headingIds } from './heading-ids'

const TEST_PATH = /(?:^|\/)(?:tests?|Tests|__tests__)\/|\.(?:test|spec)\.\w+$|(?:^|\/)tests\.rs$|Tests?\.(?:swift|kt)$/

const sources = new Map<string, string>()
let files: string[] | null = null

export function readRepoFile(file: string): string {
  const cached = sources.get(file)

  if (cached !== undefined) {
    return cached
  }
  const source = readFileSync(join(REPO_ROOT, file), 'utf8')

  sources.set(file, source)

  return source
}

export function listTrackedFiles(): string[] {
  files ??= listRepositoryFiles([])

  return files
}

/** Every tracked file outside the test sources whose content has no NUL byte. */
export function listTextSources(): string[] {
  return listTrackedFiles().filter((file) => !TEST_PATH.test(file) && !readRepoFile(file).includes('\0'))
}

/** Markdown lines outside fenced blocks, with their one-based line numbers. */
export function listProseLines(source: string): Array<[number, string]> {
  const lines: Array<[number, string]> = []
  let inFence = false

  for (const [index, line] of source.split('\n').entries()) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (!inFence) {
      lines.push([index + 1, line])
    }
  }

  return lines
}

/** The heading ids and explicit `id` attributes of a Markdown page. */
export function collectMarkdownAnchors(source: string): Set<string> {
  const anchors = new Set(headingIds(parseDocSource(source).content).map((heading) => heading.id))

  for (const [, line] of listProseLines(source)) {
    for (const explicit of line.matchAll(/<(?:a|span)\s+[^>]*\bid=["']([^"']+)["'][^>]*>/gi)) {
      if (explicit[1] !== undefined) {
        anchors.add(explicit[1])
      }
    }
  }

  return anchors
}
