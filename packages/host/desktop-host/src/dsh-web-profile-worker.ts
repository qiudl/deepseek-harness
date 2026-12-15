import { parseHostRuntimeEntryOriginsConfiguration, type HostRuntimeEntryOriginsConfiguration } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostTaskCoordinationEnvironment, type HostTaskCoordinationEnvironment } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostProjectMemoryJson, parseHostProjectMemoryEnvironment, type HostProjectMemoryEnvironment } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostBotGroupPublicKeyring, type HostBotGroupPublicKeyring } from '@deepseek-ai/dsh-host-control-protocol'
import { NativeRoomDrain, type NativeRoomSettlementSubscription } from './native-room-drain.ts'
import { parseHostNativeRoomPreparationTarget, parseHostNativeRoomPreparationWorkerRead,
  matchHostNativeRoomPreparationWorkerRead, HOST_NATIVE_ROOM_PREPARATION_MAX_FRAME_BYTES,
  type HostNativeRoomPreparationTarget, type HostNativeRoomPreparationWorkerRead } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostNativeRoomRetirementCommand, parseHostNativeRoomRetirementReply, type HostNativeRoomRetirementCommand, type HostNativeRoomRetirementReply } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostBoundBotRoomsQuery, parseHostBoundBotRoomsRead, type HostBoundBotRoomsQuery, type HostBoundBotRoomsRead } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostSourceAnalysisOutput, matchHostRootPlanningAttemptTarget } from '@deepseek-ai/dsh-host-control-protocol'
import type { HostRootPlanningAttemptDescriptor, HostControlRequestId } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostRootJournalCommand, matchHostRootJournalMetadata, type HostRootJournalCommand, type HostRootJournalMetadata } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostRootSubmissionDescriptor } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostBotSessionTarget, parseHostBotSessionIdentity, type HostBotSessionCoordinates } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostBotIdentity, parseHostBotIdentityTarget,
  parseHostBotRosterPage, parseHostBotRosterTarget } from '@deepseek-ai/dsh-host-control-protocol'
import type { HostBotIdentity, HostBotRosterPage } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostNativeRoomSource, parseHostNativeRoomTarget,
  type HostNativeRoomSource } from '@deepseek-ai/dsh-host-control-protocol'
import { matchesHostNativeRoomReply, parseHostNativeRoomCommand, parseHostNativeRoomReply,
  type HostNativeRoomCommand, type HostNativeRoomReply } from '@deepseek-ai/dsh-host-control-protocol'
import { matchesHostBotGroupResponse, parseHostBotGroupCommand,
  parseHostBotGroupResponse, type HostBotGroupCommand, type HostBotGroupResponse,
} from '@deepseek-ai/dsh-host-control-protocol'
import type { HostRootSubmissionTarget, HostRootSubmissionDescriptor } from '@deepseek-ai/dsh-host-control-protocol'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import type { HostCollaborationDeliveryCapsule } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostCollaborationReferenceGrant, parseHostCollaborationReferenceContentChunk,
  parseHostCollaborationReferenceContentTarget } from '@deepseek-ai/dsh-host-control-protocol'
import type { HostCollaborationReferenceContentTarget, HostCollaborationReferenceContentChunk } from '@deepseek-ai/dsh-host-control-protocol'
import type { HostCollaborationReferenceTarget, HostControlSha256 } from '@deepseek-ai/dsh-host-control-protocol'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { parseHostRemoteSessionJson, parseHostWorkspaceModelSelection, parseHostCollaborationSourceDescriptor, parseHostCollaborationSourceSnapshot } from '@deepseek-ai/dsh-host-control-protocol'
import type { HostWorkspaceModelSelectionTarget, HostWorkspaceModelSelection, HostCollaborationSourceTarget, HostCollaborationSourceDescriptor, HostCollaborationSourceSnapshot, HostRemoteSessionCommand, HostRemoteSessionJson } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostCollaborationArchiveStateValue,
  parseHostGroupInputFenceChallenge, parseHostGroupInputFenceValue,
  type HostGroupInputFenceChallenge, type HostGroupInputFenceValue,
  parseHostCollaborationArchiveIntentTarget, parseHostCollaborationArchiveIntentValue,
  parseHostCollaborationArchiveTransitionTarget, parseHostCollaborationArchiveTransitionResult,
  type HostCollaborationArchiveIntentTarget, type HostCollaborationArchiveIntentValue,
  type HostCollaborationArchiveStateTarget, type HostCollaborationArchiveTransitionTarget,
  type HostCollaborationArchiveTransitionResult } from '@deepseek-ai/dsh-host-control-protocol'
import type { ProfileWorkerHandle, ProfileWorkerSpec } from './types.ts'
import { HostAuthorityError } from './types.ts'
import { openRemoteUiWorkerStream } from './remote-ui-stream-client.ts'
import { PRIVATE_TWIN_NATIVE_SNAPSHOT_BYTES } from '@deepseek-ai/dsh-host-control-protocol'
import { parsePrivateTwinWorkerCommand, parsePrivateTwinWorkerReply, PRIVATE_TWIN_WORKER_MAX_CLAIM_BYTES,
  PRIVATE_TWIN_WORKER_PATH, type PrivateTwinWorkerCommand, type PrivateTwinWorkerReply } from './private-twin-worker-protocol.ts'

const execFileAsync = promisify(execFile)
const gzipAsync = promisify(gzip)
const REMOTE_UI_ASSET_MAX_BYTES = 16 * 1024 * 1024
const REMOTE_UI_ASSET_CHUNK_BYTES = 24 * 1024
const REMOTE_UI_GZIP_MAX_BYTES = REMOTE_UI_ASSET_MAX_BYTES + 64 * 1024
type RemoteUiAssetEntry = { readonly url: string; readonly bytes: Buffer; gzip?: Promise<Buffer> }
type RemoteUiAssetCache = { entries?: Map<string, Promise<RemoteUiAssetEntry>> }
// Each entry is bounded by the existing raw and gzip asset limits.
const REMOTE_UI_ASSET_CACHE_ENTRIES = 4
const READY_LINE = /^dsh web: (http:\/\/127\.0\.0\.1:(?:[1-9]\d{0,4})(?:\/[^\s?]*)?(?:\?[^\s]*)?)(?: \(LAN: .+\))?$/u
const RESERVED_ENV = new Set([
  'DSH_PROFILE_OPERATION_ORIGIN_KEYRINGS',
  'DSH_PROFILE_RUNTIME_ENTRY_ORIGINS',
  'DSH_PROFILE_PROJECT_OPERATION_MEMORY_ENVIRONMENTS',
  'DSH_PROFILE_TASK_COORDINATION_ENVIRONMENTS',
  'DSH_PROFILE_WORKER_ID',
  'DSH_HOME', 'DSH_PROFILE_ID', 'DSH_PROFILE_CREDENTIAL_HANDLE', 'DSH_PROFILE_PLUGIN_ROOTS',
  'DSH_PROFILE_MODEL_TOKEN', 'DSH_PROFILE_WORKSPACE_MODEL_TOKEN', 'DSH_PROFILE_ARCHIVE_TRANSITION_TOKEN', 'DSH_PROFILE_SOURCE_TOKEN',
  'DSH_PROFILE_ANALYSIS_TOKEN', 'DSH_PROFILE_REFERENCE_TOKEN',
  'DSH_PROFILE_DELIVERY_TOKEN',
  'DSH_PROFILE_REMOTE_SESSION_TOKEN',
  'DSH_PROFILE_REMOTE_UI_TOKEN',
  'DSH_PROFILE_PRIVATE_TWIN_TOKEN',
  'DSH_PROFILE_PNPM_ENTRYPOINT',
  'DSH_SLARK_EMBEDDED',
])

