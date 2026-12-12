import { randomUUID } from 'node:crypto'
import { expect, vi } from 'vitest'

type Post = (command: object, authorization?: string, signal?: AbortSignal) => Promise<Response>
type Control = { controller_id: string; generation: string; epoch: number }
type BotSession = { botId: string; sessionId: string }

type BotWriteCase = {
  operation: string
  method: string
  request: object
  input: object
  result: object
  scope?: 'room' | 'receipt'
  owner?: boolean
  companions?: readonly string[]
}

const roomId = 'session-11111111-1111-4111-8111-111111111111'

function botWriteCases(chat: BotSession): BotWriteCase[] {
  const { botId, sessionId } = chat
  const revision = { expectedRevision: 7 }
  const requestId = randomUUID()
  const ownerBotId = botId
  const owner = { ownerBotId, sessionId }
  const job = { ...owner, requestId }
  const roomSend = { roomId, submissionId: randomUUID(), text: 'Plan' }
  const roomReceipt = { roomId, submissionId: roomSend.submissionId, state: 'accepted' }
  const roomCreate = { ...revision, members: [botId, 'design'], name: 'Planning',
    notice: 'Review', replyMode: 'admin', adminBotId: botId }
  const roomDetails = { roomId, revision: 8, displayName: 'Planning', notice: 'Review',
    replyMode: 'admin', relayLimit: null, permissionPreset: null, permissionChoices: null,
    adminBotId: botId, members: [{ botId, displayName: 'Main' }, { botId: 'design', displayName: 'Design' }] }
  const roomUpdate = { roomId, ...revision, change: { kind: 'notice', value: 'Review' } }
  const roomDelete = { roomId, ...revision }
  const profileEdit = { botId, ...revision, change: { kind: 'pinned', value: true } }
  const profile = { botId, revision: 8, name: 'Main', role: '', instructions: '', color: null,
    avatarShape: null, hasAvatarImage: false, model: null, appliedModel: null, effort: null,
    workDir: null, isMain: true, isPrimary: true, pinned: true, hidden: false, capabilityChoices: [] }
  const duplicate = { sourceBotId: botId, copyRequestId: requestId }
  const duplicateResult = { ...duplicate, state: 'created', botId: 'copy', revision: 8 }
  const create = { ownerBotId, createRequestId: requestId }
  const bot = { name: 'Research', color: null, avatarShape: null, avatarImage: null, model: null, effort: null, brief: '' }
  const createResult = { ...create, state: 'created', botId: 'research', revision: 8 }
  const schedule = { targetKind: 'bot', targetId: botId, title: 'Briefing', prompt: 'Report progress',
    when: { kind: 'daily', time: '09:00', timeZone: 'UTC' } }
  const task = { taskId: 'task-1', taskSessionId: 'task-session' }
  const scheduled = { requestId, operation: 'create', state: 'created',
    taskId: task.taskId, sessionId: task.taskSessionId }
  const deleted = { ...scheduled, operation: 'delete', state: 'deleted' }
  const update = { requestId, target: 'bot' }
  const version = '0.2.25'
  const updated = { ...update, version, state: 'pending' }
  const memory = { ownerBotId, requestId, targetKind: 'bot', targetId: botId }
  const question = { text: 'What did we decide?' }
  const forget = { scope: 'own', topic: null, text: 'Old plan' }
  const memoryResult = { requestId, operation: 'ask', targetKind: memory.targetKind,
    targetId: botId, state: 'applied', reply: 'Review', truncated: false, changes: [] }
  const mirror = { kind: 'start', roomId, requestId, endpoint: 'https://slark.test', ticket: 't'.repeat(43) }
  const general = { ...revision, change: { kind: 'width', value: 50 } }
  const connector = { kind: 'disconnect', id: 'github', token: null }
  const secret = { kind: 'delete', name: 'FIXTURE_KEY', value: null, purpose: null, scope: null }
  const capability = { kind: 'delete', ...revision, name: 'research', item: null }
  const attachment = { ...chat, submissionId: randomUUID(), receiptId: randomUUID(),
    kind: 'file', attachmentId: 'sha256:' + 'a'.repeat(64) }
  const attachmentReceipt = { ...chat, submissionId: attachment.submissionId, state: 'accepted' }

  return [
    { operation: 'bot.room.send', method: 'sendLocalBotRoom', scope: 'room',
      request: roomSend, input: roomSend, result: roomReceipt },
    { operation: 'bot.room.receipt', method: 'readLocalBotRoomReceipt', scope: 'receipt',
      request: roomSend, input: roomSend, result: roomReceipt },
    { operation: 'bot.room.update', method: 'updateLocalBotRoom', scope: 'room',
      request: roomUpdate, input: roomUpdate, result: { roomId, revision: 8, state: 'applied', details: roomDetails } },
    { operation: 'bot.room.create', method: 'createLocalBotRoom', owner: true,
      request: { ...owner, ...roomCreate }, input: roomCreate, result: { state: 'created', revision: 8, details: roomDetails } },
    { operation: 'bot.room.delete', method: 'deleteLocalBotRoom', scope: 'room',
      request: roomDelete, input: roomDelete, result: { roomId, state: 'deleted', revision: 8 } },
    { operation: 'bot.settings.update', method: 'updateLocalBotSettings', owner: true,
      request: { ...profileEdit, sessionId }, input: profileEdit,
      result: { botId, state: 'applied', revision: 8, settings: profile } },
    { operation: 'bot.delete', method: 'deleteLocalBot', owner: true, request: { ...chat, ...revision },
      input: { botId, ...revision }, result: { botId, state: 'deleted', revision: 8 } },
    { operation: 'bot.duplicate', method: 'duplicateLocalBot', owner: true, companions: ['readLocalBotDuplicate'],
      request: { ...duplicate, sessionId, ...revision, mode: 'create' }, input: { ...duplicate, ...revision }, result: duplicateResult },
    { operation: 'bot.duplicate', method: 'readLocalBotDuplicate', owner: true, companions: ['duplicateLocalBot'],
      request: { ...duplicate, sessionId, ...revision, mode: 'status' }, input: duplicate, result: duplicateResult },
    { operation: 'bot.create', method: 'createLocalBot', owner: true, companions: ['readLocalBotCreate'],
      request: { ...create, sessionId, ...revision, bot, mode: 'create' }, input: { ...create, ...revision, bot }, result: createResult },
    { operation: 'bot.create', method: 'readLocalBotCreate', owner: true, companions: ['createLocalBot'],
      request: { ...create, sessionId, ...revision, bot, mode: 'status' }, input: create, result: createResult },
    { operation: 'bot.schedule.mutate', method: 'createLocalBotSchedule', owner: true,
      companions: ['deleteLocalBotSchedule', 'readLocalBotScheduleResult'],
      request: { ...job, ...schedule, mode: 'create' }, input: { ownerBotId, requestId, ...schedule }, result: scheduled },
    { operation: 'bot.schedule.mutate', method: 'deleteLocalBotSchedule', owner: true,
      companions: ['createLocalBotSchedule', 'readLocalBotScheduleResult'],
      request: { ...job, ...task, mode: 'delete' },
      input: { ownerBotId, requestId, sessionId: task.taskSessionId, id: task.taskId }, result: deleted },
    { operation: 'bot.schedule.mutate', method: 'readLocalBotScheduleResult', owner: true,
      companions: ['createLocalBotSchedule', 'deleteLocalBotSchedule'],
      request: { ...job, mode: 'status' }, input: { ownerBotId, requestId }, result: scheduled },
    { operation: 'bot.update.mutate', method: 'startLocalBotUpdate', owner: true, companions: ['readLocalBotUpdateResult'],
      request: { ...job, target: update.target, version, mode: 'start' }, input: { ...update, version }, result: updated },
    { operation: 'bot.update.mutate', method: 'readLocalBotUpdateResult', owner: true, companions: ['startLocalBotUpdate'],
      request: { ...job, target: update.target, mode: 'status' }, input: update, result: updated },
    { operation: 'bot.memory.mutate', method: 'askLocalBotMemory', owner: true,
      companions: ['forgetLocalBotMemory', 'readLocalBotMemoryMutationResult'],
      request: { ...memory, sessionId, ...question, mode: 'ask' }, input: { ...memory, ...question }, result: memoryResult },
    { operation: 'bot.memory.mutate', method: 'forgetLocalBotMemory', owner: true,
      companions: ['askLocalBotMemory', 'readLocalBotMemoryMutationResult'],
      request: { ...memory, sessionId, ...forget, mode: 'forget' }, input: { ...memory, ...forget },
      result: { ...memoryResult, operation: 'forget', reply: null } },
    { operation: 'bot.memory.mutate', method: 'readLocalBotMemoryMutationResult', owner: true,
      companions: ['askLocalBotMemory', 'forgetLocalBotMemory'],
      request: { ...memory, sessionId, mode: 'status' }, input: memory, result: memoryResult },
    { operation: 'bot.channel-mirror.mutate', method: 'mutateLocalBotChannelMirror', scope: 'room',
      request: mirror, input: mirror, result: { kind: 'start', roomId, requestId,
        state: 'awaiting_confirmation', confirmationCode: randomUUID() + '.' + randomUUID() } },
    { operation: 'bot.general.update', method: 'updateLocalBotGeneralSettings', owner: true,
      request: { ...chat, ...general }, input: general, result: { state: 'applied', settings: {
        revision: 8, theme: 'paper', accent: null, motion: 'normal', width: 50, teamWorkspace: '/team' } } },
    { operation: 'bot.connectors.mutate', method: 'mutateLocalBotConnectors', owner: true,
      request: { ...chat, ...connector }, input: connector, result: { connectors: [] } },
    { operation: 'bot.feedback.clear', method: 'clearLocalBotFeedback', owner: true, request: chat,
      input: {}, result: { total: 0, entries: [], markdown: 'No errors', markdownTruncated: false,
        issuesUrl: 'https://github.com/Fei2411/DeepSeek-Bot/issues/new' } },
    { operation: 'bot.secrets.mutate', method: 'mutateLocalBotSecrets', owner: true,
      request: { ...chat, ...secret }, input: secret, result: { entries: [], nextCursor: null } },
    { operation: 'bot.capability-library.mutate', method: 'mutateLocalBotCapabilities', owner: true,
      request: { ...chat, ...capability }, input: capability, result: { revision: 8, entries: [], nextCursor: null } },
    { operation: 'bot.attachment.send', method: 'sendLocalBotAttachment',
      request: attachment, input: attachment, result: attachmentReceipt },
    { operation: 'bot.attachment.receipt', method: 'readLocalBotAttachmentReceipt', scope: 'receipt',
      request: attachment, input: attachment, result: attachmentReceipt },
  ]
}

