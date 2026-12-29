/**
 * Move the repository from the version in the root package.json to a new one.
 *
 * Usage (repository root):
 *   bun scripts/set-version.ts <version>
 *   bun scripts/set-version.ts --check <version>
 *
 * `--check` prints the files it would change and writes nothing. The command
 * does not install, commit or tag.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/

/** Files whose leftover copies of the old version are not project versions. */
const LEFTOVER_SKIP = new Set([
  // Changelog sections are history.
  'CHANGELOG.md',
  // Tests in this file compare fixed versions.
  'crates/kizunasync-cli/src/version.rs',
  // PolyForm Shield licence text.
  'packages/supabase-pack/LICENSE',
  // TUS protocol version, not the product version.
  'crates/kizunasync-remote-http/src/tus/mod.rs',
  'crates/kizunasync-remote-http/src/tus/tests.rs',
  'packages/supabase/src/tus-client.ts',
  // CLI fixtures pin example versions.
  'crates/kizunasync-cli/src/detect.rs',
  'crates/kizunasync-cli/src/provision.rs',
  // Guard usage example and the suites that carry fixed versions.
  'scripts/release-guard.sh',
  'scripts/release-guard.test.ts',
  // The maintenance exceptions must never follow a version bump.
  'scripts/lib/turso-advisories.ts',
  'scripts/turso-advisories.test.ts',
  'scripts/check-maven.test.ts',
  'scripts/set-version.test.ts',
  'scripts/test-compatibility.test.ts',
])

interface IPlan {
  path: string
  next: string
}

interface IRewriteContext {
  current: string
  next: string
  members: Set<string>
}

interface IRule {
  files: string[]
  rewrite: (text: string, context: IRewriteContext) => string
}

function usageAndExit(message?: string): never {
  if (message !== undefined) {
    console.error(message)
  }
  console.error('usage: bun scripts/set-version.ts [--check] <version>')
  process.exit(2)
}

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function parseArgs(argv: string[]): { check: boolean; version: string } {
  const check = argv[0] === '--check'
  const version = check ? argv[1] : argv[0]
  const expected = check ? 2 : 1

  if (version === undefined || argv.length !== expected) {
    usageAndExit()
  }

  if (!VERSION_PATTERN.test(version)) {
    usageAndExit(`invalid version: ${version}`)
  }

  return { check, version }
}

function runGit(root: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })

  if (result.status !== 0) {
    fail(result.stderr.trim() || `git ${args.join(' ')} failed`)
  }

  return result.stdout
}

function findRepositoryRoot(): string {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' })

  if (result.status !== 0) {
    fail('set-version.ts must run inside the git repository')
  }

  return result.stdout.trim()
}

function listTrackedFiles(root: string): string[] {
  return runGit(root, ['ls-files', '-z']).split('\0').filter((path) => path.length > 0)
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchWholeWord(version: string): RegExp {
  return new RegExp(`(?<!PolyForm Shield )(?<![A-Za-z0-9.-])${escapeRegex(version)}(?![A-Za-z0-9-])(?!\\.[A-Za-z0-9])`, 'g')
}

function matchesGlob(path: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '::GLOBDIR::')
    .replace(/\*\*/g, '::GLOBSTAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/::GLOBDIR::/g, '(?:.*/)?')
    .replace(/::GLOBSTAR::/g, '.*')

  return new RegExp(`^${escaped}$`).test(path)
}

function readText(root: string, path: string): string | undefined {
  const absolute = join(root, path)

  if (!existsSync(absolute)) {
    return undefined
  }
  const bytes = readFileSync(absolute)

  if (bytes.includes(0)) {
    return undefined
  }

  return bytes.toString('utf8')
}

function readCurrentVersion(root: string): string {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown }

  if (typeof manifest.version !== 'string') {
    fail('package.json has no version. Restore the root manifest version.')
  }

  return manifest.version
}

function readWorkspaceMembers(root: string): Set<string> {
  const manifest = readFileSync(join(root, 'Cargo.toml'), 'utf8')
  const block = manifest.match(/\[workspace\][\s\S]*?members\s*=\s*\[([\s\S]*?)\]/)
  const names = new Set<string>()

  if (block?.[1] === undefined) {
    fail('Cargo.toml has no [workspace] members. Restore the workspace list.')
  }

  for (const match of block[1].matchAll(/"([^"]+)"/g)) {
    const member = match[1]

    if (member === undefined) {
      continue
    }
    const cargo = readFileSync(join(root, member, 'Cargo.toml'), 'utf8')
    const name = cargo.match(/^name\s*=\s*"([^"]+)"/m)?.[1]

    if (name !== undefined) {
      names.add(name)
    }
  }

  return names
}

function replaceWorkspacePackage(text: string, current: string, next: string): string {
  const start = text.indexOf('[workspace.package]')

  if (start === -1) {
    fail('Cargo.toml has no [workspace.package] table. Restore the workspace package version.')
  }
  const rest = text.slice(start)
  const end = rest.search(/\n\[/)
  const section = end === -1 ? rest : rest.slice(0, end)
  const updated = section.replace(`version = "${current}"`, `version = "${next}"`)

  return text.slice(0, start) + updated + (end === -1 ? '' : rest.slice(end))
}

function replaceCargoLock(text: string, members: Set<string>, current: string, next: string): string {
  return text.split('[[package]]').map((block, index) => {
    if (index === 0) {
      return block
    }
    const name = block.match(/\nname = "([^"]+)"/)?.[1]

    if (name === undefined || !members.has(name)) {
      return block
    }

    return block.replace(`\nversion = "${current}"`, `\nversion = "${next}"`)
  }).join('[[package]]')
}

