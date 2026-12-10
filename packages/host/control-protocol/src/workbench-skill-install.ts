import type { HostControlSha256 } from './types.js'
import type { WorkbenchSkillResource } from './workbench-skill-resources.js'

/** A confirmed transfer sends Markdown as file zero and resources in the declared order. */
export type WorkbenchSkillInstallCommand =
  | Readonly<{
    kind: 'begin'
    operation_id: string
    name: string
    target_fingerprint: HostControlSha256
    markdown_digest: HostControlSha256
    markdown_bytes: number
    files: readonly WorkbenchSkillResource[]
  }>
  | Readonly<{ kind: 'write'; operation_id: string; file_index: number; offset: number; bytes_base64url: string }>
  | Readonly<{ kind: 'commit' | 'abort'; operation_id: string }>

/** Acknowledges a bounded transfer or an installation verified by the active Host worker. */
export type WorkbenchSkillInstallResult =
  | Readonly<{ kind: 'started' | 'installed' | 'aborted'; operation_id: string }>
  | Readonly<{ kind: 'staged'; operation_id: string; file_index: number; next_offset: number }>
