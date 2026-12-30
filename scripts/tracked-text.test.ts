/// <reference types="bun" />
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { listTrackedFiles, REPO_ROOT } from './lib/repository'

/** A new binary type has to be declared here before the scans skip it. */
const BINARY_EXTENSIONS = new Set(['png', 'jpg', 'ttf', 'woff2', 'jar', 'fixture', 'fixture-wal'])

/** An HMAC-SHA256 signature is 43 characters, the shortest Supabase Auth issues. */
const SIGNED_TOKEN = /eyJ[\w-]*\.eyJ[\w-]*\.[\w-]{43,}/
const LINE_CONTROLS = new Set([0x09, 0x0a, 0x0d])

const FILES = listTrackedFiles()
  .filter((file) => !BINARY_EXTENSIONS.has(file.split('.').at(-1)!))
  .map((file) => ({ file, bytes: readFileSync(join(REPO_ROOT, file)) }))

function findTextFault(bytes: Uint8Array): string | null {
  const offset = bytes.findIndex((byte) => byte < 0x20 && !LINE_CONTROLS.has(byte))

  if (offset !== -1) {
    return `byte 0x${bytes[offset]!.toString(16).padStart(2, '0')} at offset ${offset}`
  }

  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)

    return null
  } catch {
    return 'not valid UTF-8'
  }
}

test('no tracked file holds a signed JSON Web Token', () => {
  expect(FILES.length).toBeGreaterThan(1500)
  expect(FILES.filter(({ bytes }) => SIGNED_TOKEN.test(bytes.toString('latin1'))).map(({ file }) => file)).toEqual([])
})

test('every tracked text file is plain UTF-8 without control characters', () => {
  const faults = FILES.flatMap(({ file, bytes }) => {
    const fault = findTextFault(bytes)

    return fault === null ? [] : [`${file}: ${fault}`]
  })

  expect(faults).toEqual([])
})
