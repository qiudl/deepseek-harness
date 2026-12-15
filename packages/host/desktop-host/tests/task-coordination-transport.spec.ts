/** Actual framed Host client/authority; controlled enrollment, worker source selection and signers. */
import { randomUUID } from 'node:crypto'
import { expect, it, onTestFinished, vi } from 'vitest'
import { decodeHostControlFrame, encodeHostControlFrame } from '@deepseek-ai/dsh-host-control-protocol'
import { HostControlAuthority, UnixHostClient } from '../src/unix-transport.ts'
import { taskFixture } from './task-coordination.test-support.ts'
import { openUnixAccountSocket } from './unix-account-socket.test-support.ts'

it.skipIf(process.platform === 'win32')('reads the original signed task receipt over the owner Unix socket', async () => {
  const f = await taskFixture()
  const { installationId, publicKey, hostInstanceId, processNonce } = f.peer
  const worker = f.options.receiver()
  const execute = vi.fn(worker.execute)
  const receiver = vi.fn((profileId: string) => {
    expect(profileId).toBe(f.profile.profileId)
    return { ...worker, execute }
  })
  const client = await openUnixAccountSocket({ host: f.host, now: f.options.now, profilePersistenceGeneration: () => 1,
    identity: { installationId, installationPublicKey: publicKey, installationPrivateKey: f.installation.privateKey,
      hostInstanceId, processNonce, executableSignatureDigest: 'f'.repeat(64), runtimeGeneration: 1, schemaGeneration: 1 },
    collaborationAnalysis: async () => { throw Error('task receipts must use the dedicated Worker receiver') },
    taskCoordinationEnvironments: [f.environment], taskCoordinationReceiver: receiver,
  })
  const transferRequestId = randomUUID()
  const freshReceipt = () => f.create({ operation: 'receipt', transferRequestId })
  const receipt = (request = freshReceipt()) => client.operateTaskCoordination({ ...f.account, request })
  await expect(receipt()).rejects.toMatchObject({ code: 'unauthorized' })
  expect(receiver).not.toHaveBeenCalled()
  const account = await client.ensureAccountProfile({ ...f.account, accountAccessToken: 'synthetic-account-token' })
  expect(account.profileId).toBe(f.profile.profileId)

  const aborted = new AbortController()
  const cancelled = Error('closed test request')
  aborted.abort(cancelled)
  await expect(client.operateTaskCoordination({ ...f.account, request: freshReceipt(), signal: aborted.signal }))
    .rejects.toBe(cancelled)
  await expect(client.operateTaskCoordination({ ...f.account,
    authorityBindingVersion: f.account.authorityBindingVersion + 1, request: freshReceipt() }))
    .rejects.toMatchObject({ code: 'profile_mismatch' })
  expect(receiver).not.toHaveBeenCalled()

  const firstReceipt = freshReceipt()
  await expect(receipt(firstReceipt)).resolves.toMatchObject({ ok: true, record: { status: 'missing' } })
  await expect(receipt(firstReceipt)).rejects.toMatchObject({ code: 'replayed' })
  expect(execute).toHaveBeenCalledOnce()

  f.time.value = firstReceipt.directive.expiresAt + 1
  await expect(receipt(firstReceipt)).rejects.toMatchObject({ code: 'stale' })
  expect(execute).toHaveBeenCalledOnce()
  const renewed = f.create({ operation: 'receipt', transferRequestId }, f.scope, firstReceipt.directive.nonce)
  expect(renewed.directive.requestId).not.toBe(firstReceipt.directive.requestId)
  await expect(receipt(renewed)).resolves.toMatchObject({ ok: true, record: { status: 'missing' } })
  const closed = await f.operate(f.create({ operation: 'fence', transferRequestId, payloadDigest: 'd'.repeat(64) }))
  if (!closed.ok || closed.record.status !== 'closed') throw Error('missing original stop acknowledgment')
  await expect(receipt()).resolves.toMatchObject({ ok: true, record: { status: 'found', fenceAck: closed.record.fenceAck } })
  expect(execute).toHaveBeenCalledTimes(3)
})

