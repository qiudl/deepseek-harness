import { Peer } from '@deepseek-ai/dsh-client-connection'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import SessionStore from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as WebApp from '../src/index.ts'
import { createSessionTestController } from '../../../api/session-controller/tests/test-remote.ts'
import { handleDesktopWorkspaceModelSelectionRequest } from '../src/desktop-workspace-model-selection.ts'
import { expectDesktopBotWrites } from './test-desktop-bot-writes.ts'

const token = 'A'.repeat(43)
const target = { workspace_id: '123e4567-e89b-42d3-a456-426614174000' as never, session_id: 'session' as never }
const selection = { ...target, provider: 'p', model: 'm' }

type PrivateBotReadCase = {
  endpoint: string
  reader: string
  args: object
  value: object
  forwardsSignal?: boolean
}

type PostBotRead = (endpoint: string, args: object, authorization?: string, signal?: AbortSignal) => Promise<Response>

const privateBotSettingsReads = [
  {
    endpoint: 'bot/about', reader: 'readLocalBotAbout', args: { fresh: true },
    value: { bot: { name: 'ds-bot', current: '0.2.24', latest: null, source: 'git',
      notesUrl: null, repoUrl: null, enabled: true, checkedAt: 0, phase: 'idle',
      installed: null, error: null, available: false }, dsh: null },
  },
  {
    endpoint: 'bot/usage', reader: 'readLocalBotUsage',
    args: { rangeDays: 7, timeZone: 'UTC', cursor: null, limit: 20 },
    value: { rangeDays: 7, timeZone: 'UTC', now: '2026-11-12 10', scanning: false,
      totals: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 }, rows: [], nextCursor: null },
  },
  {
    endpoint: 'bot/general', reader: 'readLocalBotGeneralSettings', args: {},
    value: { revision: 4, theme: 'paper', accent: null, motion: 'quiet', width: 92, teamWorkspace: '/team' },
  },
  {
    endpoint: 'bot/providers', reader: 'readLocalBotProviders', args: {},
    value: { available: true, providers: [{ id: 'openai', name: 'OpenAI',
      models: [{ ref: 'openai/gpt', name: 'GPT' }], key: { configured: true, writable: true },
      removable: false, custom: false, hasError: false }], addable: [], protocols: ['openai-responses'] },
  },
  {
    endpoint: 'bot/connectors', reader: 'readLocalBotConnectors', args: {},
    value: { connectors: [{ id: 'github', name: 'GitHub', state: 'ready', account: 'fixture', hasError: false }] },
  },
  {
    endpoint: 'bot/feedback', reader: 'readLocalBotFeedback', args: {},
    value: { total: 0, entries: [], markdown: 'No errors', markdownTruncated: false,
      issuesUrl: 'https://github.com/Fei2411/DeepSeek-Bot/issues/new' },
  },
  {
    endpoint: 'bot/secrets', reader: 'readLocalBotSecrets', args: { after: '', limit: 50 },
    value: { entries: [{ name: 'FIXTURE_KEY', purpose: 'build', scope: 'all', requestedBy: null,
      createdAt: 1, updatedAt: 2, lastUsedAt: null }], nextCursor: null },
  },
  {
    endpoint: 'bot/capability-library', reader: 'readLocalBotCapabilities', args: { after: '', limit: 20 },
    value: { revision: 4, entries: [], nextCursor: null },
  },
] satisfies PrivateBotReadCase[]

const roomId = 'room-1'
const botId = 'main'
const scheduleHistory = { sessionId: 'bot-session', id: 'task-1' }
const logDigest = 'a'.repeat(64)
const attachment = { botId, sessionId: 'own-main', eventSeq: 7, attachmentId: `sha256:${'a'.repeat(64)}` }
const transferId = '11111111-1111-4111-8111-111111111111'
const avatarChunk = 'data:image/png;base64,AA=='

