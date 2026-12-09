import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { isMap, isScalar, parseDocument } from 'yaml'
import { parseWorkbenchPortableSettings, type WorkbenchPortableSettings } from '@deepseek-ai/dsh-host-control-protocol'
import { HostAuthorityError } from './types.ts'

const MAX_SETTINGS_BYTES = 16 * 1024 * 1024
const PORTABLE_FIELDS = {
  locale: ['locale', 'preference'],
  theme: ['ui-theme', 'preference'],
  textFontSize: ['ui-theme', 'fontSize'],
  codeFontSize: ['ui-theme', 'codeFontSize'],
  terminalFontSize: ['ui-theme', 'terminalFontSize'],
}

/**
 * Extract explicit portable scalar preferences from the owner settings document.
 * @param text - released embedded Host settings document for the active generation.
 * @returns only supported local preferences, in stable field order.
 */
export function projectWorkbenchPortableSettings(text: string): WorkbenchPortableSettings {
  const document = parseDocument(text, { prettyErrors: false, uniqueKeys: true })
  if (document.errors.length > 0 || (document.contents !== null && !isMap(document.contents))) {
    throw new HostAuthorityError('unavailable')
  }
  const settings: WorkbenchPortableSettings = {}
  for (const [key, path] of Object.entries(PORTABLE_FIELDS)) {
    const field = document.getIn(path, true)
    if (!isScalar(field) || field.tag !== undefined) continue
    const value = parseWorkbenchPortableSettings({ [key]: field.value })
    if (value) Object.assign(settings, value)
  }
  return settings
}

/**
 * Read the active generation's materialized owner preferences without booting a worker or reading sibling documents.
 * @param profileRoot - owner-private Profile selected by the authenticated Host.
 * @param generation - already-active persistence generation.
 * @param uid - expected operating-system owner.
 * @param signal - read lifetime.
 * @returns portable preferences from a stable private file.
 */
export async function readWorkbenchPortableSettings(
  profileRoot: string, generation: number, uid: number, signal: AbortSignal,
): Promise<WorkbenchPortableSettings> {
  signal.throwIfAborted()
  const ownerRoot = join(profileRoot, 'migration-owner-state')
  const directory = join(ownerRoot, String(generation))
  for (const path of [profileRoot, ownerRoot, directory]) {
    const metadata = await lstat(path)
    if (!metadata.isDirectory() || metadata.uid !== uid || (metadata.mode & 0o077) !== 0) {
      throw new HostAuthorityError('unavailable')
    }
  }
  const canonical = join(await realpath(profileRoot), 'migration-owner-state', String(generation))
  if (await realpath(directory) !== canonical) throw new HostAuthorityError('unavailable')

  const path = join(directory, 'settings.yaml')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.uid !== BigInt(uid) || before.nlink !== 1n || (before.mode & 0o077n) !== 0n
      || before.size > BigInt(MAX_SETTINGS_BYTES)) throw new HostAuthorityError('unavailable')
    const bytes = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) throw new HostAuthorityError('stale')
      offset += bytesRead
    }
    const after = await lstat(path, { bigint: true })
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
      || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || await realpath(directory) !== canonical) {
      throw new HostAuthorityError('stale')
    }
    signal.throwIfAborted()
    return projectWorkbenchPortableSettings(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } finally { await handle.close() }
}
