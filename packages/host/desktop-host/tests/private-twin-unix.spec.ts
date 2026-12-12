import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { DesktopHost } from '../src/desktop-host.ts'
import { acquireSingleHostLock } from '../src/single-instance.ts'
import { PrivateTwinTransfer } from '../src/private-twin-transfer.ts'
import { ProfileRegistry } from '../src/profile-registry.ts'
import { ProfileWorkerSupervisor } from '../src/worker-supervisor.ts'
import { UnixHostClient, UnixHostServer, type UnixHostServerOptions } from '../src/unix-transport.ts'
import { privateTwinFile, privateTwinKnowledge, type PrivateTwinWorkerCommand,
  type PrivateTwinWorkerReply } from '../src/private-twin-worker-protocol.ts'
import { registryFileFixture } from './registry-file-fixture.ts'

it.skipIf(process.platform === 'win32')('chunks both directions through the signed Account peer and revokes the replaced worker', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-twin-uds-'))
  const uid = process.getuid!(), clock = { now: () => 1000 }
  const ownership = await acquireSingleHostLock({ root, pid: process.pid, uid, processNonce: 'A'.repeat(43) })
  onTestFinished(async () => {
    try { await ownership.release() } finally { rmSync(root, { recursive: true, force: true }) }
  })
  const registry = new ProfileRegistry({ root: join(root, 'registry'), deviceIndexKey: Buffer.alloc(32, 7), clock,
    ...registryFileFixture() })
  const account = { authorityEnvironmentId: randomUUID(), accountBindingHandle: 'binding:twin', authorityBindingVersion: 1,
    issuer: 'https://accounts.example.test', subject: randomUUID(), keyHandle: 'keychain:twin',
    unlockMaterial: Buffer.alloc(32, 9).toString('base64url'), accountAccessToken: 'fixture-token' }
  const ticket = Buffer.alloc(32, 41).toString('base64url'), receipt = Buffer.alloc(32, 42).toString('base64url')
  const source = { ticket, botId: 'bot', sessionId: 'active-part', rootCallId: 'call', callId: 'call', sourceMessageId: 'human' }
  const content = '"'.repeat(32_000), answer = '"'.repeat(128 * 1024)
  const mainBot = { revision: 2, botId: 'chief', sessionId: 'chief-private' }
  const projectRole = { botId: 'bot', isHome: false, lastHomeAssignmentId: randomUUID() }
  const workbenchReceipt = randomUUID()
  const bind = { receipt: workbenchReceipt, presetId: 'private-workbench-turn', allowFile: true }
  const tool = { ticket: Buffer.alloc(32, 79).toString('base64url'), name: privateTwinFile,
    arguments: { name: 'result.txt', content: '\r'.repeat(12_000) } } as const
  const toolResult = { outcome: 'created', details: 'x'.repeat(40_000) }
  const nativeAnswer = 'receipt reply '.repeat(6500)
  const transcript = { type: 'snapshot', header: { id: workbenchReceipt, agentPreset: bind.presetId, isSeeded: false },
    hasMore: false, records: [{ type: 'event', event: { type: 'assistant/message', seq: 7,
      data: { turn: 1, message: { content: [{ type: 'text', text: nativeAnswer }] } } } }] }
  let nativePrompted = false
  let first = true
  const operate = vi.fn(async (command: PrivateTwinWorkerCommand): Promise<PrivateTwinWorkerReply> => {
    if (command.operation === 'execution-session-prepare') return { sessionId: command.receipt, presetId: 'private-workbench-turn' }
    if (command.operation === 'execution-session-prompt') {
      nativePrompted = true
      return { accepted: true }
    }
    if (command.operation === 'execution-session-snapshot') return { snapshot: nativePrompted ? transcript : null }
    if (command.operation === 'execution-bind') return { bound: true, tools: [privateTwinKnowledge, privateTwinFile] }
    if (command.operation === 'execution-claim') return { request: tool }
    if (command.operation === 'execution-release') return { released: true }
    if (command.operation === 'main-bot') return mainBot
    if (command.operation === 'project-role') return projectRole
    if (command.operation === 'reserve') return { reserved: true }
    if (command.operation === 'claim') {
      if (!first) return { request: { ...source, operation: 'read', receipt } }
      first = false
      return { request: { ...source, operation: 'send', content } }
    }
    if (command.operation === 'check' || command.operation === 'execution-check') return { current: true }
    return { completed: true }
  })
  const workers = new ProfileWorkerSupervisor(async () => ({ operatePrivateTwin: operate,
    closeNotifications() {}, abort() {}, done: Promise.resolve() }))
  onTestFinished(() => workers.disposeAll())
  const host = new DesktopHost({ registry, clock, runtimeGeneration: 5,
    ensureProfileWorker: async profile => workers.ensure({ profileId: profile.profileId,
      profileRoot: join(root, 'worker'), credentialHandle: profile.keyHandle, pluginRoots: [] }),
    verifyAccountAccessToken: (token) => {
      if (token !== account.accountAccessToken) throw Error('invalid fixture token')
      return { issuer: account.issuer, subject: account.subject }
    } })
  const keys = generateKeyPairSync('ed25519')
  const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url')
  const identity = { hostInstanceId: randomUUID(), installationId: randomUUID(), installationPublicKey: publicKey,
    installationPrivateKey: keys.privateKey, processNonce: 'A'.repeat(43), executableSignatureDigest: '1'.repeat(64),
    runtimeGeneration: 5, schemaGeneration: 1 }
  const socketPath = join(root, 'host.sock')
  const attestPeer = async () => ({ uid, executableSignatureDigest: identity.executableSignatureDigest })
  const capturePrivateTwin = workers.privateTwinWorkerReceiver.bind(workers)
  const serverOptions: Omit<UnixHostServerOptions, 'privateTwinWorkerReceiver'> & {
    privateTwinWorkerReceiver?: typeof capturePrivateTwin
  } = { socketPath, ownership, expectedUid: uid, attestPeer,
    allowedDesktopExecutableDigests: new Set([identity.executableSignatureDigest]), identity, host,
    profilePersistenceGeneration: () => 1, now: clock.now, privateTwinWorkerReceiver: capturePrivateTwin,
  }
  const server = new UnixHostServer(serverOptions)
  onTestFinished(() => server.close())
  await server.start()
  const connect = () => UnixHostClient.connect({ socketPath, expectedUid: uid, attestPeer,
    trustedInstallationId: identity.installationId, trustedInstallationPublicKey: publicKey,
    trustedExecutableSignatureDigest: identity.executableSignatureDigest, now: clock.now })
  const client = await connect()
  onTestFinished(() => { client.close() })
  const signal = new AbortController().signal
  await expect(client.openPrivateTwinChannel({ ...account, profileId: randomUUID() }).claim(signal))
    .rejects.toMatchObject({ code: 'unauthorized' })
  expect(operate).not.toHaveBeenCalled()
  const { profileId } = await client.ensureAccountProfile(account)
  const channel = client.openPrivateTwinChannel({ ...account, profileId, signal })
  await expect(channel.readMainBot(signal)).resolves.toEqual(mainBot)
  await expect(channel.readProjectRole('bot', signal)).resolves.toEqual(projectRole)
  await expect(channel.readProjectRole('chief', signal)).rejects.toBeDefined()
  await expect(client.openPrivateTwinChannel({ ...account, profileId: randomUUID() }).readMainBot(signal))
    .rejects.toMatchObject({ code: 'stale' })
  await expect(channel.claim(signal)).resolves.toEqual({ request: { ...source, operation: 'send', content } })
  await expect(client.openPrivateTwinChannel({ ...account, profileId: randomUUID(), signal }).bindExecution(bind, signal))
    .rejects.toMatchObject({ code: 'stale' })
  expect(operate.mock.calls.some(([command]) => command.operation === 'execution-bind')).toBe(false)
  await expect(channel.prepareExecutionSession(workbenchReceipt, signal))
    .resolves.toEqual({ sessionId: workbenchReceipt, presetId: bind.presetId })
  await expect(channel.readExecutionSnapshot(workbenchReceipt, signal)).resolves.toBeNull()
  await expect(channel.promptExecutionSession(workbenchReceipt, 'still unbound', signal))
    .rejects.toMatchObject({ code: 'stale' })
  await expect(channel.bindExecution(bind, signal)).resolves.toBeUndefined()
  await expect(channel.promptExecutionSession(workbenchReceipt, '\ud800', signal))
    .rejects.toMatchObject({ code: 'stale' })
  expect(operate.mock.calls.some(([command]) => command.operation === 'execution-session-prompt')).toBe(false)
  const prompt = '"'.repeat(32_000)
  await expect(channel.promptExecutionSession(workbenchReceipt, prompt, signal)).resolves.toEqual({ accepted: true })
  expect(operate).toHaveBeenCalledWith({ operation: 'execution-session-prompt', receipt: workbenchReceipt, content: prompt },
    expect.any(AbortSignal))
  await expect(channel.readExecutionSnapshot(workbenchReceipt, signal)).resolves.toEqual(transcript)
  await expect(channel.claimExecution(workbenchReceipt, signal)).resolves.toEqual(tool)
  await expect(channel.finishExecution(randomUUID(), tool.ticket, toolResult, signal)).rejects.toMatchObject({ code: 'stale' })
  await expect(channel.finishExecution(workbenchReceipt, tool.ticket, toolResult, signal)).resolves.toBeUndefined()
  expect(operate).toHaveBeenCalledWith({ operation: 'execution-finish', receipt: workbenchReceipt,
    ticket: tool.ticket, result: toolResult }, expect.any(AbortSignal))
  expect(operate.mock.calls.filter(([command]) => command.operation === 'execution-check').length).toBeGreaterThan(1)
  await expect(channel.releaseExecution(workbenchReceipt, signal)).resolves.toBeUndefined()
  await expect(channel.readExecutionSnapshot(workbenchReceipt, signal)).resolves.toEqual(transcript)
  await expect(channel.claimExecution(workbenchReceipt, signal)).rejects.toMatchObject({ code: 'stale' })
  await expect(channel.check(ticket, signal)).resolves.toEqual({ current: true })
  await expect(channel.finish(ticket, { state: 'accepted', receipt }, signal)).resolves.toEqual({ completed: true })
  await expect(channel.claim(signal)).resolves.toEqual({ request: { ...source, operation: 'read', receipt } })
  await expect(channel.finish(ticket, { state: 'replied', answer }, signal)).resolves.toEqual({ completed: true })
  expect(operate).toHaveBeenCalledWith({ operation: 'finish', ticket, result: { state: 'replied', answer } }, expect.any(AbortSignal))

  if (!channel.claimReceiptRecovery || !channel.reserve) throw Error('missing negotiated private twin receipt recovery')
  await expect(channel.reserve(ticket, receipt, signal)).rejects.toMatchObject({ code: 'stale' })
  expect(operate.mock.calls.some(([command]) => command.operation === 'reserve')).toBe(false)
  const recoverableRequest = { ...source, operation: 'send', content: 'recover this send', receiptRecovery: true } as const
  operate.mockResolvedValueOnce({ request: recoverableRequest })
  await expect(channel.claimReceiptRecovery(signal, false)).resolves.toEqual({ request: recoverableRequest })
  expect(operate).toHaveBeenCalledWith({ operation: 'claim', receiptRecovery: true }, expect.any(AbortSignal))
  await expect(channel.reserve(ticket, receipt, signal)).resolves.toBeUndefined()
  expect(operate).toHaveBeenCalledWith({ operation: 'reserve', ticket, receipt }, expect.any(AbortSignal))
  await expect(channel.finish(ticket, { state: 'accepted', receipt }, signal)).resolves.toEqual({ completed: true })
  operate.mockResolvedValueOnce({ request: null })
  await expect(channel.claimReceiptRecovery(signal, true)).resolves.toEqual({ request: null })
  expect(operate).toHaveBeenCalledWith({ operation: 'claim', receiptRecovery: true, slarkRead: true }, expect.any(AbortSignal))

  // Change the observed Profile after the Worker reply and just before the result would be published.
  const otherProfile = await host.bootstrapLocalProfile({
    keyHandle: 'keychain:other', unlockMaterial: account.unlockMaterial, ownerId: 'other-owner',
  })
  const verifyProfile = host.authorizeAccountModelText.bind(host)
  let remainingChecks = 0
  const raced = vi.spyOn(host, 'authorizeAccountModelText').mockImplementation((authority) => {
    if (remainingChecks > 0 && --remainingChecks === 0) return otherProfile.profileId
    return verifyProfile(authority)
  })
  operate.mockImplementationOnce(async () => { remainingChecks = 4; return { request: null } })
  try { await expect(channel.claim(signal)).rejects.toMatchObject({ code: 'stale' }) }
  finally { raced.mockRestore() }
  await expect(channel.claim(signal)).resolves.toMatchObject({ request: { ticket } })
  const orphan = randomUUID()
  await channel.bindExecution({ ...bind, receipt: orphan }, signal)
  await channel.claimExecution(orphan, signal)
  await workers.dispose(profileId)
  await expect(channel.finishExecution(orphan, tool.ticket, toolResult, signal)).rejects.toMatchObject({ code: 'stale' })
  expect(operate.mock.calls.filter(([command]) => command.operation === 'execution-finish')).toHaveLength(1)
  await expect(channel.finish(ticket, { state: 'replied', answer }, signal)).rejects.toMatchObject({ code: 'stale' })
  expect(operate.mock.calls.filter(([command]) => command.operation === 'finish')).toHaveLength(3)
  expect(() => capturePrivateTwin(profileId)).toThrow(expect.objectContaining({ code: 'unavailable' }))

  const existingChannel = client.openPrivateTwinChannel({ ...account, profileId })
  delete serverOptions.privateTwinWorkerReceiver
  await expect(existingChannel.claim(signal)).rejects.toMatchObject({ code: 'upgrade_required' })
  const olderHost = await connect()
  onTestFinished(() => { olderHost.close() })
  expect(() => olderHost.openPrivateTwinChannel({ ...account, profileId }))
    .toThrow(expect.objectContaining({ code: 'upgrade_required' }))
})