const privateBotContentReads = [
  {
    endpoint: 'bot/rooms', reader: 'listLocalBotRooms', args: { afterRoomId: '', limit: 1 },
    value: { revision: 4, rooms: [{ roomId, displayName: 'Planning', botCount: 1,
      pinned: false, hidden: false }], nextCursor: null },
  },
  {
    endpoint: 'bot/room-history', reader: 'readLocalBotRoomHistory', args: { roomId, afterSeq: 0, limit: 1 },
    value: { roomId, revision: 7, oldestSeq: 1, latestSeq: 1, truncatedBefore: false,
      messages: [{ seq: 1, authorKind: 'bot', authorName: 'Main', authorRef: botId,
        kind: null, text: 'Plan', time: null, attachments: [] }], nextCursor: null },
  },
  {
    endpoint: 'bot/room-details', reader: 'readLocalBotRoomDetails', args: { roomId },
    value: { roomId, revision: 7, displayName: 'Planning', notice: 'Review',
      replyMode: 'admin', relayLimit: 5, permissionPreset: null, permissionChoices: null,
      adminBotId: botId, members: [{ botId, displayName: 'Main' }] },
  },
  {
    endpoint: 'bot/settings', reader: 'readLocalBotSettings', args: { botId },
    value: { botId, revision: 7, name: 'Main', role: 'Coordinator', instructions: 'Coordinate',
      color: 'deepseek', avatarShape: 'whale', hasAvatarImage: false, model: 'provider/model',
      appliedModel: null, effort: null, workDir: '/team', isMain: true, isPrimary: true,
      pinned: true, hidden: false, capabilityChoices: [] },
  },
  {
    endpoint: 'bot/folders', reader: 'readLocalBotFolders', args: { botId, path: null },
    value: { botId, kind: 'places', team: '/team', canBrowse: true,
      folders: [{ path: '/project', title: 'Project' }], truncated: false },
    forwardsSignal: true,
  },
  {
    endpoint: 'bot/avatar', reader: 'readLocalBotAvatar', args: { botId, offset: 0 },
    value: { botId, totalBytes: avatarChunk.length, offset: 0,
      sha256: 'a'.repeat(64), chunk: avatarChunk, hasMore: false },
    forwardsSignal: true,
  },
  {
    endpoint: 'bot/memory', reader: 'readLocalBotMemory', args: { botId, cursor: null, limit: 20, summarize: true },
    value: { botId, available: true, total: 1, nextCursor: null,
      entries: [{ scope: 'own', topic: null, text: 'Remember this', added: null, by: null, source: null }],
      sizes: { own: 20, team: 0 }, limits: { main: 4000 },
      summary: null, fresh: false, summarizing: true, error: null },
  },
  {
    endpoint: 'bot/room-memory', reader: 'readLocalBotRoomMemory', args: { roomId, cursor: null, limit: 12, summarize: true },
    value: { roomId, available: false },
  },
  {
    endpoint: 'bot/schedules', reader: 'readLocalBotSchedules', args: { cursor: null, limit: 20 },
    value: { available: false, total: 0, tasks: [], nextCursor: null },
  },
  {
    endpoint: 'bot/schedule-history', reader: 'readLocalBotScheduleHistory',
    args: { ...scheduleHistory, limit: 20, before: null },
    value: { ...scheduleHistory, available: false, code: null, records: [], nextBefore: null,
      earlierRecordsUnavailable: false, earlierRecordsPruned: false, retention: null },
  },
  {
    endpoint: 'bot/feedback-log', reader: 'readLocalBotFeedbackLog', args: { offset: 48_000, digest: logDigest },
    value: { digest: logDigest, total: 48_004, chunk: Buffer.from('tail').toString('base64'), nextOffset: null },
  },
  {
    endpoint: 'bot/attachment-preview', reader: 'readLocalBotAttachmentPreview', args: { ...attachment, offset: 0 },
    value: { ...attachment, offset: 0, name: 'report.txt', total: 6, sha256: 'b'.repeat(64),
      chunk: 'report', hasMore: false, whole: true },
    forwardsSignal: true,
  },
  {
    endpoint: 'bot/attachment-download-open', reader: 'openLocalBotAttachmentDownload', args: attachment,
    value: { transferId, attachmentId: attachment.attachmentId, name: 'source.bin', bytes: 3 },
    forwardsSignal: true,
  },
  {
    endpoint: 'bot/attachment-download-read', reader: 'readLocalBotAttachmentDownload', args: { transferId, offset: 0 },
    value: { transferId, offset: 0, bytes: 3, chunk: Buffer.from('abc').toString('base64'), hasMore: false },
    forwardsSignal: true,
  },
] satisfies PrivateBotReadCase[]

async function expectPrivateBotReads(
  post: PostBotRead,
  service: object,
  cases: readonly PrivateBotReadCase[],
): Promise<void> {
  for (const { endpoint, reader, args, value, forwardsSignal } of cases) {
    const absent = await post(endpoint, args)
    expect(absent.status, endpoint).toBe(200)
    expect(await absent.json(), endpoint).toEqual({ value: null })

    const read = vi.fn(async (): Promise<unknown> => value)
    Object.assign(service, { [reader]: read })
    try {
      expect((await post(endpoint, args, '')).status, endpoint).toBe(403)
      expect((await post(endpoint, { ...args, profileId: 'other' })).status, endpoint).toBe(422)
      expect(read, endpoint).not.toHaveBeenCalled()

      const response = await post(endpoint, args)
      expect(response.status, endpoint).toBe(200)
      expect(response.headers.get('cache-control'), endpoint).toBe('no-store')
      expect(await response.json(), endpoint).toEqual({ value })
      if (forwardsSignal) {
        expect(read, endpoint).toHaveBeenCalledExactlyOnceWith(args, expect.any(AbortSignal))
      } else {
        expect(read, endpoint).toHaveBeenCalledExactlyOnceWith(args)
      }

      read.mockResolvedValueOnce({ ...value, token: 'unexpected-fixture-token' })
      const rejected = await post(endpoint, args)
      expect(rejected.status, endpoint).toBe(422)
      expect(await rejected.text(), endpoint).toBe('')
    } finally { Reflect.deleteProperty(service, reader) }
  }
}

async function expectPrivateBotAttachmentDisconnect(post: PostBotRead, service: object): Promise<void> {
  const caller = new AbortController()
  const dispatched = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<undefined>()
  const readLocalBotAttachmentPreview = async (_input: object, signal: AbortSignal) => {
    dispatched.resolve(signal)
    await release.promise
    return null
  }
  Object.assign(service, { readLocalBotAttachmentPreview })
  const pending = post('bot/attachment-preview', { ...attachment, offset: 0 }, undefined, caller.signal)
  try {
    const owned = await Promise.race([dispatched.promise, pending.then(() => {
      throw Error('preview completed before the Bot service received it')
    })])
    const cancelled = Promise.withResolvers<undefined>()
    owned.addEventListener('abort', () => { cancelled.resolve(undefined) }, { once: true })
    caller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await cancelled.promise
    expect(owned.aborted).toBe(true)
  } finally {
    caller.abort()
    release.resolve(undefined)
    Reflect.deleteProperty(service, 'readLocalBotAttachmentPreview')
  }
}

