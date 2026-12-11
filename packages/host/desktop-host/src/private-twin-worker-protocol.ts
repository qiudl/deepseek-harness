/** Private wire contract between the Native parent and its attested Profile worker. */
import { PRIVATE_TWIN_EXECUTION_RESULT_BYTES, parseHostPrivateTwinCommand, parseHostPrivateTwinMainBot, parseHostPrivateTwinProjectRole,
  PRIVATE_TWIN_NATIVE_SNAPSHOT_BYTES, PRIVATE_TWIN_WORKBENCH_PRESET,
  type HostPrivateTwinMainBot, type HostPrivateTwinProjectRole } from '@deepseek-ai/dsh-host-control-protocol'

export const PRIVATE_TWIN_WORKER_PATH = '/internal/slark-private-twin'
export const PRIVATE_TWIN_MAX_ANSWER_BYTES = 128 * 1024
const maxQuestionBytes = 32_000
const slarkReadMethods = ['channels.list', 'thread.messages.list', 'thread.executions.list', 'tasks.list'] as const
type SlarkReadMethod = typeof slarkReadMethods[number]
const maxSlarkReadArgumentsBytes = 2048
const maxSlarkReadResultBytes = 64 * 1024
export const PRIVATE_TWIN_WORKER_MAX_CLAIM_BYTES = 6 * maxQuestionBytes + 8192

interface PrivateTwinSource {
  readonly ticket: string
  readonly botId: string
  readonly sessionId: string
  readonly callId: string
  readonly rootCallId: string
  readonly sourceMessageId: string
}

export const privateTwinParentFailureCodes = ['parent_rejected', 'twin_offline', 'request_invalid', 'internal_error'] as const
type PrivateTwinParentFailureCode = typeof privateTwinParentFailureCodes[number]

export type PrivateTwinWorkerRequest = PrivateTwinSource & (
  | { readonly operation: 'send'; readonly content: string; readonly receiptRecovery?: true }
  | { readonly operation: 'read'; readonly receipt: string; readonly receiptRecovery?: true }
  | { readonly operation: 'slark-read'; readonly name: SlarkReadMethod; readonly arguments: Record<string, unknown> }
)

export type PrivateTwinWorkerResult =
  | { readonly state: 'unavailable' | 'pending' | 'failed' | 'unconfirmed' }
  | { readonly state: 'unavailable'; readonly code: PrivateTwinParentFailureCode; readonly reason?: 'main_bot_attestation_unavailable' }
  | { readonly state: 'replied'; readonly answer: string | null }
  | { readonly state: 'slark-read-result'; readonly result: Record<string, unknown> }
  | { readonly state: 'accepted'; readonly receipt: string }
  | { readonly state: 'outcome_unknown'; readonly receipt?: string }

/** The personal knowledge tool exposed in a receipt-bound session. */
export const privateTwinKnowledge = 'slark_personal_knowledge_read'
/** The optional authorized file creation tool. */
export const privateTwinFile = 'slark_private_twin_workspace_create'

export type PrivateTwinExecutionRequest = Readonly<{
  ticket: string
  name: typeof privateTwinKnowledge | typeof privateTwinFile
  arguments: Record<string, unknown>
}>

export type PrivateTwinExecutionBinding = Extract<ReturnType<typeof parseHostPrivateTwinCommand>, { operation: 'execution-bind' }>
type PrivateTwinExecutionFinish = {
  readonly operation: 'execution-finish'
  readonly receipt: string
  readonly ticket: string
  readonly result: Record<string, unknown>
}

export type PrivateTwinWorkerCommand =
  | PrivateTwinExecutionBinding
  | { readonly operation: 'execution-claim'; readonly receipt: string }
  | { readonly operation: 'execution-release'; readonly receipt: string }
  | { readonly operation: 'execution-check'; readonly receipt: string; readonly ticket: string }
  | { readonly operation: 'execution-session-prepare'; readonly receipt: string }
  | { readonly operation: 'execution-session-prompt'; readonly receipt: string; readonly content: string }
  | { readonly operation: 'execution-session-snapshot'; readonly receipt: string }
  | PrivateTwinExecutionFinish
  | { readonly operation: 'claim'; readonly slarkRead?: true; readonly receiptRecovery?: true }
  | { readonly operation: 'main-bot' }
  | { readonly operation: 'project-role'; readonly botId: string }
  | { readonly operation: 'check'; readonly ticket: string }
  | { readonly operation: 'reserve'; readonly ticket: string; readonly receipt: string }
  | { readonly operation: 'finish'; readonly ticket: string; readonly result: PrivateTwinWorkerResult }

