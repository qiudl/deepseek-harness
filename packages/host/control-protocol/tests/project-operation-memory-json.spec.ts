import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { twinBindingFixture } from './twin-binding-fixture.ts'
import {
  HostControlProtocolError,
  parseHostProjectMemoryJson,
  parseHostRemoteSessionJson,
  parseHostCollaborationAnalysisCommand,
  parseHostCollaborationAnalysisResult,
  createHostProjectOperationEvent,
  parseHostProjectMemoryRequest,
  parseHostProjectMemoryResponse,
  hostProjectMemoryBatchDigest,
  hostProjectMemoryCommandDigest,
} from '../src/index.ts'
import type {
  HostProjectMemoryCommands, HostProjectMemoryDirective, HostProjectMemoryReceiptResult, HostProjectMemoryStage,
} from '../src/index.ts'

const goldenMemoryFixture = new URL('./fixtures/project-operation-memory-v3-owner-private.json', import.meta.url)

it('admits the actual nested confirmation envelope and fifty bounded reference events without relaxing Session JSON', () => {
  const f = twinBindingFixture(),
    anchor = {
      action: 'project_operation_memory_anchor',
      input: { directive: f.directive, command: { operation: 'confirm', requestId: f.requestId, offer: f.offer } },
    }
  expect(parseHostProjectMemoryJson(anchor)).toEqual(anchor)
  expect(() => parseHostRemoteSessionJson(anchor)).toThrow()
  const data = JSON.parse(
    readFileSync(goldenMemoryFixture, 'utf8'),
  ) as {
    wire: { value: HostProjectMemoryDirective }[]
    commands: { body: HostProjectMemoryStage }[]
  }
  const original = data.commands[6]!.body,
    d = data.wire[0]!.value,
    events = Array.from({ length: 50 }, (_, i) =>
      createHostProjectOperationEvent({
        originSide: 'dsh',
        originActorRef: d.scope.sourceRef.actorRef,
        sourceEventId: 'event_' + String(i),
        sourceRevision: '1',
        sourceSequence: String(i + 1),
        projectId: d.scope.projectId,
        occurredAt: 150,
        kind: 'operation',
        taskRef: null,
        stepRef: null,
        invocationRef: null,
        evidenceRef: null,
        sourcePolicy: 'live_reference_v1',
        sourceLocator: {
          providerId: 'dsh-project-operation-v1',
          sourceEventId: 'event_' + String(i),
          sourceRevision: '1',
          sourceDigest: 'a'.repeat(64),
        },
        materialDependencies: [],
        content: null,
      }),
    ),
    candidate = { ...original, events },
    commandBody = {
      ...candidate,
      batchDigest: hostProjectMemoryBatchDigest(
        {
          direction: 'dsh_to_slark',
          scopeDigest: d.scope.scopeDigest,
          recipientDigest: original.expectedCheckpoint.recipientDigest,
        },
        candidate,
      ),
    },
    request = parseHostProjectMemoryRequest({
      directive: { ...d, operation: 'apply', commandDigest: hostProjectMemoryCommandDigest('apply', commandBody) },
      commandBody,
    })
  expect(parseHostCollaborationAnalysisCommand({ action: 'project_operation_memory', request })).toEqual({
    action: 'project_operation_memory',
    request,
  })
  expect(() => parseHostRemoteSessionJson(request)).toThrow()
})

