/**
 * The three tables that list the workspaces, against the workspace directories and their manifests.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { listRepositoryFiles, REPO_ROOT } from './doc-code-blocks'
import { readTableRows } from './markdown-tables'

/** "private" said of the row's own package, not of the workspaces it assembles or re-exports. */
const CALLS_PRIVATE = /\bprivate\b(?!\s+(?:package\s+)?workspaces?)/i

const read = (file: string): string => readFileSync(join(REPO_ROOT, file), 'utf8')

interface IRow {
  path: string
  text: string
}

const toRow = (path: string, text: string): IRow => ({ path: path.replaceAll('`', ''), text })

const isWorkspacePath = (row: IRow): boolean => /^(?:apps|packages)\//.test(row.path)

function readTables(): Record<string, IRow[]> {
  const tree = /\n## Tree\n\n```text\n([\s\S]*?)```/.exec(read('docs/resources/repository-layout.md'))?.[1] ?? ''

  return {
    'CONTRIBUTING.md': readTableRows(read('CONTRIBUTING.md'), 'Path').map(([path = '', purpose = '']) => toRow(path, purpose)),
    'CONVENTIONS.md': readTableRows(read('CONVENTIONS.md'), 'Workspace').map(([, path = '', purpose = '']) => toRow(path, purpose)),
    'docs/resources/repository-layout.md': [...tree.matchAll(/^(\S+)\s+(.*)$/gm)].map((match) => toRow(match[1] ?? '', match[2] ?? '')),
  }
}

/** The things the utilities package says it holds, as the words a table row has to carry. */
function listUtilities(): string[] {
  const { description } = JSON.parse(read('packages/utilities/package.json')) as { description: string }

  return (description.split(':')[1] ?? '').split(',').map((item) => item.trim().replace(/^(?:and )?the /, '').split(' and ')[0]?.replace(/ catalog\.?$|\.$/, '') ?? '')
}

describe('workspace tables', () => {
  test('every workspace table lists each workspace once with its published state and full role', () => {
    const workspaces = listRepositoryFiles(['apps/*/package.json', 'packages/*/package.json']).map((manifest) => ({
      path: dirname(manifest),
      isPublished: (JSON.parse(read(manifest)) as { private?: boolean }).private !== true,
    }))
    const utilities = listUtilities()

    expect(workspaces).toHaveLength(15)
    expect(utilities).toHaveLength(4)

    for (const [table, rows] of Object.entries(readTables())) {
      const listed = rows.filter(isWorkspacePath)

      expect({ table, paths: listed.map((row) => row.path).sort() }).toEqual({ table, paths: workspaces.map((workspace) => workspace.path).sort() })

      for (const { path, isPublished } of workspaces) {
        const text = listed.find((row) => row.path === path)?.text ?? ''

        expect({ table, path, saysPublished: /\bpublished\b/i.test(text) }).toEqual({ table, path, saysPublished: isPublished })
        expect({ table, path, callsPublishedPrivate: isPublished && CALLS_PRIVATE.test(text) }).toEqual({ table, path, callsPublishedPrivate: false })
      }
      const utilitiesRow = (listed.find((row) => row.path === 'packages/utilities')?.text ?? '').toLowerCase()

      expect({ table, omitted: utilities.filter((item) => !utilitiesRow.includes(item)) }).toEqual({ table, omitted: [] })
    }
  })
})
