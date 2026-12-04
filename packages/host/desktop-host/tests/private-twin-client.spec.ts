import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { type HostPrivateTwinCommand, PRIVATE_TWIN_CONTROL_CHUNK_BYTES } from '@deepseek-ai/dsh-host-control-protocol'
import { createPrivateTwinControlChannel } from '../src/private-twin-client.ts'

const profileId = 'b3eeeaf0-6d61-4f7c-a6ad-feccae862c10'
const otherProfile = 'ba663a74-8112-4757-a607-1941cae198b5'
const ticket = Buffer.alloc(32, 47).toString('base64url')
const otherTicket = Buffer.alloc(32, 78).toString('base64url')
const request = { operation: 'send', ticket, botId: 'bot', sessionId: 'session',
  callId: 'call', rootCallId: 'call', sourceMessageId: 'user', content: 'question' }
const encoded = Buffer.from(JSON.stringify(request))
const digest = createHash('sha256').update(encoded).digest('hex')
const claimed = { state: 'claimed', profile_id: profileId, ticket, total_bytes: encoded.length, digest }
const chunk = { state: 'chunk', ticket, offset: 0, bytes: encoded.toString('base64url') }

function fixture(patch: Partial<Record<HostPrivateTwinCommand['operation'], unknown>> = {}) {
  const signal = new AbortController().signal
  const assertCurrent = vi.fn()
  const replies = { 'main-bot': undefined, claim: claimed, read: chunk, check: { state: 'current', ticket },
    finish: { state: 'completed', ticket }, ...patch }
  const call = vi.fn(async (command: HostPrivateTwinCommand) => replies[command.operation])
  const channel = createPrivateTwinControlChannel({ profileId, assertCurrent, call })
  return { channel, assertCurrent, signal, call }
}

it('forwards only a current claim and revokes it after completion', async () => {
  const { channel, assertCurrent, signal, call } = fixture()
  channel.assertCurrent()
  expect(assertCurrent).toHaveBeenCalledOnce()
  await expect(channel.check(ticket, signal)).rejects.toMatchObject({ code: 'stale' })
  await expect(channel.finish(ticket, { state: 'unavailable' }, signal)).rejects.toMatchObject({ code: 'stale' })
  expect(call).not.toHaveBeenCalled()
  await expect(channel.claim(signal)).resolves.toEqual({ request })
  await expect(channel.claim(signal)).rejects.toMatchObject({ code: 'stale' })
  await expect(channel.check(ticket, signal)).resolves.toEqual({ current: true })
  await expect(channel.finish(ticket, { state: 'accepted', receipt: ticket }, signal)).resolves.toEqual({ completed: true })
  await expect(channel.check(ticket, signal)).rejects.toMatchObject({ code: 'stale' })
  const idle = fixture({ claim: { state: 'idle' } })
  await expect(idle.channel.claim(idle.signal)).resolves.toEqual({ request: null })
})

it('rejects a swapped Profile, a mismatched chunk, or a request not bound to its ticket', async () => {
  const otherRequest = Buffer.from(JSON.stringify({ ...request, ticket: otherTicket }))
  for (const overrides of [
    { claim: { state: 'current', ticket } }, { claim: { ...claimed, profile_id: otherProfile } },
    { read: { state: 'current', ticket } }, { read: { ...chunk, ticket: otherTicket } },
    { read: { ...chunk, offset: 1 } }, { read: { ...chunk, bytes: 'YQ' } },
    { claim: { ...claimed, digest: '0'.repeat(64) } },
    { claim: { ...claimed, digest: createHash('sha256').update(otherRequest).digest('hex') },
      read: { ...chunk, bytes: otherRequest.toString('base64url') } },
  ]) {
    const { channel, signal } = fixture(overrides)
    await expect(channel.claim(signal)).rejects.toMatchObject({ code: 'stale' })
  }
})

