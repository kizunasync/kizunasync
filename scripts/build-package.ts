/**
 * build-package: shared esbuild + declaration-emit build for a publishable
 * @kizunasync/* package. Run from the package directory as
 * `bun ../../scripts/build-package.ts`.
 *
 * The build keeps paths relative to `src/` for public exports and private
 * imports so each runtime can resolve its own entry in `dist/`. Declarations
 * name the files they import, so they also resolve under Node's own rules.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import * as esbuild from 'esbuild'

interface IPackageJson {
  exports: Record<string, string>
  imports?: Record<string, Record<string, string>>
}

const CWD = process.cwd()

const SOURCE_ENTRY = /^\.\/src\/(.+)\.ts$/

export function getRuntimeBuildOptions(pkg: IPackageJson): esbuild.BuildOptions {
  const entryPoints: Record<string, string> = {}
  const imports = pkg.imports ?? {}
  const targets = [...Object.values(pkg.exports), ...Object.values(imports).flatMap((conditions) => Object.values(conditions))]

  for (const target of targets) {
    const outName = SOURCE_ENTRY.exec(target)?.[1]

    if (outName !== undefined) {
      entryPoints[outName] = target
    }
  }
  if (Object.keys(entryPoints).length === 0) {
    throw new Error('package.json names no .ts entry point under ./src/')
  }
  return {
    entryPoints,
    // Let the app's bundler choose the runtime. esbuild resolves #imports even with packages set to external.
    external: Object.keys(imports),
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    packages: 'external',
    outdir: 'dist',
    sourcemap: true,
    jsx: 'automatic',
    logLevel: 'info',
  }
}

function listFiles(dir: string): string[] {
  const out: string[] = []

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)

    if (entry.isDirectory()) {
      out.push(...listFiles(full))
    } else {
      out.push(full)
    }
  }
  return out
}

const COMMENT_LINE = /^\s*(\/\*|\*|\/\/)/

const RELATIVE_IMPORT = /(\bfrom |\bimport\()(['"])(\.{1,2}(?:\/[^'"]*)?)\2/g

/**
 * The text of a declaration file in `dir` with every relative import naming its file.
 * The sources leave it out, and `tsc` copies them as they are, while TypeScript's
 * `nodenext` resolution accepts nothing less and otherwise types the package as `any`.
 */
export function nameImportedFiles(text: string, dir: string): string {
  const lines = text.split('\n').map((line) => COMMENT_LINE.test(line) ? line : line.replace(RELATIVE_IMPORT, (_, lead: string, quote: string, specifier: string) => {
    const file = [specifier, `${specifier}/index`].find((path) => existsSync(join(dir, `${path}.d.ts`)))

    if (file === undefined) {
      throw new Error(`${specifier} has no declaration file in ${dir}`)
    }
    return `${lead}${quote}${file}.js${quote}`
  }))

  return lines.join('\n')
}

async function main(): Promise<void> {
  const pkg = JSON.parse(await Bun.file(join(CWD, 'package.json')).text()) as IPackageJson
  const options = getRuntimeBuildOptions(pkg)
  const distDir = join(CWD, 'dist')

  rmSync(distDir, { recursive: true, force: true })
  await esbuild.build(options)

  execFileSync('bunx', ['tsc', '-p', 'tsconfig.build.json'], {
    cwd: CWD,
    stdio: 'inherit',
  })

  for (const file of listFiles(distDir).filter((path) => path.endsWith('.d.ts'))) {
    writeFileSync(file, nameImportedFiles(readFileSync(file, 'utf8'), dirname(file)))
  }

  const produced = listFiles(distDir)
    .map((f) => relative(CWD, f))
    .sort()

  console.log(`\nbuild-package: produced ${produced.length} files in dist/`)

  for (const f of produced) {
    const size = statSync(join(CWD, f)).size

    console.log(`  ${f} (${size}b)`)
  }
}

if (import.meta.main) {
  await main()
}
