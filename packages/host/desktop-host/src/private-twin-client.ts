import { createHash } from 'node:crypto'
import { PRIVATE_TWIN_CONTROL_CHUNK_BYTES, parseHostPrivateTwinResult,
  PRIVATE_TWIN_WORKBENCH_PRESET,
  type HostPrivateTwinCommand, type HostPrivateTwinResult, type HostPrivateTwinMainBot, type HostPrivateTwinProjectRole } from '@deepseek-ai/dsh-host-control-protocol'
import { parsePrivateTwinExecutionRequest, parsePrivateTwinExecutionResult, parsePrivateTwinWorkerReply, parsePrivateTwinWorkerResult,
  privateTwinFile, type PrivateTwinExecutionRequest,
  type PrivateTwinWorkerRequest, type PrivateTwinWorkerResult } from './private-twin-worker-protocol.ts'
import { HostAuthorityError } from './types.ts'

/** Main-private operations over a single authenticated Native connection. */
export interface PrivateTwinControlChannel {
  readonly profileId: string
  assertCurrent(): void
  readMainBot(signal: AbortSignal): Promise<HostPrivateTwinMainBot>
  /** Read the current project's binding fence without exposing the Bot's chat. */
  readProjectRole(botId: string, signal: AbortSignal): Promise<HostPrivateTwinProjectRole>
  prepareExecutionSession(receipt: string, signal: AbortSignal): Promise<Readonly<{ sessionId: string; presetId: string }>>
  promptExecutionSession(receipt: string, content: string, signal: AbortSignal): Promise<Readonly<{ accepted: true }>>
  readExecutionSnapshot(receipt: string, signal: AbortSignal): Promise<Record<string, unknown> | null>
  bindExecution(input: Readonly<{ receipt: string; presetId: string; allowFile: boolean }>, signal: AbortSignal): Promise<void>
  claimExecution(receipt: string, signal: AbortSignal): Promise<PrivateTwinExecutionRequest | null>
  finishExecution(receipt: string, ticket: string, result: Record<string, unknown>, signal: AbortSignal): Promise<void>
  releaseExecution(receipt: string, signal: AbortSignal): Promise<void>
  claim(signal: AbortSignal): Promise<{ readonly request: PrivateTwinWorkerRequest | null }>
  /** Claim only through a Worker that understands the Slark read request and result frames. */
  claimSlarkRead(signal: AbortSignal): Promise<{ readonly request: PrivateTwinWorkerRequest | null }>
  claimReceiptRecovery?(signal: AbortSignal, slarkRead: boolean): Promise<{ readonly request: PrivateTwinWorkerRequest | null }>
  check(ticket: string, signal: AbortSignal): Promise<{ readonly current: true }>
  reserve?(ticket: string, receipt: string, signal: AbortSignal): Promise<void>
  finish(ticket: string, result: PrivateTwinWorkerResult, signal: AbortSignal): Promise<{ readonly completed: true }>
}

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const stale = (): never => { throw new HostAuthorityError('stale') }

