import { createServer, request, type IncomingMessage } from 'node:http'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopNativeRoomOperations, handleDesktopNativeRoomOperationRequest } from '../src/desktop-native-room-operations.ts'

const token = 'A'.repeat(43)
const staleToken = 'B'.repeat(43)
const member = '22222222-2222-4222-8222-222222222222'
const command = { operation: 'messages', room_id: 'room_1', member_id: member,
  cycle: 1, after_seq: 5, limit: 2 }

async function fixture(run: Parameters<typeof handleDesktopNativeRoomOperationRequest>[3],
  notifySettled?: (nonce: string) => void) {
  const operations = createDesktopNativeRoomOperations(notifySettled)
  const server = createServer((req, res) => {
    void operations.handle(req, res, token, run)
  })
  await new Promise<void>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes) })
  onTestFinished(async () => {
    server.closeAllConnections()
    await operations.dispose()
    await new Promise<void>((yes, no) => server.close((error) => {
      if (error) no(error)
      else yes()
    }))
  })
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  const post = (body: object, credential = token, headers: Record<string, string> = {}) => fetch(url, { method: 'POST',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body) })
  return { post, dispose: () => operations.dispose() }
}

it('keeps native room lines behind the private worker token and exact cursor', async () => {
  const value = { state: 'ok', room_id: 'room_1', next_seq: 6, last_seq: 6,
    messages: [{ seq: 6, source_kind: 'user', message_id: 'message-6', text: 'hello' }] }
  const run = vi.fn(async () => value)
  const f = await fixture(run)
  expect((await f.post(command, 'wrong')).status).toBe(403)
  expect((await f.post({ ...command, secret: 'x' })).status).toBe(400)
  expect(run).not.toHaveBeenCalled()
  const reply = await f.post(command)
  expect(reply.status).toBe(200)
  expect(reply.headers.get('cache-control')).toBe('no-store')
  expect(await reply.json()).toEqual(value)
  expect(run).toHaveBeenCalledWith(command, expect.any(AbortSignal))
})

it('rejects a page from another room and strips plugin errors', async () => {
  const f = await fixture(async () => ({ state: 'ok', room_id: 'other',
    next_seq: 6, last_seq: 6, messages: [] }))
  expect((await f.post(command)).status).toBe(422)
  const g = await fixture(async () => { throw Error('private details') })
  expect(await (await g.post(command)).json()).toEqual({ error: 'unavailable' })
})

it('accepts a parent turn only on a negotiated private worker page', async () => {
  const page = { ...command, operation: 'turns' }
  const result = { state: 'turns', room_id: page.room_id, member_id: member, cycle: 1,
    group_id: '11111111-1111-4111-8111-111111111111', next_seq: 6, turns: [
      { turn_id: '33333333-3333-5333-8333-333333333333', trigger_room_seq: 6, turn_order: 2,
        parent_turn_id: '44444444-4444-4444-8444-444444444444' },
    ] }
  const run = vi.fn(async () => result)
  const f = await fixture(run)
  expect((await f.post({ ...page, relay_version: 2 })).status).toBe(400)
  expect(run).not.toHaveBeenCalled()
  expect((await f.post(page)).status).toBe(422)
  const negotiated = { ...page, relay_version: 1 }
  expect(await (await f.post(negotiated)).json()).toEqual(result)
  expect(run).toHaveBeenLastCalledWith(negotiated, expect.any(AbortSignal))
})

