import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  decodeHostControlFrame, parseHostBotAttachmentSubmission, parseHostBotCapabilitiesMutationRequest,
  parseHostBotChannelMirrorMutationRequest, parseHostBotCreateRequest, parseHostBotDeleteRequest,
  parseHostBotDuplicateRequest, parseHostBotMemoryMutationRequest, parseHostBotRoomCreateRequest,
  parseHostBotProvidersMutationRequest, parseHostBotRoomSubmission, parseHostBotScheduleMutationRequest,
  parseHostBotSecretsMutationRequest, parseHostBotUpdateMutationRequest,
  type HostControlCapability, type HostControlFrame, type HostControlRequestId,
  type HostExtensionKind, type HostRemoteSessionCommand, type HostRemoteSessionJson,
  type ProfileEnsureRequest, type ProfileRemoteUiReadRequest,
} from '@deepseek-ai/dsh-host-control-protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { DesktopHost } from '../src/desktop-host.ts'
import type { ProfileExtensionOperations } from '../src/extension-operations.ts'
import { acquireSingleHostLock } from '../src/single-instance.ts'
import { HostAuthorityError } from '../src/types.ts'
import {
  HostControlAuthority,
  UnixHostClient,
  UnixHostServer,
  type HostClientFrameTransport,
  type MigrationExportService,
  type MigrationImportService,
  type UnixHostServerOptions,
} from '../src/unix-transport.ts'

const keys = generateKeyPairSync('ed25519')
const publicKey = (keys.publicKey.export({ format: 'der', type: 'spki' }) as Buffer)
  .subarray(-32).toString('base64url')
const ownerId = '018f0f4c-87f8-7e2d-a2f8-7b93d34e3198'
const profileId = '018f0f4c-87f8-7e2d-a2f8-7b93d34e3188'
const operationId = '018f0f4c-87f8-7e2d-a2f8-7b93d34e3178'
const installationId = '018f0f4c-87f8-7e2d-a2f8-7b93d34e3121'
const identity = {
  hostInstanceId: '018f0f4c-87f8-7e2d-a2f8-7b93d34e3120',
  installationId,
  installationPublicKey: publicKey,
  installationPrivateKey: keys.privateKey,
  processNonce: '_u3c-6mHZESVQ7tRzWjGo8nX5ApYxKfaJfwO06g6O1Q',
  executableSignatureDigest: '1'.repeat(64),
  runtimeGeneration: 5,
  schemaGeneration: 1,
}
const ready = { profileId, bindingGeneration: 2 }
const opened = { profileId, viewLeaseId: '018f0f4c-87f8-7e2d-a2f8-7b93d34e3168',
  viewActivationHandle: Buffer.alloc(32, 8).toString('base64url'), leaseGeneration: 3, expiresAt: 20_000, runtimeGeneration: 5 }
const proof = { inventoryDigest: '2'.repeat(64), sourceGeneration: 'generation-1', schemaVersion: 1,
  requiredMaxRecords: 8, requiredMaxBytes: 4_096 }
const receipt = { exportId: 'export-1', transferId: randomUUID(), transferDigest: '3'.repeat(64), schemaVersion: 1,
  sourceGeneration: 'generation-1', recordCount: 1, firstEventSequence: 1, lastEventSequence: 1,
  semanticDigest: '4'.repeat(64), chunkCount: 1 }
const chunk = { exportId: 'export-1', chunkIndex: 0, records: [
  { collection: 'sessions' as const, id: 'session-1', sequence: 0, payloadDigest: '5'.repeat(64) },
  { collection: 'session_events' as const, id: 'event-1', sessionId: 'session-1', sequence: 1,
    payloadDigest: '6'.repeat(64) },
], chunkDigest: '7'.repeat(64), final: true }

function clientAuthorization(client: UnixHostClient): Record<string, unknown> {
  const auth: unknown = Reflect.get(client, 'auth')
  if (typeof auth !== 'function') throw new Error('missing test client authorization')
  const value: unknown = Reflect.apply(auth, client, [])
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('invalid test client authorization')
  }
  return value as Record<string, unknown>
}

function fakeHost(): DesktopHost {
  return {
    supportsOfflineAccountRecovery: () => true,
    bootstrapLocalProfile: vi.fn(async () => ready),
    restoreLocalProfile: vi.fn(async () => ready),
    ensureAccountProfile: vi.fn(async () => ready),
    restoreProfile: vi.fn(async () => ready),
    getProfileStatus: vi.fn(() => ({ state: 'ready', profileId })),
    openProfile: vi.fn(async () => opened),
    openLocalProfile: vi.fn(async () => opened),
    inspectOfflineAccountProfiles: vi.fn(async () => ({ candidates: [] })),
    recoverOfflineAccountProfile: vi.fn(async () => ({ ...ready, persistenceGeneration: 3, runtimeGeneration: 5 })),
    openOfflineAccountProfile: vi.fn(async () => opened),
    getOfflineAccountRecoveryStatus: vi.fn(() => ({ state: 'recovering' })),
    authorizeMigrationProfileSelector: vi.fn((input: { profileId: string }) => input.profileId),
    authorizeExtensionView: vi.fn(() => profileId),
    activateView: vi.fn(async () => ({ origin: 'http://127.0.0.1:43125', activationGeneration: 1,
      expiresAt: 20_000, bootstrapCookie: { name: 'fixture', value: 'private' } })),
    closeOwnedViewLease: vi.fn(),
    revokeOwner: vi.fn(),
  } as unknown as DesktopHost
}

async function authorityClient(
  options: Partial<UnixHostServerOptions> = {},
  reply?: (frame: HostControlFrame) => HostControlFrame,
): Promise<{
  client: UnixHostClient
  lifetime: AbortController
  host: DesktopHost
  session: ReturnType<HostControlAuthority['openSession']>
  transport: HostClientFrameTransport
}> {
  const host = options.host ?? fakeHost()
  const authority = new HostControlAuthority({
    identity,
    host,
    profilePersistenceGeneration: () => 3,
    now: () => 1_000,
    ...options,
  })
  const lifetime = new AbortController()
  const session = authority.openSession(ownerId, lifetime.signal)
  const transport: HostClientFrameTransport = {
    call: async (frame) => {
      const result = await session.handleRequest(frame)
      return reply ? reply(result) : result
    },
    isConnected: () => !lifetime.signal.aborted,
    close: () => { lifetime.abort(); session.close() },
  }
  const client = await UnixHostClient.connectAuthenticatedTransport({
    trustedInstallationId: installationId,
    trustedInstallationPublicKey: publicKey,
    trustedExecutableSignatureDigest: identity.executableSignatureDigest,
    now: () => 1_000,
  }, transport)
  return { client, lifetime, host, session, transport }
}

async function localSelector(client: UnixHostClient): Promise<string> {
  return (await client.bootstrapLocalProfile({ keyHandle: 'keychain:test',
    unlockMaterial: Buffer.alloc(32, 7).toString('base64url') })).profileSelector
}

async function unixSocketClient(options: Partial<UnixHostServerOptions>): Promise<UnixHostClient> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-bot-uds-'))
  const uid = process.getuid!()
  const socketPath = join(root, 'host.sock')
  const attestPeer = async () => ({ uid, executableSignatureDigest: identity.executableSignatureDigest })
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const ownership = await acquireSingleHostLock({ root, pid: process.pid, uid, processNonce: identity.processNonce })
  const now = () => 1_000
  const server = new UnixHostServer({ socketPath, ownership, expectedUid: uid, attestPeer,
    allowedDesktopExecutableDigests: new Set([identity.executableSignatureDigest]), identity,
    host: fakeHost(), profilePersistenceGeneration: () => 3, now, ...options })
  onTestFinished(async () => {
    try { await server.close() } finally { await ownership.release() }
  })
  await server.start()
  const client = await UnixHostClient.connect({ socketPath, expectedUid: uid, attestPeer, now,
    trustedInstallationId: installationId, trustedInstallationPublicKey: publicKey,
    trustedExecutableSignatureDigest: identity.executableSignatureDigest })
  onTestFinished(() => { client.close() })
  return client
}