/** Classified failure from the authenticated worker model endpoint. */
export class DesktopModelWorkerError extends Error {
  constructor(readonly code: 'invalid_input' | 'no_default_model' | 'missing_credential'
    | 'provider_failed' | 'cancelled' | 'timeout' | 'response_too_large') {
    super(code)
    this.name = 'DesktopModelWorkerError'
  }
}

/** Verifies that a child PID, rather than another local process, owns a loopback listener. */
export type ProfileListenerAttestor = (pid: number, origin: string) => Promise<void>

/** Launch configuration for `dsh --profile web` Profile workers. */
export interface DshWebProfileWorkerFactoryOptions {
  /** Set by the managed Native runtime when the paired Slark plugin is installed. */
  readonly enablePrivateTwin?: boolean
  readonly runtimeEntryOrigins?: HostRuntimeEntryOriginsConfiguration
  readonly projectOperationMemoryEnvironments?: readonly HostProjectMemoryEnvironment[]
  readonly taskCoordinationEnvironments?: readonly HostTaskCoordinationEnvironment[]
  readonly operationOriginKeyrings?: readonly HostBotGroupPublicKeyring[]
  readonly nodeExecutablePath: string
  readonly dshEntrypointPath: string
  readonly pnpmEntrypointPath?: string
  readonly attestListener?: ProfileListenerAttestor
  readonly readyTimeoutMs?: number
  readonly abortTimeoutMs?: number
}

/** @internal Verify the Web worker's macOS loopback listener ownership. */
export async function attestMacOSListener(pid: number, origin: string): Promise<void> {
  if (process.platform !== 'darwin') throw new HostAuthorityError('unavailable')
  const port = new URL(origin).port
  const { stdout } = await execFileAsync('/usr/sbin/lsof', [
    '-nP', '-a', '-p', String(pid), `-iTCP@127.0.0.1:${port}`, '-sTCP:LISTEN', '-Fn',
  ], { encoding: 'utf8', maxBuffer: 64 * 1024 })
  if (!stdout.split(/\r?\n/u).includes(`p${String(pid)}`)) throw new HostAuthorityError('unavailable')
}

function readyView(line: string): { readonly origin: string; readonly authenticatedUrl: string } | undefined {
  const match = READY_LINE.exec(line)
  if (!match?.[1]) return undefined
  const parsed = new URL(match[1])
  return { origin: parsed.origin, authenticatedUrl: parsed.toString() }
}

/** Project local document-relative plugin references onto the remote Host's root-only asset route. */
function remoteBootReferences(value: unknown): unknown {
  const record = (item: unknown): item is Record<string, unknown> =>
    typeof item === 'object' && item !== null && !Array.isArray(item)
  const root = (url: unknown): unknown =>
    typeof url === 'string' && url.startsWith('plugins/') ? `/${url}` : url
  if (!record(value) || !Array.isArray(value.injections)) return value
  return { ...value, injections: value.injections.map((item: unknown) => {
    if (!record(item)) return item
    if (item.kind === 'script-src' || item.kind === 'script-preload') {
      return { ...item, src: root(item.src) }
    }
    if (item.kind !== 'global' || item.name !== '__DSH_BOOT__' || !record(item.value)) return item
    const graph = item.value
    return { ...item, value: {
      ...graph,
      entries: Array.isArray(graph.entries) ? graph.entries.map((entry: unknown) =>
        record(entry) ? { ...entry, url: root(entry.url) } : entry) : graph.entries,
      batches: Array.isArray(graph.batches) ? graph.batches.map((batch: unknown) =>
        record(batch) ? { ...batch, url: root(batch.url) } : batch) : graph.batches,
    } }
  }) }
}

async function exchangeBootstrap(
  authenticatedUrl: string,
  origin: string,
  signal: AbortSignal,
): Promise<{ readonly name: string; readonly value: string }> {
  const response = await fetch(authenticatedUrl, { redirect: 'manual', signal })
  await response.body?.cancel()
  const location = response.headers.get('location')
  if (response.status !== 303 || (location !== '/' && location !== './')) throw new HostAuthorityError('unavailable')
  const cookies = response.headers.getSetCookie()
  if (cookies.length !== 1) throw new HostAuthorityError('unavailable')
  const cookie = cookies[0] as string
  const match = new RegExp(
    '^(dsh-auth-[A-Za-z0-9_-]+)=(v1\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+)'
    + '; Max-Age=\\d+; Path=/; Expires=[^;]+; HttpOnly; SameSite=Strict$',
    'u',
  ).exec(cookie)
  if (match === null) throw new HostAuthorityError('unavailable')
  const name = match[1] as string
  const value = match[2] as string
  const unauthorized = await fetch(`${origin}/`, { redirect: 'manual', signal })
  await unauthorized.body?.cancel()
  if (unauthorized.status !== 401) throw new HostAuthorityError('unavailable')
  const authorized = await fetch(`${origin}/`, {
    headers: { cookie: `${name}=${value}` }, redirect: 'manual', signal,
  })
  await authorized.body?.cancel()
  if (authorized.status !== 200) throw new HostAuthorityError('unavailable')
  return { name, value }
}

/** Real child-process factory for one existing `dsh web` composition per Person Profile. */
export class DshWebProfileWorkerFactory {
  private readonly projectOperationMemoryEnvironments: readonly HostProjectMemoryEnvironment[]
  private readonly taskCoordinationEnvironments: readonly HostTaskCoordinationEnvironment[]
  private readonly runtimeEntryOrigins: HostRuntimeEntryOriginsConfiguration | undefined
  private readonly operationOriginKeyrings: readonly HostBotGroupPublicKeyring[]
  private generation = 0
  private readonly nativeDrain = new NativeRoomDrain()
  constructor(private readonly options: DshWebProfileWorkerFactoryOptions) {
    this.taskCoordinationEnvironments = (options.taskCoordinationEnvironments ?? []).map(parseHostTaskCoordinationEnvironment)
    this.projectOperationMemoryEnvironments = (options.projectOperationMemoryEnvironments ?? []).map(parseHostProjectMemoryEnvironment)
    this.runtimeEntryOrigins = options.runtimeEntryOrigins === undefined ? undefined
      : parseHostRuntimeEntryOriginsConfiguration(options.runtimeEntryOrigins)
    this.operationOriginKeyrings = (options.operationOriginKeyrings ?? []).map(parseHostBotGroupPublicKeyring)
    if (!isAbsolute(options.nodeExecutablePath) || !isAbsolute(options.dshEntrypointPath)
      || options.pnpmEntrypointPath !== undefined && !isAbsolute(options.pnpmEntrypointPath)) throw new HostAuthorityError('invalid_input')
  }

