export type TJsonObject = Record<string, unknown>

export const isObject = (value: unknown): value is TJsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const asObject = (value: unknown): TJsonObject | null => (isObject(value) ? value : null)

export const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

export const asString = (value: unknown): string => (typeof value === 'string' ? value : '')

export const errorText = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)

/** The skip record of a manifest entry with no transcript, or null when it has one. */
export const blockedEntry = (entry: TJsonObject): { status: 'skipped-blocked'; case: string; blocked_on: string[]; reason: string } | null => {
  if (entry.file !== null) {
    return null
  }

  return {
    status: 'skipped-blocked',
    case: asString(entry.id),
    blocked_on: asArray(entry.blocked_on)
      .map(asString)
      .filter((gate) => gate !== ''),
    reason: asArray(entry.notes)
      .map(asString)
      .filter((note) => note !== '')
      .join(' · '),
  }
}