it.skipIf(process.platform === 'win32').each([
  { missing: 'receiver', code: 'unavailable' },
  { missing: 'environment', code: 'unauthorized' },
] as const)('rejects an enrolled Account receipt when its task coordination $missing is absent', async ({ missing, code }) => {
  const f = await taskFixture()
  const { installationId, publicKey, hostInstanceId, processNonce } = f.peer
  const receiver = vi.fn(() => f.options.receiver())
  const collaborationAnalysis = vi.fn(async () => { throw Error('task receipts require their dedicated Worker') })
  const client = await openUnixAccountSocket({ host: f.host, now: f.options.now, profilePersistenceGeneration: () => 1,
    identity: { installationId, installationPublicKey: publicKey, installationPrivateKey: f.installation.privateKey,
      hostInstanceId, processNonce, executableSignatureDigest: 'f'.repeat(64), runtimeGeneration: 1, schemaGeneration: 1 },
    collaborationAnalysis,
    ...(missing === 'receiver'
      ? { taskCoordinationEnvironments: [f.environment] }
      : { taskCoordinationReceiver: receiver }),
  })
  const account = await client.ensureAccountProfile({ ...f.account, accountAccessToken: 'synthetic-account-token' })
  expect(account.profileId).toBe(f.profile.profileId)
  await expect(client.operateTaskCoordination({ ...f.account,
    request: f.create({ operation: 'receipt', transferRequestId: randomUUID() }) })).rejects.toMatchObject({ code })
  expect(receiver).not.toHaveBeenCalled()
  expect(collaborationAnalysis).not.toHaveBeenCalled()
})

it('carries a real signed stop Ack and current observation through the actual private Account/frame dispatcher', async () => {
  const f = await taskFixture(), lifetime = new AbortController()
  const identity = { installationId: f.peer.installationId, installationPublicKey: f.peer.publicKey,
    installationPrivateKey: f.installation.privateKey, hostInstanceId: f.peer.hostInstanceId,
    processNonce: f.peer.processNonce, executableSignatureDigest: 'f'.repeat(64), runtimeGeneration: 1, schemaGeneration: 1 }
  const authority = new HostControlAuthority({ host: f.host, identity, now: f.options.now,
    profilePersistenceGeneration: () => 1, collaborationAnalysis: (_profileId, command,
      signal) => f.options.receiver().execute(command, signal),
    taskCoordinationEnvironments: [f.environment], taskCoordinationReceiver: () => f.options.receiver() })
  const session = authority.openSession(f.ownerId, lifetime.signal)
  const client = await UnixHostClient.connectAuthenticatedTransport({ trustedInstallationId: identity.installationId,
    trustedInstallationPublicKey: identity.installationPublicKey, trustedExecutableSignatureDigest: identity.executableSignatureDigest,
    now: f.options.now }, { call: async (frame) => {
    const decoded = decodeHostControlFrame(encodeHostControlFrame(frame))
    const response = await session.handleRequest(decoded)
    return decodeHostControlFrame(encodeHostControlFrame(response))
  }, isConnected: () => !lifetime.signal.aborted,
  close: () => { lifetime.abort(); session.close() } })
  onTestFinished(() =>{  client.close() })
  const transferRequestId = randomUUID(), account = { authorityEnvironmentId: f.account.authorityEnvironmentId,
    accountBindingHandle: f.account.accountBindingHandle, authorityBindingVersion: f.account.authorityBindingVersion,
    issuer: f.account.issuer, subject: f.account.subject }
  const attach = f.create({
    operation: 'attach',
    grant: { kind: 'root_execution', scopeId: f.root.namespace_id,
      originalId: f.execution.execution_command_id, snapshotDigest: 'e'.repeat(64) },
    localExecution: { kind: 'dsh_command', commandId: f.execution.execution_command_id,
      invocationId: f.execution.receipt.invocation_id, sessionId: f.root.source.session_id,
      commandDigest: f.execution.command_digest },
  })
  await expect(client.operateTaskCoordination({ ...account, request: attach })).resolves.toMatchObject({
    ok: true, record: { status: 'attached', scopeDigest: attach.directive.scopeDigest,
      floorDigest: attach.directive.floorDigest },
  })
  const stop = await client.operateTaskCoordination({ ...account, request: f.create({ operation: 'fence', transferRequestId,
    payloadDigest: 'd'.repeat(64) }) })
  expect(stop).toMatchObject({ ok: true, record: { status: 'closed', fenceAck: { transferRequestId } } })
  const receipt = await client.operateTaskCoordination({ ...account, request: f.create({ operation: 'receipt', transferRequestId }) })
  if (!stop.ok || stop.record.status !== 'closed' || !receipt.ok || receipt.record.status !== 'found') throw Error('missing original Ack')
  expect(receipt.record.fenceAck).toEqual(stop.record.fenceAck)
  expect(await client.operateTaskCoordination({ ...account, request: f.create({ operation: 'observe', transferRequestId,
    inventoryId: null, cursor: null, pageSize: 1 }) })).toMatchObject({ ok: true, record: { status: 'observed' } })
})