  /**
   * Launch an existing Web profile with a Profile-scoped DSH home and attest its listener.
   * @param spec - selected Person Profile root and opaque local handles.
   * @returns lifecycle plus a Host-verified token-free loopback origin.
   */
  async create(spec: ProfileWorkerSpec): Promise<ProfileWorkerHandle> {
    if (Object.keys(spec.env).some(key => RESERVED_ENV.has(key))) throw new HostAuthorityError('invalid_input')
    const root = realpathSync(spec.profileRoot)
    const workerId = randomUUID()
    const sourceToken = randomBytes(32).toString('base64url')
    const referenceToken = randomBytes(32).toString('base64url')
    const analysisToken = randomBytes(32).toString('base64url')
    const deliveryToken = randomBytes(32).toString('base64url')
    const workspaceModelToken = randomBytes(32).toString('base64url')
    const archiveTransitionToken = randomBytes(32).toString('base64url')
    const modelToken = randomBytes(32).toString('base64url')
    const remoteSessionToken = randomBytes(32).toString('base64url')
    const remoteUiToken = randomBytes(32).toString('base64url')
    const privateTwinToken = this.options.enablePrivateTwin === true && spec.allowPrivateTwin === true
      ? randomBytes(32).toString('base64url') : undefined
    const child = spawn(this.options.nodeExecutablePath, [
      this.options.dshEntrypointPath, '--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', '0',
    ], {
      cwd: root,
      env: {
        ...spec.env,
        DSH_HOME: root,
        DSH_PROFILE_ID: spec.profileId,
        DSH_PROFILE_WORKER_ID: workerId,
        DSH_PROFILE_TASK_COORDINATION_ENVIRONMENTS: JSON.stringify(this.taskCoordinationEnvironments),
        DSH_PROFILE_PROJECT_OPERATION_MEMORY_ENVIRONMENTS: JSON.stringify(this.projectOperationMemoryEnvironments),
        DSH_PROFILE_RUNTIME_ENTRY_ORIGINS: this.runtimeEntryOrigins === undefined ? '' : JSON.stringify(this.runtimeEntryOrigins),
        DSH_PROFILE_OPERATION_ORIGIN_KEYRINGS: JSON.stringify(this.operationOriginKeyrings),
        DSH_PROFILE_CREDENTIAL_HANDLE: spec.credentialHandle,
        DSH_PROFILE_PLUGIN_ROOTS: JSON.stringify(spec.pluginRoots),
        DSH_PROFILE_MODEL_TOKEN: modelToken,
        DSH_PROFILE_WORKSPACE_MODEL_TOKEN: workspaceModelToken,
        DSH_PROFILE_ARCHIVE_TRANSITION_TOKEN: archiveTransitionToken,
        DSH_PROFILE_SOURCE_TOKEN: sourceToken,
        DSH_PROFILE_REFERENCE_TOKEN: referenceToken,
        DSH_PROFILE_ANALYSIS_TOKEN: analysisToken,
        DSH_PROFILE_DELIVERY_TOKEN: deliveryToken,
        DSH_PROFILE_REMOTE_SESSION_TOKEN: remoteSessionToken,
        DSH_PROFILE_REMOTE_UI_TOKEN: remoteUiToken,
        ...(privateTwinToken === undefined ? {} : { DSH_PROFILE_PRIVATE_TWIN_TOKEN: privateTwinToken }),
        ...(this.options.pnpmEntrypointPath === undefined
          ? {} : { DSH_PROFILE_PNPM_ENTRYPOINT: this.options.pnpmEntrypointPath }),
        DSH_SLARK_EMBEDDED: '1',
      },
      stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
    })
    const activated = await this.waitForOrigin(child)
    this.generation += 1
    return this.handle(child, activated.origin, activated.bootstrapCookie, this.generation,
      modelToken, remoteSessionToken, remoteUiToken, workspaceModelToken, archiveTransitionToken,
      sourceToken, analysisToken, deliveryToken, referenceToken, workerId, privateTwinToken)
  }

  private async waitForOrigin(child: ChildProcess): Promise<{
    readonly origin: string
    readonly bootstrapCookie: { readonly name: string; readonly value: string }
  }> {
    const pid = child.pid
    if (!pid || !child.stdout) { child.kill('SIGKILL'); throw new HostAuthorityError('unavailable') }
    child.stdout.setEncoding('utf8')
    let buffer = ''
    const deadline = new AbortController()
    let resolveReady!: (view: { readonly origin: string; readonly authenticatedUrl: string }) => void
    let rejectReady!: (error: Error) => void
    const ready = new Promise<{ readonly origin: string; readonly authenticatedUrl: string }>((resolve, reject) => {
      resolveReady = resolve; rejectReady = reject
    })
    const onData = (chunk: string): void => {
      buffer += chunk
      if (Buffer.byteLength(buffer) > 64 * 1024) { rejectReady(new HostAuthorityError('unavailable')); return }
      const lines = buffer.split(/\r?\n/u)
      buffer = lines.pop() as string
      for (const line of lines) {
        const view = readyView(line)
        if (view !== undefined) { resolveReady(view); return }
      }
    }
    child.stdout.on('data', onData)
    child.once('error', rejectReady)
    child.once('exit', (code, exitSignal) => {
      deadline.abort()
      rejectReady(new Error(`Profile Web worker exited before readiness with code ${String(code)} and signal ${String(exitSignal)}`))
    })
    const timer = setTimeout(() => {
      deadline.abort(); rejectReady(new HostAuthorityError('unavailable'))
    }, this.options.readyTimeoutMs ?? 30_000)
    try {
      const { authenticatedUrl, origin } = await ready
      await (this.options.attestListener ?? attestMacOSListener)(pid, origin)
      const bootstrapCookie = await exchangeBootstrap(authenticatedUrl, origin, deadline.signal)
      return { origin, bootstrapCookie }
    } catch (error) {
      child.kill('SIGKILL')
      if (deadline.signal.aborted) throw new HostAuthorityError('unavailable')
      throw error
    } finally {
      clearTimeout(timer)
      child.stdout.off('data', onData)
      // The readiness line is the only stdout protocol. Keep draining later
      // output so a full pipe cannot block the Web worker's event loop.
      child.stdout.resume()
    }
  }

