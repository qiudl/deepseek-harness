import { createServer } from 'node:http'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopNativeRoomOperations, type handleDesktopNativeRoomOperationRequest } from '../src/desktop-native-room-operations.ts'

const token = 'A'.repeat(43)
const member = '22222222-2222-4222-8222-222222222222'
const command = { operation: 'messages', room_id: 'room_1', member_id: member,
  cycle: 1, after_seq: 5, limit: 2 }

async function fixture(run: Parameters<typeof handleDesktopNativeRoomOperationRequest>[3]) {
  const operations = createDesktopNativeRoomOperations()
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
  return { post }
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

  const run = vi.fn(async () => ({ state: 'verified' }))
  const f = await fixture(run)
  const nonce = randomBytes(32).toString('base64url')
  const drain = { 'x-dsh-native-drain': nonce }
  expect((await f.post(submission, token, drain)).status).toBe(400)
  expect((await f.post({}, token, { 'x-dsh-native-prepare': nonce,
    'x-dsh-native-prepare-until': (process.hrtime.bigint() + 5_000_000_000n).toString() })).status).toBe(204)
  expect((await f.post(submission, 'wrong', drain)).status).toBe(403)
  expect(run).not.toHaveBeenCalled()
  expect(await (await f.post(submission, token, drain)).json()).toEqual({ state: 'verified' })
  expect(run).toHaveBeenCalledExactlyOnceWith(submission, expect.any(AbortSignal))
  expect((await f.post(submission, token, drain)).status).toBe(400)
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
