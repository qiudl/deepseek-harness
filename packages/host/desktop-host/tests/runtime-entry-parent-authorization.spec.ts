/** Main authorizes a native start before forwarding anything to the worker. */
import { generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  encodeRuntimeEntryMetadataAuthorization,
  type HostRemoteSessionJson,
  type RuntimeEntryMetadataAuthorization,
} from '@deepseek-ai/dsh-host-control-protocol'
import { expect, it, vi } from 'vitest'
import { operateAccountRuntimeEntryAnalysis, type AccountRuntimeEntryHostOptions } from '../src/account-runtime-entry-host.ts'
import type { PersonProfileId } from '../src/types.ts'

const auth = (JSON.parse(readFileSync(new URL(
  '../../control-protocol/tests/fixtures/runtime-entry-metadata-authorization-v1.json', import.meta.url,
), 'utf8')) as { value: RuntimeEntryMetadataAuthorization }).value
const keys = generateKeyPairSync('ed25519')
const b = auth.metadata.binding
const grant = auth.metadata.consumerGrantMetadata
const profileId = brandString<PersonProfileId>(b.hostProfileId)
const operation = {
  action: 'consumer_start',
  target: { namespace_id: b.namespaceId, command_id: b.rootCommandId, workspace_id: b.sourceCoordinates.workspaceId,
    session_id: b.sessionId, source_message_id: b.sourceCoordinates.sourceMessageId, source_revision: b.sourceCoordinates.sourceRevision },
  selection: { plan_id: 'original-plan', expected_plan_revision: '1', candidate_digest: 'a'.repeat(64), task_id: 'original-task',
    task_revision: '1', task_digest: 'b'.repeat(64), expected_scope_version: '0' },
  delivery_id: b.terminalDeliveryId,
}
const account = {
  authorityEnvironmentId: auth.authorityEnvironmentId, accountBindingHandle: auth.accountBindingId,
  authorityBindingVersion: auth.accountBindingVersion, ownerId: 'fixture-owner', issuer: auth.accountIssuer, subject: auth.accountSubject,
}
type Scenario = {
  readonly now?: number
  readonly issuedAt?: number
  readonly expiresAt?: number
  readonly dispatchGranted?: boolean
  readonly accountBindingVersion?: number
  readonly trustedKey?: boolean
}

function fixture(scenario: Scenario = {}) {
  const execute = vi.fn(async (_command: HostRemoteSessionJson, _signal: AbortSignal) => ({ kind: 'root_feedback', record: null }))
  const receiver = { workerId: 'fixture-worker', assertCurrent() {}, execute }
  const unsigned = { ...auth, issuedAt: scenario.issuedAt ?? auth.issuedAt, expiresAt: scenario.expiresAt ?? auth.expiresAt,
    metadata: { ...auth.metadata, dispatchGranted: scenario.dispatchGranted ?? true } }
  const proof: RuntimeEntryMetadataAuthorization = { ...unsigned, signature: sign(null,
    Buffer.from(encodeRuntimeEntryMetadataAuthorization(unsigned)), keys.privateKey).toString('base64url') }
  const options: AccountRuntimeEntryHostOptions = {
    host: {
      async withCollaborationAccountRequest(_account, signal, perform) { return perform(profileId, signal) },
      authorizeCollaborationRegistration() {},
      authorizeAccountModelText: () => profileId,
    },
    configuration: { schemaVersion: 1, implementationDigest: 'a'.repeat(64), compositionDigest: 'b'.repeat(64), artifactPins: [] },
    keyrings: scenario.trustedKey === false ? [] : [{
      version: 1, issuer: proof.issuer, environmentId: proof.authorityEnvironmentId,
      keys: [{ kid: proof.keyId, validFrom: auth.issuedAt - 1, validUntil: b.grantExpiresAt + 1000,
        publicKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString() }],
    }],
    peer: auth.peer, receiver: () => receiver, profileRoot: () => { throw Error('start must not read the journal') },
    sign: () => { throw Error('start must not sign') },
    now: () => scenario.now ?? proof.issuedAt,
  }
  const originalGrant = { root_task_id: b.rootTaskId, root_trace_id: b.rootTraceId, execution_command_id: b.executionCommandId,
    delivery_id: b.terminalDeliveryId, result_digest: b.terminalResultDigest, message_id: grant.messageId, command_id: b.consumerCommandId,
    expected_event_count: grant.expectedEventCount, expected_log_digest: grant.expectedLogDigest, task_revision: 1, session_id: b.sessionId,
    command_digest: grant.commandDigest, consumer_attempt_id: b.consumerAttemptId, consumer_step_id: b.consumerStepGrantId,
    issued_at: new Date(grant.grantIssuedAt).toISOString(), expires_at: new Date(grant.grantExpiresAt).toISOString(),
    dispatch_granted: proof.metadata.dispatchGranted }
  const run = () => operateAccountRuntimeEntryAnalysis(options, {
    ...account, authorityBindingVersion: scenario.accountBindingVersion ?? account.authorityBindingVersion,
  }, { action: 'root_feedback', purpose: 'runtime_entry', operation: { ...operation, grant: originalGrant },
    metadataAuthorization: proof }, 'a'.repeat(64), new AbortController().signal)
  return { run, execute }
}

it('passes a current signed start to the captured worker', async () => {
  const { run, execute } = fixture()
  await expect(run()).resolves.toEqual({ kind: 'root_feedback', record: null })
  expect(execute).toHaveBeenCalledOnce()
  const [forwarded, signal] = execute.mock.calls[0]!
  expect(forwarded).toMatchObject({
    actualWorkerId: 'fixture-worker',
    actualAccount: { accountBindingVersion: account.authorityBindingVersion, hostProfileId: profileId },
  })
  expect(signal).toBeInstanceOf(AbortSignal)
})

it.each([
  { label: 'missing trusted key', options: { trustedKey: false } },
  { label: 'expired metadata authorization', options: { now: auth.expiresAt } },
  { label: 'outdated Account binding', options: { accountBindingVersion: account.authorityBindingVersion + 1 } },
  { label: 'metadata without dispatch permission', options: { dispatchGranted: false } },
  { label: 'fresh metadata after the original grant expires',
    options: { issuedAt: b.grantExpiresAt, expiresAt: b.grantExpiresAt + 100 } },
])('rejects $label before contacting the worker', async ({ options }) => {
  const { run, execute } = fixture(options)
  await expect(run()).rejects.toMatchObject({ code: 'unavailable' })
  expect(execute).not.toHaveBeenCalled()
})