it('rejects a mismatched ticket or progress reply before advancing the upload', async () => {
  const invalidStatuses = [
    { check: { state: 'idle' } }, { check: { state: 'current', ticket: otherTicket } },
    { finish: { state: 'current', ticket } }, { finish: { state: 'completed', ticket: otherTicket } },
  ]
  for (const overrides of invalidStatuses) {
    const { channel, signal } = fixture(overrides)
    await channel.claim(signal)
    const checked = 'check' in overrides
      ? channel.check(ticket, signal) : channel.finish(ticket, { state: 'unavailable' }, signal)
    await expect(checked).rejects.toMatchObject({ code: 'stale' })
  }
  const staged = { state: 'staged', ticket, next_offset: PRIVATE_TWIN_CONTROL_CHUNK_BYTES }
  for (const reply of [{ state: 'idle' }, { ...staged, ticket: otherTicket }, { ...staged, next_offset: 2 }]) {
    const { channel, signal, call } = fixture({ finish: reply })
    await channel.claim(signal)
    await expect(channel.finish(ticket, { state: 'replied', answer: 'a'.repeat(32_000) }, signal))
      .rejects.toMatchObject({ code: 'stale' })
    expect(call.mock.calls.filter(([command]) => command.operation === 'finish')).toHaveLength(1)
  }
})

it('reads the committed role only from the current Profile', async () => {
  const bot = { revision: 3, botId: 'chief', sessionId: 'current-chat' }
  const f = fixture({ 'main-bot': { state: 'main-bot', profile_id: profileId, bot } })
  await expect(f.channel.readMainBot(f.signal)).resolves.toEqual(bot)
  expect(f.call).toHaveBeenCalledWith({ operation: 'main-bot' }, f.signal)
  const swapped = fixture({ 'main-bot': { state: 'main-bot', profile_id: otherProfile, bot } })
  await expect(swapped.channel.readMainBot(swapped.signal)).rejects.toMatchObject({ code: 'stale' })
  const legacy = fixture({ 'main-bot': { state: 'idle' } })
  await expect(legacy.channel.readMainBot(legacy.signal)).rejects.toMatchObject({ code: 'stale' })
})

it('requires the project role to match both the requested Bot and the Profile', async () => {
  const role = { botId: 'worker', isHome: false, lastHomeAssignmentId: null }
  const answer = { state: 'project-role', profile_id: profileId, role }
  const f = fixture({ 'project-role': answer })
  await expect(f.channel.readProjectRole('worker', f.signal)).resolves.toEqual(role)
  expect(f.call).toHaveBeenCalledWith({ operation: 'project-role', botId: 'worker' }, f.signal)
  for (const reply of [{ ...answer, profile_id: otherProfile },
    { ...answer, role: { ...role, botId: 'chief' } }, { state: 'idle' }]) {
    const other = fixture({ 'project-role': reply })
    await expect(other.channel.readProjectRole('worker', other.signal)).rejects.toMatchObject({ code: 'stale' })
  }
})

