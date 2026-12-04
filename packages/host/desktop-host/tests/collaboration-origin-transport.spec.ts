import { createHash, randomUUID, sign, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  decodeHostControlFrame, encodeHostControlFrame, encodeHostOperationOriginAttribution,
  encodeHostOperationOriginObservation, parseHostBotGroupPublicKeyring, parseHostCollaborationAnalysisCommand,
  parseHostOperationOriginAttribution, parseHostOperationOriginObservation, parseHostRuntimeEntryOriginsConfiguration,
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
  const runtimeEntryReceiver = vi.fn(() => f.options.receiver())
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
