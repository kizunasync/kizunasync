/// <reference types="bun" />
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test } from 'bun:test'
import { build } from 'esbuild'
import { main } from './main'

describe('kizunasync cli shim', () => {
  let tempRoot: string

  afterEach(() => {
    if (tempRoot !== undefined) {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test('exits 2 with build hint when binary is missing', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'kizunasync-shim-'))
    const code = main([], {
      env: {},
      cwd: tempRoot,
      shimEntry: join(tempRoot, 'main.js'),
      exec: () => {
        throw new Error('must not exec')
      },
    })

    expect(code).toBe(2)
  })

  test('the launcher runs through every kind of link npm and people make to it', async () => {
    // The real path, so that only the ways below go through a link: the system temporary directory is itself one on macOS.
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'kizunasync-shim-')))
    const stub = join(tempRoot, 'stub')

    writeFileSync(stub, '#!/bin/sh\nprintf \'%s\\n\' "$@"\nexit 7\n')
    chmodSync(stub, 0o755)

    // The options `scripts/build.ts` bundles the published launcher with.
    const launcher = join(tempRoot, 'dist', 'main.js')

    await build({
      entryPoints: [fileURLToPath(new URL('./main.ts', import.meta.url))],
      outfile: launcher,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      banner: { js: '#!/usr/bin/env node\n' },
      logLevel: 'silent',
    })
    writeFileSync(join(tempRoot, 'package.json'), '{ "type": "module" }')
    mkdirSync(join(tempRoot, 'bin'))
    symlinkSync(launcher, join(tempRoot, 'absolute-link.js'))
    symlinkSync('dist/main.js', join(tempRoot, 'relative-link.js'))
    symlinkSync('../dist/main.js', join(tempRoot, 'bin', 'kizunasync'))
    symlinkSync(join(tempRoot, 'bin', 'kizunasync'), join(tempRoot, 'link-to-link'))
    symlinkSync(join(tempRoot, 'dist'), join(tempRoot, 'linked-dist'))

    const ways = {
      'absolute path': launcher,
      'relative path': 'dist/main.js',
      'absolute link': join(tempRoot, 'absolute-link.js'),
      'relative link': join(tempRoot, 'relative-link.js'),
      'link without an extension': join(tempRoot, 'bin', 'kizunasync'),
      'link to a link': join(tempRoot, 'link-to-link'),
      'linked parent directory': join(tempRoot, 'linked-dist', 'main.js'),
    }

    // Node, as published: it resolves the module's real path and keeps `argv[1]` as typed.
    const runs = await Promise.all(
      Object.entries(ways).map(async ([way, entry]) => {
        const child = Bun.spawn(['node', entry, '--help', 'status'], { cwd: tempRoot, env: { PATH: process.env.PATH, KSYNC_BIN: stub }, stdout: 'pipe' })
        const [printed, exit] = await Promise.all([new Response(child.stdout).text(), child.exited])

        return { way, exit, printed }
      }),
    )

    expect(runs).toEqual(Object.keys(ways).map((way) => ({ way, exit: 7, printed: '--help\nstatus\n' })))
  })

  test('hands the binary the pack this package ships when KSYNC_PACK_DIR is unset', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'kizunasync-shim-'))
    const bin = join(tempRoot, 'kizunasync')

    touch(bin)

    const shipped = fileURLToPath(new URL('../pack', import.meta.url))

    expect(packDirSeen({ KSYNC_BIN: bin })).toBe(shipped)
    expect(packDirSeen({ KSYNC_BIN: bin, KSYNC_PACK_DIR: '' })).toBe(shipped)
  })

  test('keeps a KSYNC_PACK_DIR the user set', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'kizunasync-shim-'))
    const bin = join(tempRoot, 'kizunasync')

    touch(bin)

    expect(packDirSeen({ KSYNC_BIN: bin, KSYNC_PACK_DIR: '/opt/kizunasync/pack' })).toBe('/opt/kizunasync/pack')
  })

  test('marks the child so a shim it starts refuses instead of starting another', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'kizunasync-shim-'))
    const bin = join(tempRoot, 'kizunasync')

    touch(bin)

    let childEnv: NodeJS.ProcessEnv = {}

    main([], {
      env: { KSYNC_BIN: bin },
      packDir: tempRoot,
      exec: (_binary, _argv, options) => {
        childEnv = options.env

        return { status: 0, signal: null }
      },
    })

    const code = main([], {
      env: childEnv,
      exec: () => {
        throw new Error('must not exec')
      },
    })

    expect(childEnv.KSYNC_SHIM_ACTIVE).toBe('1')
    expect(code).toBe(2)
  })

  test('maps SIGINT to exit 130', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'kizunasync-shim-'))
    const bin = join(tempRoot, 'kizunasync')

    touch(bin)

    const code = main([], {
      env: { KSYNC_BIN: bin },
      cwd: tempRoot,
      exec: () => ({ status: null, signal: 'SIGINT' }),
    })

    expect(code).toBe(130)
  })
})

function touch(path: string): void {
  writeFileSync(path, '')
  chmodSync(path, 0o755)
}

/** The `KSYNC_PACK_DIR` the binary is started with, for a shim run over `env`. */
function packDirSeen(env: NodeJS.ProcessEnv): string | undefined {
  let seen: string | undefined

  main([], {
    env,
    exec: (_binary, _argv, options) => {
      seen = options.env.KSYNC_PACK_DIR

      return { status: 0, signal: null }
    },
  })

  return seen
}
