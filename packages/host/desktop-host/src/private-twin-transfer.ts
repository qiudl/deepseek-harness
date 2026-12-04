import { createHash } from 'node:crypto'
import { PRIVATE_TWIN_CONTROL_CHUNK_BYTES, parseHostPrivateTwinCommand,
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

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const stale = (): never => { throw new HostAuthorityError('stale') }

/** Own at most one claimed invocation on this authenticated Native connection. */
export class PrivateTwinTransfer {
  private lease: Lease | undefined
  private executionLease: (Lease & { readonly binding: ExecutionBinding }) | undefined
  private readonly executions = new Map<string, ExecutionBinding>()
  private busy = false

  constructor(private readonly connection: AbortSignal) {}

  /** Release buffered content when the authenticated connection closes. */
  clear(): void {
    this.lease = undefined
    for (const binding of this.executions.values()) this.revokeExecution(binding)
  }

  private revokeExecution(binding: ExecutionBinding): void {
    if (this.executions.get(binding.receipt) === binding) this.executions.delete(binding.receipt)
    if (this.executionLease?.binding === binding) this.executionLease = undefined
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
    if (this.busy) throw new HostAuthorityError('busy')
    this.busy = true
    try {
      if (this.lease?.key === authority.key && this.lease.profile !== profile) this.lease = undefined
      for (const binding of this.executions.values()) {
        if (binding.key === authority.key && binding.profile !== profile) this.revokeExecution(binding)
      }
      if (command.operation === 'execution-bind' || command.operation === 'execution-claim' ||
          command.operation === 'execution-release') return await this.executionControl(command, authority, profile)
      if (command.operation === 'claim') return await this.claim(authority, profile)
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
      const execution = command.operation === 'execution-read' || command.operation === 'execution-finish'
        ? this.executionLease : undefined
      const lease = command.operation === 'execution-read' || command.operation === 'execution-finish'
        ? execution : this.lease
      if (!lease || lease.ticket !== command.ticket || lease.key !== authority.key) return stale()
      const signal = AbortSignal.any([authority.signal, this.connection, lease.lifetime])
      const guard = () => {
        signal.throwIfAborted()
        if ((execution ? this.executionLease : this.lease) !== lease || authority.authorize() !== lease.profile) stale()
        lease.receiver.assertCurrent()
      }
      try {
        guard()
        const check = execution
          ? { operation: 'execution-check', receipt: execution.binding.receipt, ticket: lease.ticket } as const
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
          ? { operation: 'execution-finish', receipt: execution.binding.receipt, ticket: lease.ticket,
            result: parsePrivateTwinExecutionResult(value) } as const
          : { operation: 'finish', ticket: lease.ticket, result: parsePrivateTwinWorkerResult(value) } as const
        guard()
        parsePrivateTwinWorkerReply(finish, await lease.receiver.operate(finish, signal))
        guard()
        if (execution) this.executionLease = undefined
        else this.lease = undefined
        return { state: 'completed', ticket: lease.ticket }
      } catch (error) {
        if (execution) this.revokeExecution(execution.binding)
        else this.lease = undefined
        throw error
      }
    } finally { this.busy = false }
  }

  private async executionControl(command: Extract<HostPrivateTwinCommand, {
    operation: 'execution-bind' | 'execution-claim' | 'execution-release'
  }>, authority: TransferAuthority, profile: string): Promise<HostPrivateTwinResult> {
    const { receipt } = command
    const previous = this.executions.get(receipt)
    if (command.operation === 'execution-bind') {
      if (previous || this.executions.size >= 8) throw new HostAuthorityError('busy')
      const receiver = authority.capture(profile)
      const lifetime = AbortSignal.timeout(120_000)
      const signal = AbortSignal.any([this.connection, authority.signal, lifetime])
      const binding = { key: authority.key, receipt, profile, receiver, lifetime, allowFile: command.allowFile }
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
    if (command.operation === 'execution-claim' && this.executionLease) throw new HostAuthorityError('busy')
    try {
      guard()
      if (command.operation === 'execution-release') {
        parsePrivateTwinWorkerReply(command, await previous.receiver.operate(command, signal))
        guard()
        this.executions.delete(receipt)
        if (this.executionLease?.binding === previous) this.executionLease = undefined
        return { state: 'execution-released', profile_id: profile, receipt }
      }
      const { request } = parsePrivateTwinWorkerReply(command, await previous.receiver.operate(command, signal))
      guard()
      if (!request) return { state: 'idle' }
      if (!previous.allowFile && request.name === privateTwinFile) return stale()
      const bytes = Buffer.from(JSON.stringify(request))
      const result = parseHostPrivateTwinResult({ state: 'claimed', profile_id: profile, ticket: request.ticket,
        total_bytes: bytes.length, digest: digest(bytes) })
      this.executionLease = { key: authority.key, profile, ticket: request.ticket, request: bytes,
        receiver: previous.receiver, lifetime: previous.lifetime, binding: previous }
      return result
    } catch (error) {
      this.revokeExecution(previous)
      throw error
    }
  }

  private async claim(authority: TransferAuthority, profile: string): Promise<HostPrivateTwinResult> {
    if (this.lease) throw new HostAuthorityError('busy')
    const lifetime = AbortSignal.timeout(20_000)
    const signal = AbortSignal.any([this.connection, authority.signal, lifetime])
    const receiver = authority.capture(profile)
    receiver.assertCurrent()
    const command = { operation: 'claim' } as const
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
