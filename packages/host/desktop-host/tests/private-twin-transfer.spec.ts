import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createPrivateTwinControlChannel } from '../src/private-twin-client.ts'
import { PrivateTwinTransfer } from '../src/private-twin-transfer.ts'
import { parsePrivateTwinWorkerCommand, type PrivateTwinWorkerCommand, type PrivateTwinWorkerReply } from '../src/private-twin-worker-protocol.ts'

const originalProfile = 'b3eeeaf0-6d61-4f7c-a6ad-feccae862c10'
const otherProfile = 'ba663a74-8112-4757-a607-1941cae198b5'
const ticket = Buffer.alloc(32, 47).toString('base64url')
const request = { operation: 'send', ticket, botId: 'bot', sessionId: 'session',
  callId: 'call', rootCallId: 'call', sourceMessageId: 'user', content: 'question' } as const
const claim = { operation: 'claim' } as const
const check = { operation: 'check', ticket } as const
const result = { state: 'accepted', receipt: ticket } as const
const encoded = Buffer.from(JSON.stringify(result))
const complete = { operation: 'finish', ticket, offset: 0, bytes: encoded.toString('base64url'),
  total_bytes: encoded.length, digest: createHash('sha256').update(encoded).digest('hex') } as const

function fixture() {
  const signal = new AbortController().signal
  const transfer = new PrivateTwinTransfer(signal)
  const operate = vi.fn(async (command: PrivateTwinWorkerCommand): Promise<PrivateTwinWorkerReply> => {
    if (command.operation === 'claim') return { request }
    if (command.operation === 'check') return { current: true }
    return { completed: true }
  })
  const authorize = vi.fn(() => originalProfile)
  const owner = { key: 'paired-account', signal, authorize, capture: () => ({ assertCurrent() {}, operate }) }
  return { transfer, owner, operate, authorize }
}

it('serializes claims and refuses another account without consuming the original lease', async () => {
  const { transfer, owner, operate } = fixture()
  const captured = Promise.withResolvers<PrivateTwinWorkerReply>()
  operate.mockImplementationOnce(async () => captured.promise)
  const pending = transfer.execute(claim, owner)
  await expect(transfer.execute(claim, owner)).rejects.toMatchObject({ code: 'busy' })
  captured.resolve({ request })
  await expect(pending).resolves.toMatchObject({ state: 'claimed', ticket })
  await expect(transfer.execute(claim, owner)).rejects.toMatchObject({ code: 'busy' })
  await expect(transfer.execute(check, { ...owner, key: 'different-account' })).rejects.toMatchObject({ code: 'stale' })
  await expect(transfer.execute({ ...check, ticket: Buffer.alloc(32, 31).toString('base64url') }, owner))
    .rejects.toMatchObject({ code: 'stale' })
  await expect(transfer.execute(complete, owner)).resolves.toEqual({ state: 'completed', ticket })
  operate.mockResolvedValueOnce({ request: null })
  await expect(transfer.execute(claim, owner)).resolves.toEqual({ state: 'idle' })
})

it('rechecks Account scope after Worker I/O and retires a cleared transfer during a check', async () => {
  const { transfer, owner, operate, authorize } = fixture()
  authorize.mockReturnValueOnce(originalProfile).mockReturnValueOnce(otherProfile)
  await expect(transfer.execute(claim, owner)).rejects.toMatchObject({ code: 'stale' })
  await transfer.execute(claim, owner)
  operate.mockImplementationOnce(async () => { transfer.clear(); return { current: true } })
  await expect(transfer.execute(check, owner)).rejects.toMatchObject({ code: 'stale' })
  await transfer.execute(claim, owner)
  authorize.mockReturnValueOnce(originalProfile).mockReturnValueOnce(originalProfile).mockReturnValueOnce(otherProfile)
  await expect(transfer.execute(check, owner)).rejects.toMatchObject({ code: 'stale' })
})

