/**
 * Build a ZIP archive for the Maven and APK check suites.
 */
import { crc32, deflateRawSync } from 'node:zlib'

export interface IWriteZipEntry {
  name: string
  data: Uint8Array | string
  deflate?: boolean
  extra?: Uint8Array
}

const writeU16 = (value: number): Buffer => {
  const buffer = Buffer.alloc(2)

  buffer.writeUInt16LE(value)

  return buffer
}

const writeU32 = (value: number): Buffer => {
  const buffer = Buffer.alloc(4)

  buffer.writeUInt32LE(value)

  return buffer
}

export function writeZip(entries: IWriteZipEntry[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name)
    const extra = Buffer.from(entry.extra ?? [])
    const raw = typeof entry.data === 'string' ? Buffer.from(entry.data) : Buffer.from(entry.data)
    const payload = entry.deflate === true ? deflateRawSync(raw) : raw
    const method = entry.deflate === true ? 8 : 0
    const crc = crc32(raw)
    const local = Buffer.concat([
      writeU32(0x04034b50), writeU16(20), writeU16(0), writeU16(method), writeU16(0), writeU16(0),
      writeU32(crc), writeU32(payload.length), writeU32(raw.length), writeU16(nameBytes.length), writeU16(extra.length),
      nameBytes, extra, payload,
    ])
    const central = Buffer.concat([
      writeU32(0x02014b50), writeU16(20), writeU16(20), writeU16(0), writeU16(method), writeU16(0), writeU16(0),
      writeU32(crc), writeU32(payload.length), writeU32(raw.length), writeU16(nameBytes.length), writeU16(extra.length), writeU16(0),
      writeU16(0), writeU16(0), writeU32(0), writeU32(offset), nameBytes, extra,
    ])

    locals.push(local)
    centrals.push(central)
    offset += local.length
  }

  const directory = Buffer.concat(centrals)
  const end = Buffer.concat([
    writeU32(0x06054b50), writeU16(0), writeU16(0), writeU16(centrals.length), writeU16(centrals.length),
    writeU32(directory.length), writeU32(offset), writeU16(0),
  ])

  return Buffer.concat([...locals, directory, end])
}