it('submits a large valid mirror roster only through its prepared worker request', async () => {
  const id = randomUUID(), issuedAt = Date.now(), tail = Number.MAX_SAFE_INTEGER
  const origin = 'https://' + Array<string>(31).fill('a'.repeat(63)).join('.')
  const members = [...Array.from({ length: 90 }, (_, i) =>
    'bot:' + String(i).padStart(4, '0') + 'a'.repeat(252)), 'user:' + id]
  const target = { operation: 'mirror-membership', room_id: 'r'.repeat(256), binding_id: id,
    review_revision: '9223372036854775807', challenge_id: randomUUID(), slark_audience: origin,
    expires_at: issuedAt + 30_000, include_group_tail: true, group_after_seq: tail - 32 }
  const roster = { state: 'mirror_membership', room_id: target.room_id, binding_id: id, workspace_id: id,
    members, members_digest: createHash('sha256').update(JSON.stringify(members)).digest('hex'),
    group_tail_seq: tail, group_backlog: Array.from({ length: 32 }, (_, index) => ({
      seq: tail - 31 + index, event_id: randomUUID(), kind: 'same_binding_echo',
      origin_channel_seq: tail - 31 + index,
    })) }
  const submission = { operation: 'mirror-membership-submit', actor_id: id, computer_id: id,
    assertion: { schema_version: 1, purpose: 'channel_mirror_membership', target, roster,
      authority_environment_id: id, account_binding_handle: 'b'.repeat(256), authority_binding_version: tail,
      account_issuer: origin, account_subject: id, installation_id: id, installation_public_key: token,
      host_instance_id: id, process_nonce: token, issued_at: issuedAt, signature: 'A'.repeat(86) } }
  expect(Buffer.byteLength(JSON.stringify(submission))).toBeGreaterThan(32_768)

  const admitted = Promise.withResolvers<undefined>()
  const provider = Promise.withResolvers<{ state: 'verified' }>()
  const notifySettled = vi.fn<(nonce: string) => void>()
  const run = vi.fn<Parameters<typeof handleDesktopNativeRoomOperationRequest>[3]>(() => {
    admitted.resolve(undefined)
    return provider.promise
  })
  const f = await fixture(run, notifySettled)
  const clock = vi.spyOn(process.hrtime, 'bigint').mockReturnValue(1_000_000_000n)
  onTestFinished(() => { clock.mockRestore() })
  const nonce = randomBytes(32).toString('base64url')
  const drain = { 'x-dsh-native-drain': nonce }
  const compactMembers = members.slice(-1)
  const small = { ...submission, assertion: { ...submission.assertion, roster: {
    ...roster, members: compactMembers,
    members_digest: createHash('sha256').update(JSON.stringify(compactMembers)).digest('hex'),
  } } }
  expect((await f.post(small)).status).toBe(422)
  expect((await f.post(submission, token, drain)).status).toBe(400)
  expect((await f.post({}, token, { 'x-dsh-native-prepare': nonce,
    'x-dsh-native-prepare-until': (process.hrtime.bigint() + 5_000_000_000n).toString() })).status).toBe(204)
  expect((await f.post(submission, staleToken, drain)).status).toBe(403)
  expect(run).not.toHaveBeenCalled()
  const active = f.post(submission, token, drain)
  try {
    await Promise.race([admitted.promise, active.then(() => { throw Error('provider was not admitted') })])
    expect((await f.post({}, token, { 'x-dsh-native-settlement': nonce })).status).toBe(202)
    expect((await f.post(small, token, drain)).status).toBe(422)
    expect(notifySettled).not.toHaveBeenCalled()
  } finally {
    provider.resolve({ state: 'verified' })
  }
  expect(await (await active).json()).toEqual({ state: 'verified' })
  expect(run).toHaveBeenCalledExactlyOnceWith(submission, expect.any(AbortSignal))
  expect(notifySettled).toHaveBeenCalledExactlyOnceWith(nonce)
  expect((await f.post(submission, token, drain)).status).toBe(400)

  const next = randomBytes(32).toString('base64url')
  const draining = Promise.withResolvers<AbortSignal>()
  const stopped = Promise.withResolvers<{ state: 'verified' }>()
  run.mockImplementationOnce((_command, signal) => {
    draining.resolve(signal)
    return stopped.promise
  })
  expect((await f.post({}, token, { 'x-dsh-native-prepare': next,
    'x-dsh-native-prepare-until': (process.hrtime.bigint() + 5_000_000_000n).toString() })).status).toBe(204)
  const stillActive = f.post(small, token, { 'x-dsh-native-drain': next })
  try {
    const signal = await Promise.race([
      draining.promise, stillActive.then(() => { throw Error('second provider was not admitted') }),
    ])
    const dispose = f.dispose()
    expect(signal.aborted).toBe(true)
    expect(notifySettled).toHaveBeenCalledTimes(1)
    expect(await Promise.race([dispose.then(() => 'disposed'), nextTurn('pending')])).toBe('pending')
    stopped.resolve({ state: 'verified' })
    expect((await stillActive).status).toBe(422)
    await dispose
    expect(notifySettled).toHaveBeenCalledTimes(2)
    expect(notifySettled).toHaveBeenLastCalledWith(next)
  } finally {
    stopped.resolve({ state: 'verified' })
  }
})

