import { expect, it } from 'vitest'
import {
  parsePrivateTwinWorkerCommand, parsePrivateTwinWorkerReply, parsePrivateTwinWorkerResult,
  privateTwinFile, privateTwinKnowledge,
} from '../src/private-twin-worker-protocol.ts'

const ticket = Buffer.alloc(32, 47).toString('base64url')
const claim = { operation: 'claim' } as const
const check = { operation: 'check', ticket } as const
const finish = { operation: 'finish', ticket, result: { state: 'accepted', receipt: ticket } } as const
const source = { ticket, botId: 'bot', sessionId: 'session', callId: 'call', rootCallId: 'root', sourceMessageId: 'user' }

it('accepts only the reply form for the original private Worker command', () => {
  const read = { ...source, operation: 'read', receipt: ticket }
  const send = { ...source, operation: 'send', content: '问题' }
  for (const command of [claim, check, finish]) expect(parsePrivateTwinWorkerCommand(command)).toEqual(command)
  expect(parsePrivateTwinWorkerReply(claim, { request: null })).toEqual({ request: null })
  for (const request of [read, send]) expect(parsePrivateTwinWorkerReply(claim, { request })).toEqual({ request })
  expect(parsePrivateTwinWorkerReply(check, { current: true })).toEqual({ current: true })
  expect(parsePrivateTwinWorkerReply(finish, { completed: true })).toEqual({ completed: true })
  for (const [command, reply] of [
    [claim, { request: { ...send, operation: 'group' } }], [claim, { request: { ...read, arbitrary: true } }],
    [claim, { request: { ...send, botId: '../../other' } }], [claim, { request: { ...send, sessionId: '.' } }],
    [claim, { request: { ...send, receipt: ticket } }], [claim, { request: { ...send, sourceMessageId: 123 } }],
    [check, { current: false }], [finish, { completed: false }], [claim, { request: [] }],
  ] as const) expect(() => parsePrivateTwinWorkerReply(command, reply)).toThrow('invalid_private_twin_worker_frame')
  for (const command of [{ operation: 'unknown' }, { ...check, ticket: 'a'.repeat(43) }, { ...claim, [Symbol()]: true }]) {
    expect(() => parsePrivateTwinWorkerCommand(command)).toThrow('invalid_private_twin_worker_frame')
  }
})

it('preserves terminal result status and rejects non-text or oversized reply bodies', () => {
  const values = [
    { state: 'unavailable' }, { state: 'pending' }, { state: 'failed' }, { state: 'unconfirmed' },
    { state: 'replied', answer: null }, { state: 'replied', answer: '回复' },
    { state: 'outcome_unknown' }, { state: 'outcome_unknown', receipt: ticket },
    { state: 'accepted', receipt: ticket },
  ]
  for (const value of values) expect(parsePrivateTwinWorkerResult(value)).toEqual(value)
  for (const answer of [123, ' ', '\0', '\ud800', '字'.repeat(44_000)]) {
    expect(() => parsePrivateTwinWorkerResult({ state: 'replied', answer })).toThrow('invalid_private_twin_worker_frame')
  }
  for (const value of [null, { state: 'unknown' }, { state: 'failed', receipt: ticket }, { state: 'accepted', receipt: 'x' }]) {
    expect(() => parsePrivateTwinWorkerResult(value)).toThrow('invalid_private_twin_worker_frame')
  }
})

it('keeps the worker role response bound to the requested Bot', () => {
  const command = { operation: 'project-role', botId: 'bot' } as const
  const role = { botId: 'bot', isHome: false, lastHomeAssignmentId: null }
  expect(parsePrivateTwinWorkerCommand(command)).toEqual(command)
  expect(parsePrivateTwinWorkerReply(command, role)).toEqual(role)
  expect(() => parsePrivateTwinWorkerReply(command, { ...role, botId: 'chief' }))
    .toThrow('invalid_private_twin_worker_frame')
})

