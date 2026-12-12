import { DesktopRemoteTerminalStreams } from '../src/desktop-remote-terminal-stream.ts'
import { DesktopSessionControl } from '../src/desktop-session-control.ts'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway'

import { DesktopRemoteUiExecutor, handleDesktopRemoteUiRequest } from '../src/desktop-remote-ui.ts'
import { DesktopRemoteApprovalEvents, DesktopRemoteUiStreamExecutor, handleDesktopRemoteUiStreamRequest,
  writeDesktopRemoteUiStreamLine } from '../src/desktop-remote-ui-stream.ts'
import { rejectDesktopRemotePrivateRequest, writeDesktopRemotePrivateResult } from '../src/desktop-remote-private-request.ts'

function gatewayFixture(fields: object): TypertGateway {
  return Object.assign({} as TypertGateway, fields)
}

function responseFixture<T extends object>(value: T): T & ServerResponse {
  return value as T & ServerResponse
}

describe('Desktop remote UI read-only bridge', () => {
  const botId = 'main', roomId = 'room-1', sessionId = 'own-main'
  const messageAttachment = { botId, sessionId, eventSeq: 7, attachmentId: `sha256:${'a'.repeat(64)}` }

  it.each([
    ['bot/rooms', { afterRoomId: '', limit: 1 }, 'Bot room reader'],
    ['bot/room-history', { roomId, afterSeq: 0, limit: 1 }, 'Bot room history reader'],
    ['bot/room-details', { roomId }, 'Bot room details reader'],
    ['bot/settings', { botId }, 'Bot settings reader'],
    ['bot/memory', { botId, cursor: null, limit: 20, summarize: false }, 'Bot memory reader'],
    ['bot/room-memory', { roomId, cursor: null, limit: 20, summarize: false }, 'group memory reader'],
    ['bot/schedules', { cursor: null, limit: 20 }, 'Bot schedules reader'],
    ['bot/schedule-history', { sessionId, id: 'task-1', limit: 20, before: null }, 'Bot schedule history reader'],
    ['bot/about', { fresh: true }, 'Bot About reader'],
    ['bot/usage', { rangeDays: 7, timeZone: 'UTC', cursor: null, limit: 20 }, 'Bot usage reader'],
    ['bot/general', {}, 'Bot general settings reader'],
    ['bot/providers', {}, 'Bot provider reader'],
    ['bot/connectors', {}, 'Bot connector reader'],
    ['bot/feedback', {}, 'Bot feedback reader'],
    ['bot/feedback-log', { offset: 0, digest: null }, 'Bot feedback log reader'],
    ['bot/secrets', { after: '', limit: 50 }, 'Bot secrets reader'],
    ['bot/capability-library', { after: '', limit: 20 }, 'Bot capability library reader'],
    ['bot/folders', { botId, path: null }, 'Bot folder reader'],
    ['bot/avatar', { botId, offset: 0 }, 'Bot avatar reader'],
    ['bot/attachment-preview', { ...messageAttachment, offset: 0 }, 'Bot attachment preview reader'],
    ['bot/attachment-download-open', messageAttachment, 'Bot attachment download'],
    ['bot/attachment-download-read', { transferId: '11111111-1111-4111-8111-111111111111', offset: 0 }, 'Bot attachment download'],
  ] as const)('refuses %s when its dedicated Worker reader is unavailable', async (endpoint, args, reader) => {
    const invoke = vi.fn()
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [])
    await expect(executor.execute(endpoint, { args }, new AbortController().signal))
      .rejects.toThrow(`desktop remote UI: ${reader} unavailable`)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('routes bounded feedback, Secrets metadata and capability pages through their dedicated Worker readers', async () => {
    const invoke = vi.fn()
    const logBytes = Buffer.from('x'.repeat(48_000) + 'tail')
    const logArgs = { offset: 48_000, digest: createHash('sha256').update(logBytes).digest('hex') }
    const log = { digest: logArgs.digest, total: logBytes.length,
      chunk: logBytes.subarray(logArgs.offset).toString('base64'), nextOffset: null }
    const secret = { name: 'API_KEY', purpose: 'build', scope: 'all', requestedBy: null,
      createdAt: 1, updatedAt: 2, lastUsedAt: null }
    const secrets = { entries: [secret], nextCursor: null }
    const capabilities = { revision: 4, entries: [], nextCursor: null }
    const readLog = vi.fn(async (): Promise<unknown> => log)
    const readSecrets = vi.fn(async (): Promise<unknown> => secrets)
    const readCapabilities = vi.fn(async (): Promise<unknown> => capabilities)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, readLog, readSecrets, readCapabilities)
    const signal = new AbortController().signal
    const reads = [
      ['bot/feedback-log', logArgs, readLog, log, { ...log, digest: 'f'.repeat(64) }, 'invalid_bot_feedback_log_result'],
      ['bot/secrets', { after: '', limit: 50 }, readSecrets, secrets,
        { ...secrets, entries: [{ ...secret, value: 'fixture-secret' }] }, 'invalid_bot_secrets_result'],
      ['bot/capability-library', { after: '', limit: 20 }, readCapabilities, capabilities,
        { ...capabilities, nextCursor: 'different-page' }, 'invalid_bot_capabilities_result'],
    ] as const
    for (const [endpoint, args, read, value, invalid, error] of reads) {
      await expect(executor.execute(endpoint, { args }, signal)).resolves.toEqual(value)
      expect(read).toHaveBeenCalledWith(args, signal)
      read.mockResolvedValueOnce(invalid)
      await expect(executor.execute(endpoint, { args }, signal)).rejects.toThrow(error)
    }
    const cancelled = new AbortController()
    readLog.mockImplementationOnce(async () => {
      cancelled.abort(Error('read cancelled'))
      return log
    })
    await expect(executor.execute('bot/feedback-log', { args: logArgs }, cancelled.signal)).rejects.toThrow('read cancelled')
    expect(invoke).not.toHaveBeenCalled()
  })

  it('reads only an existing Bot own-chat selection and never invokes the generic gateway', async () => {
    const invoke = vi.fn(), read = vi.fn(async () => ({ revision: 4, defaultBotId: 'z',
      bot: { botId: 'z', actorRef: 'deepseek-bot:z', displayName: 'Main Bot', sessionId: 'current-part' } }))
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [], read)
    const signal = new AbortController().signal
    expect(await executor.execute('bot/chat', { args: { botId: null } }, signal)).toEqual(await read())
    expect(read).toHaveBeenCalledWith(null, signal)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/chat', { args: { botId: null, sessionId: 'other' } }, signal)).rejects.toThrow()
    await expect(executor.execute('bot', { args: { endpoint: 'state' } }, signal)).rejects.toThrow('endpoint denied')
    read.mockResolvedValueOnce({ revision: 4, defaultBotId: 'z', bot: { botId: 'other', actorRef: 'deepseek-bot:other', displayName: 'Other', sessionId: 's' } })
    await expect(executor.execute('bot/chat', { args: { botId: null } }, signal)).rejects.toThrow('invalid_bot_chat_result')
    await expect(new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [])
      .execute('bot/chat', { args: { botId: null } }, signal)).rejects.toThrow()
  })
  it('reads only bounded Bot room summaries from the installed plugin service', async () => {
    const invoke = vi.fn(), read = vi.fn(async (): Promise<unknown> => ({ revision: 4, rooms: [
      { roomId: 'room-1', displayName: 'Planning', botCount: 2, pinned: false, hidden: false }], nextCursor: null }))
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [], undefined, read)
    const signal = new AbortController().signal
    expect(await executor.execute('bot/rooms', { args: { afterRoomId: '', limit: 1 } }, signal)).toEqual(await read())
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/rooms', { args: { afterRoomId: '', limit: 1, profileId: 'other' } }, signal))
      .rejects.toThrow()
    read.mockResolvedValueOnce({ revision: 4, rooms: [{ roomId: 'room-1', displayName: 'Planning',
      botCount: 2, pinned: false, hidden: false, private: 'data' }], nextCursor: null })
    await expect(executor.execute('bot/rooms', { args: { afterRoomId: '', limit: 1 } }, signal))
      .rejects.toThrow('invalid_bot_room_list_result')
  })
  it('reads only bounded room history and rejects substituted plugin content', async () => {
    const invoke = vi.fn()
    const page = { roomId: 'room-1', revision: 7, oldestSeq: 1, latestSeq: 1,
      truncatedBefore: false, messages: [{ seq: 1, authorKind: 'bot', authorName: 'Design',
        authorRef: 'design', kind: null, text: 'plan', time: null, attachments: [] }], nextCursor: null }
    const read = vi.fn(async (): Promise<unknown> => page)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [], undefined, undefined, read)
    const signal = new AbortController().signal
    expect(await executor.execute('bot/room-history', { args: { roomId: 'room-1', afterSeq: 0, limit: 1 } }, signal))
      .toEqual(page)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/room-history', { args: { roomId: 'room-1', afterSeq: 0,
      limit: 1, accountSubject: 'other' } }, signal)).rejects.toThrow()
    read.mockResolvedValueOnce({ ...page, messages: [{ ...page.messages[0], private: 'data' }] })
    await expect(executor.execute('bot/room-history', { args: { roomId: 'room-1', afterSeq: 0, limit: 1 } }, signal))
      .rejects.toThrow('invalid_bot_room_history_result')
  })
  it('reads exact owner room settings and rejects injected plugin state', async () => {
    const invoke = vi.fn()
    const details = { roomId: 'room-1', revision: 7, displayName: 'Planning', notice: 'Review',
      replyMode: 'admin', relayLimit: 5, permissionPreset: null, permissionChoices: null, adminBotId: 'main',
      members: [{ botId: 'main', displayName: 'Main' }] }
    const read = vi.fn(async (): Promise<unknown> => details)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [], undefined,
      undefined, undefined, read)
    const signal = new AbortController().signal
    await expect(executor.execute('bot/room-details', { args: { roomId: 'room-1' } }, signal))
      .resolves.toEqual(details)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/room-details', { args: { roomId: 'room-1', profileId: 'other' } }, signal))
      .rejects.toThrow('invalid_bot_room_details_request')
    read.mockResolvedValueOnce({ ...details, workDir: '/private' })
    await expect(executor.execute('bot/room-details', { args: { roomId: 'room-1' } }, signal))
      .rejects.toThrow('invalid_bot_room_details_result')
  })
  it('reads bounded owner Bot settings without invoking the generic Profile gateway', async () => {
    const invoke = vi.fn()
    const settings = { botId: 'main', revision: 7, name: 'Main', role: 'Coordinator',
      instructions: 'Coordinate', color: 'deepseek', avatarShape: 'whale', hasAvatarImage: false,
      model: 'provider/model', appliedModel: null, effort: null, workDir: '/team',
      isMain: true, isPrimary: true, pinned: true, hidden: false, capabilityChoices: [] }
    const read = vi.fn(async (): Promise<unknown> => settings)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, read)
    const signal = new AbortController().signal
    await expect(executor.execute('bot/settings', { args: { botId: 'main' } }, signal)).resolves.toEqual(settings)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/settings', { args: { botId: 'main', account: 'other' } }, signal))
      .rejects.toThrow('invalid_bot_settings_request')
    read.mockResolvedValueOnce({ ...settings, secret: 'hidden' })
    await expect(executor.execute('bot/settings', { args: { botId: 'main' } }, signal))
      .rejects.toThrow('invalid_bot_settings_result')
  })
  it('reads a bounded Bot memory page without invoking the generic Profile gateway', async () => {
    const invoke = vi.fn()
    const page = { botId: 'main', available: true, total: 1,
      entries: [{ scope: 'own', topic: null, text: 'Remember this', added: null,
        by: null, source: null }], nextCursor: null,
      sizes: { own: 20, team: 0 }, limits: { main: 4000 },
      summary: null, fresh: false, summarizing: true, error: null }
    const read = vi.fn(async (): Promise<unknown> => page)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, read)
    const signal = new AbortController().signal
    const args = { botId: 'main', cursor: null, limit: 20, summarize: true }
    await expect(executor.execute('bot/memory', { args }, signal)).resolves.toEqual(page)
    expect(read).toHaveBeenCalledWith(args, signal)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/memory', { args: { ...args, profileId: 'other' } }, signal))
      .rejects.toThrow('invalid_bot_memory_request')
    read.mockResolvedValueOnce({ ...page, entries: [{ ...page.entries[0], secret: 'private' }] })
    await expect(executor.execute('bot/memory', { args }, signal))
      .rejects.toThrow('invalid_bot_memory_result')
  })
  it('routes group memory only to its dedicated plugin reader', async () => {
    const invoke = vi.fn()
    const args = { roomId: 'room-1', cursor: null, limit: 12, summarize: true }
    const page = { roomId: 'room-1', available: false }
    const read = vi.fn(async () => page)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, read)
    const signal = new AbortController().signal
    await expect(executor.execute('bot/room-memory', { args }, signal)).resolves.toEqual(page)
    expect(read).toHaveBeenCalledWith(args, signal)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/room-memory', { args: { ...args, profile: 'other' } }, signal))
      .rejects.toThrow('invalid_bot_room_memory_request')
  })
  it('routes Bot schedules only to their dedicated plugin reader', async () => {
    const invoke = vi.fn()
    const args = { cursor: null, limit: 20 }
    const page = { available: false, total: 0, tasks: [], nextCursor: null }
    const read = vi.fn(async () => page)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, read)
    const signal = new AbortController().signal
    await expect(executor.execute('bot/schedules', { args }, signal)).resolves.toEqual(page)
    expect(read).toHaveBeenCalledWith(args, signal)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/schedules', { args: { ...args, account: 'other' } }, signal))
      .rejects.toThrow('invalid_bot_schedules_request')
  })
  it('routes one task delivery page through its dedicated bounded reader', async () => {
    const invoke = vi.fn()
    const args = { sessionId: 'bot-session', id: 'task-1', limit: 20, before: null }
    const page = { available: false, sessionId: args.sessionId, id: args.id, code: null,
      records: [], nextBefore: null, earlierRecordsUnavailable: false,
      earlierRecordsPruned: false, retention: null }
    const read = vi.fn(async () => page)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, read)
    const signal = new AbortController().signal
    await expect(executor.execute('bot/schedule-history', { args }, signal)).resolves.toEqual(page)
    expect(read).toHaveBeenCalledWith(args, signal)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/schedule-history', { args: { ...args, account: 'other' } }, signal))
      .rejects.toThrow('invalid_bot_schedule_history_request')
  })
  it('reads fixed native About state through its dedicated updater reader', async () => {
    const invoke = vi.fn()
    const page = { bot: { name: 'ds-bot', current: '0.2.24', latest: null, source: 'git',
      notesUrl: null, repoUrl: null, enabled: true, checkedAt: 0, phase: 'idle',
      installed: null, error: null, available: false }, dsh: null }
    const read = vi.fn(async () => page)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, read)
    const signal = new AbortController().signal
    await expect(executor.execute('bot/about', { args: { fresh: true } }, signal)).resolves.toEqual(page)
    expect(read).toHaveBeenCalledWith({ fresh: true }, signal)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/about', { args: { fresh: true, profile: 'other' } }, signal))
      .rejects.toThrow('invalid_bot_about_request')
  })
  it('reads bounded native usage through its dedicated ledger reader', async () => {
    const invoke = vi.fn()
    const args = { rangeDays: 7, timeZone: 'UTC', cursor: null, limit: 20 }
    const page = { rangeDays: 7, timeZone: 'UTC', now: '2026-11-12 10', scanning: false,
      totals: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 },
      rows: [], nextCursor: null }
    const read = vi.fn(async () => page)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, read)
    const signal = new AbortController().signal
    await expect(executor.execute('bot/usage', { args }, signal)).resolves.toEqual(page)
    expect(read).toHaveBeenCalledWith(args, signal)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/usage', { args: { ...args, profileId: 'other' } }, signal))
      .rejects.toThrow('invalid_bot_usage_request')
  })
  it('reads shared general preferences only through the verified Bot service', async () => {
    const invoke = vi.fn()
    const page = { revision: 4, theme: 'paper', accent: null, motion: 'quiet', width: 92,
      teamWorkspace: '/team' }
    const read = vi.fn(async () => page)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, read)
    const signal = new AbortController().signal
    await expect(executor.execute('bot/general', { args: {} }, signal)).resolves.toEqual(page)
    expect(read).toHaveBeenCalledWith({}, signal)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/general', { args: { profileId: 'other' } }, signal))
      .rejects.toThrow('invalid_bot_general_request')
  })
  it('reads model providers only through the verified credential-free Bot service', async () => {
    const invoke = vi.fn()
    const directory = { available: true, providers: [{ id: 'openai', name: 'OpenAI',
      models: [{ ref: 'openai/gpt', name: 'GPT' }], key: { configured: true, writable: true },
      removable: false, custom: false, hasError: false }], addable: [],
    protocols: ['openai-responses'] }
    const read = vi.fn(async () => directory)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, read)
    const signal = new AbortController().signal
    await expect(executor.execute('bot/providers', { args: {} }, signal)).resolves.toEqual(directory)
    expect(read).toHaveBeenCalledWith({}, signal)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/providers', { args: { profileId: 'other' } }, signal))
      .rejects.toThrow('invalid_bot_providers_request')
    read.mockResolvedValueOnce({ ...directory, token: 'private' } as never)
    await expect(executor.execute('bot/providers', { args: {} }, signal)).rejects.toThrow()
  })
  it('reads GitHub connector only through the verified credential-free Bot service', async () => {
    const invoke = vi.fn()
    const directory = { connectors: [{ id: 'github', name: 'GitHub', state: 'ready',
      account: 'alice', hasError: false }] }
    const read = vi.fn(async () => directory)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, read)
    const signal = new AbortController().signal
    await expect(executor.execute('bot/connectors', { args: {} }, signal)).resolves.toEqual(directory)
    expect(read).toHaveBeenCalledWith({}, signal)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/connectors', { args: { profileId: 'other' } }, signal))
      .rejects.toThrow('invalid_bot_connectors_request')
    read.mockResolvedValueOnce({ ...directory, token: 'private' } as never)
    await expect(executor.execute('bot/connectors', { args: {} }, signal)).rejects.toThrow()
  })
  it('reads redacted Feedback report only through the verified credential-free Bot service', async () => {
    const invoke = vi.fn()
    const directory = { total: 1, entries: [{ time: 1700000000000, level: 'error', source: 'host', text: 'Connection failed', code: null }], markdown: 'Redacted report', markdownTruncated: false, issuesUrl: 'https://github.com/Fei2411/DeepSeek-Bot/issues/new' }
    const read = vi.fn(async () => directory)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, read)
    const signal = new AbortController().signal
    await expect(executor.execute('bot/feedback', { args: {} }, signal)).resolves.toEqual(directory)
    expect(read).toHaveBeenCalledWith({}, signal)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/feedback', { args: { profileId: 'other' } }, signal))
      .rejects.toThrow('invalid_bot_feedback_request')
    read.mockResolvedValueOnce({ ...directory, token: 'private' } as never)
    await expect(executor.execute('bot/feedback', { args: {} }, signal)).rejects.toThrow()
  })
  it('reads bounded owner Bot folders without invoking the generic Profile gateway', async () => {
    const invoke = vi.fn()
    const places = { botId: 'main', kind: 'places', team: '/team', canBrowse: true,
      folders: [{ path: '/project', title: 'Project' }], truncated: false }
    const read = vi.fn(async (): Promise<unknown> => places)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, undefined, read)
    const signal = new AbortController().signal
    await expect(executor.execute('bot/folders', { args: { botId: 'main', path: null } }, signal))
      .resolves.toEqual(places)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/folders', { args: { botId: 'main', path: null,
      account: 'other' } }, signal)).rejects.toThrow('invalid_bot_folders_request')
    read.mockResolvedValueOnce({ ...places, secret: 'hidden' })
    await expect(executor.execute('bot/folders', { args: { botId: 'main', path: null } }, signal))
      .rejects.toThrow('invalid_bot_folders_result')
  })
  it('reads bounded Bot avatar slices from the plugin service only', async () => {
    const invoke = vi.fn()
    const chunk = 'data:image/png;base64,AA=='
    const value = { botId: 'main', totalBytes: chunk.length, offset: 0,
      sha256: 'a'.repeat(64), chunk, hasMore: false }
    const read = vi.fn(async (): Promise<unknown> => value)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, undefined, undefined, read)
    const signal = new AbortController().signal
    await expect(executor.execute('bot/avatar', { args: { botId: 'main', offset: 0 } }, signal))
      .resolves.toEqual(value)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/avatar', { args: { botId: 'main', offset: 1 } }, signal))
      .rejects.toThrow('invalid_bot_avatar_request')
    read.mockResolvedValueOnce({ ...value, botId: 'other' })
    await expect(executor.execute('bot/avatar', { args: { botId: 'main', offset: 0 } }, signal))
      .rejects.toThrow('invalid_bot_avatar_result')
  })
  it('reads only correlated Bot attachment preview chunks from the plugin service', async () => {
    const invoke = vi.fn()
    const args = { botId: 'main', sessionId: 'own-main', eventSeq: 7,
      attachmentId: `sha256:${'a'.repeat(64)}`, offset: 0 }
    const value = { ...args, name: 'report.txt', total: 6, sha256: 'b'.repeat(64),
      chunk: 'report', hasMore: false, whole: true }
    const read = vi.fn(async (): Promise<unknown> => value)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, read)
    const signal = new AbortController().signal
    await expect(executor.execute('bot/attachment-preview', { args }, signal)).resolves.toEqual(value)
    expect(invoke).not.toHaveBeenCalled()
    await expect(executor.execute('bot/attachment-preview', { args: { ...args, eventSeq: 0 } }, signal))
      .rejects.toThrow('invalid_bot_attachment_preview_request')
    read.mockResolvedValueOnce({ ...value, sessionId: 'foreign' })
    await expect(executor.execute('bot/attachment-preview', { args }, signal))
      .rejects.toThrow('invalid_bot_attachment_preview_result')
  })
  it('opens a message-bound original Bot attachment and validates each byte chunk', async () => {
    const invoke = vi.fn()
    const args = { botId: 'main', sessionId: 'own-main', eventSeq: 7,
      attachmentId: `sha256:${'a'.repeat(64)}` }
    const transferId = '11111111-1111-4111-8111-111111111111'
    const open = vi.fn(async (): Promise<unknown> => ({ transferId,
      attachmentId: args.attachmentId, name: 'source.bin', bytes: 3 }))
    const read = vi.fn(async (): Promise<unknown> => ({ transferId, offset: 0,
      bytes: 3, chunk: Buffer.from('abc').toString('base64'), hasMore: false }))
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [],
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, open, read)
    const signal = new AbortController().signal
    await expect(executor.execute('bot/attachment-download-open', { args }, signal))
      .resolves.toEqual(await open())
    await expect(executor.execute('bot/attachment-download-read',
      { args: { transferId, offset: 0 } }, signal)).resolves.toEqual(await read())
    expect(invoke).not.toHaveBeenCalled()
    open.mockResolvedValueOnce({ transferId, attachmentId: args.attachmentId,
      name: '../secret', bytes: 3 })
    await expect(executor.execute('bot/attachment-download-open', { args }, signal))
      .rejects.toThrow('invalid_bot_attachment_download_result')
    read.mockResolvedValueOnce({ transferId, offset: 0, bytes: 3, chunk: '!', hasMore: false })
    await expect(executor.execute('bot/attachment-download-read',
      { args: { transferId, offset: 0 } }, signal)).rejects.toThrow('invalid_bot_attachment_download_result')
  })
  it('preserves an absent Bot provider and suppresses chat replies after cancellation', async () => {
    const read = vi.fn(async () => null)
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke: vi.fn() }), () => [], read)
    const controller = new AbortController()
    await expect(executor.execute('bot/chat', { args: { botId: null } }, controller.signal)).resolves.toBeNull()
    controller.abort()
    await expect(executor.execute('bot/chat', { args: { botId: null } }, controller.signal)).rejects.toThrow()
    expect(read).toHaveBeenCalledOnce()
    const late = new AbortController()
    const delayed = new DesktopRemoteUiExecutor(gatewayFixture({ invoke: vi.fn() }), () => [], async () => {
      late.abort(); return { revision: 0, defaultBotId: null, bot: null }
    })
    await expect(delayed.execute('bot/chat', { args: { botId: null } }, late.signal)).rejects.toThrow()
  })
  it.each(['close', 'write-failure', 'server-ended'])('keeps an idle private stream alive and releases its timer on settlement (%s)', async (settlement) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const token = 'A'.repeat(43)
    const body = Buffer.from(JSON.stringify({ endpoint: 'workspace/follow', payload: { args: {} } }))
    const req = { method: 'POST', headers: { authorization: `Bearer ${token}` },
      async *[Symbol.asyncIterator]() { yield body } } as IncomingMessage
    let ready!: () => void
    const opened = new Promise<void>((resolve) => { ready = resolve })
    const res = Object.assign(new EventEmitter(), {
      destroyed: false, writableEnded: false, headersSent: false, writableNeedDrain: true,
      write: vi.fn(() => true),
      writeHead() { this.headersSent = true; ready(); return this },
      end() { this.writableEnded = true; return this },
      destroy() { this.destroyed = true; return this },
    })
    const running = handleDesktopRemoteUiStreamRequest(req, responseFixture(res), token,
      async (_endpoint, _payload, signal) => (async function* () {
        await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
      })())
    try {
      await opened
      await vi.advanceTimersByTimeAsync(30_000)
      expect(res.write).not.toHaveBeenCalled()
      res.writableNeedDrain = false
      if (settlement === 'write-failure') res.write.mockImplementation(() => { throw new Error('closed transport') })
      if (settlement === 'server-ended') res.end()
      await vi.advanceTimersByTimeAsync(30_000)
      if (settlement === 'server-ended') expect(res.write).not.toHaveBeenCalled()
      else expect(res.write).toHaveBeenCalledWith('{"type":"heartbeat"}\n')
      if (settlement === 'write-failure') expect(res.destroyed).toBe(true)
      else res.emit('close')
      await running
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      res.emit('close')
      await running
      vi.useRealTimers()
    }
  })

  it('does not rewrite ended private responses and bounds JSON results', () => {
    const open = { writableEnded: false, destroyed: false, writeHead: vi.fn().mockReturnThis(), end: vi.fn() }
    rejectDesktopRemotePrivateRequest(responseFixture(open))
    expect(open.writeHead).toHaveBeenCalledWith(422, { 'cache-control': 'no-store' })
    expect(open.end).toHaveBeenCalledOnce()
    const ended = { writableEnded: true, destroyed: false, writeHead: vi.fn() }
    rejectDesktopRemotePrivateRequest(responseFixture(ended))
    expect(ended.writeHead).not.toHaveBeenCalled()
    const destroyed = { writableEnded: false, destroyed: true, writeHead: vi.fn() }
    rejectDesktopRemotePrivateRequest(responseFixture(destroyed))
    expect(destroyed.writeHead).not.toHaveBeenCalled()
    expect(() => { writeDesktopRemotePrivateResult(responseFixture(ended), 'x'.repeat(512 * 1024)) })
      .toThrow('result too large')
  })

  it('handles malformed input, early disconnect, and failed terminal writes', async () => {
    const token = 'A'.repeat(43)
    const body = Buffer.from(JSON.stringify({ endpoint: 'session/follow', payload: { args: { request: {
      address: { kind: 'session', sessionId: 'session-1' },
    } } } }))
    const request = (chunks: unknown[]) => ({
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
    }) as IncomingMessage
    const response = () => {
      const res = Object.assign(new EventEmitter(), {
        destroyed: false, writableEnded: false, headersSent: false, status: 0,
        write: vi.fn(() => true),
        writeHead(status: number) { this.status = status; this.headersSent = true; return this },
        end() { this.writableEnded = true; return this },
        destroy() { this.destroyed = true; return this },
      })
      return res
    }
    const invalid = response()
    await handleDesktopRemoteUiStreamRequest(request(['not bytes']), responseFixture(invalid),
      token, async () => { throw new Error('unexpected open') })
    expect(invalid.status).toBe(422)

    const disconnected = response()
    await handleDesktopRemoteUiStreamRequest(request([body]), responseFixture(disconnected),
      token, async () => (async function* () { disconnected.emit('close') })())
    expect(disconnected.status).toBe(200)
    expect(disconnected.write).not.toHaveBeenCalled()
    expect(disconnected.writableEnded).toBe(false)

    const destroyed = response()
    await handleDesktopRemoteUiStreamRequest(request([body]), responseFixture(destroyed),
      token, async () => { destroyed.destroy(); throw new Error('closed') })
    expect(destroyed.status).toBe(0)

    const ended = response()
    await handleDesktopRemoteUiStreamRequest(request([body]), responseFixture(ended),
      token, async () => { ended.end(); throw new Error('ended') })
    expect(ended.status).toBe(0)

    const failed = response()
    failed.write.mockImplementation(() => { throw new Error('write failed') })
    await handleDesktopRemoteUiStreamRequest(request([body]), responseFixture(failed),
      token, async () => (async function* () { throw new Error('gateway failed') })())
    expect(failed.status).toBe(200)
    expect(failed.destroyed).toBe(true)
  })

  it('bounds NDJSON events and waits for writer drain or close', async () => {
    const writer = new EventEmitter() as EventEmitter & { write: ReturnType<typeof vi.fn> }
    writer.write = vi.fn(() => true)
    const res = responseFixture(writer)
    await writeDesktopRemoteUiStreamLine(res, { type: 'end' })
    expect(writer.write).toHaveBeenCalledWith('{"type":"end"}\n')
    await expect(writeDesktopRemoteUiStreamLine(res, { value: 'x'.repeat(512 * 1024) }))
      .rejects.toThrow('stream item too large')
    writer.write.mockReturnValue(false)
    const drained = writeDesktopRemoteUiStreamLine(res, { type: 'end' })
    writer.emit('drain')
    await expect(drained).resolves.toBeUndefined()
    expect(writer.listenerCount('close')).toBe(0)
    const closed = writeDesktopRemoteUiStreamLine(res, { type: 'end' })
    writer.emit('close')
    await expect(closed).rejects.toThrow('stream closed')
    expect(writer.listenerCount('drain')).toBe(0)
  })

  it('streams one complete large Session list and rejects extra selectors', async () => {
    const value = { items: Array.from({ length: 94 }, (_, i) => ({
      sessionId: `session-${i}`, updatedAt: 1, projections: { values: { title: '摘要🌟'.repeat(300) } },
    })) }
    expect(Buffer.byteLength(JSON.stringify(value))).toBeGreaterThan(64 * 1024)
    const invoke = vi.fn(async () => value)
    const executor = new DesktopRemoteUiStreamExecutor(gatewayFixture({ invoke }))
    const signal = new AbortController().signal
    const values = []
    for await (const item of await executor.open('session/list', { args: {} }, signal)) values.push(item)
    expect(values).toEqual([value])
    expect(invoke).toHaveBeenCalledWith({ namespace: 'session', method: 'list', args: { _request: {} }, signal })
    for (const invalid of [null, {}, { args: null }, { args: [] }, { args: { path: '/other' } }, { args: {}, extra: true }]) {
      await expect(executor.open('session/list', invalid, signal)).rejects.toThrow('invalid payload')
    }
    expect(invoke).toHaveBeenCalledOnce()
  })

  it('opens only a bounded native Session follow request', async () => {
    const stream = vi.fn(async () => (async function* () { yield { type: 'snapshot' } })())
    const executor = new DesktopRemoteUiStreamExecutor(gatewayFixture({ stream }))
    const signal = new AbortController().signal
    const payload = { args: { request: { address: { kind: 'session', sessionId: 'session-1' },
      maxMessages: 500, assistantStream: true, turnWindow: { minMessages: 50, minTurns: 2 } } } }
    const opened = await executor.open('session/follow', payload, signal)
    const iterator = opened[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toEqual({ value: { type: 'snapshot' }, done: false })
    expect(stream).toHaveBeenCalledWith({ namespace: 'session', method: 'follow', args: payload.args, signal })
    await expect(executor.open('session/prompt', payload, signal)).rejects.toThrow('endpoint denied')
    await expect(executor.open('session/follow', { args: { request: { address: {
      kind: 'session', sessionId: '' } } } }, signal)).rejects.toThrow('invalid payload')
    expect(stream).toHaveBeenCalledOnce()
    for (const invalid of [null, {}, { args: null }, { args: {} }, { args: { request: null } },
      ...[null, [], {}, { minMessages: 50 }, { minMessages: 0, minTurns: 2 },
        { minMessages: 501, minTurns: 2 }, { minMessages: 50, minTurns: 0 },
        { minMessages: 50, minTurns: 1.5 }, { minMessages: 50, minTurns: Number.MAX_SAFE_INTEGER + 1 },
        { minMessages: 50, minTurns: 2, path: '/tmp' }].map(turnWindow => ({ args: { request: {
        ...payload.args.request, turnWindow,
      } } })),
      { args: { request: { address: payload.args.request.address,
        turnWindow: { minMessages: 51, minTurns: 2 } } } },
      { args: { request: { address: { kind: 'session', sessionId: 'session-1' }, extra: true } } },
      { args: { request: { address: null } } },
      { args: { request: { address: { kind: 'session', sessionId: 1 } } } },
      { args: { request: { address: { kind: 'session', sessionId: 'session-1', path: '/tmp' } } } },
      { args: { request: { address: { kind: 'subagent', parentSessionId: 'parent', childSessionId: 'child' } } } },
      { args: { request: { address: { kind: 'subagent', parentSessionId: 1,
        childSessionId: 'child', mode: 'one-shot' } } } },
      { args: { request: { address: { kind: 'subagent', parentSessionId: '',
        childSessionId: 'child', mode: 'one-shot' } } } },
      { args: { request: { address: { kind: 'subagent', parentSessionId: 'parent',
        childSessionId: 1, mode: 'one-shot' } } } },
      { args: { request: { address: { kind: 'subagent', parentSessionId: 'parent',
        childSessionId: '', mode: 'one-shot' } } } },
      { args: { request: { address: { kind: 'subagent', parentSessionId: 'parent',
        childSessionId: 'child', mode: 'invalid' } } } },
      ...[null, 1.5, 0, 501].map(maxMessages => ({ args: { request: {
        address: { kind: 'session', sessionId: 'session-1' }, maxMessages,
      } } })),
      { args: { request: { address: { kind: 'session', sessionId: 'session-1' }, assistantStream: false } } },
    ]) await expect(executor.open('session/follow', invalid, signal)).rejects.toThrow('invalid payload')
    await expect(executor.open('session/follow', { args: { request: { address: { kind: 'subagent',
      parentSessionId: 'parent', childSessionId: 'child', mode: 'continuable' } } } }, signal))
      .resolves.toBeDefined()
    expect(stream).toHaveBeenCalledTimes(2)
  })

  it('opens only issued terminal permits through the same Profile manager', async () => {
    const signal = new AbortController().signal
    const stream = vi.fn(async () => (async function* () { yield { type: 'retained' } })())
    const gateway = gatewayFixture({ stream })
    const control = new DesktopSessionControl()
    const state = control.acquire('s', { kind: 'remote', id: '123e4567-e89b-42d3-a456-426614174001' }, { takeover: false })
    if (!('claim' in state)) throw new Error('missing claim')
    const manager = new DesktopRemoteTerminalStreams(control)
    const permit = manager.issue({ operation: 'terminal.apply', command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      session_id: 's', control: { controller_id: state.claim.id, generation: state.claim.generation, epoch: state.claim.epoch },
      request: { sessionId: 's', method: 'retain', args: { sessionId: 's', id: 't' } } })
    const executor = new DesktopRemoteUiStreamExecutor(gateway, undefined, undefined, manager)
    const items: unknown[] = []
    for await (const value of await executor.open('terminal/stream', { args: permit }, signal)) items.push(value)
    expect(items).toEqual([{ type: 'retained' }])
    await expect(executor.open('terminal/stream', { args: { grantId: 'bad' } }, signal)).rejects.toThrow('unavailable')
    await expect(new DesktopRemoteUiStreamExecutor(gateway).open('terminal/stream', { args: permit }, signal)).rejects.toThrow('unavailable')
    expect(stream).toHaveBeenCalledOnce()
  })
  it('reads terminal lists and launch choices without acquiring Session control', async () => {
    const invoke = vi.fn(async () => [])
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [])
    const signal = new AbortController().signal
    for (const [method, args] of [
      ['environment', { agentId: 's' }], ['shells', { agentId: 's' }], ['list', { sessionId: 's' }],
    ] as const) {
      await expect(executor.execute('terminal/' + method, { args }, signal)).resolves.toEqual([])
      expect(invoke).toHaveBeenLastCalledWith({ namespace: 'terminal', method, args, signal })
    }
    for (const args of [{ agentId: 's', profile: 'other' }, { agentId: '../other' }, { sessionId: 's', path: '/' }]) {
      await expect(executor.execute('terminal/list', { args }, signal)).rejects.toThrow('invalid terminal payload')
    }
    expect(invoke).toHaveBeenCalledTimes(3)
  })
  it('keeps file observations scoped and cancellation owned by the caller', async () => {
    const stream = vi.fn(async () => (async function* () { yield { type: 'ready' } })())
    const executor = new DesktopRemoteUiStreamExecutor(gatewayFixture({ stream }))
    const signal = new AbortController().signal
    const payload = { args: { workspaceFileScopeId: 'session-1', path: 'file.txt' } }
    const opened = await executor.open('workspaceFiles/changes', payload, signal)
    await expect(opened[Symbol.asyncIterator]().next()).resolves.toEqual({ done: false, value: { type: 'ready' } })
    expect(stream).toHaveBeenCalledExactlyOnceWith({ namespace: 'workspaceFiles', method: 'changes', args: payload.args, signal })
    await expect(executor.open('workspaceFiles/changes', { args: { ...payload.args, profile: 'other' } }, signal)).rejects.toThrow('invalid file observation')
    expect(stream).toHaveBeenCalledOnce()
  })

  it('forwards only validated file reads to the composed Connection handler', async () => {
    const read = vi.fn(async () => Response.json({ value: 'file' }))
    const gateway = gatewayFixture({})
    const executor = new DesktopRemoteUiStreamExecutor(gateway, undefined, read)
    const signal = new AbortController().signal
    const payload = { args: { endpoint: 'workspaceFiles/stat', rpcId: 'file-rpc',
      args: { workspaceFileScopeId: 'session-1', path: 'file.txt' } } }
    const items: unknown[] = []
    for await (const value of await executor.open('workbench/read', payload, signal)) items.push(value)
    expect(items[0]).toEqual({ type: 'head', contentType: 'application/json' })
    expect(items.at(-1)).toEqual({ type: 'complete', totalBytes: 16 })
    expect(read).toHaveBeenCalledOnce()
    await expect(executor.open('workbench/read', { args: {} }, signal)).rejects.toThrow('file read unavailable')
    await expect(new DesktopRemoteUiStreamExecutor(gateway).open('workbench/read', payload, signal)).rejects.toThrow('file read unavailable')
  })

  it('opens a Workspace baseline stream only with empty arguments', async () => {
    const stream = vi.fn(async () => (async function* () { yield { type: 'baseline', value: { items: [] } } })())
    const executor = new DesktopRemoteUiStreamExecutor(gatewayFixture({ stream }))
    const signal = new AbortController().signal
    const opened = await executor.open('workspace/follow', { args: {} }, signal)
    await expect(opened[Symbol.asyncIterator]().next()).resolves.toEqual({
      value: { type: 'baseline', value: { items: [] } }, done: false,
    })
    expect(stream).toHaveBeenCalledWith({ namespace: 'workspace', method: 'follow', args: {}, signal })
    await expect(executor.open('workspace/follow', { args: { path: '/tmp' } }, signal)).rejects.toThrow('invalid payload')
  })

  it('opens native events without approval tracking only for empty arguments', async () => {
    const native = (async function* () { yield { type: 'ready', clientId: 'client-1' } })()
    const open = vi.fn(async (_endpoint: string, _payload: unknown, uplink: AsyncIterable<unknown>) => {
      expect(await uplink[Symbol.asyncIterator]().next()).toEqual({ done: true, value: undefined })
      return native
    })
    const executor = new DesktopRemoteUiStreamExecutor(gatewayFixture({ wireStream: { open } }))
    const signal = new AbortController().signal
    for (const payload of [null, [], {}, { args: null }, { args: [] }, { args: { all: true } }]) {
      await expect(executor.open('$events', payload, signal)).rejects.toThrow('invalid payload')
    }
    const stream = await executor.open('$events', { args: {} }, signal)
    expect(stream).toBe(native)
    expect(open).toHaveBeenCalledWith('$events', { args: {} }, expect.anything(), undefined, signal)
  })

  it('accepts approval results only for a pending event in the same Session', async () => {
    const respondRemoteEvent = vi.fn()
    const gateway = gatewayFixture({ wireStream: { open: vi.fn(async () => (async function* () {
      yield { type: 'ready', clientId: 'client-1', host: { home: '/home/user' } }
      yield { type: 'waterfall', event: 'approval/request', eventId: 'event-1',
        agentId: 'session-1', request: { toolName: 'bash' } }
    })()) }, respondRemoteEvent })
    const approvals = new DesktopRemoteApprovalEvents()
    const executor = new DesktopRemoteUiStreamExecutor(gateway, approvals)
    const source = await executor.open('$events', { args: {} }, new AbortController().signal)
    const iterator = source[Symbol.asyncIterator]()
    await iterator.next()
    await iterator.next()
    const command = { operation: 'remote.event.respond' as const,
      command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      session_id: 'session-1', control: { controller_id: '123e4567-e89b-42d3-a456-426614174001',
        generation: '123e4567-e89b-42d3-a456-426614174002', epoch: 1 },
      client_id: 'client-1', event_id: 'event-1', outcome: 'allowed-once' as const }
    expect(() => { approvals.respond(gateway, { ...command, session_id: 'session-2' }) }).toThrow()
    approvals.respond(gateway, command)
    expect(respondRemoteEvent).toHaveBeenCalledWith({ clientId: 'client-1', eventId: 'event-1',
      outcome: { kind: 'result', value: 'allowed-once' } })
    expect(() => { approvals.respond(gateway, command) }).toThrow()
    await iterator.return?.()
  })

  it('rejects duplicate event generations without invalidating the original owner', async () => {
    const approvals = new DesktopRemoteApprovalEvents()
    const respondRemoteEvent = vi.fn()
    const gateway = gatewayFixture({ respondRemoteEvent })
    const first = approvals.observe((async function* () {
      yield { type: 'ready', clientId: 'client-1' }
      yield { type: 'waterfall', event: 'approval/request', eventId: 'event-1', agentId: 'session-1' }
      yield { type: 'ready', clientId: 'client-2' }
    })())[Symbol.asyncIterator]()
    await first.next()
    await first.next()
    const duplicate = approvals.observe((async function* () {
      yield { type: 'ready', clientId: 'client-1' }
    })())[Symbol.asyncIterator]()
    await expect(duplicate.next()).rejects.toThrow('duplicate approval stream')
    const command = { operation: 'remote.event.respond' as const,
      command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      session_id: 'session-1', control: { controller_id: '123e4567-e89b-42d3-a456-426614174001',
        generation: '123e4567-e89b-42d3-a456-426614174002', epoch: 1 },
      client_id: 'client-1', event_id: 'event-1', outcome: 'next' as const }
    approvals.respond(gateway, command)
    expect(respondRemoteEvent).toHaveBeenCalledWith({ clientId: 'client-1', eventId: 'event-1',
      outcome: { kind: 'next' } })
    await expect(first.next()).rejects.toThrow('duplicate approval stream')
    expect(() => { approvals.respond(gateway, command) }).toThrow()
  })

  it('removes cancelled approvals and bounds pending replies per event generation', async () => {
    const approvals = new DesktopRemoteApprovalEvents()
    const source = approvals.observe((async function* () {
      yield { type: 'ready', clientId: 'client-1' }
      yield { type: 'waterfall', event: 'approval/request', eventId: 'cancelled', agentId: 'session-1' }
      yield { type: 'cancel', eventId: 1 }
      yield { type: 'cancel', eventId: 'cancelled' }
      for (let index = 0; index <= 32; index += 1) {
        yield { type: 'waterfall', event: 'approval/request', eventId: `event-${index}`,
          agentId: 'session-1' }
      }
    })())[Symbol.asyncIterator]()
    await source.next()
    await source.next()
    await source.next()
    await source.next()
    expect(() => { approvals.respond(gatewayFixture({ respondRemoteEvent: vi.fn() }), {
      operation: 'remote.event.respond', command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      session_id: 'session-1', control: { controller_id: '123e4567-e89b-42d3-a456-426614174001',
        generation: '123e4567-e89b-42d3-a456-426614174002', epoch: 1 },
      client_id: 'client-1', event_id: 'cancelled', outcome: 'rejected',
    }) }).toThrow()
    for (let index = 0; index < 32; index += 1) await source.next()
    await expect(source.next()).rejects.toThrow('too many pending approvals')
  })

  it('streams through a private token and rejects browser cookies', async () => {
    const token = 'A'.repeat(43)
    let stopped = false
    const server = createServer((req, res) => {
      void handleDesktopRemoteUiStreamRequest(req, res, token, async (_endpoint, _payload, signal) => (async function* () {
        try {
          yield { type: 'snapshot', cursor: 1 }
          yield { type: 'event', cursor: 2 }
        } finally { stopped = signal.aborted }
      })())
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    try {
      const body = JSON.stringify({ endpoint: 'session/follow', payload: { args: { request: {
        address: { kind: 'session', sessionId: 'session-1' },
      } } } })
      await expect(fetch(origin, { method: 'POST', headers: { cookie: 'dsh-auth=fake' }, body })
        .then(response => response.status)).resolves.toBe(403)
      const response = await fetch(origin, { method: 'POST',
        headers: { authorization: `Bearer ${token}` }, body })
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(JSON.stringify({ type: 'item', value: { type: 'snapshot', cursor: 1 } }) + '\n'
        + JSON.stringify({ type: 'item', value: { type: 'event', cursor: 2 } }) + '\n'
        + JSON.stringify({ type: 'end' }) + '\n')
      expect(stopped).toBe(false)
      const headers = { authorization: `Bearer ${token}` }
      await expect(fetch(origin, { method: 'GET', headers }).then(value => value.status)).resolves.toBe(403)
      await expect(fetch(origin, { method: 'POST', headers: { authorization: `Bearer ${'C'.repeat(43)}` }, body })
        .then(value => value.status)).resolves.toBe(403)
      for (const bad of ['{', '{}', 'x'.repeat(65_537), JSON.stringify({ endpoint: 'session/prompt',
        payload: { args: {} } }), JSON.stringify({ endpoint: 'session/follow', payload: {} })]) {
        await expect(fetch(origin, { method: 'POST', headers, body: bad }).then(value => value.status))
          .resolves.toBe(422)
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => {
        if (error) reject(error)
        else resolve()
      }))
    }
  })

  it('serves a complete Session list through the private HTTP stream and executor', async () => {
    const token = 'L'.repeat(43)
    const value = { items: Array.from({ length: 94 }, (_, index) => ({
      sessionId: `session-${index}`, title: '摘要🌟'.repeat(300),
    })) }
    const invoke = vi.fn(async () => value)
    const executor = new DesktopRemoteUiStreamExecutor(gatewayFixture({ invoke }))
    const server = createServer((req, res) => {
      void handleDesktopRemoteUiStreamRequest(req, res, token, executor.open.bind(executor))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
      const body = JSON.stringify({ endpoint: 'session/list', payload: { args: {} } })
      const denied = await fetch(origin, { method: 'POST', headers: { cookie: 'dsh-auth=fake' }, body })
      expect(denied.status).toBe(403)
      expect(invoke).not.toHaveBeenCalled()
      const response = await fetch(origin, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body })
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(JSON.stringify({ type: 'item', value }) + '\n'
        + JSON.stringify({ type: 'end' }) + '\n')
      expect(invoke).toHaveBeenCalledOnce()
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => {
        if (error) reject(error)
        else resolve()
      }))
    }
  })

  it('rejects malformed Session list, Workspace and event stream requests before opening a native stream', async () => {
    const token = 'A'.repeat(43)
    const open = vi.fn(async () => (async function* () {})())
    const server = createServer((req, res) => {
      void handleDesktopRemoteUiStreamRequest(req, res, token, open)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
      for (const endpoint of ['session/list', 'workspace/follow', '$events']) {
        for (const payload of [null, [], {}, { args: null }, { args: [] }, { args: { all: true } }]) {
          const response = await fetch(origin, { method: 'POST',
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({ endpoint, payload }) })
          expect(response.status).toBe(422)
        }
      }
      expect(open).not.toHaveBeenCalled()
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => {
        if (error) reject(error)
        else resolve()
      }))
    }
  })

  it('admits only scoped terminal and file observation streams over private HTTP', async () => {
    const token = 'A'.repeat(43)
    const open = vi.fn(async () => (async function* () { yield { type: 'ready' } })())
    const server = createServer((req, res) => {
      void handleDesktopRemoteUiStreamRequest(req, res, token, open)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
      const cases = [
        { endpoint: 'terminal/stream', valid: { args: { grantId: '123e4567-e89b-42d3-a456-426614174000' } },
          invalid: { args: { grantId: 'not-a-grant' } } },
        { endpoint: 'workspaceFiles/changes', valid: { args: { workspaceFileScopeId: 'session-1', path: 'file.txt' } },
          invalid: { args: { workspaceFileScopeId: 'session-1', path: 'file.txt', profile: 'other' } } },
      ]
      for (const { endpoint, valid, invalid } of cases) {
        const denied = await fetch(origin, { method: 'POST', headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ endpoint, payload: invalid }) })
        expect(denied.status).toBe(422)
        const admitted = await fetch(origin, { method: 'POST', headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ endpoint, payload: valid }) })
        expect(admitted.status).toBe(200)
        expect(await admitted.text()).toBe(JSON.stringify({ type: 'item', value: { type: 'ready' } }) + '\n'
          + JSON.stringify({ type: 'end' }) + '\n')
      }
      expect(open).toHaveBeenCalledTimes(cases.length)
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => {
        if (error) reject(error)
        else resolve()
      }))
    }
  })

  it('ends a Host stream with a bounded error when the Gateway fails after its first item', async () => {
    const token = 'D'.repeat(43)
    const server = createServer((req, res) => {
      void handleDesktopRemoteUiStreamRequest(req, res, token, async () => (async function* () {
        yield { type: 'snapshot' }
        throw new Error('private detail')
      })())
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    try {
      const response = await fetch(origin, { method: 'POST', headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ endpoint: 'session/follow', payload: { args: { request: {
          address: { kind: 'session', sessionId: 'session-1' },
        } } } }) })
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(JSON.stringify({ type: 'item', value: { type: 'snapshot' } }) + '\n'
        + JSON.stringify({ type: 'error', code: 'dsh_host_unavailable' }) + '\n')
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => {
        if (error) reject(error)
        else resolve()
      }))
    }
  })

  it('cancels the Gateway iterator when its Host HTTP reader disconnects', async () => {
    const token = 'B'.repeat(43)
    let aborted!: () => void
    const stopped = new Promise<void>((resolve) => { aborted = resolve })
    const requests: Promise<void>[] = []
    const server = createServer((req, res) => {
      requests.push(handleDesktopRemoteUiStreamRequest(req, res, token, async (_endpoint, _payload, signal) => (async function* () {
        yield { type: 'snapshot' }
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => { aborted(); resolve() }, { once: true })
        })
      })()))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    const controller = new AbortController()
    try {
      const response = await fetch(origin, { method: 'POST', signal: controller.signal,
        headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({
          endpoint: 'session/follow', payload: { args: { request: {
            address: { kind: 'session', sessionId: 'session-1' },
          } } },
        }) })
      expect(response.status).toBe(200)
      const reader = response.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('snapshot')
      controller.abort()
      await stopped
    } finally {
      controller.abort()
      await Promise.all(requests)
      await new Promise<void>((resolve, reject) => server.close((error) => {
        if (error) reject(error)
        else resolve()
      }))
    }
  })
  it('reads only exact Session command and skill catalogs', async () => {
    const invoke = vi.fn(async () => ({ items: [] }))
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [])
    const signal = new AbortController().signal
    await executor.execute('commands/list', { args: { agent: 'session-1' } }, signal)
    await executor.execute('skills/list', { args: { request: { sessionId: 'session-1' } } }, signal)
    for (const [endpoint, args] of [
      ['commands/list', {}], ['commands/list', { agent: 1 }],
      ['commands/list', { agent: 'session-1', profile: 'other' }],
      ['commands/list', { agent: '../other' }],
      ['skills/list', {}], ['skills/list', { request: null }],
      ['skills/list', { request: {} }], ['skills/list', { request: { sessionId: 1 } }],
      ['skills/list', { request: { sessionId: 'session-1', profile: 'other' } }],
      ['skills/list', { request: { sessionId: '../other' } }],
      ['llm/listProviders', { secret: true }],
    ] as const) await expect(executor.execute(endpoint, { args }, signal)).rejects.toThrow()
    expect(invoke.mock.calls).toEqual([
      [{ namespace: 'commands', method: 'list', args: { agent: 'session-1' }, signal }],
      [{ namespace: 'skills', method: 'list', args: { request: { sessionId: 'session-1' } }, signal }],
    ])
  })
  it('dispatches only the exact M1 read endpoints with named Remote arguments', async () => {
    const invoke = vi.fn(async () => ({ items: [] }))
    const boot = vi.fn(() => [{ kind: 'script' as const, placement: 'head' as const, text: 'boot()' }])
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), boot)
    const signal = new AbortController().signal
    await expect(executor.execute('boot/injections', { args: {} }, signal))
      .resolves.toEqual({ injections: [{ kind: 'script', placement: 'head', text: 'boot()' }] })
    expect(boot).toHaveBeenCalledOnce()
    await expect(executor.execute('boot/injections', { args: { extra: true } }, signal))
      .rejects.toThrow('invalid payload')
    await expect(executor.execute('session/list', { args: { _request: {} } }, signal))
      .resolves.toEqual({ items: [] })
    expect(invoke).toHaveBeenCalledWith({ namespace: 'session', method: 'list', args: { _request: {} }, signal })
    await expect(executor.execute('session/list', { args: { _request: { includeArchived: true } } }, signal))
      .resolves.toEqual({ items: [] })
    expect(invoke).toHaveBeenCalledWith({ namespace: 'session', method: 'list', args: { _request: { includeArchived: true } }, signal })
    for (const endpoint of ['settings/describe', 'agentPresets/list', 'dynamicCordisRunner/inventory',
      'credentials/describe', 'permissionPresets/catalog', 'cotTranslation/limits', 'llm/listProviders', 'llm/listConfigurableProviders']) {
      const args = endpoint === 'credentials/describe' ? { refs: ['OPENAI_API_KEY'] } : {}
      await expect(executor.execute(endpoint, { args }, signal)).resolves.toEqual({ items: [] })
      const [namespace, method] = endpoint.split('/')
      expect(invoke).toHaveBeenCalledWith({ namespace, method, args, signal })
    }
    await expect(executor.execute('credentials/describe', { args: { refs: ['bad-ref'] } }, signal))
      .rejects.toThrow('invalid payload')
    await expect(executor.execute('settings/describe', { args: { path: '/private' } }, signal))
      .rejects.toThrow('invalid payload')
    await expect(executor.execute('cotTranslation/limits', { args: { provider: 'other' } }, signal))
      .rejects.toThrow('invalid payload')
    for (const endpoint of ['cotTranslation/translate', 'cotTranslation/limits?all=true', 'session/prompt', 'session/delete', 'workspace/create', 'llm/discoverModels', '$events/result']) {
      await expect(executor.execute(endpoint, { args: {} }, signal)).rejects.toThrow('endpoint denied')
    }
    await expect(executor.execute('dynamicCordisRunner/syncInspectManifest', { args: {} }, signal))
      .rejects.toThrow('endpoint denied')
    expect(invoke).toHaveBeenCalledTimes(10)
  })
  it('REQ-20261011-0002 validates membership replies before passing them to Main', async () => {
    const entry = { workspaceId: '11111111-1111-4111-8111-111111111111', sessionId: 'session-1' }
    const invoke = vi.fn(async () => ({ entries: [{ ...entry, owned: true, pinned: false, archived: false }] }))
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [])
    const signal = new AbortController().signal
    const payload = { args: { request: { entries: [entry] } } }
    await expect(executor.execute('session/collaborationMembership', payload, signal))
      .resolves.toEqual({ entries: [{ ...entry, owned: true, pinned: false, archived: false }] })
    expect(invoke).toHaveBeenCalledWith({ namespace: 'session', method: 'collaborationMembership', args: payload.args, signal })
    await expect(executor.execute('session/collaborationMembership', { args: { request: { entries: [entry, entry] } } }, signal))
      .rejects.toThrow('invalid membership payload')
    invoke.mockResolvedValue({ entries: [{ ...entry, owned: false, pinned: true, archived: false }] })
    await expect(executor.execute('session/collaborationMembership', payload, signal))
      .rejects.toThrow('invalid membership result')
    const invalidRequests: unknown[] = [
      { args: { request: { entries: [] } } },
      { args: { request: { entries: Array.from({ length: 51 }, () => entry) } } },
      { args: { request: null } },
      { args: { request: { entries: [null] } } },
      { args: { request: { entries: [{ ...entry, path: '/tmp' }] } } },
      { args: { request: { entries: [{ ...entry, workspaceId: 'bad' }] } } },
      ...['', '.', '..', 'bad/id', 'bad\\id', 'x'.repeat(257)].map(sessionId =>
        ({ args: { request: { entries: [{ ...entry, sessionId }] } } })),
      { args: { request: { entries: [entry] }, path: '/tmp' } },
      { args: { request: { entries: [entry] }, extra: true } },
    ]
    for (const invalid of invalidRequests) {
      await expect(executor.execute('session/collaborationMembership', invalid, signal))
        .rejects.toThrow('invalid membership payload')
    }
    const invalidResults: unknown[] = [
      null, {}, { entries: null }, { entries: [] }, { entries: [{ ...entry, owned: true, pinned: false, archived: false }], extra: true },
      { entries: [null] },
      { entries: [{ ...entry, owned: true, pinned: false, archived: false, extra: true }] },
      { entries: [{ ...entry, workspaceId: '22222222-2222-4222-8222-222222222222', owned: true, pinned: false, archived: false }] },
      { entries: [{ ...entry, sessionId: 'different', owned: true, pinned: false, archived: false }] },
      { entries: [{ ...entry, owned: 'yes', pinned: false, archived: false }] },
      { entries: [{ ...entry, owned: true, pinned: 'yes', archived: false }] },
      { entries: [{ ...entry, owned: true, pinned: false, archived: 'yes' }] },
      { entries: [{ ...entry, owned: true, pinned: true, archived: true }] },
      { entries: [{ ...entry, owned: false, pinned: false, archived: true }] },
    ]
    for (const invalid of invalidResults) {
      invoke.mockResolvedValueOnce(invalid as never)
      await expect(executor.execute('session/collaborationMembership', payload, signal))
        .rejects.toThrow('invalid membership result')
    }
    invoke.mockResolvedValueOnce({ entries: [{ ...entry, owned: true, pinned: true, archived: false }] })
    await expect(executor.execute('session/collaborationMembership', payload, signal))
      .resolves.toEqual({ entries: [{ ...entry, owned: true, pinned: true, archived: false }] })
    invoke.mockResolvedValueOnce({ entries: [{ ...entry, owned: true, pinned: false, archived: true }] })
    await expect(executor.execute('session/collaborationMembership', payload, signal))
      .resolves.toEqual({ entries: [{ ...entry, owned: true, pinned: false, archived: true }] })
  })

  it('requires a private token, rejects forbidden endpoints and bounds input', async () => {
    const token = 'A'.repeat(43)
    const invoke = vi.fn(async () => ({ items: [] }))
    const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [])
    const server = createServer((req, res) => {
      void handleDesktopRemoteUiRequest(req, res, token, (endpoint, payload, signal) =>
        executor.execute(endpoint, payload, signal))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    try {
      const request = { endpoint: 'session/list', payload: { args: { _request: {} } } }
      await expect(fetch(origin, { method: 'POST', headers: { cookie: 'dsh-auth=fake' }, body: JSON.stringify(request) })
        .then(response => response.status)).resolves.toBe(403)
      const headers = { authorization: `Bearer ${token}` }
      await expect(fetch(origin, { method: 'POST', headers, body: JSON.stringify({
        endpoint: 'session/prompt', payload: { args: {} },
      }) }).then(response => response.status)).resolves.toBe(422)
      await expect(fetch(origin, { method: 'POST', headers, body: 'x'.repeat(65_537) })
        .then(response => response.status)).resolves.toBe(422)
      const response = await fetch(origin, { method: 'POST', headers, body: JSON.stringify(request) })
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({ value: { items: [] } })
      expect(invoke).toHaveBeenCalledOnce()
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => {
        if (error) reject(error)
        else resolve()
      }))
    }
  })
})


