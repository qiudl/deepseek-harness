import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { inspectBotUpgradeState } from './bot-upgrade-state.ts'
import { HostAuthorityError } from './types.ts'

type RoomBridgeEvidence =
  | Readonly<{
    kind: 'binding'
    namespaceId: string
    groupId: string
    bindingId: string
    bindingVersion: number
    state: 'active' | 'ended'
  }>
  | Readonly<{ kind: 'history_only' }>
  | Readonly<{ kind: 'none' }>

/** Private ownership evidence for a persisted Session. Room membership alone grants no right to export text. */
export type WorkbenchBotSessionOwner =
  | Readonly<{ kind: 'bot'; botId: string; threadId: string; part: number }>
  | Readonly<{ kind: 'room'; roomId: string; part: number; bridge: RoomBridgeEvidence }>
  | Readonly<{ kind: 'room_member'; roomId: string; botId: string; part: number; bridge: RoomBridgeEvidence }>
  | Readonly<{ kind: 'external'; groupId: string; botId: string; memberCycle: number; revoked: boolean }>
  | Readonly<{ kind: 'ambiguous' }>

type OwnershipSnapshot = Readonly<{
  digest: string
  owners: ReadonlyMap<string, WorkbenchBotSessionOwner>
  currentBotIds: ReadonlySet<string>
}>

/** Admit only current Profile Bots and unbridged rooms; unknown, external and ambiguous ownership stays excluded. */
export function isAccountOwnedWorkbenchSession(owner: WorkbenchBotSessionOwner | undefined,
  currentBotIds: ReadonlySet<string>): boolean {
  if (!owner) return false
  if (owner.kind === 'bot') return currentBotIds.has(owner.botId)
  if (owner.kind === 'room') return owner.bridge.kind === 'none'
  if (owner.kind === 'room_member') return owner.bridge.kind === 'none' && currentBotIds.has(owner.botId)
  return false
}

/**
 * Select inspected Sessions that belong to the current personal Workbench source.
 * @param sessions - bounded Session inspections from the active persistence generation.
 * @param ownership - current Bot and room ownership read from the same Profile.
 * @returns admitted Sessions with their private ownership coordinates, in inspection order.
 */
export function selectAccountOwnedWorkbenchSessions<T extends { readonly inspection: { readonly meta: { readonly id: string } } }>(
  sessions: readonly T[], ownership: Pick<OwnershipSnapshot, 'owners' | 'currentBotIds'>,
): readonly Readonly<{ session: T, owner: WorkbenchBotSessionOwner }>[] {
  const selected: { session: T, owner: WorkbenchBotSessionOwner }[] = []
  for (const session of sessions) {
    const owner = ownership.owners.get(session.inspection.meta.id)
    if (owner && isAccountOwnedWorkbenchSession(owner, ownership.currentBotIds)) selected.push({ session, owner })
  }
  return selected
}

/** A text-free, bounded preview of an admitted Session; it never exposes stored prompts or local paths. */
export type WorkbenchSessionPreview = Readonly<{
  sourceSessionId: string
  ownerKind: 'bot' | 'room' | 'room_member'
  ownerId: string
  part: number
  directUserMessages: number
  assistantTextMessages: number
  visibleTextBytes: number
  previewStatus: 'text_only' | 'requires_attachment' | 'unsupported_surface' | 'unsupported_content'
}>

export type WorkbenchVisibleTextMessage = Readonly<{
  sequence: number
  role: 'user' | 'assistant'
  content: string
}>

/** Page visible text from an already owned Session. Callers must fence the source revision before publishing. */
export function projectAccountOwnedWorkbenchTextPage(
  selected: Readonly<{ session: { readonly inspection: { readonly meta: { readonly id: string },
    readonly events: readonly SessionEvent[] } }, owner: WorkbenchBotSessionOwner }>,
  offset: number, limit: number,
): Readonly<{ messages: readonly WorkbenchVisibleTextMessage[], nextOffset?: number }> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new HostAuthorityError('unavailable')
  if (previewAccountOwnedWorkbenchSessions([selected])[0]?.previewStatus !== 'text_only')
    throw new HostAuthorityError('unavailable')
  const messages: WorkbenchVisibleTextMessage[] = []
  for (const event of selected.session.inspection.events) {
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
    const blocks = event.type === 'user/message' ? event.data.content : event.data.message.content
    const text = blocks.filter(block => block.type === 'text')
    if (text.length !== 1 || text[0]?.type !== 'text') throw new HostAuthorityError('unavailable')
    messages.push({ sequence: messages.length + 1, role: event.type === 'user/message' ? 'user' : 'assistant',
      content: text[0].text })
    if (messages.length > 5_000) throw new HostAuthorityError('unavailable')
  }
  if (offset > messages.length) throw new HostAuthorityError('unavailable')
  const page: WorkbenchVisibleTextMessage[] = []
  let pageBytes = 0
  for (const message of messages.slice(offset, offset + limit)) {
    const bytes = Buffer.byteLength(message.content, 'utf8')
    if (pageBytes + bytes > 1024 * 1024) {
      if (page.length === 0) throw new HostAuthorityError('unavailable')
      break
    }
    page.push(message)
    pageBytes += bytes
  }
  return { messages: page, ...(offset + page.length < messages.length ? { nextOffset: offset + page.length } : {}) }
}