it.each([
  { bytes: 49_152, accepted: true },
  { bytes: 49_153, accepted: false },
])('enforces the Host memory request and response budget at $bytes encoded bytes', ({ bytes, accepted }) => {
  const data = JSON.parse(readFileSync(goldenMemoryFixture, 'utf8')) as {
    wire: [{ value: HostProjectMemoryDirective }]
    commands: { body: Extract<HostProjectMemoryCommands['apply'], { phase: 'finalize' }> }[]
    receiptResult: Extract<HostProjectMemoryReceiptResult, { status: 'found' }>
  }
  const original = data.commands[7]!.body
  const receipt = (paddingBytes: number) => ({
    ...original.cloudMaterialReceipt,
    dispositions: Array.from({ length: 47 }, (_, index) => {
      // Replacing an ASCII character with a quote adds one byte of JSON escaping.
      const quotes = Math.max(0, Math.min(256, paddingBytes - index * 256))
      return {
        ...original.cloudMaterialReceipt.dispositions[0]!,
        sourceEventId: `event${'"'.repeat(248)}${String(index).padStart(2, '0')}`,
        reason: '"'.repeat(quotes) + 'x'.repeat(256 - quotes),
      }
    }),
  })
  const requestWithPadding = (padding: number) => {
    const commandBody = { ...original, cloudMaterialReceipt: receipt(padding) }
    return { directive: { ...data.wire[0].value, operation: 'apply',
      commandDigest: hostProjectMemoryCommandDigest('apply', commandBody) }, commandBody }
  }
  const resultWithPadding = (padding: number) => ({ ...data.receiptResult, cloudMaterialReceipt: receipt(padding) })
  const utf8Bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
  // Request and response add different wrapper sizes to the shared receipt.
  const request = requestWithPadding(bytes - utf8Bytes(requestWithPadding(0)))
  const record = resultWithPadding(bytes - utf8Bytes(resultWithPadding(0)))
  expect(utf8Bytes(request)).toBe(bytes)
  expect(utf8Bytes(record)).toBe(bytes)
  expect(parseHostProjectMemoryRequest(parseHostProjectMemoryJson(request))).toEqual(request)
  expect(parseHostProjectMemoryResponse(parseHostProjectMemoryJson(record))).toEqual(record)

  const commandEnvelope = { action: 'project_operation_memory', request }
  const resultEnvelope = { kind: 'project_operation_memory', record }
  if (accepted) {
    expect(parseHostCollaborationAnalysisCommand(commandEnvelope)).toEqual(commandEnvelope)
    expect(parseHostCollaborationAnalysisResult(resultEnvelope)).toEqual(resultEnvelope)
  } else {
    const error = new HostControlProtocolError('invalid_frame')
    expect(() => parseHostCollaborationAnalysisCommand(commandEnvelope)).toThrow(error)
    expect(() => parseHostCollaborationAnalysisResult(resultEnvelope)).toThrow(error)
  }
})

it('rejects unsafe values and property access without executing getters', () => {
  const parsedUnsafeObject: unknown = JSON.parse('{"__proto__":{}}')
  const getter = vi.fn(() => 'forbidden'),
    object = Object.defineProperty({}, 'value', { enumerable: true, get: getter }),
    array = Object.defineProperty([], '0', { enumerable: true, get: getter })
  for (const value of [
    undefined,
    Symbol('x'),
    1n,
    () => {},
    NaN,
    Infinity,
    Object.create(null),
    object,
    array,
    new Array(2),
    Object.assign([], { extra: 1 }),
    Object.assign([], { [Symbol('extra')]: 1 }),
    { [Symbol('key')]: 1 },
    Object.defineProperty({}, 'hidden', { value: 1 }),
    parsedUnsafeObject,
    new Proxy({}, { ownKeys: () => ['phantom'], getOwnPropertyDescriptor: () => undefined }),
    { constructor: 1 },
    { prototype: 1 },
    { '': 1 },
    { ['x'.repeat(129)]: 1 },
    { '\u0001': 1 },
  ])
    expect(() => parseHostProjectMemoryJson(value)).toThrow()
  expect(getter).not.toHaveBeenCalled()
  expect(parseHostProjectMemoryJson([null, true, false, 12, 'value', { value: [] }])).toEqual([
    null,
    true,
    false,
    12,
    'value',
    { value: [] },
  ])
})

it('bounds encoded bytes, depth, nodes, array length and object fanout independently', () => {
  const nested = (levels: number): unknown => (levels === 0 ? null : { value: nested(levels - 1) })
  expect(parseHostProjectMemoryJson(nested(12))).toEqual(nested(12))
  expect(() => parseHostProjectMemoryJson(nested(13))).toThrow()
  expect(() => parseHostProjectMemoryJson(Array.from({ length: 8192 }, () => null))).toThrow()
  expect(() => parseHostProjectMemoryJson(new Array(10001))).toThrow()
  expect(() =>
    parseHostProjectMemoryJson(Object.fromEntries(Array.from({ length: 257 }, (_, i) => [String(i), null]))),
  ).toThrow()
  expect(() => parseHostProjectMemoryJson('x'.repeat(32769))).toThrow()
  expect(() => parseHostProjectMemoryJson(['x'.repeat(32768), 'y'.repeat(32768)])).toThrow()
})
