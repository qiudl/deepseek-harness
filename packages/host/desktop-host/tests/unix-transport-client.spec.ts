import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  encodeHostProjectMemoryHostAck, encodeHostProjectMemorySourceProof, hostProjectMemoryCommandDigest,
  hostProjectMemoryDirectiveDigest, parseHostCollaborationAnalysisCommand, parseHostCollaborationAnalysisResult,
  parseHostOperationOriginObservation,
  parseHostProjectMemoryDirective, parseHostProjectMemoryFinalizeResult, parseHostProjectMemoryHostAck, parseHostProjectMemoryRequest,
  parseHostProjectMemorySourceProof,
  encodeHostInspectSignaturePayload, parseRecoveryDescriptor, parseRecoveryDescribeInput, parseRecoveryValidateInput,
  type HostControlCapability,
  type HostControlErrorCode,
  type HostControlFrame,
  type HostInspectRequest,
  type HostInspectResult,
  type HostProjectMemoryOperation,
} from '@deepseek-ai/dsh-host-control-protocol'
import { describe, expect, it, vi } from 'vitest'
import {
  UnixHostClient,
  type HostClientFrameTransport,
} from '../src/unix-transport.ts'

const keys = generateKeyPairSync('ed25519')
const publicKey = (keys.publicKey.export({ format: 'der', type: 'spki' }) as Buffer)
  .subarray(-32).toString('base64url')
const installationId = '018f0f4c-87f8-7e2d-a2f8-7b93d34e3121'
const hostInstanceId = '018f0f4c-87f8-7e2d-a2f8-7b93d34e3120'
const processNonce = '_u3c-6mHZESVQ7tRzWjGo8nX5ApYxKfaJfwO06g6O1Q'
const digest = '1'.repeat(64)
const profileSelector = 'selector'
const baseCapabilities = [
  'host.inspect',
  'profile.lease_close',
  'profile.ensure',
  'profile.ensure_account_token',
  'profile.bootstrap_local',
  'profile.open',
  'profile.open_local',
  'profile.restore',
  'profile.restore_local',
  'profile.status',
  'profile.view_activate',
] as HostControlCapability[]
const allCapabilities = [
  ...baseCapabilities,
  'profile.offline_environment_guard',
  'profile.recovery_inspect',
  'profile.recover_offline_account',
  'profile.recovery_status',
  'profile.open_offline_account',
  'profile.extensions',
  'profile.model_text',
].sort() as HostControlCapability[]

function inspection(
  request: HostInspectRequest,
  capabilities: readonly HostControlCapability[] = allCapabilities,
): HostInspectResult {
  const unsigned: HostInspectResult = {
    version: 1,
    type: 'result',
    request_id: request.request_id,
    method: 'host.inspect',
    result: {
      protocol_version: 1,
      host_instance_id: hostInstanceId as never,
      installation_id: installationId as never,
      installation_public_key: publicKey as never,
      runtime_generation: 5,
      schema_generation: 1,
      process_nonce: processNonce as never,
      boot_nonce: 'A'.repeat(43) as never,
      capabilities: [...capabilities],
      challenge_signature: 'A'.repeat(86) as never,
      executable_signature_digest: digest as never,
    },
  }
  return {
    ...unsigned,
    result: {
      ...unsigned.result,
      challenge_signature: sign(
        null,
        encodeHostInspectSignaturePayload(request, unsigned),
        keys.privateKey,
      ).toString('base64url') as never,
    },
  }
}

async function makeClient(
  respond: (frame: HostControlFrame) => HostControlFrame | Promise<HostControlFrame>,
  capabilities: readonly HostControlCapability[] = allCapabilities,
): Promise<{ client: UnixHostClient; transport: HostClientFrameTransport; close: ReturnType<typeof vi.fn> }> {
  const close = vi.fn()
  const transport: HostClientFrameTransport = {
    call: async frame => frame.method === 'host.inspect'
      ? inspection(frame as HostInspectRequest, capabilities)
      : respond(frame),
    isConnected: () => true,
    close,
  }
  const client = await UnixHostClient.connectAuthenticatedTransport({
    trustedInstallationId: installationId,
    trustedInstallationPublicKey: publicKey,
    trustedExecutableSignatureDigest: digest,
    now: () => 1_000,
  }, transport)
  return { client, transport, close }
}

function result(frame: HostControlFrame, value: object): HostControlFrame {
  return {
    version: 1,
    type: 'result',
    request_id: frame.request_id,
    method: frame.method,
    result: value,
  } as HostControlFrame
}

const binding = {
  authorityEnvironmentId: '018f0f4c-87f8-7e2d-a2f8-7b93d34e3181',
  accountBindingHandle: 'binding:opaque',
  authorityBindingVersion: 1,
}
const lease = {
  profileId: 'profile-1',
  viewLeaseId: 'lease-1',
  viewActivationHandle: 'activation-1',
  leaseGeneration: 2,
  expiresAt: 20_000,
  runtimeGeneration: 5,
}
const inventory = {
  inventory_digest: '2'.repeat(64),
  source_generation: 'generation-1',
  schema_version: 1,
  required_max_records: 8,
  required_max_bytes: 4_096,
}

