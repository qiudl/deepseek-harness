import { expect, it } from 'vitest'
import {
  parseHostPrivateTwinCommand, parseHostPrivateTwinResult, parseHostPrivateTwinRunHistory, PRIVATE_TWIN_CONTROL_CHUNK_BYTES,
  PRIVATE_TWIN_CONTROL_REQUEST_BYTES, PRIVATE_TWIN_EXECUTION_RESULT_BYTES,
} from '../src/index.ts'

const ticket = Buffer.alloc(32, 47).toString('base64url')
const profile_id = 'b3eeeaf0-6d61-4f7c-a6ad-feccae862c10'
const digest = 'a'.repeat(64)

it('validates exact private twin commands and bounded upload fragments', () => {
  const finish = { operation: 'finish', ticket, offset: 1, total_bytes: 2, digest, bytes: 'YQ' }
  expect(parseHostPrivateTwinCommand({ operation: 'claim' })).toEqual({ operation: 'claim' })
  expect(parseHostPrivateTwinCommand(finish)).toEqual(finish)
  for (const value of [
    null, [], { operation: 'other' }, { operation: 'claim', [Symbol()]: 'extra' },
    Object.defineProperty({ operation: 'claim' }, 'ticket', { get() { throw Error('untrusted getter') } }),
    { operation: 'check', ticket: 'YQ' }, { operation: 'check', ticket: '!' },
    { operation: 'read', ticket, offset: -1 }, { operation: 'read', ticket, offset: PRIVATE_TWIN_CONTROL_REQUEST_BYTES },
    { ...finish, digest: 'B'.repeat(64) }, { ...finish, offset: finish.total_bytes },
    { ...finish, bytes: 'YWI' }, { ...finish, bytes: 'YQ=' }, { ...finish, bytes: '' },
    { ...finish, bytes: Buffer.alloc(PRIVATE_TWIN_CONTROL_CHUNK_BYTES + 1).toString('base64url') },
  ]) expect(() => parseHostPrivateTwinCommand(value)).toThrow('invalid_host_private_twin_frame')
})

it('accepts only bounded user and assistant text for one leased execution history', () => {
  const receipt = '875b290c-dcea-4dc0-8009-d38d8c3eec3d'
  const frame = { operation: 'execution-session-history', receipt, ticket, offset: 0, total_bytes: 2, digest, bytes: 'YQ' }
  expect(parseHostPrivateTwinCommand(frame)).toEqual(frame)
  expect(() => parseHostPrivateTwinCommand({ ...frame, bytes: 'YWFh' })).toThrow('invalid_host_private_twin_frame')
  const context = { workbenchId: profile_id, conversationId: receipt, generation: '2', headRevision: '0', leaseEpoch: '1',
    expiresAtMs: 1000, historyTruncated: true,
    history: [{ role: 'user', content: 'Question' }, { role: 'assistant', content: 'Answer' }] }
  expect(parseHostPrivateTwinRunHistory(context)).toEqual(context)
  for (const value of [
    { ...context, leaseEpoch: '0' }, { ...context, generation: '01' }, { ...context, headRevision: '0\n' },
    { ...context, historyTruncated: 'yes' }, { ...context, expiresAtMs: -1 }, { ...context, path: '/local/file' },
    { ...context, history: [{ role: 'system', content: 'Cannot set policy' }] },
    { ...context, history: [{ role: 'user', content: 'bad\0' }] },
    { ...context, history: [{ role: 'assistant', content: '\uD800' }] },
    { ...context, history: Array(33).fill(context.history[0]) },
    { ...context, history: Array(3).fill({ role: 'assistant', content: '界'.repeat(10_000) }) },
    { ...context, history: [{ role: 'user', content: '界'.repeat(11_000) }] },
  ]) expect(() => parseHostPrivateTwinRunHistory(value)).toThrow('invalid_host_private_twin_frame')
})

it('validates idle, claim and exact progress states without trusting result coordinates', () => {
  const claimed = { state: 'claimed', profile_id, ticket, total_bytes: 1, digest }
  expect(parseHostPrivateTwinResult({ state: 'idle' })).toEqual({ state: 'idle' })
  expect(parseHostPrivateTwinResult(claimed)).toEqual(claimed)
  for (const state of ['current', 'completed']) expect(parseHostPrivateTwinResult({ state, ticket })).toEqual({ state, ticket })
  for (const value of [
    { state: 'unrecognized' }, { state: 'idle', ticket }, { ...claimed, profile_id: 'unknown' },
    { ...claimed, profile_id: 123 }, { ...claimed, total_bytes: 0 }, { ...claimed, total_bytes: 1.5 },
    { state: 'chunk', ticket, offset: 0, bytes: 'YQ==' }, { state: 'staged', ticket, next_offset: 0 },
  ]) expect(() => parseHostPrivateTwinResult(value)).toThrow('invalid_host_private_twin_frame')
})

