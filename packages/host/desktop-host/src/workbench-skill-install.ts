import { createHash } from 'node:crypto'
import type { WorkbenchSkillInstallCommand, WorkbenchSkillInstallResult } from '@deepseek-ai/dsh-host-control-protocol'
import type { SkillArchiveFile } from './skill-archive.ts'
import { HostAuthorityError } from './types.ts'

type Begin = Extract<WorkbenchSkillInstallCommand, { kind: 'begin' }>
interface InstallAccess {
  readonly binding: string
  readonly ownerSignal: AbortSignal
  readonly signal: AbortSignal
  readonly verifyTarget: (fingerprint: string, signal: AbortSignal) => Promise<void>
  readonly install: (name: string, markdown: string, files: readonly SkillArchiveFile[], signal: AbortSignal) => Promise<void>
}
interface StagedFile {
  readonly bytes: Buffer
  readonly digest: string
  offset: number
}
interface Transfer {
  readonly command: Begin
  readonly binding: string
  readonly ownerSignal: AbortSignal
  readonly cancellation: AbortController
  readonly cancel: () => void
  readonly timer: NodeJS.Timeout
  files: StagedFile[]
  state: 'staging' | 'committing' | 'installed'
}

function hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function stale(): never {
  throw new HostAuthorityError('stale')
}

/** One bounded in-process transfer from the same connected Account owner. */
export class WorkbenchSkillInstall {
  private active: Transfer | undefined

  /**
   * Accept one transport-validated command for the active Account Profile.
   * @param access Current authenticated binding and guarded Host operations.
   * @param command Confirmed manifest, indexed bytes, or commit.
   * @returns Exact scoped progress or the completed install receipt.
   */
  async run(access: InstallAccess, command: WorkbenchSkillInstallCommand): Promise<WorkbenchSkillInstallResult> {
    access.signal.throwIfAborted()
    access.ownerSignal.throwIfAborted()
    const active = this.active
    if (command.kind === 'begin' && active?.command.operation_id !== command.operation_id) {
      if (active && active.state !== 'installed') throw new HostAuthorityError('unavailable')
      await access.verifyTarget(command.target_fingerprint, access.signal)
      access.signal.throwIfAborted()
      access.ownerSignal.throwIfAborted()
      if (this.active !== active) stale()
      if (active) this.release(active)
      return this.start(access, command)
    }
    if (!active || active.binding !== access.binding || active.ownerSignal !== access.ownerSignal
      || active.command.operation_id !== command.operation_id || active.state === 'committing') stale()
    active.cancellation.signal.throwIfAborted()
    const operation_id = command.operation_id
    if (command.kind === 'begin') {
      if (JSON.stringify(active.command) !== JSON.stringify(command)) stale()
      return { kind: active.state === 'installed' ? 'installed' : 'started', operation_id }
    }
    if (active.state === 'installed') {
      if (command.kind !== 'commit') stale()
      return { kind: 'installed', operation_id }
    }
    if (command.kind === 'abort') {
      this.release(active)
      return { kind: 'aborted', operation_id }
    }
    if (command.kind === 'write') {
      const file = active.files[command.file_index]
      const part = Buffer.from(command.bytes_base64url, 'base64url')
      const end = command.offset + part.length
      if (!file || end > file.bytes.length || command.offset > file.offset) stale()
      if (command.offset < file.offset) {
        if (end > file.offset || !file.bytes.subarray(command.offset, end).equals(part)) stale()
      } else {
        part.copy(file.bytes, command.offset)
        file.offset = end
      }
      return { kind: 'staged', operation_id, file_index: command.file_index, next_offset: end }
    }

    if (active.files.some(file => file.offset !== file.bytes.length)) stale()
    active.state = 'committing'
    const lifetime = AbortSignal.any([access.signal, active.cancellation.signal])
    try {
      if (active.files.some(file => hex(file.bytes) !== file.digest)) stale()
      const markdownFile = active.files[0]
      if (!markdownFile) stale()
      const markdownBytes = markdownFile.bytes
      const markdown = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(markdownBytes)
      const files = active.command.files.map((file, index) => {
        const staged = active.files[index + 1]
        if (!staged) stale()
        return { path: file.relative_path, data: staged.bytes, executable: false }
      })
      await access.verifyTarget(active.command.target_fingerprint, lifetime)
      lifetime.throwIfAborted()
      await access.install(active.command.name, markdown, files, lifetime)
      lifetime.throwIfAborted()
      active.files = []
      active.state = 'installed'
      return { kind: 'installed', operation_id }
    } catch (error) {
      this.release(active)
      throw error
    }
  }

  private start(access: InstallAccess, command: Begin): WorkbenchSkillInstallResult {
    const cancellation = new AbortController()
    const makeFile = (bytes: number, digest: string): StagedFile => ({ bytes: Buffer.alloc(bytes), digest, offset: 0 })
    const files = [makeFile(command.markdown_bytes, command.markdown_digest),
      ...command.files.map(file => makeFile(file.byte_size, file.content_digest))]
    const cancel = () => {
      cancellation.abort(new HostAuthorityError('stale'))
      if (transfer.state !== 'committing') this.release(transfer)
    }
    const timer = setTimeout(cancel, 120_000)
    timer.unref()
    const transfer: Transfer = { binding: access.binding, ownerSignal: access.ownerSignal, command,
      cancellation, cancel, timer, files, state: 'staging' }
    this.active = transfer
    access.ownerSignal.addEventListener('abort', cancel, { once: true })
    return { kind: 'started', operation_id: command.operation_id }
  }

  private release(transfer: Transfer): void {
    if (this.active !== transfer) return
    this.active = undefined
    clearTimeout(transfer.timer)
    transfer.ownerSignal.removeEventListener('abort', transfer.cancel)
    transfer.files = []
  }
}
