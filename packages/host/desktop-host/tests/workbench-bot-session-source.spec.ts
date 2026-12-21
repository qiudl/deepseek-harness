import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { inspectWorkbenchBotSessions, isAccountOwnedWorkbenchSession, previewAccountOwnedWorkbenchSessions, projectAccountOwnedWorkbenchTextPage, readWorkbenchBotSessions, selectAccountOwnedWorkbenchSessions } from '../src/workbench-bot-session-source.ts'

const stateBytes = (fields: object = {}) => Buffer.from(JSON.stringify({
  version: 1, mainBotIds: ['desk'], bots: { desk: { id: 'desk' } }, rooms: {}, ...fields,
}))

const readFault = vi.hoisted(() => ({ before: undefined as (() => void) | undefined,
  after: undefined as (() => void) | undefined }))

vi.mock('node:fs', async (load) => {
  const actual = await load<typeof import('node:fs')>()
  return { ...actual, readSync: (fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
    readFault.before?.()
    const count = actual.readSync(fd, buffer, offset, length, position)
    readFault.after?.()
    return count
  } }
})

it('indexes the default Bot chat and explicit per-member room Sessions from an older v1 store', () => {
  const source = inspectWorkbenchBotSessions(stateBytes({
    rooms: { team: { members: ['desk'], sessions: { desk: 'team-desk' },
      segments: { desk: [{ sessionId: 'team-desk-old' }] } } },
  }))
  expect(source.owners).toEqual(new Map([
    ['desk', { kind: 'bot', botId: 'desk', threadId: 'desk', part: 0 }],
    ['team', { kind: 'room', roomId: 'team', part: 0, bridge: { kind: 'none' } }],
    ['team-desk', { kind: 'room_member', roomId: 'team', botId: 'desk', part: 1, bridge: { kind: 'none' } }],
    ['team-desk-old', { kind: 'room_member', roomId: 'team', botId: 'desk', part: 0, bridge: { kind: 'none' } }],
  ]))
})

it('keeps independent Bot threads and a room’s own archived parts in order', () => {
  const source = inspectWorkbenchBotSessions(stateBytes({
    bots: { desk: { sessionId: 'desk-now', segments: [{ sessionId: 'desk-old' }],
      openParts: [{ sessionId: 'other-now', segments: [{ sessionId: 'other-old' }] }] } },
    rooms: { team: { members: ['desk'], sessionId: 'room-now', parts: [{ sessionId: 'room-old' }],
      log: [{ text: 'room buffer text', sourceKind: 'bridge' }] } },
    privateArchives: [{ sessionId: 'removed-thread' }],
  }))
  expect(source.owners).toEqual(new Map([
    ['desk-old', { kind: 'bot', botId: 'desk', threadId: 'desk', part: 0 }],
    ['desk-now', { kind: 'bot', botId: 'desk', threadId: 'desk', part: 1 }],
    ['other-old', { kind: 'bot', botId: 'desk', threadId: 'other-old', part: 0 }],
    ['other-now', { kind: 'bot', botId: 'desk', threadId: 'other-old', part: 1 }],
    ['room-old', { kind: 'room', roomId: 'team', part: 0, bridge: { kind: 'history_only' } }],
    ['room-now', { kind: 'room', roomId: 'team', part: 1, bridge: { kind: 'history_only' } }],
  ]))
})

it('retains bridge ownership for the default room Session before its first rotation', () => {
  const binding = { roomId: 'team', state: 'active', namespaceId: 'workspace', groupId: 'org',
    bindingId: 'room-bridge', bindingVersion: 1 }
  const source = inspectWorkbenchBotSessions(stateBytes({
    rooms: { team: { id: 'team', members: ['desk'], channelBridge: binding } },
  }))
  expect(source.owners.get('team')).toEqual({
    kind: 'room', roomId: 'team', part: 0,
    bridge: { kind: 'binding', state: 'active', namespaceId: 'workspace', groupId: 'org',
      bindingId: 'room-bridge', bindingVersion: 1 },
  })
})

