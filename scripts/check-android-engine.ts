/**
 * Verify that an APK embeds the current engine, allowing the packager to strip
 * sections that Android does not load into memory.
 *
 * Usage (repository root):
 *   bun scripts/check-android-engine.ts <apk> [--abis arm64-v8a,armeabi-v7a,x86_64]
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { readCentralDirectory, type IZipEntry } from './lib/zip'

const ABIS = { 'arm64-v8a': 183, 'armeabi-v7a': 40, 'x86_64': 62 } as const

type TAbi = keyof typeof ABIS
const REPO_ROOT = resolve(import.meta.dir, '..')
const JNI_DIR = join(REPO_ROOT, 'crates/kizunasync-ffi/bindings/kotlin/engine/src/main/jniLibs')
const PAGE = 16384

interface ILoadableSection {
  name: string
  kind: number
  flags: number
  address: number
  size: number
  digest: string | null
}

function usageAndExit(message?: string): never {
  if (message !== undefined) {
    console.error(message)
  }
  console.error('usage: bun scripts/check-android-engine.ts <apk> [--abis <list separated by commas>]')
  process.exit(2)
}

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function readRequiredBytes(path: string, action: string): Uint8Array {
  if (!existsSync(path)) {
    fail(`${path}: file is missing. ${action}`)
  }

  return readFileSync(path)
}

function parseArgs(argv: string[]): { apk: string; abis: TAbi[] } {
  const apk = argv[0]

  if (apk === undefined) {
    usageAndExit()
  }

  if (argv.length === 1) {
    return { apk, abis: Object.keys(ABIS) as TAbi[] }
  }

  if (argv.length !== 3 || argv[1] !== '--abis' || argv[2] === undefined) {
    usageAndExit()
  }

  const abis = argv[2].split(',').map((value) => value.trim())

  for (const abi of abis) {
    if (!(abi in ABIS)) {
      usageAndExit(`unknown ABI: ${abi}`)
    }
  }

  return { apk, abis: abis as TAbi[] }
}

function readEntryPayload(bytes: Uint8Array, entry: IZipEntry): { data: Uint8Array; dataOffset: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  if (view.getUint32(entry.localOffset, true) !== 0x04034b50) {
    fail(`APK local header for ${entry.name} is missing. Rebuild the APK.`)
  }
  const nameLength = view.getUint16(entry.localOffset + 26, true)
  const extraLength = view.getUint16(entry.localOffset + 28, true)
  const dataOffset = entry.localOffset + 30 + nameLength + extraLength
  const compressed = bytes.subarray(dataOffset, dataOffset + entry.compressedSize)

  if (entry.method === 0) {
    return { data: compressed, dataOffset }
  }

  if (entry.method === 8) {
    return { data: inflateRawSync(compressed), dataOffset }
  }

  fail(`APK entry ${entry.name} uses unsupported compression ${entry.method}. Store or deflate the engine library.`)
}

function hashSection(bytes: Uint8Array, offset: number, size: number): string {
  const hasher = new Bun.CryptoHasher('sha256')

  hasher.update(bytes.subarray(offset, offset + size))

  return hasher.digest('hex')
}

interface IElfHeader {
  phoff: number
  shoff: number
  phsize: number
  phnum: number
  shsize: number
  shnum: number
  namesIndex: number
}

function assertElf(bytes: Uint8Array, origin: string): void {
  if (bytes.length < 52 || bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46 || bytes[5] !== 1 || (bytes[4] !== 1 && bytes[4] !== 2)) {
    fail(`${origin}: expected a little-endian Android ELF library. Rebuild the engine.`)
  }
}

function readElfHeader(view: DataView, bits: number): IElfHeader {
  if (bits === 64) {
    return { phoff: Number(view.getBigUint64(32, true)), shoff: Number(view.getBigUint64(40, true)), phsize: view.getUint16(54, true), phnum: view.getUint16(56, true), shsize: view.getUint16(58, true), shnum: view.getUint16(60, true), namesIndex: view.getUint16(62, true) }
  }

  return { phoff: view.getUint32(28, true), shoff: view.getUint32(32, true), phsize: view.getUint16(42, true), phnum: view.getUint16(44, true), shsize: view.getUint16(46, true), shnum: view.getUint16(48, true), namesIndex: view.getUint16(50, true) }
}

function collectLoadable(bytes: Uint8Array, view: DataView, bits: number, header: IElfHeader): ILoadableSection[] {
  const namesHeader = readSection({ view, bits, shoff: header.shoff, shsize: header.shsize, index: header.namesIndex })
  const names = bytes.subarray(namesHeader.offset, namesHeader.offset + namesHeader.size)
  const image: ILoadableSection[] = []

  for (let index = 0; index < header.shnum; index += 1) {
    const section = readSection({ view, bits, shoff: header.shoff, shsize: header.shsize, index })

    if ((section.flags & 2) === 0) {
      continue
    }

    image.push({
      name: readName(names, section.nameOffset),
      kind: section.kind,
      flags: section.flags,
      address: section.address,
      size: section.size,
      digest: section.kind === 8 ? null : hashSection(bytes, section.offset, section.size),
    })
  }

  return image
}

function readLoadableImage(bytes: Uint8Array, origin: string): { bits: number; machine: number; image: ILoadableSection[] } {
  assertElf(bytes, origin)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const bits = bytes[4] === 2 ? 64 : 32
  const machine = view.getUint16(18, true)
  const header = readElfHeader(view, bits)

  if (header.shnum === 0 || header.namesIndex === 0 || header.namesIndex >= header.shnum) {
    fail(`${origin}: ELF section table is missing or unsupported. Rebuild the engine.`)
  }
  const image = collectLoadable(bytes, view, bits, header)

  if (!image.some((section) => section.name === '.text')) {
    fail(`${origin}: ELF has no executable code (.text). Rebuild the engine.`)
  }

  checkLoadAlignment({ view, bits, machine, header, origin })

  return { bits, machine, image: image.sort((left, right) => left.name.localeCompare(right.name)) }
}

function readSection(args: { view: DataView; bits: number; shoff: number; shsize: number; index: number }): { nameOffset: number; kind: number; flags: number; address: number; offset: number; size: number } {
  const offset = args.shoff + args.index * args.shsize
  const view = args.view

  if (args.bits === 64) {
    return {
      nameOffset: view.getUint32(offset, true),
      kind: view.getUint32(offset + 4, true),
      flags: Number(view.getBigUint64(offset + 8, true)),
      address: Number(view.getBigUint64(offset + 16, true)),
      offset: Number(view.getBigUint64(offset + 24, true)),
      size: Number(view.getBigUint64(offset + 32, true)),
    }
  }

  return {
    nameOffset: view.getUint32(offset, true),
    kind: view.getUint32(offset + 4, true),
    flags: view.getUint32(offset + 8, true),
    address: view.getUint32(offset + 12, true),
    offset: view.getUint32(offset + 16, true),
    size: view.getUint32(offset + 20, true),
  }
}

function readName(names: Uint8Array, offset: number): string {
  let end = offset

  while (end < names.length && names[end] !== 0) {
    end += 1
  }

  return new TextDecoder().decode(names.subarray(offset, end))
}

function checkLoadAlignment(args: { view: DataView; bits: number; machine: number; header: IElfHeader; origin: string }): void {
  if (args.machine !== 62 && args.machine !== 183) {
    return
  }

  for (let index = 0; index < args.header.phnum; index += 1) {
    const offset = args.header.phoff + index * args.header.phsize
    const type = args.view.getUint32(offset, true)
    const align = args.bits === 64 ? Number(args.view.getBigUint64(offset + 48, true)) : args.view.getUint32(offset + 28, true)

    if (type === 1 && align < PAGE) {
      fail(`${args.origin}: 64-bit engine is not aligned for Android 16 KB pages (load alignment ${align}, need 16384). Rebuild with 16 KB ELF alignment.`)
    }
  }
}

function isSameImage(left: ILoadableSection[], right: ILoadableSection[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

const { apk, abis } = parseArgs(process.argv.slice(2))
const apkBytes = readRequiredBytes(apk, 'Build the APK.')
const entries = readCentralDirectory(apk)

for (const abi of abis) {
  const filename = `lib/${abi}/libkizunasync_ffi.so`
  const expectedPath = join(JNI_DIR, abi, 'libkizunasync_ffi.so')
  const expected = readLoadableImage(readRequiredBytes(expectedPath, 'Run bun run cargo:aar.'), expectedPath)
  const entry = entries.find((candidate) => candidate.name === filename)

  if (entry === undefined) {
    fail(`${apk}: missing ${filename}. Package every requested ABI.`)
  }
  const payload = readEntryPayload(apkBytes, entry)
  const actual = readLoadableImage(payload.data, `${apk}:${filename}`)

  if (expected.machine !== ABIS[abi] || actual.machine !== expected.machine || actual.bits !== expected.bits || !isSameImage(actual.image, expected.image)) {
    fail(`${abi}: APK does not contain the freshly built engine. Copy the current jniLibs into the APK.`)
  }

  if ((ABIS[abi] === 62 || ABIS[abi] === 183) && entry.method === 0 && payload.dataOffset % PAGE !== 0) {
    fail(`${abi}: uncompressed engine is not 16 KB aligned in the APK. Pad the ZIP entry to a 16 KB offset.`)
  }
  console.log(`${abi}: current engine verified, including loadable data and page alignment`)
}
