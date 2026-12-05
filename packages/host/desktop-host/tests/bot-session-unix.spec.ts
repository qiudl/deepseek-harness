/** REQ-20261031-0006: actual signed Unix transport, Account grant and supervised worker. */
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { parseHostBotSessionTarget } from '@deepseek-ai/dsh-host-control-protocol'
import { DesktopHost } from '../src/desktop-host.ts'
import { ProfileRegistry } from '../src/profile-registry.ts'
import { acquireSingleHostLock } from '../src/single-instance.ts'
import { ProfileWorkerSupervisor } from '../src/worker-supervisor.ts'
import { rootWorkerOperations } from '../src/root-worker-operations.ts'
import { UnixHostClient, UnixHostServer, type UnixHostServerOptions } from '../src/unix-transport.ts'
import { registryFileFixture } from './registry-file-fixture.ts'

async function openBotSessionSocket() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-session-uds-'))
  const uid = process.getuid!(), clock = { now: () => 1000 }
  const ownership = await acquireSingleHostLock({ root, pid: process.pid, uid, processNonce: 'A'.repeat(43) })
  onTestFinished(async () => {
    try { await ownership.release() } finally { rmSync(root, { recursive: true, force: true }) }
  })
  const registry = new ProfileRegistry({ root: join(root, 'registry'), deviceIndexKey: Buffer.alloc(32, 7), clock, ...registryFileFixture() })
  const account = { authorityEnvironmentId: randomUUID(), accountBindingHandle: 'binding:session', authorityBindingVersion: 1,
    issuer: 'https://accounts.example.test', subject: randomUUID(), keyHandle: 'keychain:session',
    unlockMaterial: Buffer.alloc(32, 9).toString('base64url'), accountAccessToken: 'fixture-token' }
  const target = parseHostBotSessionTarget({ bot_id: 'bot_1', session_id: 'session_1' })
  const read = vi.fn(async (botId: string, sessionId: string) =>
    botId === target.bot_id && sessionId === target.session_id ? target : null)
  const workers = new ProfileWorkerSupervisor(async () => ({ resolveBotSessionIdentity: read,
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
  const resolveBot = vi.fn(async () => ({ bot_id: target.bot_id, actor_ref: 'deepseek-bot:' + target.bot_id,
    display_name: 'Fixture Bot' }))
  const configuration: Omit<UnixHostServerOptions, 'botSessionIdentityReceiver'> & {
    botSessionIdentityReceiver?: NonNullable<UnixHostServerOptions['botSessionIdentityReceiver']>
  } = { socketPath, ownership, expectedUid: uid, attestPeer,
    allowedDesktopExecutableDigests: new Set([identity.executableSignatureDigest]), identity, host,
    profilePersistenceGeneration: () => 1, now: clock.now, resolveBotIdentity: resolveBot, ...rootWorkerOperations(workers) }
  const server = new UnixHostServer(configuration)
  onTestFinished(() => server.close())
  await server.start()
  const connect = async () => {
    const client = await UnixHostClient.connect({ socketPath, expectedUid: uid, attestPeer,
      trustedInstallationId: identity.installationId, trustedInstallationPublicKey: publicKey,
      trustedExecutableSignatureDigest: identity.executableSignatureDigest, now: clock.now })
    onTestFinished(() => { client.close() })
    return client
  }
  return { connect, account, configuration, read, resolveBot, target, workers }
}

// Windows exercises its named-pipe carrier in windows-startup.spec.ts.
it.skipIf(process.platform === 'win32')('observes the original association over a signed Unix socket and rejects a replaced original worker', async () => {
  const { connect, account, read, target, workers } = await openBotSessionSocket()
  const client = await connect()
  const input = { ...account, botId: target.bot_id, sessionId: target.session_id }
  await expect(client.resolveBotSessionIdentity(input)).rejects.toMatchObject({ code: 'unauthorized' })
  expect(read).not.toHaveBeenCalled()
  const { profileId } = await client.ensureAccountProfile(account)
  expect(await client.resolveBotSessionIdentity(input)).toEqual({ ...target, host_profile_id: profileId })
  expect(await client.resolveBotSessionIdentity({ ...input, sessionId: 'missing' })).toBeNull()
  await expect(client.resolveBotSessionIdentity({ ...input, subject: randomUUID() })).rejects.toThrow()
  read.mockImplementationOnce(async () => { await workers.dispose(profileId); return target })
  await expect(client.resolveBotSessionIdentity(input)).rejects.toMatchObject({ code: 'stale' })
  await client.ensureAccountProfile(account)
  await expect(client.resolveBotSessionIdentity(input)).resolves.toEqual({ ...target, host_profile_id: profileId })
})

it.skipIf(process.platform === 'win32')('rejects a previously negotiated Bot session query while the Host receiver is absent', async () => {
  const { connect, account, configuration, read, resolveBot, target, workers } = await openBotSessionSocket()
  const client = await connect()
  const { profileId } = await client.ensureAccountProfile(account)
  const input = { ...account, botId: target.bot_id, sessionId: target.session_id }
  const expected = { ...target, host_profile_id: profileId }
  expect(client.inspection.capabilities).toContain('profile.bot_session_identity')
  await expect(client.resolveBotSessionIdentity(input)).resolves.toEqual(expected)
  read.mockClear()

  delete configuration.botSessionIdentityReceiver
  await expect(client.resolveBotSessionIdentity(input)).rejects.toMatchObject({ code: 'upgrade_required' })
  const newClient = await connect()
  expect(newClient.inspection.capabilities).not.toContain('profile.bot_session_identity')
  await newClient.ensureAccountProfile(account)
  await expect(newClient.resolveBotSessionIdentity(input)).rejects.toMatchObject({ code: 'upgrade_required' })
  expect(read).not.toHaveBeenCalled()
  expect(resolveBot).not.toHaveBeenCalled()
  await expect(newClient.resolveBotIdentity(input)).resolves.toMatchObject({ bot_id: target.bot_id })

  configuration.botSessionIdentityReceiver = workers.botSessionIdentityReceiver.bind(workers)
  await expect(client.resolveBotSessionIdentity(input)).resolves.toEqual(expected)
  expect(read).toHaveBeenCalledTimes(1)
})

it.skipIf(process.platform === 'win32')('refuses an in-flight Bot session result after another Account connection rotates the binding', async () => {
  const { connect, account, read, target } = await openBotSessionSocket()
  const [client, second] = await Promise.all([connect(), connect()])
  const { profileId } = await client.ensureAccountProfile(account)
  const input = { ...account, botId: target.bot_id, sessionId: target.session_id }
  const expected = { ...target, host_profile_id: profileId }
  await expect(client.resolveBotSessionIdentity(input)).resolves.toEqual(expected)

  const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  onTestFinished(() => { release.resolve(undefined) })
  read.mockImplementationOnce(async () => {
    entered.resolve(undefined)
    await release.promise
    return target
  })
  const pending = client.resolveBotSessionIdentity(input)
  const denied = expect(pending).rejects.toMatchObject({ code: 'unauthorized' })
  await Promise.race([entered.promise, pending.then(() => { throw Error('query completed before the Worker barrier') })])
  const current = { ...account, authorityBindingVersion: account.authorityBindingVersion + 1 }
  await expect(second.ensureAccountProfile(current)).resolves.toMatchObject({ profileId })
  release.resolve(undefined)
  await denied

  read.mockClear()
  await expect(client.resolveBotSessionIdentity(input)).rejects.toMatchObject({ code: 'unauthorized' })
  expect(read).not.toHaveBeenCalled()
  await expect(second.resolveBotSessionIdentity({ ...input, authorityBindingVersion: current.authorityBindingVersion }))
    .resolves.toEqual(expected)
  expect(read).toHaveBeenCalledTimes(1)
})