it('uses stable fallbacks for an open thread, a room with older parts, and archived room members', () => {
  const source = inspectWorkbenchBotSessions(stateBytes({
    bots: { desk: { openParts: [{ sessionId: 'side-thread' }] } },
    rooms: { team: { members: ['desk'], parts: [{ sessionId: 'earlier-room' }],
      sessions: { desk: 'current-member' }, segments: { oldBot: [{ sessionId: 'earlier-member' }] } } },
  }))
  expect(source.owners.get('side-thread')).toEqual({ kind: 'bot', botId: 'desk', threadId: 'side-thread', part: 0 })
  expect(source.owners.get('team')).toEqual({ kind: 'room', roomId: 'team', part: 1, bridge: { kind: 'none' } })
  expect(source.owners.get('current-member')).toEqual({ kind: 'room_member', roomId: 'team', botId: 'desk', part: 0, bridge: { kind: 'none' } })
  expect(source.owners.get('earlier-member')).toEqual({ kind: 'room_member', roomId: 'team', botId: 'oldBot', part: 0, bridge: { kind: 'none' } })
})

it('retains bridge evidence for every room part and includes the binding version in the ownership digest', () => {
  const room = { members: ['desk'], sessionId: 'team', sessions: { desk: 'member' },
    parts: [{ sessionId: 'prior' }], bridgeRecordSeq: 42 }
  const history = inspectWorkbenchBotSessions(stateBytes({ rooms: { team: room } }))
  for (const id of ['team', 'member', 'prior']) expect(history.owners.get(id)).toMatchObject({ bridge: { kind: 'history_only' } })
  const binding = { roomId: 'team', state: 'ended', namespaceId: 'workspace', groupId: 'org', bindingId: 'bridge',
    bindingVersion: 2, bridgeToken: 'local-credential' }
  const source = inspectWorkbenchBotSessions(stateBytes({ rooms: { team: { ...room, channelBridge: binding } } }))
  expect(source.owners.get('team')).toEqual({ kind: 'room', part: 1, roomId: 'team', bridge: {
    kind: 'binding', state: 'ended', namespaceId: 'workspace', groupId: 'org', bindingId: 'bridge', bindingVersion: 2,
  } })
  const rebound = inspectWorkbenchBotSessions(stateBytes({ rooms: { team: { ...room,
    channelBridge: { ...binding, bindingVersion: 3, state: 'active' } } } }))
  expect(rebound.digest).not.toBe(source.digest)
})

it.each([
  ['unsupported state', { version: 2 }],
  ['invalid Session coordinate', { bots: { desk: { sessionId: '/home/workspace' } } }],
  ['invalid thread array', { bots: { desk: { openParts: {} } } }],
  ['inconsistent room membership', { rooms: { team: { members: [], sessions: { desk: 'missing-member' } } } }],
  ['room binding for another room', { rooms: { team: { members: [], channelBridge: { roomId: 'another' } } } }],
  ['inconsistent external cycle', { externalGroup: { cycles: {
    wrong: { groupId: 'org', botId: 'desk', memberCycle: 1, sessionId: 'external', revoked: false },
  } } }],
])('refuses %s before assigning a Session to a personal conversation', (_name, fields) => {
  expect(() => inspectWorkbenchBotSessions(stateBytes(fields))).toThrow(/unavailable/u)
})

it('treats an external cycle as a reference and marks contradictory ownership', () => {
  const source = inspectWorkbenchBotSessions(stateBytes({
    bots: { desk: { sessionId: 'shared', segments: [{ sessionId: 'twice' }] }, other: { sessionId: 'twice' } },
    externalGroup: { cycles: {
      'org:desk:1': { groupId: 'org', botId: 'desk', memberCycle: 1, sessionId: 'shared', revoked: false },
      'org:desk:2': { groupId: 'org', botId: 'desk', memberCycle: 2, sessionId: 'only-external', revoked: true },
    } },
  }))
  expect(source.owners.get('shared')).toEqual({ kind: 'ambiguous' })
  expect(source.owners.get('twice')).toEqual({ kind: 'ambiguous' })
  expect(source.owners.get('only-external')).toEqual({ kind: 'external', groupId: 'org', botId: 'desk', memberCycle: 2, revoked: true })
})