export type PrivateTwinWorkerReply =
  | { readonly sessionId: string; readonly presetId: typeof PRIVATE_TWIN_WORKBENCH_PRESET }
  | { readonly accepted: true }
  | { readonly snapshot: Record<string, unknown> | null }
  | { readonly bound: true; readonly tools: readonly string[] }
  | { readonly request: PrivateTwinExecutionRequest | null }
  | { readonly released: true }
  | { readonly request: PrivateTwinWorkerRequest | null }
  | HostPrivateTwinMainBot
  | { readonly unavailable: true }
  | HostPrivateTwinProjectRole
  | { readonly current: true }
  | { readonly reserved: true }
  | { readonly completed: true }

const invalid = (): never => { throw Error('invalid_private_twin_worker_frame') }

function record(value: unknown, exact?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return invalid()
  const fields = Reflect.ownKeys(value)
  if (exact && (fields.length !== exact.length || exact.some(key => !fields.includes(key)))) return invalid()
  for (const key of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (typeof key !== 'string' || !descriptor?.enumerable || !('value' in descriptor)) return invalid()
  }
  return value as Record<string, unknown>
}

/** Parse the bounded result before forwarding it to the waiting native tool.
 * @param value - Result supplied by Main.
 * @returns The validated result.
 */
export function parsePrivateTwinExecutionResult(value: unknown): Record<string, unknown> {
  const result = record(value)
  if (Buffer.byteLength(JSON.stringify(result)) > PRIVATE_TWIN_EXECUTION_RESULT_BYTES) return invalid()
  return result
}

/** Parse a tool request from the receipt-bound Worker.
 * @param value - Tool call decoded from the control channel.
 * @returns The tool name, validated ticket, and JSON arguments.
 */
export function parsePrivateTwinExecutionRequest(value: unknown): PrivateTwinExecutionRequest {
  const fields = record(value, ['ticket', 'name', 'arguments'])
  const { name } = fields
  if (name !== privateTwinKnowledge && name !== privateTwinFile) return invalid()
  return { ticket: opaque(fields.ticket), name, arguments: record(fields.arguments) }
}

function opaque(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 43 || Buffer.from(value, 'base64url').toString('base64url') !== value) return invalid()
  return value
}

function id(value: unknown): string {
  if (typeof value !== 'string' || /^[!-~]{1,256}$/u.exec(value)?.[0] !== value || /[/\\]/u.test(value)
    || value === '.' || value === '..') return invalid()
  return value
}

function text(value: unknown, bytes: number): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value) > bytes
    || Buffer.from(value).toString('utf8') !== value) return invalid()
  return value
}

/** Validate a worker result before sending it through the private endpoint. */
export function parsePrivateTwinWorkerResult(value: unknown): PrivateTwinWorkerResult {
  const input = record(value)
  switch (input.state) {
    case 'unavailable': {
      if (Object.hasOwn(input, 'code')) {
        const code = privateTwinParentFailureCodes.find(value => value === input.code)
        const hasReason = Object.hasOwn(input, 'reason')
        record(input, hasReason ? ['state', 'code', 'reason'] : ['state', 'code'])
        if (!code || hasReason && (code !== 'parent_rejected' || input.reason !== 'main_bot_attestation_unavailable')) return invalid()
        return { state: input.state, code, ...(hasReason ? { reason: 'main_bot_attestation_unavailable' } : {}) }
      }
      record(input, ['state'])
      return { state: input.state }
    }
    case 'pending': case 'failed': case 'unconfirmed':
      record(input, ['state'])
      return { state: input.state }
    case 'replied':
      record(input, ['state', 'answer'])
      return { state: input.state, answer: input.answer === null ? null : text(input.answer, PRIVATE_TWIN_MAX_ANSWER_BYTES) }
    case 'slark-read-result': {
      record(input, ['state', 'result'])
      const result = record(input.result)
      if (Buffer.byteLength(JSON.stringify(input)) > maxSlarkReadResultBytes) return invalid()
      return { state: input.state, result }
    }
    case 'accepted':
      record(input, ['state', 'receipt'])
      return { state: input.state, receipt: opaque(input.receipt) }
    case 'outcome_unknown':
      if (Object.hasOwn(input, 'receipt')) {
        record(input, ['state', 'receipt'])
        return { state: input.state, receipt: opaque(input.receipt) }
      }
      record(input, ['state'])
      return { state: input.state }
    default:
      return invalid()
  }
}