it('rejects out-of-bounds reads and an upload that resumes at a different offset', async () => {
  const { transfer, owner, operate } = fixture()
  const header = await transfer.execute(claim, owner)
  assertClaimed(header)
  await expect(transfer.execute({ operation: 'read', ticket, offset: header.total_bytes }, owner))
    .rejects.toMatchObject({ code: 'stale' })
  await transfer.execute(claim, owner)
  const first = { ...complete, bytes: encoded.subarray(0, 1).toString('base64url') }
  await expect(transfer.execute(first, owner)).resolves.toEqual({ state: 'staged', ticket, next_offset: 1 })
  const skipped = { ...complete, offset: 2, bytes: encoded.subarray(2).toString('base64url') }
  await expect(transfer.execute(skipped, owner)).rejects.toMatchObject({ code: 'stale' })
  expect(operate.mock.calls.some(([command]) => command.operation === 'finish')).toBe(false)
})

function assertClaimed<T extends { state: string }>(result: T): asserts result is Extract<T, { state: 'claimed' }> {
  if (result.state !== 'claimed') throw Error('expected a claimed transfer')
}

it('expires a live transfer without invalidating the replacement when an old deadline fires', async () => {
  const { transfer, owner } = fixture()
  const first = new AbortController(), second = new AbortController(), third = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(first.signal)
    .mockReturnValueOnce(second.signal).mockReturnValueOnce(third.signal)
  try {
    await transfer.execute(claim, owner)
    await transfer.execute(complete, owner)
    await transfer.execute(claim, owner)
    first.abort()
    await expect(transfer.execute(check, owner)).resolves.toEqual({ state: 'current', ticket })
    second.abort()
    await expect(transfer.execute(check, owner)).rejects.toMatchObject({ code: 'stale' })
    await expect(transfer.execute(claim, owner)).resolves.toMatchObject({ state: 'claimed', ticket })
    third.abort()
  } finally { timeout.mockRestore() }
})

it('preserves the invocation lease and rechecks account ownership for a main Bot read', async () => {
  const { transfer, owner, operate, authorize } = fixture()
  const bot = { revision: 2, botId: 'chief', sessionId: 'private-chat' }
  await transfer.execute(claim, owner)
  operate.mockResolvedValueOnce(bot)
  await expect(transfer.execute({ operation: 'main-bot' }, owner))
    .resolves.toEqual({ state: 'main-bot', profile_id: originalProfile, bot })
  await expect(transfer.execute(check, owner)).resolves.toEqual({ state: 'current', ticket })
  operate.mockResolvedValueOnce(bot)
  authorize.mockReturnValueOnce(originalProfile).mockReturnValueOnce(otherProfile)
  await expect(transfer.execute({ operation: 'main-bot' }, owner))
    .rejects.toMatchObject({ code: 'stale' })
})

it('keeps a claimed invocation while reading a project role and rejects a swapped Bot', async () => {
  const { transfer, owner, operate } = fixture()
  const role = { botId: 'bot', isHome: false, lastHomeAssignmentId: null }
  const command = { operation: 'project-role', botId: 'bot' } as const
  await transfer.execute(claim, owner)
  operate.mockResolvedValueOnce(role)
  await expect(transfer.execute(command, owner)).resolves.toEqual({ state: 'project-role', profile_id: originalProfile, role })
  operate.mockResolvedValueOnce({ ...role, botId: 'chief' })
  await expect(transfer.execute(command, owner)).rejects.toThrow('invalid_private_twin_worker_frame')
  await expect(transfer.execute(check, owner)).resolves.toEqual({ state: 'current', ticket })
})

const executionReceipt = '875b290c-dcea-4dc0-8009-d38d8c3eec3d'
const executionBind = { operation: 'execution-bind', receipt: executionReceipt, presetId: 'private-workbench-turn', allowFile: false } as const
const executionClaim = { operation: 'execution-claim', receipt: executionReceipt } as const
const executionRelease = { operation: 'execution-release', receipt: executionReceipt } as const
const knowledge = 'slark_personal_knowledge_read' as const
const toolCall = { ticket, name: knowledge, arguments: { search: 'authorized query' } } as const
const bound = { bound: true, tools: [knowledge] } as const

