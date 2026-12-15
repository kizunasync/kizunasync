import assert from 'node:assert/strict'
import { posix } from 'node:path'
import { describe, test } from 'node:test'
import { listProseLines, listTrackedFiles, readRepoFile } from './repo-files'

/** The ports that only schedule work; every other port does it. */
const HINT_PORTS = ['IConnectivity', 'IForeground', 'IWakeup']
const BRIDGES = [/UniFFI/, /N-API/, /WebAssembly|wasm/i]
const BRIDGE_SENTENCE = /\bbridges\b|^A bridge is\b|\[Bridge\]/
const NUMBERS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']

/** `store-locator.ts` declares `IStoreLocator`. */
function listPorts(): string[] {
  const files = listTrackedFiles().filter((file) => file.startsWith('packages/core/src/ports/') && !file.includes('.test.'))

  return files.map((file) => `I${posix.basename(file, '.ts').split('-').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join('')}`).sort()
}

function listPortRows(file: string): string[][] {
  return readRepoFile(file)
    .split('\n')
    .filter((line) => /^\| `I[A-Z]\w+` \|/.test(line))
    .map((line) => line.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.trim().replaceAll('`', '')))
}

describe('architecture vocabulary', () => {
  test('port tables, port counts and bridge lists match the source tree', () => {
    const ports = listPorts()
    const work = ports.filter((port) => !HINT_PORTS.includes(port))
    const count = (size: number): string => NUMBERS[size] ?? ''

    assert.deepEqual(HINT_PORTS.filter((port) => !ports.includes(port)), [], 'a hint port has no file')

    for (const file of ['docs/resources/architecture.md', 'docs/reference/drivers-and-tck.md']) {
      assert.deepEqual(listPortRows(file).map(([port]) => port).sort(), ports, file)
    }
    for (const [port = '', , kind] of listPortRows('docs/reference/drivers-and-tck.md')) {
      assert.equal(kind, HINT_PORTS.includes(port) ? 'Hint' : 'Work', port)
    }
    const glossary = readRepoFile('docs/resources/glossary.md').toLowerCase()
    const drivers = readRepoFile('docs/reference/drivers-and-tck.md').toLowerCase()

    assert.ok(glossary.includes(`${count(work.length)} do work`), 'glossary.md: work port count')
    assert.ok(glossary.includes(`${count(HINT_PORTS.length)} only hint`), 'glossary.md: hint port count')
    assert.match(glossary, /only hint[^.]*: wake-up, connectivity, and foreground\./, 'glossary.md: hint port names')
    assert.ok(drivers.includes(`${count(ports.length)} interfaces sit on the boundary. ${count(work.length)} `), 'drivers-and-tck.md: port counts')
    assert.ok(drivers.includes(`and ${count(HINT_PORTS.length)} deliver signals`), 'drivers-and-tck.md: signal count')

    const bridgeCrates = listTrackedFiles().filter((file) => /^crates\/[^/]+\/Cargo\.toml$/.test(file) && /crate-type\s*=.*"cdylib"/.test(readRepoFile(file)))

    assert.deepEqual(bridgeCrates.map((file) => posix.dirname(posix.relative('crates', file))).sort(), ['kizunasync-ffi', 'kizunasync-napi', 'kizunasync-wasm'])

    const pages = listTrackedFiles().filter((file) => (file.endsWith('.md') && file !== 'CHANGELOG.md') || file === 'apps/website/app/llms.txt/route.ts')
    const lists = pages.flatMap((file) => listProseLines(readRepoFile(file)).filter(([, line]) => BRIDGE_SENTENCE.test(line) && BRIDGES.filter((bridge) => bridge.test(line)).length >= 2).map(([number, line]) => ({ at: `${file}:${number}`, line })))

    assert.ok(lists.length > 0)
    assert.deepEqual(lists.filter(({ line }) => !BRIDGES.every((bridge) => bridge.test(line))).map(({ at }) => at), [])
  })
})