/** Validate one parent command, including the finite operation set and the payload bounds. */
export function parsePrivateTwinWorkerCommand(value: unknown): PrivateTwinWorkerCommand {
  const input = record(value)
  switch (input.operation) {
    case 'claim':
      return parseHostPrivateTwinCommand(value) as Extract<PrivateTwinWorkerCommand, { operation: 'claim' }>
    case 'main-bot':
      record(input, ['operation'])
      return { operation: input.operation }
    case 'execution-bind': case 'execution-claim': case 'execution-release':
    case 'execution-session-prepare': case 'execution-session-snapshot':
      return parseHostPrivateTwinCommand(value) as Extract<PrivateTwinWorkerCommand, { operation: typeof input.operation }>
    case 'execution-session-prompt': {
      record(input, ['operation', 'receipt', 'content'])
      const { receipt } = parseHostPrivateTwinCommand({ operation: 'execution-release', receipt: input.receipt }) as { receipt: string }
      const content = text(input.content, 32000)
      return { operation: input.operation, receipt, content }
    }
    case 'execution-check': case 'execution-finish': {
      const { operation } = input
      record(input, operation === 'execution-check'
        ? ['operation', 'receipt', 'ticket'] : ['operation', 'receipt', 'ticket', 'result'])
      const { receipt } = parseHostPrivateTwinCommand({ operation: 'execution-release', receipt: input.receipt }) as { receipt: string }
      const ticket = opaque(input.ticket)
      return operation === 'execution-check' ? { operation, receipt, ticket }
        : { operation, receipt, ticket, result: parsePrivateTwinExecutionResult(input.result) }
    }
    case 'project-role': {
      return parseHostPrivateTwinCommand(value) as Extract<PrivateTwinWorkerCommand, { operation: 'project-role' }>
    }
    case 'check':
      record(input, ['operation', 'ticket'])
      return { operation: input.operation, ticket: opaque(input.ticket) }
    case 'reserve':
      return parseHostPrivateTwinCommand(value) as Extract<PrivateTwinWorkerCommand, { operation: 'reserve' }>
    case 'finish':
      record(input, ['operation', 'ticket', 'result'])
      return { operation: input.operation, ticket: opaque(input.ticket), result: parsePrivateTwinWorkerResult(input.result) }
    default:
      return invalid()
  }
}

/** Accept only the Worker response matching the original private operation. */
export function parsePrivateTwinWorkerReply(command: Extract<PrivateTwinWorkerCommand, { operation: 'claim' }>,
  value: unknown): { readonly request: PrivateTwinWorkerRequest | null }
export function parsePrivateTwinWorkerReply(command: Extract<PrivateTwinWorkerCommand, { operation: 'main-bot' }>,
  value: unknown): HostPrivateTwinMainBot | { readonly unavailable: true }
export function parsePrivateTwinWorkerReply(command: Extract<PrivateTwinWorkerCommand, { operation: 'project-role' }>,
  value: unknown): HostPrivateTwinProjectRole
export function parsePrivateTwinWorkerReply(command: Extract<PrivateTwinWorkerCommand, { operation: 'execution-claim' }>,
  value: unknown): { readonly request: PrivateTwinExecutionRequest | null }
export function parsePrivateTwinWorkerReply(command: Extract<PrivateTwinWorkerCommand, { operation: 'execution-session-snapshot' }>,
  value: unknown): { readonly snapshot: Record<string, unknown> | null }