it('keeps reservations authenticated, bounded, and disposable independently of commands', async () => {
  const notifySettled = vi.fn<(nonce: string) => void>()
  const run = vi.fn(async () => ({ state: 'verified' }))
  const f = await fixture(run, notifySettled)
  const clock = vi.spyOn(process.hrtime, 'bigint').mockReturnValue(1_000_000_000n)
  onTestFinished(() => { clock.mockRestore() })
  const nonce = randomBytes(32).toString('base64url')
  const deadline = process.hrtime.bigint() + 5_000_000_000n
  const prepare = { 'x-dsh-native-prepare': nonce, 'x-dsh-native-prepare-until': deadline.toString() }
  const settle = { 'x-dsh-native-settlement': nonce }
  expect((await f.post({}, staleToken, prepare)).status).toBe(403)
  expect((await f.post({}, token, { ...prepare, ...settle })).status).toBe(400)
  expect((await f.post({}, token, { ...prepare, 'x-dsh-native-drain': nonce })).status).toBe(400)
  expect((await f.post({}, token, { ...prepare, 'x-dsh-native-prepare': 'invalid' })).status).toBe(400)
  expect((await f.post({}, token, { 'x-dsh-native-prepare': nonce })).status).toBe(400)
  expect((await f.post({}, token, { ...prepare, 'x-dsh-native-prepare-until': 'yesterday' })).status).toBe(400)
  expect((await f.post({}, token, { ...prepare, 'x-dsh-native-prepare-until': '0' })).status).toBe(410)
  const distantDeadline = (deadline + 30_000_000_000n).toString()
  expect((await f.post({}, token, { ...prepare, 'x-dsh-native-prepare-until': distantDeadline })).status).toBe(400)
  expect((await f.post({}, token, { 'x-dsh-native-settlement': 'invalid' })).status).toBe(400)
  const accepted = await f.post({}, token, prepare)
  expect(accepted.status).toBe(204)
  expect(accepted.headers.get('x-dsh-native-prepared')).toBe(nonce)
  expect((await f.post({}, token, prepare)).status).toBe(409)
  expect((await f.post(command, token, { 'x-dsh-native-drain': nonce })).status).toBe(422)
  const cancelled = await f.post({}, token, settle)
  expect(cancelled.status).toBe(204)
  expect(cancelled.headers.get('x-dsh-native-settled')).toBe(nonce)
  expect((await f.post({}, token, settle)).status).toBe(204)
  expect(notifySettled).toHaveBeenCalledExactlyOnceWith(nonce)
  expect(run).not.toHaveBeenCalled()

  const reserved = randomBytes(32).toString('base64url')
  expect((await f.post({}, token, { ...prepare, 'x-dsh-native-prepare': reserved })).status).toBe(204)
  await f.dispose()
  expect(notifySettled).toHaveBeenCalledTimes(2)
  expect(notifySettled).toHaveBeenLastCalledWith(reserved)
  expect((await f.post({}, token, prepare)).status).toBe(503)
  const afterDispose = await f.post(command, token, { 'x-dsh-native-drain': reserved })
  expect(afterDispose.status).toBe(503)
  expect(afterDispose.headers.get('x-dsh-native-settled')).toBe(reserved)
  expect((await f.post(command, staleToken, { 'x-dsh-native-drain': reserved })).headers
    .get('x-dsh-native-settled')).toBeNull()
  expect(run).not.toHaveBeenCalled()
})