async function expectPrivateProviderMutations(
  post: (command: object, authorization?: string, signal?: AbortSignal) => Promise<Response>,
  service: object,
  control: { controller_id: string; generation: string; epoch: number },
): Promise<void> {
  const botId = 'bot_1'
  const sessionId = target.session_id
  const provider = 'custom-fixture'
  const value = { name: 'Fixture', baseURL: 'https://models.example.test/v1',
    api: 'openai-completions', key: null, models: [] }
  const request = { botId, sessionId, provider, kind: 'discover', value }
  const command = () => ({ operation: 'bot.providers.mutate', command_id: randomUUID(),
    session_id: sessionId, control, request })
  const model = { id: 'fixture-model', name: 'Fixture model' }
  const discovery = { models: [model] }
  const directory = { available: true, providers: [], addable: [], protocols: [] }
  expect(await (await post(command())).json()).toEqual({ value: null })

  const resolveLocalBotSession = vi.fn(async (input: { botId: string; sessionId: string }) => input)
  const mutateLocalBotProviders = vi.fn(async (_input: unknown, _signal: AbortSignal): Promise<unknown> => discovery)
  Object.assign(service, { resolveLocalBotSession, mutateLocalBotProviders })
  try {
    expect((await post(command(), '')).status).toBe(403)
    expect((await post({ ...command(), control: { ...control, epoch: control.epoch + 1 } })).status).toBe(409)
    expect((await post({ ...command(), request: { ...request, sessionId: 'another-session' } })).status).toBe(422)
    expect(resolveLocalBotSession).not.toHaveBeenCalled()
    resolveLocalBotSession.mockResolvedValueOnce({ botId: 'another-bot', sessionId })
    expect(await (await post(command())).json()).toEqual({ value: null })
    expect(mutateLocalBotProviders).not.toHaveBeenCalled()

    const discovered = await post(command())
    expect(mutateLocalBotProviders).toHaveBeenCalledExactlyOnceWith({ kind: 'discover', provider, value },
      expect.any(AbortSignal))
    expect(discovered.status).toBe(200)
    expect(discovered.headers.get('cache-control')).toBe('no-store')
    expect(await discovered.json()).toEqual({ value: discovery })
    for (const result of [{ models: [] }, null]) {
      mutateLocalBotProviders.mockResolvedValueOnce(result)
      expect(await (await post(command())).json()).toEqual({ value: result })
    }
    for (const invalid of [directory, { models: [model, model] },
      { models: [{ ...model, key: 'unexpected-fixture-key' }] },
      { models: Array.from({ length: 101 }, (_, i) => ({ id: `model-${i}`, name: model.name })) }]) {
      mutateLocalBotProviders.mockResolvedValueOnce(invalid)
      const rejected = await post(command())
      expect(rejected.status).toBe(422)
      expect(await rejected.text()).toBe('')
    }

    for (const [kind, update] of [
      ['key-set', 'fixture-credential'], ['key-clear', null], ['add-known', null],
      ['add-custom', { ...value, models: [model.id] }], ['remove', null],
    ] as const) {
      mutateLocalBotProviders.mockResolvedValueOnce(directory)
      const changed = await post({ ...command(), request: { ...request, kind, value: update } })
      expect(changed.status, kind).toBe(200)
      expect(await changed.json(), kind).toEqual({ value: directory })
      const mismatched = await post({ ...command(), request: { ...request, kind, value: update } })
      expect(mismatched.status, kind).toBe(422)
    }

    const caller = new AbortController()
    const dispatched = Promise.withResolvers<AbortSignal>()
    const release = Promise.withResolvers<undefined>()
    mutateLocalBotProviders.mockImplementationOnce(async (_input, owned) => {
      dispatched.resolve(owned)
      await release.promise
      return discovery
    })
    const pending = post(command(), undefined, caller.signal)
    const refused = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    try {
      const owned = await Promise.race([dispatched.promise, pending.then(() => {
        throw Error('discovery completed before the Bot service received it')
      })])
      const cancelled = new Promise<void>((resolve) => {
        owned.addEventListener('abort', () => { resolve() }, { once: true })
      })
      caller.abort()
      await refused
      await cancelled
      expect(owned.aborted).toBe(true)
    } finally {
      caller.abort()
      release.resolve(undefined)
    }
    expect(await (await post(command())).json()).toEqual({ value: discovery })
  } finally {
    Reflect.deleteProperty(service, 'resolveLocalBotSession')
    Reflect.deleteProperty(service, 'mutateLocalBotProviders')
  }
}