it('drops a private twin transfer when its Profile changes or the result digest disagrees', async () => {
  const signal = new AbortController().signal
  const transfer = new PrivateTwinTransfer(signal)
  const ticket = Buffer.alloc(32, 41).toString('base64url')
  const receipt = Buffer.alloc(32, 42).toString('base64url')
  const originalProfile = randomUUID(), nextProfile = randomUUID()
  const request = { operation: 'send' as const, ticket, botId: 'bot', sessionId: 'active-part', rootCallId: 'call',
    callId: 'call', sourceMessageId: 'human', content: 'one question' }
  let profile = originalProfile
  const operate = vi.fn(async (command: PrivateTwinWorkerCommand): Promise<PrivateTwinWorkerReply> => {
    if (command.operation === 'claim') return { request }
    if (command.operation === 'check') return { current: true }
    return { completed: true }
  })
  const authority = { key: 'account', signal, authorize: () => profile, capture: () => ({ assertCurrent() {}, operate }) }
  await expect(transfer.execute({ operation: 'claim' }, authority)).resolves.toMatchObject({ profile_id: originalProfile })
  profile = nextProfile
  await expect(transfer.execute({ operation: 'read', ticket, offset: 0 }, authority)).rejects.toMatchObject({ code: 'stale' })
  expect(operate).toHaveBeenCalledTimes(1)
  await expect(transfer.execute({ operation: 'claim' }, authority)).resolves.toMatchObject({ profile_id: nextProfile })
  const result = Buffer.from(JSON.stringify({ state: 'accepted', receipt }))
  await expect(transfer.execute({ operation: 'finish', ticket, offset: 0, bytes: result.toString('base64url'),
    total_bytes: result.length, digest: '0'.repeat(64) }, authority)).rejects.toMatchObject({ code: 'stale' })
  await expect(transfer.execute({ operation: 'check', ticket }, authority)).rejects.toMatchObject({ code: 'stale' })
  expect(operate.mock.calls.map(([command]) => command.operation)).toEqual(['claim', 'claim', 'check'])
})


it('refuses a Profile worker with no private-twin operation', async () => {
  const workers = new ProfileWorkerSupervisor(async () => ({
    closeNotifications() {}, abort() {}, done: Promise.resolve(),
  }))
  onTestFinished(() => workers.disposeAll())
  const profileId = randomUUID()
  await workers.ensure({ profileId, profileRoot: tmpdir(), credentialHandle: 'fixture', pluginRoots: [] })
  expect(() => workers.privateTwinWorkerReceiver(profileId)).toThrow(expect.objectContaining({ code: 'upgrade_required' }))
})
