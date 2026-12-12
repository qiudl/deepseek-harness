import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  encodeHostMirrorMembershipAssertion,
  parseHostMirrorMembershipAssertion,
  parseHostMirrorMembershipCommand,
  parseHostMirrorMembershipRoster,
} from '../src/native-room-mirror-membership.ts'
import { decodeHostControlFrame } from '../src/index.ts'
import { parseHostNativeRoomAssertion } from '../src/native-room.ts'
import { parseHostNativeRoomCommand } from '../src/native-room-operations.ts'

const account = '11111111-1111-4111-8111-111111111111'
const binding = '22222222-2222-4222-8222-222222222222'
const challenge = '33333333-3333-4333-8333-333333333333'
const event = '44444444-4444-4444-8444-444444444444'
const invalid = 'mirror_membership_invalid'
const target = {
  operation: 'mirror-membership',
  room_id: 'room_1',
  binding_id: binding,
  review_revision: '7',
  challenge_id: challenge,
  slark_audience: 'https://slark.example.test',
  expires_at: 31_000,
} as const
const members = ['bot:helper', `user:${account}`]
const digest = (value: readonly string[]) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const roster = {
  state: 'mirror_membership',
  room_id: target.room_id,
  binding_id: binding,
  workspace_id: account,
  members,
  members_digest: digest(members),
} as const
const authority = {
  schema_version: 1,
  purpose: 'channel_mirror_membership',
  authority_environment_id: account,
  account_binding_handle: 'binding:account',
  authority_binding_version: 1,
  account_issuer: 'https://accounts.example.test',
  account_subject: account,
  installation_id: account,
  installation_public_key: 'A'.repeat(43),
  host_instance_id: account,
  process_nonce: 'A'.repeat(43),
  issued_at: 1_000,
  signature: 'A'.repeat(86),
} as const
const backlog = [
  { seq: 5, event_id: event, kind: 'same_binding_echo', origin_channel_seq: 12 },
  { seq: 6, event_id: event, kind: 'local_skip' },
  { seq: 7, event_id: event, kind: 'requires_review' },
] as const
const tail = { ...roster, group_tail_seq: 7, group_backlog: backlog }
const cursor = { ...target, include_group_tail: true, group_after_seq: 4 } as const

/** Keep the table readable while applying the same rejection contract. */
function expectRejected(parse: (value: unknown) => unknown, values: readonly unknown[]) {
  for (const value of values) expect(() => parse(value)).toThrow(invalid)
}

