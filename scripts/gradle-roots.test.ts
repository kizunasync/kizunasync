/// <reference types="bun" />
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'
import { expect, test } from 'bun:test'

const ROOT = resolve(import.meta.dir, '..')
const SETTINGS_FILE = /(^|\/)settings\.gradle(\.kts)?$/
/** Gradle ships these, so they carry no version. */
const BUNDLED_PLUGINS = new Set(['id:java-library', 'id:base'])

interface IGradleRoot {
  dir: string
  settings: string

  /** The root project and every module its settings include. */
  moduleDirs: string[]
}

const readIfPresent = (path: string): string => (existsSync(join(ROOT, path)) ? readFileSync(join(ROOT, path), 'utf8') : '')

/** The braced body that follows the first `<name> {`, or an empty string. */
const readBlock = (source: string, name: string): string => {
  const start = new RegExp(`(^|\\n)\\s*${name}\\s*\\{`).exec(source)

  if (start === null) {
    return ''
  }
  const open = start.index + start[0].length
  let depth = 1

  for (let index = open; index < source.length; index += 1) {
    depth += source[index] === '{' ? 1 : source[index] === '}' ? -1 : 0

    if (depth === 0) {
      return source.slice(open, index)
    }
  }

  return ''
}

const readRoot = (settingsPath: string): IGradleRoot => {
  const dir = posix.dirname(settingsPath)
  const settings = readIfPresent(settingsPath)
  const projectDirs = new Map([...settings.matchAll(/project\("(:[^"]+)"\)\.projectDir\s*=\s*file\("([^"]+)"\)/g)].map((match) => [match[1] ?? '', match[2] ?? '']))
  const included = [...settings.matchAll(/\binclude\(([^)]*)\)/g)].flatMap((match) => [...(match[1] ?? '').matchAll(/"(:[^"]+)"/g)].map((name) => name[1] ?? ''))
  const moduleDirs = included.map((name) => posix.join(dir, projectDirs.get(name) ?? name.slice(1).replaceAll(':', '/')))

  return { dir, settings, moduleDirs: [dir, ...moduleDirs] }
}

const listRoots = (): IGradleRoot[] => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0')

  return tracked.filter((file) => SETTINGS_FILE.test(file)).map(readRoot)
}

const readBuildFile = (dir: string): string => readIfPresent(posix.join(dir, 'build.gradle.kts')) || readIfPresent(posix.join(dir, 'build.gradle'))

/** Every `id("…")` and `kotlin("…")` of a `plugins` block, with whether it states a version. */
const listPlugins = (block: string): Array<{ plugin: string; versioned: boolean }> =>
  [...block.matchAll(/\b(id|kotlin)\("([^"]+)"\)([^\n]*)/g)].map((match) => ({ plugin: `${match[1]}:${match[2]}`, versioned: /\bversion\b/.test(match[3] ?? '') }))

const listMissingSettings = ({ dir, settings, moduleDirs }: IGradleRoot): string[] => {
  const builds = moduleDirs.map((moduleDir) => ({ moduleDir, source: readBuildFile(moduleDir) }))
  const usesAndroidX = builds.some(({ source }) => /["']androidx\./.test(source))
  const enablesAndroidX = /^android\.useAndroidX\s*=\s*true\s*$/m.test(readIfPresent(posix.join(dir, 'gradle.properties')))
  const declared = listPlugins(readBlock(readBlock(settings, 'pluginManagement'), 'plugins'))
  const versioned = new Set(declared.filter((entry) => entry.versioned).map((entry) => entry.plugin))
  const unversioned = builds.flatMap(({ moduleDir, source }) =>
    listPlugins(readBlock(source, 'plugins'))
      .filter((entry) => !entry.versioned && !versioned.has(entry.plugin) && !BUNDLED_PLUGINS.has(entry.plugin))
      .map((entry) => `${dir}: ${moduleDir} applies ${entry.plugin} and pluginManagement gives it no version`),
  )

  return [...(usesAndroidX && !enablesAndroidX ? [`${dir}: has androidx dependencies and does not set android.useAndroidX=true`] : []), ...unversioned]
}

test('every Gradle root can configure its modules', () => {
  const roots = listRoots()
  const moduleDirs = roots.flatMap((root) => root.moduleDirs)

  expect(moduleDirs.length).toBeGreaterThan(new Set(moduleDirs).size)
  expect(roots.flatMap(listMissingSettings)).toEqual([])
})