/** Retain the expected Main-owned Profile, peer guard, and exact claim for all data transfer. */
export function createPrivateTwinControlChannel(input: Readonly<{
  profileId: string
  receiptRecovery?: boolean
  assertCurrent(): void
  call(command: HostPrivateTwinCommand, signal: AbortSignal): Promise<unknown>
}>): PrivateTwinControlChannel {
  const profileId = input.profileId
  let claimed: string | undefined
  let execution: Readonly<{ receipt: string; ticket: string }> | undefined
  const bindings = new Map<string, boolean>()
  const send = async (command: HostPrivateTwinCommand, signal: AbortSignal) => {
    input.assertCurrent(); signal.throwIfAborted()
    const result = parseHostPrivateTwinResult(await input.call(command, signal))
    input.assertCurrent(); signal.throwIfAborted()
    return result
  }
  async function read(header: Extract<HostPrivateTwinResult, { state: 'claimed' | 'execution-session-snapshot' }>,
    operation: 'read' | 'execution-read' | 'execution-session-read', signal: AbortSignal): Promise<unknown> {
    const { ticket } = header
    const bytes = Buffer.alloc(header.total_bytes)
    let offset = 0
    while (offset < bytes.length) {
      const result = await send({ operation, ticket, offset }, signal)
      if (result.state !== 'chunk' || result.ticket !== ticket || result.offset !== offset) return stale()
      const part = Buffer.from(result.bytes, 'base64url')
      if (part.length !== Math.min(PRIVATE_TWIN_CONTROL_CHUNK_BYTES, bytes.length - offset)) return stale()
      part.copy(bytes, offset)
      offset += part.length
    }
    if (digest(bytes) !== header.digest) return stale()
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  }

  async function upload(operation: 'finish' | 'execution-finish', ticket: string,
    value: object, signal: AbortSignal): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(value), 'utf8')
    const header = { ticket, total_bytes: bytes.length, digest: digest(bytes) }
    let offset = 0
    while (true) {
      const part = bytes.subarray(offset, offset + PRIVATE_TWIN_CONTROL_CHUNK_BYTES)
      const reply = await send({ operation, ...header, offset, bytes: part.toString('base64url') }, signal)
      const nextOffset = offset + part.length
      if (nextOffset === bytes.length) {
        if (reply.state !== 'completed' || reply.ticket !== ticket) return stale()
        return
      }
      if (reply.state !== 'staged' || reply.ticket !== ticket || reply.next_offset !== nextOffset) return stale()
      offset = nextOffset
    }
  }

  async function claim(signal: AbortSignal, command: Extract<HostPrivateTwinCommand, { operation: 'claim' }>) {
    if (claimed !== undefined) return stale()
    const header = await send(command, signal)
    if (header.state === 'idle') return { request: null }
    if (header.state !== 'claimed' || header.profile_id !== profileId) return stale()
    const { ticket } = header
    const request = await read(header, 'read', signal)
    const worker = parsePrivateTwinWorkerReply(command, { request })
    if (worker.request?.ticket !== ticket) return stale()
    claimed = ticket
    return { request: worker.request }
  }

  return Object.freeze({
    profileId,
    assertCurrent: () => { input.assertCurrent() },
    async readMainBot(signal: AbortSignal) {
      const reply = await send({ operation: 'main-bot' }, signal)
      if (reply.state === 'main-bot-unavailable' && reply.profile_id === profileId) throw Error('main_bot_attestation_unavailable')
      if (reply.state !== 'main-bot' || reply.profile_id !== profileId) return stale()
      return reply.bot
    },
    async readProjectRole(botId: string, signal: AbortSignal) {
      const reply = await send({ operation: 'project-role', botId }, signal)
      if (reply.state !== 'project-role' || reply.profile_id !== profileId || reply.role.botId !== botId) return stale()
      return reply.role
    },
    async prepareExecutionSession(receipt: string, signal: AbortSignal) {
      const reply = await send({ operation: 'execution-session-prepare', receipt }, signal)
      if (reply.state !== 'execution-session-prepared' || reply.profile_id !== profileId || reply.receipt !== receipt) return stale()
      return { sessionId: receipt, presetId: PRIVATE_TWIN_WORKBENCH_PRESET }
    },
    async promptExecutionSession(receipt: string, content: string, signal: AbortSignal) {
      if (!bindings.has(receipt)) return stale()
      const bytes = Buffer.from(content, 'utf8')
      if (bytes.toString('utf8') !== content) return stale()
      const reply = await send({ operation: 'execution-session-prompt', receipt, encoded_content: bytes.toString('base64url') }, signal)
      if (reply.state !== 'execution-session-accepted' || reply.profile_id !== profileId || reply.receipt !== receipt) return stale()
      return { accepted: true as const }
    },
    async readExecutionSnapshot(receipt: string, signal: AbortSignal) {
      const command = { operation: 'execution-session-snapshot', receipt } as const
      const reply = await send(command, signal)
      if ((reply.state !== 'execution-session-snapshot' && reply.state !== 'execution-session-absent') ||
          reply.profile_id !== profileId || reply.receipt !== receipt) return stale()
      if (reply.state !== 'execution-session-snapshot') return null
      return parsePrivateTwinWorkerReply(command, { snapshot: await read(reply, 'execution-session-read', signal) }).snapshot
    },
    claim: (signal: AbortSignal) => claim(signal, { operation: 'claim' }),
    claimSlarkRead: (signal: AbortSignal) => claim(signal, { operation: 'claim', slarkRead: true }),
    ...(input.receiptRecovery ? {
      claimReceiptRecovery: (signal: AbortSignal, slarkRead: boolean) => claim(signal, { operation: 'claim', receiptRecovery: true,
        ...(slarkRead ? { slarkRead: true } : {}) }),
      async reserve(ticket: string, receipt: string, signal: AbortSignal) {
        if (claimed !== ticket) return stale()
        const reply = await send({ operation: 'reserve', ticket, receipt }, signal)
        if (reply.state !== 'reserved' || reply.ticket !== ticket) return stale()
      },
    } : {}),
    async check(ticket: string, signal: AbortSignal) {
      if (claimed !== ticket) return stale()
      const result = await send({ operation: 'check', ticket }, signal)
      if (result.state !== 'current' || result.ticket !== ticket) return stale()
      return { current: true as const }
    },
    async finish(ticket: string, result: PrivateTwinWorkerResult, signal: AbortSignal) {
      if (claimed !== ticket) return stale()
      await upload('finish', ticket, parsePrivateTwinWorkerResult(result), signal)
      claimed = undefined
      return { completed: true as const }
    },
    async bindExecution(binding: Readonly<{ receipt: string; presetId: string; allowFile: boolean }>, signal: AbortSignal) {
      const { receipt, presetId, allowFile } = binding
      const reply = await send({ operation: 'execution-bind', receipt, presetId, allowFile }, signal)
      if (reply.state !== 'execution-bound' || reply.profile_id !== profileId ||
          reply.receipt !== receipt || reply.allowFile !== allowFile) return stale()
      bindings.set(receipt, allowFile)
    },
    async claimExecution(receipt: string, signal: AbortSignal) {
      const allowFile = bindings.get(receipt)
      if (allowFile === undefined || execution) return stale()
      const header = await send({ operation: 'execution-claim', receipt }, signal)
      if (header.state === 'idle') return null
      if (header.state !== 'claimed' || header.profile_id !== profileId) return stale()
      const request = parsePrivateTwinExecutionRequest(await read(header, 'execution-read', signal))
      if (request.ticket !== header.ticket || (!allowFile && request.name === privateTwinFile)) return stale()
      execution = { receipt, ticket: header.ticket }
      return request
    },
    async finishExecution(receipt: string, ticket: string, result: Record<string, unknown>, signal: AbortSignal) {
      if (execution?.receipt !== receipt || execution.ticket !== ticket) return stale()
      await upload('execution-finish', ticket, parsePrivateTwinExecutionResult(result), signal)
      execution = undefined
    },
    async releaseExecution(receipt: string, signal: AbortSignal) {
      if (!bindings.delete(receipt)) return
      if (execution?.receipt === receipt) execution = undefined
      const reply = await send({ operation: 'execution-release', receipt }, signal)
      if (reply.state !== 'execution-released' || reply.profile_id !== profileId || reply.receipt !== receipt) return stale()
    },
  })
}