it('validates receipt-scoped Worker calls and the exact exposed tool catalog', () => {
  const receipt = '875b290c-dcea-4dc0-8009-d38d8c3eec3d'
  const bind = { operation: 'execution-bind', receipt, presetId: 'private-workbench-turn', allowFile: false } as const
  const claim = { operation: 'execution-claim', receipt } as const
  const release = { operation: 'execution-release', receipt } as const
  const ticket = Buffer.alloc(32, 47).toString('base64url')
  const finish = { operation: 'execution-finish', receipt, ticket, result: { outcome: 'created' } } as const
  for (const command of [bind, claim, release, finish]) expect(parsePrivateTwinWorkerCommand(command)).toEqual(command)
  const knowledge = { bound: true, tools: [privateTwinKnowledge] }
  const fileBinding = { ...bind, allowFile: true } as const
  const knowledgeAndFile = { bound: true, tools: [privateTwinKnowledge, privateTwinFile] }
  expect(parsePrivateTwinWorkerReply(bind, knowledge)).toEqual(knowledge)
  expect(parsePrivateTwinWorkerReply(fileBinding, knowledgeAndFile)).toEqual(knowledgeAndFile)
  expect(() => parsePrivateTwinWorkerReply(bind, knowledgeAndFile)).toThrow('invalid_private_twin_worker_frame')
  expect(() => parsePrivateTwinWorkerReply(fileBinding, knowledge)).toThrow('invalid_private_twin_worker_frame')
  expect(() => parsePrivateTwinWorkerReply(fileBinding, { bound: true, tools: [privateTwinFile, privateTwinKnowledge] }))
    .toThrow('invalid_private_twin_worker_frame')
  expect(parsePrivateTwinWorkerReply(claim, { request: null })).toEqual({ request: null })
  for (const result of [{ ...knowledge, tools: ['different-tool'] }, { bound: true, tools: [] }, { ...knowledge, bound: false }])
    expect(() => parsePrivateTwinWorkerReply(bind, result)).toThrow('invalid_private_twin_worker_frame')
  expect(() => parsePrivateTwinWorkerReply(release, { released: false })).toThrow('invalid_private_twin_worker_frame')
  expect(() => parsePrivateTwinWorkerReply(claim, { request: { ticket, name: 'outside-catalog', arguments: {} } }))
    .toThrow('invalid_private_twin_worker_frame')
  expect(() => parsePrivateTwinWorkerCommand({ ...finish, result: { answer: 'a'.repeat(65_536) } }))
    .toThrow('invalid_private_twin_worker_frame')
})

it('checks a receipt-bound tool ticket without accepting a completion payload', () => {
  const receipt = '875b290c-dcea-4dc0-8009-d38d8c3eec3d'
  const command = { operation: 'execution-check', receipt, ticket } as const
  expect(parsePrivateTwinWorkerCommand(command)).toEqual(command)
  expect(parsePrivateTwinWorkerReply(command, { current: true })).toEqual({ current: true })
  for (const invalid of [{ ...command, result: {} }, { ...command, ticket: 'wrong-ticket' }, { ...command, receipt: 'wrong-receipt' }]) {
    expect(() => parsePrivateTwinWorkerCommand(invalid)).toThrow()
  }
  for (const response of [{ current: false }, { completed: true }]) {
    expect(() => parsePrivateTwinWorkerReply(command, response)).toThrow('invalid_private_twin_worker_frame')
  }
})

it('checks that a Workbench Worker acknowledges the same Session, preset and complete bounded snapshot', () => {
  const receipt = '875b290c-dcea-4dc0-8009-d38d8c3eec3d'
  const prepare = { operation: 'execution-session-prepare', receipt } as const
  const prompt = { operation: 'execution-session-prompt', receipt, content: 'read my notes' } as const
  const read = { operation: 'execution-session-snapshot', receipt } as const
  const header = { id: receipt, agentPreset: 'private-workbench-turn', isSeeded: false }
  const snapshot = { type: 'snapshot', header, hasMore: false, records: [] }
  expect(parsePrivateTwinWorkerCommand(prompt)).toEqual(prompt)
  expect(() => parsePrivateTwinWorkerCommand({ ...prompt, receipt: 'wrong-session' })).toThrow()
  expect(() => parsePrivateTwinWorkerCommand({ ...prompt, content: ' ' })).toThrow('invalid_private_twin_worker_frame')
  expect(() => parsePrivateTwinWorkerReply(prepare, { sessionId: receipt, presetId: 'another-preset' }))
    .toThrow('invalid_private_twin_worker_frame')
  expect(() => parsePrivateTwinWorkerReply(prepare, { sessionId: 'other-session', presetId: header.agentPreset }))
    .toThrow('invalid_private_twin_worker_frame')
  const prepared = { sessionId: receipt, presetId: header.agentPreset }
  expect(parsePrivateTwinWorkerReply(prepare, prepared)).toEqual(prepared)
  expect(() => parsePrivateTwinWorkerReply(prompt, { accepted: false })).toThrow('invalid_private_twin_worker_frame')
  expect(parsePrivateTwinWorkerReply(read, { snapshot: null })).toEqual({ snapshot: null })
  expect(parsePrivateTwinWorkerReply(read, { snapshot })).toEqual({ snapshot })
  for (const frame of [{ ...snapshot, hasMore: true },
    { ...snapshot, header: { ...header, id: 'other-session' } },
    { ...snapshot, records: ['a'.repeat(1_048_576)] }]) {
    expect(() => parsePrivateTwinWorkerReply(read, { snapshot: frame })).toThrow('invalid_private_twin_worker_frame')
  }
})

