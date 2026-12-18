/// <reference types="bun" />
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { KSYNC_PALETTE } from './palette'

// MARK: - Tokens declared equal in both encodings

const SHARED_TOKENS = { '--color-site-danger': KSYNC_PALETTE.danger } as const

const themeCss = readFileSync(join(import.meta.dir, 'theme.css'), 'utf8')

// MARK: - OKLCH to sRGB (CSS Color 4)

const encodeSrgb = (linear: number): number => (linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055)

const convertOklch = ([lightness, chroma, hue]: [number, number, number]): number[] => {
  const a = chroma * Math.cos((hue * Math.PI) / 180)
  const b = chroma * Math.sin((hue * Math.PI) / 180)
  const long = (lightness + 0.3963377773761749 * a + 0.2158037573099136 * b) ** 3
  const medium = (lightness - 0.1055613458156586 * a - 0.0638541728258133 * b) ** 3
  const short = (lightness - 0.0894841775298119 * a - 1.2914855480194092 * b) ** 3
  const linear = [
    4.0767416360759574 * long - 3.3077115392580616 * medium + 0.2309699031821044 * short,
    -1.2684379732850317 * long + 2.6097573492876887 * medium - 0.3413193760026573 * short,
    -0.0041960761386756 * long - 0.7034186179359362 * medium + 1.7076146940746117 * short,
  ]

  return linear.map((channel) => Math.round(255 * encodeSrgb(Math.min(1, Math.max(0, channel)))))
}

const readToken = (name: string): [number, number, number] => {
  const match = new RegExp(`${name}: oklch\\(([0-9.]+) ([0-9.]+) ([0-9.]+)\\);`).exec(themeCss)

  if (match === null) {
    throw new Error(`${name} is not an opaque oklch token of theme.css`)
  }

  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

const readHex = (hex: string): number[] => [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16))

const formatHex = (channels: number[]): string => `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`

// MARK: - Tests

describe('the JavaScript palette against the site tokens', () => {
  test('the native danger colour equals the site danger token', () => {
    const gaps = Object.entries(SHARED_TOKENS).flatMap(([name, hex]) => {
      const converted = convertOklch(readToken(name))
      const isClose = readHex(hex).every((channel, index) => Math.abs(channel - converted[index]!) <= 1)

      return isClose ? [] : [`${name} converts to ${formatHex(converted)}, the palette holds ${hex}`]
    })

    expect(gaps).toEqual([])
  })
})