it('delivers every history role once, after ordered chunks under the same Account and Worker', async () => {
  const { transfer, owner, operate } = fixture()
  const history = { workbenchId: originalProfile, conversationId: otherProfile, generation: '1', headRevision: '4',
    leaseEpoch: '2', expiresAtMs: Date.now() + 30_000, historyTruncated: false,
    history: [{ role: 'user', content: 'User says hello' }, { role: 'assistant', content: '界'.repeat(10_000) }] } as const
  operate.mockImplementationOnce(async (command) => {
    expect(parsePrivateTwinWorkerCommand(command)).toEqual({
      operation: 'execution-session-history', receipt: executionReceipt, history,
    })
    return { accepted: true }
  })
  let chunkCount = 0
  const channel = createPrivateTwinControlChannel({
    profileId: originalProfile,
    assertCurrent() {},
    async call(command) {
      chunkCount++
      if (command.operation === 'execution-session-history' && command.offset > 0) {
        await expect(transfer.execute(command, { ...owner, key: 'another-account' })).rejects.toMatchObject({ code: 'stale' })
        expect(operate).not.toHaveBeenCalled()
      }
      return transfer.execute(command, owner)
    },
  })
  await channel.uploadRunHistory(executionReceipt, history, owner.signal)
  expect(chunkCount).toBeGreaterThan(1)
  expect(operate).toHaveBeenCalledTimes(1)
  await expect(channel.uploadRunHistory(executionReceipt, { ...history, expiresAtMs: 1 }, owner.signal))
    .rejects.toMatchObject({ code: 'stale' })
  expect(operate).toHaveBeenCalledTimes(1)
})

it('discards incomplete history when the Worker changes and checks the digest before delivery', async () => {
  const { transfer, owner, operate } = fixture()
  let current = true
  const original = { ...owner, capture: () => ({ operate, assertCurrent() {
    if (!current) throw Error('worker_changed')
  } }) }
  const bytes = Buffer.from(JSON.stringify({ workbenchId: originalProfile, conversationId: otherProfile, generation: '1',
    headRevision: '4', leaseEpoch: '2', expiresAtMs: Date.now() + 30_000, historyTruncated: false, history: [] }))
  const command = { operation: 'execution-session-history', receipt: executionReceipt, ticket,
    digest: createHash('sha256').update(bytes).digest('hex'), total_bytes: bytes.length } as const
  const first = { ...command, offset: 0, bytes: bytes.subarray(0, 1).toString('base64url') }
  const last = { ...command, offset: 1, bytes: bytes.subarray(1).toString('base64url') }
  await expect(transfer.execute(first, original)).resolves.toEqual({ state: 'staged', ticket, next_offset: 1 })
  current = false
  await expect(transfer.execute(last, owner)).rejects.toThrow('worker_changed')
  await expect(transfer.execute(last, owner)).rejects.toMatchObject({ code: 'stale' })
  await expect(transfer.execute({ ...first, digest: 'a'.repeat(64), bytes: bytes.toString('base64url') }, owner))
    .rejects.toMatchObject({ code: 'stale' })
  expect(operate).not.toHaveBeenCalled()
})

