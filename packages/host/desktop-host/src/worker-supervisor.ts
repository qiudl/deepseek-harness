import { parseHostBotSessionIdentity } from '@deepseek-ai/dsh-host-control-protocol'
import type { BotSessionIdentityReceiver } from './types.ts'
import { parseHostNativeRoomRetirementReply, type HostNativeRoomRetirementCommand, type HostNativeRoomRetirementReply } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostNativeRoomPreparationWorkerRead, matchHostNativeRoomPreparationWorkerRead } from '@deepseek-ai/dsh-host-control-protocol'
import type { HostBoundBotRoomsQuery, HostBoundBotRoomsRead } from '@deepseek-ai/dsh-host-control-protocol'
import { matchHostRootPlanningAttemptTarget } from '@deepseek-ai/dsh-host-control-protocol'
import type { HostRootPlanningAttemptDescriptor, HostControlRequestId } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostRootJournalCommand, matchHostRootJournalMetadata, type HostRootJournalCommand, type HostRootJournalMetadata } from '@deepseek-ai/dsh-host-control-protocol'
import type { HostRootSubmissionTarget, HostRootSubmissionDescriptor } from '@deepseek-ai/dsh-host-control-protocol'
import type { ProfileWorkerFactory, ProfileWorkerHandle, ProfileWorkerSpec, NativeRoomPreparationReceiver } from './types.ts'
import type { HostCollaborationReferenceGrant, HostControlSha256, HostCollaborationReferenceSelection,
  HostCollaborationReferenceContentTarget, HostCollaborationReferenceContentChunk } from '@deepseek-ai/dsh-host-control-protocol'
import type { HostWorkspaceModelSelectionTarget, HostWorkspaceModelSelection, HostCollaborationSourceTarget, HostCollaborationSourceDescriptor, HostCollaborationSourceSnapshot, HostRemoteSessionCommand, HostRemoteSessionJson } from '@deepseek-ai/dsh-host-control-protocol'
import type { HostCollaborationArchiveStateTarget, HostCollaborationArchiveStateValue,
  HostGroupInputFenceChallenge, HostGroupInputFenceValue,
  HostCollaborationArchiveIntentTarget, HostCollaborationArchiveIntentValue,
  HostCollaborationArchiveTransitionTarget, HostCollaborationArchiveTransitionResult } from '@deepseek-ai/dsh-host-control-protocol'
import { HostAuthorityError } from './types.ts'
import type { HostControlAuthorityOptions } from './unix-transport.ts'
import type { CollaborationDeliveryReceiver } from './collaboration-delivery-uploads.ts'
import type { HostBotGroupCommand, HostBotGroupResponse } from '@deepseek-ai/dsh-host-control-protocol'
import { matchesHostNativeRoomReply } from '@deepseek-ai/dsh-host-control-protocol'
import type { HostNativeRoomCommand, HostNativeRoomReply } from '@deepseek-ai/dsh-host-control-protocol'
import type { TaskCoordinationReceiver } from './account-task-coordination.ts'
import type { PrivateTwinWorkerReceiver } from './private-twin-transfer.ts'

interface StartProfileWorkerInput {
  readonly profileId: string
  readonly allowPrivateTwin?: true
  readonly profileRoot: string
  readonly credentialHandle: string
  readonly pluginRoots: readonly string[]
}

/** Host-private permit; no worker or path authority crosses a renderer boundary. */
export interface ProfileWorkerMaintenancePermit {
  assertCurrent(): void
  ensure(input: StartProfileWorkerInput): Promise<void>
  activate(): ReturnType<ProfileWorkerSupervisor['activate']>
  dispose(): Promise<void>
}

/** Owns one isolated child per unlocked Profile and awaits quiescence on disposal. */
export class ProfileWorkerSupervisor {
  private closed = false
  private readonly workers = new Map<string, ProfileWorkerHandle>()
  private readonly maintenance = new Map<string, symbol>()
  private readonly admissions = new Map<string, Set<{ readonly done: Promise<unknown>; readonly purpose: 'startup' | 'mutation' }>>()
  private readonly pending = new Map<string, Promise<void>>()
  private readonly collaborationRequests = new Map<ProfileWorkerHandle, Set<AbortController>>()
  constructor(private readonly factory: ProfileWorkerFactory) {}

