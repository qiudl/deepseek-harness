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

function fixture(patch: Partial<Record<HostPrivateTwinCommand['operation'], unknown>> = {}, receiptRecovery = false) {
  const signal = new AbortController().signal
  const assertCurrent = vi.fn()
  const replies = { 'main-bot': undefined, claim: claimed, read: chunk, check: { state: 'current', ticket },
    finish: { state: 'completed', ticket }, ...patch }
  const call = vi.fn(async (command: HostPrivateTwinCommand) => replies[command.operation])
  const channel = createPrivateTwinControlChannel({ profileId, assertCurrent, call, receiptRecovery })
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

it('reports unavailable main Bot attestation only for the selected Profile', async () => {
  const unavailable = { state: 'main-bot-unavailable', profile_id: profileId }
  const current = fixture({ 'main-bot': unavailable })
  await expect(current.channel.readMainBot(current.signal)).rejects.toThrow('main_bot_attestation_unavailable')
  const swapped = fixture({ 'main-bot': { ...unavailable, profile_id: otherProfile } })
  await expect(swapped.channel.readMainBot(swapped.signal)).rejects.toMatchObject({ code: 'stale' })
})

it('rejects a receipt reservation acknowledged for a different ticket', async () => {
  const receipt = Buffer.alloc(32, 95).toString('base64url')
  const recoveryRequest = { ...request, receiptRecovery: true }
  const bytes = Buffer.from(JSON.stringify(recoveryRequest))
  const { channel, signal, call } = fixture({
    claim: { ...claimed, total_bytes: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') },
    read: { ...chunk, bytes: bytes.toString('base64url') },
    reserve: { state: 'reserved', ticket: otherTicket },
  }, true)
  if (!channel.claimReceiptRecovery || !channel.reserve) throw Error('missing receipt recovery channel')
  await expect(channel.claimReceiptRecovery(signal, false)).resolves.toEqual({ request: recoveryRequest })
  await expect(channel.reserve(ticket, receipt, signal)).rejects.toMatchObject({ code: 'stale' })
  expect(call).toHaveBeenCalledWith({ operation: 'reserve', ticket, receipt }, signal)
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

it('completes Workbench session controls and chunked execution finishes on every platform', async () => {
  const receipt = '875b290c-dcea-4dc0-8009-d38d8c3eec3d'
  const coordinates = { profile_id: profileId, receipt }
  const snapshot = { type: 'snapshot', header: { id: receipt, agentPreset: 'private-workbench-turn', isSeeded: false },
    hasMore: false, records: [] }
  const snapshotBytes = Buffer.from(JSON.stringify(snapshot), 'utf8')
  const toolPayload = Buffer.from(JSON.stringify({ ticket, name: 'slark_personal_knowledge_read', arguments: {} }))
  let snapshotCall = 0
  let finishCall = 0
  const signal = new AbortController().signal
  const channel = createPrivateTwinControlChannel({
    profileId,
    assertCurrent() {},
    async call(command: HostPrivateTwinCommand) {
      switch (command.operation) {
        case 'execution-session-prepare':
          return { state: 'execution-session-prepared', ...coordinates }
        case 'execution-bind':
          return { state: 'execution-bound', ...coordinates, allowFile: false }
        case 'execution-session-prompt':
          return { state: 'execution-session-accepted', ...coordinates }
        case 'execution-session-snapshot':
          if (snapshotCall++ === 0) return { state: 'execution-session-absent', ...coordinates }
          return { state: 'execution-session-snapshot', ...coordinates, ticket,
            total_bytes: snapshotBytes.length, digest: createHash('sha256').update(snapshotBytes).digest('hex') }
        case 'execution-session-read':
          return { state: 'chunk', ticket, offset: 0, bytes: snapshotBytes.toString('base64url') }
        case 'execution-claim':
          return { state: 'claimed', profile_id: profileId, ticket,
            total_bytes: toolPayload.length, digest: createHash('sha256').update(toolPayload).digest('hex') }
        case 'execution-read':
          return { state: 'chunk', ticket, offset: 0, bytes: toolPayload.toString('base64url') }
        case 'execution-finish': {
          finishCall++
          const bytes = Buffer.from(command.bytes, 'base64url')
          const next = command.offset + bytes.length
          return next < command.total_bytes
            ? { state: 'staged', ticket, next_offset: next }
            : { state: 'completed', ticket }
        }
        case 'execution-release':
          return { state: 'execution-released', ...coordinates }
        default:
          throw Error(`unexpected command: ${command.operation}`)
      }
    },
  })
  await expect(channel.promptExecutionSession(receipt, 'unbound', signal)).rejects.toMatchObject({ code: 'stale' })
  await expect(channel.prepareExecutionSession(receipt, signal)).resolves.toEqual({
    sessionId: receipt, presetId: 'private-workbench-turn',
  })
  await channel.bindExecution({ receipt, presetId: 'private-workbench-turn', allowFile: false }, signal)
  await expect(channel.promptExecutionSession(receipt, 'read my note', signal)).resolves.toEqual({ accepted: true })
  await expect(channel.readExecutionSnapshot(receipt, signal)).resolves.toBeNull()
  await expect(channel.readExecutionSnapshot(receipt, signal)).resolves.toEqual(snapshot)
  await expect(channel.claimExecution(receipt, signal)).resolves.toEqual({
    ticket, name: 'slark_personal_knowledge_read', arguments: {},
  })
  await expect(channel.finishExecution(receipt, ticket, { text: 'x'.repeat(PRIVATE_TWIN_CONTROL_CHUNK_BYTES + 16) }, signal))
    .resolves.toBeUndefined()
  expect(finishCall).toBeGreaterThan(1)
  await expect(channel.releaseExecution(receipt, signal)).resolves.toBeUndefined()
})

it('claims a Slark read only with an explicitly negotiated parent', async () => {
  const slark = { operation: 'slark-read', ticket, botId: 'bot', sessionId: 'session',
    callId: 'call', rootCallId: 'call', sourceMessageId: 'user',
    name: 'channels.list', arguments: { project_id: 'project' } }
  const bytes = Buffer.from(JSON.stringify(slark))
  const overrides = {
    claim: { ...claimed, total_bytes: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') },
    read: { ...chunk, bytes: bytes.toString('base64url') },
  }
  const legacy = fixture(overrides)
  await expect(legacy.channel.claim(legacy.signal)).rejects.toThrow('invalid_private_twin_worker_frame')
  const f = fixture(overrides)
  await expect(f.channel.claimSlarkRead(f.signal)).resolves.toEqual({ request: slark })
  expect(f.call).toHaveBeenCalledWith({ operation: 'claim', slarkRead: true }, f.signal)
  await expect(f.channel.finish(ticket, { state: 'slark-read-result', result: { items: [] } }, f.signal))
    .resolves.toEqual({ completed: true })
})