/**
 * Count only direct human input and visible assistant text from owned Sessions.
 * Non-human or non-message surfaces, tool calls, media and replacements remain explicit blockers
 * until the lossless export path handles them. A text_only result must never imply silent omission.
 */
export function previewAccountOwnedWorkbenchSessions(
  selected: readonly Readonly<{ session: { readonly inspection: { readonly meta: { readonly id: string }, readonly events: readonly SessionEvent[] } },
    owner: WorkbenchBotSessionOwner }>[],
): readonly WorkbenchSessionPreview[] {
  return selected.map(({ session, owner }) => {
    if (owner.kind !== 'bot' && owner.kind !== 'room' && owner.kind !== 'room_member') {
      throw new HostAuthorityError('unavailable')
    }
    let directUserMessages = 0, assistantTextMessages = 0, visibleTextBytes = 0
    let requiresAttachment = false, unsupportedSurface = false, unsupportedContent = false
    for (const event of session.inspection.events) {
      if (event.surfaceOp && event.surfaceOp !== 'append') unsupportedSurface = true
      if (event.type !== 'user/message' && event.type !== 'assistant/message') {
        // Only turn bookkeeping and legacy assistant chunks can be ignored when
        // projecting visible text. Unknown events may carry content even without
        // a surfaceOp, so they must block a text-only export.
        if (event.surfaceOp || !['turn/start', 'turn/end', 'step/start', 'step/end',
          'assistant/chunk'].includes(event.type)) unsupportedContent = true
        continue
      }
      if (event.type === 'user/message' && event.data.source.kind !== 'user') {
        unsupportedContent = true
        continue
      }
      const blocks = event.type === 'user/message' ? event.data.content : event.data.message.content
      let text = false
      for (const block of blocks) {
        if (block.type === 'text') {
          const bytes = Buffer.byteLength(block.text, 'utf8')
          visibleTextBytes += bytes
          if (bytes > 1024 * 1024) unsupportedContent = true
          text ||= block.text.length > 0
        } else if (block.type === 'image' || block.type === 'file') {
          requiresAttachment = true
        } else if (block.type !== 'reasoning') {
          unsupportedContent = true
        }
      }
      const textBlocks = blocks.filter(block => block.type === 'text').length
      if (textBlocks > 1 || (textBlocks === 0 && !blocks.some(block => block.type === 'image' || block.type === 'file')))
        unsupportedContent = true
      if (event.type === 'user/message') directUserMessages += 1
      else if (text) assistantTextMessages += 1
    }
    return {
      sourceSessionId: coordinate(session.inspection.meta.id),
      ownerKind: owner.kind,
      ownerId: coordinate(owner.kind === 'bot' ? owner.botId : owner.roomId),
      part: owner.part,
      directUserMessages, assistantTextMessages, visibleTextBytes,
      previewStatus: unsupportedSurface ? 'unsupported_surface'
        : unsupportedContent ? 'unsupported_content'
          : requiresAttachment ? 'requires_attachment' : 'text_only',
    }
  })
}

const MAX_STATE_BYTES = 8 * 1024 * 1024
const MANAGED_HOME = /^(?:bot|bot-upgrades\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/u

function unavailable(): never { throw new HostAuthorityError('unavailable') }

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return unavailable()
  return value as Record<string, unknown>
}

function coordinate(value: unknown): string {
  if (typeof value !== 'string' || !/^[!-~]{1,256}$/u.test(value) || /[/\\]/u.test(value)
    || ['.', '..', '__proto__', 'constructor', 'prototype'].includes(value)) return unavailable()
  return value
}

function rows(value: unknown): readonly unknown[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) return unavailable()
  return value
}

function segments(value: unknown): string[] {
  return rows(value).map(entry => coordinate(record(entry).sessionId))
}

function bridgeEvidence(roomId: string, room: Record<string, unknown>): RoomBridgeEvidence {
  if (room.channelBridge != null) {
    const binding = record(room.channelBridge)
    const { bindingVersion, state } = binding
    if (binding.roomId !== roomId || typeof bindingVersion !== 'number'
      || !Number.isSafeInteger(bindingVersion) || bindingVersion < 1 || (state !== 'active' && state !== 'ended')) {
      return unavailable()
    }
    return { kind: 'binding', namespaceId: coordinate(binding.namespaceId), groupId: coordinate(binding.groupId),
      bindingId: coordinate(binding.bindingId), bindingVersion, state }
  }
  if ((typeof room.bridgeRecordSeq === 'number' && room.bridgeRecordSeq > 0)
    || rows(room.log).some(line => record(line).sourceKind === 'bridge')) return { kind: 'history_only' }
  return { kind: 'none' }
}

/**
 * Project the released Bot store's ownership coordinates without retaining Bot configuration or room text.
 * @param bytes - bounded version-one Bot state, or undefined when the store is absent.
 * @returns private Session ownership and its stable digest for a Workbench source fence.
 */
