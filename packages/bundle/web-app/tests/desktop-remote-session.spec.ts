import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway'

import {
  encodeHostControlFrame, HOST_CONTROL_MAX_FRAME_BYTES, parseHostBotAttachmentSubmission,
  parseHostBotCapabilitiesMutationRequest, parseHostBotChannelMirrorMutationRequest, parseHostBotChatSubmission,
  parseHostBotConnectorsMutationRequest, parseHostBotCreateRequest, parseHostBotDeleteRequest, parseHostBotDuplicateRequest,
  parseHostBotFeedbackClearRequest, parseHostBotGeneralSettingsUpdateRequest, parseHostBotMemoryMutationRequest,
  parseHostBotProvidersMutationRequest, parseHostBotRoomCreateRequest, parseHostBotRoomDeleteRequest,
  parseHostBotRoomSubmission, parseHostBotRoomUpdateRequest, parseHostBotScheduleMutationRequest,
  parseHostBotSecretsMutationRequest, parseHostBotSettingsUpdateRequest, parseHostBotUpdateMutationRequest,
  type HostControlRequestId, type HostRemoteSessionControlProof,
} from '@deepseek-ai/dsh-host-control-protocol'
import { DesktopRemoteSessionExecutor, handleDesktopRemoteSessionRequest } from '../src/desktop-remote-session.ts'
import { DesktopRemoteTerminalStreams } from '../src/desktop-remote-terminal-stream.ts'
import { DesktopRemoteApprovalEvents } from '../src/desktop-remote-ui-stream.ts'
import { DesktopSessionControl } from '../src/desktop-session-control.ts'

function gatewayFixture(fields: object): TypertGateway {
  return Object.assign({} as TypertGateway, fields)
}

function remoteProof(control: DesktopSessionControl, sessionId: string): HostRemoteSessionControlProof {
  const controller_id = '123e4567-e89b-42d3-a456-426614174001'
  const state = control.acquire(sessionId, { kind: 'remote', id: controller_id }, { takeover: false })
  if (!('claim' in state)) throw new Error('missing remote claim')
  return { controller_id, generation: state.claim.generation, epoch: state.claim.epoch }
}