it('REQ-20260930-0004: remote original Source feed pages one complete message inside the control frame', async () => {
  const original = { workspace_id:'11111111-1111-4111-8111-111111111111',session_id:'session-1',source_message_id:'message-1',source_revision:'1' }
  const first = { source:original,snapshot_digest:'a'.repeat(64),original_message:'@Guide · 项目一 '+ 'x'.repeat(30_000) }
  const second = { source:{ ...original,source_message_id:'message-2' },snapshot_digest:'b'.repeat(64),original_message:'y'.repeat(30_000) }
  const third = { source:{ ...original,source_message_id:'message-3' },snapshot_digest:'c'.repeat(64),original_message:'z'.repeat(30_000) }
  const invoke = vi.fn(async () => ({ items:[first,second,third] }))
  const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }),() => [])
  const signal = new AbortController().signal
  const request = { sessionId:'session-1' }
  await expect(executor.execute('session/collaborationSources',{ args:{ request } },signal)).resolves.toEqual({ items:[first],next_cursor:first.snapshot_digest })
  expect(invoke).toHaveBeenCalledWith({ namespace:'session',method:'collaborationSources',args:{ request },signal })
  invoke.mockResolvedValue({ items:[third] })
  await expect(executor.execute('session/collaborationSources',{ args:{ request:{ sessionId:'session-1',cursor:second.snapshot_digest } } },signal)).resolves.toEqual({ items:[third] })
  for (const args of [{},{ request:{ sessionId:'../other' } },{ request:{ sessionId:'session-1',cursor:'bad' } },
    { request:{ sessionId:'session-1',profile:'other' } },{ request,token:'other' }]) {
    await expect(executor.execute('session/collaborationSources',{ args },signal)).rejects.toThrow('invalid payload')
  }
  expect(invoke).toHaveBeenCalledTimes(2)
  invoke.mockResolvedValue({ items:[{ ...first,source:{ ...first.source,session_id:'other' } }] })
  await expect(executor.execute('session/collaborationSources',{ args:{ request } },signal)).rejects.toThrow('invalid Source page')
  invoke.mockResolvedValue({ items:[{ ...first,original_message:'x'.repeat(70_000) }] })
  await expect(executor.execute('session/collaborationSources',{ args:{ request } },signal)).rejects.toThrow('result too large')
})

