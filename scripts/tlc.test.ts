import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { readRepoText } from './lib/repository'

const TOOLS = 'packages/protocol/tools'
const RUNNER = readRepoText(`${TOOLS}/run-tlc.sh`)
const CACHE = ['empty', 'stale', 'verified']
const DOWNLOAD = ['offline', 'wrong', 'verified']

test('the TLC download and digest match the documented tool', () => {
  const guide = readRepoText(`${TOOLS}/README.md`)
  const digest = /^EXPECTED_SHA="([0-9a-f]{64})"$/m.exec(RUNNER)?.[1]
  const url = /^TLA_JAR_URL="(https:\/\/github\.com\/tlaplus\/tlaplus\/releases\/download\/v[\d.]+\/tla2tools\.jar)"$/m.exec(RUNNER)?.[1]

  expect(digest).toBeDefined()
  expect(url).toBeDefined()
  expect(guide).toContain(`\`${digest}\``)
  expect(guide).toContain(`\`${url}\``)
})

test('only a verified jar reaches Java and a failed download preserves the cache', () => {
  const digest = createHash('sha256').update('verified').digest('hex')
  const runner = RUNNER.replace(/^EXPECTED_SHA=".*"$/m, `EXPECTED_SHA="${digest}"`)
  const dir = mkdtempSync(join(tmpdir(), 'tlc-'))
  const tools = join(dir, 'tools')
  const modules = join(dir, 'properties/tla')

  try {
    mkdirSync(tools)
    mkdirSync(modules, { recursive: true })
    writeFileSync(join(tools, 'run-tlc.sh'), runner)
    writeFileSync(join(modules, 'case.tla'), '')
    writeFileSync(join(modules, 'case.cfg'), '')
    writeFileSync(join(tools, 'curl'), `#!/bin/sh
echo curl
[ "$DOWNLOAD" != offline ] || exit 22
while [ "$1" != -o ] && [ "$#" -gt 0 ]; do shift; done
[ "$1" = -o ] || exit 23
printf '%s' "$DOWNLOAD" > "$2"
`, { mode: 0o700 })
    writeFileSync(join(tools, 'java'), '#!/bin/sh\ncat "$3"\n', { mode: 0o700 })

    for (const cache of CACHE) {
      for (const download of DOWNLOAD) {
        const jar = join(tools, 'tla2tools.jar')

        if (cache === 'empty') {
          rmSync(jar, { force: true })
        } else {
          writeFileSync(jar, cache)
        }
        const result = spawnSync('bash', [join(tools, 'run-tlc.sh'), 'case'], {
          encoding: 'utf8',
          env: { PATH: `${tools}:/usr/bin:/bin`, DOWNLOAD: download },
        })
        const ok = cache === 'verified' || download === 'verified'
        const stored = existsSync(jar) ? readFileSync(jar, 'utf8') : 'empty'

        expect(result.status).toBe(ok ? 0 : download === 'offline' ? 4 : 5)
        expect(result.stdout).toBe((cache === 'verified' ? '' : 'curl\n') + (ok ? 'verified' : ''))
        expect(stored).toBe(ok ? 'verified' : cache)
        expect(readdirSync(tools).filter((file) => file.includes('.tmp.'))).toEqual([])
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