describe('Desktop remote Session bridge', () => {
  const chat = { botId: 'main', sessionId: 'chat-1' }
  const requestId = randomUUID()
  const owner = { ownerBotId: chat.botId, sessionId: chat.sessionId, requestId }
  const chatScope = { session_id: chat.sessionId }
  const roomId = 'session-11111111-1111-4111-8111-111111111111'
  const roomScope = { session_id: roomId }
  const capabilityEdit = parseHostBotCapabilitiesMutationRequest({ ...chat, kind: 'delete',
    name: 'research', expectedRevision: 7, item: null })
  const secretsEdit = parseHostBotSecretsMutationRequest({ ...chat, kind: 'delete',
    name: 'API_KEY', value: null, purpose: null, scope: null })
  const feedbackClear = parseHostBotFeedbackClearRequest(chat)

  it.each([
    { command: { operation: 'bot.capability-library.mutate', ...chatScope, request: capabilityEdit },
      error: 'desktop Bot capabilities: Session mismatch' },
    { command: { operation: 'bot.secrets.mutate', ...chatScope, request: secretsEdit },
      error: 'desktop Bot secrets: Session mismatch' },
    { command: { operation: 'bot.feedback.clear', ...chatScope, request: feedbackClear },
      error: 'desktop Bot feedback: Session mismatch' },
    { command: { operation: 'bot.providers.mutate', ...chatScope,
      request: parseHostBotProvidersMutationRequest({ ...chat, kind: 'key-set', provider: 'deepseek-official', value: 'fixture-key' }) },
    error: 'desktop Bot providers: Session mismatch' },
    { command: { operation: 'bot.connectors.mutate', ...chatScope,
      request: parseHostBotConnectorsMutationRequest({ ...chat, kind: 'disconnect', id: 'github', token: null }) },
    error: 'desktop Bot connectors: Session mismatch' },
    { command: { operation: 'bot.general.update', ...chatScope,
      request: parseHostBotGeneralSettingsUpdateRequest({ ...chat, expectedRevision: 7, change: { kind: 'motion', value: 'quiet' } }) },
    error: 'desktop Bot general: Session mismatch' },
    { command: { operation: 'bot.settings.update', ...chatScope,
      request: parseHostBotSettingsUpdateRequest({ ...chat, expectedRevision: 7, change: { kind: 'pinned', value: true } }) },
    error: 'desktop Bot settings: Session mismatch' },
    { command: { operation: 'bot.delete', ...chatScope, request: parseHostBotDeleteRequest({ ...chat, expectedRevision: 7 }) },
      error: 'desktop Bot delete: Session mismatch' },
    { command: { operation: 'bot.duplicate', ...chatScope,
      request: parseHostBotDuplicateRequest({ sourceBotId: chat.botId, sessionId: chat.sessionId,
        copyRequestId: requestId, expectedRevision: 7, mode: 'status' }) }, error: 'desktop Bot duplicate: Session mismatch' },
    { command: { operation: 'bot.create', ...chatScope,
      request: parseHostBotCreateRequest({ ownerBotId: chat.botId, sessionId: chat.sessionId,
        createRequestId: requestId, expectedRevision: 7, mode: 'create',
        bot: { name: 'Research', color: null, avatarShape: null, avatarImage: null, model: null, effort: null, brief: '' } }) },
    error: 'desktop Bot create: Session mismatch' },
    { command: { operation: 'bot.schedule.mutate', ...chatScope,
      request: parseHostBotScheduleMutationRequest({ ...owner, mode: 'status' }) }, error: 'desktop Bot schedule: Session mismatch' },
    { command: { operation: 'bot.memory.mutate', ...chatScope,
      request: parseHostBotMemoryMutationRequest({ ...owner, mode: 'status', targetKind: 'bot', targetId: chat.botId }) },
    error: 'desktop Bot memory: Session mismatch' },
    { command: { operation: 'bot.update.mutate', ...chatScope,
      request: parseHostBotUpdateMutationRequest({ ...owner, mode: 'status', target: 'bot' }) },
    error: 'desktop Bot update: Session mismatch' },
    { command: { operation: 'bot.room.create', ...chatScope,
      request: parseHostBotRoomCreateRequest({ ownerBotId: chat.botId, sessionId: chat.sessionId, expectedRevision: 7,
        members: [chat.botId, 'design'], name: 'Planning', notice: '', replyMode: 'admin', adminBotId: chat.botId }) },
    error: 'desktop Bot room: Session mismatch' },
    { command: { operation: 'bot.room.delete', ...roomScope, request: parseHostBotRoomDeleteRequest({ roomId, expectedRevision: 7 }) },
      error: 'desktop Bot room: Session mismatch' },
    { command: { operation: 'bot.room.update', ...roomScope,
      request: parseHostBotRoomUpdateRequest({ roomId, expectedRevision: 7, change: { kind: 'notice', value: 'Review' } }) },
    error: 'desktop Bot room: Session mismatch' },
    { command: { operation: 'bot.channel-mirror.mutate', ...roomScope,
      request: parseHostBotChannelMirrorMutationRequest({ kind: 'finish', roomId, requestId }) },
    error: 'desktop Channel mirror: Room mismatch' },
    { command: { operation: 'bot.room.send', ...roomScope,
      request: parseHostBotRoomSubmission({ roomId, submissionId: requestId, text: 'Plan' }) },
    error: 'desktop Bot room: Session mismatch' },
    { command: { operation: 'bot.attachment.send', ...chatScope,
      request: parseHostBotAttachmentSubmission({ ...chat, submissionId: requestId, receiptId: randomUUID(),
        kind: 'file', attachmentId: `sha256:${'a'.repeat(64)}` }) }, error: 'desktop Bot attachment: Session mismatch' },
  ] as const)('keeps $command.operation in its claimed Session and dedicated service', async ({ command, error }) => {
    const invoke = vi.fn()
    const control = new DesktopSessionControl()
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }), undefined, control)
    const signal = new AbortController().signal
    const wrongSession = 'other-session'
    const wrongProof = remoteProof(control, wrongSession)
    await expect(executor.execute({ ...command, command_id: randomUUID() as HostControlRequestId,
      session_id: wrongSession, control: wrongProof }, signal)).rejects.toThrow(error)
    expect(control.acquire(wrongSession, { kind: 'local', id: 'local' },
      { takeover: true, expectedEpoch: wrongProof.epoch }).outcome).toBe('controlled')

    const proof = remoteProof(control, command.session_id)
    await expect(executor.execute({ ...command, command_id: randomUUID() as HostControlRequestId,
      control: proof }, signal)).resolves.toBeNull()
    expect(control.acquire(command.session_id, { kind: 'local', id: 'local' },
      { takeover: true, expectedEpoch: proof.epoch }).outcome).toBe('controlled')
    expect(invoke).not.toHaveBeenCalled()
  })

  it('dispatches capability, secret and feedback edits only through their controlled services', async () => {
    const invoke = vi.fn()
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, chat.sessionId)
    const feedback = { total: 0, entries: [], markdown: 'No errors', markdownTruncated: false,
      issuesUrl: 'https://github.com/Fei2411/DeepSeek-Bot/issues/new' }
    const secrets = { entries: [], nextCursor: null }
    const library = { revision: 8, entries: [], nextCursor: null }
    const clearFeedback = vi.fn(async (): Promise<unknown> => feedback)
    const updateSecrets = vi.fn(async (): Promise<unknown> => secrets)
    const updateLibrary = vi.fn(async (): Promise<unknown> => library)
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }), undefined, control,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, clearFeedback, updateSecrets, updateLibrary)
    const signal = new AbortController().signal
    const operations = [
      [{ operation: 'bot.feedback.clear', request: feedbackClear }, clearFeedback, feedback, { ...feedback, token: 'fixture-token' }],
      [{ operation: 'bot.secrets.mutate', request: secretsEdit }, updateSecrets, secrets, { ...secrets, value: 'fixture-secret' }],
      [{ operation: 'bot.capability-library.mutate', request: capabilityEdit }, updateLibrary, library,
        { ...library, nextCursor: 'wrong-page' }],
    ] as const
    for (const [input, write, result, invalid] of operations) {
      const command = { ...input, ...chatScope, command_id: randomUUID() as HostControlRequestId, control: proof }
      await expect(executor.execute(command, signal)).resolves.toEqual(result)
      expect(write).toHaveBeenCalledWith(command.request, signal)
      write.mockResolvedValueOnce(invalid)
      await expect(executor.execute(command, signal)).rejects.toThrow()
    }
    expect(invoke).not.toHaveBeenCalled()
  })

  it('edits model provider credentials only under the controlled Bot Session', async () => {
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'chat-1')
    const request = { botId: 'main', sessionId: 'chat-1', kind: 'key-set' as const,
      provider: 'deepseek-official', value: 'sk-secret123' }
    const result = { available: true, providers: [], addable: [], protocols: [] }
    const mutate = vi.fn(async (): Promise<unknown> => result)
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke: vi.fn() }),
      undefined, control, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, mutate)
    const command = { operation: 'bot.providers.mutate' as const,
      command_id: randomUUID() as never, session_id: 'chat-1', control: proof, request }
    const signal = new AbortController().signal
    await expect(executor.execute(command, signal)).resolves.toEqual(result)
    expect(mutate).toHaveBeenCalledWith(request, signal)
    mutate.mockResolvedValueOnce({ ...result, apiKey: 'private' })
    await expect(executor.execute(command, signal)).rejects.toThrow()
    await expect(executor.execute({ ...command, session_id: 'other' }, signal)).rejects.toThrow()
  })
  it('edits GitHub connector only under the controlled Bot Session', async () => {
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'chat-1')
    const request = { botId: 'main', sessionId: 'chat-1', kind: 'connect' as const,
      id: 'github' as const, token: 'ghp_secret123' }
    const result = { connectors: [{ id: 'github', name: 'GitHub', state: 'ready', account: 'alice', hasError: false }] }
    const mutate = vi.fn(async (): Promise<unknown> => result)
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke: vi.fn() }),
      undefined, control, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, mutate)
    const command = { operation: 'bot.connectors.mutate' as const,
      command_id: randomUUID() as never, session_id: 'chat-1', control: proof, request }
    const signal = new AbortController().signal
    await expect(executor.execute(command, signal)).resolves.toEqual(result)
    expect(mutate).toHaveBeenCalledWith(request, signal)
    mutate.mockResolvedValueOnce({ ...result, apiKey: 'private' })
    await expect(executor.execute(command, signal)).rejects.toThrow()
    await expect(executor.execute({ ...command, session_id: 'other' }, signal)).rejects.toThrow()
  })
  it('updates shared Bot preferences only under the controlled Bot Session', async () => {
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'chat-1')
    const request = { botId: 'main', sessionId: 'chat-1', expectedRevision: 4,
      change: { kind: 'width' as const, value: 50 } }
    const result = { state: 'applied', settings: {
      revision: 5, theme: 'paper', accent: null, motion: 'normal', width: 50,
      teamWorkspace: '/team' } }
    const update = vi.fn(async (): Promise<unknown> => result)
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke: vi.fn() }),
      undefined, control, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, update)
    const command = { operation: 'bot.general.update' as const,
      command_id: randomUUID() as never, session_id: 'chat-1', control: proof, request }
    const signal = new AbortController().signal
    await expect(executor.execute(command, signal)).resolves.toEqual(result)
    expect(update).toHaveBeenCalledWith(request, signal)
    update.mockResolvedValueOnce({ ...result, settings: { ...result.settings, secret: 'private' } })
    await expect(executor.execute(command, signal)).rejects.toThrow('invalid_bot_general_result')
    await expect(executor.execute({ ...command, session_id: 'other' }, signal)).rejects.toThrow()
    update.mockResolvedValueOnce(null)
    await expect(executor.execute(command, signal)).resolves.toBeNull()
  })
  it('runs a native Channel mirror mutation under room control and rejects substituted receipts', async () => {
    const roomId = 'session-11111111-1111-4111-8111-111111111111'
    const request = { kind: 'start' as const, roomId, requestId: randomUUID(),
      endpoint: 'https://slark.test', ticket: 't'.repeat(43) }
    const confirmationCode = `${randomUUID()}.${randomUUID()}`
    const result = { kind: 'start', roomId, requestId: request.requestId,
      state: 'awaiting_confirmation', confirmationCode }
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, roomId)
    const mutate = vi.fn(async (): Promise<unknown> => result)
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke: vi.fn() }),
      undefined, control, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, mutate)
    const command = { operation: 'bot.channel-mirror.mutate' as const,
      command_id: randomUUID() as never, session_id: roomId, control: proof, request }
    const signal = new AbortController().signal
    await expect(executor.execute(command, signal)).resolves.toEqual(result)
    expect(mutate).toHaveBeenCalledWith(request, signal)
    mutate.mockResolvedValueOnce({ ...result, credential: 'secret' })
    await expect(executor.execute(command, signal)).rejects.toThrow('invalid_bot_channel_mirror_mutation_receipt')
    mutate.mockResolvedValueOnce(null)
    await expect(executor.execute(command, signal)).resolves.toBeNull()
  })
  it('runs a memory question under the controlled Bot Session and validates its receipt', async () => {
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'chat-1')
    const request = { mode: 'ask' as const, ownerBotId: 'main', sessionId: 'chat-1',
      requestId: randomUUID(), targetKind: 'bot' as const, targetId: 'main', text: 'Remember tea' }
    const result = { requestId: request.requestId, operation: 'ask', targetKind: 'bot',
      targetId: 'main', state: 'applied', reply: 'Done', truncated: false,
      changes: [{ op: 'add', scope: 'own', text: 'Prefers tea', before: null, ok: true, error: null }] }
    const mutate = vi.fn(async (): Promise<unknown> => result)
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke: vi.fn() }),
      undefined, control, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, mutate)
    const command = { operation: 'bot.memory.mutate' as const,
      command_id: randomUUID() as never, session_id: 'chat-1', control: proof, request }
    await expect(executor.execute(command, new AbortController().signal)).resolves.toEqual(result)
    expect(mutate).toHaveBeenCalledTimes(1)
    mutate.mockResolvedValueOnce({ ...result, targetId: 'other' })
    await expect(executor.execute(command, new AbortController().signal))
      .rejects.toThrow('invalid_bot_memory_mutation_receipt')
    mutate.mockResolvedValueOnce(null)
    await expect(executor.execute(command, new AbortController().signal)).resolves.toBeNull()
  })
  it('starts a controlled native About update and rejects an unrelated receipt', async () => {
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'chat-1')
    const request = { mode: 'start' as const, ownerBotId: 'main', sessionId: 'chat-1',
      requestId: randomUUID(), target: 'bot' as const, version: '0.2.25' }
    const result = { requestId: request.requestId, target: 'bot', version: '0.2.25', state: 'pending' }
    const mutate = vi.fn(async (): Promise<unknown> => result)
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke: vi.fn() }),
      undefined, control, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, mutate)
    const command = { operation: 'bot.update.mutate' as const,
      command_id: randomUUID() as never, session_id: 'chat-1', control: proof, request }
    await expect(executor.execute(command, new AbortController().signal)).resolves.toEqual(result)
    expect(mutate).toHaveBeenCalledTimes(1)
    mutate.mockResolvedValueOnce({ ...result, target: 'dsh' })
    await expect(executor.execute(command, new AbortController().signal))
      .rejects.toThrow('invalid_bot_update_mutation_receipt')
    mutate.mockResolvedValueOnce(null)
    await expect(executor.execute(command, new AbortController().signal)).resolves.toBeNull()
  })
  it('controls a Bot profile edit through its Session and validates the saved result', async () => {
    const request = parseHostBotSettingsUpdateRequest({ botId: 'main', sessionId: 'chat-1',
      expectedRevision: 7, change: { kind: 'pinned', value: true } })
    const settings = { botId: 'main', revision: 8, name: 'Main', role: '', instructions: '',
      color: null, avatarShape: null, hasAvatarImage: false, model: null, appliedModel: null,
      effort: null, workDir: null, isMain: true, isPrimary: true, pinned: true, hidden: false,
      capabilityChoices: [] }
    const result = { botId: 'main', state: 'applied', revision: 8, settings }
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'chat-1')
    const update = vi.fn(async (): Promise<unknown> => result)
    const invoke = vi.fn(() => { throw Error('no generic Bot edit') })
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }), undefined, control,
      undefined, undefined, undefined, undefined, undefined, undefined, update)
    const command = { operation: 'bot.settings.update' as const, command_id: randomUUID() as never,
      session_id: 'chat-1', control: proof, request }
    const signal = new AbortController().signal
    await expect(executor.execute(command, signal)).resolves.toEqual(result)
    expect(update).toHaveBeenCalledWith(request, signal)
    expect(invoke).not.toHaveBeenCalled()
    update.mockResolvedValueOnce({ ...result, settings: { ...settings, secret: 'leak' } })
    await expect(executor.execute(command, signal)).rejects.toThrow('invalid_bot_settings_update_receipt')
    const stale = { ...result, state: 'stale', settings: null }
    update.mockResolvedValueOnce(stale).mockResolvedValueOnce(null)
    await expect(executor.execute(command, signal)).resolves.toEqual(stale)
    await expect(executor.execute(command, signal)).resolves.toBeNull()
  })
  it('deletes a Bot only through the fixed controlled service', async () => {
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'chat-1')
    const request = { botId: 'main', sessionId: 'chat-1', expectedRevision: 7 }
    const result = { botId: 'main', state: 'deleted', revision: 8 }
    const deleteBot = vi.fn(async (): Promise<unknown> => result)
    const invoke = vi.fn()
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }),
      undefined, control, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, deleteBot)
    const command = { operation: 'bot.delete' as const, command_id: randomUUID() as never,
      session_id: 'chat-1', control: proof, request }
    const signal = new AbortController().signal
    await expect(executor.execute(command, signal)).resolves.toEqual(result)
    expect(deleteBot).toHaveBeenCalledWith(request, signal)
    expect(invoke).not.toHaveBeenCalled()
    deleteBot.mockResolvedValueOnce({ ...result, botId: 'other' })
    await expect(executor.execute(command, signal)).rejects.toThrow('invalid_bot_delete_receipt')
    deleteBot.mockResolvedValueOnce(null)
    await expect(executor.execute(command, signal)).resolves.toBeNull()
  })
  it('checks an uncertain Bot copy using the same durable request ID', async () => {
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'chat-1')
    const request = { sourceBotId: 'main', sessionId: 'chat-1', copyRequestId: randomUUID(),
      expectedRevision: 7, mode: 'status' as const }
    const result = { sourceBotId: 'main', copyRequestId: request.copyRequestId,
      state: 'created', botId: 'copy', revision: 8 }
    const duplicateBot = vi.fn(async (): Promise<unknown> => result)
    const invoke = vi.fn()
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }),
      undefined, control, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, duplicateBot)
    const command = { operation: 'bot.duplicate' as const, command_id: randomUUID() as never,
      session_id: 'chat-1', control: proof, request }
    const signal = new AbortController().signal
    await expect(executor.execute(command, signal)).resolves.toEqual(result)
    expect(duplicateBot).toHaveBeenCalledWith(request, signal)
    expect(invoke).not.toHaveBeenCalled()
    duplicateBot.mockResolvedValueOnce({ ...result, copyRequestId: randomUUID() })
    await expect(executor.execute(command, signal)).rejects.toThrow('invalid_bot_duplicate_receipt')
    duplicateBot.mockResolvedValueOnce(null)
    await expect(executor.execute(command, signal)).resolves.toBeNull()
  })
  it('creates a Bot only through the fixed owner service and validates its receipt', async () => {
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'chat-1')
    const request = { ownerBotId: 'main', sessionId: 'chat-1', createRequestId: randomUUID(),
      expectedRevision: 7, mode: 'create' as const, bot: { name: 'Research', color: null,
        avatarShape: null, avatarImage: null, model: null, effort: null, brief: '' } }
    const result = { ownerBotId: 'main', createRequestId: request.createRequestId,
      state: 'created', botId: 'new', revision: 8 }
    const createBot = vi.fn(async (): Promise<unknown> => result)
    const invoke = vi.fn()
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }),
      undefined, control, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, createBot)
    const command = { operation: 'bot.create' as const, command_id: randomUUID() as never,
      session_id: 'chat-1', control: proof, request }
    const signal = new AbortController().signal
    await expect(executor.execute(command, signal)).resolves.toEqual(result)
    expect(createBot).toHaveBeenCalledWith(request, signal)
    expect(invoke).not.toHaveBeenCalled()
    createBot.mockResolvedValueOnce({ ...result, botId: 'main' })
    await expect(executor.execute(command, signal)).rejects.toThrow('invalid_bot_create_receipt')
    createBot.mockResolvedValueOnce(null)
    await expect(executor.execute(command, signal)).resolves.toBeNull()
  })
  it('runs a schedule mutation only under the controlled Bot Session', async () => {
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'chat-1')
    const request = { ownerBotId: 'main', sessionId: 'chat-1', requestId: randomUUID(),
      mode: 'create' as const, targetKind: 'bot' as const, targetId: 'main',
      title: 'Briefing', prompt: 'Report progress',
      when: { kind: 'daily' as const, time: '09:00', timeZone: 'UTC' } }
    const result = { requestId: request.requestId, operation: 'create', state: 'pending',
      taskId: null, sessionId: null }
    const mutate = vi.fn(async (): Promise<unknown> => result)
    const invoke = vi.fn()
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }),
      undefined, control, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, mutate)
    const command = { operation: 'bot.schedule.mutate' as const,
      command_id: randomUUID() as never, session_id: 'chat-1', control: proof, request }
    const signal = new AbortController().signal
    await expect(executor.execute(command, signal)).resolves.toEqual(result)
    expect(mutate).toHaveBeenCalledWith(request, signal)
    expect(invoke).not.toHaveBeenCalled()
    mutate.mockResolvedValueOnce({ ...result, requestId: randomUUID() })
    await expect(executor.execute(command, signal)).rejects.toThrow('invalid_bot_schedule_mutation_receipt')
    mutate.mockResolvedValueOnce(null)
    await expect(executor.execute(command, signal)).resolves.toBeNull()
  })
  it('uses separate controlled create/delete services and rejects hidden fields', async () => {
    const control = new DesktopSessionControl()
    const createProof = remoteProof(control, 'chat-1')
    const deleteProof = remoteProof(control, 'room-1')
    const create = { ownerBotId: 'main', sessionId: 'chat-1', expectedRevision: 7,
      members: ['main', 'design'], name: 'Planning', notice: 'Review',
      replyMode: 'admin' as const, adminBotId: 'main' }
    const details = { roomId: 'room-1', revision: 8, displayName: 'Planning', notice: 'Review',
      replyMode: 'admin', relayLimit: null, permissionPreset: null, permissionChoices: null,
      adminBotId: 'main', members: [{ botId: 'main', displayName: 'Main' },
        { botId: 'design', displayName: 'Design' }] }
    const createResult = { state: 'created', revision: 8, details }
    const createBotRoom = vi.fn(async (): Promise<unknown> => createResult)
    const deleteBotRoom = vi.fn(async (): Promise<unknown> =>
      ({ roomId: 'room-1', state: 'deleted', revision: 9 }))
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke: vi.fn() }),
      undefined, control, undefined, undefined, undefined, undefined, createBotRoom, deleteBotRoom)
    const signal = new AbortController().signal
    const createCommand = { operation: 'bot.room.create' as const, command_id: randomUUID() as HostControlRequestId,
      session_id: 'chat-1', control: createProof, request: create }
    const deleteCommand = { operation: 'bot.room.delete' as const, command_id: randomUUID() as HostControlRequestId,
      session_id: 'room-1', control: deleteProof,
      request: parseHostBotRoomDeleteRequest({ roomId: 'room-1', expectedRevision: 8 }) }
    await expect(executor.execute(createCommand, signal)).resolves.toEqual(createResult)
    await expect(executor.execute(deleteCommand, signal)).resolves.toEqual({ roomId: 'room-1', state: 'deleted', revision: 9 })
    expect(createBotRoom).toHaveBeenCalledOnce()
    expect(deleteBotRoom).toHaveBeenCalledOnce()
    createBotRoom.mockResolvedValueOnce({ ...createResult, details: { ...details, workDir: '/private' } })
    await expect(executor.execute(createCommand, signal)).rejects.toThrow('invalid_bot_room_create_receipt')
    const stale = { ...createResult, state: 'stale', details: null }
    createBotRoom.mockResolvedValueOnce(stale).mockResolvedValueOnce(null)
    deleteBotRoom.mockResolvedValueOnce(null)
    await expect(executor.execute(createCommand, signal)).resolves.toEqual(stale)
    await expect(executor.execute(createCommand, signal)).resolves.toBeNull()
    await expect(executor.execute(deleteCommand, signal)).resolves.toBeNull()
  })
  it('uses the fixed room update service under live room control and verifies the saved projection', async () => {
    const request = parseHostBotRoomUpdateRequest({ roomId: 'room-1', expectedRevision: 7,
      change: { kind: 'notice', value: 'Review' } })
    const details = { roomId: 'room-1', revision: 8, displayName: 'Planning', notice: 'Review',
      replyMode: 'admin', relayLimit: null, permissionPreset: 'review', adminBotId: 'main',
      permissionChoices: { options: [{ value: 'review', name: 'Review' }], defaultPreset: 'review' },
      members: [{ botId: 'main', displayName: 'Main' }],
      channelMirror: { state: 'active', target: { projectId: 'project-1', channelId: 'channel-1', defaultAgentId: 'agent-1' },
        groupGap: 2, channelGap: 0, pauseReason: null } }
    const result = { roomId: 'room-1', revision: 8, state: 'applied', details }
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'room-1')
    const invoke = vi.fn(() => { throw Error('no generic room update') })
    const update = vi.fn(async (): Promise<unknown> => result)
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }), undefined, control,
      undefined, undefined, undefined, update)
    const command = { operation: 'bot.room.update' as const, command_id: randomUUID() as never,
      session_id: 'room-1', control: proof, request }
    const signal = new AbortController().signal
    await expect(executor.execute(command, signal)).resolves.toEqual(result)
    expect(update).toHaveBeenCalledWith(request, signal)
    expect(invoke).not.toHaveBeenCalled()
    update.mockResolvedValueOnce({ ...result, details: { ...details, workDir: '/private' } })
    await expect(executor.execute(command, signal)).rejects.toThrow('invalid_bot_room_update_receipt')
    const stale = { ...result, state: 'stale', details: null }
    update.mockResolvedValueOnce(stale).mockResolvedValueOnce(null)
    await expect(executor.execute(command, signal)).resolves.toEqual(stale)
    await expect(executor.execute(command, signal)).resolves.toBeNull()
  })
  it('uses the fixed room provider under original room control and rejects substituted receipts', async () => {
    const request = parseHostBotRoomSubmission({ roomId: 'room-1', submissionId: randomUUID(), text: 'Plan' })
    const result = { roomId: 'room-1', submissionId: request.submissionId, state: 'accepted' }
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'room-1')
    const invoke = vi.fn(() => { throw Error('no generic Session prompt') })
    const botRoom = vi.fn(async (): Promise<unknown> => result)
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }), undefined, control,
      undefined, undefined, botRoom)
    const send = { operation: 'bot.room.send' as const, command_id: randomUUID() as never,
      session_id: 'room-1', control: proof, request }
    const receipt = { operation: 'bot.room.receipt' as const, command_id: randomUUID() as never, request }
    const signal = new AbortController().signal
    await expect(executor.execute(send, signal)).resolves.toEqual(result)
    await expect(executor.execute(receipt, signal)).resolves.toEqual(result)
    const mismatched = parseHostBotRoomSubmission({ ...request, roomId: 'other-room' })
    await expect(executor.execute({ ...send, request: mismatched }, signal))
      .rejects.toThrow('desktop Bot room: Session mismatch')
    expect(botRoom).toHaveBeenCalledTimes(2)
    expect(invoke).not.toHaveBeenCalled()
    botRoom.mockResolvedValueOnce({ ...result, roomId: 'other' })
    await expect(executor.execute(receipt, signal)).rejects.toThrow('invalid_bot_room_receipt')
    botRoom.mockResolvedValueOnce(null)
    await expect(executor.execute(receipt, signal)).resolves.toBeNull()

    const unavailable = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }), undefined, control)
    await expect(unavailable.execute(send, signal)).resolves.toBeNull()
    expect(invoke).not.toHaveBeenCalled()
  })
  it('routes terminal writes and resizes through the stream under the live control claim', async () => {
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'session-1')
    const streams = new DesktopRemoteTerminalStreams(control)
    const send = vi.spyOn(streams, 'send').mockResolvedValue(undefined)
    const invoke = vi.fn()
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }), undefined, control, streams)
    const signal = new AbortController().signal
    const base = { operation: 'terminal.apply' as const, command_id: randomUUID() as never,
      session_id: 'session-1', control: proof }
    const write = { ...base, request: { sessionId: 'session-1', method: 'write' as const,
      args: { agentId: 'session-1', id: 't-1', data: 'hello' } } }
    const resize = { ...base, request: { sessionId: 'session-1', method: 'resize' as const,
      args: { agentId: 'session-1', id: 't-1', cols: 80, rows: 24 } } }
    for (const command of [write, resize]) {
      await expect(executor.execute(command, signal)).resolves.toEqual({ ok: true })
      expect(send).toHaveBeenCalledWith(command, signal)
    }
    await expect(executor.execute({ ...write, control: { ...proof, epoch: proof.epoch + 1 } }, signal)).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(2)
    expect(invoke).not.toHaveBeenCalled()
  })
  it('uses the Bot provider under the original Session claim and reconciles without obtaining write control', async () => {
    const request = parseHostBotChatSubmission({ botId: 'bot_1', sessionId: 'own-2', submissionId: randomUUID(), text: 'Hello' })
    const result = { botId: 'bot_1', sessionId: 'own-2', submissionId: request.submissionId, state: 'accepted' }
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'own-2')
    const invoke = vi.fn(() => { throw Error('Bot must not fall back to naked Session prompt') })
    const botChat = vi.fn(async (): Promise<unknown> => result)
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }), undefined, control, undefined, botChat)
    const send = { operation: 'bot.chat.send' as const, command_id: randomUUID() as never, session_id: 'own-2', control: proof, request }
    const receipt = { operation: 'bot.chat.receipt' as const, command_id: randomUUID() as never, request }
    const signal = new AbortController().signal
    await expect(executor.execute(send, signal)).resolves.toEqual(result)
    await expect(executor.execute({ ...send, control: { ...proof, epoch: proof.epoch + 1 } }, signal)).rejects.toThrow()
    await expect(executor.execute({ ...send, session_id: 'other' }, signal)).rejects.toThrow()
    const otherProof = remoteProof(control, 'other')
    await expect(executor.execute({ ...send, session_id: 'other', control: otherProof }, signal))
      .rejects.toThrow('desktop Bot chat: Session mismatch')
    await expect(executor.execute(receipt, signal)).resolves.toEqual(result)
    expect(botChat).toHaveBeenCalledTimes(2)
    expect(botChat).toHaveBeenNthCalledWith(1, 'bot.chat.send', request, signal)
    expect(botChat).toHaveBeenNthCalledWith(2, 'bot.chat.receipt', request, signal)
    expect(invoke).not.toHaveBeenCalled()
    await expect(new DesktopRemoteSessionExecutor(gatewayFixture({ invoke })).execute(receipt, signal)).resolves.toBeNull()
    botChat.mockResolvedValueOnce({ ...result, submissionId: randomUUID() })
    await expect(executor.execute(receipt, signal)).rejects.toThrow('invalid_bot_chat_receipt')
    const abort = new AbortController(); abort.abort()
    await expect(executor.execute(receipt, abort.signal)).rejects.toThrow()
  })
  it('spends a Bot attachment receipt only under the original Session claim', async () => {
    const request = parseHostBotAttachmentSubmission({ botId: 'bot_1', sessionId: 'own-2',
      submissionId: randomUUID(), receiptId: randomUUID(), kind: 'file',
      attachmentId: `sha256:${'a'.repeat(64)}` })
    const result = { botId: request.botId, sessionId: request.sessionId,
      submissionId: request.submissionId, state: 'accepted' }
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'own-2')
    const invoke = vi.fn(() => { throw Error('Bot must not fall back to naked Session prompt') })
    const botAttachment = vi.fn(async (): Promise<unknown> => result)
    const unused = [undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined] as const
    const args = [gatewayFixture({ invoke }), undefined, control, undefined,
      ...unused, botAttachment] satisfies ConstructorParameters<typeof DesktopRemoteSessionExecutor>
    const executor = new DesktopRemoteSessionExecutor(...args)
    const send = { operation: 'bot.attachment.send' as const, command_id: randomUUID() as never,
      session_id: 'own-2', control: proof, request }
    const receipt = { operation: 'bot.attachment.receipt' as const, command_id: randomUUID() as never, request }
    const signal = new AbortController().signal
    await expect(executor.execute(send, signal)).resolves.toEqual(result)
    await expect(executor.execute({ ...send, control: { ...proof, epoch: proof.epoch + 1 } }, signal)).rejects.toThrow()
    await expect(executor.execute({ ...send, session_id: 'other' }, signal)).rejects.toThrow()
    await expect(executor.execute(receipt, signal)).resolves.toEqual(result)
    expect(botAttachment).toHaveBeenCalledTimes(2)
    expect(botAttachment).toHaveBeenNthCalledWith(1, 'bot.attachment.send', request, signal)
    expect(botAttachment).toHaveBeenNthCalledWith(2, 'bot.attachment.receipt', request, signal)
    expect(invoke).not.toHaveBeenCalled()
    botAttachment.mockResolvedValueOnce({ ...result, sessionId: 'foreign' })
    await expect(executor.execute(receipt, signal)).rejects.toThrow('invalid_bot_attachment_receipt')
    botAttachment.mockResolvedValueOnce(null)
    await expect(executor.execute(receipt, signal)).resolves.toBeNull()
  })
  it('binds terminal calls to live control and preserves only typed terminal failures', async () => {
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'session-1')
    const invoke = vi.fn().mockResolvedValue(undefined)
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }), undefined, control)
    const signal = new AbortController().signal
    const command = { operation: 'terminal.apply' as const,
      command_id: '123e4567-e89b-42d3-a456-426614174000' as never, session_id: 'session-1', control: proof,
      request: { sessionId: 'session-1', method: 'rename' as const,
        args: { agentId: 'session-1', id: 't-1', title: 'Terminal' } } }
    await expect(executor.execute(command, signal)).resolves.toEqual({ ok: true })
    expect(invoke).toHaveBeenCalledExactlyOnceWith({ namespace: 'terminal', method: 'rename', args: command.request.args, signal })
    invoke.mockResolvedValueOnce({ id: 't-1' })
    await expect(executor.execute(command, signal)).resolves.toEqual({ ok: true, value: { id: 't-1' } })
    for (const [code, details] of [['terminal/unavailable', {}],
      ['terminal/control-unavailable', { reason: 'read-only' }], ['terminal/control-unavailable', { reason: 'not-running' }],
      ['terminal/limit-reached', { limit: 8 }]] as const) {
      invoke.mockRejectedValueOnce({ isDSHRemoteError: true, code, details, message: 'private process info' })
      await expect(executor.execute(command, signal)).resolves.toEqual({ ok: false,
        error: { code, details, message: 'Terminal operation was rejected.' } })
    }
    for (const error of [Error('transport'), { isDSHRemoteError: true, code: 'other' },
      { isDSHRemoteError: true, code: 'terminal/control-unavailable' },
      { isDSHRemoteError: true, code: 'terminal/control-unavailable', details: { reason: 'other' } },
      ...[undefined, { limit: '8' }, { limit: 1.5 }, { limit: 0 }].map(details =>
        ({ isDSHRemoteError: true, code: 'terminal/limit-reached', details }))]) {
      invoke.mockRejectedValueOnce(error)
      await expect(executor.execute(command, signal)).rejects.toBe(error)
    }
    for (const method of ['follow', 'retain'] as const) {
      const result = await executor.execute({ ...command, request: { ...command.request, method } }, signal)
      if (result === null || typeof result !== 'object' || Array.isArray(result)
        || !('ok' in result) || result.ok !== true || !('value' in result)
        || !result.value || typeof result.value !== 'object'
        || !('grantId' in result.value)) throw new Error('missing terminal permit')
      expect(typeof result.value.grantId).toBe('string')
    }
    const count = invoke.mock.calls.length
    await expect(executor.execute({ ...command, request: { ...command.request, sessionId: 'other' } }, signal)).rejects.toThrow('Session mismatch')
    await expect(executor.execute({ ...command, control: undefined } as never, signal)).rejects.toThrow()
    await expect(executor.execute({ ...command, control: { ...proof, epoch: proof.epoch + 1 } }, signal)).rejects.toThrow()
    expect(invoke).toHaveBeenCalledTimes(count)
  })
  it('writes credentials once and never returns provider secrets or exception messages', async () => {
    const invoke = vi.fn().mockResolvedValue({ value: 'synthetic-secret' })
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }))
    const command = { operation: 'credentials.apply' as const, command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      request: { method: 'set' as const, args: { ref: 'TEST_API_KEY', value: 'synthetic-secret' } } }
    const signal = new AbortController().signal
    await expect(executor.execute(command, signal)).resolves.toEqual({ ok: true })
    expect(invoke).toHaveBeenCalledExactlyOnceWith({ namespace: 'credentials', method: 'set', args: command.request.args, signal })
    invoke.mockRejectedValueOnce({ isDSHRemoteError: true, code: 'credential/rejected', message: 'synthetic-secret', details: { value: 'synthetic-secret' } })
    const result = await executor.execute(command, signal)
    expect(result).toMatchObject({ ok: false, error: { code: 'credential/rejected', details: { ref: 'TEST_API_KEY' } } })
    expect(JSON.stringify(result)).not.toContain('synthetic-secret')
    for (const error of [null, new Error('unavailable'), { isDSHRemoteError: false }, { isDSHRemoteError: true, code: 'gateway/internal' }]) {
      invoke.mockRejectedValueOnce(error)
      await expect(executor.execute(command, signal)).rejects.toBe(error)
    }
  })

  it('preserves settings revisions and bounded business failures without exposing secret diagnostics', async () => {
    const invoke = vi.fn().mockResolvedValue({ ns: 'general', revision: 2, value: { locale: 'zh' } })
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }))
    const command = { operation: 'settings.apply' as const, command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      request: { method: 'update' as const, args: { ns: 'general', patch: { locale: 'zh' }, expectedRevision: 1 } } }
    const signal = new AbortController().signal
    await expect(executor.execute(command, signal)).resolves.toEqual({ ok: true, value: { ns: 'general', revision: 2, value: { locale: 'zh' } } })
    expect(invoke).toHaveBeenCalledWith({ namespace: 'settings', method: 'update', args: command.request.args, signal })
    for (const code of ['settings/conflict', 'settings/rejected']) {
      invoke.mockRejectedValueOnce({ isDSHRemoteError: true, code, message: 'private-diagnostic', details: { expected: 1, actual: 2, private: 'secret' } })
      const result = await executor.execute(command, signal)
      expect(result).toMatchObject({ ok: false, error: { code, details: { ns: 'general' } } })
      expect(JSON.stringify(result)).not.toContain('private-diagnostic')
    }
    for (const error of [null, new Error('transport down'), { isDSHRemoteError: false, code: 'settings/conflict' },
      { isDSHRemoteError: true, code: 'gateway/internal' },
      ...[null, {}, { expected: '1', actual: 2 }, { expected: 1.5, actual: 2 }, { expected: 1, actual: '2' }, { expected: 1, actual: 2.5 }]
        .map(details => ({ isDSHRemoteError: true, code: 'settings/conflict', details }))]) {
      invoke.mockRejectedValueOnce(error)
      await expect(executor.execute(command, signal)).rejects.toBe(error)
    }
  })

  it('keeps model and Agent selection behind the addressed Session control claim', async () => {
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'session-1')
    const invoke = vi.fn().mockResolvedValueOnce({ selected: { provider: 'p', model: 'm', reasoningEffort: 'high' } })
      .mockResolvedValueOnce('default')
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }), undefined, control)
    const signal = new AbortController().signal
    const base = { command_id: '123e4567-e89b-42d3-a456-426614174000' as never, session_id: 'session-1', control: proof }
    await expect(executor.execute({ ...base, operation: 'session.select_model', provider: 'p', model: 'm', reasoning_effort: 'high' }, signal))
      .resolves.toEqual({ selected: { provider: 'p', model: 'm', reasoningEffort: 'high' } })
    await expect(executor.execute({ ...base, operation: 'session.select_agent', agent_preset: 'default' }, signal))
      .resolves.toEqual({ agentPreset: 'default' })
    expect(invoke.mock.calls).toEqual([
      [{ namespace: 'session', method: 'selectModel', args: { request: { sessionId: 'session-1', provider: 'p', model: 'm', reasoningEffort: 'high' } }, signal }],
      [{ namespace: 'agentPresets', method: 'select', args: { agent: 'session-1', agentPreset: 'default' }, signal }],
    ])
    await expect(executor.execute({ ...base, operation: 'session.select_model', provider: 'p', model: 'm',
      session_id: 'other-session' }, signal)).rejects.toThrow()
    control.release('session-1', { kind: 'remote', id: proof.controller_id, generation: proof.generation, epoch: proof.epoch })
    await expect(executor.execute({ ...base, operation: 'session.select_agent', agent_preset: 'default' }, signal)).rejects.toThrow()
    expect(invoke).toHaveBeenCalledTimes(2)
    const nextProof = remoteProof(control, 'session-1')
    invoke.mockResolvedValueOnce({ selected: { provider: 'p', model: 'm' } })
    await executor.execute({ ...base, control: nextProof, operation: 'session.select_model', provider: 'p', model: 'm' }, signal)
    expect(invoke).toHaveBeenLastCalledWith({ namespace: 'session', method: 'selectModel',
      args: { request: { sessionId: 'session-1', provider: 'p', model: 'm' } }, signal })
    invoke.mockResolvedValueOnce({ accepted: true })
    await expect(executor.execute({ ...base, control: nextProof, operation: 'session.select_agent', agent_preset: 'default' }, signal))
      .rejects.toThrow('invalid preset result')
  })

  it('answers control operations from the selected Profile authority', async () => {
    const gateway = gatewayFixture({ invoke: vi.fn() })
    const control = new DesktopSessionControl(() => 1_000, 5_000)
    const executor = new DesktopRemoteSessionExecutor(gateway, undefined, control)
    const signal = new AbortController().signal
    const command_id = '123e4567-e89b-42d3-a456-426614174000' as never
    const controller_id = '123e4567-e89b-42d3-a456-426614174001'
    const state = await executor.execute({ operation: 'control.acquire', command_id,
      session_id: 'session-1', controller_id, takeover: false }, signal) as
      { claim: { generation: string; epoch: number } }
    expect(state.claim.epoch).toBe(1)
    expect(await executor.execute({ operation: 'control.status', command_id,
      session_id: 'session-1', controller_id }, signal)).toMatchObject({ outcome: 'controlled' })
    expect(await executor.execute({ operation: 'control.renew', command_id,
      session_id: 'session-1', controller_id, generation: state.claim.generation,
      epoch: state.claim.epoch }, signal)).toMatchObject({ outcome: 'controlled' })
    expect(await executor.execute({ operation: 'control.release', command_id,
      session_id: 'session-1', controller_id, generation: state.claim.generation,
      epoch: state.claim.epoch }, signal)).toEqual({ released: true })
    expect(control.status('session-1', { kind: 'remote', id: controller_id }).outcome).toBe('uncontrolled')
  })

  it('reuses the caller session identity when selecting its workspace', async () => {
    const invoke = vi.fn().mockResolvedValue({ sessionId: 'session-existing' })
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }))
    const signal = new AbortController().signal
    await executor.execute({ operation: 'session.create', command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      workspace_id: 'workspace-1', session_id: 'session-existing' }, signal)
    expect(invoke).toHaveBeenCalledWith({ namespace: 'session', method: 'create',
      args: { request: { workspaceId: 'workspace-1', sessionId: 'session-existing', exactAdopt: true } }, signal })
  })

  it('returns the actual native writer refusal without fabricating other failures', async () => {
    const refusal = Object.assign(new Error('writer held'), { isDSHRemoteError: true, code: 'session/writer-held' })
    const invoke = vi.fn().mockRejectedValueOnce(refusal).mockRejectedValueOnce(new Error('unexpected'))
      .mockRejectedValueOnce(refusal)
      .mockRejectedValueOnce('non-object failure')
      .mockRejectedValueOnce(Object.assign(new Error('different native failure'), { isDSHRemoteError: true, code: 'gateway/internal' }))
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }))
    const command = { operation: 'session.create' as const, command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      workspace_id: 'workspace-1', session_id: 'session-existing' }
    const signal = new AbortController().signal
    await expect(executor.execute(command, signal)).resolves.toEqual({ sessionCreateFailure: 'session/writer-held' })
    await expect(executor.execute(command, signal)).rejects.toThrow('unexpected')
    await expect(executor.execute({ operation: 'session.create', command_id: command.command_id }, signal)).rejects.toBe(refusal)
    await expect(executor.execute(command, signal)).rejects.toBe('non-object failure')
    await expect(executor.execute(command, signal)).rejects.toThrow('different native failure')
  })

  it('reports an uncontrolled Session and fences an observed takeover epoch', async () => {
    const control = new DesktopSessionControl()
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke: vi.fn() }), undefined, control)
    const signal = new AbortController().signal
    const command_id = '123e4567-e89b-42d3-a456-426614174000' as never
    const controller_id = '123e4567-e89b-42d3-a456-426614174001'
    expect(await executor.execute({ operation: 'control.status', command_id,
      session_id: 'session-1', controller_id }, signal)).toEqual({
      outcome: 'uncontrolled', generation: control.generation, epoch: 0,
    })
    const local = control.admitBrowserWrite('session-1')
    const observed = control.status('session-1', { kind: 'remote', id: controller_id })
    if (!('claim' in observed)) throw new Error('missing local claim')
    expect(await executor.execute({ operation: 'control.acquire', command_id,
      session_id: 'session-1', controller_id, takeover: true,
      expected_epoch: observed.claim.epoch }, signal)).toMatchObject({ outcome: 'held_elsewhere' })
    local()
    expect(await executor.execute({ operation: 'control.acquire', command_id,
      session_id: 'session-1', controller_id, takeover: true,
      expected_epoch: observed.claim.epoch }, signal)).toMatchObject({ outcome: 'controlled' })
  })

  it('admits a remote event response only through the selected Profile approval owner', async () => {
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'session-1')
    const gateway = gatewayFixture({ invoke: vi.fn() })
    const command = { operation: 'remote.event.respond' as const,
      command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      session_id: 'session-1', control: proof, client_id: 'client-1', event_id: 'event-1',
      outcome: 'next' as const }
    const signal = new AbortController().signal
    await expect(new DesktopRemoteSessionExecutor(gateway, undefined, control)
      .execute(command, signal)).rejects.toThrow('approval events unavailable')
    const approvals = new DesktopRemoteApprovalEvents()
    const respond = vi.spyOn(approvals, 'respond').mockImplementation(() => {})
    await expect(new DesktopRemoteSessionExecutor(gateway, approvals, control)
      .execute(command, signal)).resolves.toEqual({ accepted: true })
    expect(respond).toHaveBeenCalledWith(gateway, command)
  })
  it('creates a remote Session in the requested Host workspace', async () => {
    const invoke = vi.fn(async () => ({ sessionId: 'session-2' }))
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }))
    const signal = new AbortController().signal
    await expect(executor.execute({ operation: 'session.create',
      command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      workspace_id: 'workspace-1' }, signal)).resolves.toEqual({ sessionId: 'session-2' })
    expect(invoke).toHaveBeenCalledWith({ namespace: 'session', method: 'create',
      args: { request: { workspaceId: 'workspace-1' } }, signal })
  })

  it('uses the Session list gateway parameter name', async () => {
    const invoke = vi.fn(async () => ({ items: [] }))
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }))
    const signal = new AbortController().signal
    await expect(executor.execute({
      operation: 'session.list', command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
    }, signal)).resolves.toEqual({ items: [] })
    expect(invoke).toHaveBeenCalledWith({
      namespace: 'session', method: 'list', args: { _request: {} }, signal,
    })
  })

  it('maps closed commands onto the existing Session Remote service', async () => {
    const invoke = vi.fn(async () => ({ accepted: true }))
    const gateway = gatewayFixture({ invoke })
    const control = new DesktopSessionControl()
    const executor = new DesktopRemoteSessionExecutor(gateway, undefined, control)
    const proof = remoteProof(control, 'session-1')
    const signal = new AbortController().signal
    await expect(executor.execute({ operation: 'session.prompt',
      command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      session_id: 'session-1', mode: 'queue', content: [{ type: 'text', text: 'unclaimed' }],
    } as never, signal)).rejects.toThrow('claim required')
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute({
      operation: 'session.prompt', command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      session_id: 'session-1', control: proof, mode: 'queue', content: [{ type: 'text', text: 'hello' }],
      client_time_zone: 'Asia/Shanghai',
    }, signal)).resolves.toEqual({ accepted: true })
    expect(invoke).toHaveBeenCalledWith({
      namespace: 'session', method: 'prompt', signal,
      args: { request: {
        requestId: '123e4567-e89b-42d3-a456-426614174000', sessionId: 'session-1', mode: 'queue',
        content: [{ type: 'text', text: 'hello' }], clientTimeZone: 'Asia/Shanghai',
      } },
    })
  })

  it('does not acknowledge takeover while a remote write is still settling', async () => {
    const pending = Promise.withResolvers<{ accepted: true }>()
    const invoke = vi.fn(() => pending.promise)
    const control = new DesktopSessionControl()
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }),
      undefined, control)
    const proof = remoteProof(control, 'session-1')
    const writing = executor.execute({ operation: 'session.cancel',
      command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      session_id: 'session-1', control: proof }, new AbortController().signal)
    await vi.waitFor(() => { expect(invoke).toHaveBeenCalledOnce() })
    const local = { kind: 'local' as const, id: 'desktop-browser' }
    expect(control.acquire('session-1', local,
      { takeover: true, expectedEpoch: proof.epoch }).outcome).toBe('held_elsewhere')
    pending.resolve({ accepted: true })
    await expect(writing).resolves.toEqual({ accepted: true })
    expect(control.acquire('session-1', local,
      { takeover: true, expectedEpoch: proof.epoch }).outcome).toBe('controlled')
    await expect(executor.execute({ operation: 'session.cancel',
      command_id: '123e4567-e89b-42d3-a456-426614174003' as never,
      session_id: 'session-1', control: proof }, new AbortController().signal))
      .rejects.toThrow('control lost')
    expect(invoke).toHaveBeenCalledOnce()
  })

  it('returns the bounded opening history snapshot and closes the follow stream', async () => {
    const returned = vi.fn(async () => ({ done: true, value: undefined }))
    const iterator = {
      next: vi.fn(async () => ({ done: false, value: { type: 'snapshot', records: [{ type: 'event', event: {
        type: 'user/message', seq: 0, time: 1, data: {}, surfaceOp: 'append',
      } }] } })),
      return: returned,
    }
    const gateway = gatewayFixture({ stream: vi.fn(async () => ({ [Symbol.asyncIterator]: () => iterator })) })
    const executor = new DesktopRemoteSessionExecutor(gateway)
    await expect(executor.execute({
      operation: 'session.history', command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      session_id: 'session-1', max_events: 100,
    }, new AbortController().signal)).resolves.toMatchObject({ events: [{ type: 'event' }] })
    expect(returned).toHaveBeenCalledOnce()
  })

  it('keeps recent history within the Host control frame limit', async () => {
    const older = { type: 'event', event: { type: 'user/message', seq: 1, time: 1,
      data: { content: [{ type: 'text', text: 'x'.repeat(70_000) }] } } }
    const recent = { type: 'event', event: { type: 'assistant/message', seq: 2, time: 2,
      data: { message: { content: [{ type: 'text', text: 'recent reply' }] } } } }
    const gateway = gatewayFixture({ stream: vi.fn(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'snapshot', records: [older, recent] }
      },
    })) })
    const executor = new DesktopRemoteSessionExecutor(gateway)
    const result = await executor.execute({
      operation: 'session.history', command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      session_id: 'session-1', max_events: 100,
    }, new AbortController().signal)
    expect((result as { events: typeof recent[] }).events.map(item => item.event.seq)).toEqual([2])
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(HOST_CONTROL_MAX_FRAME_BYTES)
  })

  it('projects display events and omits deep internal records before Host encoding', async () => {
    const internal = { type: 'event', event: { type: 'request/header', seq: 1, time: 1,
      data: { nested: { a: { b: { c: { d: { e: { f: { g: 'private' } } } } } } } } } }
    const assistant = { type: 'event', event: { type: 'assistant/message', seq: 2, time: 2,
      data: { message: { content: [{ type: 'text', text: 'visible reply' }],
        privateMetadata: { nested: { a: { b: { c: { d: 'private' } } } } } } } } }
    const gateway = gatewayFixture({ stream: vi.fn(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'snapshot', records: [internal, assistant] }
      },
    })) })
    const executor = new DesktopRemoteSessionExecutor(gateway)
    const result = await executor.execute({
      operation: 'session.history', command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      session_id: 'session-1', max_events: 100,
    }, new AbortController().signal)
    expect((result as { events: unknown[] }).events).toEqual([{ type: 'event', event: {
      type: 'assistant/message', seq: 2, time: 2,
      data: { message: { content: [{ text: 'visible reply' }] } },
    } }])
    expect(() => encodeHostControlFrame({
      version: 1, type: 'result', request_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      method: 'profile.remote_session', result: { value: result },
    })).not.toThrow()
  })

  it('requires the private bearer token even when a browser cookie is present', async () => {
    const token = 'A'.repeat(43)
    const execute = vi.fn(async () => ({ items: [] }))
    const server = createServer((req, res) => {
      void handleDesktopRemoteSessionRequest(req, res, token, execute)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    try {
      await expect(fetch(origin, { method: 'POST', headers: { cookie: 'dsh-auth=fake' }, body: '{}' })
        .then(response => response.status)).resolves.toBe(403)
      const response = await fetch(origin, {
        method: 'POST', headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ operation: 'session.list', command_id: '123e4567-e89b-42d3-a456-426614174000' }),
      })
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({ value: { items: [] } })
      expect(execute).toHaveBeenCalledOnce()
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => {
        if (error) reject(error)
        else resolve()
      }))
    }
  })

  it('returns a distinct status when a stale remote proof loses control', async () => {
    const token = 'A'.repeat(43)
    const control = new DesktopSessionControl()
    const proof = remoteProof(control, 'session-1')
    const observed = control.browserStatus('session-1')
    if (!('claim' in observed)) throw new Error('missing remote claim')
    expect(control.takeoverBrowser('session-1', observed.claim.epoch).outcome).toBe('controlled')
    const invoke = vi.fn()
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }),
      undefined, control)
    const server = createServer((req, res) => {
      void handleDesktopRemoteSessionRequest(req, res, token,
        (command, signal) => executor.execute(command, signal))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
      const response = await fetch(origin, { method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ operation: 'session.cancel',
          command_id: '123e4567-e89b-42d3-a456-426614174000',
          session_id: 'session-1', control: proof }) })
      expect(response.status).toBe(409)
      expect(invoke).not.toHaveBeenCalled()
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => {
        if (error) reject(error)
        else resolve()
      }))
    }
  })

  it('returns capacity status without creating another remote Session claim', async () => {
    const token = 'A'.repeat(43)
    const control = new DesktopSessionControl(() => 1_000, 30_000, 1)
    remoteProof(control, 'session-1')
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke: vi.fn() }),
      undefined, control)
    const server = createServer((req, res) => {
      void handleDesktopRemoteSessionRequest(req, res, token,
        (command, signal) => executor.execute(command, signal))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
      const response = await fetch(origin, { method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ operation: 'control.acquire',
          command_id: '123e4567-e89b-42d3-a456-426614174000',
          session_id: 'session-2', controller_id: '123e4567-e89b-42d3-a456-426614174002', takeover: false }) })
      expect(response.status).toBe(429)
      expect(control.status('session-2', { kind: 'remote', id: '123e4567-e89b-42d3-a456-426614174002' }))
        .toMatchObject({ outcome: 'uncontrolled' })
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => {
        if (error) reject(error)
        else resolve()
      }))
    }
  })

  it('returns an uncacheable validation error for malformed private Session input', async () => {
    const token = 'A'.repeat(43)
    const execute = vi.fn(async () => ({ accepted: true }))
    const server = createServer((req, res) => {
      void handleDesktopRemoteSessionRequest(req, res, token, execute)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
      const response = await fetch(origin, { method: 'POST',
        headers: { authorization: `Bearer ${token}` }, body: '{invalid' })
      expect(response.status).toBe(422)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(execute).not.toHaveBeenCalled()
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => {
        if (error) reject(error)
        else resolve()
      }))
    }
  })

  it('binds an approval response to its projected operation digest', async () => {
    async function* events() {
      yield { type: 'ready', clientId: 'client-1', host: { home: '/hidden' } }
      yield { type: 'waterfall', event: 'approval/request', eventId: 'event-1', agentId: 'session-1',
        request: { toolName: 'bash', reason: 'run command' } }
    }
    const respondRemoteEvent = vi.fn()
    const gateway = gatewayFixture({
      wireStream: { open: vi.fn(async () => events()) }, respondRemoteEvent,
    })
    const control = new DesktopSessionControl()
    const executor = new DesktopRemoteSessionExecutor(gateway, undefined, control)
    const proof = remoteProof(control, 'session-1')
    const commandId = '123e4567-e89b-42d3-a456-426614174000' as never
    const value = await executor.execute({ operation: 'approval.poll', command_id: commandId, wait_ms: 100 },
      new AbortController().signal) as Record<string, unknown>
    const frame = (value.frames as Array<Record<string, unknown>>)[0]!
    const payload = frame.payload as Record<string, unknown>
    expect(payload).toMatchObject({
      type: 'approval/requested', sessionId: 'session-1', toolName: 'bash', reason: 'run command',
    })
    await expect(executor.execute({
      operation: 'approval.respond', command_id: commandId, session_id: 'session-1', control: proof,
      approval_id: payload.approvalId as string, outcome: 'allowed-once',
    }, new AbortController().signal)).rejects.toThrow('digest required')
    await expect(executor.execute({
      operation: 'approval.respond', command_id: commandId, session_id: 'session-1', control: proof,
      approval_id: payload.approvalId as string, outcome: 'allowed-once',
      operation_digest: payload.operationDigest as never,
    }, new AbortController().signal)).resolves.toEqual({ accepted: true })
    expect(respondRemoteEvent).toHaveBeenCalledWith({
      clientId: 'client-1', eventId: 'event-1', outcome: { kind: 'result', value: 'allowed-once' },
    })
  })
})


