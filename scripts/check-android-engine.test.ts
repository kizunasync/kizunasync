/// <reference types="bun" />
/**
 * Pins `scripts/check-android-engine.ts`: the APK carries the freshly built
 * engine, comparing only ELF sections Android loads into memory.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, test } from 'bun:test'
import { writeZip, type IWriteZipEntry } from './lib/write-zip'

const SCRIPT = resolve(import.meta.dir, 'check-android-engine.ts')
const JNI = 'crates/kizunasync-ffi/bindings/kotlin/engine/src/main/jniLibs'
const TEMP_ROOTS: string[] = []
const ABIS = [
  { abi: 'arm64-v8a', machine: 183, bits: 64 },
  { abi: 'armeabi-v7a', machine: 40, bits: 32 },
  { abi: 'x86_64', machine: 62, bits: 64 },
] as const

interface IElfOptions {
  bits: 32 | 64
  machine: number
  text?: Uint8Array
  comment?: Uint8Array
  includeText?: boolean
  align?: number
}

const tempRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'check-android-engine-'))

  TEMP_ROOTS.push(root)
  mkdirSync(join(root, 'scripts'), { recursive: true })
  mkdirSync(join(root, 'scripts/lib'), { recursive: true })
  copyFileSync(SCRIPT, join(root, 'scripts/check-android-engine.ts'))
  copyFileSync(resolve(import.meta.dir, 'lib/zip.ts'), join(root, 'scripts/lib/zip.ts'))

  return root
}

const u16 = (value: number): Buffer => {
  const buffer = Buffer.alloc(2)

  buffer.writeUInt16LE(value)

  return buffer
}

const u32 = (value: number): Buffer => {
  const buffer = Buffer.alloc(4)

  buffer.writeUInt32LE(value)

  return buffer
}

const u64 = (value: number): Buffer => {
  const buffer = Buffer.alloc(8)

  buffer.writeBigUInt64LE(BigInt(value))

  return buffer
}

const buildElf = (options: IElfOptions): Buffer => {
  const bits = options.bits
  const includeText = options.includeText ?? true
  const text = Buffer.from(options.text ?? Buffer.from('engine-code'))
  const comment = Buffer.from(options.comment ?? Buffer.from('stripped'))
  const align = options.align ?? (bits === 64 ? 16384 : 4096)
  const names = includeText ? Buffer.from('\0.text\0.comment\0.shstrtab\0') : Buffer.from('\0.comment\0.shstrtab\0')
  const ehdrSize = bits === 64 ? 64 : 52
  const phdrSize = bits === 64 ? 56 : 32
  const shdrSize = bits === 64 ? 64 : 40
  const phoff = ehdrSize
  const textOff = ehdrSize + phdrSize
  const commentOff = textOff + (includeText ? text.length : 0)
  const namesOff = commentOff + comment.length
  const shoff = namesOff + names.length
  const shnum = includeText ? 4 : 3
  const shstrndx = includeText ? 3 : 2
  const header = Buffer.alloc(ehdrSize)

  header.write('\x7fELF', 0, 'ascii')
  header[4] = bits === 64 ? 2 : 1
  header[5] = 1
  header[6] = 1
  header.writeUInt16LE(3, 16)
  header.writeUInt16LE(options.machine, 18)
  header.writeUInt32LE(1, 20)

  if (bits === 64) {
    header.writeBigUInt64LE(BigInt(phoff), 32)
    header.writeBigUInt64LE(BigInt(shoff), 40)
    header.writeUInt16LE(ehdrSize, 52)
    header.writeUInt16LE(phdrSize, 54)
    header.writeUInt16LE(1, 56)
    header.writeUInt16LE(shdrSize, 58)
    header.writeUInt16LE(shnum, 60)
    header.writeUInt16LE(shstrndx, 62)
  } else {
    header.writeUInt32LE(phoff, 28)
    header.writeUInt32LE(shoff, 32)
    header.writeUInt16LE(ehdrSize, 40)
    header.writeUInt16LE(phdrSize, 42)
    header.writeUInt16LE(1, 44)
    header.writeUInt16LE(shdrSize, 46)
    header.writeUInt16LE(shnum, 48)
    header.writeUInt16LE(shstrndx, 50)
  }

  const phdr = bits === 64
    ? Buffer.concat([u32(1), u32(5), u64(0), u64(0), u64(0), u64(shoff), u64(shoff), u64(align)])
    : Buffer.concat([u32(1), u32(0), u32(0), u32(0), u32(shoff), u32(shoff), u32(5), u32(align)])

  const section = (name: number, type: number, flags: number, addr: number, offset: number, size: number): Buffer => {
    if (bits === 64) {
      return Buffer.concat([u32(name), u32(type), u64(flags), u64(addr), u64(offset), u64(size), u32(0), u32(0), u64(1), u64(0)])
    }

    return Buffer.concat([u32(name), u32(type), u32(flags), u32(addr), u32(offset), u32(size), u32(0), u32(0), u32(1), u32(0)])
  }

  const sections = [section(0, 0, 0, 0, 0, 0)]

  if (includeText) {
    sections.push(section(1, 1, 6, 0, textOff, text.length))
    sections.push(section(7, 1, 0, 0, commentOff, comment.length))
    sections.push(section(16, 3, 0, 0, namesOff, names.length))
  } else {
    sections.push(section(1, 1, 0, 0, commentOff, comment.length))
    sections.push(section(10, 3, 0, 0, namesOff, names.length))
  }

  return Buffer.concat([header, phdr, includeText ? text : Buffer.alloc(0), comment, names, ...sections])
}

const alignedExtra = (name: string, localOffset: number): Buffer => {
  const need = (16384 - ((localOffset + 30 + Buffer.byteLength(name)) % 16384)) % 16384

  return Buffer.alloc(need)
}

const writeEngineTree = (root: string, mutate?: (abi: string, elf: Buffer) => Buffer): Record<string, Buffer> => {
  const libraries: Record<string, Buffer> = {}

  for (const { abi, machine, bits } of ABIS) {
    const elf = mutate?.(abi, buildElf({ bits, machine })) ?? buildElf({ bits, machine })
    const directory = join(root, JNI, abi)

    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'libkizunasync_ffi.so'), elf)
    libraries[abi] = elf
  }

  return libraries
}

const writeApk = (root: string, libraries: Record<string, Buffer>, options: { omit?: string; unaligned?: boolean; deflate?: boolean } = {}): string => {
  const entries: IWriteZipEntry[] = [{ name: 'AndroidManifest.xml', data: Buffer.from('<manifest/>') }]
  let offset = 0
  const manifestLocal = 30 + Buffer.byteLength('AndroidManifest.xml') + Buffer.byteLength('<manifest/>')

  offset = manifestLocal

  for (const { abi } of ABIS) {
    if (abi === options.omit) {
      continue
    }

    const name = `lib/${abi}/libkizunasync_ffi.so`
    const extra = options.unaligned === true ? Buffer.alloc(0) : alignedExtra(name, offset)
    const data = libraries[abi]!
    const deflate = options.deflate === true && abi === 'armeabi-v7a'
    const payload = deflate ? deflateRawSync(data) : data

    entries.push({ name, data, extra, deflate })
    offset += 30 + Buffer.byteLength(name) + extra.length + payload.length
  }

  const apk = join(root, 'app.apk')

  writeFileSync(apk, writeZip(entries))

  return apk
}

const runCheck = (root: string, apk: string, extra: string[] = []): { status: number | null; stdout: string; stderr: string } => {
  const result = spawnSync('bun', [join(root, 'scripts/check-android-engine.ts'), apk, ...extra], {
    cwd: root,
    encoding: 'utf8',
  })

  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

afterEach(() => {
  for (const root of TEMP_ROOTS.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('android engine check', () => {
  test('an APK whose loaded ELF sections match jniLibs is accepted, including a deflated 32-bit entry', () => {
    const root = tempRoot()
    const libraries = writeEngineTree(root)
    const apk = writeApk(root, libraries, { deflate: true })
    const run = runCheck(root, apk)

    expect(run.status).toBe(0)
    expect(run.stdout).toContain('arm64-v8a')
    expect(run.stdout).toContain('armeabi-v7a')
    expect(run.stdout).toContain('x86_64')
  })

  test('--abis checks only the named ABI', () => {
    const root = tempRoot()
    const libraries = writeEngineTree(root)
    const apk = writeApk(root, libraries, { omit: 'x86_64' })
    const run = runCheck(root, apk, ['--abis', 'arm64-v8a,armeabi-v7a'])

    expect(run.status).toBe(0)
  })

  test('a missing ABI is refused', () => {
    const root = tempRoot()
    const libraries = writeEngineTree(root)
    const apk = writeApk(root, libraries, { omit: 'arm64-v8a' })
    const run = runCheck(root, apk)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('arm64-v8a')
  })

  test('a wrong ELF machine number is refused', () => {
    const root = tempRoot()
    const libraries = writeEngineTree(root, (abi, elf) => {
      if (abi !== 'arm64-v8a') {
        return elf
      }

      return buildElf({ bits: 64, machine: 3 })
    })
    const apk = writeApk(root, libraries)
    const run = runCheck(root, apk)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('arm64-v8a')
  })

  test('a changed byte in a loaded section is refused', () => {
    const root = tempRoot()
    const libraries = writeEngineTree(root)
    const changed = Buffer.from(libraries['arm64-v8a']!)

    changed[120] = (changed[120] ?? 0) ^ 0xff
    libraries['arm64-v8a'] = changed
    const apk = writeApk(root, libraries)
    const run = runCheck(root, apk)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('arm64-v8a')
  })

  test('a missing .text section is refused', () => {
    const root = tempRoot()
    const libraries = writeEngineTree(root, (abi, elf) => {
      if (abi !== 'x86_64') {
        return elf
      }

      return buildElf({ bits: 64, machine: 62, includeText: false })
    })
    const apk = writeApk(root, libraries)
    const run = runCheck(root, apk)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('.text')
  })

  test('a 4 KB load alignment on a 64-bit ABI is refused', () => {
    const root = tempRoot()
    const libraries = writeEngineTree(root, (abi, elf) => {
      if (abi !== 'arm64-v8a') {
        return elf
      }

      return buildElf({ bits: 64, machine: 183, align: 4096 })
    })
    const apk = writeApk(root, libraries)
    const run = runCheck(root, apk)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('16384')
  })

  test('an uncompressed 64-bit entry whose data offset is not a multiple of 16 KB is refused', () => {
    const root = tempRoot()
    const libraries = writeEngineTree(root)
    const apk = writeApk(root, libraries, { unaligned: true })
    const run = runCheck(root, apk)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('16 KB')
  })

  test('a difference in a section that is not loaded still passes', () => {
    const root = tempRoot()
    const libraries = writeEngineTree(root)
    const original = libraries['arm64-v8a']!
    const changedComment = buildElf({ bits: 64, machine: 183, comment: Buffer.from('other-debug') })

    expect(changedComment.equals(original)).toBe(false)
    libraries['arm64-v8a'] = changedComment
    writeFileSync(join(root, JNI, 'arm64-v8a/libkizunasync_ffi.so'), original)
    const apk = writeApk(root, libraries)
    const run = runCheck(root, apk)

    expect(run.status).toBe(0)
  })

  test('a missing APK is refused', () => {
    const root = tempRoot()
    const run = runCheck(root, join(root, 'missing.apk'))

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('file is missing. Build the APK.')
  })

  test('wrong usage exits 2', () => {
    const root = tempRoot()
    const result = spawnSync('bun', [join(root, 'scripts/check-android-engine.ts')], { encoding: 'utf8' })

    expect(result.status).toBe(2)
  })
})