export async function expectDesktopBotWrites(post: Post, service: object, chat: BotSession,
  chatControl: Control): Promise<void> {
  const acquired = await post({ operation: 'control.acquire', command_id: randomUUID(),
    session_id: roomId, controller_id: chatControl.controller_id, takeover: false })
  expect(acquired.status).toBe(200)
  const { value: { claim } } = await acquired.json() as { value: { claim: Pick<Control, 'generation' | 'epoch'> } }
  const roomControl = { controller_id: chatControl.controller_id, generation: claim.generation, epoch: claim.epoch }

  for (const test of botWriteCases(chat)) {
    const { operation, method, request, input, result, scope, owner, companions = [] } = test
    const session_id = scope === 'room' ? roomId : chat.sessionId
    const control = scope === 'room' ? roomControl : chatControl
    const command = () => ({ operation, command_id: randomUUID(), request,
      ...(scope === 'receipt' ? {} : { session_id, control }) })
    const pendingService = await post(command())
    expect(pendingService.status, method).toBe(200)
    expect(await pendingService.json(), method).toEqual({ value: null })

    const invoke = vi.fn(async (): Promise<unknown> => result)
    const resolveLocalBotSession = vi.fn(async (_identity: BotSession): Promise<unknown> => chat)
    const siblingMethods = companions.map(name => [name, vi.fn(async () => null)] as const)
    const methods = Object.fromEntries([[method, invoke], ...siblingMethods])
    Object.assign(service, methods)
    try {
      if (owner) {
        expect(await (await post(command())).json(), method).toEqual({ value: null })
        Object.assign(service, { resolveLocalBotSession })
      }
      expect((await post(command(), '')).status, method).toBe(403)
      if (scope !== 'receipt') {
        expect((await post({ ...command(), control: { ...control, epoch: control.epoch + 1 } })).status, method).toBe(409)
      }
      expect(resolveLocalBotSession, method).not.toHaveBeenCalled()

      for (const name of [method, ...companions]) {
        Reflect.deleteProperty(service, name)
        try {
          const incomplete = await post(command())
          expect(incomplete.status, name).toBe(200)
          expect(await incomplete.json(), name).toEqual({ value: null })
        } finally { Object.assign(service, { [name]: methods[name] }) }
      }
      expect(resolveLocalBotSession, method).not.toHaveBeenCalled()
      if (owner) {
        resolveLocalBotSession.mockResolvedValueOnce({ ...chat, sessionId: 'different-session' })
        const denied = await post(command())
        expect(denied.status, method).toBe(200)
        expect(await denied.json(), method).toEqual({ value: null })
        expect(resolveLocalBotSession, method).toHaveBeenCalledExactlyOnceWith(chat)
        resolveLocalBotSession.mockClear()
      }
      expect(invoke, method).not.toHaveBeenCalled()

      const applied = await post(command())
      expect(applied.status, method).toBe(200)
      expect(applied.headers.get('cache-control'), method).toBe('no-store')
      expect(await applied.json(), method).toEqual({ value: result })
      expect(invoke, method).toHaveBeenCalledExactlyOnceWith(input, expect.any(AbortSignal))
      if (owner) expect(resolveLocalBotSession, method).toHaveBeenCalledExactlyOnceWith(chat)

      invoke.mockResolvedValueOnce({ ...result, privateDiagnostic: 'fixture' })
      const refused = await post(command())
      expect(refused.status, method).toBe(422)
      expect(await refused.text(), method).toBe('')
      for (const [name, sibling] of siblingMethods) expect(sibling, name).not.toHaveBeenCalled()
    } finally {
      for (const name of Object.keys(methods)) Reflect.deleteProperty(service, name)
      Reflect.deleteProperty(service, 'resolveLocalBotSession')
    }
  }
}