it('Source locator forwards exact lookup and refuses a cursor or unrelated first item', async () => {
  const signal = new AbortController().signal
  const item = { source: { workspace_id: '11111111-1111-4111-8111-111111111111', session_id: 'session-1',
    source_message_id: 'message-1', source_revision: '1' },
  snapshot_digest: 'a'.repeat(64), original_message: '@Guide · Project original' }
  const invoke = vi.fn<() => Promise<unknown>>(async () => ({ items: [item] }))
  const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [])
  const args = { request: { sessionId: 'session-1', snapshotDigest: item.snapshot_digest } }
  await expect(executor.execute('session/collaborationSources', { args }, signal)).resolves.toEqual({ items: [item] })
  expect(invoke).toHaveBeenCalledWith({ namespace: 'session', method: 'collaborationSources', args, signal })
  for (const request of [{ ...args.request, cursor: item.snapshot_digest }, { ...args.request, snapshotDigest: 'bad' },
    { ...args.request, workspace_id: 'foreign' }]) {
    await expect(executor.execute('session/collaborationSources', { args: { request } }, signal)).rejects.toThrow('invalid payload')
  }
  for (const page of [{ items: [item], next_cursor: item.snapshot_digest }, { items: [item, item] },
    { items: [{ ...item, snapshot_digest: 'b'.repeat(64) }] }]) {
    invoke.mockResolvedValue(page)
    await expect(executor.execute('session/collaborationSources', { args }, signal)).rejects.toThrow('invalid Source page')
  }
})