describe.skipIf(process.platform === 'win32')('Bot authority over an actual Unix socket', () => {
  const control = { controller_id: randomUUID(), generation: randomUUID(), epoch: 1 }

  async function expectHostUpgradeRequired(options: Partial<UnixHostServerOptions>, commands: readonly HostRemoteSessionCommand[]) {
    const { client, session } = await authorityClient(options)
    onTestFinished(() => { client.close() })
    const lease = await client.openLocalProfile({ profileSelector: await localSelector(client) })
    for (const command of commands) {
      const frame = decodeHostControlFrame(JSON.stringify({ version: 1, type: 'request', request_id: randomUUID(),
        method: 'profile.remote_session', params: { ...clientAuthorization(client), view_lease_id: lease.viewLeaseId,
          lease_generation: lease.leaseGeneration, runtime_generation: lease.runtimeGeneration, command },
      }) + '\n')
      expect(await session.handleRequest(frame)).toMatchObject({ type: 'error', error: { code: 'upgrade_required' } })
    }
  }

  const target = { botId: 'main', sessionId: 'chat-1' }
  const requestId = randomUUID(), otherRequestId = randomUUID()
  const owner = { ownerBotId: target.botId, sessionId: target.sessionId, requestId }
  const commandTarget = { command_id: randomUUID() as HostControlRequestId, session_id: target.sessionId, control }
  const secretsPage = { entries: [], nextCursor: null }
  const capabilityPage = { revision: 8, entries: [], nextCursor: null }
  const scheduleReceipt = { requestId, operation: 'delete', state: 'deleted', taskId: 'schedule-1', sessionId: target.sessionId }
  const memoryReceipt = { requestId, operation: 'forget', targetKind: 'bot', targetId: target.botId,
    state: 'applied', reply: null, changes: [], truncated: false }
  const updateReceipt = { requestId, target: 'bot', version: '0.2.25', state: 'pending' }
  const createReceipt = { ownerBotId: target.botId, createRequestId: requestId, state: 'created', botId: 'research', revision: 8 }
  const copyReceipt = { sourceBotId: target.botId, copyRequestId: requestId, state: 'created', botId: 'copy', revision: 8 }
  const deleteReceipt = { botId: target.botId, state: 'deleted', revision: 8 }
  const newRoom = { roomId: 'planning-room', revision: 8, displayName: 'Planning', notice: 'Review', replyMode: 'admin',
    relayLimit: null, permissionPreset: null, permissionChoices: null, adminBotId: target.botId,
    members: [{ botId: target.botId, displayName: 'Main' }, { botId: 'design', displayName: 'Design' }] }
  const roomReceipt = { state: 'created', revision: 8, details: newRoom }

  it.each([
    { capability: 'profile.remote_session.bot_secrets_mutation',
      supported: { remoteBotSecretsMutationSupported: true },
      command: { operation: 'bot.secrets.mutate', ...commandTarget,
        request: parseHostBotSecretsMutationRequest({ ...target, kind: 'delete', name: 'API_KEY',
          value: null, purpose: null, scope: null }) },
      result: secretsPage, invalid: { ...secretsPage, value: 'fixture-secret' } },
    { capability: 'profile.remote_session.bot_capability_library_mutation',
      supported: { remoteBotCapabilityLibraryMutationSupported: true },
      command: { operation: 'bot.capability-library.mutate', ...commandTarget,
        request: parseHostBotCapabilitiesMutationRequest({ ...target, kind: 'delete', name: 'research-tool',
          expectedRevision: 7, item: null }) },
      result: capabilityPage, invalid: { ...capabilityPage, token: 'fixture-token' } },
    { capability: 'profile.remote_session.bot_schedule_mutation',
      supported: { remoteBotScheduleMutationSupported: true },
      command: { operation: 'bot.schedule.mutate', ...commandTarget,
        request: parseHostBotScheduleMutationRequest({ ...owner, mode: 'delete',
          taskSessionId: target.sessionId, taskId: 'schedule-1' }) },
      result: scheduleReceipt, invalid: { ...scheduleReceipt, requestId: otherRequestId } },
    { capability: 'profile.remote_session.bot_memory_mutation',
      supported: { remoteBotMemoryMutationSupported: true },
      command: { operation: 'bot.memory.mutate', ...commandTarget,
        request: parseHostBotMemoryMutationRequest({ ...owner, mode: 'forget', targetKind: 'bot', targetId: target.botId,
          scope: 'own', topic: null, text: 'Old fact' }) },
      result: memoryReceipt, invalid: { ...memoryReceipt, targetId: 'another-bot' } },
    { capability: 'profile.remote_session.bot_update_mutation',
      supported: { remoteBotUpdateMutationSupported: true },
      command: { operation: 'bot.update.mutate', ...commandTarget,
        request: parseHostBotUpdateMutationRequest({ ...owner, mode: 'start', target: 'bot', version: '0.2.25' }) },
      result: updateReceipt, invalid: { ...updateReceipt, version: '0.2.26' } },
    { capability: 'profile.remote_session.bot_create', supported: { remoteBotCreateSupported: true },
      command: { operation: 'bot.create', ...commandTarget,
        request: parseHostBotCreateRequest({ ownerBotId: target.botId, sessionId: target.sessionId,
          createRequestId: requestId, expectedRevision: 7, mode: 'create',
          bot: { name: 'Research', color: null, avatarShape: null, avatarImage: null, model: null, effort: null, brief: '' } }) },
      result: createReceipt, invalid: { ...createReceipt, createRequestId: otherRequestId } },
    { capability: 'profile.remote_session.bot_duplicate', supported: { remoteBotDuplicateSupported: true },
      command: { operation: 'bot.duplicate', ...commandTarget,
        request: parseHostBotDuplicateRequest({ sourceBotId: target.botId, sessionId: target.sessionId,
          copyRequestId: requestId, expectedRevision: 7, mode: 'create' }) },
      result: copyReceipt, invalid: { ...copyReceipt, sourceBotId: 'another-bot' } },
    { capability: 'profile.remote_session.bot_delete', supported: { remoteBotDeleteSupported: true },
      command: { operation: 'bot.delete', ...commandTarget,
        request: parseHostBotDeleteRequest({ ...target, expectedRevision: 7 }) },
      result: deleteReceipt, invalid: { ...deleteReceipt, botId: 'another-bot' } },
    { capability: 'profile.remote_session.bot_room_lifecycle', supported: { remoteBotRoomLifecycleSupported: true },
      command: { operation: 'bot.room.create', ...commandTarget,
        request: parseHostBotRoomCreateRequest({ ownerBotId: target.botId, sessionId: target.sessionId,
          expectedRevision: 7, members: [target.botId, 'design'], name: newRoom.displayName, notice: newRoom.notice,
          replyMode: newRoom.replyMode, adminBotId: newRoom.adminBotId }) },
      result: roomReceipt, invalid: { ...roomReceipt, details: { ...newRoom, members: newRoom.members.slice(0, 1) } } },
  ] satisfies {
    capability: string
    supported: Partial<UnixHostServerOptions>
    command: HostRemoteSessionCommand
    result: HostRemoteSessionJson
    invalid: HostRemoteSessionJson
  }[])('gates $command.operation and rejects mismatched responses', async ({ command, capability, supported, result, invalid }) => {
    const execute = vi.fn(async (): Promise<HostRemoteSessionJson> => result)
    const legacy = await unixSocketClient({ remoteSession: execute })
    expect(legacy.inspection.capabilities).toContain('profile.remote_session')
    expect(legacy.inspection.capabilities).not.toContain(capability)
    const legacyLease = await legacy.openLocalProfile({ profileSelector: await localSelector(legacy) })
    await expect(legacy.remoteSession({ ...legacyLease, command })).rejects.toMatchObject({ code: 'upgrade_required' })

    await expectHostUpgradeRequired({ remoteSession: execute }, [command])
    expect(execute).not.toHaveBeenCalled()

    const active = await unixSocketClient({ remoteSession: execute, ...supported })
    expect(active.inspection.capabilities).toContain(capability)
    const activeLease = await active.openLocalProfile({ profileSelector: await localSelector(active) })
    await expect(active.remoteSession({ ...activeLease, command })).resolves.toEqual(result)
    expect(execute).toHaveBeenCalledWith(profileId, command, expect.any(AbortSignal))
    execute.mockResolvedValueOnce(invalid)
    await expect(active.remoteSession({ ...activeLease, command })).rejects.toMatchObject({ code: 'unavailable' })
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('retains plain room messaging while requiring the separate signed room attachment capability', async () => {
    const roomId = 'room-1'
    const files = [{ kind: 'image', receiptId: randomUUID(), attachmentId: `sha256:${'a'.repeat(64)}` }]
    const textRequest = parseHostBotRoomSubmission({ roomId, submissionId: randomUUID(), text: 'Plan' })
    const request = parseHostBotRoomSubmission({ roomId, submissionId: randomUUID(), text: '', files })
    const textSend = { operation: 'bot.room.send', command_id: randomUUID() as HostControlRequestId,
      session_id: roomId, control, request: textRequest } satisfies HostRemoteSessionCommand
    const fileSend = { operation: 'bot.room.send', command_id: randomUUID() as HostControlRequestId,
      session_id: roomId, control, request } satisfies HostRemoteSessionCommand
    const fileRead = { operation: 'bot.room.receipt', command_id: randomUUID() as HostControlRequestId,
      request } satisfies HostRemoteSessionCommand
    const result = { roomId, submissionId: request.submissionId, state: 'accepted' }
    const execute = vi.fn(async (): Promise<HostRemoteSessionJson> => result)
    const options = { remoteSession: execute, remoteBotRoomSupported: true }
    const legacy = await unixSocketClient(options)
    const legacyLease = await legacy.openLocalProfile({ profileSelector: await localSelector(legacy) })
    expect(legacy.inspection.capabilities).toContain('profile.remote_session.bot_room')
    expect(legacy.inspection.capabilities).not.toContain('profile.remote_session.bot_room_attachment')
    const textResult = { ...result, submissionId: textRequest.submissionId }
    execute.mockResolvedValueOnce(textResult)
    await expect(legacy.remoteSession({ ...legacyLease, command: textSend })).resolves.toEqual(textResult)
    for (const command of [fileSend, fileRead]) {
      await expect(legacy.remoteSession({ ...legacyLease, command })).rejects.toMatchObject({ code: 'upgrade_required' })
    }
    await expectHostUpgradeRequired(options, [fileSend, fileRead])
    expect(execute).toHaveBeenCalledTimes(1)

    const active = await unixSocketClient({ ...options, remoteBotRoomAttachmentSupported: true })
    expect(active.inspection.capabilities).toContain('profile.remote_session.bot_room_attachment')
    const activeLease = await active.openLocalProfile({ profileSelector: await localSelector(active) })
    await expect(active.remoteSession({ ...activeLease, command: fileSend })).resolves.toEqual(result)
    await expect(active.remoteSession({ ...activeLease, command: fileRead })).resolves.toEqual(result)
    execute.mockResolvedValueOnce({ ...result, roomId: 'another-room' })
    await expect(active.remoteSession({ ...activeLease, command: fileRead })).rejects.toMatchObject({ code: 'unavailable' })
    expect(execute).toHaveBeenCalledTimes(4)
  })

  const avatarArgs = { botId: target.botId, offset: 0 }
  const avatarChunk = 'data:image/png;base64,AA=='
  const avatar = { ...avatarArgs, totalBytes: avatarChunk.length,
    sha256: createHash('sha256').update(avatarChunk).digest('hex'), chunk: avatarChunk, hasMore: false }
  const attachment = Buffer.from('report')
  const attachmentSha = createHash('sha256').update(attachment).digest('hex')
  const attachmentId = `sha256:${attachmentSha}`
  const previewArgs = { ...target, eventSeq: 7, attachmentId, offset: 0 }
  const preview = { ...previewArgs, name: 'report.txt', total: attachment.length,
    sha256: attachmentSha, chunk: attachment.toString(), hasMore: false, whole: true }
  const downloadArgs = { transferId: randomUUID(), offset: 0 }
  const download = { transferId: downloadArgs.transferId, attachmentId, name: 'report.txt', bytes: attachment.length }
  const downloadChunk = { ...downloadArgs, bytes: attachment.length, chunk: attachment.toString('base64'), hasMore: false }
  const folderArgs = { botId: target.botId, path: null }
  const folders = { botId: target.botId, kind: 'places', team: '/team', canBrowse: true, folders: [], truncated: false }
  const feedback = Buffer.from('x'.repeat(48_000) + 'tail')
  const feedbackArgs = { offset: 48_000, digest: createHash('sha256').update(feedback).digest('hex') }
  const feedbackPage = { digest: feedbackArgs.digest, total: feedback.length,
    chunk: feedback.subarray(feedbackArgs.offset).toString('base64'), nextOffset: null }

  it.each([
    { endpoint: 'bot/avatar', capability: 'profile.remote_ui_read.bot_avatar',
      supported: { remoteUiBotAvatarSupported: true }, args: avatarArgs,
      result: avatar, invalid: { ...avatar, botId: 'another-bot' } },
    { endpoint: 'bot/attachment-preview', capability: 'profile.remote_ui_read.bot_attachment_preview',
      supported: { remoteUiBotAttachmentPreviewSupported: true }, args: previewArgs,
      result: preview, invalid: { ...preview, eventSeq: 8 } },
    { endpoint: 'bot/attachment-download-open', capability: 'profile.remote_ui_read.bot_attachment_download',
      supported: { remoteUiBotAttachmentDownloadSupported: true }, args: { roomId: 'planning-room', lineSeq: 4, attachmentId },
      result: download, invalid: { ...download, attachmentId: `sha256:${'b'.repeat(64)}` } },
    { endpoint: 'bot/attachment-download-read', capability: 'profile.remote_ui_read.bot_attachment_download',
      supported: { remoteUiBotAttachmentDownloadSupported: true }, args: downloadArgs,
      result: downloadChunk, invalid: { ...downloadChunk, transferId: randomUUID() } },
    { endpoint: 'bot/secrets', capability: 'profile.remote_ui_read.bot_secrets',
      supported: { remoteUiBotSecretsSupported: true }, args: { after: '', limit: 50 },
      result: secretsPage, invalid: { ...secretsPage, value: 'fixture-secret' } },
    { endpoint: 'bot/capability-library', capability: 'profile.remote_ui_read.bot_capability_library',
      supported: { remoteUiBotCapabilityLibrarySupported: true }, args: { after: '', limit: 20 },
      result: capabilityPage, invalid: { ...capabilityPage, nextCursor: 'another-page' } },
    { endpoint: 'bot/folders', capability: 'profile.remote_ui_read.bot_folders',
      supported: { remoteUiBotFoldersSupported: true }, args: folderArgs,
      result: folders, invalid: { ...folders, botId: 'another-bot' } },
    { endpoint: 'bot/feedback-log', capability: 'profile.remote_ui_read.bot_feedback',
      supported: { remoteUiBotFeedbackSupported: true }, args: feedbackArgs,
      result: feedbackPage, invalid: { ...feedbackPage, digest: 'f'.repeat(64) } },
  ] satisfies {
    endpoint: ProfileRemoteUiReadRequest['params']['endpoint']
    capability: string
    supported: Partial<UnixHostServerOptions>
    args: HostRemoteSessionJson
    result: HostRemoteSessionJson
    invalid: HostRemoteSessionJson
  }[])('gates $endpoint and checks its read response', async ({ endpoint, capability, supported, args, result, invalid }) => {
    const execute = vi.fn(async (): Promise<HostRemoteSessionJson> => result)
    const payload = { args }
    const legacy = await unixSocketClient({ remoteUiRead: execute })
    expect(legacy.inspection.capabilities).toContain('profile.remote_ui_read')
    expect(legacy.inspection.capabilities).not.toContain(capability)
    const legacyLease = await legacy.openLocalProfile({ profileSelector: await localSelector(legacy) })
    await expect(legacy.remoteUiRead({ ...legacyLease, endpoint, payload })).rejects.toMatchObject({ code: 'upgrade_required' })

    const { client, session } = await authorityClient({ remoteUiRead: execute })
    onTestFinished(() => { client.close() })
    const lease = await client.openLocalProfile({ profileSelector: await localSelector(client) })
    const frame = decodeHostControlFrame(JSON.stringify({ version: 1, type: 'request', request_id: randomUUID(),
      method: 'profile.remote_ui_read', params: { ...clientAuthorization(client), view_lease_id: lease.viewLeaseId,
        lease_generation: lease.leaseGeneration, runtime_generation: lease.runtimeGeneration, endpoint, payload },
    }) + '\n')
    expect(await session.handleRequest(frame)).toMatchObject({ type: 'error', error: { code: 'upgrade_required' } })
    expect(execute).not.toHaveBeenCalled()

    const enabled = await unixSocketClient({ remoteUiRead: execute, ...supported })
    expect(enabled.inspection.capabilities).toContain(capability)
    const activeLease = await enabled.openLocalProfile({ profileSelector: await localSelector(enabled) })
    const read = { ...activeLease, endpoint, payload }
    await expect(enabled.remoteUiRead(read)).resolves.toEqual(result)
    expect(execute).toHaveBeenCalledWith(profileId, endpoint, payload, expect.any(AbortSignal))
    execute.mockResolvedValueOnce(invalid)
    await expect(enabled.remoteUiRead(read)).rejects.toMatchObject({ code: 'unavailable' })
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('requires a signed Channel mirror capability and rechecks the Profile before releasing the receipt', async () => {
    const roomId = 'session-11111111-1111-4111-8111-111111111111'
    const request = parseHostBotChannelMirrorMutationRequest({ kind: 'finish', roomId, requestId: randomUUID() })
    const command = { operation: 'bot.channel-mirror.mutate', command_id: randomUUID() as HostControlRequestId,
      session_id: roomId, control, request } satisfies HostRemoteSessionCommand
    const result = { kind: request.kind, roomId, requestId: request.requestId, state: 'active' }
    const execute = vi.fn(async (): Promise<typeof result> => result)
    const old = await unixSocketClient({ remoteSession: execute })
    expect(old.inspection.capabilities).toContain('profile.remote_session')
    await expect(old.remoteSession({ ...opened, command })).rejects.toMatchObject({ code: 'upgrade_required' })
    expect(execute).not.toHaveBeenCalled()

    const host = fakeHost()
    const client = await unixSocketClient({ host, remoteSession: execute, remoteBotChannelMirrorMutationSupported: true })
    expect(client.inspection.capabilities).toContain('profile.remote_session.bot_channel_mirror_mutation')
    const lease = await client.openLocalProfile({ profileSelector: await localSelector(client) })
    await expect(client.remoteSession({ ...lease, command })).resolves.toEqual(result)
    expect(execute).toHaveBeenCalledWith(profileId, command, expect.any(AbortSignal))

    execute.mockResolvedValueOnce({ ...result, requestId: randomUUID() })
    await expect(client.remoteSession({ ...lease, command })).rejects.toMatchObject({ code: 'unavailable' })
    const authorize = vi.mocked(Reflect.get(host, 'authorizeExtensionView'))
    const replacement = randomUUID() as ReturnType<DesktopHost['authorizeExtensionView']>
    execute.mockImplementationOnce(async () => {
      authorize.mockReturnValue(replacement)
      return result
    })
    await expect(client.remoteSession({ ...lease, command })).rejects.toMatchObject({ code: 'profile_mismatch' })
    expect(execute).toHaveBeenCalledTimes(3)
  })

  it('gates staged Bot attachment sends and receipt reads independently of chat', async () => {
    const request = parseHostBotAttachmentSubmission({ botId: 'main', sessionId: 'chat-1',
      submissionId: randomUUID(), receiptId: randomUUID(), kind: 'file', attachmentId: `sha256:${'a'.repeat(64)}` })
    const send = { operation: 'bot.attachment.send', command_id: randomUUID() as HostControlRequestId,
      session_id: request.sessionId, control, request } satisfies HostRemoteSessionCommand
    const receipt = { operation: 'bot.attachment.receipt', command_id: randomUUID() as HostControlRequestId,
      request } satisfies HostRemoteSessionCommand
    const result = { botId: request.botId, sessionId: request.sessionId, submissionId: request.submissionId, state: 'accepted' }
    const execute = vi.fn(async () => result)
    const old = await unixSocketClient({ remoteSession: execute, remoteBotChatSupported: true })
    for (const command of [send, receipt]) {
      await expect(old.remoteSession({ ...opened, command })).rejects.toMatchObject({ code: 'upgrade_required' })
    }
    expect(execute).not.toHaveBeenCalled()

    const client = await unixSocketClient({ remoteSession: execute, remoteBotAttachmentSupported: true })
    expect(client.inspection.capabilities).toContain('profile.remote_session.bot_attachment')
    const lease = await client.openLocalProfile({ profileSelector: await localSelector(client) })
    await expect(client.remoteSession({ ...lease, command: send })).resolves.toEqual(result)
    await expect(client.remoteSession({ ...lease, command: receipt })).resolves.toEqual(result)
    execute.mockResolvedValueOnce({ ...result, submissionId: randomUUID() as typeof result.submissionId })
    await expect(client.remoteSession({ ...lease, command: receipt })).rejects.toMatchObject({ code: 'unavailable' })
    expect(execute).toHaveBeenCalledTimes(3)
  })
})

describe('Unix transport authority failures', () => {
  it('dispatches Slark expectations to its separate verifier and preserves its refusal', async () => {
    const host = fakeHost()
    const ensureSlark = vi.fn(async () => ready)
    const ensureLegacy = vi.fn(async () => ready)
    Object.assign(host, { ensureSlarkAccountProfile: ensureSlark, ensureAccountProfile: ensureLegacy })
    const { client } = await authorityClient({ host })
    onTestFinished(() => { client.close() })
    const input = {
      authorityEnvironmentId: '018f0f4c-87f8-7e2d-a2f8-7b93d34e3181',
      accountBindingHandle: `slark:${'a'.repeat(64)}`, authorityBindingVersion: 3,
      issuer: 'https://accounts.dsh.colorbuyai.com', subject: 'person',
      accountAccessToken: 'header.payload.signature', keyHandle: 'keychain:slark', unlockMaterial: 'A'.repeat(43),
      expected: { slarkUserId: 'user-1', environmentId: '018f0f4c-87f8-7e2d-a2f8-7b93d34e3181',
        profileId, deviceId: installationId, deviceKeyThumbprint: 'A'.repeat(43),
        loginEpoch: 0, bindingEpoch: 3 },
    }
    await expect(client.ensureSlarkAccountProfile(input)).resolves.toMatchObject({ profileId })
    expect(ensureSlark).toHaveBeenCalledWith(expect.objectContaining({
      ownerId, accountAccessToken: input.accountAccessToken, expected: input.expected,
      accountBindingHandle: input.accountBindingHandle, authorityBindingVersion: 3,
    }))
    expect(ensureLegacy).not.toHaveBeenCalled()
    ensureSlark.mockRejectedValueOnce(new HostAuthorityError('unauthorized'))
    await expect(client.ensureSlarkAccountProfile(input)).rejects.toMatchObject({ code: 'unauthorized' })
  })

  it('rejects absent executors even when a client has stale capability flags', async () => {
    const { client } = await authorityClient()
    onTestFinished(() => { client.close() })
    expect(Reflect.set(client.inspection, 'capabilities', [...client.inspection.capabilities,
      'profile.remote_session', 'profile.remote_ui_read'])).toBe(true)
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    await expect(client.remoteSession({ ...lease,
      command: { operation: 'session.list', command_id: randomUUID() as never },
    })).rejects.toMatchObject({ code: 'upgrade_required' })
    await expect(client.remoteUiRead({ ...lease, endpoint: 'session/list', payload: { args: {} } }))
      .rejects.toMatchObject({ code: 'upgrade_required' })
  })

  it('rejects a changed Profile identity after a remote executor finishes', async () => {
    const host = fakeHost()
    const { client } = await authorityClient({ host, remoteSession: async () => ({}), remoteUiRead: async () => ({}) })
    onTestFinished(() => { client.close() })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    for (const operation of ['session', 'ui']) {
      vi.mocked(host).authorizeExtensionView.mockReturnValueOnce(profileId as never).mockReturnValueOnce(randomUUID() as never)
      const response = operation === 'session'
        ? client.remoteSession({ ...lease, command: { operation: 'session.list', command_id: randomUUID() as never } })
        : client.remoteUiRead({ ...lease, endpoint: 'session/list', payload: { args: {} } })
      await expect(response).rejects.toMatchObject({ code: 'profile_mismatch' })
    }
  })

  it('rejects a remote result whose method belongs to another command', async () => {
    const { client } = await authorityClient({ remoteSession: async () => ({}), remoteUiRead: async () => ({}) }, (frame) => {
      if (frame.type === 'result' && (frame.method === 'profile.remote_session' || frame.method === 'profile.remote_ui_read')) {
        return { ...frame, method: frame.method === 'profile.remote_session' ? 'profile.remote_ui_read' : 'profile.remote_session' }
      }
      return frame
    })
    onTestFinished(() => { client.close() })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    await expect(client.remoteSession({ ...lease, command: { operation: 'session.list', command_id: randomUUID() as never } }))
      .rejects.toMatchObject({ code: 'unavailable' })
    await expect(client.remoteUiRead({ ...lease, endpoint: 'session/list', payload: { args: {} } }))
      .rejects.toMatchObject({ code: 'unavailable' })
  })
  it('advertises and executes remote session commands only through a live owned view lease', async () => {
    const command: HostRemoteSessionCommand = {
      operation: 'session.list', command_id: randomUUID() as never,
    }
    const unavailable = await authorityClient()
    expect(unavailable.client.inspection.capabilities).not.toContain('profile.remote_session')
    await expect(unavailable.client.remoteSession({ ...opened, command }))
      .rejects.toMatchObject({ code: 'upgrade_required' })
    unavailable.client.close()

    const host = fakeHost()
    const remoteSession = vi.fn(async (resolvedProfileId: string, received: HostRemoteSessionCommand,
      signal: AbortSignal) => {
      expect(signal.aborted).toBe(false)
      return { profile_id: resolvedProfileId, operation: received.operation }
    })
    const { client } = await authorityClient({ host, remoteSession })
    expect(client.inspection.capabilities).toContain('profile.remote_session')
    expect(client.inspection.capabilities).toContain('profile.remote_session.session_reuse')
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    await expect(client.remoteSession({ ...lease, command })).resolves.toEqual({
      profile_id: profileId, operation: 'session.list',
    })
    expect(vi.mocked(host).authorizeExtensionView.mock.calls).toHaveLength(2)
    expect(remoteSession).toHaveBeenCalledWith(profileId, command, expect.any(AbortSignal))
    client.close()
  })

  it('rechecks the remote session lease after awaited execution', async () => {
    const host = fakeHost()
    vi.mocked(host).authorizeExtensionView
      .mockReturnValueOnce(profileId as never)
      .mockImplementationOnce(() => { throw new HostAuthorityError('stale') })
    const { client } = await authorityClient({
      host,
      remoteSession: async () => ({ items: [] }),
    })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    await expect(client.remoteSession({
      ...lease,
      command: { operation: 'session.list', command_id: randomUUID() as never },
    })).rejects.toMatchObject({ code: 'stale' })
    client.close()
  })

  it('rejects an unbounded remote session executor result before transport', async () => {
    const { client } = await authorityClient({
      remoteSession: async () => ({ invalid: Number.NaN }),
    })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    await expect(client.remoteSession({
      ...lease,
      command: { operation: 'session.list', command_id: randomUUID() as never },
    })).rejects.toMatchObject({ code: 'unavailable' })
    client.close()
  })

  it('rejects unadvertised remote methods even when a client sends a forged control request', async () => {
    const { client, session } = await authorityClient()
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    const auth = () => clientAuthorization(client)
    const common = () => ({ ...auth(), view_lease_id: lease.viewLeaseId as never,
      lease_generation: lease.leaseGeneration, runtime_generation: lease.runtimeGeneration })
    const sessionResult = await session.handleRequest({ version: 1, type: 'request', request_id: randomUUID() as never,
      method: 'profile.remote_session', params: { ...common(),
        command: { operation: 'session.list', command_id: randomUUID() as never } } } as never)
    expect(sessionResult).toMatchObject({ type: 'error', error: { code: 'upgrade_required' } })
    const readResult = await session.handleRequest({ version: 1, type: 'request', request_id: randomUUID() as never,
      method: 'profile.remote_ui_read', params: { ...common(),
        endpoint: 'session/list', payload: { args: {} } } } as never)
    expect(readResult).toMatchObject({ type: 'error', error: { code: 'upgrade_required' } })
    client.close()
  })

  it('keeps remote UI reads disabled without an executor and binds them to a live view lease', async () => {
    const input = { ...opened, endpoint: 'session/list' as const, payload: { args: { _request: {} } } }
    const unavailable = await authorityClient()
    expect(unavailable.client.inspection.capabilities).not.toContain('profile.remote_ui_read')
    await expect(unavailable.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    unavailable.client.close()

    const host = fakeHost()
    const remoteUiRead = vi.fn(async () => ({ sessions: [] }))
    const { client } = await authorityClient({ host, remoteUiRead })
    expect(client.inspection.capabilities).toContain('profile.remote_ui_read')
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    await expect(client.remoteUiRead({ ...lease, endpoint: input.endpoint, payload: input.payload }))
      .resolves.toEqual({ sessions: [] })
    await expect(client.remoteUiRead({ ...lease, endpoint: 'asset/describe',
      payload: { args: { url: '/plugins/??a/client.js&rev=1' } } }))
      .resolves.toEqual({ sessions: [] })
    expect(vi.mocked(host).authorizeExtensionView.mock.calls).toHaveLength(4)
    expect(remoteUiRead).toHaveBeenCalledWith(profileId, input.endpoint, input.payload, expect.any(AbortSignal))
    expect(remoteUiRead).toHaveBeenCalledWith(profileId, 'asset/describe',
      { args: { url: '/plugins/??a/client.js&rev=1' } }, expect.any(AbortSignal))
    client.close()
  })

  it('cancels an in-flight Bot admission when its authenticated transport is closed', async () => {
    let enter!: () => void, observeAbort!: () => void
    const ready = new Promise<void>((resolve) => { enter = resolve })
    const aborted = new Promise<void>((resolve) => { observeAbort = resolve })
    const execute = vi.fn((_profileId: string, _command: unknown, signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => { observeAbort(); reject(new Error('Bot admission cancelled', { cause: signal.reason })) }, { once: true })
      enter()
    }))
    const f = await authorityClient({ remoteSession: execute, remoteBotChatSupported: true })
    const command = { operation: 'bot.chat.receipt' as const, command_id: randomUUID() as never,
      request: { botId: 'bot_1', sessionId: 'own-2', submissionId: randomUUID(), text: 'Hello' } as never }
    const calling = f.client.remoteSession({ ...opened, command })
    await ready
    f.client.close()
    await expect(calling).rejects.toThrow()
    await aborted
    f.client.close()
  })
  it('negotiates Bot admission and receipt through the signed Host capability and closed protocol', async () => {
    const request = { botId: 'bot_1', sessionId: 'own-2', submissionId: randomUUID(), text: 'Hello' } as never
    const command = { operation: 'bot.chat.receipt' as const, command_id: randomUUID() as never, request }
    const result = { botId: 'bot_1', sessionId: 'own-2', submissionId: (request as { submissionId: string }).submissionId, state: 'accepted' }
    const execute = vi.fn(async () => result)
    const old = await authorityClient({ remoteSession: execute })
    expect(old.client.inspection.capabilities).not.toContain('profile.remote_session.bot_chat')
    await expect(old.client.remoteSession({ ...opened, command })).rejects.toMatchObject({ code: 'upgrade_required' })
    Object.defineProperty(old.client, 'inspection', { value: { ...old.client.inspection,
      capabilities: [...old.client.inspection.capabilities, 'profile.remote_session.bot_chat'] } })
    await expect(old.client.remoteSession({ ...opened, command })).rejects.toMatchObject({ code: 'upgrade_required' })
    expect(execute).not.toHaveBeenCalled()
    old.client.close()
    const enabled = await authorityClient({ remoteSession: execute, remoteBotChatSupported: true })
    expect(enabled.client.remoteBotChatSupported).toBe(true)
    await expect(enabled.client.remoteSession({ ...opened, command })).resolves.toEqual(result)
    expect(execute).toHaveBeenCalledWith(profileId, command, expect.any(AbortSignal))
    execute.mockResolvedValueOnce({ ...result, botId: 'other' })
    await expect(enabled.client.remoteSession({ ...opened, command })).rejects.toThrow()
    enabled.client.close()
    const missing = await authorityClient({ remoteBotChatSupported: true })
    expect(missing.client.inspection.capabilities).not.toContain('profile.remote_session.bot_chat')
    missing.client.close()
  })
  it('negotiates fixed Bot room admission separately and rejects a substituted receipt', async () => {
    const request = { roomId: 'room-1', submissionId: randomUUID(), text: 'Plan' } as never
    const command = { operation: 'bot.room.receipt' as const, command_id: randomUUID() as never, request }
    const result = { roomId: 'room-1', submissionId: (request as { submissionId: string }).submissionId,
      state: 'accepted' }
    const execute = vi.fn(async () => result)
    const old = await authorityClient({ remoteSession: execute })
    await expect(old.client.remoteSession({ ...opened, command })).rejects.toMatchObject({ code: 'upgrade_required' })
    old.client.close()
    const enabled = await authorityClient({ remoteSession: execute, remoteBotRoomSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_session.bot_room')
    await expect(enabled.client.remoteSession({ ...opened, command })).resolves.toEqual(result)
    execute.mockResolvedValueOnce({ ...result, roomId: 'other' })
    await expect(enabled.client.remoteSession({ ...opened, command })).rejects.toThrow()
    enabled.client.close()
  })
  it('negotiates fixed Bot room edits separately and rejects a hidden result field', async () => {
    const request = { roomId: 'room-1', expectedRevision: 7,
      change: { kind: 'notice', value: 'Review' } } as never
    const command = { operation: 'bot.room.update' as const, command_id: randomUUID() as never,
      session_id: 'room-1', control: { controller_id: randomUUID(), generation: randomUUID(), epoch: 1 }, request }
    const details = { roomId: 'room-1', revision: 8, displayName: 'Planning', notice: 'Review',
      replyMode: 'admin', relayLimit: null, permissionPreset: null, permissionChoices: null, adminBotId: 'main',
      members: [{ botId: 'main', displayName: 'Main' }] }
    const result = { roomId: 'room-1', revision: 8, state: 'applied', details }
    const execute = vi.fn(async () => result)
    const old = await authorityClient({ remoteSession: execute })
    await expect(old.client.remoteSession({ ...opened, command })).rejects.toMatchObject({ code: 'upgrade_required' })
    old.client.close()
    const enabled = await authorityClient({ remoteSession: execute, remoteBotRoomUpdateSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_session.bot_room_update')
    await expect(enabled.client.remoteSession({ ...opened, command })).resolves.toEqual(result)
    const hiddenResult = { ...result, details: { ...details, workDir: '/private' } }
    execute.mockResolvedValueOnce(hiddenResult)
    await expect(enabled.client.remoteSession({ ...opened, command })).rejects.toThrow()
    enabled.client.close()
  })
  it('negotiates fixed Bot profile edits separately and rejects a hidden result field', async () => {
    const request = { botId: 'main', sessionId: 'chat-1', expectedRevision: 7,
      change: { kind: 'pinned', value: true } } as never
    const command = { operation: 'bot.settings.update' as const, command_id: randomUUID() as never,
      session_id: 'chat-1', control: { controller_id: randomUUID(), generation: randomUUID(), epoch: 1 }, request }
    const settings = { botId: 'main', revision: 8, name: 'Main', role: '', instructions: '',
      color: null, avatarShape: null, hasAvatarImage: false, model: null, appliedModel: null,
      effort: null, workDir: null, isMain: true, isPrimary: true, pinned: true, hidden: false,
      capabilityChoices: [] }
    const result = { botId: 'main', state: 'applied', revision: 8, settings }
    const execute = vi.fn(async () => result)
    const old = await authorityClient({ remoteSession: execute })
    await expect(old.client.remoteSession({ ...opened, command })).rejects.toMatchObject({ code: 'upgrade_required' })
    old.client.close()
    const enabled = await authorityClient({ remoteSession: execute, remoteBotSettingsUpdateSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_session.bot_settings_update')
    await expect(enabled.client.remoteSession({ ...opened, command })).resolves.toEqual(result)
    execute.mockResolvedValueOnce({ ...result, settings: { ...settings, secret: 'leak' } } as never)
    await expect(enabled.client.remoteSession({ ...opened, command })).rejects.toThrow()
    enabled.client.close()
  })
  it('requires a separate signed capability for shared Bot appearance edits', async () => {
    const request = { botId: 'main', sessionId: 'chat-1', expectedRevision: 7,
      change: { kind: 'motion', value: 'quiet' } } as never
    const command = { operation: 'bot.general.update' as const, command_id: randomUUID() as never,
      session_id: 'chat-1', control: { controller_id: randomUUID(), generation: randomUUID(), epoch: 1 }, request }
    const settings = { revision: 8, theme: 'paper', accent: null, motion: 'quiet', width: 80,
      teamWorkspace: '/team' }
    const result = { state: 'applied', settings }
    const execute = vi.fn(async () => result)
    const old = await authorityClient({ remoteSession: execute })
    await expect(old.client.remoteSession({ ...opened, command })).rejects.toMatchObject({ code: 'upgrade_required' })
    old.client.close()
    const enabled = await authorityClient({ remoteSession: execute,
      remoteBotGeneralSettingsUpdateSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_session.bot_general_update')
    await expect(enabled.client.remoteSession({ ...opened, command })).resolves.toEqual(result)
    const hidden = { ...settings, secret: 'leak' }
    execute.mockResolvedValueOnce({ ...result, settings: hidden })
    await expect(enabled.client.remoteSession({ ...opened, command })).rejects.toThrow()
    enabled.client.close()
  })
  it('requires a separate signed capability for model provider edits', async () => {
    const request = { botId: 'main', sessionId: 'chat-1', kind: 'key-set',
      provider: 'deepseek-official', value: 'sk-secret123' } as never
    const command = { operation: 'bot.providers.mutate' as const, command_id: randomUUID() as never,
      session_id: 'chat-1', control: { controller_id: randomUUID(), generation: randomUUID(), epoch: 1 }, request }
    const result = { available: true, providers: [], addable: [], protocols: [] }
    const execute = vi.fn(async () => result)
    const old = await authorityClient({ remoteSession: execute })
    await expect(old.client.remoteSession({ ...opened, command })).rejects.toMatchObject({ code: 'upgrade_required' })
    old.client.close()
    const enabled = await authorityClient({ remoteSession: execute,
      remoteBotProvidersMutationSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_session.bot_providers_mutation')
    await expect(enabled.client.remoteSession({ ...opened, command })).resolves.toEqual(result)
    execute.mockResolvedValueOnce({ ...result, apiKey: 'private' } as never)
    await expect(enabled.client.remoteSession({ ...opened, command })).rejects.toThrow()
    enabled.client.close()
  })
  it.skipIf(process.platform === 'win32')('returns only validated provider discovery through the Unix socket', async () => {
    const model = { id: 'fixture-model', name: 'Fixture model' }
    const result = { models: [model] }
    const execute = vi.fn<NonNullable<UnixHostServerOptions['remoteSession']>>(async () => result)
    const client = await unixSocketClient({ remoteSession: execute, remoteBotProvidersMutationSupported: true })
    const request = parseHostBotProvidersMutationRequest({ botId: 'main', sessionId: 'chat-1', kind: 'discover',
      provider: 'custom-fixture', value: { name: 'Fixture', baseURL: 'https://models.example.test/v1',
        api: 'openai-completions', key: null, models: [] } })
    const discover = () => client.remoteSession({ ...opened, command: {
      operation: 'bot.providers.mutate', command_id: randomUUID() as HostControlRequestId, session_id: 'chat-1',
      control: { controller_id: randomUUID(), generation: randomUUID(), epoch: 1 }, request,
    } })
    await expect(discover()).resolves.toEqual(result)
    expect(execute).toHaveBeenLastCalledWith(profileId, expect.objectContaining({ request }), expect.any(AbortSignal))
    execute.mockResolvedValueOnce(null)
    await expect(discover()).resolves.toBeNull()
    execute.mockResolvedValueOnce({ models: [model, model] })
    await expect(discover()).rejects.toMatchObject({ code: 'unavailable' })
  })
  it('requires a separate signed capability for GitHub connector edits', async () => {
    const request = { botId: 'main', sessionId: 'chat-1', kind: 'connect',
      id: 'github', token: 'ghp_secret123' } as never
    const command = { operation: 'bot.connectors.mutate' as const, command_id: randomUUID() as never,
      session_id: 'chat-1', control: { controller_id: randomUUID(), generation: randomUUID(), epoch: 1 }, request }
    const result = { connectors: [{ id: 'github', name: 'GitHub', state: 'ready', account: 'alice', hasError: false }] }
    const execute = vi.fn(async () => result)
    const old = await authorityClient({ remoteSession: execute })
    await expect(old.client.remoteSession({ ...opened, command })).rejects.toMatchObject({ code: 'upgrade_required' })
    old.client.close()
    const enabled = await authorityClient({ remoteSession: execute,
      remoteBotConnectorsMutationSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_session.bot_connectors_mutation')
    await expect(enabled.client.remoteSession({ ...opened, command })).resolves.toEqual(result)
    execute.mockResolvedValueOnce({ ...result, apiKey: 'private' } as never)
    await expect(enabled.client.remoteSession({ ...opened, command })).rejects.toThrow()
    enabled.client.close()
  })
  it('requires a separate signed capability for Feedback log clear', async () => {
    const request = { botId: 'main', sessionId: 'chat-1' } as never
    const command = { operation: 'bot.feedback.clear' as const, command_id: randomUUID() as never,
      session_id: 'chat-1', control: { controller_id: randomUUID(), generation: randomUUID(), epoch: 1 }, request }
    const result = { total: 0, entries: [], markdown: 'No errors', markdownTruncated: false,
      issuesUrl: 'https://github.com/Fei2411/DeepSeek-Bot/issues/new' }
    const execute = vi.fn(async () => result)
    const old = await authorityClient({ remoteSession: execute })
    await expect(old.client.remoteSession({ ...opened, command })).rejects.toMatchObject({ code: 'upgrade_required' })
    old.client.close()
    const enabled = await authorityClient({ remoteSession: execute, remoteBotFeedbackClearSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_session.bot_feedback_clear')
    await expect(enabled.client.remoteSession({ ...opened, command })).resolves.toEqual(result)
    execute.mockResolvedValueOnce({ ...result, token: 'private' } as never)
    await expect(enabled.client.remoteSession({ ...opened, command })).rejects.toThrow()
    enabled.client.close()
  })
  it('negotiates Bot room lifecycle separately and rejects a substituted result', async () => {
    const request = { roomId: 'room-1', expectedRevision: 8 } as never
    const command = { operation: 'bot.room.delete' as const, command_id: randomUUID() as never,
      session_id: 'room-1', control: { controller_id: randomUUID(), generation: randomUUID(), epoch: 1 }, request }
    const result = { roomId: 'room-1', state: 'deleted', revision: 9 }
    const execute = vi.fn(async () => result)
    const old = await authorityClient({ remoteSession: execute })
    await expect(old.client.remoteSession({ ...opened, command })).rejects.toMatchObject({ code: 'upgrade_required' })
    old.client.close()
    const enabled = await authorityClient({ remoteSession: execute, remoteBotRoomLifecycleSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_session.bot_room_lifecycle')
    await expect(enabled.client.remoteSession({ ...opened, command })).resolves.toEqual(result)
    execute.mockResolvedValueOnce({ ...result, roomId: 'other' })
    await expect(enabled.client.remoteSession({ ...opened, command })).rejects.toThrow()
    enabled.client.close()
  })
  it('negotiates Bot chat through signed inspection and local SDK support before execution', async () => {
    const input = { ...opened, endpoint: 'bot/chat' as const, payload: { args: { botId: null } } }
    const execute = vi.fn(async (): Promise<unknown> => ({ revision: 4, defaultBotId: null, bot: null }))
    const old = await authorityClient({ remoteUiRead: execute })
    expect(old.client.inspection.capabilities).not.toContain('profile.remote_ui_read.bot_chat')
    await expect(old.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    expect(execute).not.toHaveBeenCalled()
    Object.defineProperty(old.client, 'inspection', { value: { ...old.client.inspection,
      capabilities: [...old.client.inspection.capabilities, 'profile.remote_ui_read.bot_chat'] } })
    await expect(old.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    expect(execute).not.toHaveBeenCalled()
    old.client.close()
    const enabled = await authorityClient({ remoteUiRead: execute, remoteUiBotChatSupported: true })
    expect(enabled.client.remoteUiBotChatSupported).toBe(true)
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_ui_read.bot_chat')
    await expect(enabled.client.remoteUiRead(input)).resolves.toEqual({ revision: 4, defaultBotId: null, bot: null })
    expect(execute).toHaveBeenCalledOnce()
    execute.mockResolvedValueOnce({ revision: 4, defaultBotId: null, bot: null, secret: 'private' })
    await expect(enabled.client.remoteUiRead(input)).rejects.toThrow()
    enabled.client.close()
    const missing = await authorityClient({ remoteUiBotChatSupported: true })
    expect(missing.client.inspection.capabilities).not.toContain('profile.remote_ui_read.bot_chat')
    missing.client.close()
  })
  it('negotiates owner Bot room pages and rejects malformed Host results', async () => {
    const input = { ...opened, endpoint: 'bot/rooms' as const,
      payload: { args: { afterRoomId: '', limit: 1 } } }
    const page = { revision: 4, rooms: [{ roomId: 'room-1', displayName: 'Planning',
      botCount: 2, pinned: false, hidden: false }], nextCursor: null }
    const execute = vi.fn(async (): Promise<unknown> => page)
    const old = await authorityClient({ remoteUiRead: execute })
    await expect(old.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    expect(execute).not.toHaveBeenCalled()
    old.client.close()
    const enabled = await authorityClient({ remoteUiRead: execute, remoteUiBotRoomsSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_ui_read.bot_rooms')
    await expect(enabled.client.remoteUiRead(input)).resolves.toEqual(page)
    execute.mockResolvedValueOnce({ ...page, rooms: [{ ...page.rooms[0], private: 'data' }] })
    await expect(enabled.client.remoteUiRead(input)).rejects.toThrow()
    enabled.client.close()
  })
  it('negotiates retained owner room messages only through the live Host reader', async () => {
    const input = { ...opened, endpoint: 'bot/room-history' as const,
      payload: { args: { roomId: 'room-1', afterSeq: 0, limit: 1 } } }
    const page = { roomId: 'room-1', revision: 7, oldestSeq: 1, latestSeq: 1,
      truncatedBefore: false, messages: [{ seq: 1, authorKind: 'bot', authorName: 'Design',
        authorRef: 'design', kind: null, text: 'plan', time: null, attachments: [] }], nextCursor: null }
    const execute = vi.fn(async (): Promise<unknown> => page)
    const old = await authorityClient({ remoteUiRead: execute })
    await expect(old.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    old.client.close()
    const enabled = await authorityClient({ remoteUiRead: execute, remoteUiBotRoomHistorySupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_ui_read.bot_room_history')
    await expect(enabled.client.remoteUiRead(input)).resolves.toEqual(page)
    execute.mockResolvedValueOnce({ ...page, messages: [{ ...page.messages[0], authorRef: null }] })
    await expect(enabled.client.remoteUiRead(input)).rejects.toThrow()
    enabled.client.close()
  })
  it('negotiates fixed owner room details and rejects hidden plugin state', async () => {
    const input = { ...opened, endpoint: 'bot/room-details' as const,
      payload: { args: { roomId: 'room-1' } } }
    const details = { roomId: 'room-1', revision: 7, displayName: 'Planning', notice: '',
      replyMode: 'everyone', relayLimit: null, permissionPreset: null, permissionChoices: null, adminBotId: 'main',
      members: [{ botId: 'main', displayName: 'Main' }] }
    const execute = vi.fn(async (): Promise<unknown> => details)
    const old = await authorityClient({ remoteUiRead: execute })
    await expect(old.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    old.client.close()
    const enabled = await authorityClient({ remoteUiRead: execute, remoteUiBotRoomDetailsSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_ui_read.bot_room_details')
    await expect(enabled.client.remoteUiRead(input)).resolves.toEqual(details)
    execute.mockResolvedValueOnce({ ...details, workDir: '/private' })
    await expect(enabled.client.remoteUiRead(input)).rejects.toThrow()
    enabled.client.close()
  })
  it('negotiates fixed owner Bot settings under a separate signed capability', async () => {
    const input = { ...opened, endpoint: 'bot/settings' as const, payload: { args: { botId: 'main' } } }
    const settings = { botId: 'main', revision: 7, name: 'Main', role: '', instructions: '',
      color: null, avatarShape: null, hasAvatarImage: false, model: null, appliedModel: null,
      effort: null, workDir: null, isMain: true, isPrimary: true, pinned: false, hidden: false,
      capabilityChoices: [] }
    const execute = vi.fn(async (): Promise<unknown> => settings)
    const old = await authorityClient({ remoteUiRead: execute })
    await expect(old.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    old.client.close()
    const enabled = await authorityClient({ remoteUiRead: execute, remoteUiBotSettingsSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_ui_read.bot_settings')
    await expect(enabled.client.remoteUiRead(input)).resolves.toEqual(settings)
    execute.mockResolvedValueOnce({ ...settings, secret: 'hidden' })
    await expect(enabled.client.remoteUiRead(input)).rejects.toThrow()
    enabled.client.close()
  })
  it('negotiates Bot memory pages under their own signed read capability', async () => {
    const input = { ...opened, endpoint: 'bot/memory' as const,
      payload: { args: { botId: 'main', cursor: null, limit: 20, summarize: true } } }
    const page = { botId: 'main', available: true, total: 1,
      entries: [{ scope: 'own', topic: null, text: 'Remember this', added: null,
        by: null, source: null }], nextCursor: null,
      sizes: { own: 20, team: 0 }, limits: { main: 4000 },
      summary: null, fresh: false, summarizing: true, error: null }
    const execute = vi.fn(async (): Promise<unknown> => page)
    const old = await authorityClient({ remoteUiRead: execute })
    await expect(old.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    old.client.close()
    const enabled = await authorityClient({ remoteUiRead: execute, remoteUiBotMemorySupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_ui_read.bot_memory')
    await expect(enabled.client.remoteUiRead(input)).resolves.toEqual(page)
    execute.mockResolvedValueOnce({ ...page, entries: [{ ...page.entries[0], secret: 'hidden' }] })
    await expect(enabled.client.remoteUiRead(input)).rejects.toThrow()
    enabled.client.close()
  })
  it('requires an independent signed group memory capability', async () => {
    const input = { ...opened, endpoint: 'bot/room-memory' as const,
      payload: { args: { roomId: 'room-1', cursor: null, limit: 12, summarize: false } } }
    const read = vi.fn(async () => ({ roomId: 'room-1', available: false }))
    const without = await authorityClient({ remoteUiRead: read })
    await expect(without.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    without.client.close()
    const withCapability = await authorityClient({ remoteUiRead: read,
      remoteUiBotRoomMemorySupported: true })
    expect(withCapability.client.inspection.capabilities).toContain('profile.remote_ui_read.bot_room_memory')
    await expect(withCapability.client.remoteUiRead(input)).resolves.toEqual({ roomId: 'room-1', available: false })
    withCapability.client.close()
  })
  it('requires an independent signed Bot schedules capability', async () => {
    const input = { ...opened, endpoint: 'bot/schedules' as const,
      payload: { args: { cursor: null, limit: 20 } } }
    const page = { available: false, total: 0, tasks: [], nextCursor: null }
    const read = vi.fn(async () => page)
    const without = await authorityClient({ remoteUiRead: read })
    await expect(without.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    without.client.close()
    const enabled = await authorityClient({ remoteUiRead: read,
      remoteUiBotSchedulesSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_ui_read.bot_schedules')
    await expect(enabled.client.remoteUiRead(input)).resolves.toEqual(page)
    enabled.client.close()
  })
  it('requires a distinct signed task delivery history capability', async () => {
    const input = { ...opened, endpoint: 'bot/schedule-history' as const,
      payload: { args: { sessionId: 'bot-session', id: 'task-1', limit: 20, before: null } } }
    const page = { available: false, sessionId: 'bot-session', id: 'task-1', code: null,
      records: [], nextBefore: null, earlierRecordsUnavailable: false,
      earlierRecordsPruned: false, retention: null }
    const read = vi.fn(async () => page)
    const without = await authorityClient({ remoteUiRead: read })
    await expect(without.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    without.client.close()
    const enabled = await authorityClient({ remoteUiRead: read,
      remoteUiBotScheduleHistorySupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_ui_read.bot_schedule_history')
    await expect(enabled.client.remoteUiRead(input)).resolves.toEqual(page)
    enabled.client.close()
  })
  it('requires a distinct signed native About capability', async () => {
    const input = { ...opened, endpoint: 'bot/about' as const,
      payload: { args: { fresh: false } } }
    const page = { bot: { name: 'ds-bot', current: '0.2.24', latest: null, source: 'git',
      notesUrl: null, repoUrl: null, enabled: true, checkedAt: 0, phase: 'idle',
      installed: null, error: null, available: false }, dsh: null }
    const read = vi.fn(async () => page)
    const without = await authorityClient({ remoteUiRead: read })
    await expect(without.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    without.client.close()
    const enabled = await authorityClient({ remoteUiRead: read,
      remoteUiBotAboutSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_ui_read.bot_about')
    await expect(enabled.client.remoteUiRead(input)).resolves.toEqual(page)
    enabled.client.close()
  })
  it('requires a distinct signed native usage capability', async () => {
    const input = { ...opened, endpoint: 'bot/usage' as const,
      payload: { args: { rangeDays: 7, timeZone: 'UTC', cursor: null, limit: 20 } } }
    const page = { rangeDays: 7, timeZone: 'UTC', now: '2026-11-12 10',
      scanning: false, totals: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 },
      rows: [], nextCursor: null }
    const read = vi.fn(async () => page)
    const without = await authorityClient({ remoteUiRead: read })
    await expect(without.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    without.client.close()
    const enabled = await authorityClient({ remoteUiRead: read,
      remoteUiBotUsageSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_ui_read.bot_usage')
    await expect(enabled.client.remoteUiRead(input)).resolves.toEqual(page)
    enabled.client.close()
  })
  it('requires a distinct signed general settings read capability', async () => {
    const input = { ...opened, endpoint: 'bot/general' as const, payload: { args: {} } }
    const page = { revision: 7, theme: 'paper', accent: null, motion: 'normal', width: 80,
      teamWorkspace: '/team' }
    const read = vi.fn(async (): Promise<unknown> => page)
    const without = await authorityClient({ remoteUiRead: read })
    await expect(without.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    without.client.close()
    const enabled = await authorityClient({ remoteUiRead: read,
      remoteUiBotGeneralSettingsSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_ui_read.bot_general')
    await expect(enabled.client.remoteUiRead(input)).resolves.toEqual(page)
    read.mockResolvedValueOnce({ ...page, accessToken: 'leak' })
    await expect(enabled.client.remoteUiRead(input)).rejects.toThrow()
    enabled.client.close()
  })
  it('requires a distinct signed model provider read capability', async () => {
    const input = { ...opened, endpoint: 'bot/providers' as const, payload: { args: {} } }
    const directory = { available: true, providers: [], addable: [], protocols: [] }
    const read = vi.fn(async (): Promise<unknown> => directory)
    const without = await authorityClient({ remoteUiRead: read })
    await expect(without.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    without.client.close()
    const enabled = await authorityClient({ remoteUiRead: read, remoteUiBotProvidersSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_ui_read.bot_providers')
    await expect(enabled.client.remoteUiRead(input)).resolves.toEqual(directory)
    read.mockResolvedValueOnce({ ...directory, apiKey: 'private' })
    await expect(enabled.client.remoteUiRead(input)).rejects.toThrow()
    enabled.client.close()
  })
  it('requires a distinct signed GitHub connector read capability', async () => {
    const input = { ...opened, endpoint: 'bot/connectors' as const, payload: { args: {} } }
    const directory = { connectors: [{ id: 'github', name: 'GitHub', state: 'ready', account: 'alice', hasError: false }] }
    const read = vi.fn(async (): Promise<unknown> => directory)
    const without = await authorityClient({ remoteUiRead: read })
    await expect(without.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    without.client.close()
    const enabled = await authorityClient({ remoteUiRead: read, remoteUiBotConnectorsSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_ui_read.bot_connectors')
    await expect(enabled.client.remoteUiRead(input)).resolves.toEqual(directory)
    read.mockResolvedValueOnce({ ...directory, apiKey: 'private' })
    await expect(enabled.client.remoteUiRead(input)).rejects.toThrow()
    enabled.client.close()
  })
  it('requires a distinct signed redacted Feedback report read capability', async () => {
    const input = { ...opened, endpoint: 'bot/feedback' as const, payload: { args: {} } }
    const directory = { total: 1, entries: [{ time: 1700000000000, level: 'error', source: 'host', text: 'Connection failed', code: null }], markdown: 'Redacted report', markdownTruncated: false, issuesUrl: 'https://github.com/Fei2411/DeepSeek-Bot/issues/new' }
    const read = vi.fn(async (): Promise<unknown> => directory)
    const without = await authorityClient({ remoteUiRead: read })
    await expect(without.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    without.client.close()
    const enabled = await authorityClient({ remoteUiRead: read, remoteUiBotFeedbackSupported: true })
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_ui_read.bot_feedback')
    await expect(enabled.client.remoteUiRead(input)).resolves.toEqual(directory)
    read.mockResolvedValueOnce({ ...directory, apiKey: 'private' })
    await expect(enabled.client.remoteUiRead(input)).rejects.toThrow()
    enabled.client.close()
  })
  it('negotiates gzip through signed inspection and rejects unsupported chunks without execution', async () => {
    const input = { ...opened, endpoint: 'asset/read-gzip-chunk' as const,
      payload: { args: { url: '/plugins/a.js', offset: 0 } } }
    const oldRead = vi.fn(async () => ({ bytes: '', total: 0 }))
    const old = await authorityClient({ remoteUiRead: oldRead })
    expect(old.client.inspection.capabilities).not.toContain('profile.remote_ui_asset_gzip')
    await expect(old.client.remoteUiRead(input)).rejects.toMatchObject({ code: 'upgrade_required' })
    expect(oldRead).not.toHaveBeenCalled()
    old.client.close()
    const value = { bytes: 'eA', total: 1, uncompressedBytes: 1, encoding: 'gzip' }
    const execute = vi.fn(async () => value)
    const enabled = await authorityClient({ remoteUiRead: execute, remoteUiAssetGzipSupported: true })
    expect(enabled.client.remoteUiAssetGzipSupported).toBe(true)
    expect(enabled.client.inspection.capabilities).toContain('profile.remote_ui_asset_gzip')
    await expect(enabled.client.remoteUiRead(input)).resolves.toEqual(value)
    expect(execute).toHaveBeenCalledOnce()
    enabled.client.close()
    const missing = await authorityClient({ remoteUiAssetGzipSupported: true })
    expect(missing.client.inspection.capabilities).not.toContain('profile.remote_ui_asset_gzip')
    missing.client.close()
  })

  it('drops a remote UI response when the lease is revoked during worker execution', async () => {
    const host = fakeHost()
    vi.mocked(host).authorizeExtensionView.mockReturnValueOnce(profileId as never)
      .mockImplementationOnce(() => { throw new HostAuthorityError('stale') })
    const { client } = await authorityClient({ host, remoteUiRead: async () => ({ sessions: [] }) })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    await expect(client.remoteUiRead({ ...lease, endpoint: 'session/list', payload: { args: {} } }))
      .rejects.toMatchObject({ code: 'stale' })
    client.close()
  })

  it('drops a remote UI read when its lease selects a different Profile after worker execution', async () => {
    const host = fakeHost()
    vi.mocked(host).authorizeExtensionView.mockReturnValueOnce(profileId as never)
      .mockReturnValueOnce(randomUUID() as never)
    const { client } = await authorityClient({ host, remoteUiRead: async () => ({ sessions: [] }) })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    await expect(client.remoteUiRead({ ...lease, endpoint: 'session/list', payload: { args: {} } }))
      .rejects.toMatchObject({ code: 'profile_mismatch' })
    client.close()
  })

  it('rejects a remote UI read response with the wrong method', async () => {
    const { client, transport } = await authorityClient({ remoteUiRead: async () => ({ sessions: [] }) })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    transport.call = async frame => ({ version: 1, type: 'result', request_id: frame.request_id,
      method: 'profile.remote_session', result: { value: null } })
    await expect(client.remoteUiRead({ ...lease, endpoint: 'session/list', payload: { args: {} } }))
      .rejects.toMatchObject({ code: 'unavailable' })
    client.close()
  })

  it('rejects oversized remote UI results before emitting a control frame', async () => {
    const { client } = await authorityClient({ remoteUiRead: async () => ({ value: 'x'.repeat(65_536) }) })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    await expect(client.remoteUiRead({ ...lease, endpoint: 'session/list', payload: { args: {} } }))
      .rejects.toMatchObject({ code: 'unavailable' })
    client.close()
  })

  it('transports a complete large Session list through the authorized chunk cursor', async () => {
    const value = { items: Array.from({ length: 94 }, (_, i) => ({ sessionId: `session-${i}`,
      projections: { values: { title: '摘要🌟'.repeat(300) } } })) }
    const remoteUiStream = vi.fn(async function* () { yield value })
    const { client } = await authorityClient({ remoteUiStream })
    expect(client.inspection.capabilities).toContain('profile.remote_ui_stream.session_list')
    const lease = await client.openLocalProfile({ profileSelector: await localSelector(client) })
    const stream_id = randomUUID()
    try {
      await expect(client.remoteUiStream({ ...lease, command: { action: 'open', stream_id,
        endpoint: 'session/list', payload: { args: {} } } })).resolves.toEqual({ type: 'opened' })
      const chunks: Buffer[] = []
      for (;;) {
        const item = await client.remoteUiStream({ ...lease, command: { action: 'poll', stream_id } })
        if (item.type === 'idle') continue
        if (item.type === 'end') break
        expect(item.type).toBe('chunk')
        if (item.type !== 'chunk') throw new Error('unexpected cursor result')
        const bytes = Buffer.from(item.bytes, 'base64url')
        expect(bytes.byteLength).toBeLessThanOrEqual(16_384)
        chunks.push(bytes)
      }
      expect(JSON.parse(Buffer.concat(chunks).toString('utf8'))).toEqual(value)
      expect(remoteUiStream).toHaveBeenCalledWith(profileId, 'session/list', { args: {} }, expect.any(AbortSignal))
    } finally { client.close() }
  })

  it('streams Session follow in short lease-authorized chunks and closes on connection loss', async () => {
    const host = fakeHost()
    let release!: (value: IteratorResult<unknown>) => void
    const stopped = vi.fn()
    const remoteUiStream = vi.fn((_profileId: string, _endpoint: string, _payload: unknown, signal: AbortSignal) => ({
      async *[Symbol.asyncIterator]() {
        try {
          yield { event: 'message', text: '界'.repeat(10_000) }
          await new Promise<IteratorResult<unknown>>((resolve) => {
            release = resolve
            signal.addEventListener('abort', () => { resolve({ done: true, value: undefined }) }, { once: true })
          })
        } finally { stopped() }
      },
    }))
    const { client, lifetime } = await authorityClient({ host, remoteUiStream })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    const stream_id = randomUUID()
    const request = { address: { kind: 'session' as const, sessionId: 'session-1' } }
    await expect(client.remoteUiStream({ ...lease, command: { action: 'open', stream_id,
      endpoint: 'session/follow', payload: { args: { request } } } })).resolves.toEqual({ type: 'opened' })
    expect(remoteUiStream).toHaveBeenCalledWith(profileId, 'session/follow',
      { args: { request } }, expect.any(AbortSignal))
    const chunks: string[] = []
    for (;;) {
      const item = await client.remoteUiStream({ ...lease, command: { action: 'poll', stream_id } })
      if (item.type === 'idle') { await Promise.resolve(); continue }
      expect(item.type).toBe('chunk')
      if (item.type !== 'chunk') break
      chunks.push(item.bytes)
      if (item.final) break
    }
    expect(Buffer.concat(chunks.map(chunk => Buffer.from(chunk, 'base64url'))).toString())
      .toBe(JSON.stringify({ event: 'message', text: '界'.repeat(10_000) }))
    expect(vi.mocked(host).authorizeExtensionView.mock.calls.length).toBeGreaterThan(2)
    lifetime.abort()
    release({ done: true, value: undefined })
    await vi.waitFor(() => { expect(stopped).toHaveBeenCalledOnce() })
    client.close()
  })

  it('revokes an open Session-follow cursor when its view lease becomes stale', async () => {
    const host = fakeHost()
    const stopped = vi.fn()
    const { client } = await authorityClient({ host, remoteUiStream: (_profileId, _endpoint, _payload, signal) => ({
      async *[Symbol.asyncIterator]() {
        try {
          await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
        } finally { stopped() }
      },
    }) })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    const stream_id = randomUUID()
    await client.remoteUiStream({ ...lease, command: { action: 'open', stream_id,
      endpoint: 'session/follow', payload: { args: { request: {
        address: { kind: 'session', sessionId: 'session-1' },
      } } } } })
    vi.mocked(host).authorizeExtensionView.mockImplementation(() => { throw new HostAuthorityError('stale') })
    await expect(client.remoteUiStream({ ...lease, command: { action: 'poll', stream_id } }))
      .rejects.toMatchObject({ code: 'stale' })
    await vi.waitFor(() => { expect(stopped).toHaveBeenCalledOnce() })
    client.close()
  })

  it('keeps the native stream unavailable without an executor and refuses unknown cursors', async () => {
    const absent = await authorityClient()
    const selector = await localSelector(absent.client)
    const lease = await absent.client.openLocalProfile({ profileSelector: selector })
    await expect(absent.client.remoteUiStream({ ...lease, command: { action: 'poll', stream_id: randomUUID() } }))
      .rejects.toMatchObject({ code: 'upgrade_required' })
    const authorization = clientAuthorization(absent.client)
    const denied = await absent.session.handleRequest({ version: 1, type: 'request', request_id: randomUUID() as never,
      method: 'profile.remote_ui_stream', params: { ...authorization, view_lease_id: lease.viewLeaseId as never,
        lease_generation: lease.leaseGeneration, runtime_generation: lease.runtimeGeneration,
        command: { action: 'open', stream_id: randomUUID(), endpoint: 'session/follow',
          payload: { args: { request: { address: { kind: 'session', sessionId: 'session-1' } } } } },
      } } as never)
    expect(denied).toMatchObject({ type: 'error', error: { code: 'upgrade_required' } })
    absent.client.close()

    const active = await authorityClient({ remoteUiStream: async function* () { /* no items */ } })
    const activeSelector = await localSelector(active.client)
    const activeLease = await active.client.openLocalProfile({ profileSelector: activeSelector })
    await expect(active.client.remoteUiStream({ ...activeLease, command: { action: 'poll', stream_id: randomUUID() } }))
      .rejects.toMatchObject({ code: 'stale' })
    active.client.close()

    const host = fakeHost()
    vi.mocked(host).authorizeExtensionView.mockImplementation(() => { throw new HostAuthorityError('stale') })
    const revoked = await authorityClient({ host, remoteUiStream: async function* () { /* no items */ } })
    const revokedSelector = await localSelector(revoked.client)
    const revokedLease = await revoked.client.openLocalProfile({ profileSelector: revokedSelector })
    await expect(revoked.client.remoteUiStream({ ...revokedLease,
      command: { action: 'poll', stream_id: randomUUID() } })).rejects.toMatchObject({ code: 'stale' })
    revoked.client.close()
  })

  it('bounds a control connection to eight Session-follow cursors', async () => {
    const { client } = await authorityClient({ remoteUiStream: async function* () { /* no items */ } })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    const open = (stream_id: string) => client.remoteUiStream({ ...lease, command: { action: 'open', stream_id,
      endpoint: 'session/follow', payload: { args: { request: {
        address: { kind: 'session', sessionId: 'session-1' },
      } } } } })
    for (let index = 0; index < 8; index += 1) {
      await expect(open(randomUUID())).resolves.toEqual({ type: 'opened' })
    }
    await expect(open(randomUUID())).rejects.toMatchObject({ code: 'conflict' })
    client.close()
  })

  it('rejects a malformed response to a native stream request', async () => {
    const { client, transport } = await authorityClient({ remoteUiStream: async function* () { /* no items */ } })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    transport.call = async frame => ({ version: 1, type: 'result', request_id: frame.request_id,
      method: 'profile.remote_ui_read', result: { value: null } })
    await expect(client.remoteUiStream({ ...lease, command: { action: 'poll', stream_id: randomUUID() } }))
      .rejects.toMatchObject({ code: 'unavailable' })
    client.close()
  })

  it('rejects duplicate Session-follow opens and permits explicit close', async () => {
    const stopped = vi.fn()
    const { client } = await authorityClient({ remoteUiStream: (_profileId, _endpoint, _payload, signal) => ({
      async *[Symbol.asyncIterator]() {
        try { await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        }) } finally { stopped() }
      },
    }) })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    const stream_id = randomUUID()
    const command = { action: 'open' as const, stream_id, endpoint: 'session/follow' as const,
      payload: { args: { request: { address: { kind: 'session' as const, sessionId: 'session-1' } } } } }
    await expect(client.remoteUiStream({ ...lease, command })).resolves.toEqual({ type: 'opened' })
    await expect(client.remoteUiStream({ ...lease, command })).rejects.toMatchObject({ code: 'conflict' })
    await expect(client.remoteUiStream({ ...lease, command: { action: 'close', stream_id } }))
      .resolves.toEqual({ type: 'closed' })
    await vi.waitFor(() => { expect(stopped).toHaveBeenCalledOnce() })
    client.close()
  })

  it('propagates clean and failed worker stream endings without details', async () => {
    for (const failure of [false, true]) {
      const { client } = await authorityClient({ remoteUiStream: async function* () {
        if (failure) throw new Error('private worker detail')
      } })
      const selector = await localSelector(client)
      const lease = await client.openLocalProfile({ profileSelector: selector })
      const stream_id = randomUUID()
      await client.remoteUiStream({ ...lease, command: { action: 'open', stream_id,
        endpoint: 'session/follow', payload: { args: { request: {
          address: { kind: 'session', sessionId: 'session-1' },
        } } } } })
      let result: Awaited<ReturnType<typeof client.remoteUiStream>>
      do {
        result = await client.remoteUiStream({ ...lease, command: { action: 'poll', stream_id } })
        if (result.type === 'idle') await Promise.resolve()
      } while (result.type === 'idle')
      expect(result).toEqual({ type: failure ? 'error' : 'end' })
      client.close()
    }
  })

  it('closes a newly opened cursor if its view changes during worker opening', async () => {
    const host = fakeHost()
    vi.mocked(host).authorizeExtensionView.mockReturnValueOnce(profileId as never)
      .mockReturnValueOnce(randomUUID() as never)
    const stopped = vi.fn()
    const { client } = await authorityClient({ host, remoteUiStream: (_profileId, _endpoint, _payload, signal) => ({
      async *[Symbol.asyncIterator]() {
        try { await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        }) } finally { stopped() }
      },
    }) })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    await expect(client.remoteUiStream({ ...lease, command: { action: 'open', stream_id: randomUUID(),
      endpoint: 'session/follow', payload: { args: { request: {
        address: { kind: 'session', sessionId: 'session-1' },
      } } } } })).rejects.toMatchObject({ code: 'profile_mismatch' })
    await vi.waitFor(() => { expect(stopped).toHaveBeenCalledOnce() })
    client.close()
  })

  it('closes an existing cursor if its view changes during polling', async () => {
    const host = fakeHost()
    const stopped = vi.fn()
    const { client } = await authorityClient({ host, remoteUiStream: (_profileId, _endpoint, _payload, signal) => ({
      async *[Symbol.asyncIterator]() {
        try { await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        }) } finally { stopped() }
      },
    }) })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    const stream_id = randomUUID()
    await client.remoteUiStream({ ...lease, command: { action: 'open', stream_id,
      endpoint: 'session/follow', payload: { args: { request: {
        address: { kind: 'session', sessionId: 'session-1' },
      } } } } })
    vi.mocked(host).authorizeExtensionView.mockReturnValueOnce(profileId as never)
      .mockReturnValueOnce(randomUUID() as never)
    await expect(client.remoteUiStream({ ...lease, command: { action: 'poll', stream_id } }))
      .rejects.toMatchObject({ code: 'profile_mismatch' })
    await vi.waitFor(() => { expect(stopped).toHaveBeenCalledOnce() })
    client.close()
  })

  it('maps unavailable migration providers without exposing implementation failures', async () => {
    const absentExport = await authorityClient({ createMigrationExport: async () => undefined as never })
    const selector = await localSelector(absentExport.client)
    await expect(absentExport.client.getMigrationExportInventory({ sourceProfileSelector: selector }))
      .rejects.toMatchObject({ code: 'unauthorized' })
    absentExport.client.close()

    const absentLegacy = await authorityClient({ createLegacyMigrationExport: async () => undefined as never })
    const legacySelector = await localSelector(absentLegacy.client)
    await expect(absentLegacy.client.getExistingMigrationSourceInventory({ targetProfileSelector: legacySelector }))
      .rejects.toMatchObject({ code: 'unavailable' })
    absentLegacy.client.close()

    const absentImport = await authorityClient({ createMigrationImport: () => undefined as never })
    const importSelector = await localSelector(absentImport.client)
    await expect(absentImport.client.stageMigrationImport({ transferId: randomUUID(), transferDigest: '3'.repeat(64),
      sourceInstallationId: installationId, sourceInventoryDigest: '2'.repeat(64), sourceGeneration: 'generation-1',
      sourceSchemaVersion: 1, targetGeneration: 4, recordCount: 1, semanticDigest: '4'.repeat(64),
      targetProfileSelector: importSelector })).rejects.toMatchObject({ code: 'unavailable' })
    absentImport.client.close()
  })

  it('returns a sanitized error from every migration operation failure', async () => {
    let failure: unknown
    const fail = () => { throw failure }
    const exportService: MigrationExportService = {
      inventory: async () => fail(),
      begin: async () => fail(),
      read: () => fail(),
    }
    const importService: MigrationImportService = {
      stage: async () => fail(), status: async () => fail(), verify: async () => fail(),
      commit: async () => fail(), abort: async () => fail(),
    }
    const { client } = await authorityClient({
      createMigrationExport: async () => exportService,
      createLegacyMigrationExport: async () => exportService,
      createMigrationImport: () => importService,
    })
    const selector = await localSelector(client)
    const migration = { transferId: randomUUID(), transferDigest: '3'.repeat(64), sourceInstallationId: installationId,
      sourceInventoryDigest: '2'.repeat(64), sourceGeneration: 'generation-1', sourceSchemaVersion: 1,
      targetGeneration: 4, recordCount: 1, semanticDigest: '4'.repeat(64), targetProfileSelector: selector }
    const cases: Array<[unknown, () => Promise<unknown>, string]> = [
      [new Error('migration_export_busy'), () => client.getExistingMigrationSourceInventory({ targetProfileSelector: selector }), 'busy'],
      [new Error('migration_export_not_found'), () => client.getMigrationExportInventory({ sourceProfileSelector: selector }), 'stale'],
      [new Error('migration_export_bounds_invalid'), () => client.beginMigrationExport({ sourceProfileSelector: selector,
        expectedInventoryDigest: proof.inventoryDigest, maxRecords: 8, maxBytes: 4_096 }), 'unavailable'],
      [new Error('migration_source_changed'), () => client.readMigrationExport({ sourceProfileSelector: selector,
        exportId: receipt.exportId, chunkIndex: 0 }), 'conflict'],
      [new Error('migration_import_invalid'), () => client.stageMigrationImport(migration), 'unavailable'],
      [new Error('migration_import_not_found'), () => client.getMigrationImportStatus(migration), 'stale'],
      [new Error('migration_import_state'), () => client.verifyMigrationImport({ importId: 'import-1', expectedStageVersion: 1,
        targetProfileSelector: selector }), 'conflict'],
      [new Error('migration_import_unsafe'), () => client.commitMigrationImport({ importId: 'import-1', expectedStageVersion: 1,
        expectedCurrentGeneration: 3, targetProfileSelector: selector }), 'unauthorized'],
      ['non-error', () => client.abortMigrationImport({ importId: 'import-1', expectedStageVersion: 1,
        targetProfileSelector: selector }), 'unavailable'],
    ]
    for (const [nextFailure, call, code] of cases) {
      failure = nextFailure
      await expect(call()).rejects.toMatchObject({ code })
    }
    client.close()
  })

  it('advertises and projects extension flags only for their matching kind', async () => {
    const scriptDigest = '9'.repeat(64)
    let committedScriptDigest: string | undefined
    let currentReceipt: Record<string, unknown> = {
      operationId, state: 'queued', cancellationRequested: false, createdAt: 1_000, updatedAt: 1_000,
    }
    const operations = {
      prepare: (authority: () => string, kind: HostExtensionKind) => ({ planId: 'plan-1', kind,
        digest: '8'.repeat(64), expiresAt: 20_000, profileId: authority(),
        ...(kind === 'plugin' ? { scriptApproval: { buildKey: 'demo@1.0.0', digest: scriptDigest,
          scripts: [{ name: 'postinstall', command: 'node build.js' }] } } : {}) }),
      commit: (authority: () => string, _planId: string, _operationId: string, _signal: AbortSignal,
        digest?: string) => { committedScriptDigest = digest; return { ...currentReceipt, profileId: authority() } },
      cancel: (authority: () => string) => ({ ...currentReceipt, profileId: authority() }),
      status: (authority: () => string) => ({ ...currentReceipt, profileId: authority() }),
      dispose: async () => undefined,
    } as unknown as ProfileExtensionOperations
    const extensions = { operations, kinds: ['plugin', 'skill', 'mcp'] as const,
      inventory: async () => [], pluginRemove: true, pluginUpdate: true, pluginToggle: true,
      skillArchives: true, skillRemove: true, skillReplace: true, skillFiles: true, skillInvocation: true,
      mcpRemove: true, mcpUpdate: true }
    const { client } = await authorityClient({ extensions })
    const selector = await localSelector(client)
    const profileLease = await client.openLocalProfile({ profileSelector: selector })
    for (const kind of extensions.kinds) {
      await expect(client.extensions({ ...profileLease, command: { action: 'inventory', kind } }))
        .resolves.toMatchObject({ state: 'inventory', kind })
    }
    const prepared = await client.extensions({ ...profileLease, command: { action: 'prepare', kind: 'skill', payload: '{}' } })
    expect(prepared).toMatchObject({ state: 'prepared', kind: 'skill' })
    await expect(client.extensions({ ...profileLease,
      command: { action: 'prepare', kind: 'plugin', payload: '{}' } })).resolves.toMatchObject({
      state: 'prepared', kind: 'plugin', scripts: [{ name: 'postinstall', command: 'node build.js' }],
      script_digest: scriptDigest,
    })
    await expect(client.extensions({ ...profileLease, command: { action: 'cancel', operation_id: operationId as never } }))
      .resolves.toMatchObject({ state: 'receipt', outcome: 'queued' })

    currentReceipt = { ...currentReceipt, state: 'unknown', reason: 'interrupted', skillSource: 'user-agents',
      canRestore: true, skillRemoval: { entryId: 'bundle-demo' }, restoredBy: operationId,
      restores: operationId, recoveryMode: 'restore' }
    await expect(client.extensions({ ...profileLease, command: { action: 'status', operation_id: operationId as never } }))
      .resolves.toMatchObject({ reason: 'interrupted', skill_source: 'user-agents', skill_restore: 'bundle-demo',
        restored_by: operationId, restores_operation: operationId })
    currentReceipt = { ...currentReceipt, skillRemoval: undefined, mcpRecovery: {}, pluginToggleRecovery: undefined,
      restoredBy: undefined, completedBy: operationId, recoveryMode: 'complete' }
    await expect(client.extensions({ ...profileLease, command: { action: 'status', operation_id: operationId as never } }))
      .resolves.toMatchObject({ mcp_restore: true, completed_by: operationId, completes_operation: operationId })
    currentReceipt = { ...currentReceipt, mcpRecovery: undefined, pluginToggleRecovery: { packageName: 'demo' },
      canComplete: true, pluginPackage: { action: 'install', packageName: 'demo', spec: 'demo@1.0.0' } }
    await expect(client.extensions({ ...profileLease, command: { action: 'status', operation_id: operationId as never } }))
      .resolves.toMatchObject({ plugin_restore: 'demo', plugin_complete: { action: 'install', package_name: 'demo', spec: 'demo@1.0.0' } })
    currentReceipt = { ...currentReceipt, pluginPackage: { action: 'remove', packageName: 'demo' } }
    await expect(client.extensions({ ...profileLease, command: { action: 'commit', plan_id: 'plan-1' as never,
      operation_id: operationId as never, script_digest: scriptDigest as never } }))
      .resolves.toMatchObject({ plugin_complete: { action: 'remove', package_name: 'demo' } })
    expect(committedScriptDigest).toBe(scriptDigest)
    client.close()

    const withoutFlags = await authorityClient({ extensions: { operations, kinds: extensions.kinds, inventory: async () => [] } })
    const withoutSelector = await localSelector(withoutFlags.client)
    const withoutLease = await withoutFlags.client.openLocalProfile({ profileSelector: withoutSelector })
    for (const kind of extensions.kinds) {
      await expect(withoutFlags.client.extensions({ ...withoutLease, command: { action: 'inventory', kind } }))
        .resolves.toEqual({ state: 'inventory', kind, entries: [] })
    }
    withoutFlags.client.close()
  })

  it('maps extension executor failures and rechecks authority after awaited inventory', async () => {
    let failure: unknown
    let abortDuringInventory = false
    const lifetime = new AbortController()
    const operations = {
      prepare: () => { throw failure },
      commit: () => { throw failure },
      cancel: () => { throw failure },
      status: () => { throw failure },
      dispose: async () => undefined,
    } as unknown as ProfileExtensionOperations
    const host = fakeHost()
    const authority = new HostControlAuthority({ identity, host, profilePersistenceGeneration: () => 3, now: () => 1_000,
      extensions: { operations, kinds: ['skill'], inventory: async () => {
        if (abortDuringInventory) lifetime.abort()
        return []
      } } })
    const session = authority.openSession(ownerId, lifetime.signal)
    const transport: HostClientFrameTransport = { call: frame => session.handleRequest(frame), isConnected: () => true,
      close: () => { session.close() } }
    const client = await UnixHostClient.connectAuthenticatedTransport({ trustedInstallationId: installationId,
      trustedInstallationPublicKey: publicKey, trustedExecutableSignatureDigest: identity.executableSignatureDigest,
      now: () => 1_000 }, transport)
    const selector = await localSelector(client)
    const profileLease = await client.openLocalProfile({ profileSelector: selector })
    const failures: Array<[unknown, string]> = [
      [new HostAuthorityError('busy'), 'busy'], [new Error('expired'), 'stale'], [new Error('busy'), 'busy'],
      [new Error('idempotency_conflict'), 'idempotency_conflict'], [new Error('unauthorized'), 'unauthorized'],
      [new Error('upgrade_required'), 'upgrade_required'], [new Error('script_approval_required'), 'script_approval_required'],
      // REQ-20260927-0001: definite extension refusals survive the wire instead of collapsing to unavailable.
      [new Error('plugin_already_installed'), 'extension_refused'], [new Error('plugin_entry_conflict'), 'extension_refused'],
      [new Error('bundled_plugin_unavailable'), 'extension_refused'],
      ['non-error', 'unavailable'], [new Error('other'), 'unavailable'],
    ]
    for (const [nextFailure, code] of failures) {
      failure = nextFailure
      await expect(client.extensions({ ...profileLease, command: { action: 'prepare', kind: 'skill', payload: '{}' } }))
        .rejects.toMatchObject({ code })
    }
    abortDuringInventory = true
    await expect(client.extensions({ ...profileLease, command: { action: 'inventory', kind: 'skill' } }))
      .rejects.toMatchObject({ code: 'unavailable' })
    client.close()
  })

  it('uses default clocks, PEM keys, optional migration records, and profile failure redaction', async () => {
    const host = fakeHost()
    vi.spyOn(host, 'inspectOfflineAccountProfiles').mockResolvedValue({ candidates: [{
      state: 'recoverable', candidateId: 'candidate-1' as never, profileKind: 'account', bindingCount: 1,
      persistenceGeneration: 3, sessionCount: 1, pluginCount: 0, compatibility: 'current',
      preflightDigest: '8'.repeat(64), reasonCode: 'legacy_runtime_required',
    }] })
    vi.spyOn(host, 'getOfflineAccountRecoveryStatus').mockReturnValue({
      state: 'failed', reasonCode: 'recovery_worker_failed',
    })
    const exportService: MigrationExportService = {
      inventory: async () => proof,
      begin: async () => receipt,
      read: () => chunk,
    }
    const authority = new HostControlAuthority({
      identity: { ...identity, installationPrivateKey: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }) },
      host,
      profilePersistenceGeneration: () => 3,
      createMigrationExport: async () => exportService,
      createLegacyMigrationExport: async () => exportService,
    })
    const lifetime = new AbortController()
    const session = authority.openSession(ownerId, lifetime.signal)
    const transport: HostClientFrameTransport = { call: frame => session.handleRequest(frame), isConnected: () => true,
      close: () => { session.close() } }
    const client = await UnixHostClient.connectAuthenticatedTransport({ trustedInstallationId: installationId,
      trustedInstallationPublicKey: publicKey, trustedExecutableSignatureDigest: identity.executableSignatureDigest }, transport)
    const selector = await localSelector(client)
    await expect(client.inspectOfflineAccountProfiles({ expectedEnvironmentId: installationId, profileKeyHandles: ['key'] }))
      .resolves.toMatchObject({ candidates: [{ candidateId: 'candidate-1', reasonCode: 'legacy_runtime_required' }] })
    await expect(client.getOfflineAccountRecoveryStatus({ recoveryOperationId: operationId }))
      .resolves.toEqual({ state: 'failed', reasonCode: 'recovery_worker_failed' })
    await expect(client.readMigrationExport({ sourceProfileSelector: selector, exportId: receipt.exportId, chunkIndex: 0 }))
      .resolves.toMatchObject({ records: [{ id: 'session-1' }, { sessionId: 'session-1' }] })
    const legacy = await client.getExistingMigrationSourceInventory({ targetProfileSelector: selector })
    expect(legacy.expiresAt).toBeGreaterThan(Date.now())
    await expect(client.beginMigrationExport({ sourceProfileSelector: selector,
      sourceInventoryAuthority: legacy.sourceInventoryAuthority, expectedInventoryDigest: proof.inventoryDigest,
      maxRecords: 8, maxBytes: 4_096 })).resolves.toMatchObject({ exportId: receipt.exportId })

    vi.spyOn(host, 'getProfileStatus').mockImplementationOnce(() => { throw new Error('private implementation') })
    await expect(client.getProfileStatus({ authorityEnvironmentId: 'environment', accountBindingHandle: 'binding',
      authorityBindingVersion: 1 })).rejects.toMatchObject({ code: 'unavailable' })
    vi.spyOn(host, 'getProfileStatus').mockImplementationOnce(() => { throw new HostAuthorityError('invalid_input') })
    await expect(client.getProfileStatus({ authorityEnvironmentId: 'environment', accountBindingHandle: 'binding',
      authorityBindingVersion: 1 })).rejects.toMatchObject({ code: 'unavailable' })
    client.close()
  })

  it('rejects unsupported inspection, missing extension authority, and legacy ensure frames', async () => {
    const host = fakeHost()
    const authority = new HostControlAuthority({ identity, host, profilePersistenceGeneration: () => 3, now: () => 1_000 })
    const lifetime = new AbortController()
    const session = authority.openSession(ownerId, lifetime.signal)
    await expect(session.handleRequest({
      version: 1, type: 'request', request_id: randomUUID() as never, method: 'host.inspect',
      params: { challenge: 'A'.repeat(43) as never, client_instance_id: randomUUID() as never, supported_versions: [2] },
    })).rejects.toMatchObject({ code: 'unavailable' })

    let mutateEnsure = false
    const transport: HostClientFrameTransport = {
      call: (frame) => {
        if (mutateEnsure && frame.method === 'profile.ensure') {
          const ensureFrame = frame as ProfileEnsureRequest
          return session.handleRequest({ ...ensureFrame, params: { ...ensureFrame.params, account_access_token: '' } })
        }
        return session.handleRequest(frame)
      },
      isConnected: () => true,
      close: () => { session.close() },
    }
    const client = await UnixHostClient.connectAuthenticatedTransport({ trustedInstallationId: installationId,
      trustedInstallationPublicKey: publicKey, trustedExecutableSignatureDigest: identity.executableSignatureDigest,
      now: () => 1_000 }, transport)
    ;(client.inspection.capabilities as HostControlCapability[]).push('profile.extensions' as never)
    await expect(client.extensions({ ...opened, command: { action: 'inventory', kind: 'skill' } }))
      .rejects.toMatchObject({ code: 'upgrade_required' })
    mutateEnsure = true
    await expect(client.ensureAccountProfile({ authorityEnvironmentId: 'environment', accountBindingHandle: 'binding',
      authorityBindingVersion: 1, issuer: 'issuer', subject: 'subject', accountAccessToken: 'token',
      keyHandle: 'key', unlockMaterial: 'material' })).rejects.toMatchObject({ code: 'upgrade_required' })
    client.close()
  })
})


it('REQ-20260930-0015: only a capable Host admits source-side history chunk requests', async () => {
  for (const supported of [false, true]) {
    const remoteUiStream = vi.fn(async function* () { yield { type: 'event', seq: 1 } })
    const { client } = await authorityClient({ remoteUiStream, remoteUiItemChunksSupported: supported })
    const selector = await localSelector(client)
    const lease = await client.openLocalProfile({ profileSelector: selector })
    expect(client.inspection.capabilities.includes('profile.remote_ui_stream.item_chunks' as HostControlCapability)).toBe(supported)
    const command = { action: 'open' as const, stream_id: randomUUID(), endpoint: 'session/follow' as const,
      payload: { args: { request: { address: { kind: 'session' as const, sessionId: 'session-1' } } } }, item_chunks: true as const }
    if (!supported) {
      await expect(client.remoteUiStream({ ...lease, command })).rejects.toMatchObject({ code: 'upgrade_required' })
      expect(remoteUiStream).not.toHaveBeenCalled()
    } else {
      await expect(client.remoteUiStream({ ...lease, command })).resolves.toEqual({ type: 'opened' })
      expect(remoteUiStream).toHaveBeenCalledWith(profileId, 'session/follow', command.payload, expect.any(AbortSignal), true)
      await client.remoteUiStream({ ...lease, command: { action: 'close', stream_id: command.stream_id } })
    }
  }
})
