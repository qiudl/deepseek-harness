/** Bounded transfer frames for one live, Account-bound private-twin invocation. */
export const PRIVATE_TWIN_CONTROL_CHUNK_BYTES = 24 * 1024
/** Maximum serialized tool request, including JSON escaping. */
export const PRIVATE_TWIN_CONTROL_REQUEST_BYTES = 6 * 32_000 + 8192
/** Maximum serialized tool result, including JSON escaping. */
export const PRIVATE_TWIN_CONTROL_RESULT_BYTES = 6 * 128 * 1024 + 8192

/** Maximum serialized result consumed by a receipt-bound native tool. */
export const PRIVATE_TWIN_EXECUTION_RESULT_BYTES = 65_536
/** Maximum serialized size of one private Workbench session snapshot. */
export const PRIVATE_TWIN_NATIVE_SNAPSHOT_BYTES = 1_048_576
/** Maximum serialized portable history, including JSON escaping and its scope metadata. */
export const PRIVATE_TWIN_RUN_HISTORY_BYTES = 6 * 65_536 + 8192
/** Preset for the dedicated native Workbench session associated with one receipt. */
export const PRIVATE_TWIN_WORKBENCH_PRESET = 'private-workbench-turn'

interface PrivateTwinTransfer {
  readonly ticket: string
  readonly total_bytes: number
  readonly digest: string
}

/** Main requests one claim, ticket check, request chunk, or result upload. */
export type HostPrivateTwinCommand =
  | { readonly operation: 'claim'; readonly slarkRead?: true }
  | { readonly operation: 'execution-bind'; readonly receipt: string; readonly presetId: string; readonly allowFile: boolean }
  | { readonly operation: 'execution-claim'; readonly receipt: string }
  | { readonly operation: 'execution-release'; readonly receipt: string }
  | { readonly operation: 'execution-session-prepare'; readonly receipt: string }
  | ({ readonly operation: 'execution-session-history'; readonly receipt: string; readonly offset: number; readonly bytes: string } & PrivateTwinTransfer)
  | { readonly operation: 'execution-session-prompt'; readonly receipt: string; readonly encoded_content: string }
  | { readonly operation: 'execution-session-snapshot'; readonly receipt: string }
  | { readonly operation: 'execution-session-read'; readonly ticket: string; readonly offset: number }
  | { readonly operation: 'execution-read'; readonly ticket: string; readonly offset: number }
  | ({ readonly operation: 'execution-finish'; readonly offset: number; readonly bytes: string } & PrivateTwinTransfer)
  | { readonly operation: 'main-bot' }
  | { readonly operation: 'project-role'; readonly botId: string }
  | { readonly operation: 'check'; readonly ticket: string }
  | { readonly operation: 'read'; readonly ticket: string; readonly offset: number }
  | ({ readonly operation: 'finish'; readonly offset: number; readonly bytes: string } & PrivateTwinTransfer)

/** Committed home Bot and its current private Session for one Profile. */
export type HostPrivateTwinMainBot = Readonly<{
  revision: number
  botId: string
  sessionId: string
}>

/** Main-private portable history for one account run at a fixed conversation head. */
export type HostPrivateTwinRunHistory = Readonly<{
  workbenchId: string
  conversationId: string
  generation: string
  headRevision: string
  leaseEpoch: string
  expiresAtMs: number
  historyTruncated: boolean
  history: readonly Readonly<{ role: 'user' | 'assistant'; content: string }>[]
}>

/** Project binding proof for one Bot, scoped to its committed home assignments. */
export type HostPrivateTwinProjectRole = Readonly<{
  botId: string
  isHome: boolean
  lastHomeAssignmentId: string | null
}>