it('forwards explicit timeline opt-in and retains validated complete positions through single-original remote paging', async () => {
  const item = { source: { workspace_id: '11111111-1111-4111-8111-111111111111', session_id: 'session-1',
    source_message_id: 'message-1', source_revision: '1' }, snapshot_digest: 'a'.repeat(64), original_message: '@Guide · Project original',
  timeline_position: { after_sequence: 5, local_order: '2' } }
  const invoke = vi.fn<() => Promise<unknown>>(async () => ({ items: [item, { ...item, snapshot_digest: 'b'.repeat(64) }] }))
  const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => []), signal = new AbortController().signal
  const args = { request: { sessionId: 'session-1', includeTimeline: true } }
  await expect(executor.execute('session/collaborationSources', { args }, signal)).resolves.toEqual({
    items: [item], next_cursor: item.snapshot_digest,
  })
  expect(invoke).toHaveBeenCalledWith({ namespace: 'session', method: 'collaborationSources', args, signal })
  for (const timeline_position of [null, { after_sequence: null, local_order: '9223372036854775807' }]) {
    invoke.mockResolvedValue({ items: [{ ...item, timeline_position }] })
    await expect(executor.execute('session/collaborationSources', { args }, signal)).resolves.toEqual({
      items: [{ ...item, timeline_position }],
    })
  }
  for (const includeTimeline of [false, null, 1, 'true']) {
    await expect(executor.execute('session/collaborationSources', { args: { request: { sessionId: 'session-1', includeTimeline } } }, signal))
      .rejects.toThrow('invalid payload')
  }
  for (const timeline_position of [undefined, {}, { after_sequence: -1, local_order: '2' },
    { after_sequence: 1.5, local_order: '2' }, { after_sequence: Number.MAX_SAFE_INTEGER + 1, local_order: '2' },
    { after_sequence: '5', local_order: '2' }, { after_sequence: 5, local_order: '0' },
    { after_sequence: 5, local_order: '9223372036854775808' }, { after_sequence: 5, local_order: 'bad' },
    { after_sequence: 5, local_order: 2 }, { after_sequence: 5, local_order: '2', message: 'private' }]) {
    invoke.mockResolvedValue({ items: [{ ...item, timeline_position }] })
    await expect(executor.execute('session/collaborationSources', { args }, signal)).rejects.toThrow('invalid Source page')
  }
  invoke.mockResolvedValue({ items: [item] })
  await expect(executor.execute('session/collaborationSources', { args: { request: { sessionId: 'session-1' } } }, signal))
    .rejects.toThrow('invalid Source page')
})

