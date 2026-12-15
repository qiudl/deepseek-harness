import { createHash, randomUUID, sign, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  readRuntimeEntryMetadataAuthorization, readRuntimeEntryWitness, RuntimeEntryJournal,
} from '@deepseek-ai/dsh-api-session-controller/host/runtime-entry-journal'
import {
  decodeHostControlFrame, encodeHostControlFrame, encodeHostOperationOriginAttribution,
  encodeHostOperationOriginObservation, parseHostBotGroupPublicKeyring, parseHostCollaborationAnalysisCommand,
  parseHostOperationOriginAttribution, parseHostOperationOriginObservation, parseHostRuntimeEntryOriginsConfiguration,
  parseRuntimeEntryBinding,
  type HostControlFrame, type HostRemoteSessionJson,
} from '@deepseek-ai/dsh-host-control-protocol'
import { expect, it, onTestFinished, vi } from 'vitest'
import { HostControlAuthority, UnixHostClient } from '../src/unix-transport.ts'
import { taskFixture } from './task-coordination.test-support.ts'

const golden = JSON.parse(readFileSync(new URL(
  '../../control-protocol/tests/fixtures/project-operation-origin-v1.json', import.meta.url,
), 'utf8')) as { observation: unknown; claim: unknown }

async function openOriginHost(
  reply: () => HostRemoteSessionJson | Promise<HostRemoteSessionJson>,
  support = { native: true, legacy: true },
  locate?: (payload: HostRemoteSessionJson, signal: AbortSignal) => Promise<HostRemoteSessionJson>,
) {
  const f = await taskFixture()
  const { installationId, publicKey, hostInstanceId, processNonce } = f.peer
  const digest = 'f'.repeat(64)
  const runtime = parseHostRuntimeEntryOriginsConfiguration({
    schemaVersion: 1, implementationDigest: digest, compositionDigest: digest,
    artifactPins: [
      { path: join(f.directory, 'project-operation-native-entry.js'), sha256: digest },
      { path: join(f.directory, 'project-operation-journal.js'), sha256: digest },
    ],
  })
  const keyring = parseHostBotGroupPublicKeyring(f.environment.keyring)
  const collaborationAnalysis = vi.fn(async (_profile: string, _payload: HostRemoteSessionJson) => reply())
  const runtimeEntryReceiver = vi.fn(() => {
    const receiver = f.options.receiver()
    return locate ? { ...receiver, execute: locate } : receiver
  })
  const authority = new HostControlAuthority({
    host: f.host, identity: {
      installationId, installationPublicKey: publicKey, installationPrivateKey: f.installation.privateKey,
      hostInstanceId, processNonce, executableSignatureDigest: digest, runtimeGeneration: 1, schemaGeneration: 1,
    }, now: f.options.now, profilePersistenceGeneration: () => 1,
    collaborationAnalysis, runtimeEntryReceiver, rootExecutionSupported: true,
    get projectOperationOriginSupported() { return support.legacy },
    runtimeEntryOrigins: runtime, runtimeEntryProfileRoot: () => f.directory,
    get runtimeEntryKeyrings() { return support.native ? [keyring] : [] },
  })
  const lifetime = new AbortController()
  const connection = authority.openSession(f.ownerId, lifetime.signal)
  const dispatch = vi.fn(async (frame: HostControlFrame) => {
    const result = await connection.handleRequest(decodeHostControlFrame(encodeHostControlFrame(frame)))
    return decodeHostControlFrame(encodeHostControlFrame(result))
  })
  const client = await UnixHostClient.connectAuthenticatedTransport({
    trustedInstallationId: installationId, trustedInstallationPublicKey: publicKey,
    trustedExecutableSignatureDigest: digest, now: f.options.now,
  }, { call: dispatch, isConnected: () => !lifetime.signal.aborted,
    close: () => { lifetime.abort(); connection.close() } })
  onTestFinished(() => { client.close() })
  const { authorityEnvironmentId, accountBindingHandle, authorityBindingVersion, issuer, subject } = f.account
  const account = { authorityEnvironmentId, accountBindingHandle, authorityBindingVersion, issuer, subject }
  const coordinates = {
    authorityEnvironmentId, accountIssuer: issuer, accountSubject: subject, accountBindingId: accountBindingHandle,
    accountBindingVersion: authorityBindingVersion, hostProfileId: f.profile.profileId,
    peer: { installationId, publicKey, hostInstanceId, processNonce },
  }
  const observation = parseHostOperationOriginObservation({
    ...parseHostOperationOriginObservation(golden.observation), ...coordinates, requestId: randomUUID(),
    issuedAt: f.time.value, expiresAt: f.time.value + 60_000,
  })
  const { source, namespaceId, rootCommandId, deliveryId, resultDigest } = observation.binding
  const query = {
    target: { namespace_id: namespaceId, command_id: rootCommandId, workspace_id: source.workspaceId,
      session_id: source.sessionId, source_message_id: source.sourceMessageId, source_revision: source.sourceRevision },
    selection: { plan_id: 'plan', expected_plan_revision: '1', candidate_digest: digest, task_id: 'task',
      task_revision: '1', task_digest: resultDigest, expected_scope_version: '0' },
    delivery_id: deliveryId,
  }
  const read = parseHostCollaborationAnalysisCommand({ action: 'root_operation_origin', operation: {
    ...query, action: 'read', request_id: observation.requestId, nonce: observation.nonce, after_result_seq: null,
  } })
  const send = (command: typeof read = read) => client.collaborationAnalysis({ ...account, command })
  return { f, client, send, query, coordinates, observation, dispatch, collaborationAnalysis, runtimeEntryReceiver }
}