  private handle(
    child: ChildProcess,
    viewOrigin: string,
    bootstrapCookie: { readonly name: string; readonly value: string },
    generation: number,
    modelToken: string,
    remoteSessionToken: string,
    remoteUiToken: string,
    workspaceModelToken: string,
    archiveTransitionToken: string,
    sourceToken: string,
    analysisToken: string,
    deliveryToken: string,
    referenceToken: string,
    workerId: string,
    privateTwinToken?: string,
  ): ProfileWorkerHandle {
    let requestedStop = false
    let settled = false
    const actualExit = new AbortController()
    const exited = Promise.withResolvers<void>()
    const nativeReceipts = new Map<string, () => void>()
    const subscribeSettlement: NativeRoomSettlementSubscription = (nonce, receipt) => {
      nativeReceipts.set(nonce, receipt)
      return () => { nativeReceipts.delete(nonce) }
    }
    child.on('message', (message: unknown) => {
      if (message === null || typeof message !== 'object' ||
        Reflect.get(message, 'type') !== 'dsh-native-room-settled') return
      const nonce: unknown = Reflect.get(message, 'nonce')
      if (typeof nonce !== 'string') return
      const receipt = nativeReceipts.get(nonce)
      nativeReceipts.delete(nonce)
      receipt?.()
    })
    child.once('exit', () => { actualExit.abort(); exited.resolve() })
    const assetCache: RemoteUiAssetCache = {}
    let resolveDone!: () => void
    let rejectDone!: (error: Error) => void
    const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject })
    child.once('error', (error) => { if (!settled) { settled = true; rejectDone(error) } })
    child.once('exit', (code, signal) => {
      if (settled) return
      settled = true
      if (requestedStop || code === 0) resolveDone()
      else rejectDone(new Error(`Profile Web worker exited unexpectedly with code ${String(code)} and signal ${String(signal)}`))
    })
    const completion = (async () => {
      try { await done } finally { await exited.promise }
    })()
    return {
      viewOrigin,
      workerId,
      generation,
      bootstrapCookie,
      ...(privateTwinToken === undefined ? {} : { operatePrivateTwin: (command: PrivateTwinWorkerCommand, signal: AbortSignal) =>
        this.privateTwinOperation(viewOrigin, privateTwinToken, command, signal, () => requestedStop || settled, actualExit.signal) }),
      resolveBotSessionIdentity: (botId, sessionId, signal) => this.resolveBotSessionIdentity(
        viewOrigin, sourceToken, botId, sessionId, signal, () => requestedStop || settled),
      resolveBotIdentity: (botId, signal) => this.resolveBotIdentity(
        viewOrigin, sourceToken, botId, signal, () => requestedStop || settled),
      listBotRoster: (afterBotId, limit, signal) => this.listBotRoster(
        viewOrigin, sourceToken, afterBotId, limit, signal, () => requestedStop || settled),
      listBoundBotRooms: (query, signal) => this.listBoundBotRooms(
        viewOrigin, sourceToken, query, signal, () => requestedStop || settled, actualExit.signal),
      retireNativeRoom: (command, signal) => this.retireNativeRoom(
        viewOrigin, sourceToken, command, signal, () => requestedStop || settled, actualExit.signal),
      prepareNativeRoom: (roomId, signal) => this.prepareNativeRoom(
        viewOrigin, sourceToken, roomId, signal, () => requestedStop || settled, actualExit.signal),
      prepareNativeRoomPhase: (target, signal) => this.prepareNativeRoomPhase(
        viewOrigin, sourceToken, target, signal, () => requestedStop || settled, actualExit.signal),
      operateNativeRoom: (command, signal) => this.operateNativeRoom(
        viewOrigin, sourceToken, command, signal, () => requestedStop || settled, actualExit.signal, subscribeSettlement),
      operateBotGroup: (command, signal) => this.operateBotGroup(
        viewOrigin, sourceToken, command, signal, () => requestedStop || settled),
      generateText: async (text, signal) => {
        if (requestedStop || settled) throw new HostAuthorityError('unavailable')
        const response = await fetch(`${viewOrigin}/internal/desktop-model-text`, {
          method: 'POST',
          headers: { authorization: `Bearer ${modelToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ text }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(65_000)]),
        })
        const body = await response.text()
        if (Buffer.byteLength(body, 'utf8') > 17_408) throw new HostAuthorityError('unavailable')
        let parsed: unknown
        try { parsed = JSON.parse(body) } catch { throw new HostAuthorityError('unavailable') }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HostAuthorityError('unavailable')
        const value = parsed as Record<string, unknown>
        if (!response.ok) {
          const code = value.error
          if (code === 'invalid_input' || code === 'no_default_model' || code === 'missing_credential'
            || code === 'provider_failed' || code === 'cancelled' || code === 'timeout'
            || code === 'response_too_large') {
            throw new DesktopModelWorkerError(code)
          }
          throw new HostAuthorityError('unavailable')
        }
        if (typeof value.provider !== 'string' || !value.provider.trim() || value.provider.length > 256
          || typeof value.model !== 'string' || !value.model.trim() || value.model.length > 256
          || typeof value.text !== 'string' || !value.text.trim()
          || Buffer.byteLength(value.text, 'utf8') > 16_384 || Object.keys(value).length !== 3) {
          throw new HostAuthorityError('unavailable')
        }
        return { provider: value.provider, model: value.model, text: value.text }
      },
      readCollaborationSourceSnapshot: (target, signal) => this.readCollaborationSourceSnapshot(
        viewOrigin, sourceToken, target, signal, () => requestedStop || settled,
      ),
      collaborationAnalysis: (command, signal) => this.collaborationAnalysis(
        viewOrigin, analysisToken, command, signal, () => requestedStop || settled,
      ),
      receiveCollaborationDelivery: (command, signal) => this.receiveCollaborationDelivery(
        viewOrigin, deliveryToken, command, signal, () => requestedStop || settled,
      ),
      inspectRootPlanningAttempt: (target, attemptId, binding, signal) => this.inspectRootPlanningAttempt(
        viewOrigin, analysisToken, target, attemptId, binding, signal, () => requestedStop || settled,
      ),
      rootJournal: (command, signal) => this.rootJournal(viewOrigin, analysisToken, command, signal, () => requestedStop || settled),
      inspectCollaborationRoot: (target, signal) => this.inspectCollaborationRoot(
        viewOrigin, sourceToken, target, signal, () => requestedStop || settled,
      ),
      inspectCollaborationSource: (target, signal) => this.inspectCollaborationSource(
        viewOrigin, sourceToken, target, signal, () => requestedStop || settled,
      ),
      captureCollaborationReferenceSelection: (selection, signal) => this.captureReferenceSelection(
        viewOrigin, referenceToken, selection, signal, () => requestedStop || settled,
      ),
      readCollaborationReferenceContent: (target, signal) => this.readReferenceContent(
        viewOrigin, referenceToken, target, signal, () => requestedStop || settled,
      ),
      readCollaborationReferenceGrant: async (target, requestDigest: HostControlSha256, signal) => {
        const query: HostCollaborationReferenceTarget = { ...target, reference_request_digest: requestDigest }
        const result = await this.readSource(viewOrigin, sourceToken, query, signal, () => requestedStop || settled,
          '/internal/desktop-collaboration-reference-grant', 8192, parseHostCollaborationReferenceGrant, value => value)
        if (result.reference_request_digest !== requestDigest) throw new HostAuthorityError('profile_mismatch')
        return result
      },
      inspectWorkspaceModelSelection: (target, signal) => this.inspectWorkspaceModelSelection(
        viewOrigin, workspaceModelToken, target, signal, () => requestedStop || settled,
      ),
      inspectCollaborationArchiveState: (target, signal) => this.inspectCollaborationArchiveState(
        viewOrigin, workspaceModelToken, target, signal, () => requestedStop || settled,
      ),
      inspectCollaborationArchiveIntent: (target, signal) => this.inspectCollaborationArchiveIntent(
        viewOrigin, archiveTransitionToken, target, signal, () => requestedStop || settled,
      ),
      transitionCollaborationArchive: (target, signal) => this.transitionCollaborationArchive(
        viewOrigin, archiveTransitionToken, target, signal, () => requestedStop || settled,
      ),
      installGroupInputFence: (challenge, signal) => this.installGroupInputFence(
        viewOrigin, archiveTransitionToken, challenge, signal, () => requestedStop || settled,
      ),
      remoteSession: (command, signal) => this.remoteSession(
        viewOrigin, remoteSessionToken, command, signal, () => requestedStop || settled,
      ),
      remoteUiRead: (endpoint, payload, signal) => endpoint === 'asset/read' || endpoint === 'asset/read-gzip-chunk' || endpoint === 'asset/describe'
        ? this.remoteUiAssetRead(viewOrigin, bootstrapCookie, remoteUiToken, endpoint, payload, signal,
          () => requestedStop || settled, assetCache)
        : this.remoteUiRead(viewOrigin, remoteUiToken, endpoint, payload, signal,
          () => requestedStop || settled),
      remoteUiStream: (endpoint, payload, signal, itemChunks) => openRemoteUiWorkerStream(
        viewOrigin, remoteUiToken, endpoint, payload, signal, () => requestedStop || settled, itemChunks),
      closeNotifications() { child.stdout?.removeAllListeners(); child.stderr?.removeAllListeners() },
      abort: () => {
        if (requestedStop || actualExit.signal.aborted) return
        requestedStop = true
        child.kill('SIGTERM')
        const timer = setTimeout(() => { if (!actualExit.signal.aborted) child.kill('SIGKILL') }, this.options.abortTimeoutMs ?? 5_000)
        void exited.promise.then(() => { clearTimeout(timer) })
      },
      done: completion,
    }
  }

  private async inspectWorkspaceModelSelection(
    viewOrigin: string,
    token: string,
    target: HostWorkspaceModelSelectionTarget,
    signal: AbortSignal,
    stopped: () => boolean,
  ): Promise<HostWorkspaceModelSelection> {
    signal.throwIfAborted()
    if (stopped()) throw new HostAuthorityError('unavailable')
    const active = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    const response = await fetch(`${viewOrigin}/internal/desktop-workspace-model-selection`, {
      method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(target), signal: active,
    })
    return this.readPrivateResponse(response, active, signal, stopped, 8192, (bytes) => {
      const result = parseHostWorkspaceModelSelection(JSON.parse(bytes.toString('utf8')))
      if (result.workspace_id !== target.workspace_id || result.session_id !== target.session_id) {
        throw new HostAuthorityError('profile_mismatch')
      }
      return result
    }, 'await')
  }

  private async inspectCollaborationArchiveState(
    viewOrigin: string, token: string, target: HostCollaborationArchiveStateTarget,
    signal: AbortSignal, stopped: () => boolean,
  ) {
    signal.throwIfAborted()
    if (stopped()) throw new HostAuthorityError('unavailable')
    const active = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    const response = await fetch(`${viewOrigin}/internal/desktop-collaboration-archive-state`, {
      method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(target), signal: active,
    })
    return this.readPrivateResponse(response, active, signal, stopped, 2048,
      bytes => parseHostCollaborationArchiveStateValue(JSON.parse(bytes.toString('utf8'))), 'await')
  }

  private async transitionCollaborationArchive(
    viewOrigin: string, token: string,
    target: HostCollaborationArchiveTransitionTarget,
    signal: AbortSignal, stopped: () => boolean,
  ): Promise<HostCollaborationArchiveTransitionResult> {
    signal.throwIfAborted()
    if (stopped()) throw new HostAuthorityError('unavailable')
    const active = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    const response = await fetch(`${viewOrigin}/internal/desktop-collaboration-archive-transition`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(parseHostCollaborationArchiveTransitionTarget(target)), signal: active,
    })
    return this.readPrivateResponse(response, active, signal, stopped, 2048, (bytes) => {
      const value = parseHostCollaborationArchiveTransitionResult(JSON.parse(bytes.toString('utf8')))
      const expected = ({ stage: 'staged', prepared: 'prepared', archive: 'archived',
        restore: 'restored', finish_release: 'released' } as const)[target.action]
      if (target.action === 'stage'
        ? value.archive_phase === 'released'
        : value.archive_phase !== expected) {
        throw new HostAuthorityError('unavailable')
      }
      return value
    }, 'await')
  }

  private async installGroupInputFence(
    viewOrigin: string, token: string, challenge: HostGroupInputFenceChallenge,
    signal: AbortSignal, stopped: () => boolean,
  ): Promise<HostGroupInputFenceValue> {
    signal.throwIfAborted()
    if (stopped()) throw new HostAuthorityError('unavailable')
    const active = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    const response = await fetch(`${viewOrigin}/internal/desktop-group-input-fence`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(parseHostGroupInputFenceChallenge(challenge)), signal: active,
    })
    return this.readPrivateResponse(response, active, signal, stopped, 2048, (bytes) => {
      const value = parseHostGroupInputFenceValue(JSON.parse(bytes.toString('utf8')))
      if (value.workspace_id !== challenge.workspace_id || value.session_id !== challenge.session_id
        || value.group_id !== challenge.group_id || value.group_version !== challenge.group_version) {
        throw new HostAuthorityError('profile_mismatch')
      }
      return value
    }, 'await')
  }

  private async postPrivateProfileResource<T>(
    viewOrigin: string, token: string, route: string, target: unknown,
    timeoutMs: number, maxBytes: number, signal: AbortSignal, stopped: () => boolean,
    parse: (bytes: Buffer) => T,
  ): Promise<T> {
    signal.throwIfAborted()
    if (stopped()) throw new HostAuthorityError('unavailable')
    const active = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    const response = await fetch(`${viewOrigin}${route}`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(target), signal: active,
    })
    const result = await this.readPrivateResponse(response, active, signal, stopped, maxBytes, parse, 'await')
    signal.throwIfAborted()
    if (active.aborted || stopped()) throw new HostAuthorityError('unavailable')
    return result
  }

  private async postNativeProfileResource<T>(
    viewOrigin: string, token: string, route: string, target: unknown,
    timeoutMs: number, maxBytes: number, signal: AbortSignal, stopped: () => boolean, exited: AbortSignal,
    parse: (bytes: Buffer) => T,
    cancelUnsettledRequest = false,
    subscribeSettlement?: NativeRoomSettlementSubscription,
  ): Promise<T> {
    const active = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    try {
      return await this.nativeDrain.run({ origin: viewOrigin, token, signal: active, stopped, exited,
        cancelUnsettledRequest, ...(subscribeSettlement === undefined ? {} : { subscribeSettlement }) }, async (post) => {
        const response = await post(route, target)
        return this.readPrivateResponse(response, active, signal, stopped, maxBytes, parse, 'await')
      })
    } catch (error) {
      if (error instanceof HostAuthorityError || signal.aborted) throw error
      throw new HostAuthorityError('unavailable')
    }
  }

  private async resolveBotSessionIdentity(
    viewOrigin: string, token: string, botId: string, sessionId: string,
    signal: AbortSignal, stopped: () => boolean,
  ): Promise<HostBotSessionCoordinates | null> {
    const target = parseHostBotSessionTarget({ bot_id: botId, session_id: sessionId })
    const result = await this.postPrivateProfileResource(viewOrigin, token, '/internal/desktop-bot-session-identity',
      target, 10_000, 2048, signal, stopped, (bytes) => {
        const identity = parseHostBotSessionIdentity(JSON.parse(bytes.toString('utf8')))
        if (identity !== null && (identity.bot_id !== target.bot_id || identity.session_id !== target.session_id))
          throw new HostAuthorityError('profile_mismatch')
        return identity
      })
    signal.throwIfAborted()
    if (stopped()) throw new HostAuthorityError('unavailable')
    return result
  }

  private async resolveBotIdentity(
    viewOrigin: string, token: string, botId: string, signal: AbortSignal, stopped: () => boolean,
  ): Promise<HostBotIdentity | null> {
    const target = parseHostBotIdentityTarget({ bot_id: botId })
    return this.postPrivateProfileResource(viewOrigin, token, '/internal/desktop-bot-identity',
      target, 10_000, 2048, signal, stopped, (bytes) => {
        const identity = parseHostBotIdentity(JSON.parse(bytes.toString('utf8')))
        if (identity !== null && identity.bot_id !== botId) throw new HostAuthorityError('profile_mismatch')
        return identity
      })
  }

  private async listBotRoster(
    viewOrigin: string, token: string, afterBotId: string, limit: number,
    signal: AbortSignal, stopped: () => boolean,
  ): Promise<HostBotRosterPage | null> {
    signal.throwIfAborted()
    if (stopped()) throw new HostAuthorityError('unavailable')
    const active = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    const target = parseHostBotRosterTarget({ after_bot_id: afterBotId, limit })
    const response = await fetch(`${viewOrigin}/internal/desktop-bot-roster`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(target), signal: active,
    })
    return this.readPrivateResponse(response, active, signal, stopped, 64 * 1024, (bytes) => {
      const page = parseHostBotRosterPage(JSON.parse(bytes.toString('utf8')))
      if (page && (page.bots.length > limit || page.bots.some(bot => bot.bot_id <= afterBotId)))
        throw new HostAuthorityError('profile_mismatch')
      return page
    }, 'await')
  }

  private async listBoundBotRooms(viewOrigin: string, token: string, query: HostBoundBotRoomsQuery,
    signal: AbortSignal, stopped: () => boolean, exited: AbortSignal): Promise<HostBoundBotRoomsRead> {
    const target = parseHostBoundBotRoomsQuery(query)
    return this.postNativeProfileResource(viewOrigin, token, '/internal/desktop-bound-bot-rooms',
      target, 10_000, 16 * 1024, signal, stopped, exited, (bytes) => {
        const result = parseHostBoundBotRoomsRead(JSON.parse(bytes.toString('utf8')))
        if (result.state === 'page' && (result.bot_id !== target.bot_id || result.items.length > target.limit ||
          result.next_cursor !== null && result.next_cursor === target.cursor)) throw new HostAuthorityError('profile_mismatch')
        return result
      })
  }

  private async retireNativeRoom(viewOrigin: string, token: string, command: HostNativeRoomRetirementCommand,
    signal: AbortSignal, stopped: () => boolean, exited: AbortSignal): Promise<HostNativeRoomRetirementReply> {
    const target = parseHostNativeRoomRetirementCommand(command)
    return this.postNativeProfileResource(viewOrigin, token, '/internal/desktop-native-room-retirement',
      target, 35_000, 2048, signal, stopped, exited, bytes =>
        parseHostNativeRoomRetirementReply(JSON.parse(bytes.toString('utf8'))))
  }

  private async prepareNativeRoom(
    viewOrigin: string, token: string, roomId: string,
    signal: AbortSignal, stopped: () => boolean, exited: AbortSignal,
  ): Promise<HostNativeRoomSource | null> {
    const target = parseHostNativeRoomTarget({ room_id: roomId })
    return this.postNativeProfileResource(viewOrigin, token, '/internal/desktop-native-room',
      target, 30_000, 2048, signal, stopped, exited, (bytes) => {
        const value: unknown = JSON.parse(bytes.toString('utf8'))
        const binding = value === null ? null : parseHostNativeRoomSource(value)
        if (binding !== null && binding.room_id !== roomId) throw new HostAuthorityError('profile_mismatch')
        return binding
      })
  }

  private async prepareNativeRoomPhase(viewOrigin: string, token: string, input: HostNativeRoomPreparationTarget,
    signal: AbortSignal, stopped: () => boolean, exited: AbortSignal): Promise<HostNativeRoomPreparationWorkerRead> {
    const target = parseHostNativeRoomPreparationTarget(input)
    return this.postNativeProfileResource(viewOrigin, token, '/internal/desktop-native-room-preparation',
      target, 60_000, HOST_NATIVE_ROOM_PREPARATION_MAX_FRAME_BYTES, signal, stopped, exited, bytes =>
        matchHostNativeRoomPreparationWorkerRead(parseHostNativeRoomPreparationWorkerRead(JSON.parse(bytes.toString('utf8'))), target))
  }

  private async operateBotGroup(
    viewOrigin: string, token: string, command: HostBotGroupCommand,
    signal: AbortSignal, stopped: () => boolean,
  ): Promise<HostBotGroupResponse> {
    signal.throwIfAborted()
    if (stopped()) throw new HostAuthorityError('unavailable')
    const active = AbortSignal.any([signal, AbortSignal.timeout(35_000)])
    const target = parseHostBotGroupCommand(command)
    const response = await fetch(`${viewOrigin}/internal/desktop-bot-group`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(target), signal: active,
    })
    return this.readPrivateResponse(response, active, signal, stopped,
      target.operation === 'result_page' ? 768 * 1024 : 2048, (bytes) => {
        const result = parseHostBotGroupResponse(JSON.parse(bytes.toString('utf8')))
        if (!matchesHostBotGroupResponse(result, target)) throw new HostAuthorityError('profile_mismatch')
        return result
      }, 'await')
  }

  private async operateNativeRoom(
    viewOrigin: string, token: string, command: HostNativeRoomCommand,
    signal: AbortSignal, stopped: () => boolean, exited: AbortSignal,
    subscribeSettlement: NativeRoomSettlementSubscription,
  ): Promise<HostNativeRoomReply> {
    const target = parseHostNativeRoomCommand(command)
    return this.postNativeProfileResource(viewOrigin, token, '/internal/desktop-native-room-operations',
      target, 35_000, target.operation === 'messages' ? 1024 * 1024 :
        target.operation === 'mirror-membership' ? 32_768 : 2048, signal, stopped, exited, (bytes) => {
        const reply = parseHostNativeRoomReply(JSON.parse(bytes.toString('utf8')))
        if (!matchesHostNativeRoomReply(reply, target)) throw new HostAuthorityError('profile_mismatch')
        return reply
      }, target.operation === 'mirror-membership-submit', subscribeSettlement)
  }

  private async inspectCollaborationArchiveIntent(
    viewOrigin: string, token: string, target: HostCollaborationArchiveIntentTarget,
    signal: AbortSignal, stopped: () => boolean,
  ): Promise<HostCollaborationArchiveIntentValue> {
    signal.throwIfAborted()
    if (stopped()) throw new HostAuthorityError('unavailable')
    const active = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    const response = await fetch(`${viewOrigin}/internal/desktop-collaboration-archive-intent`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(parseHostCollaborationArchiveIntentTarget(target)), signal: active,
    })
    return this.readPrivateResponse(response, active, signal, stopped, 2048,
      bytes => parseHostCollaborationArchiveIntentValue(JSON.parse(bytes.toString('utf8'))), 'await')
  }

  private async collaborationAnalysis(
    origin: string,
    token: string,
    command: HostRemoteSessionJson,
    signal: AbortSignal,
    stopped: () => boolean,
  ): Promise<HostRemoteSessionJson> {
    const active = AbortSignal.any([signal, AbortSignal.timeout(35000)])
    active.throwIfAborted()
    if (stopped()) throw new HostAuthorityError('unavailable')
    const memory = command && typeof command === 'object' && !Array.isArray(command) && 'action' in command &&
      (command.action === 'project_operation_memory' || command.action === 'project_operation_memory_anchor')
    const body = JSON.stringify(memory ? parseHostProjectMemoryJson(command) : parseHostRemoteSessionJson(command))
    if (Buffer.byteLength(body, 'utf8') > 1024 * 1024) throw new HostAuthorityError('invalid_input')
    const response = await fetch(`${origin}/internal/desktop-collaboration-analysis`, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body,
      signal: active,
    })
    return this.readPrivateResponse(response, active, signal, stopped, 128 * 1024, (bytes) => {
      const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        Object.keys(parsed).length !== 1 ||
        !Object.hasOwn(parsed, 'value')
      )
        throw new HostAuthorityError('unavailable')
      const value = (parsed as { value: unknown }).value
      if (command && typeof command === 'object' && !Array.isArray(command) && 'action' in command && command.action === 'read_source_output') {
        const evidence = parseHostSourceAnalysisOutput(value)
        return { ...evidence, descriptor: { ...evidence.descriptor } }
      }
      return memory ? parseHostProjectMemoryJson(value) : parseHostRemoteSessionJson(value)
    }, 'detach')
  }

  private async receiveCollaborationDelivery(
    origin: string,
    token: string,
    command: HostCollaborationDeliveryCapsule,
    signal: AbortSignal,
    stopped: () => boolean,
  ): Promise<HostRemoteSessionJson> {
    const active = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    active.throwIfAborted()
    if (stopped()) throw new HostAuthorityError('unavailable')
    // The Profile validates the full delivery schema. Control JSON's 32 KiB string cap excludes replies.
    const body = JSON.stringify(command)
    if (Buffer.byteLength(body, 'utf8') > 1024 * 1024) throw new HostAuthorityError('invalid_input')
    const response = await fetch(`${origin}/internal/desktop-collaboration-delivery`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body, signal: active,
    })
    return this.readPrivateResponse(response, active, signal, stopped, 8192,
      bytes => parseHostRemoteSessionJson(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))),
      'detach')
  }

  private async captureReferenceSelection(origin: string, token: string, selection: HostRemoteSessionJson,
    signal: AbortSignal, stopped: () => boolean): Promise<HostRemoteSessionJson> {
    const active = AbortSignal.any([signal, AbortSignal.timeout(15000)])
    active.throwIfAborted()
    if (stopped()) throw new HostAuthorityError('unavailable')
    const body = JSON.stringify(parseHostRemoteSessionJson(selection))
    if (Buffer.byteLength(body) > 32768) throw new HostAuthorityError('invalid_input')
    const response = await fetch(`${origin}/internal/desktop-collaboration-reference-capture`, {
      method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body, signal: active,
    })
    return this.readPrivateResponse(response, active, signal, stopped, 32768,
      bytes => parseHostRemoteSessionJson(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))), 'detach')
  }

  private async readReferenceContent(origin: string, token: string, target: HostCollaborationReferenceContentTarget,
    signal: AbortSignal, stopped: () => boolean): Promise<HostCollaborationReferenceContentChunk> {
    const query = parseHostCollaborationReferenceContentTarget(target)
    const result = await this.readSource(origin, token, query, signal, stopped,
      '/internal/desktop-collaboration-reference-content', 49152, parseHostCollaborationReferenceContentChunk, chunk => chunk.descriptor)
    if (result.offset !== query.offset || result.reference_request_digest !== query.reference_request_digest)
      throw new HostAuthorityError('profile_mismatch')
    return result
  }

  private async inspectRootPlanningAttempt(origin: string, token: string, target: HostRootSubmissionTarget,
    attemptId: HostControlRequestId, binding: string, signal: AbortSignal, stopped: () => boolean,
  ): Promise<HostRootPlanningAttemptDescriptor> {
    const result = await this.collaborationAnalysis(origin, token, { action: 'inspect_root_attempt', target: { ...target },
      attempt_request_id: attemptId, binding_key: binding }, signal, stopped)
    return matchHostRootPlanningAttemptTarget(result, target, attemptId)
  }

  private async rootJournal(
    origin: string, token: string, input: HostRootJournalCommand, signal: AbortSignal, stopped: () => boolean,
  ): Promise<HostRootJournalMetadata> {
    const command = parseHostRootJournalCommand(input)
    return this.readSource(origin, token, command.target, signal, stopped, '/internal/desktop-root-journal', 8192,
      value => matchHostRootJournalMetadata(value, command), value => value.source_descriptor, command)
  }

  private async inspectCollaborationRoot(
    viewOrigin: string, token: string, target: HostRootSubmissionTarget, signal: AbortSignal, stopped: () => boolean,
  ): Promise<HostRootSubmissionDescriptor> {
    return this.readSource(viewOrigin, token, target, signal, stopped, '/internal/desktop-collaboration-root', 8192, (value) => {
      const result = parseHostRootSubmissionDescriptor(value)
      if (result.namespace_id !== target.namespace_id || result.command_id !== target.command_id) throw new HostAuthorityError('profile_mismatch')
      return result
    }, result => result.source_descriptor)
  }

  private async inspectCollaborationSource(
    viewOrigin: string,
    token: string,
    target: HostCollaborationSourceTarget,
    signal: AbortSignal,
    stopped: () => boolean,
  ): Promise<HostCollaborationSourceDescriptor> {
    return this.readSource(viewOrigin,token,target,signal,stopped,'/internal/desktop-collaboration-source',8192,parseHostCollaborationSourceDescriptor,result=>result)
  }

  private readCollaborationSourceSnapshot(
    viewOrigin: string,
    token: string,
    target: HostCollaborationSourceTarget,
    signal: AbortSignal,
    stopped: () => boolean,
  ): Promise<HostCollaborationSourceSnapshot> {
    return this.readSource(
      viewOrigin,
      token,
      target,
      signal,
      stopped,
      '/internal/desktop-collaboration-source-snapshot',
      2 * 1024 * 1024,
      parseHostCollaborationSourceSnapshot,
      result => result.descriptor,
    )
  }

  private async readSource<T>(
    viewOrigin: string,
    token: string,
    target: HostCollaborationSourceTarget,
    signal: AbortSignal,
    stopped: () => boolean,
    path: string,
    maxBytes: number,
    parse: (value: unknown) => T,
    coordinates: (value: T) => HostCollaborationSourceTarget,
    body: unknown = target,
  ): Promise<T> {
    const active = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    active.throwIfAborted()
    if (stopped()) throw new HostAuthorityError('unavailable')
    const response = await fetch(`${viewOrigin}${path}`, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: active,
    })
    return this.readPrivateResponse(response, active, signal, stopped, maxBytes, (bytes) => {
      const result = parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
      const selected = coordinates(result)
      if (
        selected.workspace_id !== target.workspace_id ||
        selected.session_id !== target.session_id ||
        selected.source_message_id !== target.source_message_id ||
        selected.source_revision !== target.source_revision
      ) {
        throw new HostAuthorityError('profile_mismatch')
      }
      return result
    }, 'detach')
  }

  /** Retain each read's deadline, owner cancellation, byte budget and reader teardown policy. */
  private async privateTwinOperation(
    origin: string, token: string, value: PrivateTwinWorkerCommand, signal: AbortSignal,
    stopped: () => boolean, exited: AbortSignal,
  ): Promise<PrivateTwinWorkerReply> {
    const command = parsePrivateTwinWorkerCommand(value)
    const active = AbortSignal.any([signal, exited, AbortSignal.timeout(5_000)])
    active.throwIfAborted()
    if (stopped()) throw new HostAuthorityError('stale')
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    const negotiatedRead = command.operation === 'claim' && command.slarkRead === true
    const receiptRecovery = command.operation === 'claim' && command.receiptRecovery === true
    // Old workers accept the original claim body and ignore the parent-only capability header.
    const response = await fetch(origin + PRIVATE_TWIN_WORKER_PATH, {
      method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store',
      headers: { ...headers, ...(negotiatedRead ? { 'x-dsh-slark-read': '1' } : {}),
        ...(receiptRecovery ? { 'x-dsh-receipt-recovery': '1' } : {}) },
      body: JSON.stringify(command.operation === 'claim' ? { operation: 'claim' } : command), signal: active,
    })
    if (command.operation === 'main-bot' && (response.status === 409 || response.status === 501)) {
      void response.body?.cancel().catch(() => undefined)
      active.throwIfAborted()
      if (stopped()) throw new HostAuthorityError('stale')
      return { unavailable: true }
    }
    return this.readPrivateResponse(response, active, signal, stopped,
      command.operation === 'execution-session-snapshot' ? PRIVATE_TWIN_NATIVE_SNAPSHOT_BYTES + 32
        : command.operation === 'claim' || command.operation === 'execution-claim' ? PRIVATE_TWIN_WORKER_MAX_CLAIM_BYTES : 1024,
      bytes => parsePrivateTwinWorkerReply(command, JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))), 'detach')
  }

  private async readPrivateResponse<T>(
    response: Response,
    active: AbortSignal,
    ownerSignal: AbortSignal,
    stopped: () => boolean,
    maxBytes: number,
    parse: (bytes: Buffer) => T,
    cancellation: 'await' | 'detach',
  ): Promise<T> {
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw new HostAuthorityError('unavailable')
    }
    const reader = response.body.getReader()
    try {
      const chunks: Uint8Array[] = []
      let bytes = 0
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        if ((bytes += chunk.value.byteLength) > maxBytes) throw new HostAuthorityError('unavailable')
        chunks.push(chunk.value)
      }
      active.throwIfAborted()
      if (stopped()) throw new HostAuthorityError('unavailable')
      return parse(Buffer.concat(chunks))
    } catch (error) {
      if (error instanceof HostAuthorityError || ownerSignal.aborted) throw error
      throw new HostAuthorityError('unavailable')
    } finally {
      if (cancellation === 'await') await reader.cancel()
      else void reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  }

  private async remoteSession(
    viewOrigin: string,
    token: string,
    command: HostRemoteSessionCommand,
    signal: AbortSignal,
    stopped: () => boolean,
  ): Promise<HostRemoteSessionJson> {
    return await this.remoteJson(viewOrigin, token, 'desktop-remote-session', command, signal, stopped) as HostRemoteSessionJson
  }

  private async remoteUiRead(
    viewOrigin: string,
    token: string,
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    stopped: () => boolean,
  ): Promise<unknown> {
    const value = await this.remoteJson(viewOrigin, token, 'desktop-remote-ui', { endpoint, payload }, signal, stopped)
    return endpoint === 'boot/injections' ? remoteBootReferences(value) : value
  }

  private async remoteJson(
    viewOrigin: string,
    token: string,
    route: 'desktop-remote-session' | 'desktop-remote-ui',
    payload: unknown,
    signal: AbortSignal,
    stopped: () => boolean,
  ): Promise<unknown> {
    if (stopped()) throw new HostAuthorityError('unavailable')
    const response = await fetch(`${viewOrigin}/internal/${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([signal, AbortSignal.timeout(40_000)]),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new HostAuthorityError(route === 'desktop-remote-session' && response.status === 409
        ? 'conflict' : route === 'desktop-remote-session' && response.status === 429
          ? 'busy' : 'unavailable')
    }
    const body = await response.text()
    if (Buffer.byteLength(body) > 512 * 1024) throw new HostAuthorityError('unavailable')
    let parsed: unknown
    try { parsed = JSON.parse(body) } catch { throw new HostAuthorityError('unavailable') }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || Object.keys(parsed).length !== 1 || !Object.hasOwn(parsed, 'value')) {
      throw new HostAuthorityError('unavailable')
    }
    return (parsed as { value: unknown }).value
  }

  private async remoteUiAssetRead(
    viewOrigin: string,
    cookie: { readonly name: string; readonly value: string },
    token: string,
    endpoint: 'asset/read' | 'asset/read-gzip-chunk' | 'asset/describe',
    payload: unknown,
    signal: AbortSignal,
    stopped: () => boolean,
    cache: RemoteUiAssetCache,
  ): Promise<{ readonly bytes: string; readonly total: number; readonly encoding?: 'gzip'; readonly uncompressedBytes?: number } | { readonly sha256: string; readonly total: number }> {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new HostAuthorityError('invalid_input')
    const args = (payload as { args?: unknown }).args
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new HostAuthorityError('invalid_input')
    const selected = args as Record<string, unknown>
    if (Object.keys(selected).length !== (endpoint === 'asset/describe' ? 1 : 2)
      || typeof selected.url !== 'string'
      || (endpoint !== 'asset/describe' && (!Number.isSafeInteger(selected.offset)
        || (selected.offset as number) < 0
        || (selected.offset as number) > (endpoint === 'asset/read-gzip-chunk' ? REMOTE_UI_GZIP_MAX_BYTES : REMOTE_UI_ASSET_MAX_BYTES)))) throw new HostAuthorityError('invalid_input')
    let url: URL
    try { url = new URL(selected.url, viewOrigin) } catch { throw new HostAuthorityError('invalid_input') }
    if (url.origin !== viewOrigin || url.hash !== '' || !url.pathname.startsWith('/plugins/')
      || selected.url !== url.pathname + url.search) throw new HostAuthorityError('invalid_input')
    const boot = await this.remoteUiRead(viewOrigin, token, 'boot/injections', { args: {} }, signal, stopped)
    if (!boot || typeof boot !== 'object' || Array.isArray(boot)) throw new HostAuthorityError('unavailable')
    const injections = (boot as { injections?: unknown }).injections
    if (!Array.isArray(injections) || !injections.some((row: unknown) =>
      row && typeof row === 'object' && !Array.isArray(row)
      && ((row as { kind?: unknown }).kind === 'script-src' || (row as { kind?: unknown }).kind === 'script-preload')
      && (row as { src?: unknown }).src === selected.url)) throw new HostAuthorityError('invalid_input')
    if (stopped() || signal.aborted) throw new HostAuthorityError('unavailable')
    const assetUrl = selected.url
    const entries = cache.entries ??= new Map<string, Promise<RemoteUiAssetEntry>>()
    let pending = entries.get(assetUrl)
    if (pending === undefined) {
      const load = async (): Promise<RemoteUiAssetEntry> => {
        const response = await fetch(url, {
          headers: { cookie: `${cookie.name}=${cookie.value}` }, redirect: 'manual',
          // The download belongs to this worker's cache, rather than its first reader.
          signal: AbortSignal.timeout(40_000),
        })
        if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== 'text/javascript'
          || !response.body) { await response.body?.cancel(); throw new HostAuthorityError('unavailable') }
        const chunks: Buffer[] = []
        let size = 0
        try {
          for await (const chunk of response.body) {
            size += chunk.byteLength
            if (size > REMOTE_UI_ASSET_MAX_BYTES) throw new HostAuthorityError('unavailable')
            chunks.push(Buffer.from(chunk))
          }
        } catch (error) {
          await response.body.cancel().catch(() => {})
          throw error
        }
        const body = Buffer.concat(chunks, size)
        if (stopped()) throw new HostAuthorityError('unavailable')
        return { url: assetUrl, bytes: body }
      }
      pending = load()
      entries.set(assetUrl, pending)
      const loading = pending
      void loading.catch(() => {
        if (entries.get(assetUrl) === loading) entries.delete(assetUrl)
      })
      if (entries.size > REMOTE_UI_ASSET_CACHE_ENTRIES) {
        for (const oldest of entries.keys()) {
          entries.delete(oldest)
          break
        }
      }
    } else {
      entries.delete(assetUrl)
      entries.set(assetUrl, pending)
    }
    let entry: RemoteUiAssetEntry
    let onAbort!: () => void
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => { reject(new HostAuthorityError('unavailable')) }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    try { entry = await Promise.race([pending, cancelled]) } finally {
      signal.removeEventListener('abort', onAbort)
    }
    const inactive = () => stopped() || signal.aborted
    if (inactive()) throw new HostAuthorityError('unavailable')
    const body = entry.bytes
    if (endpoint === 'asset/describe') {
      return { sha256: createHash('sha256').update(body).digest('hex'), total: body.byteLength }
    }
    if (endpoint === 'asset/read-gzip-chunk') {
      const pending = entry.gzip ??= gzipAsync(body)
      let compressed: Buffer
      try { compressed = await pending } catch (error) {
        if (entry.gzip === pending) delete entry.gzip
        throw error
      }
      if (inactive() || compressed.byteLength > REMOTE_UI_GZIP_MAX_BYTES) {
        throw new HostAuthorityError('unavailable')
      }
      if ((selected.offset as number) > compressed.byteLength) throw new HostAuthorityError('invalid_input')
      return { bytes: compressed.subarray(selected.offset as number,
        (selected.offset as number) + REMOTE_UI_ASSET_CHUNK_BYTES).toString('base64url'),
      total: compressed.byteLength, uncompressedBytes: body.byteLength, encoding: 'gzip' }
    }
    if ((selected.offset as number) > body.byteLength) throw new HostAuthorityError('invalid_input')
    const bytes = body.subarray(selected.offset as number,
      (selected.offset as number) + REMOTE_UI_ASSET_CHUNK_BYTES)
    return { bytes: bytes.toString('base64url'), total: body.byteLength }
  }
}