it('routes outstanding tool claims to their respective Workbench receipts', async () => {
  const { transfer, owner, operate } = fixture()
  const secondTicket = Buffer.alloc(32, 48).toString('base64url')
  operate.mockResolvedValueOnce(bound).mockResolvedValueOnce(bound)
  await transfer.execute(executionBind, owner)
  await transfer.execute({ ...executionBind, receipt: otherProfile }, owner)

  operate.mockResolvedValueOnce({ request: toolCall })
  await transfer.execute(executionClaim, owner)
  operate.mockResolvedValueOnce({ request: { ...toolCall, ticket: secondTicket } })
  await expect(transfer.execute({ ...executionClaim, receipt: otherProfile }, owner))
    .resolves.toMatchObject({ state: 'claimed', ticket: secondTicket })

  operate.mockResolvedValueOnce({ released: true })
  await transfer.execute(executionRelease, owner)
  operate.mockResolvedValueOnce({ current: true })
  await expect(transfer.execute({ operation: 'execution-read', ticket: secondTicket, offset: 0 }, owner))
    .resolves.toMatchObject({ state: 'chunk', ticket: secondTicket })
  expect(operate).toHaveBeenLastCalledWith({ operation: 'execution-check', receipt: otherProfile, ticket: secondTicket },
    expect.any(AbortSignal))
})

it('keeps the original tool lease when the Worker repeats its ticket for a different receipt', async () => {
  const { transfer, owner, operate } = fixture()
  operate.mockResolvedValueOnce(bound).mockResolvedValueOnce(bound)
  await transfer.execute(executionBind, owner)
  await transfer.execute({ ...executionBind, receipt: otherProfile }, owner)
  operate.mockResolvedValueOnce({ request: toolCall })
  await transfer.execute(executionClaim, owner)
  operate.mockResolvedValueOnce({ request: toolCall })
  await expect(transfer.execute({ ...executionClaim, receipt: otherProfile }, owner))
    .rejects.toMatchObject({ code: 'stale' })
  operate.mockResolvedValueOnce({ current: true })
  await expect(transfer.execute({ operation: 'execution-read', ticket, offset: 0 }, owner))
    .resolves.toMatchObject({ state: 'chunk', ticket })
  expect(operate).toHaveBeenLastCalledWith({ operation: 'execution-check', receipt: executionReceipt, ticket },
    expect.any(AbortSignal))
})

it('keeps snapshot chunks readable across interleaved Workbench receipts', async () => {
  const { transfer, owner, operate } = fixture()
  const snapshot = (id: string) => ({ type: 'snapshot', header: { id,
    agentPreset: 'private-workbench-turn', isSeeded: false }, hasMore: false, records: ['x'.repeat(30_000)] })
  const open = { operation: 'execution-session-snapshot', receipt: executionReceipt } as const
  const second = { ...open, receipt: otherProfile }
  operate.mockResolvedValueOnce({ snapshot: snapshot(executionReceipt) })
  const header = await transfer.execute(open, owner)
  if (header.state !== 'execution-session-snapshot') throw Error('expected first snapshot')
  operate.mockResolvedValueOnce({ snapshot: null })
  await expect(transfer.execute(second, owner)).resolves.toMatchObject({ state: 'execution-session-absent' })
  operate.mockResolvedValueOnce({ snapshot: snapshot(otherProfile) })
  const secondHeader = await transfer.execute(second, owner)
  if (secondHeader.state !== 'execution-session-snapshot') throw Error('expected second snapshot')

  for (const snapshotHeader of [header, secondHeader]) {
    const read = { operation: 'execution-session-read', ticket: snapshotHeader.ticket, offset: 0 } as const
    const initial = await transfer.execute(read, owner)
    if (initial.state !== 'chunk') throw Error('expected first chunk')
    const offset = Buffer.from(initial.bytes, 'base64url').length
    expect(offset).toBeLessThan(snapshotHeader.total_bytes)
    await expect(transfer.execute({ ...read, offset }, owner)).resolves.toMatchObject({ state: 'chunk', offset })
    await expect(transfer.execute(read, owner)).rejects.toMatchObject({ code: 'stale' })
  }
})