it('rejects native and legacy origin requests at the Host when negotiated support is withdrawn', async () => {
  const support = { native: true, legacy: true }
  const h = await openOriginHost(() => null, support)
  expect(h.client.inspection.capabilities).toContain('profile.runtime_entry')
  expect(h.client.inspection.capabilities).toContain('profile.project_operation_origin')
  h.dispatch.mockClear()
  support.native = false
  const journal = parseHostCollaborationAnalysisCommand({
    action: 'root_execution_journal', purpose: 'runtime_entry', operation: { ...h.query, action: 'read' },
  })
  const origin = parseHostCollaborationAnalysisCommand({
    action: 'root_operation_origin', operation: { ...h.query, purpose: 'runtime_entry_observe' },
  })
  await expect(h.send(journal)).rejects.toMatchObject({ code: 'upgrade_required' })
  await expect(h.send(origin)).rejects.toMatchObject({ code: 'upgrade_required' })
  support.legacy = false
  await expect(h.send()).rejects.toMatchObject({ code: 'upgrade_required' })
  expect(h.dispatch.mock.calls.map(([frame]) => frame.method)).toEqual(Array(3).fill('profile.collaboration_analysis'))
  expect(h.collaborationAnalysis).not.toHaveBeenCalled()
  expect(h.runtimeEntryReceiver).not.toHaveBeenCalled()
})

it('requires a durable entry for a native locator result and preserves a valid empty observation', async () => {
  let result: HostRemoteSessionJson = { entryId: null }
  const locate = vi.fn(async (_payload: HostRemoteSessionJson) => result)
  const h = await openOriginHost(() => null, undefined, locate)
  const journalPath = join(h.f.directory, 'runtime-entry.sqlite')
  new RuntimeEntryJournal(journalPath).close()
  const before = readFileSync(journalPath)
  const observe = parseHostCollaborationAnalysisCommand({
    action: 'root_operation_origin', operation: { ...h.query, purpose: 'runtime_entry_observe' },
  })
  await expect(h.send(observe)).resolves.toEqual({
    kind: 'root_operation_origin', record: { purpose: 'runtime_entry_observe', observation: null },
  })
  for (const rejected of [null, [], { entryId: null, extra: true }, { entryId: 1 }, { entryId: randomUUID() }]) {
    result = rejected
    await expect(h.send(observe)).rejects.toMatchObject({ code: 'unavailable' })
    await expect(h.dispatch.mock.results.at(-1)?.value).resolves.toMatchObject({
      type: 'error', error: { code: 'unavailable' },
    })
  }
  expect(locate).toHaveBeenCalledTimes(6)
  for (const [payload] of locate.mock.calls) {
    expect(payload).toMatchObject({ action: 'runtime_entry_locate', actualAccount: { hostProfileId: h.f.profile.profileId } })
  }
  expect(h.collaborationAnalysis).not.toHaveBeenCalled()
  expect(readFileSync(journalPath)).toEqual(before)
})