async function fixture(inspect = vi.fn(async (_target: unknown, _signal: AbortSignal) => selection)) {
  const server = createServer((req, res) => { void handleDesktopWorkspaceModelSelectionRequest(req, res, token, inspect) })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve() }))
  })
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  const post = (body: object, authorization = `Bearer ${token}`) => fetch(url, {
    method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  return { inspect, post, url }
}

it('requires the private worker token and rejects cookie-only or arbitrary identity requests', async () => {
  const f = await fixture()
  expect((await f.post(target, '')).status).toBe(403)
  expect((await f.post(target, `Bearer ${'B'.repeat(43)}`)).status).toBe(403)
  for (const body of [{ ...target, workspace_id: '/private' }, { ...target, provider: 'caller-model' },
    { ...target, session_id: '中'.repeat(86) }]) expect((await f.post(body)).status).toBe(400)
  expect(f.inspect).not.toHaveBeenCalled()
  const response = await f.post(target)
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toEqual(selection)
  expect(f.inspect).toHaveBeenCalledWith(target, expect.any(AbortSignal))
})

it('loads the Web plugin from cordis.yml and reads an actual Session without activation or appends', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-workspace-selection-loader-'))
  const cwd = await realpath(directory)
  const ctx = new Context()
  const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>()
  const server = createServer((req, res) => {
    const handler = routes.get(req.url ?? '')
    if (handler) void handler(req, res)
    else res.writeHead(404).end()
  })
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    server.closeAllConnections()
    if (server.listening) {
      await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve() }))
    }
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_PROFILE_WORKSPACE_MODEL_TOKEN', token)
  vi.stubEnv('DSH_PROFILE_SOURCE_TOKEN', token)
  vi.stubEnv('DSH_PROFILE_ARCHIVE_TRANSITION_TOKEN', token)
  vi.stubEnv('DSH_PROFILE_MODEL_TOKEN', '')
  vi.stubEnv('DSH_PROFILE_REMOTE_SESSION_TOKEN', token)
  vi.stubEnv('DSH_PROFILE_REMOTE_UI_TOKEN', token)
  ctx.provide('webServer', {
    host: '127.0.0.1', port: 0,
    collectIndexInjections: () => [],
    register: (route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) => {
      routes.set(route.path, route.handler)
      return () => { routes.delete(route.path) }
    },
  } as never)
  ctx.provide('connection', { createPeer: () => new Peer(ctx, { principal: { kind: 'owner' } }), fetch: { register: () => () => {} } } as never)
  const groupOperations = {
    deliver: vi.fn(async () => ({ state: 'accepted', deliveryId: '10000000-0000-4000-8000-000000000001',
      groupId: '20000000-0000-4000-8000-000000000002', botId: 'bot_1', memberCycle: 2,
      payloadDigest: 'a'.repeat(64), sessionId: 'isolated' })),
    receipt: vi.fn(async () => ({ state: 'missing' })),
    resultPage: vi.fn(async () => ({ state: 'ok', results: [], next: 0 })),
    acknowledgeResult: vi.fn(async () => ({ state: 'acknowledged' })),
    requestStopDelivery: vi.fn(async ({ deliveryId, requestId }: { deliveryId: string; requestId: string }) =>
      ({ state: 'requested', deliveryId, requestId })),
    revokeCycle: vi.fn(async () => ({ state: 'revoked' })),
  }
  const chat = { revision: 4, defaultBotId: 'bot_1', bot: { botId: 'bot_1', actorRef: 'deepseek-bot:bot_1',
    displayName: 'My Bot', sessionId: target.session_id } }
  const readLocalBotChat = vi.fn(async (_botId: string | null): Promise<unknown> => chat)
  const botService = {
    resolveLocalBot: async (botId: string) => botId === 'bot_1'
      ? { botId, actorRef: `deepseek-bot:${botId}`, displayName: 'My Bot' } : null,
    listLocalBots: async ({ afterBotId }: { afterBotId: string; limit: number }) => afterBotId === ''
      ? { bots: [{ botId: 'bot_1', actorRef: 'deepseek-bot:bot_1', displayName: 'My Bot' }], nextCursor: null }
      : null,
    ...groupOperations,
    readLocalBotChat,
    sendLocalBotChat: vi.fn(async (request: { botId: string; sessionId: string; submissionId: string; text: string }) => ({
      botId: request.botId, sessionId: request.sessionId, submissionId: request.submissionId, state: 'accepted',
    })),
    readLocalBotChatReceipt: vi.fn(async (request: { botId: string; sessionId: string; submissionId: string; text: string }) => ({
      botId: request.botId, sessionId: request.sessionId, submissionId: request.submissionId, state: 'unobserved',
    })),
  }
  const disposeBotService = ctx.provide('dsBotSlarkExternalGroup' as never, botService as never)
  const inventoryPage = { state: 'page', bot_id: 'operator', workspace_id: target.workspace_id,
    state_revision: 1, membership_snapshot: 'a'.repeat(64),
    items: [{ room_id: 'room_1', member_set_digest: 'b'.repeat(64) }], next_cursor: null }
  const roomsForBot = vi.fn(async (_query: { botId: string; limit: number; cursor: string | null }) => inventoryPage)
  const retireAgent = vi.fn(async () => ({ state: 'left', left_room_seq: 0 }))
  const nativeRoom = {
    roomsForBot: roomsForBot as typeof roomsForBot | undefined,
    retireAgent: retireAgent as typeof retireAgent | undefined,
    prepare: vi.fn(async () => ({ room_id: 'room_1', source: {
      workspace_id: target.workspace_id, session_id: 'bridge_1',
      source_message_id: 'source_1', source_revision: '1',
    } })),
    joinAgent: vi.fn(async () => ({ state: 'joined', joined_room_seq: 1 })),
    roomMessages: vi.fn(async () => ({ state: 'ok', room_id: 'room_1', next_seq: 2, last_seq: 2, messages: [] })),
    roomTurns: vi.fn(async () => ({ state: 'turns', room_id: 'room_1', group_id: '11111111-1111-4111-8111-111111111111',
      member_id: '22222222-2222-4222-8222-222222222222', cycle: 1, next_seq: 2, turns: [] })),
    acknowledgeTurns: vi.fn(async () => ({ state: 'turns_acknowledged', turn_ids: ['33333333-3333-5333-8333-333333333333'] })),
    acknowledgeMessages: vi.fn(async () => ({ state: 'acknowledged', through_seq: 2 })),
    appendAgentResultChunk: vi.fn(async () => ({ state: 'recorded',
      turn_id: '33333333-3333-5333-8333-333333333333', chunk_index: 0, room_seq: 3 })),
    leaveAgent: vi.fn(async () => ({ state: 'left', left_room_seq: 4 })),
  }
  const disposeNativeRoom = ctx.provide('dsBotSlarkNativeRoom' as never, nativeRoom as never)
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(TypertGateway)
  const archiveMethods = {
    installGroupInputFence: vi.fn(async (input: { workspaceId: string
      sessionId: string
      groupId: string
      groupVersion: number }) => input),
    inspectCollaborationArchiveState: vi.fn(async () => ({ phase: 'archived' })),
    findCollaborationArchiveIntent: vi.fn(async () => ({ phase: 'prepared', token: '70000000-0000-4000-8000-000000000007' })),
    stageCollaborationArchive: vi.fn(async () => ({ phase: 'staged' })),
    recordCollaborationArchivePrepared: vi.fn(async () => {}),
    archivePreparedCollaborationSession: vi.fn(async () => {}),
    restoreCollaborationSession: vi.fn(async () => {}),
    finishCollaborationArchiveRelease: vi.fn(async () => {}),
  }
  ctx.provide('workspaceRegistry', { get: (id: string) => id === target.workspace_id
    ? { id, path: cwd, sessionIds: [target.session_id] } : undefined, archivedSessionIds: [], ...archiveMethods } as never)
  const workspace = ctx.workspaceRegistry.get(target.workspace_id)!
  ctx.workspaceRegistry.get = id => id === target.workspace_id ? workspace : undefined
  const controller = await createSessionTestController(ctx, { defaultModelSelection: () => ({ provider: 'default', model: 'default' }), cwd })
  const resume = vi.spyOn(controller, 'resolveAgent')
  const session = ctx.sessions.create(target.session_id, { meta: { cwd } })
  session.append('model/selection', { provider: 'actual', model: 'next', reasoningEffort: ReasoningEffortId('high') })
  const seq = session.seq
  await writeFile(join(directory, 'cordis.yml'), JSON.stringify([{ id: 'web-app', name: '@deepseek-ai/dsh-web-app',
    config: { openBrowser: false, printUrl: false, surfaceContext: false, trustedHosts: [] } }]))
  ctx.baseUrl = pathToFileURL(directory).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const internal = ctx.loader.internal
  if (!internal) throw Error('expected native Loader')
  const fixtureImport = async (specifier: string) => {
    if (specifier !== '@deepseek-ai/dsh-web-app') throw Error(`Unexpected plugin: ${specifier}`)
    return WebApp
  }
  ctx.loader.internal = new Proxy(internal, {
    get(target, key) {
      if (key === 'import') return fixtureImport
      const value: unknown = Reflect.get(target, key, target)
      const bound: unknown = typeof value === 'function' ? value.bind(target) : value
      return bound
    },
  })
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(join(directory, 'cordis.yml')).href } })
  await ctx.loader.await()
  const entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'web-app')!
  await entry.fiber!.await()
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/internal/desktop-workspace-model-selection`
  const response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(target) })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ ...target, provider: 'actual', model: 'next', reasoning_effort: 'high' })
  expect(session.seq).toBe(seq)
  expect(ctx.agents.get(target.session_id)).toBeUndefined()
  expect(resume).not.toHaveBeenCalled()
  const chatUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/internal/desktop-remote-ui`
  const postBotRead = (endpoint: string, args: object, authorization = `Bearer ${token}`, signal: AbortSignal | null = null) => fetch(chatUrl, {
    method: 'POST', headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint, payload: { args } }), signal,
  })
  const postChat = (args: object, authorization?: string) => postBotRead('bot/chat', args, authorization)
  const chatResponse = await postChat({ botId: null })
  expect(chatResponse.status).toBe(200)
  expect(await chatResponse.json()).toEqual({ value: chat })
  expect(readLocalBotChat).toHaveBeenCalledWith(null)
  expect(session.seq).toBe(seq)
  expect(resume).not.toHaveBeenCalled()
  expect((await postChat({ botId: null }, '')).status).toBe(403)
  expect((await postChat({ botId: null, sessionId: 'other' })).status).toBe(422)
  expect(readLocalBotChat).toHaveBeenCalledOnce()
  Reflect.deleteProperty(botService, 'readLocalBotChat')
  expect(await (await postChat({ botId: null })).json()).toEqual({ value: null })
  Object.assign(botService, { readLocalBotChat })
  expect(await (await postChat({ botId: 'bot_1' })).json()).toEqual({ value: chat })
  await expectPrivateBotReads(postBotRead, botService, [...privateBotSettingsReads, ...privateBotContentReads])
  await expectPrivateBotAttachmentDisconnect(postBotRead, botService)
  expect(session.seq).toBe(seq)
  expect(resume).not.toHaveBeenCalled()
  const remoteUrl = chatUrl.replace('desktop-remote-ui', 'desktop-remote-session')
  const postRemote = (command: object, auth = `Bearer ${token}`, signal: AbortSignal | null = null) => fetch(remoteUrl, { method: 'POST',
    headers: { authorization: auth }, body: JSON.stringify(command), signal })
  const request = { botId: 'bot_1', sessionId: target.session_id, submissionId: randomUUID(), text: 'Hello' }
  const controllerId = randomUUID()
  const receiptCommand = { operation: 'bot.chat.receipt', command_id: randomUUID(), request }
  expect((await postRemote(receiptCommand, '')).status).toBe(403)
  expect(await (await postRemote(receiptCommand)).json()).toEqual({ value: {
    botId: request.botId, sessionId: request.sessionId, submissionId: request.submissionId, state: 'unobserved',
  } })
  const acquired = await (await postRemote({ operation: 'control.acquire', command_id: randomUUID(),
    session_id: target.session_id, controller_id: controllerId, takeover: false })).json() as {
    value: { claim: { generation: string; epoch: number } }
  }
  const control = { controller_id: controllerId, generation: acquired.value.claim.generation, epoch: acquired.value.claim.epoch }
  await expectPrivateProviderMutations(postRemote, botService, control)
  await expectDesktopBotWrites(postRemote, botService, { botId: request.botId, sessionId: request.sessionId }, control)

  const sendCommand = { operation: 'bot.chat.send', command_id: randomUUID(), session_id: target.session_id, control, request }
  expect((await postRemote({ ...sendCommand, control: { ...control, epoch: control.epoch + 1 } })).status).toBe(409)
  expect(botService.sendLocalBotChat).not.toHaveBeenCalled()
  expect(await (await postRemote(sendCommand)).json()).toEqual({ value: {
    botId: request.botId, sessionId: request.sessionId, submissionId: request.submissionId, state: 'accepted',
  } })
  expect(botService.sendLocalBotChat).toHaveBeenCalledWith(request, expect.any(AbortSignal))
  expect(botService.readLocalBotChatReceipt).toHaveBeenCalledWith(request, expect.any(AbortSignal))
  expect(session.seq).toBe(seq)
  expect(resume).not.toHaveBeenCalled()
  const sender = botService.sendLocalBotChat
  Reflect.deleteProperty(botService, 'sendLocalBotChat')
  expect(await (await postRemote(sendCommand)).json()).toEqual({ value: null })
  Object.assign(botService, { sendLocalBotChat: sender })
  const legacyIdentity = vi.spyOn(botService, 'resolveLocalBot')
  try {
    const absentSessionIdentity = await fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/internal/desktop-bot-session-identity`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ bot_id: 'bot_1', session_id: target.session_id }),
    })
    expect(absentSessionIdentity.status).toBe(200)
    expect(await absentSessionIdentity.json()).toBeNull()
    expect(legacyIdentity).not.toHaveBeenCalled()
  } finally { legacyIdentity.mockRestore() }
  const botResponse = await fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/internal/desktop-bot-identity`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ bot_id: 'bot_1' }),
  })
  expect(botResponse.status).toBe(200)
  expect(await botResponse.json()).toEqual({ bot_id: 'bot_1', actor_ref: 'deepseek-bot:bot_1', display_name: 'My Bot' })
  const missingBotResponse = await fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/internal/desktop-bot-identity`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ bot_id: 'bot_2' }),
  })
  expect(missingBotResponse.status).toBe(200)
  expect(await missingBotResponse.json()).toBeNull()
  const rosterUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/internal/desktop-bot-roster`
  const postRoster = (afterBotId: string) => fetch(rosterUrl, { method: 'POST',
    headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ after_bot_id: afterBotId, limit: 50 }) })
  const rosterResponse = await postRoster('')
  expect(rosterResponse.status).toBe(200)
  expect(await rosterResponse.json()).toEqual({ bots: [{ bot_id: 'bot_1',
    actor_ref: 'deepseek-bot:bot_1', display_name: 'My Bot' }], next_cursor: null })
  expect(await (await postRoster('bot_1')).json()).toBeNull()
  const groupRoot = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/internal/desktop-bot-group`
  const postGroup = (body: object) => fetch(groupRoot, { method: 'POST',
    headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
  const baseGroup = { groupId: '20000000-0000-4000-8000-000000000002',
    botId: 'bot_1', memberCycle: 2 }
  const deliveryId = '10000000-0000-4000-8000-000000000001'
  const deliver = { operation: 'deliver', schemaVersion: 1, deliveryId,
    ...baseGroup, messageSeq: 7, payloadDigest: 'a'.repeat(64), text: 'Hello' }
  expect((await postGroup(deliver)).status).toBe(200)
  expect(groupOperations.deliver).toHaveBeenCalledWith({ schemaVersion: 1,
    deliveryId, ...baseGroup, messageSeq: 7, payloadDigest: deliver.payloadDigest,
    text: 'Hello' })
  expect((await postGroup({ operation: 'receipt', deliveryId, ...baseGroup })).status).toBe(200)
  expect(groupOperations.receipt).toHaveBeenCalledWith({ deliveryId, ...baseGroup })
  expect((await postGroup({ operation: 'result_page', ...baseGroup, after: 0, limit: 1 })).status).toBe(200)
  expect(groupOperations.resultPage).toHaveBeenCalledWith({ ...baseGroup, after: 0, limit: 1 })
  expect((await postGroup({ operation: 'ack_result', deliveryId, ...baseGroup,
    resultId: `${deliveryId}:final` })).status).toBe(200)
  expect(groupOperations.acknowledgeResult).toHaveBeenCalledWith({ deliveryId, ...baseGroup,
    resultId: `${deliveryId}:final` })
  const stopRequestId = '30000000-0000-4000-8000-000000000003'
  expect((await postGroup({ operation: 'stop_delivery', deliveryId, ...baseGroup,
    requestId: stopRequestId })).status).toBe(200)
  expect(groupOperations.requestStopDelivery).toHaveBeenCalledWith({ deliveryId,
    ...baseGroup, requestId: stopRequestId })
  expect((await postGroup({ operation: 'revoke_cycle', ...baseGroup,
    version: 3, stopInFlight: true })).status).toBe(200)
  expect(groupOperations.revokeCycle).toHaveBeenCalledWith({ ...baseGroup,
    version: 3, stopInFlight: true })
  const nativeRoot = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/internal/desktop-native-room`
  const postNative = (path: string, body: object) => fetch(`${nativeRoot}${path}`, { method: 'POST',
    headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
  expect((await postNative('', { room_id: 'room_1' })).status).toBe(200)
  expect(nativeRoom.prepare).toHaveBeenCalledWith({ roomId: 'room_1' })
  const roomBase = { room_id: 'room_1', member_id: '22222222-2222-4222-8222-222222222222', cycle: 1 }
  const groupId = '11111111-1111-4111-8111-111111111111'
  const turnId = '33333333-3333-5333-8333-333333333333'
  const roomCommand = async (body: object) => {
    const reply = await postNative('-operations', body)
    expect(reply.status).toBe(200)
  }
  await roomCommand({ operation: 'join', ...roomBase, group_id: groupId,
    project_id: 'project', agent_id: 'agent', name: 'Agent' })
  expect(nativeRoom.joinAgent).toHaveBeenCalledWith({ roomId: 'room_1', memberId: roomBase.member_id,
    cycle: 1, groupId, projectId: 'project', agentId: 'agent', name: 'Agent' })
  await roomCommand({ operation: 'messages', ...roomBase, after_seq: 1, limit: 2 })
  expect(nativeRoom.roomMessages).toHaveBeenCalledWith({ roomId: 'room_1', memberId: roomBase.member_id,
    cycle: 1, afterSeq: 1, limit: 2 })
  await roomCommand({ operation: 'turns', ...roomBase, after_seq: 1, limit: 2 })
  expect(nativeRoom.roomTurns).toHaveBeenCalledWith({ roomId: 'room_1', memberId: roomBase.member_id,
    cycle: 1, afterSeq: 1, limit: 2 })
  await roomCommand({ operation: 'turn-ack', ...roomBase, turn_ids: [turnId] })
  expect(nativeRoom.acknowledgeTurns).toHaveBeenCalledWith({ roomId: 'room_1', memberId: roomBase.member_id,
    cycle: 1, turnIds: [turnId] })
  await roomCommand({ operation: 'ack', ...roomBase, through_seq: 2 })
  expect(nativeRoom.acknowledgeMessages).toHaveBeenCalledWith({ roomId: 'room_1', memberId: roomBase.member_id,
    cycle: 1, throughSeq: 2 })
  await roomCommand({ operation: 'agent-result-chunk', ...roomBase, group_id: groupId,
    turn_id: turnId, turn_order: 1, trigger_room_seq: 2,
    project_id: 'project', agent_id: 'agent', reply_message_id: 'reply_1',
    status: 'completed', result_digest: 'a'.repeat(64), chunk_index: 0, chunk_count: 1,
    chunk_text: 'Hello', chunk_digest: 'b'.repeat(64) })
  expect(nativeRoom.appendAgentResultChunk).toHaveBeenCalledWith({ roomId: 'room_1', memberId: roomBase.member_id,
    cycle: 1, groupId, turnId, turnOrder: 1, triggerRoomSeq: 2,
    projectId: 'project', agentId: 'agent', replyMessageId: 'reply_1', status: 'completed',
    resultDigest: 'a'.repeat(64), chunkIndex: 0, chunkCount: 1, chunkText: 'Hello', chunkDigest: 'b'.repeat(64) })
  await roomCommand({ operation: 'leave', ...roomBase })
  expect(nativeRoom.leaveAgent).toHaveBeenCalledWith({ roomId: 'room_1', memberId: roomBase.member_id, cycle: 1 })
  const postInventory = (credential = token) => fetch(
    `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/internal/desktop-bound-bot-rooms`,
    { method: 'POST', headers: { authorization: `Bearer ${credential}` },
      body: JSON.stringify({ bot_id: 'operator', limit: 20, cursor: null }) })
  expect((await postInventory('wrong')).status).toBe(403)
  expect(roomsForBot).not.toHaveBeenCalled()
  const inventory = await postInventory()
  expect(inventory.status).toBe(200)
  expect(await inventory.json()).toEqual(inventoryPage)
  expect(roomsForBot).toHaveBeenCalledExactlyOnceWith({ botId: 'operator', limit: 20, cursor: null })
  nativeRoom.roomsForBot = undefined
  expect(await (await postInventory()).json()).toEqual({ state: 'upgrade_required' })
  nativeRoom.roomsForBot = roomsForBot
  const retirement = { operation: 'join', ...roomBase, group_id: groupId,
    project_id: 'project', agent_id: 'agent', name: 'Original frozen name' }
  expect(await (await postNative('-retirement', retirement)).json()).toEqual({ state: 'left', left_room_seq: 0 })
  expect(retireAgent).toHaveBeenCalledWith({ roomId: 'room_1', groupId,
    memberId: roomBase.member_id, cycle: 1, projectId: 'project', agentId: 'agent', name: 'Original frozen name' })
  nativeRoom.retireAgent = undefined
  expect(await (await postNative('-retirement', retirement)).json()).toEqual({ state: 'upgrade_required' })
  nativeRoom.retireAgent = retireAgent
  disposeNativeRoom()
  expect(await (await postNative('-retirement', retirement)).json()).toEqual({ state: 'upgrade_required' })
  expect(await (await postInventory()).json()).toEqual({ state: 'upgrade_required' })
  expect((await postNative('', { room_id: 'room_1' })).status).toBe(422)
  expect((await postNative('-operations', { operation: 'messages', ...roomBase,
    after_seq: 1, limit: 2 })).status).toBe(422)
  disposeBotService()
  expect(await (await postChat({ botId: null })).json()).toEqual({ value: null })
  expect((await postGroup(deliver)).status).toBe(422)
  const unavailableBotResponse = await fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/internal/desktop-bot-identity`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ bot_id: 'bot_1' }),
  })
  expect(unavailableBotResponse.status).toBe(200)
  expect(await unavailableBotResponse.json()).toBeNull()
  expect(await (await postRoster('')).json()).toBeNull()
  const disposeRestoredBot = ctx.provide('dsBotSlarkExternalGroup' as never, botService as never)
  try {
    expect(await (await postChat({ botId: null })).json()).toEqual({ value: chat })
  } finally {
    disposeRestoredBot()
  }
  expect(await (await postChat({ botId: null })).json()).toEqual({ value: null })
  const archiveIdentity = { ...target, archive_token: '70000000-0000-4000-8000-000000000007',
    environment_id: '20000000-0000-4000-8000-000000000002',
    account_issuer: 'https://accounts.example.test',
    account_subject: '30000000-0000-4000-8000-000000000003' }
  const archivePost = (route: string, body: object) => fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    + `/internal/desktop-collaboration-archive-${route}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  })
  const state = await archivePost('state', archiveIdentity)
  expect(state.status).toBe(200)
  expect(await state.json()).toEqual({ archive_phase: 'archived' })
  expect(archiveMethods.inspectCollaborationArchiveState).toHaveBeenCalledWith(expect.objectContaining({
    workspaceId: target.workspace_id, sessionId: target.session_id, token: archiveIdentity.archive_token,
  }))
  const { archive_token: _archiveToken, ...intentTarget } = archiveIdentity
  const intent = await archivePost('intent', intentTarget)
  expect(intent.status).toBe(200)
  expect(await intent.json()).toEqual({ archive_phase: 'prepared', archive_token: archiveIdentity.archive_token })
  archiveMethods.findCollaborationArchiveIntent.mockResolvedValueOnce(null as never)
  expect(await (await archivePost('intent', intentTarget)).json()).toEqual({ archive_phase: 'missing', archive_token: null })
  const groupChallenge = { request_id: '10000000-0000-4000-8000-000000000001',
    challenge_nonce: 'A'.repeat(43), expires_at: 2000, audience: 'https://slark.example.test',
    environment_id: archiveIdentity.environment_id, account_issuer: archiveIdentity.account_issuer,
    account_subject: archiveIdentity.account_subject, workspace_id: target.workspace_id,
    session_id: target.session_id, group_id: archiveIdentity.archive_token, group_version: 1 }
  const groupResponse = await fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    + '/internal/desktop-group-input-fence', { method: 'POST',
    headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(groupChallenge) })
  expect(groupResponse.status).toBe(200)
  expect(await groupResponse.json()).toEqual({ workspace_id: target.workspace_id,
    session_id: target.session_id, group_id: groupChallenge.group_id, group_version: 1 })
  expect(archiveMethods.installGroupInputFence).toHaveBeenCalledWith({ workspaceId: target.workspace_id,
    sessionId: target.session_id, groupId: groupChallenge.group_id, groupVersion: 1 })
  for (const [action, phase, method] of [
    ['stage', 'staged', 'stageCollaborationArchive'],
    ['prepared', 'prepared', 'recordCollaborationArchivePrepared'],
    ['archive', 'archived', 'archivePreparedCollaborationSession'],
    ['restore', 'restored', 'restoreCollaborationSession'],
    ['finish_release', 'released', 'finishCollaborationArchiveRelease'],
  ] as const) {
    const result = await archivePost('transition', { ...archiveIdentity, action })
    expect(result.status).toBe(200)
    expect(await result.json()).toEqual({ archive_phase: phase })
    expect(archiveMethods[method]).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: target.workspace_id, sessionId: target.session_id, token: archiveIdentity.archive_token,
    }))
  }
  archiveMethods.stageCollaborationArchive.mockResolvedValueOnce({ phase: undefined as never })
  expect(await (await archivePost('transition', { ...archiveIdentity, action: 'stage' })).json())
    .toEqual({ archive_phase: 'staged' })
  session.append('model/selection', { provider: 'actual', model: 'basic' })
  const plainSeq = session.seq
  const plain = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(target) })
  expect(plain.status).toBe(200)
  expect(await plain.json()).toEqual({ ...target, provider: 'actual', model: 'basic' })
  expect(session.seq).toBe(plainSeq)
  expect(ctx.agents.get(target.session_id)).toBeUndefined()
  expect(resume).not.toHaveBeenCalled()
  const cookie = await fetch(url, { method: 'POST', headers: { cookie: 'dsh-auth=browser' }, body: JSON.stringify(target) })
  expect(cookie.status).toBe(403)
  await ctx.fiber.dispose()
  expect(routes.size).toBe(0)
})