export function inspectWorkbenchBotSessions(bytes: Uint8Array | undefined): OwnershipSnapshot {
  let state: ReturnType<typeof inspectBotUpgradeState>
  try { state = inspectBotUpgradeState(bytes) } catch { return unavailable() }
  const owners = new Map<string, WorkbenchBotSessionOwner>()
  const currentBotIds = new Set<string>()
  const add = (sessionId: string, owner: WorkbenchBotSessionOwner) => {
    owners.set(sessionId, owners.has(sessionId) ? { kind: 'ambiguous' } : owner)
  }
  if (state.value) {
    const bots = record(state.value.bots)
    for (const [key, raw] of Object.entries(bots)) {
      const botId = coordinate(key)
      currentBotIds.add(botId)
      const bot = record(raw)
      const chat = [...segments(bot.segments), coordinate(bot.sessionId ?? botId)]
      chat.forEach((sessionId, part) => add(sessionId, { kind: 'bot', botId, threadId: botId, part }))
      for (const rawThread of rows(bot.openParts)) {
        const thread = record(rawThread)
        const current = coordinate(thread.sessionId)
        const previous = segments(thread.segments)
        const threadId = previous[0] ?? current
        const chat = [...previous, current]
        chat.forEach((sessionId, part) => add(sessionId, { kind: 'bot', botId, threadId, part }))
      }
    }
    for (const [key, raw] of Object.entries(record(state.value.rooms))) {
      const roomId = coordinate(key)
      const room = record(raw)
      const bridge = bridgeEvidence(roomId, room)
      const chat = [...segments(room.parts), coordinate(room.sessionId ?? roomId)]
      chat.forEach((sessionId, part) => add(sessionId, { kind: 'room', roomId, part, bridge }))
      const previous = room.segments === undefined ? {} : record(room.segments)
      const current = room.sessions === undefined ? {} : record(room.sessions)
      for (const key of new Set([...Object.keys(previous), ...Object.keys(current)])) {
        const botId = coordinate(key)
        const chat = segments(Object.hasOwn(previous, key) ? previous[key] : undefined)
        if (Object.hasOwn(current, key)) {
          const members = rows(room.members)
          if (!Object.hasOwn(bots, botId) || members.filter(id => id === botId).length !== 1) return unavailable()
          chat.push(coordinate(current[key]))
        }
        chat.forEach((sessionId, part) => add(sessionId, { kind: 'room_member', roomId, botId, part, bridge }))
      }
    }
    const external = state.value.externalGroup === undefined ? {} : record(state.value.externalGroup)
    const cycles = external.cycles === undefined ? {} : record(external.cycles)
    for (const [key, raw] of Object.entries(cycles)) {
      const cycle = record(raw)
      const groupId = coordinate(cycle.groupId), botId = coordinate(cycle.botId)
      const { memberCycle, revoked } = cycle
      if (typeof memberCycle !== 'number' || !Number.isSafeInteger(memberCycle) || memberCycle < 1
        || typeof revoked !== 'boolean' || key !== `${groupId}:${botId}:${memberCycle}`) return unavailable()
      add(coordinate(cycle.sessionId), { kind: 'external', groupId, botId, memberCycle, revoked })
    }
  }
  const canonical = [...owners.keys()].sort().map(sessionId => [sessionId, owners.get(sessionId)])
  return { digest: createHash('sha256').update(JSON.stringify([canonical, [...currentBotIds].sort()])).digest('hex'),
    owners, currentBotIds }
}

/**
 * Read the Host-resolved Bot home under a private Profile without starting the plugin or normalizing live state.
 * @param profileRoot - owner-private Profile directory selected by the Host.
 * @param home - effective managed Bot home relative to that Profile.
 * @param uid - operating-system owner of the Profile and Bot store.
 * @returns stable source coordinates, or an empty index when state is absent.
 */
export function readWorkbenchBotSessions(profileRoot: string, home: string, uid: number): OwnershipSnapshot {
  if (!MANAGED_HOME.test(home)) return unavailable()
  const profileStat = lstatSync(profileRoot)
  if (!profileStat.isDirectory() || profileStat.uid !== uid || (profileStat.mode & 0o077) !== 0) return unavailable()
  let directory = realpathSync(profileRoot)
  for (const segment of home.split('/')) {
    directory = join(directory, segment)
    const stat = lstatSync(directory, { throwIfNoEntry: false })
    if (!stat) return inspectWorkbenchBotSessions(undefined)
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o022) !== 0) return unavailable()
  }
  const file = join(directory, 'state.json')
  let fd: number
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return inspectWorkbenchBotSessions(undefined)
    throw error
  }
  try {
    const before = fstatSync(fd, { bigint: true })
    if (!before.isFile() || before.uid !== BigInt(uid) || before.nlink !== 1n || (before.mode & 0o022n) !== 0n
      || before.size < 1n || before.size > BigInt(MAX_STATE_BYTES)) return unavailable()
    const bytes = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (count === 0) throw new HostAuthorityError('stale')
      offset += count
    }
    const after = lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (!after || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new HostAuthorityError('stale')
    return inspectWorkbenchBotSessions(bytes)
  } finally { closeSync(fd) }
}