/** Host returns a ticket state, claim metadata, or one request fragment. */
export type HostPrivateTwinResult =
  | { readonly state: 'idle' }
  | { readonly state: 'execution-bound'; readonly profile_id: string; readonly receipt: string; readonly allowFile: boolean }
  | { readonly state: 'execution-released'; readonly profile_id: string; readonly receipt: string }
  | {
    readonly state: 'execution-session-prepared' | 'execution-session-accepted' | 'execution-session-absent'
    readonly profile_id: string
    readonly receipt: string
  }
  | ({ readonly state: 'execution-session-snapshot'; readonly profile_id: string; readonly receipt: string } & PrivateTwinTransfer)
  | { readonly state: 'main-bot'; readonly profile_id: string; readonly bot: HostPrivateTwinMainBot }
  | { readonly state: 'project-role'; readonly profile_id: string; readonly role: HostPrivateTwinProjectRole }
  | ({ readonly state: 'claimed'; readonly profile_id: string } & PrivateTwinTransfer)
  | { readonly state: 'current'; readonly ticket: string }
  | { readonly state: 'chunk'; readonly ticket: string; readonly offset: number; readonly bytes: string }
  | { readonly state: 'staged'; readonly ticket: string; readonly next_offset: number }
  | { readonly state: 'completed'; readonly ticket: string }

const profileIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

const invalid = (): never => { throw Error('invalid_host_private_twin_frame') }
const presetPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u
const homeAssignmentPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

function executionReceipt(value: unknown): string {
  if (typeof value !== 'string' || homeAssignmentPattern.exec(value)?.[0] !== value) return invalid()
  return value
}

function profileId(value: unknown): string {
  if (typeof value !== 'string' || profileIdPattern.exec(value)?.[0] !== value) return invalid()
  return value
}

function parseBotId(value: unknown): string {
  if (typeof value !== 'string' || /^[A-Za-z0-9_-]{1,200}$/u.exec(value)?.[0] !== value) return invalid()
  return value
}

function record(value: unknown, fields?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return invalid()
  const keys = Reflect.ownKeys(value)
  if (fields && (keys.length !== fields.length || fields.some(key => !keys.includes(key)))) return invalid()
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(value, key)
    if (typeof key !== 'string' || !d?.enumerable || !('value' in d)) return invalid()
  }
  return value as Record<string, unknown>
}

function base64(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value.length || value.length > Math.ceil(max * 4 / 3)) return invalid()
  const decoded = Buffer.from(value, 'base64url')
  if (!decoded.length || decoded.length > max || decoded.toString('base64url') !== value) return invalid()
  return value
}

function ticket(value: unknown): string {
  const selected = base64(value, 32)
  return selected.length === 43 ? selected : invalid()
}

function bounded(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return invalid()
  return value
}

function transfer(row: Record<string, unknown>, max: number): PrivateTwinTransfer {
  if (typeof row.digest !== 'string' || /^[a-f0-9]{64}$/u.exec(row.digest)?.[0] !== row.digest) return invalid()
  return { ticket: ticket(row.ticket), total_bytes: bounded(row.total_bytes, 1, max), digest: row.digest }
}

/**
 * Validate the portable user and assistant text and its run scope.
 * @param value - Untrusted history payload.
 * @returns A detached history with its conversation head and lease.
 */
export function parseHostPrivateTwinRunHistory(value: unknown): HostPrivateTwinRunHistory {
  const row = record(value, ['workbenchId', 'conversationId', 'generation', 'headRevision', 'leaseEpoch',
    'expiresAtMs', 'historyTruncated', 'history'])
  const { generation, headRevision, leaseEpoch, historyTruncated, history } = row
  if (typeof generation !== 'string' || /^[1-9][0-9]{0,18}$/u.exec(generation)?.[0] !== generation ||
      typeof headRevision !== 'string' || /^(0|[1-9][0-9]{0,18})$/u.exec(headRevision)?.[0] !== headRevision ||
      typeof leaseEpoch !== 'string' || /^[1-9][0-9]{0,18}$/u.exec(leaseEpoch)?.[0] !== leaseEpoch ||
      typeof historyTruncated !== 'boolean' || !Array.isArray(history) || history.length > 32) return invalid()
  let totalBytes = 0
  const messages = Array.from(history, (entry: unknown): HostPrivateTwinRunHistory['history'][number] => {
    const { role, content } = record(entry, ['role', 'content'])
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string' || !content.trim() || content.includes('\0'))
      return invalid()
    const bytes = Buffer.from(content, 'utf8')
    totalBytes += bytes.length
    if (bytes.length > 32_768 || totalBytes > 65_536 || bytes.toString('utf8') !== content) return invalid()
    return { role, content }
  })
  return { workbenchId: profileId(row.workbenchId), conversationId: profileId(row.conversationId),
    generation, headRevision, leaseEpoch, expiresAtMs: bounded(row.expiresAtMs, 1, Number.MAX_SAFE_INTEGER),
    historyTruncated, history: messages }
}

