/// <reference types="bun" />
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, test } from 'bun:test'

// MARK: - The apps that style over HeroUI

const ROOT = join(import.meta.dir, '../../..')

const listTracked = (...patterns: string[]): string[] => Bun.spawnSync(['git', 'ls-files', '--', ...patterns], { cwd: ROOT }).stdout.toString().split('\n').filter(Boolean)

const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')

const findAppRoot = (path: string): string => (existsSync(join(ROOT, path, 'package.json')) ? path : findAppRoot(dirname(path)))

const stylesheets = listTracked('*.css').filter((path) => /@import ['"]@heroui\/styles/.test(read(path)))

/** Both entry points, the root and one per component. `rac` re-exports React Aria, which HeroUI does not style. */
const listComponents = (appRoot: string): string[] => {
  const imports = listTracked(`${appRoot}/*.ts`, `${appRoot}/*.tsx`).flatMap((path) => [...read(path).matchAll(/^import \{([^}]*)\} from '@heroui\/react(?!\/rac')(?:\/[a-z-]+)?'/gm)])
  const names = imports.flatMap(([, specifiers]) => specifiers!.split(',').map((specifier) => specifier.trim()))

  return [...new Set(names.filter((name) => name !== '' && !name.startsWith('type ')).map((name) => name.split(' ')[0]!))]
}

// MARK: - Class selectors

const listClasses = (css: string): string[] => {
  const preludes = css.replaceAll(/\/\*[\s\S]*?\*\//g, '').match(/[^{};]+(?=\{)/g) ?? []

  return preludes.flatMap((prelude) => [...prelude.matchAll(/\.(-?[a-zA-Z_][\w-]*)/g)].map(([, name]) => name!))
}

/** A part such as `TooltipTrigger` is styled by its component's sheet, which spells the name with or without hyphens. */
const findComponentSheet = (directory: string, name: string): string | null => {
  const kebab = name.replace(/(?<=.)(?:Root|Trigger|Content)$/, '').replaceAll(/(?<=[a-z])(?=[A-Z])/g, '-').toLowerCase()
  const paths = [kebab, kebab.replaceAll('-', '')].map((file) => join(directory, `${file}.css`))

  return paths.find((path) => existsSync(path)) ?? null
}

// MARK: - Tests

describe('app stylesheets against HeroUI', () => {
  test('app styles never target a class of a HeroUI component in use', () => {
    expect(stylesheets).toEqual(expect.arrayContaining(['apps/demo/src/globals.css', 'apps/sync-inspector/app/globals.css', 'examples/todo-react/src/globals.css']))

    for (const stylesheet of stylesheets) {
      const appRoot = findAppRoot(dirname(stylesheet))
      const styles = Bun.resolveSync('@heroui/styles/package.json', join(ROOT, appRoot))
      const appClasses = new Set(listClasses(read(stylesheet)))
      const components = listComponents(appRoot)
      const missing = components.filter((name) => findComponentSheet(join(dirname(styles), 'dist/components'), name) === null)
      const collisions = components.flatMap((name) => {
        const sheet = findComponentSheet(join(dirname(styles), 'dist/components'), name)
        const shared = sheet === null ? [] : listClasses(readFileSync(sheet, 'utf8')).filter((className) => appClasses.has(className))

        return [...new Set(shared)].map((className) => `.${className} of ${name}`)
      })

      expect(components.length).toBeGreaterThan(0)
      expect({ stylesheet, missing, collisions }).toEqual({ stylesheet, missing: [], collisions: [] })
    }
  })
})