it('queues a Workbench command while the shared connection awaits a Worker response', async () => {
  const { transfer, owner, operate } = fixture()
  const first = Promise.withResolvers<PrivateTwinWorkerReply>()
  operate.mockImplementationOnce(() => first.promise).mockResolvedValueOnce({ snapshot: null })
  const open = { operation: 'execution-session-snapshot', receipt: executionReceipt } as const
  const observing = transfer.execute(open, owner)
  const queued = transfer.execute({ ...open, receipt: otherProfile }, owner)
  const settled = Promise.all([observing, queued])
  first.resolve({ snapshot: null })
  await expect(settled).resolves.toEqual([
    { state: 'execution-session-absent', profile_id: originalProfile, receipt: executionReceipt },
    { state: 'execution-session-absent', profile_id: originalProfile, receipt: otherProfile },
  ])
})

it('rejects a queued Workbench request before capturing a changed Account Profile', async () => {
  const { transfer, owner, operate } = fixture()
  const first = Promise.withResolvers<PrivateTwinWorkerReply>()
  operate.mockImplementationOnce(() => first.promise).mockResolvedValueOnce({ snapshot: null })
  const open = { operation: 'execution-session-snapshot', receipt: executionReceipt } as const
  const observing = transfer.execute(open, owner)
  let profile = originalProfile as string
  const capture = vi.fn(owner.capture)
  const queued = transfer.execute({ ...open, receipt: otherProfile }, {
    ...owner, authorize: () => profile, capture,
  })
  profile = otherProfile
  const rejected = expect(queued).rejects.toMatchObject({ code: 'stale' })
  first.resolve({ snapshot: null })
  await observing
  await rejected
  expect(capture).not.toHaveBeenCalled()
})

it('bounds unread Workbench snapshots without evicting a different receipt', async () => {
  const { transfer, owner, operate } = fixture()
  const open = (index: number) => {
    const receipt = `875b290c-dcea-4dc0-8009-d38d8c3eec3${index}`
    operate.mockResolvedValueOnce({ snapshot: { type: 'snapshot', header: { id: receipt,
      agentPreset: 'private-workbench-turn', isSeeded: false }, hasMore: false, records: [] } })
    return transfer.execute({ operation: 'execution-session-snapshot', receipt }, owner)
  }
  const first = await open(0)
  if (first.state !== 'execution-session-snapshot') throw Error('expected first snapshot')
  for (let index = 1; index < 8; index++) await open(index)
  await expect(open(8)).rejects.toMatchObject({ code: 'busy' })
  await expect(transfer.execute({ operation: 'execution-session-read', ticket: first.ticket, offset: 0 }, owner))
    .resolves.toMatchObject({ state: 'chunk', ticket: first.ticket })
  await expect(open(8)).resolves.toMatchObject({ state: 'execution-session-snapshot' })
})

it('refuses a fragment when the active Worker has revoked that receipt and ticket', async () => {
  const { transfer, owner, operate } = fixture()
  operate.mockResolvedValueOnce(bound)
  await transfer.execute(executionBind, owner)
  operate.mockResolvedValueOnce({ request: toolCall })
  await transfer.execute(executionClaim, owner)
  operate.mockRejectedValueOnce(new Error('Worker revoked the receipt'))
  const fragment = { operation: 'execution-read', ticket, offset: 0 } as const
  await expect(transfer.execute(fragment, owner)).rejects.toThrow('Worker revoked the receipt')
  expect(operate).toHaveBeenCalledWith({ operation: 'execution-check', receipt: executionReceipt, ticket },
    expect.any(AbortSignal))
  await expect(transfer.execute(fragment, owner)).rejects.toMatchObject({ code: 'stale' })
  expect(operate).toHaveBeenCalledWith(executionRelease, expect.any(AbortSignal))
})