/**
 * Validate a bounded transfer command.
 * @param value - Untrusted control frame payload.
 * @returns A detached command with an exact shape.
 */
export function parseHostPrivateTwinCommand(value: unknown): HostPrivateTwinCommand {
  const row = record(value)
  const { operation } = row
  switch (operation) {
    case 'claim':
      if (Object.hasOwn(row, 'slarkRead')) {
        record(row, ['operation', 'slarkRead'])
        if (row.slarkRead !== true) return invalid()
        return { operation, slarkRead: true }
      }
      record(row, ['operation'])
      return { operation }
    case 'main-bot':
      record(row, ['operation'])
      return { operation }
    case 'execution-bind': {
      record(row, ['operation', 'receipt', 'presetId', 'allowFile'])
      const { presetId, allowFile } = row
      if (typeof presetId !== 'string' || presetPattern.exec(presetId)?.[0] !== presetId ||
          typeof allowFile !== 'boolean') return invalid()
      return { operation, receipt: executionReceipt(row.receipt), presetId, allowFile }
    }
    case 'execution-claim': case 'execution-release': case 'execution-session-prepare': case 'execution-session-snapshot':
      record(row, ['operation', 'receipt'])
      return { operation, receipt: executionReceipt(row.receipt) }
    case 'execution-session-prompt': {
      record(row, ['operation', 'receipt', 'encoded_content'])
      const encoded_content = base64(row.encoded_content, 32000)
      const bytes = Buffer.from(encoded_content, 'base64url')
      const content = bytes.toString('utf8')
      if (!content.trim() || content.includes('\0') || !Buffer.from(content, 'utf8').equals(bytes)) return invalid()
      return { operation, receipt: executionReceipt(row.receipt), encoded_content }
    }
    case 'execution-session-history': {
      record(row, ['operation', 'receipt', 'ticket', 'total_bytes', 'digest', 'offset', 'bytes'])
      const header = transfer(row, PRIVATE_TWIN_RUN_HISTORY_BYTES)
      const offset = bounded(row.offset, 0, header.total_bytes - 1)
      const bytes = base64(row.bytes, Math.min(PRIVATE_TWIN_CONTROL_CHUNK_BYTES, header.total_bytes - offset))
      return { operation, receipt: executionReceipt(row.receipt), ...header, offset, bytes }
    }
    case 'project-role':
      record(row, ['operation', 'botId'])
      return { operation, botId: parseBotId(row.botId) }
    case 'check':
      record(row, ['operation', 'ticket'])
      return { operation, ticket: ticket(row.ticket) }
    case 'read': case 'execution-read':
      record(row, ['operation', 'ticket', 'offset'])
      return { operation, ticket: ticket(row.ticket), offset: bounded(row.offset, 0, PRIVATE_TWIN_CONTROL_REQUEST_BYTES - 1) }
    case 'execution-session-read':
      record(row, ['operation', 'ticket', 'offset'])
      return { operation, ticket: ticket(row.ticket), offset: bounded(row.offset, 0, PRIVATE_TWIN_NATIVE_SNAPSHOT_BYTES - 1) }
    case 'finish': case 'execution-finish': {
      record(row, ['operation', 'ticket', 'offset', 'total_bytes', 'digest', 'bytes'])
      const header = transfer(row, operation === 'finish' ? PRIVATE_TWIN_CONTROL_RESULT_BYTES : PRIVATE_TWIN_EXECUTION_RESULT_BYTES)
      const offset = bounded(row.offset, 0, header.total_bytes - 1)
      const bytes = base64(row.bytes, Math.min(PRIVATE_TWIN_CONTROL_CHUNK_BYTES, header.total_bytes - offset))
      return { operation, ...header, offset, bytes }
    }
    default: return invalid()
  }
}

/**
 * Validate the committed Bot chat snapshot returned by a Profile worker.
 * @param value - Untrusted worker or Host response.
 * @returns Its roster revision, Bot ID, and current private Session ID.
 */