it('releases expired reservations before enforcing the outstanding request limit', async () => {
  let now = 1_000_000_000n
  const notifySettled = vi.fn<(nonce: string) => void>()
  const f = await fixture(async () => ({ state: 'verified' }), notifySettled)
  const clock = vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => now)
  const prepare = (nonce: string, deadline: bigint) => f.post({}, token, {
    'x-dsh-native-prepare': nonce, 'x-dsh-native-prepare-until': deadline.toString(),
  })
  try {
    const expired = randomBytes(32).toString('base64url')
    const next = randomBytes(32).toString('base64url')
    const expiresAt = now + 1_000_000_000n
    const lateExpiry = now + 5_000_000_000n
    expect((await prepare(expired, expiresAt)).status).toBe(204)
    for (let index = 0; index < 63; index += 1) {
      expect((await prepare(randomBytes(32).toString('base64url'), lateExpiry)).status).toBe(204)
    }
    expect((await prepare(next, lateExpiry)).status).toBe(429)
    now = expiresAt
    expect((await prepare(next, lateExpiry)).status).toBe(204)
    expect(notifySettled).toHaveBeenCalledExactlyOnceWith(expired)
  } finally {
    clock.mockRestore()
  }
})

it('accepts one bounded Agent result chunk only through the private worker token', async () => {
  const chunk = { operation: 'agent-result-chunk', room_id: 'room_1',
    group_id: '11111111-1111-4111-8111-111111111111', member_id: member,
    cycle: 1, turn_id: '33333333-3333-5333-8333-333333333333',
    turn_order: 2, trigger_room_seq: 6, project_id: 'project', agent_id: 'agent',
    reply_message_id: 'reply-1', status: 'completed', result_digest: 'a'.repeat(64),
    chunk_index: 0, chunk_count: 1, chunk_text: '中'.repeat(4500),
    chunk_digest: 'b'.repeat(64) }
  const result = { state: 'recorded', turn_id: chunk.turn_id,
    chunk_index: 0, room_seq: 7 }
  const run = vi.fn(async () => result)
  const f = await fixture(run)
  expect((await f.post(chunk, 'wrong')).status).toBe(403)
  expect((await f.post(chunk)).status).toBe(200)
  expect(run).toHaveBeenCalledWith(chunk, expect.any(AbortSignal))
  expect((await f.post({ ...chunk, chunk_text: '中'.repeat(5000) })).status).toBe(400)
})

it.each([true, false])('closes unread native room requests on disposal (closed at entry: %s)', async (alreadyClosed) => {
  const lifetime = new AbortController()
  if (alreadyClosed) lifetime.abort()
  const entered = Promise.withResolvers<IncomingMessage>()
  const run = vi.fn(async () => ({ state: 'verified' }))
  const handlerErrors: unknown[] = []
  let handling = Promise.resolve()
  const server = createServer((req, res) => {
    handling = handleDesktopNativeRoomOperationRequest(req, res, token, run, lifetime.signal)
      .catch((error: unknown) => { handlerErrors.push(error) })
    entered.resolve(req)
  })
  onTestFinished(async () => {
    lifetime.abort()
    server.closeAllConnections()
    await handling
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    expect(handlerErrors).toEqual([])
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  const disconnected = new Promise((resolve) => {
    const client = request(url, { method: 'POST', headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(JSON.stringify(command)),
      'x-dsh-native-drain': randomBytes(32).toString('base64url'),
    } })
    client.once('response', (response) => {
      response.resume()
      resolve({ status: response.statusCode })
    })
    client.once('error', resolve)
    client.flushHeaders()
  })
  const inbound = await entered.promise
  if (!alreadyClosed) {
    expect(inbound.destroyed).toBe(false)
    lifetime.abort()
  }
  expect(inbound.destroyed).toBe(true)
  await expect(disconnected).resolves.toMatchObject({ code: 'ECONNRESET' })
  await handling
  expect(run).not.toHaveBeenCalled()
})
