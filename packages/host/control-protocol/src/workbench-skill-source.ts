import type { HostControlSha256 } from './types.js'

/** Local Skill coordinates and the exact Markdown revision seen in preview. */
export interface WorkbenchSkillSelection {
  readonly id: string
  readonly markdown_digest: HostControlSha256
}

/** Local Skill metadata with no device paths or file content. */
export interface WorkbenchSkillEntry extends WorkbenchSkillSelection {
  readonly model_invocable: boolean
  readonly user_invocable: boolean
  readonly has_resources: boolean
}

/** Local Skill preview or a single confirmed read of the selected Markdown revision. */
export type WorkbenchSkillSource =
  | { readonly kind: 'list'; readonly entries: readonly WorkbenchSkillEntry[]; readonly unavailable_count: number }
  | { readonly kind: 'markdown'; readonly entry: WorkbenchSkillEntry; readonly markdown_base64url: string }

/** Maximum number of local Skill entries considered in one preview. */
export const WORKBENCH_SKILL_MAX_ENTRIES = 128
/** Maximum Markdown bytes in a single Host reply. */
export const WORKBENCH_SKILL_MAX_MARKDOWN_BYTES = 32_768

const localId = /^(flat|bundle)-([a-z0-9]+(?:-[a-z0-9]+)*)$/u

/**
 * Parse the existing Host's local Skill identifiers without accepting path components.
 * @param id Untrusted local Skill identifier.
 * @returns The local storage format and base name, or undefined.
 */
export function workbenchSkillLocation(id: unknown): { name: string; bundled: boolean } | undefined {
  if (typeof id !== 'string' || id.length > 71) return
  const [, kind, name] = localId.exec(id) ?? []
  if (!name || name.length > 64) return
  return { name, bundled: kind === 'bundle' }
}
