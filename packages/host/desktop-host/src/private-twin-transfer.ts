import { createHash, randomBytes } from 'node:crypto'
import { PRIVATE_TWIN_CONTROL_CHUNK_BYTES, parseHostPrivateTwinCommand, parseHostPrivateTwinRunHistory,
  parseHostPrivateTwinResult, type HostPrivateTwinCommand, type HostPrivateTwinResult } from '@deepseek-ai/dsh-host-control-protocol'
import { parsePrivateTwinExecutionResult, parsePrivateTwinWorkerReply, parsePrivateTwinWorkerResult, privateTwinFile,
  type PrivateTwinWorkerCommand, type PrivateTwinWorkerReply } from './private-twin-worker-protocol.ts'
import { HostAuthorityError } from './types.ts'

/** A capability pinned by the supervisor to one worker generation. */
export interface PrivateTwinWorkerReceiver {
  assertCurrent(): void
  operate(command: PrivateTwinWorkerCommand, signal: AbortSignal): Promise<PrivateTwinWorkerReply>
}

interface TransferAuthority {
  readonly key: string
  readonly signal: AbortSignal
  authorize(): string
  capture(profile: string): PrivateTwinWorkerReceiver
}

interface ExecutionBinding {
  readonly key: string
  readonly profile: string
  readonly receipt: string
  readonly allowFile: boolean
  readonly receiver: PrivateTwinWorkerReceiver
  readonly lifetime: AbortSignal
  lease: Lease | undefined
}

interface Lease {
  readonly key: string
  readonly profile: string
  readonly ticket: string
  readonly request: Buffer
  readonly receiver: PrivateTwinWorkerReceiver
  readonly lifetime: AbortSignal
  upload?: { readonly bytes: Buffer; readonly digest: string; offset: number }
}

interface HistoryUpload {
  readonly receipt: string
  readonly ticket: string
  readonly digest: string
  readonly bytes: Buffer
  readonly receiver: PrivateTwinWorkerReceiver
  readonly lifetime: AbortSignal
  offset: number
}

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const stale = (): never => { throw new HostAuthorityError('stale') }
const MAX_WORKBENCH_TRANSFERS = 8

/** Own one Bot invocation and bounded receipt-scoped Workbench transfers on the authenticated connection. */
export class PrivateTwinTransfer {
  private lease: Lease | undefined
  private readonly executions = new Map<string, ExecutionBinding>()
  private readonly snapshots = new Map<string, Lease>()
  private readonly historyUploads = new Map<string, HistoryUpload>()
  private tail: Promise<void> | undefined
  private pending = 0

  constructor(private readonly connection: AbortSignal) {}

  /** Release buffered content when the authenticated connection closes. */
  clear(): void {
    this.lease = undefined
    this.snapshots.clear()
    this.historyUploads.clear()
    for (const binding of this.executions.values()) this.revokeExecution(binding)
  }

  private revokeExecution(binding: ExecutionBinding): void {
    if (this.executions.get(binding.receipt) === binding) this.executions.delete(binding.receipt)
    binding.lease = undefined
    const command = { operation: 'execution-release', receipt: binding.receipt } as const
    // Release is only a revocation and can drain after the Main connection closes.
    void Promise.resolve().then(() => {
      binding.receiver.assertCurrent()
      return binding.receiver.operate(command, AbortSignal.timeout(1000))
    }).catch(() => { /* the worker also expires its own capability */ })
  }