it('isolates native tool authority from other accounts, claimed transfers, and stale capabilities', async () => {
  const { transfer, owner, authorize, operate } = fixture()
  await expect(transfer.execute(executionClaim, owner)).rejects.toMatchObject({ code: 'stale' })
  operate.mockResolvedValueOnce(bound)
  await transfer.execute(executionBind, owner)
  await expect(transfer.execute(executionBind, owner)).rejects.toMatchObject({ code: 'busy' })
  await expect(transfer.execute(executionClaim, { ...owner, key: 'replacement-account' })).rejects.toMatchObject({ code: 'stale' })
  operate.mockResolvedValueOnce({ request: null })
  await expect(transfer.execute(executionClaim, owner)).resolves.toEqual({ state: 'idle' })
  operate.mockResolvedValueOnce({ request: toolCall })
  await expect(transfer.execute(executionClaim, owner)).resolves.toMatchObject({ state: 'claimed', ticket })
  await expect(transfer.execute(executionClaim, owner)).rejects.toMatchObject({ code: 'busy' })
  operate.mockResolvedValueOnce({ released: true })
  await expect(transfer.execute(executionRelease, owner)).resolves.toMatchObject({ state: 'execution-released' })
  operate.mockResolvedValueOnce(bound)
  await transfer.execute(executionBind, owner)
  authorize.mockReturnValueOnce(otherProfile)
  await expect(transfer.execute(executionClaim, owner)).rejects.toMatchObject({ code: 'stale' })
  expect(operate.mock.calls.filter(([command]) => command.operation === 'execution-release')).toHaveLength(2)
})

it('revokes only capabilities this connection successfully bound', async () => {
  const { transfer, owner, authorize, operate } = fixture()
  operate.mockRejectedValueOnce(new Error('another connection already bound the Session'))
  await expect(transfer.execute(executionBind, owner)).rejects.toThrow('another connection')
  expect(operate.mock.calls.filter(([command]) => command.operation === 'execution-release')).toHaveLength(0)
  operate.mockResolvedValueOnce(bound)
  authorize.mockReturnValueOnce(originalProfile).mockReturnValueOnce(otherProfile)
  await expect(transfer.execute(executionBind, owner)).rejects.toMatchObject({ code: 'stale' })
  expect(operate.mock.calls.filter(([command]) => command.operation === 'execution-release')).toHaveLength(1)
  operate.mockResolvedValueOnce(bound)
  await transfer.execute(executionBind, owner)
  operate.mockResolvedValueOnce({ request: { ...toolCall, name: 'slark_private_twin_workspace_create' } })
  await expect(transfer.execute(executionClaim, owner)).rejects.toMatchObject({ code: 'stale' })
  await expect(transfer.execute(executionClaim, owner)).rejects.toMatchObject({ code: 'stale' })
  expect(operate.mock.calls.filter(([command]) => command.operation === 'execution-release')).toHaveLength(2)
})

it('expires or clears native tool authority before any subsequent fragment', async () => {
  const { transfer, owner, operate } = fixture()
  const lifetime = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(lifetime.signal)
  try {
    operate.mockResolvedValueOnce(bound)
    await transfer.execute(executionBind, owner)
    operate.mockResolvedValueOnce({ request: toolCall })
    await transfer.execute(executionClaim, owner)
    lifetime.abort()
    await expect(transfer.execute({ operation: 'execution-read', ticket, offset: 0 }, owner))
      .rejects.toMatchObject({ code: 'stale' })
    const other = { ...executionBind, receipt: otherProfile }
    operate.mockResolvedValueOnce(bound)
    await transfer.execute(other, owner)
    transfer.clear()
    await expect(transfer.execute({ ...executionClaim, receipt: otherProfile }, owner)).rejects.toMatchObject({ code: 'stale' })
  } finally { timeout.mockRestore() }
})