describe('Unix Host collaboration authority', () => {
  const collaborationCapabilities = [...allCapabilities, 'profile.collaboration_analysis'].sort() as HostControlCapability[]

  it('requires the separately advertised authority for native execution and both origin purposes', async () => {
    const fixture = JSON.parse(readFileSync(new URL(
      '../../control-protocol/tests/fixtures/project-operation-origin-v1.json', import.meta.url,
    ), 'utf8')) as { observation: unknown }
    const origin = parseHostOperationOriginObservation(fixture.observation)
    const source = origin.binding.source
    const query = {
      target: {
        namespace_id: origin.binding.namespaceId, command_id: origin.binding.rootCommandId,
        workspace_id: source.workspaceId, session_id: source.sessionId,
        source_message_id: source.sourceMessageId, source_revision: source.sourceRevision,
      },
      selection: {
        plan_id: 'plan', expected_plan_revision: '1', candidate_digest: digest, task_id: 'task',
        task_revision: '1', task_digest: origin.binding.resultDigest, expected_scope_version: '0',
      },
      delivery_id: origin.binding.deliveryId,
    }
    const account = { ...binding, issuer: 'https://accounts.dsh.colorbuyai.com', subject: 'person' }
    const respond = vi.fn((frame: HostControlFrame) => result(frame, {
      kind: 'root_operation_origin', record: { purpose: 'runtime_entry_observe', observation: null },
    }))
    const legacy = await makeClient(respond, [...collaborationCapabilities,
      'profile.root_execution_journal', 'profile.project_operation_origin'].sort() as HostControlCapability[])
    const native = await makeClient(respond, [...collaborationCapabilities,
      'profile.runtime_entry', 'profile.root_execution_journal'].sort() as HostControlCapability[])
    try {
      const read = parseHostCollaborationAnalysisCommand({
        action: 'root_execution_journal', purpose: 'runtime_entry', operation: { action: 'read', ...query },
      })
      const observe = parseHostCollaborationAnalysisCommand({
        action: 'root_operation_origin', operation: { purpose: 'runtime_entry_observe', ...query },
      })
      const legacyRead = parseHostCollaborationAnalysisCommand({
        action: 'root_operation_origin', operation: {
          action: 'read', ...query, request_id: origin.requestId, nonce: origin.nonce, after_result_seq: null,
        },
      })
      await expect(legacy.client.collaborationAnalysis({ ...account, command: read }))
        .rejects.toMatchObject({ code: 'upgrade_required' })
      await expect(legacy.client.collaborationAnalysis({ ...account, command: observe }))
        .rejects.toMatchObject({ code: 'upgrade_required' })
      await expect(native.client.collaborationAnalysis({ ...account, command: legacyRead }))
        .rejects.toMatchObject({ code: 'upgrade_required' })
      expect(respond).not.toHaveBeenCalled()

      await expect(native.client.collaborationAnalysis({ ...account, command: observe })).resolves.toEqual({
        kind: 'root_operation_origin', record: { purpose: 'runtime_entry_observe', observation: null },
      })
      expect(respond).toHaveBeenCalledTimes(1)
      expect(respond.mock.calls[0]?.[0]).toMatchObject({
        method: 'profile.collaboration_analysis', params: { command: observe },
      })
    } finally {
      legacy.client.close()
      native.client.close()
    }
  })

  it('trusts memory proofs and saved acknowledgments only for the current peer and original operation', async () => {
    const fixture = JSON.parse(readFileSync(new URL(
      '../../control-protocol/tests/fixtures/project-operation-memory-v3-owner-private.json', import.meta.url,
    ), 'utf8')) as {
      wire: readonly { value: unknown }[]
      commands: readonly { body: unknown }[]
      readResults: readonly { value: unknown }[]
      finalizeResult: unknown
    }
    const original = parseHostProjectMemoryDirective(fixture.wire[0]?.value)
    const peer = { ...original.peer, installationId, publicKey, hostInstanceId, processNonce }
    const directive = { ...original, issuedAt: 900, expiresAt: 15_000, peer }
    const account = {
      authorityEnvironmentId: directive.authorityEnvironmentId, accountBindingHandle: directive.accountBindingId,
      authorityBindingVersion: directive.accountBindingVersion, issuer: directive.accountIssuer,
      subject: directive.accountSubject,
    }
    const read = parseHostProjectMemoryRequest({ directive, commandBody: fixture.commands[0]?.body })
    const makeRequest = (operation: HostProjectMemoryOperation, commandBody: unknown) => parseHostProjectMemoryRequest({
      directive: { ...directive, operation, commandDigest: hostProjectMemoryCommandDigest(operation, commandBody) },
      commandBody,
    })
    const stage = makeRequest('apply', fixture.commands[6]?.body)
    const finalize = makeRequest('apply', fixture.commands[7]?.body)
    const receipt = makeRequest('receipt', fixture.commands[8]?.body)
    const proof = {
      ...parseHostProjectMemorySourceProof(fixture.wire[1]?.value),
      issuer: account.issuer, keyId: installationId, issuedAt: 950,
      readDirectiveDigest: hostProjectMemoryDirectiveDigest(read.directive),
    }
    const readReply = (claims: object, signingKey = keys.privateKey) => {
      const unsigned = { ...proof, ...claims }
      return {
        status: 'ok', operation: 'prepare_snapshot', result: fixture.readResults[0]?.value, projectionProof: null,
        sourceProof: { ...unsigned, signature: sign(null, Buffer.from(encodeHostProjectMemorySourceProof(unsigned)),
          signingKey).toString('base64url') },
      }
    }
    const ack = { ...parseHostProjectMemoryHostAck(fixture.wire[3]?.value), issuer: account.issuer, keyId: installationId, peer }
    const signedAck = (claims: object) => {
      const unsigned = { ...ack, ...claims }
      return { ...unsigned, signature: sign(null, Buffer.from(encodeHostProjectMemoryHostAck(unsigned)),
        keys.privateKey).toString('base64url') }
    }
    const receiptReply = (claims: object) => ({
      status: 'found', effectiveState: 'staged', cloudMaterialReceipt: null, hostApplyAck: signedAck(claims),
    })
    let reply: object = {}
    const respond = vi.fn((frame: HostControlFrame) => result(frame, reply))
    const { client } = await makeClient(respond, collaborationCapabilities)
    const accept = async (request: typeof read, record: object) => {
      reply = { kind: 'project_operation_memory', record }
      await expect(client.operateProjectOperationMemory({ ...account, request })).resolves.toEqual(record)
    }
    const reject = async (request: typeof read, record: object, code: HostControlErrorCode) => {
      reply = { kind: 'project_operation_memory', record }
      await expect(client.operateProjectOperationMemory({ ...account, request })).rejects.toMatchObject({ code })
    }
    try {
      for (const change of [
        { authorityEnvironmentId: randomUUID() },
        { issuer: 'https://accounts.staging.dsh.colorbuyai.com' },
        { subject: randomUUID() },
        { accountBindingHandle: randomUUID() },
        { authorityBindingVersion: account.authorityBindingVersion + 1 },
      ]) {
        await expect(client.operateProjectOperationMemory({ ...account, ...change, request: read }))
          .rejects.toMatchObject({ code: 'profile_mismatch' })
      }
      for (const change of [
        { installationId: randomUUID() },
        { publicKey: Buffer.alloc(32, 13).toString('base64url') },
        { hostInstanceId: randomUUID() },
        { processNonce: Buffer.alloc(32, 14).toString('base64url') },
      ]) {
        const otherPeer = parseHostProjectMemoryRequest({ ...read, directive: {
          ...read.directive, peer: { ...peer, ...change },
        } })
        await expect(client.operateProjectOperationMemory({ ...account, request: otherPeer }))
          .rejects.toMatchObject({ code: 'profile_mismatch' })
      }
      await expect(client.operateProjectOperationMemory({ ...account, request: read, signal: AbortSignal.abort() }))
        .rejects.toMatchObject({ name: 'AbortError' })
      expect(respond).not.toHaveBeenCalled()

      const cancelled = new AbortController()
      const rpc = vi.spyOn(client, 'collaborationAnalysis').mockImplementationOnce(async (command) => {
        expect(command.signal).toBe(cancelled.signal)
        cancelled.abort()
        return parseHostCollaborationAnalysisResult({ kind: 'project_operation_memory', record: readReply({}) })
      })
      try {
        await expect(client.operateProjectOperationMemory({ ...account, request: read, signal: cancelled.signal }))
          .rejects.toMatchObject({ name: 'AbortError' })
      } finally { rpc.mockRestore() }

      await accept(read, readReply({}))
      await reject(read, readReply({ expiresAt: 1_000 }), 'unauthorized')
      await reject(read, readReply({ issuedAt: 1_001 }), 'unauthorized')
      await reject(read, readReply({ readDirectiveDigest: digest }), 'unauthorized')
      await reject(read, readReply({}, generateKeyPairSync('ed25519').privateKey), 'unauthorized')
      const failure = { status: 'error', code: 'scope_changed', retryable: false, requestId: directive.requestId }
      await accept(read, failure)
      await reject(read, { ...failure, requestId: randomUUID() }, 'unavailable')

      await accept(stage, signedAck({}))
      await reject(stage, signedAck({ checkpoint: { ...ack.checkpoint, sequence: '1' } }), 'unauthorized')
      await reject(stage, signedAck({ sourceProofDigest: digest }), 'unauthorized')
      const activation = parseHostProjectMemoryFinalizeResult(fixture.finalizeResult)
      await accept(finalize, activation)
      await reject(finalize, { ...activation, status: 'reconciliation_only', activatedAt: null }, 'unavailable')
      await reject(finalize, { ...activation, checkpoint: { ...activation.checkpoint, sequence: '1' } }, 'unavailable')
      await reject(stage, activation, 'unavailable')
      await reject(finalize, signedAck({}), 'unavailable')

      await accept(receipt, receiptReply({}))
      await accept(receipt, { status: 'missing' })
      await reject(receipt, receiptReply({ deliveryId: randomUUID() }), 'unauthorized')
      await reject(receipt, receiptReply({ batchDigest: digest }), 'unauthorized')
      await reject(receipt, readReply({}), 'unavailable')
      await reject(read, receiptReply({}), 'unavailable')
      await reject(read, receiptReply({}).hostApplyAck, 'unavailable')
      reply = { kind: 'root_operation_origin', record: { purpose: 'runtime_entry_observe', observation: null } }
      await expect(client.operateProjectOperationMemory({ ...account, request: read }))
        .rejects.toMatchObject({ code: 'unavailable' })
    } finally {
      client.close()
    }
  })
})