it('sanitizes reader failures and rejects mismatched or secret-bearing results', async () => {
  const f = await fixture()
  f.inspect.mockRejectedValueOnce(Error('private path and API key'))
  const failure = await f.post(target)
  expect(failure.status).toBe(422)
  expect(await failure.json()).toEqual({ error: 'unavailable' })
  f.inspect.mockResolvedValueOnce({ ...selection, session_id: 'other' as never })
  expect((await f.post(target)).status).toBe(422)
  f.inspect.mockResolvedValueOnce({ ...selection, api_key: 'private' } as typeof selection)
  expect((await f.post(target)).status).toBe(422)
})

it('refuses oversized bodies and non-POST requests before reading a Session', async () => {
  const f = await fixture()
  expect((await fetch(f.url, { headers: { authorization: `Bearer ${token}` } })).status).toBe(403)
  expect((await f.post({ ...target, padding: 'x'.repeat(2048) })).status).toBe(400)
  expect(f.inspect).not.toHaveBeenCalled()
  expect((await f.post(target)).status).toBe(200)
})

it('cancels an owned Session read when its caller disconnects and accepts a later read', async () => {
  const f = await fixture()
  const started = Promise.withResolvers<AbortSignal>()
  const cancelled = Promise.withResolvers<undefined>()
  f.inspect.mockImplementationOnce(async (_target, signal) => {
    started.resolve(signal)
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => { cancelled.resolve(undefined); resolve() }, { once: true })
    })
    return selection
  })
  const caller = new AbortController()
  const request = fetch(f.url, {
    method: 'POST', headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(target), signal: caller.signal,
  })
  const rejected = expect(request).rejects.toThrow()
  const ownedSignal = await started.promise
  caller.abort()
  await rejected
  await cancelled.promise
  expect(ownedSignal.aborted).toBe(true)
  expect((await f.post(target)).status).toBe(200)
})

it('expires an unresponsive Session read without returning its selection', async () => {
  const f = await fixture()
  const started = Promise.withResolvers<AbortSignal>()
  const cancelled = Promise.withResolvers<undefined>()
  f.inspect.mockImplementationOnce(async (_target, signal) => {
    started.resolve(signal)
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => { cancelled.resolve(undefined); resolve() }, { once: true })
    })
    return selection
  })
  const request = f.post(target)
  const ownedSignal = await started.promise
  await cancelled.promise
  const response = await request
  expect(response.status).toBe(422)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toEqual({ error: 'unavailable' })
  expect(ownedSignal.aborted).toBe(true)
  expect((await f.post(target)).status).toBe(200)
}, 15_000)