it('pins the native tool grant, claimant, and release to the same receipt and Profile', async () => {
  const receipt = '875b290c-dcea-4dc0-8009-d38d8c3eec3d'
  const binding = { receipt, presetId: 'private-workbench-turn', allowFile: false }
  const bound = { state: 'execution-bound', profile_id: profileId, receipt, allowFile: false }
  const released = { state: 'execution-released', profile_id: profileId, receipt }
  for (const reply of [{ state: 'idle' }, { ...bound, profile_id: otherProfile }, { ...bound, allowFile: true }]) {
    const { channel, signal } = fixture({ 'execution-bind': reply })
    await expect(channel.bindExecution(binding, signal)).rejects.toMatchObject({ code: 'stale' })
    await expect(channel.releaseExecution(receipt, signal)).resolves.toBeUndefined()
  }
  const idle = fixture({ 'execution-bind': bound, 'execution-claim': { state: 'idle' } })
  await idle.channel.bindExecution(binding, idle.signal)
  await expect(idle.channel.claimExecution(receipt, idle.signal)).resolves.toBeNull()
  const stale = fixture({ 'execution-bind': bound, 'execution-claim': { ...claimed, profile_id: otherProfile } })
  await stale.channel.bindExecution(binding, stale.signal)
  await expect(stale.channel.claimExecution(receipt, stale.signal)).rejects.toMatchObject({ code: 'stale' })
  const makeRequest = (name: string, callTicket = ticket) => {
    const payload = Buffer.from(JSON.stringify({ ticket: callTicket, name, arguments: {} }))
    return { 'execution-bind': bound, 'execution-claim': { ...claimed, total_bytes: payload.length,
      digest: createHash('sha256').update(payload).digest('hex') },
    'execution-read': { ...chunk, bytes: payload.toString('base64url') } }
  }
  for (const frames of [makeRequest('slark_private_twin_workspace_create'), makeRequest('slark_personal_knowledge_read', otherTicket)]) {
    const { channel, signal } = fixture(frames)
    await channel.bindExecution(binding, signal)
    await expect(channel.claimExecution(receipt, signal)).rejects.toMatchObject({ code: 'stale' })
  }
  for (const reply of [released, { ...released, profile_id: otherProfile }]) {
    const { channel, signal } = fixture({ ...makeRequest('slark_personal_knowledge_read'), 'execution-release': reply })
    await channel.bindExecution(binding, signal)
    await channel.claimExecution(receipt, signal)
    await expect(channel.claimExecution(receipt, signal)).rejects.toMatchObject({ code: 'stale' })
    await expect(channel.finishExecution(receipt, otherTicket, {}, signal)).rejects.toMatchObject({ code: 'stale' })
    const result = expect(channel.releaseExecution(receipt, signal))
    if (reply === released) await result.resolves.toBeUndefined()
    else await result.rejects.toMatchObject({ code: 'stale' })
  }
})

it('rejects a Workbench session response outside the original receipt and Profile', async () => {
  const receipt = '875b290c-dcea-4dc0-8009-d38d8c3eec3d'
  const otherReceipt = '5d106e39-89dc-4a59-9112-8a6573f798fe'
  const coordinates = { profile_id: profileId, receipt }
  const bound = { state: 'execution-bound', ...coordinates, allowFile: false }
  const prepare = { state: 'execution-session-prepared', ...coordinates }
  const prompt = { state: 'execution-session-accepted', ...coordinates }
  const snapshot = { state: 'execution-session-absent', ...coordinates }
  for (const wrong of [null, { profile_id: otherProfile }, { receipt: otherReceipt }]) {
    const { channel, signal } = fixture({
      'execution-bind': bound,
      'execution-session-prepare': wrong ? { ...prepare, ...wrong } : { state: 'idle' },
      'execution-session-prompt': wrong ? { ...prompt, ...wrong } : { state: 'idle' },
      'execution-session-snapshot': wrong ? { ...snapshot, ...wrong } : { state: 'idle' },
    })
    await expect(channel.prepareExecutionSession(receipt, signal)).rejects.toMatchObject({ code: 'stale' })
    await channel.bindExecution({ receipt, presetId: 'private-workbench-turn', allowFile: false }, signal)
    await expect(channel.promptExecutionSession(receipt, 'read my note', signal)).rejects.toMatchObject({ code: 'stale' })
    await expect(channel.readExecutionSnapshot(receipt, signal)).rejects.toMatchObject({ code: 'stale' })
  }
  const { channel, signal, call } = fixture({ 'execution-bind': bound })
  await channel.bindExecution({ receipt, presetId: 'private-workbench-turn', allowFile: false }, signal)
  await expect(channel.promptExecutionSession(receipt, '\ud800', signal)).rejects.toMatchObject({ code: 'stale' })
  expect(call.mock.calls.map(([command]) => command.operation)).toEqual(['execution-bind'])
})