  /**
   * Read a Bot identity from the same live exclusive-writer Profile worker.
   * @param profileId - Selected Account Profile.
   * @param botId - Exact local Bot ID.
   * @param signal - Caller cancellation.
   * @returns Public Bot identity or absence.
   */
  async resolveBotIdentity(profileId: string, botId: string, signal: AbortSignal): Promise<import('@deepseek-ai/dsh-host-control-protocol').HostBotIdentity | null> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.resolveBotIdentity) throw new HostAuthorityError('unavailable')
    const result = await worker.resolveBotIdentity(botId, signal)
    signal.throwIfAborted()
    this.assertCurrentWorker(profileId, worker)
    if (result !== null && result.bot_id !== botId) throw new HostAuthorityError('profile_mismatch')
    return result
  }

  /** Retain the exact Profile worker through final coordinate publication.
   * @param profileId Account Profile selected by the Parent.
   * @returns A private reader and synchronous guard for that original worker.
   */
  botSessionIdentityReceiver(profileId: string): BotSessionIdentityReceiver {
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker) throw new HostAuthorityError('unavailable')
    if (!worker.resolveBotSessionIdentity) throw new HostAuthorityError('upgrade_required')
    const read = worker.resolveBotSessionIdentity.bind(worker)
    const assertCurrent = () => { this.assertCurrentWorker(profileId, worker) }
    return { assertCurrent, read: async (target, signal) => {
      signal.throwIfAborted(); assertCurrent()
      const result = parseHostBotSessionIdentity(await read(target.bot_id, target.session_id, signal))
      signal.throwIfAborted(); assertCurrent()
      if (result !== null && (result.bot_id !== target.bot_id || result.session_id !== target.session_id))
        throw new HostAuthorityError('profile_mismatch')
      return result
    } }
  }

  /** Last emitted twin-capture diagnostic, so a polling caller cannot spam the Host log. */
  private twinCaptureState = ''

  /**
   * Capture the current Profile worker across private-twin transfer frames.
   * @param profileId - Native Profile selected by the current Account.
   * @returns The exact worker generation and its synchronous validity guard.
   */
  privateTwinWorkerReceiver(profileId: string): PrivateTwinWorkerReceiver {
    const worker = this.workers.get(profileId)
    // REQ-20261208-0002: Host stderr is forwarded into the desktop trace. Emit the failing branch
    // once per state change (counts and booleans only, no Profile identifiers).
    const state = `closed=${this.closed} worker=${worker ? 'present' : 'missing'} ` +
      `operate=${typeof worker?.operatePrivateTwin === 'function'} liveWorkers=${this.workers.size}`
    if (state !== this.twinCaptureState) {
      this.twinCaptureState = state
      console.warn(`[dsh-host] private twin capture: ${state}`)
    }
    if (this.closed || !worker) throw new HostAuthorityError('unavailable')
    if (!worker.operatePrivateTwin) throw new HostAuthorityError('upgrade_required')
    const operate = worker.operatePrivateTwin.bind(worker)
    const assertCurrent = () => { this.assertCurrentWorker(profileId, worker) }
    return { assertCurrent, operate: async (command, signal) => {
      signal.throwIfAborted(); assertCurrent()
      const result = await operate(command, signal)
      signal.throwIfAborted(); assertCurrent()
      return result
    } }
  }

  /**
   * Read one ordered page from the current Account Profile worker.
   * @param profileId - Selected Account Profile.
   * @param afterBotId - Exclusive Bot ID cursor.
   * @param limit - Maximum identities in this page.
   * @param signal - Caller cancellation.
   * @returns Public Bot roster page or absence.
   */
  async listBotRoster(profileId: string, afterBotId: string, limit: number, signal: AbortSignal):
  Promise<import('@deepseek-ai/dsh-host-control-protocol').HostBotRosterPage | null> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.listBotRoster) throw new HostAuthorityError('unavailable')
    const page = await worker.listBotRoster(afterBotId, limit, signal)
    signal.throwIfAborted()
    this.assertCurrentWorker(profileId, worker)
    if (page && (page.bots.length > limit || page.bots.some(bot => bot.bot_id <= afterBotId)))
      throw new HostAuthorityError('profile_mismatch')
    return page
  }

  /** Read participation only from the same selected live worker.
   * @param profileId Actual Account Profile.
   * @param query Original private Bot/page selector.
   * @param signal Caller cancellation.
   * @returns Current bounded read outcome.
   */
  async listBoundBotRooms(profileId: string, query: HostBoundBotRoomsQuery,
    signal: AbortSignal): Promise<HostBoundBotRoomsRead> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker) throw new HostAuthorityError('unavailable')
    if (!worker.listBoundBotRooms) throw new HostAuthorityError('upgrade_required')
    const result = await worker.listBoundBotRooms(query, signal)
    signal.throwIfAborted()
    this.assertCurrentWorker(profileId, worker)
    if (result.state === 'page' && (result.bot_id !== query.bot_id || result.items.length > query.limit ||
      result.next_cursor !== null && result.next_cursor === query.cursor)) throw new HostAuthorityError('profile_mismatch')
    return result
  }

  /**
   * Prepare one native room only in the current Account Profile worker.
   * @param profileId - Selected Account Profile.
   * @param roomId - Existing native room Session ID.
   * @param signal - Caller cancellation.
   * @returns Separate bridge Source or absence.
   */
  async prepareNativeRoom(profileId: string, roomId: string, signal: AbortSignal):
  Promise<import('@deepseek-ai/dsh-host-control-protocol').HostNativeRoomSource | null> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.prepareNativeRoom) throw new HostAuthorityError('unavailable')
    const binding = await worker.prepareNativeRoom(roomId, signal)
    signal.throwIfAborted()
    this.assertCurrentWorker(profileId, worker)
    if (binding !== null && binding.room_id !== roomId) throw new HostAuthorityError('profile_mismatch')
    return binding
  }

  /** Capture one live worker through the parent's final proof publication.
   * @param profileId Authorized Account Profile.
   * @returns Phase reader and synchronous guard for that exact worker generation.
   */
  nativeRoomPreparationReceiver(profileId: string): NativeRoomPreparationReceiver {
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker) throw new HostAuthorityError('unavailable')
    if (!worker.prepareNativeRoomPhase) throw new HostAuthorityError('upgrade_required')
    const read = worker.prepareNativeRoomPhase.bind(worker)
    const assertCurrent = () => { this.assertCurrentWorker(profileId, worker) }
    return { assertCurrent, read: async (target, signal) => {
      signal.throwIfAborted(); assertCurrent()
      const value = await read(target, signal)
      signal.throwIfAborted(); assertCurrent()
      return matchHostNativeRoomPreparationWorkerRead(parseHostNativeRoomPreparationWorkerRead(value), target)
    } }
  }

  /**
   * Use only the current Account Profile worker for an authorized Bot group command.
   * @param profileId - Selected Account Profile.
   * @param command - Host-validated group operation.
   * @param signal - Caller cancellation.
   * @returns Worker reply for the exact operation.
   */
  async operateBotGroup(profileId: string, command: HostBotGroupCommand,
    signal: AbortSignal): Promise<HostBotGroupResponse> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.operateBotGroup) throw new HostAuthorityError('unavailable')
    const result = await worker.operateBotGroup(command, signal)
    signal.throwIfAborted()
    this.assertCurrentWorker(profileId, worker)
    return result
  }

  /** Admit a native room operation only from the selected live Profile writer.
   * @param profileId Selected Account Profile.
   * @param command Bounded member or message command.
   * @param signal Caller cancellation signal.
   * @returns Reply from the same live worker generation.
   */
  async operateNativeRoom(profileId: string, command: HostNativeRoomCommand,
    signal: AbortSignal): Promise<HostNativeRoomReply> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.operateNativeRoom) throw new HostAuthorityError('unavailable')
    const reply = await worker.operateNativeRoom(command, signal)
    signal.throwIfAborted()
    this.assertCurrentWorker(profileId, worker)
    if (!matchesHostNativeRoomReply(reply, command)) throw new HostAuthorityError('profile_mismatch')
    return reply
  }

  /** Close only the original cycle in the same current Profile worker.
   * @param profileId Actual Account Profile.
   * @param command Complete frozen original join identity.
   * @param signal Caller cancellation.
   * @returns Durable left or explicit inability to close the cycle.
   */
  async retireNativeRoom(profileId: string, command: HostNativeRoomRetirementCommand,
    signal: AbortSignal): Promise<HostNativeRoomRetirementReply> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker) throw new HostAuthorityError('unavailable')
    if (!worker.retireNativeRoom) throw new HostAuthorityError('upgrade_required')
    const reply = await worker.retireNativeRoom(command, signal)
    signal.throwIfAborted()
    this.assertCurrentWorker(profileId, worker)
    return parseHostNativeRoomRetirementReply(reply)
  }

  private assertCurrentWorker(profileId: string, worker: ProfileWorkerHandle): void {
    if (this.closed || this.availableWorker(profileId) !== worker) throw new HostAuthorityError('stale')
  }

  /**
   * Refuse concurrent entry points before they materialize any Profile configuration.
   * @param profileId Profile whose live worker admission is checked.
   */
  assertProfileAvailable(profileId: string): void {
    if (this.closed || this.maintenance.has(profileId)) throw new HostAuthorityError('unavailable')
  }

  private availableWorker(profileId: string): ProfileWorkerHandle | undefined {
    this.assertProfileAvailable(profileId)
    return this.workers.get(profileId)
  }

  /**
   * Own an admitted Profile startup's document writes until they reach quiescence.
   * @param profileId Selected Profile whose documents the caller will materialize.
   * @param operation Complete startup work; its guard refuses new work once maintenance begins.
   * @param purpose Startup writers settle before maintenance; an active mutation refuses upgrade admission.
   * @returns The startup result only while ordinary Profile admission remains available.
   */
  async withProfileAdmission<T>(profileId: string, operation: (guard: () => void) => Promise<T>,
    purpose: 'startup' | 'mutation' = 'startup'): Promise<T> {
    this.assertProfileAvailable(profileId)
    let admitted = this.admissions.get(profileId)
    if (!admitted) { admitted = new Set(); this.admissions.set(profileId, admitted) }
    const guard = () => { this.assertProfileAvailable(profileId) }
    const done = Promise.resolve().then(async () => {
      guard()
      const result = await operation(guard)
      guard()
      return result
    })
    const lifetime = { done, purpose }
    admitted.add(lifetime)
    try { return await done } finally {
      admitted.delete(lifetime)
      if (!admitted.size) this.admissions.delete(profileId)
    }
  }

  /**
   * Fence native callers and worker acquisition while the owner snapshots and verifies an upgrade.
   * The caller owns data restoration and crash recovery; this method only owns live worker access.
   * @param profileId Host-authorized Profile; another Profile cannot be selected through the permit.
   * @param operation Private upgrade work; successful completion publishes its final worker.
   * @returns The operation result after releasing its process-local fence.
   */
  async withProfileMaintenance<T>(profileId: string, operation: (permit: ProfileWorkerMaintenancePermit) => Promise<T>): Promise<T> {
    this.assertProfileAvailable(profileId)
    if ([...(this.admissions.get(profileId) ?? [])].some(entry => entry.purpose === 'mutation')) {
      throw new HostAuthorityError('unavailable')
    }
    const token = Symbol('profile-maintenance')
    this.maintenance.set(profileId, token)
    const current = () => {
      if (this.closed || this.maintenance.get(profileId) !== token) throw new HostAuthorityError('stale')
    }
    let stopped = false, releasable = false
    const stop = { failed: false }
    try {
      // An already admitted startup may still be publishing owner documents before ensure().
      // Its complete lifetime must settle before taking a source snapshot.
      await Promise.allSettled([...(this.admissions.get(profileId) ?? [])].map(entry => entry.done))
      await this.dispose(profileId)
      stopped = true
      current()
      const result = await operation({
        assertCurrent: current,
        ensure: async (input) => {
          current()
          if (input.profileId !== profileId) throw new HostAuthorityError('profile_mismatch')
          await this.serial(profileId, async () => {
            current()
            if (!this.workers.has(profileId)) await this.startOwned(input)
            current()
          })
        },
        activate: () => Promise.resolve().then(() => {
          current()
          const worker = this.workers.get(profileId)
          if (!worker || worker.viewOrigin === undefined || worker.generation === undefined || worker.bootstrapCookie === undefined) {
            throw new HostAuthorityError('unavailable')
          }
          return { origin: worker.viewOrigin, generation: worker.generation, bootstrapCookie: worker.bootstrapCookie }
        }),
        dispose: async () => {
          current()
          try { await this.dispose(profileId) } catch (error) { stop.failed = true; throw error }
          current()
        },
      })
      releasable = true
      return result
    } catch (error) {
      if (stopped && !stop.failed) {
        await this.dispose(profileId)
        releasable = true
      }
      throw error
    } finally {
      if (releasable) this.maintenance.delete(profileId)
    }
  }

  /**
   * Start one Profile worker with an explicit, non-ambient environment.
   * @param input - Profile root, credential handle, and allowed plugin roots.
   */
  async start(input: StartProfileWorkerInput): Promise<void> {
    this.assertProfileAvailable(input.profileId)
    return this.serial(input.profileId, () => this.startOwned(input))
  }

  private async startOwned(input: StartProfileWorkerInput): Promise<void> {
    if (this.workers.has(input.profileId)) throw new HostAuthorityError('conflict')
    const spec: ProfileWorkerSpec = {
      ...input,
      pluginRoots: [...input.pluginRoots],
      env: {},
    }
    this.workers.set(input.profileId, await this.factory(spec))
  }

  /**
   * Start a Profile worker once and reuse the running generation on retries.
   * @param input - Profile-owned runtime inputs.
   */
  async ensure(input: StartProfileWorkerInput): Promise<void> {
    this.assertProfileAvailable(input.profileId)
    await this.serial(input.profileId, async () => {
      if (!this.workers.has(input.profileId)) await this.startOwned(input)
    })
  }

  /**
   * Return the Host-verified listener for one running Profile worker.
   * @param profileId - Profile whose leased view is activated.
   * @returns exact loopback origin and worker generation.
   */
  async activate(profileId: string): Promise<{
    readonly origin: string
    readonly generation: number
    readonly bootstrapCookie: { readonly name: string; readonly value: string }
  }> {
    await Promise.resolve()
    const worker = this.availableWorker(profileId)
    if (!worker || worker.viewOrigin === undefined || worker.generation === undefined || worker.bootstrapCookie === undefined) {
      throw new HostAuthorityError('unavailable')
    }
    return { origin: worker.viewOrigin, generation: worker.generation, bootstrapCookie: worker.bootstrapCookie }
  }

  /**
   * Invoke the running Profile worker without exposing its private token.
   * @param profileId - Profile containing the selected model and credentials.
   * @param text - one bounded user input.
   * @param signal - request cancellation from the owning Host connection.
   * @returns the selected model identity and bounded answer text.
   */
  async generateText(profileId: string, text: string, signal: AbortSignal): Promise<{
    readonly provider: string
    readonly model: string
    readonly text: string
  }> {
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.generateText) throw new HostAuthorityError('unavailable')
    return worker.generateText(text, signal)
  }

  /**
   * Read the selected worker and discard replies after its generation is disposed.
   * @param profileId - Account Profile resolved by the Host authority.
   * @param target - Registry workspace and Session identities.
   * @param signal - Owning connection cancellation.
   * @returns The effective choice; unavailable, replaced, mismatched or cancelled reads reject.
   */
  async inspectWorkspaceModelSelection(
    profileId: string,
    target: HostWorkspaceModelSelectionTarget,
    signal: AbortSignal,
  ): Promise<HostWorkspaceModelSelection> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.inspectWorkspaceModelSelection) throw new HostAuthorityError('unavailable')
    const current = () => !this.closed && this.availableWorker(profileId) === worker
    const result = await worker.inspectWorkspaceModelSelection(target, signal)
    signal.throwIfAborted()
    if (!current()) throw new HostAuthorityError('stale')
    if (result.workspace_id !== target.workspace_id || result.session_id !== target.session_id) {
      throw new HostAuthorityError('profile_mismatch')
    }
    return result
  }

  /** Read only the currently selected Account Profile's durable archive phase.
   * @param profileId - Authorized Profile identity.
   * @param target - Exact token and Account tuple.
   * @param signal - Owning connection cancellation.
   * @returns Current worker's persisted phase.
   */
  async inspectCollaborationArchiveState(
    profileId: string, target: HostCollaborationArchiveStateTarget, signal: AbortSignal,
  ): Promise<HostCollaborationArchiveStateValue> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.inspectCollaborationArchiveState) throw new HostAuthorityError('unavailable')
    const current = () => !this.closed && this.availableWorker(profileId) === worker
    const result = await worker.inspectCollaborationArchiveState(target, signal)
    signal.throwIfAborted()
    if (!current()) throw new HostAuthorityError('stale')
    return result
  }

  /** Discard a recovered token from a worker replaced while the lookup was pending.
   * @param profileId - Authorized Account Profile.
   * @param target - Session and Account tuple without a caller token.
   * @param signal - Owning control connection cancellation.
   * @returns Current worker's original token or explicit absence.
   */
  async inspectCollaborationArchiveIntent(
    profileId: string, target: HostCollaborationArchiveIntentTarget, signal: AbortSignal,
  ): Promise<HostCollaborationArchiveIntentValue> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.inspectCollaborationArchiveIntent) throw new HostAuthorityError('unavailable')
    const result = await worker.inspectCollaborationArchiveIntent(target, signal)
    signal.throwIfAborted()
    this.assertCurrentWorker(profileId, worker)
    return result
  }

  /** An uncertain reply after a worker replacement must be reconciled by the durable token.
   * @param profileId - Authorized Profile identity.
   * @param target - Exact token and phase action.
   * @param signal - Owning connection cancellation.
   * @returns Current worker's persisted phase.
   */
  async transitionCollaborationArchive(
    profileId: string, target: HostCollaborationArchiveTransitionTarget, signal: AbortSignal,
  ): Promise<HostCollaborationArchiveTransitionResult> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.transitionCollaborationArchive) throw new HostAuthorityError('unavailable')
    const result = await worker.transitionCollaborationArchive(target, signal)
    signal.throwIfAborted()
    this.assertCurrentWorker(profileId, worker)
    return result
  }

  /** Discard acknowledgements from a replaced Profile worker after the durable write.
   * @param profileId - Account-authorized Profile identity.
   * @param challenge - Exact preparing group and original Session.
   * @param signal - Owning connection cancellation.
   * @returns Current worker's persisted fence.
   */
  async installGroupInputFence(
    profileId: string, challenge: HostGroupInputFenceChallenge, signal: AbortSignal,
  ): Promise<HostGroupInputFenceValue> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.installGroupInputFence) throw new HostAuthorityError('unavailable')
    const result = await worker.installGroupInputFence(challenge, signal)
    signal.throwIfAborted()
    this.assertCurrentWorker(profileId, worker)
    return result
  }

  /**
   * Read the selected worker and discard replies after its generation is disposed.
   * @param profileId - Account Profile resolved by the Host authority.
   * @param input - Original journal read or receipt acknowledgement.
   * @param signal - Owning connection cancellation.
   * @returns Matched committed metadata from the unchanged worker generation.
   */
  async rootJournal(profileId: string, input: HostRootJournalCommand, signal: AbortSignal): Promise<HostRootJournalMetadata> {
    signal.throwIfAborted()
    const command = parseHostRootJournalCommand(input), worker = this.availableWorker(profileId)
    if (this.closed || !worker?.rootJournal) throw new HostAuthorityError('unavailable')
    const current = () => !this.closed && this.availableWorker(profileId) === worker
    const result = await worker.rootJournal(command, signal)
    signal.throwIfAborted()
    if (!current()) throw new HostAuthorityError('stale')
    return matchHostRootJournalMetadata(result, command)
  }
  /** Read live attempt metadata and discard replies from replaced or stopped workers.
   * @param profileId - Account-authorized Profile.
   * @param target - Original root lookup.
   * @param attemptId - Persisted fresh attempt identity.
   * @param binding - Current parent-derived connection ownership digest.
   * @param signal - Request cancellation.
   * @returns Matched metadata from the unchanged worker generation.
   */
  async inspectRootPlanningAttempt(profileId: string, target: HostRootSubmissionTarget, attemptId: HostControlRequestId,
    binding: string, signal: AbortSignal): Promise<HostRootPlanningAttemptDescriptor> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.inspectRootPlanningAttempt) throw new HostAuthorityError('unavailable')
    const current = () => !this.closed && this.availableWorker(profileId) === worker
    const result = await worker.inspectRootPlanningAttempt(target, attemptId, binding, signal)
    signal.throwIfAborted()
    if (!current()) throw new HostAuthorityError('stale')
    return matchHostRootPlanningAttemptTarget(result, target, attemptId)
  }
  /** Read committed root binding metadata.
   * @param profileId - Current Account Profile.
   * @param target - Original journal lookup.
   * @param signal - Owning connection cancellation.
   * @returns Metadata from the unchanged worker generation.
   */
  async inspectCollaborationRoot(
    profileId: string,
    target: HostRootSubmissionTarget,
    signal: AbortSignal,
  ): Promise<HostRootSubmissionDescriptor> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.inspectCollaborationRoot) throw new HostAuthorityError('unavailable')
    const current = () => !this.closed && this.availableWorker(profileId) === worker
    const result = await worker.inspectCollaborationRoot(target, signal)
    signal.throwIfAborted()
    if (!current()) throw new HostAuthorityError('stale')
    const source = result.source_descriptor
    if (result.namespace_id !== target.namespace_id || result.command_id !== target.command_id
      || source.workspace_id !== target.workspace_id || source.session_id !== target.session_id
      || source.source_message_id !== target.source_message_id || source.source_revision !== target.source_revision) {
      throw new HostAuthorityError('profile_mismatch')
    }
    return result
  }
  /**
   * Read the selected worker and discard replies after its generation is disposed.
   * @param profileId - Account Profile resolved by the Host authority.
   * @param target - Original Source coordinates.
   * @param signal - Owning connection cancellation.
   * @returns The committed digest; unavailable, replaced, mismatched or cancelled reads reject.
   */
  async inspectCollaborationSource(
    profileId: string,
    target: HostCollaborationSourceTarget,
    signal: AbortSignal,
  ): Promise<HostCollaborationSourceDescriptor> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.inspectCollaborationSource) throw new HostAuthorityError('unavailable')
    const current = () => !this.closed && this.availableWorker(profileId) === worker
    const result = await worker.inspectCollaborationSource(target, signal)
    signal.throwIfAborted()
    if (!current()) throw new HostAuthorityError('stale')
    if (result.workspace_id !== target.workspace_id || result.session_id !== target.session_id
      || result.source_message_id !== target.source_message_id || result.source_revision !== target.source_revision) {
      throw new HostAuthorityError('profile_mismatch')
    }
    return result
  }
  /**
   * Read a separately committed reference selection from the original current worker.
   * @param profileId - Account Profile resolved by the parent authority.
   * @param target - Exact original Source coordinates.
   * @param requestDigest - Complete reference reservation digest; it creates no record.
   * @param signal - Current connection cancellation.
   * @returns original grant; missing, replaced, cancelled or mismatched workers refuse.
   */
  async readCollaborationReferenceGrant(profileId: string, target: HostCollaborationSourceTarget,
    requestDigest: HostControlSha256, signal: AbortSignal): Promise<HostCollaborationReferenceGrant> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.readCollaborationReferenceGrant) throw new HostAuthorityError('unavailable')
    const current = () => !this.closed && this.availableWorker(profileId) === worker
    const result = await worker.readCollaborationReferenceGrant(target, requestDigest, signal)
    signal.throwIfAborted()
    if (!current()) throw new HostAuthorityError('stale')
    if (result.workspace_id !== target.workspace_id || result.session_id !== target.session_id
      || result.source_message_id !== target.source_message_id || result.source_revision !== target.source_revision
      || result.reference_request_digest !== requestDigest) throw new HostAuthorityError('profile_mismatch')
    return result
  }

  /**
   * Capture authorized locator metadata with the current worker's separate Reference token.
   * @param profileId - Current Account Profile resolved by Host authority.
   * @param selection - Coordinator-authorized selection; no content or computed fields.
   * @param signal - Current connection cancellation.
   * @returns untrusted computed metadata; disposed, replaced and cancelled workers refuse.
   */
  async captureCollaborationReferenceSelection(profileId: string, selection: HostCollaborationReferenceSelection,
    signal: AbortSignal): Promise<HostRemoteSessionJson> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.captureCollaborationReferenceSelection) throw new HostAuthorityError('unavailable')
    const current = () => !this.closed && this.availableWorker(profileId) === worker
    const result = await worker.captureCollaborationReferenceSelection(selection, signal)
    signal.throwIfAborted()
    if (!current()) throw new HostAuthorityError('stale')
    return result
  }

  /**
   * Read a selected-byte chunk through the current worker's independent Reference capability.
   * @param profileId - Current Account Profile resolved by Host authority.
   * @param target - Original Source, full committed reservation digest and byte offset.
   * @param signal - Current connection cancellation.
   * @returns Chunk only while the original worker is current; disposed, replaced and cancelled reads refuse.
   */
  async readCollaborationReferenceContent(profileId: string, target: HostCollaborationReferenceContentTarget,
    signal: AbortSignal): Promise<HostCollaborationReferenceContentChunk> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.readCollaborationReferenceContent) throw new HostAuthorityError('unavailable')
    const current = () => !this.closed && this.availableWorker(profileId) === worker
    const result = await worker.readCollaborationReferenceContent(target, signal)
    signal.throwIfAborted()
    if (!current()) throw new HostAuthorityError('stale')
    return result
  }

  /**
   * Execute private analysis using the original Account worker generation.
   * @param profileId - Host-authorized Profile identity.
   * @param command - Bounded prepare/dispatch JSON with Host-derived binding digest.
   * @param signal - Current connection cancellation.
   * @returns original worker result; replacement, closure or cancellation rejects.
   */
  async collaborationAnalysis(profileId: string, command: HostRemoteSessionJson, signal: AbortSignal): Promise<HostRemoteSessionJson> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.collaborationAnalysis) throw new HostAuthorityError('unavailable')
    const current = () => !this.closed && this.availableWorker(profileId) === worker
    const controller = new AbortController(), requests = this.collaborationRequests.get(worker) ?? new Set<AbortController>()
    requests.add(controller); this.collaborationRequests.set(worker, requests)
    const owned = AbortSignal.any([signal, controller.signal])
    try {
      const result = await worker.collaborationAnalysis(command, owned)
      owned.throwIfAborted()
      if (!current()) throw new HostAuthorityError('stale')
      return result
    } finally {
      requests.delete(controller)
      if (!requests.size) this.collaborationRequests.delete(worker)
    }
  }

  /** Capture one actual child through original cut read, installation signing and Ack persistence.
   * @param profileId - Current Account Profile resolved by the parent.
   * @returns Private receiver rejecting replacement or disposal of the original worker.
   */
  taskCoordinationReceiver(profileId: string): TaskCoordinationReceiver {
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.collaborationAnalysis || !worker.workerId) throw new HostAuthorityError('unavailable')
    const assertCurrent = () =>{  this.assertCurrentWorker(profileId, worker) }
    return { workerId: worker.workerId, assertCurrent, execute: async (command, signal) => {
      signal.throwIfAborted(); assertCurrent()
      const result = await this.collaborationAnalysis(profileId, command, signal)
      signal.throwIfAborted(); assertCurrent()
      return result
    } }
  }
  /**
   * Capture a current worker for the complete original reply upload and durable commit.
   * @param profileId - Verified Account's running Profile, selected by parent authority.
   * @returns Private receiver that refuses closure, worker replacement or cancellation before and after writes.
   */
  collaborationDeliveryReceiver(profileId: string): CollaborationDeliveryReceiver {
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.receiveCollaborationDelivery) throw new HostAuthorityError('unavailable')
    const receive = worker.receiveCollaborationDelivery.bind(worker)
    const assertCurrent = () => {
      if (this.closed || this.availableWorker(profileId) !== worker) throw new HostAuthorityError('stale')
    }
    return { assertCurrent, receive: async (capsule, signal) => {
      signal.throwIfAborted(); assertCurrent()
      const result = await receive(capsule, signal)
      signal.throwIfAborted(); assertCurrent()
      return result
    } }
  }

  /**
   * Read original Source JSON from the current Account Profile worker.
   * @param profileId - Host-authorized Profile.
   * @param target - Exact journal identity.
   * @param signal - Owning connection cancellation.
   * @returns Original capsule; replaced, detached, unsupported or cancelled workers reject.
   */
  async readCollaborationSourceSnapshot(
    profileId: string,
    target: HostCollaborationSourceTarget,
    signal: AbortSignal,
  ): Promise<HostCollaborationSourceSnapshot> {
    signal.throwIfAborted()
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.readCollaborationSourceSnapshot) throw new HostAuthorityError('unavailable')
    const current = () => !this.closed && this.availableWorker(profileId) === worker
    const result = await worker.readCollaborationSourceSnapshot(target, signal)
    signal.throwIfAborted()
    if (!current()) throw new HostAuthorityError('stale')
    const d = result.descriptor
    if (
      d.workspace_id !== target.workspace_id ||
      d.session_id !== target.session_id ||
      d.source_message_id !== target.source_message_id ||
      d.source_revision !== target.source_revision
    )
      throw new HostAuthorityError('profile_mismatch')
    return result
  }

  /**
   * Execute one closed Session command in the running Profile worker.
   * @param profileId - Active Profile identity.
   * @param command - Validated Session operation.
   * @param signal - Cancellation for this request.
   * @returns The worker's JSON response.
   */
  async remoteSession(
    profileId: string,
    command: HostRemoteSessionCommand,
    signal: AbortSignal,
  ): Promise<HostRemoteSessionJson> {
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.remoteSession) throw new HostAuthorityError('unavailable')
    return worker.remoteSession(command, signal)
  }

  /**
   * Invoke a read in the active Profile worker without releasing its private token.
   * @param profileId - Lease-selected Profile identity.
   * @param endpoint - Exact read endpoint.
   * @param payload - Bounded RPC arguments.
   * @param signal - Request cancellation.
   * @returns The worker's read projection.
   */
  async remoteUiRead(profileId: string, endpoint: string, payload: unknown, signal: AbortSignal): Promise<unknown> {
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.remoteUiRead) throw new HostAuthorityError('unavailable')
    return worker.remoteUiRead(endpoint, payload, signal)
  }

  /**
   * Open the active Profile worker's native Session event stream.
   * @param profileId - Lease-selected Profile identity.
   * @param endpoint - Exact Session-follow endpoint.
   * @param payload - Validated Session-follow arguments.
   * @param signal - Host-owned cancellation signal.
   * @param itemChunks - Explicitly negotiated source-side history fragmentation.
   * @returns Native Session events until cancellation or end.
   */
  remoteUiStream(profileId: string, endpoint: string, payload: unknown, signal: AbortSignal, itemChunks = false): AsyncIterable<unknown> {
    const worker = this.availableWorker(profileId)
    if (this.closed || !worker?.remoteUiStream) throw new HostAuthorityError('unavailable')
    return worker.remoteUiStream(endpoint, payload, signal, itemChunks)
  }

  /**
   * Stop notifications before cancellation, then await the child's exit.
   * @param profileId - worker owner to dispose.
   */
  async dispose(profileId: string): Promise<void> {
    return this.serial(profileId, () => this.disposeOwned(profileId))
  }

  private async disposeOwned(profileId: string): Promise<void> {
    const worker = this.workers.get(profileId)
    if (!worker) return
    for (const controller of this.collaborationRequests.get(worker) ?? []) controller.abort(new HostAuthorityError('stale'))
    this.workers.delete(profileId)
    worker.closeNotifications()
    worker.abort()
    await worker.done
  }

  private serial(profileId: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.pending.get(profileId) ?? Promise.resolve()
    const current = previous.then(operation)
    // A failed start has no retained worker. Later cleanup must still run and await the same owner.
    const settled = current.catch(() => {}).finally(() => {
      if (this.pending.get(profileId) === settled) this.pending.delete(profileId)
    })
    this.pending.set(profileId, settled)
    return current
  }

  /** Permanently refuse new starts and dispose all children, including pending starts, despite individual failures. */
  async disposeAll(): Promise<void> {
    this.closed = true
    for (const requests of this.collaborationRequests.values()) for (const controller of requests)
      controller.abort(new HostAuthorityError('stale'))
    await Promise.allSettled([...this.admissions.values()].flatMap(admitted => [...admitted].map(entry => entry.done)))
    const ids = new Set([...this.workers.keys(), ...this.pending.keys()])
    const results = await Promise.allSettled([...ids].map(profileId => this.dispose(profileId)))
    const failed = results.find(result => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
  }
}