it('requires retained original authorization for a durable native locator result', async () => {
  const locate = vi.fn<() => Promise<HostRemoteSessionJson>>()
  const h = await openOriginHost(() => null, undefined, locate)
  type Write = Parameters<RuntimeEntryJournal['commitOriginalInvocationEntry']>[0]
  const { values: example } = JSON.parse(readFileSync(new URL(
    '../../control-protocol/tests/fixtures/project-operation-runtime-entry-v1.json', import.meta.url,
  ), 'utf8')) as { values: { binding: Record<string, unknown>; receipt: Omit<Write, 'binding' | 'manifestInputs'> } }
  const { target, delivery_id: deliveryId } = h.query
  const now = Date.now(), digest = 'f'.repeat(64)
  const binding = parseRuntimeEntryBinding({ ...example.binding,
    authorityEnvironmentId: h.f.account.authorityEnvironmentId, hostProfileId: h.f.profile.profileId,
    ownerUserId: h.f.scope.ownerUserId, botId: h.f.scope.botId, namespaceId: target.namespace_id,
    rootCommandId: target.command_id, terminalDeliveryId: deliveryId, sessionId: target.session_id,
    sourceCoordinates: { workspaceId: target.workspace_id, sessionId: target.session_id,
      sourceMessageId: target.source_message_id, sourceRevision: target.source_revision },
    grantIssuedAt: now - 1_000, grantExpiresAt: now + 60_000,
  })
  const journalPath = join(h.f.directory, 'runtime-entry.sqlite')
  const journal = new RuntimeEntryJournal(journalPath)
  let witness: ReturnType<RuntimeEntryJournal['commitOriginalInvocationEntry']>
  try {
    witness = journal.commitOriginalInvocationEntry({ ...example.receipt, binding,
      implementationDigest: digest, compositionDigest: digest,
      manifestInputs: { originalAuthorityDigest: digest, accountAuthorityDigest: digest,
        sessionAuthorityDigest: digest, compositionAuthorityDigest: digest, registryGeneration: '1' },
    }, () => true)
  } finally { journal.close() }
  const entryId = witness.receipt.entryId
  locate.mockResolvedValueOnce({ entryId })
  const before = readFileSync(journalPath)
  expect(readRuntimeEntryWitness(journalPath, entryId)?.receipt.binding).toEqual(binding)
  expect(readRuntimeEntryMetadataAuthorization(journalPath, binding.consumerCommandId)).toBeUndefined()
  const observe = parseHostCollaborationAnalysisCommand({
    action: 'root_operation_origin', operation: { ...h.query, purpose: 'runtime_entry_observe' },
  })

  await expect(h.send(observe)).rejects.toMatchObject({ code: 'unavailable' })
  await expect(h.dispatch.mock.results.at(-1)?.value).resolves.toMatchObject({
    type: 'error', error: { code: 'unavailable' },
  })
  expect(locate).toHaveBeenCalledOnce()
  expect(h.collaborationAnalysis).not.toHaveBeenCalled()
  expect(readFileSync(journalPath)).toEqual(before)
})

it('withholds an empty native observation when the Account is revoked during location', async () => {
  const started = Promise.withResolvers<AbortSignal>()
  const result = Promise.withResolvers<HostRemoteSessionJson>()
  const locate = vi.fn(async (_payload: HostRemoteSessionJson, signal: AbortSignal) => {
    started.resolve(signal)
    return result.promise
  })
  const h = await openOriginHost(() => null, undefined, locate)
  const observe = parseHostCollaborationAnalysisCommand({
    action: 'root_operation_origin', operation: { ...h.query, purpose: 'runtime_entry_observe' },
  })

  const pending = h.send(observe)
  const settled = pending.then(() => undefined, () => undefined)
  try {
    const locatorSignal = await Promise.race([started.promise, pending.then(() => {
      throw Error('Observation finished before the locator started')
    })])
    expect(locatorSignal.aborted).toBe(false)
    h.f.host.revokeOwner(h.f.ownerId)
    expect(locatorSignal.aborted).toBe(true)
    result.resolve({ entryId: null })
    await expect(pending).rejects.toMatchObject({ code: 'unauthorized' })
  } finally {
    result.resolve({ entryId: null })
    await settled
  }
  await expect(h.send(observe)).rejects.toMatchObject({ code: 'unauthorized' })
  expect(locate).toHaveBeenCalledOnce()
  expect(h.collaborationAnalysis).not.toHaveBeenCalled()
})