  /** Process a claim, an authorization check, or one bounded chunk under the same Account and worker. */
  async execute(raw: HostPrivateTwinCommand, authority: TransferAuthority): Promise<HostPrivateTwinResult> {
    authority.signal.throwIfAborted()
    this.connection.throwIfAborted()
    const command = parseHostPrivateTwinCommand(raw)
    const profile = authority.authorize()
    const previous = this.tail
    if (this.pending >= MAX_WORKBENCH_TRANSFERS || (previous && !command.operation.startsWith('execution-')))
      throw new HostAuthorityError('busy')
    const next = Promise.withResolvers<void>()
    this.tail = next.promise
    this.pending++
    try {
      if (previous) {
        await previous
        authority.signal.throwIfAborted()
        this.connection.throwIfAborted()
        if (authority.authorize() !== profile) return stale()
      }
      if (this.lease?.key === authority.key && this.lease.profile !== profile) this.lease = undefined
      for (const binding of this.executions.values()) {
        if (binding.key === authority.key && binding.profile !== profile) this.revokeExecution(binding)
      }
      if (command.operation === 'execution-bind' || command.operation === 'execution-claim' ||
          command.operation === 'execution-release') return await this.executionControl(command, authority, profile)
      if (command.operation === 'execution-session-prepare' || command.operation === 'execution-session-prompt' ||
          command.operation === 'execution-session-snapshot') return await this.sessionControl(command, authority, profile)
      if (command.operation === 'execution-session-history') return await this.uploadHistory(command, authority, profile)
      if (command.operation === 'execution-session-read') {
        const entry = Array.from(this.snapshots).find(([, snapshot]) => snapshot.ticket === command.ticket)
        if (!entry) return stale()
        const [scope, lease] = entry
        if (lease.profile !== profile || lease.key !== authority.key ||
            lease.lifetime.aborted || command.offset >= lease.request.length) return stale()
        lease.receiver.assertCurrent()
        const bytes = lease.request.subarray(command.offset, command.offset + PRIVATE_TWIN_CONTROL_CHUNK_BYTES)
        if (command.offset + bytes.length === lease.request.length) this.snapshots.delete(scope)
        return { state: 'chunk', ticket: lease.ticket, offset: command.offset, bytes: bytes.toString('base64url') }
      }
      if (command.operation === 'claim') return await this.claim(authority, profile, command)
      if (command.operation === 'main-bot' || command.operation === 'project-role') {
        const signal = AbortSignal.any([authority.signal, this.connection, AbortSignal.timeout(6000)])
        const receiver = authority.capture(profile)
        receiver.assertCurrent()
        const response = await receiver.operate(command, signal)
        signal.throwIfAborted()
        if (authority.authorize() !== profile) return stale()
        receiver.assertCurrent()
        return command.operation === 'main-bot'
          ? { state: 'main-bot', profile_id: profile, bot: parsePrivateTwinWorkerReply(command, response) }
          : { state: 'project-role', profile_id: profile, role: parsePrivateTwinWorkerReply(command, response) }
      }
      const workbench = command.operation === 'execution-read' || command.operation === 'execution-finish'
      const execution = workbench ? this.executionForTicket(command.ticket) : undefined
      const lease = workbench ? execution?.lease : this.lease
      if (!lease || lease.ticket !== command.ticket || lease.key !== authority.key) return stale()
      const signal = AbortSignal.any([authority.signal, this.connection, lease.lifetime])
      const guard = () => {
        signal.throwIfAborted()
        if ((execution ? execution.lease : this.lease) !== lease || authority.authorize() !== lease.profile) stale()
        lease.receiver.assertCurrent()
      }
      try {
        guard()
        const check = execution
          ? { operation: 'execution-check', receipt: execution.receipt, ticket: lease.ticket } as const
          : { operation: 'check', ticket: lease.ticket } as const
        parsePrivateTwinWorkerReply(check, await lease.receiver.operate(check, signal))
        guard()
        if (command.operation === 'check') return { state: 'current', ticket: lease.ticket }
        if (command.operation === 'read' || command.operation === 'execution-read') {
          if (command.offset >= lease.request.length) return stale()
          const bytes = lease.request.subarray(command.offset, command.offset + PRIVATE_TWIN_CONTROL_CHUNK_BYTES)
          return { state: 'chunk', ticket: lease.ticket, offset: command.offset, bytes: bytes.toString('base64url') }
        }
        const part = Buffer.from(command.bytes, 'base64url')
        const upload = lease.upload ??= { bytes: Buffer.alloc(command.total_bytes), digest: command.digest, offset: 0 }
        if (command.offset !== upload.offset || command.total_bytes !== upload.bytes.length || command.digest !== upload.digest)
          return stale()
        part.copy(upload.bytes, upload.offset)
        upload.offset += part.length
        if (upload.offset < upload.bytes.length) return { state: 'staged', ticket: lease.ticket, next_offset: upload.offset }
        if (digest(upload.bytes) !== upload.digest) return stale()
        const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(upload.bytes))
        const finish = execution
          ? { operation: 'execution-finish', receipt: execution.receipt, ticket: lease.ticket,
            result: parsePrivateTwinExecutionResult(value) } as const
          : { operation: 'finish', ticket: lease.ticket, result: parsePrivateTwinWorkerResult(value) } as const
        guard()
        parsePrivateTwinWorkerReply(finish, await lease.receiver.operate(finish, signal))
        guard()
        if (execution) execution.lease = undefined
        else this.lease = undefined
        return { state: 'completed', ticket: lease.ticket }
      } catch (error) {
        if (execution) this.revokeExecution(execution)
        else this.lease = undefined
        throw error
      }
    } finally {
      this.pending--
      if (this.tail === next.promise) this.tail = undefined
      next.resolve()
    }
  }

  private executionForTicket(ticket: string): ExecutionBinding | undefined {
    return Array.from(this.executions.values()).find(binding => binding.lease?.ticket === ticket)
  }

  private async uploadHistory(command: Extract<HostPrivateTwinCommand, { operation: 'execution-session-history' }>,
    authority: TransferAuthority, profile: string): Promise<HostPrivateTwinResult> {
    const { receipt, ticket } = command
    const scope = JSON.stringify([authority.key, profile, receipt])
    let upload = this.historyUploads.get(scope)
    if (!upload) {
      if (command.offset !== 0) return stale()
      if (this.historyUploads.size >= MAX_WORKBENCH_TRANSFERS) throw new HostAuthorityError('busy')
      const receiver = authority.capture(profile)
      receiver.assertCurrent()
      const lifetime = AbortSignal.timeout(12_000)
      const created: HistoryUpload = { receipt, ticket, digest: command.digest,
        bytes: Buffer.alloc(command.total_bytes), receiver, lifetime, offset: 0 }
      this.historyUploads.set(scope, created)
      lifetime.addEventListener('abort', () => {
        if (this.historyUploads.get(scope) === created) this.historyUploads.delete(scope)
      }, { once: true })
      upload = created
    }
    const live = upload
    const signal = AbortSignal.any([this.connection, authority.signal, live.lifetime])
    try {
      signal.throwIfAborted()
      if (ticket !== live.ticket || command.digest !== live.digest || command.total_bytes !== live.bytes.length ||
          command.offset !== live.offset || authority.authorize() !== profile) return stale()
      live.receiver.assertCurrent()
      const part = Buffer.from(command.bytes, 'base64url')
      part.copy(live.bytes, live.offset)
      live.offset += part.length
      if (live.offset < live.bytes.length) return { state: 'staged', ticket, next_offset: live.offset }
      if (digest(live.bytes) !== live.digest) return stale()
      const history = parseHostPrivateTwinRunHistory(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(live.bytes)))
      const remaining = history.expiresAtMs - Date.now()
      if (remaining <= 0) return stale()
      const active = AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, 120_000))])
      const worker = { operation: command.operation, receipt: live.receipt, history } as const
      parsePrivateTwinWorkerReply(worker, await live.receiver.operate(worker, active))
      active.throwIfAborted()
      if (this.historyUploads.get(scope) !== live || authority.authorize() !== profile ||
          history.expiresAtMs <= Date.now()) return stale()
      live.receiver.assertCurrent()
      this.historyUploads.delete(scope)
      return { state: 'completed', ticket }
    } catch (error) {
      this.historyUploads.delete(scope)
      throw error
    }
  }

  private async sessionControl(command: Extract<HostPrivateTwinCommand, {
    operation: 'execution-session-prepare' | 'execution-session-prompt' | 'execution-session-snapshot'
  }>, authority: TransferAuthority, profile: string): Promise<HostPrivateTwinResult> {
    const { receipt } = command
    const identity = { profile_id: profile, receipt }
    const signal = AbortSignal.any([this.connection, authority.signal, AbortSignal.timeout(6000)])
    if (command.operation === 'execution-session-prompt') {
      const binding = this.executions.get(receipt)
      if (!binding || binding.key !== authority.key || binding.profile !== profile) return stale()
      const active = AbortSignal.any([signal, binding.lifetime])
      binding.receiver.assertCurrent()
      const worker = { operation: command.operation, receipt,
        content: Buffer.from(command.encoded_content, 'base64url').toString('utf8') } as const
      parsePrivateTwinWorkerReply(worker, await binding.receiver.operate(worker, active))
      active.throwIfAborted()
      if (this.executions.get(receipt) !== binding || authority.authorize() !== profile) return stale()
      binding.receiver.assertCurrent()
      return { state: 'execution-session-accepted', ...identity }
    }
    const receiver = authority.capture(profile)
    receiver.assertCurrent()
    const reply = await receiver.operate(command, signal)
    signal.throwIfAborted()
    if (authority.authorize() !== profile) return stale()
    receiver.assertCurrent()
    if (command.operation === 'execution-session-prepare') {
      parsePrivateTwinWorkerReply(command, reply)
      return { state: 'execution-session-prepared', ...identity }
    }
    const { snapshot } = parsePrivateTwinWorkerReply(command, reply)
    const scope = JSON.stringify([authority.key, profile, receipt])
    this.snapshots.delete(scope)
    if (!snapshot) return { state: 'execution-session-absent', ...identity }
    if (this.snapshots.size >= MAX_WORKBENCH_TRANSFERS) throw new HostAuthorityError('busy')
    const request = Buffer.from(JSON.stringify(snapshot))
    const ticket = randomBytes(32).toString('base64url')
    const result = parseHostPrivateTwinResult({ state: 'execution-session-snapshot', ...identity, ticket,
      total_bytes: request.length, digest: digest(request) })
    const lifetime = AbortSignal.timeout(12_000)
    const lease = { key: authority.key, profile, ticket, request, receiver, lifetime }
    this.snapshots.set(scope, lease)
    lifetime.addEventListener('abort', () => { if (this.snapshots.get(scope) === lease) this.snapshots.delete(scope) }, { once: true })
    return result
  }

  private async executionControl(command: Extract<HostPrivateTwinCommand, {
    operation: 'execution-bind' | 'execution-claim' | 'execution-release'
  }>, authority: TransferAuthority, profile: string): Promise<HostPrivateTwinResult> {
    const { receipt } = command
    const previous = this.executions.get(receipt)
    if (command.operation === 'execution-bind') {
      if (previous || this.executions.size >= MAX_WORKBENCH_TRANSFERS) throw new HostAuthorityError('busy')
      const receiver = authority.capture(profile)
      const lifetime = AbortSignal.timeout(120_000)
      const signal = AbortSignal.any([this.connection, authority.signal, lifetime])
      const binding: ExecutionBinding = { key: authority.key, receipt, profile, receiver, lifetime,
        allowFile: command.allowFile, lease: undefined }
      receiver.assertCurrent()
      let bound = false
      try {
        parsePrivateTwinWorkerReply(command, await receiver.operate(command, signal))
        bound = true
        signal.throwIfAborted()
        if (authority.authorize() !== profile) return stale()
        receiver.assertCurrent()
        this.executions.set(receipt, binding)
        lifetime.addEventListener('abort', () => {
          if (this.executions.get(receipt) === binding) this.revokeExecution(binding)
        }, { once: true })
        return { state: 'execution-bound', profile_id: profile, receipt, allowFile: command.allowFile }
      } catch (error) {
        if (bound) this.revokeExecution(binding)
        throw error
      }
    }
    if (!previous || previous.key !== authority.key || previous.profile !== profile) return stale()
    const signal = AbortSignal.any([this.connection, authority.signal, previous.lifetime])
    const guard = () => {
      signal.throwIfAborted()
      if (this.executions.get(receipt) !== previous || authority.authorize() !== profile) stale()
      previous.receiver.assertCurrent()
    }
    if (command.operation === 'execution-claim' && previous.lease) throw new HostAuthorityError('busy')
    try {
      guard()
      if (command.operation === 'execution-release') {
        parsePrivateTwinWorkerReply(command, await previous.receiver.operate(command, signal))
        guard()
        this.executions.delete(receipt)
        previous.lease = undefined
        return { state: 'execution-released', profile_id: profile, receipt }
      }
      const { request } = parsePrivateTwinWorkerReply(command, await previous.receiver.operate(command, signal))
      guard()
      if (!request) return { state: 'idle' }
      if (!previous.allowFile && request.name === privateTwinFile) return stale()
      if (this.executionForTicket(request.ticket)) return stale()
      const bytes = Buffer.from(JSON.stringify(request))
      const result = parseHostPrivateTwinResult({ state: 'claimed', profile_id: profile, ticket: request.ticket,
        total_bytes: bytes.length, digest: digest(bytes) })
      previous.lease = { key: authority.key, profile, ticket: request.ticket, request: bytes,
        receiver: previous.receiver, lifetime: previous.lifetime }
      return result
    } catch (error) {
      this.revokeExecution(previous)
      throw error
    }
  }

  private async claim(authority: TransferAuthority, profile: string,
    command: Extract<HostPrivateTwinCommand, { operation: 'claim' }>): Promise<HostPrivateTwinResult> {
    if (this.lease) throw new HostAuthorityError('busy')
    const lifetime = AbortSignal.timeout(20_000)
    const signal = AbortSignal.any([this.connection, authority.signal, lifetime])
    const receiver = authority.capture(profile)
    receiver.assertCurrent()
    const response = parsePrivateTwinWorkerReply(command, await receiver.operate(command, signal))
    signal.throwIfAborted()
    if (authority.authorize() !== profile) return stale()
    receiver.assertCurrent()
    if (response.request === null) return { state: 'idle' }
    const request = Buffer.from(JSON.stringify(response.request), 'utf8')
    const ticket = response.request.ticket
    const result = parseHostPrivateTwinResult({ state: 'claimed', profile_id: profile, ticket,
      total_bytes: request.length, digest: digest(request) })
    const lease: Lease = { key: authority.key, profile, ticket, request, receiver, lifetime }
    this.lease = lease
    lifetime.addEventListener('abort', () => { if (this.lease === lease) this.lease = undefined }, { once: true })
    return result
  }
}