/**
 * Bind original Profile readers for the platform startup compositions.
 * @param workers - Supervisor owning the current unlocked Profile generations.
 * @returns Source and reference readers with their supervisor receiver retained; cloud transfer requires separate authority.
 */
export function collaborationWorkerReaders(workers: ProfileWorkerSupervisor): Pick<HostControlAuthorityOptions,
  'inspectWorkspaceModelSelection' | 'inspectCollaborationArchiveState' | 'installGroupInputFence' | 'inspectCollaborationArchiveIntent' | 'transitionCollaborationArchive' | 'inspectCollaborationSource' | 'readCollaborationSourceSnapshot' | 'readCollaborationReferenceGrant'
  | 'captureCollaborationReferenceSelection' | 'readCollaborationReferenceContent'> {
  return {
    inspectWorkspaceModelSelection: workers.inspectWorkspaceModelSelection.bind(workers),
    inspectCollaborationArchiveState: workers.inspectCollaborationArchiveState.bind(workers),
    installGroupInputFence: workers.installGroupInputFence.bind(workers),
    inspectCollaborationArchiveIntent: workers.inspectCollaborationArchiveIntent.bind(workers),
    transitionCollaborationArchive: workers.transitionCollaborationArchive.bind(workers),
    inspectCollaborationSource: workers.inspectCollaborationSource.bind(workers),
    readCollaborationSourceSnapshot: workers.readCollaborationSourceSnapshot.bind(workers),
    readCollaborationReferenceGrant: workers.readCollaborationReferenceGrant.bind(workers),
    captureCollaborationReferenceSelection: workers.captureCollaborationReferenceSelection.bind(workers),
    readCollaborationReferenceContent: workers.readCollaborationReferenceContent.bind(workers),
  }
}