it('signs only matching, current legacy observations and checks the Worker publication result', async () => {
  const emptyPage = { observation: null, eof: true, next_result_seq: null }
  let result: HostRemoteSessionJson = emptyPage
  const h = await openOriginHost(() => result)
  await expect(h.send()).resolves.toEqual({ kind: 'root_operation_origin', record: emptyPage })

  const observation = h.observation
  const nextSequence = observation.pairs.at(-1)?.resultSeq
  if (nextSequence === undefined) throw Error('expected fixture event pair')
  const validPage = { observation, eof: true, next_result_seq: nextSequence }
  for (const invalid of [
    null, { observation, eof: true }, { ...validPage, eof: 'true' },
    { ...validPage, observation: { ...observation, accountSubject: randomUUID() } },
    { ...validPage, observation: { ...observation, peer: { ...observation.peer, hostInstanceId: randomUUID() } } },
    { ...validPage, observation: { ...observation, requestId: randomUUID() } },
    { ...validPage, observation: { ...observation, binding: {
      ...observation.binding, source: { ...observation.binding.source, sourceMessageId: 'other-source' },
    } } },
    { ...validPage, observation: { ...observation, issuedAt: h.f.time.value - 1, expiresAt: h.f.time.value } },
  ]) {
    result = invalid
    await expect(h.send()).rejects.toMatchObject({ code: 'unavailable' })
  }

  result = validPage
  const signed = await h.send()
  expect(signed).toMatchObject({ kind: 'root_operation_origin', record: { eof: true, next_result_seq: nextSequence } })
  if (signed.kind !== 'root_operation_origin' || !signed.record || typeof signed.record !== 'object'
    || !('observation' in signed.record)) throw Error('missing signed observation')
  const proof = parseHostOperationOriginObservation(signed.record.observation)
  const encoded = encodeHostOperationOriginObservation(proof)
  expect(encoded).toBe(encodeHostOperationOriginObservation(observation))
  expect(verify(null, Buffer.from(encoded), h.f.installation.publicKey, Buffer.from(proof.signature, 'base64url'))).toBe(true)

  const { requestId, nonce, issuedAt, expiresAt } = proof
  const claim = parseHostOperationOriginAttribution({ ...parseHostOperationOriginAttribution(golden.claim),
    ...h.coordinates, requestId, nonce, issuedAt, expiresAt,
    issuer: h.f.environment.keyring.issuer, keyId: h.f.environment.keyring.keys[0]?.kid,
    observationDigest: createHash('sha256').update(encoded).digest('hex'),
  })
  const attribution = { ...claim, signature: sign(null,
    Buffer.from(encodeHostOperationOriginAttribution(claim)), h.f.cloud.privateKey).toString('base64url') }
  const bind = parseHostCollaborationAnalysisCommand({ action: 'root_operation_origin', operation: {
    ...h.query, action: 'bind', observation: proof, attribution,
  } })
  for (const invalid of [{ published: 'true' }, { published: true, extra: true }]) {
    result = invalid
    await expect(h.send(bind)).rejects.toMatchObject({ code: 'unavailable' })
  }
  for (const published of [false, true]) {
    result = { published }
    await expect(h.send(bind)).resolves.toEqual({ kind: 'root_operation_origin', record: { published } })
  }
})

it('withholds a valid Worker reply if the real Account grant is revoked while it is in flight', async () => {
  const started = Promise.withResolvers<undefined>()
  const finished = Promise.withResolvers<HostRemoteSessionJson>()
  const page = { observation: null, eof: true, next_result_seq: null }
  onTestFinished(() => { finished.resolve(page) })
  const h = await openOriginHost(() => {
    started.resolve(undefined)
    return finished.promise
  })
  const pending = h.send()
  const denied = expect(pending).rejects.toMatchObject({ code: 'unauthorized' })
  await Promise.race([started.promise, pending])
  h.f.host.revokeOwner(h.f.ownerId)
  finished.resolve(page)
  await denied
  await expect(h.send()).rejects.toMatchObject({ code: 'unauthorized' })
  expect(h.collaborationAnalysis).toHaveBeenCalledTimes(1)
})