export function parseHostPrivateTwinMainBot(value: unknown): HostPrivateTwinMainBot {
  const row = record(value, ['revision', 'botId', 'sessionId'])
  const botId = parseBotId(row.botId)
  const { sessionId } = row
  if (typeof sessionId !== 'string' || /^[!-~]{1,256}$/u.exec(sessionId)?.[0] !== sessionId ||
      /[/\\]/u.test(sessionId) || sessionId === '.' || sessionId === '..') return invalid()
  return { revision: bounded(row.revision, 1, Number.MAX_SAFE_INTEGER), botId, sessionId }
}

/** Validate the committed project role returned by a Profile worker.
 * @param value - Untrusted worker or Host response.
 * @returns The owner's Bot role and opaque last home assignment.
 */
export function parseHostPrivateTwinProjectRole(value: unknown): HostPrivateTwinProjectRole {
  const row = record(value, ['botId', 'isHome', 'lastHomeAssignmentId'])
  const { isHome, lastHomeAssignmentId } = row
  if (typeof isHome !== 'boolean' || (lastHomeAssignmentId !== null &&
      (typeof lastHomeAssignmentId !== 'string' || homeAssignmentPattern.exec(lastHomeAssignmentId)?.[0] !== lastHomeAssignmentId)))
    return invalid()
  return { botId: parseBotId(row.botId), isHome, lastHomeAssignmentId }
}

/**
 * Validate a bounded transfer response received over the control connection.
 * @param value - Untrusted response payload.
 * @returns A detached response with an exact shape.
 */
export function parseHostPrivateTwinResult(value: unknown): HostPrivateTwinResult {
  const row = record(value)
  const { state } = row
  switch (state) {
    case 'idle':
      record(row, ['state'])
      return { state }
    case 'execution-bound':
      record(row, ['state', 'profile_id', 'receipt', 'allowFile'])
      if (typeof row.allowFile !== 'boolean') return invalid()
      return { state, profile_id: profileId(row.profile_id), receipt: executionReceipt(row.receipt), allowFile: row.allowFile }
    case 'execution-released': case 'execution-session-prepared':
    case 'execution-session-accepted': case 'execution-session-absent':
      record(row, ['state', 'profile_id', 'receipt'])
      return { state, profile_id: profileId(row.profile_id), receipt: executionReceipt(row.receipt) }
    case 'execution-session-snapshot':
      record(row, ['state', 'profile_id', 'receipt', 'ticket', 'total_bytes', 'digest'])
      return { state, profile_id: profileId(row.profile_id), receipt: executionReceipt(row.receipt),
        ...transfer(row, PRIVATE_TWIN_NATIVE_SNAPSHOT_BYTES) }
    case 'main-bot': {
      record(row, ['state', 'profile_id', 'bot'])
      const { profile_id } = row
      if (typeof profile_id !== 'string' || profileIdPattern.exec(profile_id)?.[0] !== profile_id)
        return invalid()
      return { state, profile_id, bot: parseHostPrivateTwinMainBot(row.bot) }
    }
    case 'project-role': {
      record(row, ['state', 'profile_id', 'role'])
      const { profile_id } = row
      if (typeof profile_id !== 'string' || profileIdPattern.exec(profile_id)?.[0] !== profile_id)
        return invalid()
      return { state, profile_id, role: parseHostPrivateTwinProjectRole(row.role) }
    }
    case 'claimed': {
      record(row, ['state', 'ticket', 'total_bytes', 'digest', 'profile_id'])
      const { profile_id } = row
      if (typeof profile_id !== 'string'
        || profileIdPattern.exec(profile_id)?.[0] !== profile_id) return invalid()
      return { state, ...transfer(row, PRIVATE_TWIN_CONTROL_REQUEST_BYTES), profile_id }
    }
    case 'chunk':
      record(row, ['state', 'ticket', 'offset', 'bytes'])
      return { state, ticket: ticket(row.ticket), offset: bounded(row.offset, 0, PRIVATE_TWIN_NATIVE_SNAPSHOT_BYTES - 1),
        bytes: base64(row.bytes, PRIVATE_TWIN_CONTROL_CHUNK_BYTES) }
    case 'staged':
      record(row, ['state', 'ticket', 'next_offset'])
      return { state, ticket: ticket(row.ticket), next_offset: bounded(row.next_offset, 1, PRIVATE_TWIN_CONTROL_RESULT_BYTES - 1) }
    case 'current': case 'completed':
      record(row, ['state', 'ticket'])
      return { state, ticket: ticket(row.ticket) }
    default: return invalid()
  }
}
