/** Portable pins declared by a local Profile. */
export interface WorkbenchPluginPin {
  readonly name: string
  readonly version: string
  readonly source: 'npm' | 'bundled'
  readonly enabled?: boolean
}

/** Bounded plugin selections and the count of selected sources that cannot be transferred. */
export interface WorkbenchPluginState {
  readonly plugins: readonly WorkbenchPluginPin[]
  readonly unavailable_count: number
}

const namePattern = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u
const versionPattern = new RegExp('^(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)'
  + '(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$', 'u')

/**
 * Validate one portable dependency pin for Account Workbench.
 * @param input Untrusted plugin pin.
 * @returns Exact portable fields, or undefined for invalid values or extra keys.
 */
export function parseWorkbenchPluginPin(input: unknown): WorkbenchPluginPin | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const row = input as Record<string, unknown>
  const { name, version, source, enabled } = row
  if (Object.keys(row).length !== (Object.hasOwn(row, 'enabled') ? 4 : 3)
    || typeof name !== 'string' || name.length > 214 || !namePattern.test(name)
    || typeof version !== 'string' || version.length > 64 || !versionPattern.test(version)
    || (source !== 'npm' && source !== 'bundled')
    || (Object.hasOwn(row, 'enabled') && typeof enabled !== 'boolean')) return
  return { name, version, source, ...(typeof enabled === 'boolean' ? { enabled } : {}) }
}

/**
 * Validate the bounded Account Workbench plugin state payload.
 * @param input Untrusted plugin state.
 * @returns Validated state in unique package-name order, or undefined.
 */
export function parseWorkbenchPluginState(input: unknown): WorkbenchPluginState | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const row = input as Record<string, unknown>
  const { plugins, unavailable_count: unavailable } = row
  if (Object.keys(row).length !== 2 || !Array.isArray(plugins) || typeof unavailable !== 'number'
    || !Number.isSafeInteger(unavailable) || unavailable < 0 || plugins.length + unavailable > 128) return
  const validated: WorkbenchPluginPin[] = []
  let previous = ''
  for (const raw of plugins as unknown[]) {
    const pin = parseWorkbenchPluginPin(raw)
    if (!pin || pin.name <= previous) return
    validated.push(pin)
    previous = pin.name
  }
  return { plugins: validated, unavailable_count: unavailable }
}