it('selects only current personal Bot and unbridged room Sessions for the Workbench source', () => {
  const source = inspectWorkbenchBotSessions(stateBytes({
    rooms: {
      personal: { members: ['desk'], sessions: { desk: 'personal-member' },
        segments: { removed: [{ sessionId: 'removed-member' }] } },
      bridged: { members: ['desk'], channelBridge: { roomId: 'bridged', namespaceId: 'workspace',
        groupId: 'external', bindingId: 'binding', bindingVersion: 1, state: 'active' },
      sessions: { desk: 'bridged-member' } },
    },
    externalGroup: { cycles: { 'external:desk:1': { groupId: 'external', botId: 'desk', memberCycle: 1,
      sessionId: 'external-session', revoked: false } } },
  }))
  const eligible = [...source.owners].filter(([, owner]) =>
    isAccountOwnedWorkbenchSession(owner, source.currentBotIds)).map(([id]) => id).sort()
  expect(eligible).toEqual(['desk', 'personal', 'personal-member'])
  expect(isAccountOwnedWorkbenchSession(undefined, source.currentBotIds)).toBe(false)
})

it('retains ownership coordinates only for inspected personal Sessions', () => {
  const source = inspectWorkbenchBotSessions(stateBytes({
    bots: { desk: { sessionId: 'desk' }, first: { sessionId: 'shared' }, second: { sessionId: 'shared' } },
    rooms: {
      personal: { members: ['desk'] },
      bridged: { members: ['desk'], channelBridge: { roomId: 'bridged', namespaceId: 'workspace',
        groupId: 'external', bindingId: 'binding', bindingVersion: 1, state: 'active' } },
    },
    externalGroup: { cycles: { 'external:desk:1': { groupId: 'external', botId: 'desk', memberCycle: 1,
      sessionId: 'external-session', revoked: false } } },
  }))
  const sessions = ['desk', 'personal', 'bridged', 'external-session', 'shared', 'unclaimed'].map(id =>
    ({ inspection: { meta: { id } }, revision: `rev:${id}` }))
  const selected = selectAccountOwnedWorkbenchSessions(sessions, source)
  expect(selected.map(({ session }) => session.revision)).toEqual(['rev:desk', 'rev:personal'])
  expect(selected.map(({ owner }) => owner.kind)).toEqual(['bot', 'room'])
})

it('previews owned text without exposing prompts, reasoning, synthetic injections or local paths', () => {
  const events = [
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' },
      content: [{ type: 'text', text: 'hello' }] } },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'inject' },
      content: [{ type: 'text', text: '/Users/me/private/secret' }] } },
    { type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [
      { type: 'reasoning', text: 'private reasoning' }, { type: 'text', text: '你好' },
      { type: 'tool-call', name: 'read', arguments: '/Users/me/private/secret' },
    ] } } },
  ] as unknown as SessionEvent[]
  const preview = previewAccountOwnedWorkbenchSessions([{ session: { inspection: { meta: { id: 'local-session' }, events } },
    owner: { kind: 'bot', botId: 'desk', threadId: 'desk', part: 0 } }])
  expect(preview).toEqual([{ sourceSessionId: 'local-session', ownerKind: 'bot', ownerId: 'desk', part: 0,
    directUserMessages: 1, assistantTextMessages: 1, visibleTextBytes: 11, previewStatus: 'unsupported_content' }])
  expect(JSON.stringify(preview)).not.toMatch(/hello|private|你好/u)
})

it('marks visible non-message surfaces and tool blocks as needing a lossless projector', () => {
  const base = { session: { inspection: { meta: { id: 'local-session' }, events: [] as SessionEvent[] } },
    owner: { kind: 'bot' as const, botId: 'desk', threadId: 'desk', part: 0 } }
  const user = { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' },
    content: [{ type: 'text', text: 'hello' }] } } as SessionEvent
  const assistant = { type: 'assistant/message', surfaceOp: 'append', data: { message: {
    content: [{ type: 'text', text: 'world' }] } } } as SessionEvent
  expect(previewAccountOwnedWorkbenchSessions([{ ...base, session: { inspection: {
    meta: { id: 'local-session' }, events: [user, assistant],
  } } }])[0]?.previewStatus).toBe('text_only')
  for (const extra of [
    { type: 'system/message', surfaceOp: 'append', data: {} },
    { type: 'tool/result', surfaceOp: 'append', data: {} },
    { type: 'tool/result', data: { content: '/private/secret' } },
    { type: 'assistant/message', surfaceOp: 'append', data: { message: {
      content: [{ type: 'tool-call', name: 'read', arguments: '/private/path' }] } } },
  ] as SessionEvent[]) {
    expect(previewAccountOwnedWorkbenchSessions([{ ...base, session: { inspection: {
      meta: { id: 'local-session' }, events: [user, extra],
    } } }])[0]?.previewStatus).toBe('unsupported_content')
  }
})