describe('native room mirror membership proof', () => {
  it('accepts a plain roster request, a tail and an exact backlog cursor', () => {
    expect(parseHostMirrorMembershipCommand(target)).toEqual(target)
    const tailOnly = { ...target, include_group_tail: true }
    expect(parseHostMirrorMembershipCommand(tailOnly)).toEqual(tailOnly)
    expect(parseHostMirrorMembershipCommand(cursor)).toEqual(cursor)
    expect(parseHostMirrorMembershipCommand({ ...target, review_revision: '9223372036854775807' }))
      .toMatchObject({ review_revision: '9223372036854775807' })
    expectRejected(parseHostMirrorMembershipCommand, [
      null, 'mirror-membership', [], { ...target, extra: true },
      { ...target, include_group_tail: false }, { ...target, group_after_seq: 0 },
      { ...cursor, group_after_seq: -1 }, { ...cursor, group_after_seq: '4' },
      { ...target, operation: 'join' }, { ...target, expires_at: 1.5 }, { ...target, expires_at: 0 },
      { ...target, binding_id: 7 }, { ...target, review_revision: '9223372036854775808' },
      { ...target, slark_audience: 'https://Slark.example.test' },
      { ...target, slark_audience: 'https://[' },
    ])
  })

  it('requires the Account member, sorted distinct members, and the exact digest', () => {
    expect(parseHostMirrorMembershipRoster(roster)).toEqual(roster)
    expect(parseHostMirrorMembershipRoster(tail)).toEqual(tail)
    const oversized = [
      ...Array.from({ length: 100 }, (_, index) =>
        `bot:${String(index).padStart(3, '0')}${'a'.repeat(253)}`),
      `user:${account}`,
    ]
    expectRejected(parseHostMirrorMembershipRoster, [
      { ...roster, state: 'verified' }, { ...roster, members: account }, { ...roster, members: [] },
      { ...roster, members: Array.from({ length: 1001 }, () => 'bot:helper') },
      ...[['bot:helper'], [...members].reverse(), ['bot:helper', ...members], oversized]
        .map(values => ({ ...roster, members: values, members_digest: digest(values) })),
      { ...roster, members_digest: digest([...members].reverse()) },
      { ...roster, group_tail_seq: '7' }, { ...roster, group_tail_seq: 7.5 },
      { ...roster, group_tail_seq: -1 },
    ])
  })

  it('accepts the three bounded backlog kinds and checks their sequences and shapes', () => {
    expect(parseHostMirrorMembershipRoster(tail).group_backlog).toEqual(backlog)
    expectRejected(parseHostMirrorMembershipRoster, [
      { ...tail, group_backlog: null },
      { ...tail, group_backlog: Array.from({ length: 33 }, () => backlog[0]) },
      { ...tail, group_backlog: [null] },
      { ...tail, group_backlog: [{ ...backlog[0], seq: 0 }] },
      { ...tail, group_backlog: [{ ...backlog[0], seq: '5' }] },
      { ...tail, group_backlog: [{ ...backlog[0], origin_channel_seq: 0 }] },
      { ...tail, group_backlog: [{ ...backlog[0], origin_channel_seq: '12' }] },
      { ...tail, group_backlog: [{ ...backlog[1], kind: 'unknown' }] },
      { ...tail, group_backlog: [{ ...backlog[1], origin_channel_seq: 12 }] },
    ])
  })

  it('binds the signing bytes to the exact challenge and complete backlog', () => {
    expect(parseHostMirrorMembershipAssertion({ ...authority, target, roster })).toMatchObject({ target, roster })
    const proof = { ...authority, target: cursor, roster: tail }
    expect(parseHostMirrorMembershipAssertion(proof)).toEqual(proof)
    const bytes = encodeHostMirrorMembershipAssertion(proof)
    expect(bytes.toString()).toMatch(/^dsh-channel-mirror-membership\/v1\0/u)
    expect(bytes).toEqual(encodeHostMirrorMembershipAssertion({ ...proof, signature: 'B'.repeat(86) }))
    expect(bytes).not.toEqual(encodeHostMirrorMembershipAssertion({
      ...proof, target: { ...cursor, challenge_id: event },
    }))
    expect(bytes).not.toEqual(encodeHostMirrorMembershipAssertion({
      ...proof, roster: { ...tail, group_backlog: [{ ...backlog[0], event_id: challenge }, ...backlog.slice(1)] },
    }))
    expectRejected(parseHostMirrorMembershipAssertion, [
      { ...proof, purpose: 'native_room_source' }, { ...proof, target: { ...cursor, room_id: 'other' } },
      { ...proof, target: { ...cursor, binding_id: event } }, { ...proof, target },
      { ...proof, target: { ...target, include_group_tail: true } },
      { ...proof, roster: { ...roster, group_tail_seq: 7 } },
      { ...proof, roster: { ...tail, group_tail_seq: 8 } },
      { ...proof, roster: { ...tail, group_backlog: [backlog[1], backlog[0], backlog[2]] } },
      { ...proof, issued_at: target.expires_at },
      { ...proof, target: { ...cursor, expires_at: authority.issued_at + 60_001 } },
    ])
  })

  it('requires one roster to match its signed Host reply and keeps plain binding proofs separate', () => {
    const membership = parseHostMirrorMembershipAssertion({ ...authority, target: cursor, roster: tail })
    const response = { version: 1, type: 'result', request_id: challenge,
      method: 'profile.native_room_operation', result: { reply: tail, membership_assertion: membership } }
    const decode = (frame: object) => decodeHostControlFrame(`${JSON.stringify(frame)}\n`)
    expect(decode(response)).toEqual(response)
    expect(() => decode({ ...response, result: { reply: tail } })).toThrow()
    const otherTail = { ...tail, members: members.slice(1), members_digest: digest(members.slice(1)) }
    expect(() => decode({ ...response, result: { ...response.result, reply: otherTail } }))
      .toThrow(invalid)
    expect(() => parseHostNativeRoomAssertion(membership)).toThrow('native_room_assertion_invalid')
  })

  it('requires an explicit actor and computer for roster verification', () => {
    const request = { operation: 'mirror-membership-submit', actor_id: account, computer_id: event,
      assertion: { ...authority, target: cursor, roster: tail } }
    expect(parseHostNativeRoomCommand(request)).toEqual(request)
    for (const candidate of [
      { ...request, actor_id: [account] }, { ...request, actor_id: '' },
      { ...request, computer_id: [event] }, { ...request, computer_id: '' },
    ]) expect(() => parseHostNativeRoomCommand(candidate)).toThrow('native_room_operation_invalid')
  })
})