it('REQ-20260930-0004: an exhausted original Source feed has no continuation cursor', async () => {
  const invoke = vi.fn<() => Promise<unknown>>(async () => ({ items: [] }))
  const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [])
  const signal = new AbortController().signal
  const args = { request: { sessionId: 'session-1', cursor: 'a'.repeat(64) } }
  await expect(executor.execute('session/collaborationSources', { args }, signal))
    .resolves.toEqual({ items: [] })
  expect(invoke).toHaveBeenCalledWith({ namespace: 'session', method: 'collaborationSources', args, signal })
  invoke.mockResolvedValue({ items: [], next_cursor: 'b'.repeat(64) })
  await expect(executor.execute('session/collaborationSources', { args }, signal))
    .rejects.toThrow('invalid Source page')
})

it('REQ-20260930-0004: refuses unusable continuation cursors and malformed Source page envelopes', async () => {
  const invoke = vi.fn<() => Promise<unknown>>()
  const executor = new DesktopRemoteUiExecutor(gatewayFixture({ invoke }), () => [])
  const signal = new AbortController().signal
  for (const page of [null, { items: null }, { items: Array(9).fill({}) },
    { items: [], extra: true }, { items: [], next_cursor: 1 }, { items: [], next_cursor: 'bad' }]) {
    invoke.mockResolvedValue(page)
    await expect(executor.execute('session/collaborationSources',
      { args: { request: { sessionId: 'session-1' } } }, signal)).rejects.toThrow('invalid Source page')
  }
})