it('pages owned visible text and refuses sessions whose content cannot be represented as text', () => {
  const owner = { kind: 'bot' as const, botId: 'desk', threadId: 'desk', part: 0 }
  const user = (text: string) => ({ type: 'user/message', surfaceOp: 'append', data: {
    source: { kind: 'user' }, content: [{ type: 'text', text }],
  } }) as SessionEvent
  const assistant = (text: string) => ({ type: 'assistant/message', surfaceOp: 'append', data: {
    message: { content: [{ type: 'text', text }] },
  } }) as SessionEvent
  const selected = { owner, session: { inspection: { meta: { id: 'local-session' },
    events: [user('hello'), assistant('world'), user('again')] } } }
  expect(projectAccountOwnedWorkbenchTextPage(selected, 0, 2)).toEqual({ messages: [
    { sequence: 1, role: 'user', content: 'hello' },
    { sequence: 2, role: 'assistant', content: 'world' },
  ], nextOffset: 2 })
  expect(projectAccountOwnedWorkbenchTextPage(selected, 2, 2)).toEqual({ messages: [
    { sequence: 3, role: 'user', content: 'again' },
  ] })
  expect(() => projectAccountOwnedWorkbenchTextPage({ owner, session: { inspection: {
    meta: { id: 'local-session' }, events: [user('hello'), { type: 'tool/result', data: { text: 'secret' } } as SessionEvent],
  } } }, 0, 2)).toThrow(/unavailable/u)
  const splitText = { owner, session: { inspection: { meta: { id: 'local-session' }, events: [
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' },
      content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] } } as SessionEvent,
  ] } } }
  expect(previewAccountOwnedWorkbenchSessions([splitText])[0]?.previewStatus).toBe('unsupported_content')
  expect(() => projectAccountOwnedWorkbenchTextPage(splitText, 0, 2)).toThrow(/unavailable/u)
  expect(() => projectAccountOwnedWorkbenchTextPage(selected, 0, 101)).toThrow(/unavailable/u)
})

it('marks media and replaced surfaces as not ready for a lossless text export', () => {
  const user = (surfaceOp: unknown, content: unknown) => ({ type: 'user/message', surfaceOp,
    data: { source: { kind: 'user' }, content } }) as SessionEvent
  const media = previewAccountOwnedWorkbenchSessions([{ session: { inspection: { meta: { id: 'media' },
    events: [user('append', [{ type: 'image', attachment: { name: 'photo' } }])] } },
  owner: { kind: 'room', roomId: 'personal', part: 0, bridge: { kind: 'none' } } }])
  expect(media[0]?.previewStatus).toBe('requires_attachment')
  const replaced = previewAccountOwnedWorkbenchSessions([{ session: { inspection: { meta: { id: 'replaced' },
    events: [user({ op: 'replace', startSeq: 0, endSeq: 0 }, [{ type: 'text', text: 'new' }])] } },
  owner: { kind: 'room_member', roomId: 'personal', botId: 'desk', part: 1, bridge: { kind: 'none' } } }])
  expect(replaced[0]?.previewStatus).toBe('unsupported_surface')
  expect(() => previewAccountOwnedWorkbenchSessions([{ session: { inspection: { meta: { id: '/Users/me/private' },
    events: [] } }, owner: { kind: 'bot', botId: 'desk', threadId: 'desk', part: 0 } }])).toThrow(/unavailable/u)
})