it('only accepts bounded main Bot coordinates in a known Profile', () => {
  const command = { operation: 'main-bot' }
  const bot = { revision: 7, botId: 'chief', sessionId: 'private-chat' }
  const result = { state: 'main-bot', profile_id, bot }
  expect(parseHostPrivateTwinCommand(command)).toEqual(command)
  expect(parseHostPrivateTwinResult(result)).toEqual(result)
  expect(() => parseHostPrivateTwinCommand({ ...command, botId: 'other' }))
    .toThrow('invalid_host_private_twin_frame')
  for (const value of [
    { ...result, profile_id: 'wrong' },
    { ...result, profile_id: null },
    { ...result, bot: { ...bot, revision: -1 } },
    { ...result, bot: { ...bot, botId: '../chief' } },
    { ...result, bot: { ...bot, botId: null } },
    { ...result, bot: { ...bot, sessionId: 3 } },
    { ...result, bot: { ...bot, sessionId: 'bad\nchat' } },
    { ...result, bot: { ...bot, sessionId: 'a/b' } },
    { ...result, bot: { ...bot, sessionId: '.' } },
    { ...result, bot: { ...bot, sessionId: '..' } },
    { ...result, bot: { ...bot, actor: 'untrusted' } },
  ]) expect(() => parseHostPrivateTwinResult(value)).toThrow('invalid_host_private_twin_frame')
})

it('accepts only an exact Bot project role in the scoped Profile', () => {
  const command = { operation: 'project-role', botId: 'worker' }
  const role = { botId: 'worker', isHome: false, lastHomeAssignmentId: '875b290c-dcea-4dc0-8009-d38d8c3eec3d' }
  const result = { state: 'project-role', profile_id, role }
  expect(parseHostPrivateTwinCommand(command)).toEqual(command)
  expect(parseHostPrivateTwinResult(result)).toEqual(result)
  expect(parseHostPrivateTwinResult({ ...result, role: { ...role, lastHomeAssignmentId: null } }))
    .toMatchObject({ role: { lastHomeAssignmentId: null } })
  for (const value of [
    { ...command, botId: '../worker' }, { ...command, extra: null },
  ]) expect(() => parseHostPrivateTwinCommand(value)).toThrow('invalid_host_private_twin_frame')
  for (const value of [
    { ...result, profile_id: null }, { ...result, profile_id: 'wrong' },
    { ...result, role: { ...role, sessionId: 'private' } },
    { ...result, role: { ...role, isHome: 'false' } },
    { ...result, role: { ...role, lastHomeAssignmentId: 'inferred' } },
    { ...result, role: { ...role, lastHomeAssignmentId: 0 } },
  ]) expect(() => parseHostPrivateTwinResult(value)).toThrow('invalid_host_private_twin_frame')
})

it('validates the receipt, tool mode and bounded execution frames', () => {
  const receipt = '875b290c-dcea-4dc0-8009-d38d8c3eec3d'
  const bind = { operation: 'execution-bind', receipt, presetId: 'private-workbench-turn', allowFile: true }
  const finish = { operation: 'execution-finish', ticket, offset: 0, total_bytes: 1, digest, bytes: 'YQ' }
  for (const frame of [bind, finish, { operation: 'execution-claim', receipt }, { operation: 'execution-release', receipt },
    { operation: 'execution-read', ticket, offset: 0 }]) expect(parseHostPrivateTwinCommand(frame)).toEqual(frame)
  for (const frame of [
    { ...bind, receipt: 'arbitrary-session' }, { ...bind, presetId: '../anything' }, { ...bind, allowFile: 'yes' },
    { ...finish, total_bytes: PRIVATE_TWIN_EXECUTION_RESULT_BYTES + 1 },
  ]) expect(() => parseHostPrivateTwinCommand(frame)).toThrow('invalid_host_private_twin_frame')
  const bound = { state: 'execution-bound', profile_id, receipt, allowFile: true }
  const released = { state: 'execution-released', profile_id, receipt }
  expect(parseHostPrivateTwinResult(bound)).toEqual(bound)
  expect(parseHostPrivateTwinResult(released)).toEqual(released)
  for (const frame of [{ ...bound, allowFile: null }, { ...released, profile_id: 'unknown' }])
    expect(() => parseHostPrivateTwinResult(frame)).toThrow('invalid_host_private_twin_frame')
})

it('requires visible UTF-8 text in a Workbench prompt', () => {
  const receipt = '875b290c-dcea-4dc0-8009-d38d8c3eec3d'
  for (const content of [Buffer.from('  '), Buffer.from('note\0'), Buffer.from([0xff])]) {
    expect(() => parseHostPrivateTwinCommand({
      operation: 'execution-session-prompt', receipt, encoded_content: content.toString('base64url'),
    })).toThrow('invalid_host_private_twin_frame')
  }
})