it('an old binding timer preserves its replacement and in-flight authority changes revoke it', async () => {
  const { transfer, owner, authorize, operate } = fixture()
  const lifetime = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(lifetime.signal)
  try {
    operate.mockResolvedValueOnce(bound)
    await transfer.execute(executionBind, owner)
    operate.mockResolvedValueOnce({ released: true })
    await transfer.execute(executionRelease, owner)
    operate.mockResolvedValueOnce(bound)
    await transfer.execute(executionBind, owner)
    lifetime.abort()
    operate.mockResolvedValueOnce({ request: null })
    await expect(transfer.execute(executionClaim, owner)).resolves.toEqual({ state: 'idle' })
    operate.mockImplementationOnce(async () => {
      authorize.mockReturnValueOnce(otherProfile)
      return { request: toolCall }
    })
    await expect(transfer.execute(executionClaim, owner)).rejects.toMatchObject({ code: 'stale' })
    await expect(transfer.execute(executionClaim, owner)).rejects.toMatchObject({ code: 'stale' })
  } finally { timeout.mockRestore() }
})

it('discards native replies when the Account switches while the Worker is responding', async () => {
  const { transfer, owner, operate, authorize } = fixture()
  const prepare = { operation: 'execution-session-prepare', receipt: executionReceipt } as const
  const prompt = { operation: 'execution-session-prompt', receipt: executionReceipt,
    encoded_content: Buffer.from('read my notes').toString('base64url') } as const
  await expect(transfer.execute(prompt, owner)).rejects.toMatchObject({ code: 'stale' })
  expect(operate).not.toHaveBeenCalled()
  authorize.mockReturnValueOnce(originalProfile).mockReturnValueOnce(otherProfile)
  operate.mockResolvedValueOnce({ sessionId: executionReceipt, presetId: 'private-workbench-turn' })
  await expect(transfer.execute(prepare, owner)).rejects.toMatchObject({ code: 'stale' })
  operate.mockResolvedValueOnce(bound)
  await transfer.execute(executionBind, owner)
  operate.mockResolvedValueOnce({ accepted: true })
  authorize.mockReturnValueOnce(originalProfile).mockReturnValueOnce(otherProfile)
  await expect(transfer.execute(prompt, owner)).rejects.toMatchObject({ code: 'stale' })
})

it('keeps a replacement Workbench snapshot readable until its own transfer deadline', async () => {
  const { transfer, owner, operate } = fixture()
  const snapshot = { type: 'snapshot', header: { id: executionReceipt,
    agentPreset: 'private-workbench-turn', isSeeded: false }, hasMore: false, records: [] }
  const open = { operation: 'execution-session-snapshot', receipt: executionReceipt } as const
  const deadlines = [new AbortController(), new AbortController(), new AbortController()]
  const realTimeout = AbortSignal.timeout.bind(AbortSignal)
  let next = 0
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms =>
    ms === 12_000 ? deadlines[next++]!.signal : realTimeout(ms))
  async function begin() {
    operate.mockResolvedValueOnce({ snapshot })
    const result = await transfer.execute(open, owner)
    if (result.state !== 'execution-session-snapshot') throw Error('expected snapshot transfer')
    return { operation: 'execution-session-read', ticket: result.ticket, offset: 0 } as const
  }
  try {
    const previous = await begin()
    const current = await begin()
    deadlines[0]!.abort()
    await expect(transfer.execute(previous, owner)).rejects.toMatchObject({ code: 'stale' })
    await expect(transfer.execute(current, { ...owner, key: 'another-account' })).rejects.toMatchObject({ code: 'stale' })
    await expect(transfer.execute({ ...current, offset: 1024 }, owner)).rejects.toMatchObject({ code: 'stale' })
    await expect(transfer.execute(current, owner)).resolves.toMatchObject({ state: 'chunk', ticket: current.ticket })
    const expired = await begin()
    deadlines[2]!.abort()
    await expect(transfer.execute(expired, owner)).rejects.toMatchObject({ code: 'stale' })
  } finally {
    timeout.mockRestore()
    for (const deadline of deadlines) deadline.abort()
  }
})