it('fences Bot membership changes even when all newly claimed Session IDs were already ambiguous', () => {
  const room = { members: ['desk'], segments: { newcomer: [{ sessionId: 'archived-member' }] } }
  const bots = { desk: { sessionId: 'shared' }, other: { sessionId: 'shared' } }
  const before = inspectWorkbenchBotSessions(stateBytes({ bots, rooms: { personal: room } }))
  const after = inspectWorkbenchBotSessions(stateBytes({
    bots: { ...bots, newcomer: { sessionId: 'shared' } }, rooms: { personal: room },
  }))
  expect(before.owners).toEqual(after.owners)
  expect(before.digest).not.toBe(after.digest)
  expect(isAccountOwnedWorkbenchSession(before.owners.get('archived-member'), before.currentBotIds)).toBe(false)
  expect(isAccountOwnedWorkbenchSession(after.owners.get('archived-member'), after.currentBotIds)).toBe(true)
})

it('changes the ownership digest on a rebind without including Bot fields or room messages', () => {
  const original = inspectWorkbenchBotSessions(stateBytes())
  expect(inspectWorkbenchBotSessions(stateBytes({ bots: { desk: { name: 'private', apiKey: 'local-only' } } })).digest)
    .toBe(original.digest)
  expect(inspectWorkbenchBotSessions(stateBytes({ bots: { desk: { sessionId: 'next' } } })).digest)
    .not.toBe(original.digest)
})

it.skipIf(process.platform === 'win32')('distinguishes absent data from malformed ownership and rejects untrusted home paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-workbench-bot-source-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const uid = process.getuid?.() ?? 0
  expect(readWorkbenchBotSessions(root, 'bot', uid).owners.size).toBe(0)
  expect(inspectWorkbenchBotSessions(undefined).owners.size).toBe(0)
  expect(() => readWorkbenchBotSessions(root, '../other', uid)).toThrow(/unavailable/u)
  chmodSync(root, 0o755)
  expect(() => readWorkbenchBotSessions(root, 'bot', uid)).toThrow(/unavailable/u)
  chmodSync(root, 0o700)
  mkdirSync(join(root, 'bot'), { mode: 0o700 })
  expect(readWorkbenchBotSessions(root, 'bot', uid).owners.size).toBe(0)
  writeFileSync(join(root, 'bot', 'state.json'), stateBytes(), { mode: 0o600 })
  expect(readWorkbenchBotSessions(root, 'bot', uid).owners.get('desk')).toMatchObject({ kind: 'bot' })
  chmodSync(join(root, 'bot', 'state.json'), 0o666)
  expect(() => readWorkbenchBotSessions(root, 'bot', uid)).toThrow(/unavailable/u)
  chmodSync(join(root, 'bot', 'state.json'), 0o600)
  writeFileSync(join(root, 'bot', 'state.json'), stateBytes({ externalGroup: { cycles: [] } }))
  expect(() => readWorkbenchBotSessions(root, 'bot', uid)).toThrow(/unavailable/u)
  rmSync(join(root, 'bot'), { recursive: true })
  symlinkSync(root, join(root, 'bot'), 'dir')
  expect(() => readWorkbenchBotSessions(root, 'bot', uid)).toThrow(/unavailable/u)
  rmSync(join(root, 'bot'))
  mkdirSync(join(root, 'bot'), { mode: 0o700 })
  symlinkSync(join(root, 'bot'), join(root, 'bot', 'state.json'))
  expect(() => readWorkbenchBotSessions(root, 'bot', uid)).toThrow(/ELOOP/u)
})

it.each(['truncated', 'replaced'] as const)('discards a %s Bot store during inspection', (fault) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-workbench-bot-race-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  mkdirSync(join(root, 'bot'), { mode: 0o700 })
  const file = join(root, 'bot', 'state.json')
  writeFileSync(file, stateBytes(), { mode: 0o600 })
  const replacement = join(root, 'bot', 'next.json')
  writeFileSync(replacement, stateBytes({ bots: { desk: { sessionId: 'changed' } } }), { mode: 0o600 })
  try {
    if (fault === 'truncated') readFault.before = () => { truncateSync(file, 0) }
    else readFault.after = () => { renameSync(replacement, file) }
    expect(() => readWorkbenchBotSessions(root, 'bot', process.getuid?.() ?? 0)).toThrow(/stale/u)
  } finally {
    readFault.before = undefined
    readFault.after = undefined
  }
})