describe('Unix Host client protocol projections', () => {
  it('requires Slark federation support before sending its token and current identity', async () => {
    const respond = vi.fn((frame: HostControlFrame) => result(frame, {
      state: 'ready', profile_id: 'profile-1', profile_selector: profileSelector,
    }))
    const input = { ...binding, issuer: 'https://accounts.dsh.colorbuyai.com', subject: 'person',
      accountAccessToken: 'header.payload.signature', keyHandle: 'keychain:slark', unlockMaterial: 'A'.repeat(43),
      expected: { slarkUserId: 'user-1', environmentId: binding.authorityEnvironmentId,
        profileId: '018f0f4c-87f8-7e2d-a2f8-7b93d34e3182',
        deviceId: '018f0f4c-87f8-7e2d-a2f8-7b93d34e3183',
        deviceKeyThumbprint: 'A'.repeat(43), loginEpoch: 0, bindingEpoch: 1 } }
    const old = await makeClient(respond)
    try {
      await expect(old.client.ensureSlarkAccountProfile(input)).rejects.toMatchObject({ code: 'upgrade_required' })
      expect(respond).not.toHaveBeenCalled()
    } finally { old.client.close() }
    const current = await makeClient(respond,
      [...allCapabilities, 'profile.ensure_slark_federated' as HostControlCapability].sort())
    try {
      await expect(current.client.ensureSlarkAccountProfile(input))
        .resolves.toEqual({ profileId: 'profile-1', profileSelector })
      expect(respond.mock.calls[0]?.[0]).toMatchObject({ method: 'profile.ensure',
        params: { account_access_token: input.accountAccessToken,
          slark_expected: { slark_user_id: input.expected.slarkUserId,
            environment_id: input.expected.environmentId, person_profile_id: input.expected.profileId,
            device_id: input.expected.deviceId, device_key_thumbprint: input.expected.deviceKeyThumbprint,
            login_epoch: 0, binding_epoch: 1 } } })
    } finally { current.client.close() }
  })

  it('projects bounded personal model text only when the Host advertises it', async () => {
    const seen: HostControlFrame[] = []
    const unsupported = await makeClient((frame) => { seen.push(frame); return result(frame, {}) },
      [...baseCapabilities].sort())
    await expect(unsupported.client.generateModelText({ ...binding, text: 'question' }))
      .rejects.toMatchObject({ code: 'upgrade_required' })
    expect(seen).toEqual([])

    const enabled = await makeClient((frame) => {
      seen.push(frame)
      return result(frame, { state: 'complete', provider: 'deepseek', model: 'deepseek-chat', text: 'answer' })
    })
    await expect(enabled.client.generateModelText({ ...binding, text: 'question' })).resolves.toEqual({
      state: 'complete', provider: 'deepseek', model: 'deepseek-chat', text: 'answer',
    })
    expect(seen.at(-1)).toMatchObject({ method: 'profile.model_text', params: {
      authority_environment_id: binding.authorityEnvironmentId,
      account_binding_handle: binding.accountBindingHandle,
      authority_binding_version: binding.authorityBindingVersion,
      text: 'question',
    } })

    const wrongKind = await makeClient(frame => frame)
    await expect(wrongKind.client.generateModelText({ ...binding, text: 'question' }))
      .rejects.toMatchObject({ code: 'unavailable' })
    const wrongMethod = await makeClient(frame => ({ ...result(frame, {}), method: 'profile.status' } as HostControlFrame))
    await expect(wrongMethod.client.generateModelText({ ...binding, text: 'question' }))
      .rejects.toMatchObject({ code: 'unavailable' })
  })

  it('projects one-use model claim confirmation and committed outcome', async () => {
    const seen: HostControlFrame[] = []
    const request = { viewLeaseId: '018f0f4c-87f8-7e2d-a2f8-7b93d34e3146', leaseGeneration: 2,
      runtimeGeneration: 5, candidateId: 'llm-deepseek:deepseek', sourceDigest: 'a'.repeat(64) }
    const confirmation = 'A'.repeat(43)
    const operationId = '018f0f4c-87f8-7e2d-a2f8-7b93d34e3147'
    const unsupported = await makeClient((frame) => { seen.push(frame); return result(frame, {}) },
      [...baseCapabilities].sort())
    await expect(unsupported.client.confirmModelClaim(request)).rejects.toMatchObject({ code: 'upgrade_required' })
    await expect(unsupported.client.applyModelClaim({ confirmation }))
      .rejects.toMatchObject({ code: 'upgrade_required' })
    expect(seen).toEqual([])
    const capabilities = [...baseCapabilities, 'profile.model_claim_confirm', 'profile.model_claim_apply']
      .sort() as HostControlCapability[]
    const enabled = await makeClient((frame) => { seen.push(frame)
      return frame.method === 'profile.model_claim_confirm'
        ? result(frame, { confirmation, operation_id: operationId, expires_at: 61_000 })
        : result(frame, { state: 'committed', cleanup_pending: false })
    }, capabilities)
    await expect(enabled.client.confirmModelClaim(request)).resolves.toEqual({
      confirmation, operationId, expiresAt: 61_000,
    })
    await expect(enabled.client.applyModelClaim({ confirmation })).resolves.toEqual({
      state: 'committed', cleanupPending: false,
    })
    expect(seen).toMatchObject([
      { method: 'profile.model_claim_confirm', params: { candidate_id: request.candidateId,
        source_digest: request.sourceDigest, view_lease_id: request.viewLeaseId } },
      { method: 'profile.model_claim_apply', params: { confirmation } },
    ])
    const malformed = await makeClient(frame => ({ version: 1, type: 'result', request_id: frame.request_id,
      method: 'profile.status', result: { state: 'locked' } }), capabilities)
    await expect(malformed.client.confirmModelClaim(request)).rejects.toMatchObject({ code: 'unavailable' })
    await expect(malformed.client.applyModelClaim({ confirmation })).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('projects worker-independent model claim recovery only with the advertised capability', async () => {
    const seen: HostControlFrame[] = []
    const proof = { ...binding, issuer: 'https://accounts.example.test', subject: 'person',
      accountAccessToken: 'header.payload.signature', keyHandle: 'keychain:person',
      unlockMaterial: 'A'.repeat(43), candidateId: 'llm-deepseek:deepseek' }
    const operationId = '018f0f4c-87f8-7e2d-a2f8-7b93d34e3146'
    const unsupported = await makeClient((frame) => { seen.push(frame); return result(frame, { state: 'unclaimed' }) },
      [...baseCapabilities].sort())
    await expect(unsupported.client.modelClaimRecoveryInventory(proof))
      .rejects.toMatchObject({ code: 'upgrade_required' })
    await expect(unsupported.client.modelClaimRecoveryStatus(proof))
      .rejects.toMatchObject({ code: 'upgrade_required' })
    await expect(unsupported.client.restoreModelClaim({ ...proof, operationId }))
      .rejects.toMatchObject({ code: 'upgrade_required' })
    await expect(unsupported.client.retryModelClaim({ ...proof, operationId, sourceDigest: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'upgrade_required' })
    expect(seen).toEqual([])
    const enabled = await makeClient((frame) => {
      seen.push(frame)
      return frame.method === 'profile.model_claim_recovery_inventory'
        ? result(frame, { receipts: [{ candidate_id: proof.candidateId,
          operation_id: operationId, source_digest: 'a'.repeat(64), state: 'pending' }] })
        : frame.method === 'profile.model_claim_recovery_status'
          ? result(frame, { state: 'pending', candidate_id: proof.candidateId,
            operation_id: operationId, source_digest: 'a'.repeat(64) })
          : result(frame, { state: frame.method === 'profile.model_claim_retry' ? 'committed' : 'restored',
            cleanup_pending: true })
    }, [...baseCapabilities, 'profile.model_claim_recovery_inventory',
      'profile.model_claim_recovery_status', 'profile.model_claim_restore',
      'profile.model_claim_retry'].sort() as HostControlCapability[])
    await expect(enabled.client.modelClaimRecoveryInventory(proof)).resolves.toEqual([{
      candidateId: proof.candidateId, operationId, sourceDigest: 'a'.repeat(64), status: 'pending',
    }])
    await expect(enabled.client.modelClaimRecoveryStatus(proof)).resolves.toEqual({
      candidateId: proof.candidateId, operationId, sourceDigest: 'a'.repeat(64), status: 'pending',
    })
    await expect(enabled.client.restoreModelClaim({ ...proof, operationId })).resolves.toEqual({
      state: 'restored', cleanupPending: true,
    })
    await expect(enabled.client.retryModelClaim({ ...proof, operationId, sourceDigest: 'a'.repeat(64) }))
      .resolves.toEqual({ state: 'committed', cleanupPending: true })
    expect(seen).toMatchObject([
      { method: 'profile.model_claim_recovery_inventory', params: {
        account_access_token: proof.accountAccessToken, profile_unlock_material: proof.unlockMaterial } },
      { method: 'profile.model_claim_recovery_status', params: { candidate_id: proof.candidateId,
        account_access_token: proof.accountAccessToken, profile_unlock_material: proof.unlockMaterial } },
      { method: 'profile.model_claim_restore', params: { candidate_id: proof.candidateId,
        operation_id: operationId } },
      { method: 'profile.model_claim_retry', params: { candidate_id: proof.candidateId,
        operation_id: operationId, source_digest: 'a'.repeat(64) } },
    ])
    const unclaimed = await makeClient(frame => result(frame, { state: 'unclaimed' }),
      [...baseCapabilities, 'profile.model_claim_recovery_status'].sort() as HostControlCapability[])
    await expect(unclaimed.client.modelClaimRecoveryStatus(proof)).resolves.toBeNull()
    await expect(unclaimed.client.restoreModelClaim({ ...proof, operationId }))
      .rejects.toMatchObject({ code: 'upgrade_required' })
    await expect(unclaimed.client.retryModelClaim({ ...proof, operationId, sourceDigest: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'upgrade_required' })
    const malformed = await makeClient(frame => ({ version: 1, type: 'result', request_id: frame.request_id,
      method: 'profile.status', result: { state: 'locked' } }),
    [...baseCapabilities, 'profile.model_claim_recovery_inventory',
      'profile.model_claim_recovery_status', 'profile.model_claim_restore',
      'profile.model_claim_retry'].sort() as HostControlCapability[])
    await expect(malformed.client.modelClaimRecoveryInventory(proof))
      .rejects.toMatchObject({ code: 'unavailable' })
    await expect(malformed.client.modelClaimRecoveryStatus(proof)).rejects.toMatchObject({ code: 'unavailable' })
    await expect(malformed.client.restoreModelClaim({ ...proof, operationId }))
      .rejects.toMatchObject({ code: 'unavailable' })
    await expect(malformed.client.retryModelClaim({ ...proof, operationId, sourceDigest: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'unavailable' })
  })

  it('projects redacted model candidates only when the Host advertises inventory', async () => {
    const seen: HostControlFrame[] = []
    const response = { source_digest: 'a'.repeat(64), candidates: [{
      id: 'llm-deepseek:deepseek', provider: 'deepseek', kind: 'llm',
      credential: 'present', shared_credential: false,
    }], unsupported_settings: 1, unassigned_credential_references: 2,
    unassigned_credential_records: 3 }
    const unsupported = await makeClient((frame) => { seen.push(frame); return result(frame, response) },
      [...baseCapabilities].sort())
    const request = { viewLeaseId: '018f0f4c-87f8-7e2d-a2f8-7b93d34e3146',
      leaseGeneration: 2, runtimeGeneration: 5 }
    await expect(unsupported.client.modelClaimInventory(request)).rejects.toMatchObject({ code: 'upgrade_required' })
    expect(seen).toEqual([])
    const enabled = await makeClient((frame) => { seen.push(frame); return result(frame, response) },
      [...baseCapabilities, 'profile.model_claim_inventory'].sort() as HostControlCapability[])
    await expect(enabled.client.modelClaimInventory(request)).resolves.toEqual({
      sourceDigest: response.source_digest, candidates: [{
        id: 'llm-deepseek:deepseek', provider: 'deepseek', kind: 'llm',
        credential: 'present', sharedCredential: false,
      }], unsupportedSettings: 1, unassignedCredentialReferences: 2, unassignedCredentialRecords: 3,
    })
    expect(seen).toMatchObject([{ method: 'profile.model_claim_inventory', params: {
      view_lease_id: request.viewLeaseId, lease_generation: 2, runtime_generation: 5,
    } }])
    const malformed = await makeClient(frame => ({
      version: 1, type: 'result', request_id: frame.request_id, method: 'profile.status', result: { state: 'locked' },
    }), [...baseCapabilities, 'profile.model_claim_inventory'].sort() as HostControlCapability[])
    await expect(malformed.client.modelClaimInventory(request)).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('projects every successful response and optional wire field', async () => {
    let statusCalls = 0
    let recoveryCalls = 0
    const requests: HostControlFrame[] = []
    const { client, close } = await makeClient((frame) => {
      requests.push(frame)
      switch (frame.method) {
        case 'profile.status':
          return result(frame, ++statusCalls === 1
            ? { state: 'ready', profile_id: 'profile-1', persistence_generation: 3 }
            : { state: 'locked' })
        case 'profile.recovery_inspect':
          return result(frame, { candidates: [
            { state: 'recoverable', candidate_id: 'candidate-1', profile_kind: 'account', binding_count: 1,
              persistence_generation: 3, session_count: 4, plugin_count: 5, compatibility: 'current',
              preflight_digest: '3'.repeat(64) },
            { state: 'compatibility_blocked', candidate_id: 'candidate-2', profile_kind: 'account', binding_count: 0,
              persistence_generation: 2, session_count: 0, plugin_count: 0, compatibility: 'legacy_runtime_required',
              preflight_digest: '4'.repeat(64), reason_code: 'legacy' },
          ] })
        case 'profile.recover_offline_account':
          return result(frame, { state: 'offline_ready', profile_selector: profileSelector, access_scope: 'offline_local',
            persistence_generation: 3, runtime_generation: 5 })
        case 'profile.recovery_status':
          return result(frame, ++recoveryCalls === 1
            ? { state: 'failed', reason_code: 'recovery_worker_failed' }
            : { state: 'offline_ready' })
        case 'profile.open_offline_account':
          return result(frame, { profile_id: lease.profileId, view_lease_id: lease.viewLeaseId,
            view_activation_handle: lease.viewActivationHandle, lease_generation: lease.leaseGeneration,
            expires_at: lease.expiresAt, runtime_generation: lease.runtimeGeneration, access_scope: 'offline_local' })
        case 'profile.ensure':
        case 'profile.restore':
          return result(frame, { state: 'ready', profile_id: lease.profileId, profile_selector: profileSelector })
        case 'profile.bootstrap_local':
        case 'profile.restore_local':
          return result(frame, { state: 'ready', profile_id: lease.profileId, profile_selector: profileSelector,
            persistence_generation: 3 })
        case 'profile.open':
        case 'profile.open_local':
          return result(frame, { profile_id: lease.profileId, view_lease_id: lease.viewLeaseId,
            view_activation_handle: lease.viewActivationHandle, lease_generation: lease.leaseGeneration,
            expires_at: lease.expiresAt, runtime_generation: lease.runtimeGeneration })
        case 'profile.view_activate':
          return result(frame, { origin: 'http://127.0.0.1:43125', activation_generation: 7,
            expires_at: 20_000, bootstrap_cookie: { name: 'fixture', value: 'private' } })
        case 'profile.extensions':
          return result(frame, { state: 'inventory', kind: 'skill', entries: [] })
        case 'profile.lease_close':
          return result(frame, { closed: true })
        case 'migration.export_snapshot.inventory':
          return result(frame, inventory)
        case 'migration.existing_source.inventory':
          return result(frame, { ...inventory, source_inventory_authority: 'authority-1',
            source_installation_id: installationId, expires_at: 20_000 })
        case 'migration.export_snapshot.begin':
          return result(frame, { export_id: 'export-1', transfer_id: 'transfer-1', transfer_digest: '5'.repeat(64),
            schema_version: 1, source_generation: 'generation-1', record_count: 2, first_event_sequence: 1,
            last_event_sequence: 2, semantic_digest: '6'.repeat(64), chunk_count: 1 })
        case 'migration.export_snapshot.read':
          return result(frame, { export_id: 'export-1', chunk_index: 0, records: [
            { collection: 'sessions', id: 'session-1', sequence: 0, payload_digest: '7'.repeat(64) },
            { collection: 'session_events', id: 'event-1', session_id: 'session-1', sequence: 1,
              payload_digest: '8'.repeat(64) },
          ], chunk_digest: '9'.repeat(64), final: true })
        case 'migration.import_snapshot.stage':
          return result(frame, { import_id: 'import-1', stage_version: 1 })
        case 'migration.import_snapshot.status':
          return result(frame, { import_id: 'import-1', stage_version: 2, state: 'verified' })
        case 'migration.import_snapshot.verify':
          return result(frame, { stage_version: 2, semantic_digest: '6'.repeat(64) })
        case 'migration.import_snapshot.commit':
          return result(frame, { stage_version: 3, active_generation: 4 })
        case 'migration.import_snapshot.abort':
          return result(frame, { stage_version: 3 })
        default:
          throw new Error(`unexpected request: ${frame.method}`)
      }
    })

    expect(client.isConnected()).toBe(true)
    await expect(client.getProfileStatus(binding)).resolves.toEqual({ state: 'ready', profileId: 'profile-1', persistenceGeneration: 3 })
    await expect(client.getProfileStatus(binding)).resolves.toEqual({ state: 'locked' })
    await expect(client.inspectOfflineAccountProfiles({ expectedEnvironmentId: installationId, profileKeyHandles: ['keychain:one'] })).resolves.toMatchObject({
      candidates: [{ candidateId: 'candidate-1' }, { candidateId: 'candidate-2', reasonCode: 'legacy' }],
    })
    await expect(client.recoverOfflineAccountProfile({ expectedEnvironmentId: installationId, profileKeyHandle: 'keychain:one', profileUnlockMaterial: 'material',
      recoveryOperationId: 'operation-1', candidateId: 'candidate-1', preflightDigest: '3'.repeat(64) }))
      .resolves.toMatchObject({ state: 'offline_ready', profileSelector })
    await expect(client.getOfflineAccountRecoveryStatus({ recoveryOperationId: 'operation-1' }))
      .resolves.toEqual({ state: 'failed', reasonCode: 'recovery_worker_failed' })
    await expect(client.getOfflineAccountRecoveryStatus({ recoveryOperationId: 'operation-1' }))
      .resolves.toEqual({ state: 'offline_ready' })
    await expect(client.openOfflineAccountProfile({ expectedEnvironmentId: installationId, profileSelector })).resolves.toMatchObject({ ...lease, accessScope: 'offline_local' })
    await expect(client.ensureAccountProfile({ ...binding, issuer: 'issuer', subject: 'subject', accountAccessToken: 'token',
      keyHandle: 'keychain:one', unlockMaterial: 'material' })).resolves.toEqual({ profileId: lease.profileId, profileSelector })
    await expect(client.restoreProfile({ ...binding, profileSelector, keyHandle: 'keychain:one', unlockMaterial: 'material' }))
      .resolves.toEqual({ profileId: lease.profileId, profileSelector })
    await expect(client.bootstrapLocalProfile({ keyHandle: 'keychain:one', unlockMaterial: 'material' }))
      .resolves.toEqual({ profileId: lease.profileId, profileSelector, persistenceGeneration: 3 })
    await expect(client.restoreLocalProfile({ profileSelector, keyHandle: 'keychain:one', unlockMaterial: 'material' }))
      .resolves.toEqual({ profileId: lease.profileId, profileSelector, persistenceGeneration: 3 })
    await expect(client.openProfile(binding)).resolves.toEqual(lease)
    await expect(client.openLocalProfile({ profileSelector })).resolves.toEqual(lease)
    await expect(client.activateView(lease)).resolves.toMatchObject({ origin: 'http://127.0.0.1:43125', activationGeneration: 7 })
    await expect(client.extensions({ ...lease, command: { action: 'inventory', kind: 'skill' } }))
      .resolves.toEqual({ state: 'inventory', kind: 'skill', entries: [] })
    await expect(client.closeViewLease(lease)).resolves.toBeUndefined()
    await expect(client.getMigrationExportInventory({ sourceProfileSelector: profileSelector }))
      .resolves.toMatchObject({ schemaVersion: 1 })
    await expect(client.getMigrationExportInventory({ sourceProfileSelector: profileSelector, sourceInventoryAuthority: 'authority-1' }))
      .resolves.toMatchObject({ sourceGeneration: 'generation-1' })
    await expect(client.getExistingMigrationSourceInventory({ targetProfileSelector: profileSelector }))
      .resolves.toMatchObject({ sourceInventoryAuthority: 'authority-1' })
    await expect(client.beginMigrationExport({ sourceProfileSelector: profileSelector, expectedInventoryDigest: '2'.repeat(64),
      maxRecords: 8, maxBytes: 4_096 })).resolves.toMatchObject({ exportId: 'export-1', chunkCount: 1 })
    await expect(client.beginMigrationExport({ sourceProfileSelector: profileSelector, sourceInventoryAuthority: 'authority-1',
      expectedInventoryDigest: '2'.repeat(64), maxRecords: 8, maxBytes: 4_096 })).resolves.toMatchObject({ transferId: 'transfer-1' })
    await expect(client.readMigrationExport({ sourceProfileSelector: profileSelector, sourceInventoryAuthority: 'authority-1',
      exportId: 'export-1', chunkIndex: 0 })).resolves.toMatchObject({ records: [
      { id: 'session-1' }, { id: 'event-1', sessionId: 'session-1' },
    ] })
    await expect(client.readMigrationExport({ sourceProfileSelector: profileSelector, exportId: 'export-1', chunkIndex: 0 }))
      .resolves.toMatchObject({ final: true })
    const migration = { transferId: 'transfer-1', transferDigest: '5'.repeat(64), sourceInstallationId: installationId,
      sourceInventoryDigest: '2'.repeat(64), sourceGeneration: 'generation-1', sourceSchemaVersion: 1,
      targetGeneration: 4, recordCount: 2, semanticDigest: '6'.repeat(64), targetProfileSelector: profileSelector }
    await expect(client.stageMigrationImport(migration)).resolves.toEqual({ importId: 'import-1', stageVersion: 1 })
    await expect(client.getMigrationImportStatus(migration)).resolves.toEqual({ importId: 'import-1', stageVersion: 2, state: 'verified' })
    await expect(client.verifyMigrationImport({ importId: 'import-1', expectedStageVersion: 1, targetProfileSelector: profileSelector }))
      .resolves.toEqual({ stageVersion: 2, semanticDigest: '6'.repeat(64) })
    await expect(client.commitMigrationImport({ importId: 'import-1', expectedStageVersion: 2,
      expectedCurrentGeneration: 3, targetProfileSelector: profileSelector })).resolves.toEqual({ stageVersion: 3, activeGeneration: 4 })
    await expect(client.abortMigrationImport({ importId: 'import-1', expectedStageVersion: 2, targetProfileSelector: profileSelector }))
      .resolves.toEqual({ stageVersion: 3 })
    expect(requests.every(frame => frame.type === 'request'
      && 'issued_at' in frame.params && frame.params.issued_at === 1_000)).toBe(true)
    client.close()
    expect(close).toHaveBeenCalledOnce()
  })

  it('rejects optional operations before sending when the Host omitted their capabilities', async () => {
    const sent = vi.fn()
    const { client } = await makeClient((frame) => { sent(frame); return result(frame, {}) })
    ;(client.inspection.capabilities as HostControlCapability[]).splice(0)
    const calls = [
      () => client.inspectOfflineAccountProfiles({ expectedEnvironmentId: installationId, profileKeyHandles: [] }),
      () => client.recoverOfflineAccountProfile({ expectedEnvironmentId: installationId, profileKeyHandle: 'key', profileUnlockMaterial: 'material',
        recoveryOperationId: 'operation', candidateId: 'candidate', preflightDigest: '3'.repeat(64) }),
      () => client.getOfflineAccountRecoveryStatus({ recoveryOperationId: 'operation' }),
      () => client.openOfflineAccountProfile({ expectedEnvironmentId: installationId, profileSelector }),
      () => client.ensureAccountProfile({ ...binding, issuer: 'issuer', subject: 'subject', accountAccessToken: 'token',
        keyHandle: 'key', unlockMaterial: 'material' }),
      () => client.bootstrapLocalProfile({ keyHandle: 'key', unlockMaterial: 'material' }),
      () => client.extensions({ ...lease, command: { action: 'inventory', kind: 'skill' } }),
    ]
    for (const call of calls) await expect(call()).rejects.toMatchObject({ code: 'upgrade_required' })
    expect(sent).not.toHaveBeenCalled()
  })

  it('refuses every offline Account operation against an older Host without the environment guard', async () => {
    const sent = vi.fn()
    const { client } = await makeClient((frame) => { sent(frame); return result(frame, {}) })
    const inspection = client.inspection as { capabilities: typeof client.inspection.capabilities }
    inspection.capabilities = inspection.capabilities.filter(value => value !== 'profile.offline_environment_guard')
    await expect(client.inspectOfflineAccountProfiles({ expectedEnvironmentId: installationId,
      profileKeyHandles: ['keychain:one'] })).rejects.toMatchObject({ code: 'upgrade_required' })
    await expect(client.recoverOfflineAccountProfile({ expectedEnvironmentId: installationId,
      profileKeyHandle: 'keychain:one', profileUnlockMaterial: 'material',
      recoveryOperationId: 'operation', candidateId: 'candidate', preflightDigest: '3'.repeat(64) }))
      .rejects.toMatchObject({ code: 'upgrade_required' })
    await expect(client.openOfflineAccountProfile({ expectedEnvironmentId: installationId, profileSelector }))
      .rejects.toMatchObject({ code: 'upgrade_required' })
    expect(sent).not.toHaveBeenCalled()
  })

  it('maps every authorized error code and redacts unknown server codes', async () => {
    const codes: HostControlErrorCode[] = [
      'profile_locked', 'profile_mismatch', 'unauthorized', 'replayed', 'stale', 'idempotency_conflict', 'conflict',
      'busy', 'upgrade_required', 'profile_not_found', 'profile_ambiguous', 'profile_integrity_failed',
      'runtime_incompatible', 'recovery_proof_mismatch', 'recovery_preflight_stale', 'recovery_in_progress',
      'recovery_worker_failed', 'recovery_timeout_unknown', 'scope_mismatch', 'selector_stale', 'lease_conflict',
      'internal_error',
    ]
    let index = 0
    const { client } = await makeClient(frame => ({
      version: 1, type: 'error', request_id: frame.request_id, method: frame.method,
      error: { code: codes[index++]!, retryable: false, correlation_id: 'correlation' as never },
    } as HostControlFrame))
    for (const code of codes) {
      await expect(client.getProfileStatus(binding)).rejects.toMatchObject({
        code: code === 'internal_error' ? 'unavailable' : code,
      })
    }
  })

  it('rejects a response whose frame kind does not match each requested operation', async () => {
    const { client } = await makeClient(frame => ({ ...frame, type: 'request' } as unknown as HostControlFrame))
    const migration = { transferId: 'transfer-1', transferDigest: '5'.repeat(64), sourceInstallationId: installationId,
      sourceInventoryDigest: '2'.repeat(64), sourceGeneration: 'generation-1', sourceSchemaVersion: 1,
      targetGeneration: 4, recordCount: 2, semanticDigest: '6'.repeat(64), targetProfileSelector: profileSelector }
    const calls = [
      () => client.getProfileStatus(binding),
      () => client.inspectOfflineAccountProfiles({ expectedEnvironmentId: installationId, profileKeyHandles: [] }),
      () => client.recoverOfflineAccountProfile({ expectedEnvironmentId: installationId, profileKeyHandle: 'key', profileUnlockMaterial: 'material',
        recoveryOperationId: 'operation', candidateId: 'candidate', preflightDigest: '3'.repeat(64) }),
      () => client.getOfflineAccountRecoveryStatus({ recoveryOperationId: 'operation' }),
      () => client.openOfflineAccountProfile({ expectedEnvironmentId: installationId, profileSelector }),
      () => client.ensureAccountProfile({ ...binding, issuer: 'issuer', subject: 'subject', accountAccessToken: 'token',
        keyHandle: 'key', unlockMaterial: 'material' }),
      () => client.restoreProfile({ ...binding, profileSelector, keyHandle: 'key', unlockMaterial: 'material' }),
      () => client.bootstrapLocalProfile({ keyHandle: 'key', unlockMaterial: 'material' }),
      () => client.restoreLocalProfile({ profileSelector, keyHandle: 'key', unlockMaterial: 'material' }),
      () => client.openProfile(binding),
      () => client.openLocalProfile({ profileSelector }),
      () => client.activateView(lease),
      () => client.extensions({ ...lease, command: { action: 'inventory', kind: 'skill' } }),
      () => client.closeViewLease(lease),
      () => client.getMigrationExportInventory({ sourceProfileSelector: profileSelector }),
      () => client.getExistingMigrationSourceInventory({ targetProfileSelector: profileSelector }),
      () => client.beginMigrationExport({ sourceProfileSelector: profileSelector, expectedInventoryDigest: '2'.repeat(64),
        maxRecords: 8, maxBytes: 4_096 }),
      () => client.readMigrationExport({ sourceProfileSelector: profileSelector, exportId: 'export-1', chunkIndex: 0 }),
      () => client.stageMigrationImport(migration),
      () => client.getMigrationImportStatus(migration),
      () => client.verifyMigrationImport({ importId: 'import-1', expectedStageVersion: 1, targetProfileSelector: profileSelector }),
      () => client.commitMigrationImport({ importId: 'import-1', expectedStageVersion: 2,
        expectedCurrentGeneration: 3, targetProfileSelector: profileSelector }),
      () => client.abortMigrationImport({ importId: 'import-1', expectedStageVersion: 2, targetProfileSelector: profileSelector }),
    ]
    for (const call of calls) await expect(call()).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('closes a transferred carrier when inspect is not a valid signed result', async () => {
    const close = vi.fn()
    const transport: HostClientFrameTransport = {
      call: async frame => ({ ...frame, type: 'request' } as unknown as HostControlFrame),
      isConnected: () => true,
      close,
    }
    await expect(UnixHostClient.connectAuthenticatedTransport({
      trustedInstallationId: installationId,
      trustedInstallationPublicKey: publicKey,
      trustedExecutableSignatureDigest: digest,
    }, transport)).rejects.toMatchObject({ code: 'unavailable' })
    expect(close).toHaveBeenCalled()
  })

  it('rejects an installation key that cannot represent an Ed25519 public key', async () => {
    const shortKey = Buffer.alloc(31, 1).toString('base64url')
    const close = vi.fn()
    const transport: HostClientFrameTransport = {
      call: async (frame) => {
        const response = inspection(frame as HostInspectRequest)
        return { ...response, result: { ...response.result, installation_public_key: shortKey as never } }
      },
      isConnected: () => true,
      close,
    }
    await expect(UnixHostClient.connectAuthenticatedTransport({
      trustedInstallationId: installationId,
      trustedInstallationPublicKey: shortKey,
      trustedExecutableSignatureDigest: digest,
    }, transport)).rejects.toMatchObject({ code: 'unavailable' })
    expect(close).toHaveBeenCalled()
  })

  it('rejects an inspect result whose challenge signature does not verify', async () => {
    const close = vi.fn()
    const transport: HostClientFrameTransport = {
      call: async (frame) => {
        const response = inspection(frame as HostInspectRequest)
        return { ...response, result: { ...response.result, challenge_signature: 'A'.repeat(86) as never } }
      },
      isConnected: () => true,
      close,
    }
    await expect(UnixHostClient.connectAuthenticatedTransport({
      trustedInstallationId: installationId,
      trustedInstallationPublicKey: publicKey,
      trustedExecutableSignatureDigest: digest,
    }, transport)).rejects.toMatchObject({ code: 'unavailable' })
    expect(close).toHaveBeenCalled()
  })

  it('rejects a boot nonce changed after the Host signed its inspection', async () => {
    const close = vi.fn()
    const transport: HostClientFrameTransport = {
      call: async (frame) => {
        const response = inspection(frame as HostInspectRequest)
        return { ...response, result: { ...response.result, boot_nonce: `${'B'.repeat(42)}A` as never } }
      },
      isConnected: () => true,
      close,
    }
    await expect(UnixHostClient.connectAuthenticatedTransport({
      trustedInstallationId: installationId,
      trustedInstallationPublicKey: publicKey,
      trustedExecutableSignatureDigest: digest,
    }, transport)).rejects.toMatchObject({ code: 'unavailable' })
    expect(close).toHaveBeenCalled()
  })

  it('propagates the decided extension refusal code instead of collapsing it to unavailable', async () => {
    const refuse: HostControlErrorCode = 'extension_refused'
    const { client } = await makeClient(frame => ({
      version: 1,
      type: 'error',
      request_id: frame.request_id,
      method: frame.method,
      error: { code: refuse },
    } as HostControlFrame))
    await expect(client.extensions({ ...lease, command: { action: 'inventory', kind: 'skill' } }))
      .rejects.toMatchObject({ code: 'extension_refused' })
    await expect(client.extensions({ ...lease, command: { action: 'prepare', kind: 'plugin', payload: '{}' } }))
      .rejects.toMatchObject({ code: 'extension_refused' })
  })
})

it('requires explicit recovery-material capabilities without sending secrets to an older Host', async () => {
  const respond = vi.fn(() => { throw new Error('no recovery request may be sent') })
  const { client } = await makeClient(respond, [...baseCapabilities].sort())
  try {
    await expect(client.describeRecoveryMaterials(parseRecoveryDescribeInput({
      challenge: 'A'.repeat(43), issuer: 'https://accounts.example.com', subject: 'subject',
      profile_key_handle: 'A'.repeat(43), unlock_proof: 'A'.repeat(43),
    }))).rejects.toMatchObject({ code: 'upgrade_required' })
    await expect(client.validateRecoveryMaterials(parseRecoveryValidateInput({
      challenge: 'A'.repeat(43), descriptor: {
        version: 1, type: 'dsh.host-access-recovery', installationId,
        installationKeyFingerprint: '1'.repeat(64), profileId: installationId,
        issuer: 'https://accounts.example.com', subject: 'subject', profileKeyHandle: 'A'.repeat(43),
        materialCommitment: '2'.repeat(64), bindingGeneration: 0, schemaGeneration: 1,
        persistenceGeneration: 1, challenge: 'A'.repeat(43),
      }, signature: 'A'.repeat(86), unlock_proof: 'A'.repeat(43),
    }))).rejects.toMatchObject({ code: 'upgrade_required' })
    expect(respond).not.toHaveBeenCalled()
  } finally { client.close() }
})

it.each(['describe', 'validate'] as const)('rejects mismatched %s response kinds and fresh challenges', async (method) => {
  const nonce = 'A'.repeat(43)
  const descriptor = parseRecoveryDescriptor({
    version: 1, type: 'dsh.host-access-recovery', installationId,
    installationKeyFingerprint: '1'.repeat(64), profileId: installationId,
    issuer: 'https://accounts.example.com', subject: 'subject', profileKeyHandle: nonce,
    materialCommitment: '2'.repeat(64), bindingGeneration: 0, schemaGeneration: 1,
    persistenceGeneration: 1, challenge: nonce,
  })
  const signed = { descriptor, signature: 'A'.repeat(86) }
  const describeInput = parseRecoveryDescribeInput({ challenge: nonce, issuer: descriptor.issuer,
    subject: descriptor.subject, profile_key_handle: nonce, unlock_proof: nonce })
  const validateInput = parseRecoveryValidateInput({ challenge: nonce, ...signed, unlock_proof: nonce })
  const validation = { valid: true, challenge: nonce, descriptorDigest: '3'.repeat(64),
    materialCommitment: descriptor.materialCommitment, currentInstallationId: installationId,
    currentProfileId: installationId, currentBindingGeneration: 0, currentPersistenceGeneration: 1 }
  const caps = [...baseCapabilities, 'profile.recovery_materials.describe',
    'profile.recovery_materials.validate'].sort() as HostControlCapability[]
  for (const failure of ['request', 'other_result', 'opposite_method', 'challenge'] as const) {
    const { client } = await makeClient((frame) => {
      if (failure === 'request') return frame
      if (failure === 'other_result') return { version: 1, type: 'result', request_id: frame.request_id,
        method: 'profile.status', result: { state: 'unbound' } }
      if (failure === 'opposite_method') return method === 'describe'
        ? { version: 1, type: 'result', request_id: frame.request_id,
          method: 'profile.recovery_materials.validate', result: validation } as HostControlFrame
        : { version: 1, type: 'result', request_id: frame.request_id,
          method: 'profile.recovery_materials.describe', result: signed } as HostControlFrame
      const other = Buffer.alloc(32, 1).toString('base64url')
      return method === 'describe'
        ? result(frame, { ...signed, descriptor: { ...descriptor, challenge: other } })
        : result(frame, { ...validation, challenge: other })
    }, caps)
    try {
      const operation = method === 'describe'
        ? client.describeRecoveryMaterials(describeInput) : client.validateRecoveryMaterials(validateInput)
      await expect(operation).rejects.toMatchObject({ code: failure === 'challenge' ? 'stale' : 'unavailable' })
    } finally { client.close() }
  }
  const lifetime = new AbortController()
  const original = lifetime.signal.throwIfAborted.bind(lifetime.signal)
  let checks = 0
  const check = vi.spyOn(lifetime.signal, 'throwIfAborted').mockImplementation(() => {
    original()
    checks += 1
    if (checks === 2) queueMicrotask(() => { lifetime.abort() })
  })
  const { client } = await makeClient(frame => result(frame, method === 'describe' ? signed : validation), caps)
  try {
    const operation = method === 'describe'
      ? client.describeRecoveryMaterials(describeInput, lifetime.signal)
      : client.validateRecoveryMaterials(validateInput, lifetime.signal)
    await expect(operation).rejects.toMatchObject({ name: 'AbortError' })
  } finally { check.mockRestore(); client.close() }
})