function replacePackageJson(text: string, current: string, next: string): string {
  const parsed = JSON.parse(text) as { version?: unknown }

  if (parsed.version !== current) {
    return text
  }

  return text.replace(`"version": "${current}"`, `"version": "${next}"`)
}

function replaceBunLock(text: string, current: string, next: string): string {
  const start = text.indexOf('"workspaces"')
  const end = text.indexOf('"packages"')

  if (start === -1 || end === -1 || end < start) {
    fail('bun.lock has no workspaces object before packages. Restore the lockfile.')
  }
  const workspaces = text.slice(start, end).replaceAll(`"version": "${current}"`, `"version": "${next}"`)

  return text.slice(0, start) + workspaces + text.slice(end)
}

function replaceWholeWord(text: string, current: string, next: string): string {
  return text.replace(matchWholeWord(current), next)
}

const RULES: IRule[] = [
  { files: ['Cargo.toml'], rewrite: (text, context) => replaceWorkspacePackage(text, context.current, context.next) },
  { files: ['Cargo.lock'], rewrite: (text, context) => replaceCargoLock(text, context.members, context.current, context.next) },
  { files: ['package.json', '**/package.json'], rewrite: (text, context) => replacePackageJson(text, context.current, context.next) },
  { files: ['bun.lock'], rewrite: (text, context) => replaceBunLock(text, context.current, context.next) },
  { files: ['packages/supabase-pack/supabase/migrations/*.sql', 'crates/kizunasync-cli/tests/golden/*'], rewrite: (text, context) => replaceWholeWord(text, context.current, context.next) },
  { files: ['README.md', 'docs/**/*.md', 'skills/**/*.md', 'packages/*/README.md', 'crates/**/README.md', 'examples/*/README.md'], rewrite: (text, context) => replaceWholeWord(text, context.current, context.next) },
]

function rewriteTracked(path: string, text: string, context: IRewriteContext): string {
  const rule = RULES.find((candidate) => candidate.files.some((pattern) => path === pattern || matchesGlob(path, pattern)))

  if (rule === undefined) {
    return text
  }

  return rule.rewrite(text, context)
}

function planFile(args: { root: string; path: string; current: string; next: string; members: Set<string> }): IPlan | undefined {
  const text = readText(args.root, args.path)

  if (text === undefined) {
    return undefined
  }
  const updated = rewriteTracked(args.path, text, { current: args.current, next: args.next, members: args.members })

  if (updated === text) {
    return undefined
  }

  return { path: args.path, next: updated }
}

function maskThirdPartyPackages(path: string, text: string, members: Set<string>): string {
  if (path === 'bun.lock') {
    const end = text.indexOf('"packages"')

    if (end === -1) {
      return text
    }

    return text.slice(0, end) + text.slice(end).replace(/[^\n]/g, ' ')
  }

  if (path !== 'Cargo.lock') {
    return text
  }

  return text.split('[[package]]').map((block, index) => {
    if (index === 0) {
      return block
    }
    const name = block.match(/\nname = "([^"]+)"/)?.[1]

    if (name !== undefined && members.has(name)) {
      return block
    }

    return block.replace(/[^\n]/g, ' ')
  }).join('[[package]]')
}

function findLeftovers(args: { root: string; files: string[]; current: string; planned: Map<string, string>; members: Set<string> }): string[] {
  const found: string[] = []
  const pattern = matchWholeWord(args.current)

  for (const path of args.files) {
    if (LEFTOVER_SKIP.has(path)) {
      continue
    }
    const raw = args.planned.get(path) ?? readText(args.root, path)

    if (raw === undefined) {
      continue
    }
    const text = maskThirdPartyPackages(path, raw, args.members)
    const lines = text.split('\n')

    for (let index = 0; index < lines.length; index += 1) {
      pattern.lastIndex = 0

      if (pattern.test(lines[index] ?? '')) {
        found.push(`${path}:${index + 1}`)
      }
    }
  }

  return found
}

const { check, version } = parseArgs(process.argv.slice(2))
const root = findRepositoryRoot()
const current = readCurrentVersion(root)

if (version === current) {
  usageAndExit(`version ${version} is already the current version`)
}

const files = listTrackedFiles(root)
const members = readWorkspaceMembers(root)
const plans: IPlan[] = []

for (const path of files) {
  const plan = planFile({ root, path, current, next: version, members })

  if (plan !== undefined) {
    plans.push(plan)
  }
}

for (const plan of plans) {
  console.log(plan.path)
}

if (!check) {
  for (const plan of plans) {
    writeFileSync(join(root, plan.path), plan.next)
  }
}

const planned = new Map(plans.map((plan) => [plan.path, plan.next]))
const remaining = findLeftovers({ root, files, current, planned, members })

if (remaining.length > 0) {
  for (const item of remaining) {
    console.error(item)
  }
  console.error(`The old version ${current} is still written in the lines above. Add a rule for them in scripts/set-version.ts or remove the literal.`)
  process.exit(1)
}
