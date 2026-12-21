/** Explicit user preferences supported by the Account Workbench portable settings reader. */
export type WorkbenchPortableSettings = Readonly<{
  locale?: 'en' | 'zh'
  theme?: 'light' | 'dark' | 'system'
  textFontSize?: number
  codeFontSize?: number
  terminalFontSize?: number
}>

const fontRanges = {
  textFontSize: [10, 22],
  codeFontSize: [10, 16],
  terminalFontSize: [10, 20],
} as const

/**
 * Decode a portable settings record. Unrecognized fields invalidate the frame.
 * @param value - wire or internal projection value.
 * @returns an independent settings record or undefined for an invalid value.
 */
export function parseWorkbenchPortableSettings(value: unknown): WorkbenchPortableSettings | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: { -readonly [Key in keyof WorkbenchPortableSettings]: WorkbenchPortableSettings[Key] } = {}
  for (const [key, field] of Object.entries(value)) {
    if (key === 'locale') {
      if (field !== 'en' && field !== 'zh') return undefined
      out.locale = field
    } else if (key === 'theme') {
      if (field !== 'light' && field !== 'dark' && field !== 'system') return undefined
      out.theme = field
    } else {
      if (!Object.hasOwn(fontRanges, key)) return undefined
      const size = key as keyof typeof fontRanges
      const [min, max] = fontRanges[size]
      if (typeof field !== 'number' || !Number.isInteger(field) || field < min || field > max) return undefined
      out[size] = field
    }
  }
  return out
}
