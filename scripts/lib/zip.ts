/**
 * Read a ZIP central directory for the Maven and APK checks.
 */

import { readFileSync } from 'node:fs'

export interface IZipEntry {
  name: string
  method: number
  compressedSize: number
  uncompressedSize: number
  localOffset: number
}

function refuse(message: string): never {
  console.error(message)
  process.exit(1)
}

export function findEocd(view: DataView, archive: string): number {
  const start = Math.max(0, view.byteLength - 22 - 65535)

  for (let offset = view.byteLength - 22; offset >= start; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      return offset
    }
  }

  refuse(`${archive}: file is not a ZIP archive. Rebuild the archive.`)
}

export function readCentralDirectory(archive: string): IZipEntry[] {
  const bytes = readFileSync(archive)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const eocd = findEocd(view, archive)
  const count = view.getUint16(eocd + 10, true)
  let offset = view.getUint32(eocd + 16, true)
  const entries: IZipEntry[] = []

  for (let index = 0; index < count; index += 1) {
    if (view.getUint32(offset, true) !== 0x02014b50) {
      refuse(`${archive}: central directory is truncated. Rebuild the archive.`)
    }
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength))

    entries.push({
      name,
      method: view.getUint16(offset + 10, true),
      compressedSize: view.getUint32(offset + 20, true),
      uncompressedSize: view.getUint32(offset + 24, true),
      localOffset: view.getUint32(offset + 42, true),
    })
    offset += 46 + nameLength + extraLength + commentLength
  }

  return entries
}