it('completes Workbench session controls, execution reads/finishes, and ignores revocation rejection', async () => {
  const { transfer, owner, operate } = fixture()
  const prepare = { operation: 'execution-session-prepare', receipt: executionReceipt } as const
  const prompt = { operation: 'execution-session-prompt', receipt: executionReceipt,
    encoded_content: Buffer.from('read my notes').toString('base64url') } as const
  const open = { operation: 'execution-session-snapshot', receipt: executionReceipt } as const

  operate.mockResolvedValueOnce({ sessionId: executionReceipt, presetId: 'private-workbench-turn' })
  await expect(transfer.execute(prepare, owner)).resolves.toEqual({
    state: 'execution-session-prepared', profile_id: originalProfile, receipt: executionReceipt,
  })
  operate.mockResolvedValueOnce({ snapshot: null })
  await expect(transfer.execute(open, owner)).resolves.toEqual({
    state: 'execution-session-absent', profile_id: originalProfile, receipt: executionReceipt,
  })

  // Multi-chunk snapshot read leaves the lease intact until the final chunk.
  const largeSnapshot = { type: 'snapshot', header: { id: executionReceipt,
    agentPreset: 'private-workbench-turn', isSeeded: false }, hasMore: false,
  records: [{ type: 'event', id: 'e1', payload: 'p'.repeat(30_000) }] }
  operate.mockResolvedValueOnce({ snapshot: largeSnapshot })
  const header = await transfer.execute(open, owner)
  if (header.state !== 'execution-session-snapshot') throw Error('expected snapshot header')
  const firstChunk = await transfer.execute({ operation: 'execution-session-read', ticket: header.ticket, offset: 0 }, owner)
  if (firstChunk.state !== 'chunk') throw Error('expected first snapshot chunk')
  const firstLen = Buffer.from(firstChunk.bytes, 'base64url').length
  expect(firstLen).toBeLessThan(header.total_bytes)
  await expect(transfer.execute({ operation: 'execution-session-read', ticket: header.ticket, offset: firstLen }, owner))
    .resolves.toMatchObject({ state: 'chunk', ticket: header.ticket, offset: firstLen })

  // Bound execution prompt, claim, read, finish, and revocation error tolerance.
  operate.mockResolvedValueOnce(bound)
  await transfer.execute(executionBind, owner)
  operate.mockResolvedValueOnce({ accepted: true })
  await expect(transfer.execute(prompt, owner)).resolves.toEqual({
    state: 'execution-session-accepted', profile_id: originalProfile, receipt: executionReceipt,
  })
  operate.mockResolvedValueOnce({ request: toolCall })
  const claimed = await transfer.execute(executionClaim, owner)
  if (claimed.state !== 'claimed') throw Error('expected claimed execution')
  operate.mockResolvedValueOnce({ current: true })
  await expect(transfer.execute({ operation: 'execution-read', ticket: claimed.ticket, offset: 0 }, owner))
    .resolves.toMatchObject({ state: 'chunk', ticket: claimed.ticket, offset: 0 })
  const out = Buffer.from(JSON.stringify({ ok: true }), 'utf8')
  operate.mockResolvedValueOnce({ current: true }).mockResolvedValueOnce({ completed: true })
  await expect(transfer.execute({
    operation: 'execution-finish', ticket: claimed.ticket, offset: 0,
    bytes: out.toString('base64url'), total_bytes: out.length,
    digest: createHash('sha256').update(out).digest('hex'),
  }, owner)).resolves.toEqual({ state: 'completed', ticket: claimed.ticket })

  // Digest mismatch on finish and profile switch under an active lease both fail closed.
  await transfer.execute(claim, owner)
  await expect(transfer.execute({ ...complete, digest: '0'.repeat(64) }, owner)).rejects.toMatchObject({ code: 'stale' })
  await transfer.execute(claim, owner)
  const switched = { ...owner, authorize: () => otherProfile }
  // Profile switch also revokes active execution bindings and absorbs worker rejection.
  operate.mockRejectedValueOnce(new Error('worker exited'))
  await expect(transfer.execute(check, switched)).rejects.toMatchObject({ code: 'stale' })
  await new Promise((resolve) => { setTimeout(resolve, 0) })
})