export function parsePrivateTwinWorkerReply(command: PrivateTwinWorkerCommand, value: unknown): PrivateTwinWorkerReply
export function parsePrivateTwinWorkerReply(command: PrivateTwinWorkerCommand, value: unknown): PrivateTwinWorkerReply {
  if (command.operation === 'execution-session-prepare') {
    const { sessionId, presetId } = record(value, ['sessionId', 'presetId'])
    if (sessionId !== command.receipt || presetId !== PRIVATE_TWIN_WORKBENCH_PRESET) return invalid()
    return { sessionId, presetId }
  }
  if (command.operation === 'execution-session-prompt') {
    if (record(value, ['accepted']).accepted !== true) return invalid()
    return { accepted: true }
  }
  if (command.operation === 'execution-session-snapshot') {
    const { snapshot } = record(value, ['snapshot'])
    if (snapshot === null) return { snapshot }
    const frame = record(snapshot, ['type', 'header', 'hasMore', 'records'])
    const header = record(frame.header, ['id', 'agentPreset', 'isSeeded'])
    if (frame.type !== 'snapshot' || frame.hasMore !== false || !Array.isArray(frame.records) || frame.records.length > 4096 ||
        header.id !== command.receipt || header.agentPreset !== PRIVATE_TWIN_WORKBENCH_PRESET || header.isSeeded !== false ||
        Buffer.byteLength(JSON.stringify(snapshot)) > PRIVATE_TWIN_NATIVE_SNAPSHOT_BYTES) return invalid()
    return { snapshot: frame }
  }
  if (command.operation === 'execution-bind') {
    const { bound, tools } = record(value, ['bound', 'tools'])
    const expected = command.allowFile ? [privateTwinKnowledge, privateTwinFile] : [privateTwinKnowledge]
    if (bound !== true || !Array.isArray(tools) || tools.length !== expected.length ||
        !expected.every((name, index) => tools[index] === name)) return invalid()
    return { bound: true, tools: expected }
  }
  if (command.operation === 'execution-release') {
    if (record(value, ['released']).released !== true) return invalid()
    return { released: true }
  }
  if (command.operation === 'execution-claim') {
    const { request } = record(value, ['request'])
    return { request: request === null ? null : parsePrivateTwinExecutionRequest(request) }
  }
  if (command.operation === 'main-bot') {
    if (record(value).unavailable === true) {
      record(value, ['unavailable'])
      return { unavailable: true }
    }
    return parseHostPrivateTwinMainBot(value)
  }
  if (command.operation === 'project-role') {
    const role = parseHostPrivateTwinProjectRole(value)
    return role.botId === command.botId ? role : invalid()
  }
  if (command.operation === 'check' || command.operation === 'execution-check') {
    if (record(value, ['current']).current !== true) return invalid()
    return { current: true }
  }
  if (command.operation === 'reserve') {
    if (record(value, ['reserved']).reserved !== true) return invalid()
    return { reserved: true }
  }
  if (command.operation === 'finish' || command.operation === 'execution-finish') {
    if (record(value, ['completed']).completed !== true) return invalid()
    return { completed: true }
  }
  const request = record(value, ['request']).request
  if (request === null) return { request: null }
  const fields = record(request)
  const op = fields.operation
  if (op !== 'read' && op !== 'send' && op !== 'slark-read') return invalid()
  const sourceFields = ['operation', 'ticket', 'botId', 'sessionId', 'callId', 'rootCallId', 'sourceMessageId']
  const base = { ticket: opaque(fields.ticket), botId: id(fields.botId), sessionId: id(fields.sessionId),
    callId: id(fields.callId), rootCallId: id(fields.rootCallId), sourceMessageId: id(fields.sourceMessageId) }
  if (op === 'slark-read') {
    if (command.operation !== 'claim' || command.slarkRead !== true) return invalid()
    record(fields, [...sourceFields, 'name', 'arguments'])
    const method = slarkReadMethods.find(name => name === fields.name)
    const args = record(fields.arguments)
    if (!method || Buffer.byteLength(JSON.stringify(args)) > maxSlarkReadArgumentsBytes) return invalid()
    return { request: { ...base, operation: op, name: method, arguments: args } }
  }
  const receiptRecovery = Object.hasOwn(fields, 'receiptRecovery')
  if (receiptRecovery && (command.operation !== 'claim' || command.receiptRecovery !== true || fields.receiptRecovery !== true)) return invalid()
  record(fields, [...sourceFields, op === 'send' ? 'content' : 'receipt', ...(receiptRecovery ? ['receiptRecovery'] : [])])
  return { request: op === 'send'
    ? { ...base, operation: op, content: text(fields.content, maxQuestionBytes), ...(receiptRecovery ? { receiptRecovery: true } : {}) }
    : { ...base, operation: op, receipt: opaque(fields.receipt), ...(receiptRecovery ? { receiptRecovery: true } : {}) } }
}