it('transports only bounded Slark read invocations and replies through the claimed ticket', () => {
  const optedIn = { operation: 'claim', slarkRead: true } as const
  const request = { ...source, operation: 'slark-read', name: 'thread.messages.list',
    arguments: { channel_id: 'channel', thread_id: 'thread' } }
  const result = { state: 'slark-read-result', result: { items: [] } }
  expect(parsePrivateTwinWorkerCommand(optedIn)).toEqual(optedIn)
  expect(parsePrivateTwinWorkerReply(optedIn, { request })).toEqual({ request })
  expect(() => parsePrivateTwinWorkerReply(claim, { request })).toThrow()
  expect(parsePrivateTwinWorkerResult(result)).toEqual(result)
  for (const invalid of [{ ...request, name: 'messages.send' },
    { ...request, arguments: { channel_id: 'a'.repeat(4096) } }, { ...request, actor: 'other' }]) {
    expect(() => parsePrivateTwinWorkerReply(optedIn, { request: invalid })).toThrow()
  }
  expect(() => parsePrivateTwinWorkerResult({ ...result, result: { content: '字'.repeat(65_536) } })).toThrow()
})

it('associates a reservation acknowledgment with the original Worker command', () => {
  const reserve = { operation: 'reserve', ticket, receipt: Buffer.alloc(32, 71).toString('base64url') } as const
  expect(parsePrivateTwinWorkerCommand(reserve)).toEqual(reserve)
  expect(parsePrivateTwinWorkerReply(reserve, { reserved: true })).toEqual({ reserved: true })
  expect(() => parsePrivateTwinWorkerReply(reserve, { reserved: false }))
    .toThrow('invalid_private_twin_worker_frame')
  expect(() => parsePrivateTwinWorkerReply(reserve, { completed: true }))
    .toThrow('invalid_private_twin_worker_frame')
})

it('keeps the original attestation failure reason in the closed Worker result', () => {
  const rejected = { state: 'unavailable', code: 'parent_rejected' }
  const unavailable = { ...rejected, reason: 'main_bot_attestation_unavailable' }
  expect(parsePrivateTwinWorkerResult(rejected)).toEqual(rejected)
  expect(parsePrivateTwinWorkerResult(unavailable)).toEqual(unavailable)
  expect(() => parsePrivateTwinWorkerResult({ ...rejected, reason: 'unknown' }))
    .toThrow('invalid_private_twin_worker_frame')
  expect(() => parsePrivateTwinWorkerResult({ ...unavailable, code: 'twin_offline' }))
    .toThrow('invalid_private_twin_worker_frame')
})

it('carries receipt recovery only on Worker replies to an opted-in claim', () => {
  const recover = { operation: 'claim', receiptRecovery: true } as const
  expect(parsePrivateTwinWorkerCommand(recover)).toEqual(recover)
  for (const request of [
    { ...source, operation: 'send', content: 'recover the original receipt', receiptRecovery: true },
    { ...source, operation: 'read', receipt: ticket, receiptRecovery: true },
  ]) {
    expect(parsePrivateTwinWorkerReply(recover, { request })).toEqual({ request })
    expect(() => parsePrivateTwinWorkerReply(claim, { request }))
      .toThrow('invalid_private_twin_worker_frame')
    expect(() => parsePrivateTwinWorkerReply(recover, { request: { ...request, receiptRecovery: false } }))
      .toThrow('invalid_private_twin_worker_frame')
  }
})
