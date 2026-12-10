import type { HostControlSha256 } from './types.js'

/** One portable file under a bundled Skill, addressed relative to its directory. */
export interface WorkbenchSkillResource {
  readonly relative_path: string
  readonly content_digest: HostControlSha256
  readonly byte_size: number
}

/** One requested range of a previously previewed resource. */
export interface WorkbenchSkillResourceRead {
  readonly relative_path: string
  readonly content_digest: HostControlSha256
  readonly offset: number
}

/** Resource manifest or one digest-checked file range. */
export type WorkbenchSkillResources =
  | { readonly kind: 'manifest'; readonly files: readonly WorkbenchSkillResource[]; readonly unavailable_count: number }
  | { readonly kind: 'chunk'; readonly file: WorkbenchSkillResource; readonly offset: number; readonly bytes_base64url: string }

/** Maximum mixed file and directory entries visited for one Skill. */
export const WORKBENCH_SKILL_RESOURCE_MAX_ENTRIES = 128
/** Maximum bytes in one portable Skill resource. */
export const WORKBENCH_SKILL_RESOURCE_MAX_BYTES = 8 * 1024 * 1024
/** Maximum bytes in one resource chunk. */
export const WORKBENCH_SKILL_RESOURCE_CHUNK_BYTES = 32_768

const localOnlyName = /^(?:(?:credentials?|secrets?|id_(?:rsa|ecdsa|ed25519))(?:[._-]|$)|.+\.(?:pem|key|p12|pfx|jks|kdbx)$)/iu
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu

/**
 * Validate a portable bundled Skill path before lookup or crossing the Host protocol.
 * @param value Untrusted relative path.
 * @returns The exact path, or undefined for ambiguous, hidden, or known device-only paths.
 */
export function workbenchSkillResourcePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value, 'utf8') > 256
    || /[\\:<>"|?*\u0000-\u001f\u007f]/u.test(value) || value.toLowerCase() === 'skill.md') return
  const parts = value.split('/')
  if (parts.length > 8 || parts.some(part => !part || part.startsWith('.')
    || /[. ]$/u.test(part) || reserved.test(part) || localOnlyName.test(part))) return
  return value
}