describe('REQ-20260930-0015 remote directory confirmation', () => {
  const command_id = '123e4567-e89b-42d3-a456-426614174000' as never
  const client_id = '123e4567-e89b-42d3-a456-426614174001'
  it('registers only a directory confirmed on this Host for the paired client, once', async () => {
    const invoke = vi.fn().mockResolvedValueOnce('/tmp/confirmed-folder')
      .mockResolvedValue({ workspace: { workspaceId: 'workspace-new' }, created: true })
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }))
    const signal = new AbortController().signal
    const picked = await executor.execute({ operation: 'directory.pick', command_id, client_id }, signal)
    expect((picked as { path: string }).path).toBe('/tmp/confirmed-folder')
    expect(typeof (picked as { grantId: string }).grantId).toBe('string')
    expect((picked as { grantId: string }).grantId.length).toBeGreaterThan(0)
    const command = { operation: 'workspace.create' as const, command_id, client_id,
      path: '/tmp/confirmed-folder', grant_id: (picked as { grantId: string }).grantId }
    await expect(executor.execute({ ...command, path: '/tmp/forged' }, signal)).rejects.toThrow()
    await expect(executor.execute({ ...command, client_id: '123e4567-e89b-42d3-a456-426614174002' }, signal)).rejects.toThrow()
    await expect(executor.execute(command, signal)).resolves.toMatchObject({ created: true })
    await expect(executor.execute(command, signal)).rejects.toThrow()
    expect(invoke).toHaveBeenCalledWith({ namespace: 'directoryPicker', method: 'pick', args: {}, signal })
    expect(invoke).toHaveBeenLastCalledWith({ namespace: 'workspace', method: 'create',
      args: { request: { path: '/tmp/confirmed-folder' } }, signal })
    expect(invoke).toHaveBeenCalledTimes(2)
  })
  it('refuses a concurrent chooser and releases the busy state after settlement', async () => {
    let settle!: (path: string) => void
    const invoke = vi.fn().mockImplementationOnce(() => new Promise<string>((resolve) => { settle = resolve }))
      .mockResolvedValue(null)
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }))
    const signal = new AbortController().signal
    const pending = executor.execute({ operation: 'directory.pick', command_id, client_id }, signal)
    await expect(executor.execute({ operation: 'directory.pick', command_id, client_id }, signal))
      .rejects.toThrow('directory picker busy')
    expect(invoke).toHaveBeenCalledOnce()
    settle('/tmp/confirmed')
    await pending
    await expect(executor.execute({ operation: 'directory.pick', command_id, client_id }, signal))
      .resolves.toEqual({ path: null })
  })
  it.each([0, '', 'x'.repeat(4097), 'bad\0path'])('rejects invalid native chooser output %#', async (path) => {
    const invoke = vi.fn().mockResolvedValueOnce(path).mockResolvedValueOnce(null)
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }))
    const signal = new AbortController().signal
    await expect(executor.execute({ operation: 'directory.pick', command_id, client_id }, signal))
      .rejects.toThrow('directory picker invalid path')
    await expect(executor.execute({ operation: 'directory.pick', command_id, client_id }, signal))
      .resolves.toEqual({ path: null })
  })
  it('bounds outstanding confirmations and reclaims expired confirmations for other clients', async () => {
    const invoke = vi.fn().mockResolvedValue('/tmp/confirmed')
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }))
    const signal = new AbortController().signal
    const first = await executor.execute({ operation: 'directory.pick', command_id, client_id }, signal) as { grantId: string }
    for (let i = 1; i < 32; i++) {
      await executor.execute({ operation: 'directory.pick', command_id, client_id: randomUUID() }, signal)
    }
    await expect(executor.execute({ operation: 'directory.pick', command_id, client_id: randomUUID() }, signal))
      .rejects.toThrow('directory confirmations full')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001)
    try {
      const otherClient = randomUUID()
      const next = await executor.execute({ operation: 'directory.pick', command_id, client_id: otherClient }, signal) as { grantId: string }
      await expect(executor.execute({ operation: 'workspace.create', command_id, client_id,
        path: '/tmp/confirmed', grant_id: first.grantId }, signal)).rejects.toThrow('confirmation required')
      await executor.execute({ operation: 'workspace.create', command_id, client_id: otherClient,
        path: '/tmp/confirmed', grant_id: next.grantId }, signal)
      expect(invoke).toHaveBeenLastCalledWith({ namespace: 'workspace', method: 'create',
        args: { request: { path: '/tmp/confirmed' } }, signal })
    } finally { clock.mockRestore() }
  })
  it('expires confirmations and isolates them between Profile workers', async () => {
    const invoke = vi.fn().mockResolvedValue('/tmp/confirmed')
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }))
    const signal = new AbortController().signal
    const picked = await executor.execute({ operation: 'directory.pick', command_id, client_id }, signal) as { grantId: string }
    const command = { operation: 'workspace.create' as const, command_id, client_id, path: '/tmp/confirmed', grant_id: picked.grantId }
    const other = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }))
    await expect(other.execute(command, signal)).rejects.toThrow('confirmation required')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001)
    try { await expect(executor.execute(command, signal)).rejects.toThrow('confirmation required') } finally { clock.mockRestore() }
    expect(invoke).toHaveBeenCalledOnce()
  })
  it('withdraws a previous confirmation when the client opens another chooser and cancels', async () => {
    const invoke = vi.fn().mockResolvedValueOnce('/tmp/confirmed').mockResolvedValueOnce(null)
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }))
    const signal = new AbortController().signal
    const picked = await executor.execute({ operation: 'directory.pick', command_id, client_id }, signal) as { grantId: string }
    await executor.execute({ operation: 'directory.pick', command_id, client_id }, signal)
    await expect(executor.execute({ operation: 'workspace.create', command_id, client_id,
      path: '/tmp/confirmed', grant_id: picked.grantId }, signal)).rejects.toThrow('confirmation required')
    expect(invoke).toHaveBeenCalledTimes(2)
  })
  it('returns cancellation without granting a path and rejects a late chooser settlement after abort', async () => {
    const controller = new AbortController()
    const invoke = vi.fn().mockResolvedValueOnce(null).mockImplementationOnce(async () => {
      controller.abort(); return '/tmp/late'
    })
    const executor = new DesktopRemoteSessionExecutor(gatewayFixture({ invoke }))
    await expect(executor.execute({ operation: 'directory.pick', command_id, client_id }, controller.signal))
      .resolves.toEqual({ path: null })
    await expect(executor.execute({ operation: 'directory.pick', command_id, client_id }, controller.signal)).rejects.toThrow()
  })
})
