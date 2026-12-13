import { parseHostBotSessionTarget } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostNativeRoomPreparationTarget } from '@deepseek-ai/dsh-host-control-protocol'
import * as appBoot from '@deepseek-ai/dsh-app-boot'
import * as pluginExecutors from '../src/profile-plugin-executor.ts'
import * as pluginCommands from '../src/plugin-command.ts'
import * as pluginScripts from '../src/plugin-script-preflight.ts'
import * as pluginRuntime from '../src/plugin-runtime-ack.ts'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BundledPluginCatalog } from '../src/bundled-plugins.ts'
import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { parseHostCollaborationRegistrationChallenge, parseHostCollaborationSourceTarget, parseHostSourceAuthorityChallenge,
  parseHostCollaborationDeliveryCapsule } from '@deepseek-ai/dsh-host-control-protocol'
import type { ProfileWorkerFactory } from '../src/types.ts'
import type { WindowsHostRegistrationFileBindings } from '../src/windows-host-registration.ts'
import {
  readDshAppVersion,
  startWindowsDesktopHostApplication,
  startWindowsDesktopHostApplicationFromPrivateFiles,
  type StartWindowsDesktopHostApplicationDependencies,
} from '../src/windows-startup.ts'
import { WindowsHostTransport, type StartWindowsHostTransportOptions } from '../src/windows-host-transport.ts'
import { WindowsHostCarrier } from '../src/windows-host-carrier.ts'
import { acquireWindowsSingleHostLock } from '../src/windows-single-instance.ts'
import { UnixHostClient } from '../src/unix-transport.ts'
import * as hostControl from '../src/unix-transport.ts'
import { expectSlarkStartupAdmission } from './slark-startup-admission.ts'

// The Windows paths in this fixture are virtual on every platform; diagnostics use the same mapped boundary.
vi.mock('../src/host-diagnostics.ts', async (load) => {
  const actual = await load<typeof import('../src/host-diagnostics.ts')>()
  return { ...actual, createHostDiagnostics(options: Parameters<typeof actual.createHostDiagnostics>[0]) {
    const logs = new Map<string, Buffer>()
    return actual.createHostDiagnostics({ ...options, fileOperations: {
      ensureDirectory() {},
      append(path, bytes) { logs.set(path, Buffer.concat([logs.get(path) ?? Buffer.alloc(0), bytes])) },
      length(path) { return logs.get(path)?.length },
      replace(source, target) { const bytes = logs.get(source); if (bytes) logs.set(target, bytes); logs.delete(source) },
    } })
  } }
})

vi.mock('node:fs', async (load) => {
  const actual = await load<typeof import('node:fs')>()
  return { ...actual, existsSync: vi.fn(actual.existsSync) }
})

const root = String.raw`C:\Users\alice\AppData\Local\Slark\DSH`
const userSid = 'S-1-5-21-1000-2000-3000-1001'
const unlockMaterial = Buffer.alloc(32, 9).toString('base64url')
const issuer = 'https://accounts.dsh.colorbuyai.com'
const accountId = '30000000-0000-4000-8000-000000000003'

afterEach(() => { vi.restoreAllMocks() })

function accountToken(key: KeyObject, now: number): string {
  const issuedAt = Math.floor(now / 1_000)
  const header = Buffer.from(JSON.stringify({
    alg: 'ES256', kid: 'identity-2026-09', typ: 'dsh-access+jwt',
  })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({
    ag: 3, aud: 'dsh-host', exp: issuedAt + 600, iat: issuedAt, iss: issuer,
    jti: '50000000-0000-4000-8000-000000000005', kg: 7, nbf: issuedAt,
    sg: 5, sid: '40000000-0000-4000-8000-000000000004', sub: accountId,
    typ: 'dsh-access+jwt',
  })).toString('base64url')
  const input = `${header}.${payload}`
  return `${input}.${sign('sha256', Buffer.from(input, 'ascii'), {
    key, dsaEncoding: 'ieee-p1363',
  }).toString('base64url')}`
}

function fixture() {
  const installationKeys = generateKeyPairSync('ed25519')
  const accountKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const accountAccessKeyring = JSON.stringify({
    version: 2,
    issuer,
    keys: [{ kid: 'identity-2026-09', publicJwk: accountKeys.publicKey.export({ format: 'jwk' }) }],
  })
  const installationPublicKey = installationKeys.publicKey
    .export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url')
  const files = new Map<string, Buffer>()
  const pathEvidence = (kind: 'directory' | 'file') => ({
    kind,
    reparsePoint: false,
    linkCount: 1,
    ownerSid: userSid,
    daclProtected: true,
    access: [
      { sid: userSid, type: 'allow' as const, mask: 0x1F01FF, inherited: false, objectInherit: true, containerInherit: true },
      { sid: 'S-1-5-18', type: 'allow' as const, mask: 0x1F01FF, inherited: false, objectInherit: true, containerInherit: true },
      { sid: 'S-1-5-32-544', type: 'allow' as const, mask: 0x1F01FF, inherited: false, objectInherit: true, containerInherit: true },
    ],
  })
  const createPrivateFile = vi.fn<NonNullable<WindowsHostRegistrationFileBindings['createPrivateFile']>>((path, contents) => {
    if (files.has(path)) return { state: 'exists', evidence: pathEvidence('file') }
    files.set(path, Buffer.from(contents))
    return { state: 'created', evidence: pathEvidence('file') }
  })
  const readPrivateFile = vi.fn<WindowsHostRegistrationFileBindings['readPrivateFile']>((path) => {
    const contents = files.get(path)
    return contents === undefined ? undefined : { contents, evidence: pathEvidence('file') }
  })
  const replacePrivateFile = vi.fn<WindowsHostRegistrationFileBindings['replacePrivateFile']>((path, contents) => {
    files.set(path, Buffer.from(contents)); return pathEvidence('file')
  })
  const bindings: WindowsHostRegistrationFileBindings = {
    inspectExistingDirectory: vi.fn(() => pathEvidence('directory')),
    ensurePrivateDirectory: vi.fn(() => pathEvidence('directory')),
    createPrivateFile,
    readPrivateFile,
    replacePrivateFile,
    removePrivateFile: (path, expected, _sid, guard) => {
      if (!files.get(path)?.equals(expected)) throw Error('revision_conflict')
      guard(); files.delete(path)
    },
    acquirePrivateFileLease: vi.fn(() => ({
      evidence: pathEvidence('file'), initialize: vi.fn(), release: vi.fn(),
    })),
  }
  const dispose = vi.fn(async () => { await transportOptions?.quiesceOwnedResources() })
  const createProfileWorker = vi.fn<ProfileWorkerFactory>(async () => ({
    closeNotifications: vi.fn(), abort: vi.fn(), done: Promise.resolve(),
    viewOrigin: 'http://127.0.0.1:49152', generation: 1,
    bootstrapCookie: { name: 'dsh-auth-test', value: 'v1.test.test' },
  }))
  const createProfileWorkerFactory =
    vi.fn<NonNullable<StartWindowsDesktopHostApplicationDependencies['createProfileWorkerFactory']>>(() => createProfileWorker)
  let transportOptions: StartWindowsHostTransportOptions | undefined
  const startTransport = vi.fn<NonNullable<StartWindowsDesktopHostApplicationDependencies['startTransport']>>(async (
    options,
    transportDependencies = {},
  ) => {
    if (transportDependencies.loadCancellation === undefined
      || transportDependencies.loadCurrentUserSid === undefined
      || transportDependencies.loadRegistrationFileBindings === undefined) throw new Error('missing test authority')
    await transportDependencies.loadCancellation()
    const resolveCurrentUserSid = await transportDependencies.loadCurrentUserSid()
    const sharedBindings = await transportDependencies.loadRegistrationFileBindings()
    const resolvedUserSid = resolveCurrentUserSid()
    const ownership = acquireWindowsSingleHostLock({
      root: options.registrationRoot,
      userSid: resolvedUserSid,
      pid: process.pid,
      processNonce: options.processNonce,
      bindings: sharedBindings,
    })
    await options.initializeOwnedResources({ userSid: resolvedUserSid, bindings: sharedBindings })
    transportOptions = options
    const carrier = new WindowsHostCarrier({
      state: 'ready',
      waitUntilReady: async () => undefined,
      stop: async () => ({ state: 'stopped', cancelAttempts: 0, sessionCleanup: 'closed' }),
    }, options.processFallback, undefined)
    return new WindowsHostTransport(carrier, ownership, dispose, options.processFallback)
  })
  const loadCurrentUserSid = vi.fn(async () => () => userSid)
  const loadRegistrationFileBindings = vi.fn(async () => bindings)
  const loadWorkerIoCancellation = vi.fn(async () => ({
    openCurrentThreadHandle: vi.fn(() => 1n),
    abandonUnhandedThreadHandle: vi.fn(),
    cancel: vi.fn(() => 'cancelled' as const),
    close: vi.fn(),
  }))
  const attestListener = vi.fn(async () => undefined)
  const loadProfileListenerAttestor = vi.fn(async () => attestListener)
  const dependencies = {
    loadCurrentUserSid,
    loadRegistrationFileBindings,
    loadProfileListenerAttestor,
    loadWorkerIoCancellation,
    createProfileWorkerFactory,
    startTransport,
    readDshRuntimeVersion: () => '0.2.1-alpha.2',
  } satisfies StartWindowsDesktopHostApplicationDependencies
  const deadline = (signal: AbortSignal) => new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => { resolve() }, { once: true })
  })
  const options = {
    platform: 'win32',
    arch: 'x64',
    root,
    registrationRoot: `${root}\\host`,
    nodeExecutablePath: String.raw`C:\Program Files\Slark\resources\dsh-runtime\node.exe`,
    dshEntrypointPath: String.raw`C:\Program Files\Slark\resources\dsh-runtime\dsh.js`,
    workerEntry: new URL('file:///C:/Program%20Files/Slark/resources/dsh-runtime/windows-host-pipe-worker-entry.js'),
    deviceIndexKey: Buffer.alloc(32, 3),
    accountAccessKeyring,
    accountKeyringSha256: createHash('sha256').update(accountAccessKeyring).digest('hex'),
    installationPrivateKey: installationKeys.privateKey.export({ format: 'pem', type: 'pkcs8' }),
    installationPublicKey,
    installationId: '018f0f4c-87f8-7e2d-a2f8-7b93d34e3125',
    endpointRegistrationId: '018f0f4c-87f8-7e2d-a2f8-7b93d34e3126',
    hostInstanceId: '11111111-1111-4111-8111-111111111111',
    processNonce: 'ABEiM0RVZneImaq7zN3u_wARIjNEVWZ3iJmqu8zd7v8',
    executableSignatureDigest: '1'.repeat(64),
    runtimeGeneration: 1,
    schemaGeneration: 1,
    allowedPublisherThumbprints: new Set(['B'.repeat(64)]),
    allowedDesktopExecutableDigests: new Set(['2'.repeat(64)]),
    nativeModule: {
      path: String.raw`C:\Program Files\Slark\resources\dsh-runtime\native\win32-x64\koffi.node`,
      sha256: '3'.repeat(64),
    },
    maximumRegistryBytes: 64 * 1024,
    maximumManagedFileBytes: 64 * 1024,
    maximumJournalBytes: 1024 * 1024,
    profileReadyTimeoutMs: 30_000,
    profileAbortTimeoutMs: 5_000,
    workerGeneration: 1,
    maxCancelAttempts: 4,
    waitForCancelRetry: vi.fn(async () => undefined),
    startupDeadline: deadline,
    exitWithoutHandleDeadline: deadline,
    sessionCleanupDeadline: deadline,
    processFallback: vi.fn(async () => undefined),
  }
  return {
    options, dependencies, files, createProfileWorker, createProfileWorkerFactory,
    startTransport, loadCurrentUserSid, loadRegistrationFileBindings,
    loadProfileListenerAttestor, loadWorkerIoCancellation, attestListener, dispose, readPrivateFile,
    accountAccessKeyring,
    accountPrivateKey: accountKeys.privateKey,
    installationKeyObject: installationKeys.privateKey,
    installationPrivateKey: installationKeys.privateKey.export({ format: 'pem', type: 'pkcs8' }),
    transportOptions: () => transportOptions,
  }
}

describe('Windows Desktop Host startup', () => {
  it('carries an explicit task policy from the raw Windows envelope into the actual worker factory and current Main authority', async () => {
    const state = fixture(), keys = generateKeyPairSync('ed25519'), Original = hostControl.HostControlAuthority
    let captured: ConstructorParameters<typeof Original>[0] | undefined
    vi.spyOn(hostControl, 'HostControlAuthority').mockImplementation(class extends Original {
      constructor(options: ConstructorParameters<typeof Original>[0]) { super(options); captured = options }
    })
    const policy = { audience: 'urn:slark:task-coordination:v1', environmentKey: 'staging', keyring: {
      version: 1, environmentId: randomUUID(), issuer, keys: [{ kid: 'dsh-assertion-task-test',
        publicKeyPem: keys.publicKey.export({ format: 'pem', type: 'spki' }), validFrom: 1, validUntil: 2_000_000_000_000 }],
    } }
    const app = await startWindowsDesktopHostApplication({ ...state.options,
      taskCoordinationEnvironmentsJson: JSON.stringify([policy]),
    }, undefined, state.dependencies)
    onTestFinished(async () => { await app.close() })
    expect(state.dependencies.createProfileWorkerFactory).toHaveBeenCalledWith(expect.objectContaining({
      taskCoordinationEnvironments: [policy],
    }))
    expect(captured?.taskCoordinationEnvironments).toEqual([policy])
    expect(typeof captured?.taskCoordinationReceiver).toBe('function')
  })
  it.skipIf(process.platform === 'win32')('passes the verified runtime entry artifacts to the Windows worker and Host composition', async () => {
    const state = fixture()
    const artifacts = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'dsh-windows-runtime-entry-')))
    const cleanup: { closeHost?: () => Promise<void> } = {}
    onTestFinished(async () => {
      try { await cleanup.closeHost?.() } finally { fs.rmSync(artifacts, { recursive: true, force: true }) }
    })
    const entry = { path: join(artifacts, 'project-operation-native-entry.js'), bytes: 'export const entry = true\n' }
    const journal = { path: join(artifacts, 'project-operation-journal.js'), bytes: 'export const journal = true\n' }
    const artifactPins = [entry, journal].map(({ path, bytes }) => ({ path, sha256: createHash('sha256').update(bytes).digest('hex') }))
    const runtimeEntryOrigins = {
      schemaVersion: 1, implementationDigest: artifactPins[0]!.sha256,
      compositionDigest: artifactPins[1]!.sha256, artifactPins,
    }
    const keys = generateKeyPairSync('ed25519')
    const keyring = { version: 1, environmentId: randomUUID(), issuer, keys: [{
      kid: 'dsh-assertion-runtime-entry-test', publicKeyPem: keys.publicKey.export({ format: 'pem', type: 'spki' }),
      validFrom: 1, validUntil: 2_000_000_000_000,
    }] }
    const options = { ...state.options, runtimeEntryOriginsJson: JSON.stringify(runtimeEntryOrigins),
      botGroupPublicKeyringsJson: JSON.stringify([keyring]) }

    fs.writeFileSync(entry.path, 'unexpected local artifact', { mode: 0o600 })
    fs.writeFileSync(journal.path, journal.bytes, { mode: 0o600 })
    await expect(startWindowsDesktopHostApplication(options, undefined, state.dependencies))
      .rejects.toThrow('runtime_entry_publication_unavailable')
    expect(state.createProfileWorkerFactory).not.toHaveBeenCalled()
    expect(state.dependencies.startTransport).not.toHaveBeenCalled()

    const Original = hostControl.HostControlAuthority
    let captured: ConstructorParameters<typeof Original>[0] | undefined
    vi.spyOn(hostControl, 'HostControlAuthority').mockImplementation(class extends Original {
      constructor(options: ConstructorParameters<typeof Original>[0]) { super(options); captured = options }
    })
    fs.writeFileSync(entry.path, entry.bytes)
    const app = await startWindowsDesktopHostApplication(options, undefined, state.dependencies)
    cleanup.closeHost = () => app.close()
    expect(state.createProfileWorkerFactory).toHaveBeenCalledWith(expect.objectContaining({
      runtimeEntryOrigins, operationOriginKeyrings: [keyring],
    }))
    expect(captured?.runtimeEntryOrigins).toEqual(runtimeEntryOrigins)
    expect(captured?.runtimeEntryKeyrings).toEqual([keyring])
    expect(typeof captured?.runtimeEntryReceiver).toBe('function')
    const local = await app.host.bootstrapLocalProfile({ keyHandle: 'windows-credential:local', unlockMaterial, ownerId: 'desktop-owner' })
    expect(captured?.runtimeEntryProfileRoot?.(local.profileId)).toBe(`${root}\\profiles\\${local.profileId}`)
  })
  it('wires the private twin worker option and Host receiver only when the Windows pilot is enabled', async () => {
    for (const enabled of [true, false]) {
      const state = fixture(), Original = hostControl.HostControlAuthority
      let captured: ConstructorParameters<typeof Original>[0] | undefined
      const spy = vi.spyOn(hostControl, 'HostControlAuthority').mockImplementation(class extends Original {
        constructor(options: ConstructorParameters<typeof Original>[0]) { super(options); captured = options }
      })
      const app = await startWindowsDesktopHostApplication({
        ...state.options, ...(enabled ? { enablePrivateTwin: true } : {}),
      }, undefined, state.dependencies)
      onTestFinished(async () => { await app.close() })
      // The worker only mints a twin token when the factory option and the Account spec agree.
      const makeWorker = vi.mocked(state.dependencies.createProfileWorkerFactory)
      expect(makeWorker).toHaveBeenCalledOnce()
      const workerOptions = makeWorker.mock.lastCall?.[0]
      if (enabled) expect(workerOptions).toHaveProperty('enablePrivateTwin', true)
      else expect(workerOptions).not.toHaveProperty('enablePrivateTwin')
      // HostControlAuthority advertises profile.private_twin exactly when this receiver exists.
      if (enabled) expect(typeof captured?.privateTwinWorkerReceiver).toBe('function')
      else expect(captured?.privateTwinWorkerReceiver).toBeUndefined()
      spy.mockRestore()
    }
  })
  it('rejects ambiguous, cross-purpose, unknown or private task policy before starting a Windows transport or worker', async () => {
    for (const input of [
      { taskCoordinationEnvironmentsJson: '[]', taskCoordinationEnvironments: [] },
      { taskCoordinationEnvironmentsJson: '{}' },
      { taskCoordinationEnvironmentsJson: JSON.stringify([{ audience: 'urn:slark:project-memory:v1',
        environmentKey: 'staging', keyring: {} }]) },
      { taskCoordinationEnvironmentsJson: JSON.stringify([{ audience: 'urn:slark:task-coordination:v1',
        environmentKey: 'staging', keyring: {}, privateKeyPem: 'forbidden' }]) },
    ]) {
      const state = fixture()
      await expect(startWindowsDesktopHostApplication({ ...state.options, ...input }, undefined, state.dependencies)).rejects.toThrow()
      expect(state.startTransport).not.toHaveBeenCalled()
      expect(state.dependencies.createProfileWorkerFactory).not.toHaveBeenCalled()
    }
  })

  it('projects only explicit public memory policy JSON into the actual worker factory', async () => {
    const state = fixture(), keys = generateKeyPairSync('ed25519')
    const policy = { audience: 'urn:slark:project-memory:v1', environmentKey: 'staging', keyring: {
      version: 1, environmentId: randomUUID(), issuer, keys: [{ kid: 'dsh-assertion-memory-test',
        publicKeyPem: keys.publicKey.export({ format: 'pem', type: 'spki' }), validFrom: 1, validUntil: 2_000_000_000_000 }],
    } }
    const app = await startWindowsDesktopHostApplication({ ...state.options,
      projectOperationMemoryEnvironmentsJson: JSON.stringify([policy]),
    }, undefined, state.dependencies)
    onTestFinished(async () => { await app.close() })
    expect(state.dependencies.createProfileWorkerFactory).toHaveBeenCalledWith(expect.objectContaining({
      projectOperationMemoryEnvironments: [policy],
    }))
  })

  it('rejects ambiguous, unknown or private memory policy carrier inputs before starting transport', async () => {
    for (const input of [
      { projectOperationMemoryEnvironmentsJson: '[]', projectOperationMemoryEnvironments: [] },
      { projectOperationMemoryEnvironmentsJson: '{}' },
      { projectOperationMemoryEnvironmentsJson: JSON.stringify([{ audience: 'urn:slark:project-memory:v1',
        environmentKey: 'staging', keyring: {}, privateKeyPem: 'forbidden' }]) },
    ]) {
      const state = fixture()
      await expect(startWindowsDesktopHostApplication({ ...state.options, ...input }, undefined, state.dependencies))
        .rejects.toThrow()
      expect(state.startTransport).not.toHaveBeenCalled()
      expect(state.dependencies.createProfileWorkerFactory).not.toHaveBeenCalled()
    }
  })

  it('passes the explicitly pinned Bot Group environments to the Profile worker factory', async () => {
    const state = fixture(), keys = generateKeyPairSync('ed25519')
    const key = { kid: 'dsh-assertion-bot-group-test', publicKeyPem: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
      validFrom: 1, validUntil: 2_000_000_000_000 }
    const keyrings = [randomUUID(), randomUUID()].map(environmentId => ({ version: 1, environmentId, issuer, keys: [key] }))
    const app = await startWindowsDesktopHostApplication({ ...state.options,
      botGroupPublicKeyringsJson: JSON.stringify(keyrings),
    }, undefined, state.dependencies)
    onTestFinished(async () => { await app.close() })
    expect(state.createProfileWorkerFactory).toHaveBeenCalledOnce()
    expect(state.createProfileWorkerFactory).toHaveBeenCalledWith(expect.objectContaining({ operationOriginKeyrings: keyrings }))
  })

  it('rejects unusable Bot Group envelopes before opening a Profile worker or transport', async () => {
    const keys = generateKeyPairSync('ed25519')
    const keyring = { version: 1 as const, environmentId: randomUUID(), issuer, keys: [{ kid: 'dsh-assertion-bot-group-test',
      publicKeyPem: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString(), validFrom: 1, validUntil: 2_000_000_000_000 }],
    }
    for (const input of [
      { botGroupPublicKeyringsJson: '[]', operationOriginKeyrings: [keyring] },
      { botGroupPublicKeyringsJson: ' '.repeat(32_769) },
      { botGroupPublicKeyringsJson: '{}' },
      { botGroupPublicKeyringsJson: JSON.stringify(Array.from({ length: 5 }, () => ({ ...keyring, environmentId: randomUUID() }))) },
      { botGroupPublicKeyringsJson: JSON.stringify([keyring, keyring]) },
    ]) {
      const state = fixture()
      await expect(startWindowsDesktopHostApplication({ ...state.options, ...input }, undefined, state.dependencies))
        .rejects.toMatchObject({ code: 'invalid_input' })
      expect(state.startTransport).not.toHaveBeenCalled()
      expect(state.createProfileWorkerFactory).not.toHaveBeenCalled()
    }
  })

  it('composes twin receipt storage only for a registry-resolved Profile and a fixed native private path', async () => {
    const Original = hostControl.HostControlAuthority
    let captured: ConstructorParameters<typeof Original>[0] | undefined
    const observed = vi.spyOn(hostControl, 'HostControlAuthority').mockImplementation(class extends Original {
      constructor(options: ConstructorParameters<typeof Original>[0]) { super(options); captured = options }
    })
    onTestFinished(() => { observed.mockRestore() })
    const state = fixture()
    const app = await startWindowsDesktopHostApplication(state.options, undefined, state.dependencies)
    onTestFinished(async () => { await app.close() })
    const local = await app.host.bootstrapLocalProfile({ keyHandle: 'windows-credential:twin',
      unlockMaterial, ownerId: 'local-connection' })
    if (!captured?.createTwinBindingReceiptStore) throw Error('missing twin receipt composition')
    expect(() => captured!.createTwinBindingReceiptStore!(randomUUID())).toThrow('stale')
    expect(captured.createTwinBindingReceiptStore(local.profileId)).toBeDefined()
  })

  it('wires Slark federation verification through Windows startup', async () => {
    const state = fixture(), now = 1_780_000_000_000
    const application = await startWindowsDesktopHostApplication(state.options, { now: () => now }, state.dependencies)
    onTestFinished(async () => { await application.close() })
    await expectSlarkStartupAdmission(application.host, {
      key: state.accountPrivateKey, kid: 'identity-2026-09', issuer, subject: accountId,
      deviceId: state.options.installationId, now,
    })
  })

  it('wires Account-authorized collaboration readers and refuses an uncertified worker delivery commit', async () => {
    const state = fixture(), now = 1_780_000_000_000
    const target = parseHostCollaborationSourceTarget({ workspace_id: randomUUID(), session_id: 'original',
      source_message_id: 'message', source_revision: '1' })
    const descriptor = { ...target, snapshot_digest: 'a'.repeat(64) }
    const snapshot = { descriptor, snapshot_json: JSON.stringify({ ...target,
      original_message: '@Guide · Project repair', active_mentions: [], model_snapshot: { provider: 'deepseek', model: 'chat' },
      host_journal_commit: { journal_id: 'journal', commit_version: '1', content_digest: 'b'.repeat(64) },
    }) }
    const inspect = vi.fn(async () => descriptor), read = vi.fn(async () => snapshot)
    const receive = vi.fn(async () => null), analysis = vi.fn(async () => null)
    const nativePhase = vi.fn(async () => ({ state: 'bot_unavailable' as const }))
    const sessionRead = vi.fn(async (botId: string, sessionId: string) =>
      parseHostBotSessionTarget({ bot_id: botId, session_id: sessionId }))
    state.createProfileWorker.mockImplementation(async () => ({
      closeNotifications: vi.fn(), abort: vi.fn(), done: Promise.resolve(),
      viewOrigin: 'http://127.0.0.1:49152', generation: 1,
      bootstrapCookie: { name: 'dsh-auth-test', value: 'v1.test.test' },
      inspectWorkspaceModelSelection: async value => ({ ...value, provider: 'deepseek', model: 'chat' }),
      inspectCollaborationSource: inspect, readCollaborationSourceSnapshot: read, receiveCollaborationDelivery: receive,
      collaborationAnalysis: analysis, prepareNativeRoomPhase: nativePhase, resolveBotSessionIdentity: sessionRead,
    }))
    const application = await startWindowsDesktopHostApplication(state.options, { now: () => now }, state.dependencies)
    onTestFinished(async () => { await application.close() })
    const lifetime = new AbortController(), session = state.transportOptions()?.openSession(randomUUID(), lifetime.signal)
    if (!session) throw Error('missing collaboration control session')
    onTestFinished(async () => { lifetime.abort(); await session.close() })
    const client = await UnixHostClient.connectAuthenticatedTransport({
      trustedInstallationId: state.options.installationId, trustedInstallationPublicKey: state.options.installationPublicKey,
      trustedExecutableSignatureDigest: state.options.executableSignatureDigest, now: () => now,
    }, { call: async (frame, signal) => session.handleRequest(frame, signal ?? lifetime.signal),
      isConnected: () => !lifetime.signal.aborted, close: () => { lifetime.abort() } })
    onTestFinished(() => { client.close() })
    const account = { authorityEnvironmentId: randomUUID(), accountBindingHandle: 'binding:collaboration',
      authorityBindingVersion: 1, issuer, subject: accountId }
    const selection = { ...account, workspace_id: target.workspace_id, session_id: target.session_id }
    await expect(client.inspectWorkspaceModelSelection(selection)).rejects.toMatchObject({ code: 'unauthorized' })
    const ensured = await client.ensureAccountProfile({ ...account, accountAccessToken: accountToken(state.accountPrivateKey, now),
      keyHandle: 'windows-credential:account', unlockMaterial })
    expect(client.inspection.capabilities).toContain('profile.collaboration_registration')
    expect(client.inspection.capabilities).toContain('profile.native_room_preparation')
    const nativeTarget = parseHostNativeRoomPreparationTarget({ operation: 'prepare_source',
      challenge_nonce: 'A'.repeat(43), expires_at: now + 1000, binding_id: randomUUID(), binding_generation: '1',
      computer_id: 'fixture-computer', slark_audience: 'https://slark.example.test', expected_profile_id: ensured.profileId,
      bot_id: 'operator', room_id: 'room-1', workspace_id: target.workspace_id, member_set_digest: 'a'.repeat(64), expected_source: null })
    expect(await client.prepareNativeRoomPhase({ ...account, target: nativeTarget })).toEqual({ state: 'bot_unavailable' })
    expect(nativePhase).toHaveBeenCalledWith(nativeTarget, expect.any(AbortSignal))
    expect(await client.resolveBotSessionIdentity({ ...account, botId: 'bot_1', sessionId: 'session_1' }))
      .toEqual({ bot_id: 'bot_1', session_id: 'session_1', host_profile_id: ensured.profileId })
    expect(sessionRead).toHaveBeenCalledWith('bot_1', 'session_1', expect.any(AbortSignal))
    const registrationChallenge = parseHostCollaborationRegistrationChallenge({
      registration_request_id: randomUUID(), challenge_id: randomUUID(), challenge_nonce: 'A'.repeat(43),
      expires_at: now + 1_000, audience: 'https://slark.example.test', environment_id: account.authorityEnvironmentId,
      account_issuer: issuer, account_subject: accountId,
    })
    await expect(client.attestCollaborationRegistration({ ...account, challenge: registrationChallenge }))
      .resolves.toMatchObject({ challenge: registrationChallenge,
        installation_id: state.options.installationId, host_instance_id: state.options.hostInstanceId })
    await expect(client.attestCollaborationRegistration({
      ...account, authorityBindingVersion: 2, challenge: registrationChallenge,
    })).rejects.toMatchObject({ code: 'unauthorized' })
    await expect(client.inspectWorkspaceModelSelection(selection))
      .resolves.toEqual({ workspace_id: target.workspace_id, session_id: target.session_id, provider: 'deepseek', model: 'chat' })
    expect(await client.collaborationAnalysis({ ...account, command: { action: 'root_feedback', operation: { action: 'read' } } })).toEqual({ kind: 'root_feedback', record: null })
    expect(analysis).toHaveBeenCalledOnce()
    const challenge = parseHostSourceAuthorityChallenge({ request_id: randomUUID(), challenge_nonce: 'A'.repeat(43),
      expires_at: now + 1000, audience: 'https://slark.example.test', environment_id: account.authorityEnvironmentId,
      account_issuer: issuer, account_subject: accountId, ...target, snapshot_digest: descriptor.snapshot_digest, host_epoch: '1' })
    await expect(client.attestSourceAuthority({ ...account, challenge })).resolves.toMatchObject({ challenge: descriptor })
    expect(inspect).toHaveBeenCalledOnce()
    expect(inspect).toHaveBeenCalledWith(target, expect.any(AbortSignal))
    await expect(client.readCollaborationSourceSnapshot({ ...account, ...target, accountIssuer: issuer, accountSubject: accountId }))
      .resolves.toEqual(snapshot)
    expect(read).toHaveBeenCalledWith(target, expect.any(AbortSignal))
    const capsule = parseHostCollaborationDeliveryCapsule({ namespace_id: 'namespace', projection: {
      delivery_id: 'delivery', invocation_id: 'invocation', plan_id: 'plan', task_id: 'task', task_revision: '1',
      source_locator: target, source_snapshot_digest: descriptor.snapshot_digest, execution_state: 'succeeded',
      invocation_state_version: '2', answer: 'repaired',
      result_digest: createHash('sha256').update(JSON.stringify({ answer: 'repaired', failure_code: null,
        state: 'succeeded' })).digest('hex'), target: { project_id: 'project', agent_id: 'agent' },
      target_display_snapshot: { agent_name: 'Guide', project_name: 'Project' }, delivery_state: 'pending', delivery_state_version: '1',
    } })
    await expect(client.receiveCollaborationDelivery({ ...account, capsule })).rejects.toThrow()
    expect(receive).toHaveBeenCalledOnce()
    expect(receive).toHaveBeenCalledWith(capsule, expect.any(AbortSignal))
  })

  it('advertises opted-in MCP and commits through the authenticated control session after worker acknowledgement', async () => {
    const state = fixture()
    const application = await startWindowsDesktopHostApplication({ ...state.options, maximumExtensionReceiptBytes: 131072 },
      undefined, state.dependencies)
    const lifetime = new AbortController()
    const session = state.transportOptions()?.openSession(randomUUID(), lifetime.signal)
    if (!session) throw Error('missing session')
    const client = await UnixHostClient.connectAuthenticatedTransport({
      trustedInstallationId: state.options.installationId,
      trustedInstallationPublicKey: state.options.installationPublicKey,
      trustedExecutableSignatureDigest: state.options.executableSignatureDigest,
    }, { call: async (frame, signal) => session.handleRequest(frame, signal ?? lifetime.signal),
      isConnected: () => !lifetime.signal.aborted, close: () => { lifetime.abort() } })
    let patch = ''
    const observed = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      expect(url).toBe('http://127.0.0.1:49152/api/pluginInventory/list')
      expect(state.files.get(patch)?.toString()).toContain('mcp-demo')
      if (typeof options?.body !== 'string') throw Error('missing RPC body')
      const request = JSON.parse(options.body) as { rpcId: string }
      return new Response(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: {
        entries: [{ entryId: 'include:mcp-demo', moduleName: '@deepseek-ai/dsh-mcp-client', enabled: true, fiberPhase: 'active' }],
      } } }))
    })
    try {
      expect(client.inspection.capabilities).toContain('profile.extensions')
      const local = await client.bootstrapLocalProfile({ keyHandle: 'windows-credential:local', unlockMaterial })
      const lease = await client.openLocalProfile({ profileSelector: local.profileSelector })
      await expect(client.currentSkillHubPackage({ profileSelector: local.profileSelector,
        packageId: 'fixture-package', challengeId: randomUUID() }))
        .rejects.toMatchObject({ code: 'unavailable' })
      expect(state.loadRegistrationFileBindings).toHaveBeenCalledOnce()
      await expect(client.remoteSession({ ...lease, command: { operation: 'session.list', command_id: randomUUID() as never } }))
        .rejects.toMatchObject({ code: 'unavailable' })
      await expect(client.remoteUiRead({ ...lease, endpoint: 'boot/injections', payload: { args: {} } }))
        .rejects.toMatchObject({ code: 'unavailable' })
      await expect(client.remoteUiStream({ ...lease, command: {
        action: 'open', stream_id: randomUUID(), endpoint: 'session/follow',
        payload: { args: { request: { address: { kind: 'session', sessionId: 'session-1' } } } },
      } })).rejects.toMatchObject({ code: 'unavailable' })
      patch = `${root}\\profiles\\${local.profileId}\\profiles\\web\\cordis.patch.yml`
      expect(await client.extensions({ ...lease, command: { action: 'inventory', kind: 'mcp' } }))
        .toMatchObject({ state: 'inventory', entries: [], mcp_remove: true, mcp_update: true })
      await expect(client.extensions({ ...lease, command: { action: 'inventory', kind: 'plugin' } }))
        .rejects.toMatchObject({ code: 'upgrade_required' })
      const plan = await client.extensions({ ...lease, command: { action: 'prepare', kind: 'mcp',
        payload: JSON.stringify({ mcpServers: { demo: { url: 'https://example.com/mcp' } } }) } })
      if (plan.state !== 'prepared') throw Error('missing plan')
      const operationId = randomUUID() as never
      await client.extensions({ ...lease, command: { action: 'commit', plan_id: plan.plan_id, operation_id: operationId } })
      await expect.poll(async () => client.extensions({ ...lease, command: { action: 'status', operation_id: operationId } }))
        .toMatchObject({ state: 'receipt', outcome: 'succeeded' })
      expect(observed).toHaveBeenCalledOnce()
      expect(state.createProfileWorker).toHaveBeenCalledTimes(2)
      expect(state.files.get(`${root}\\control\\extensions.v1.json`)?.toString()).toContain(operationId)
      let acknowledgeStarted = () => {}
      const started = new Promise<void>((resolve) => { acknowledgeStarted = resolve })
      let requestAborted = false
      observed.mockImplementation(async (_url, options) => new Promise<Response>((_resolve, reject) => {
        const signal = options?.signal
        if (!signal) throw Error('missing operation lifetime')
        signal.addEventListener('abort', () => { requestAborted = true; reject(new Error('acknowledgement_aborted')) }, { once: true })
        acknowledgeStarted()
      }))
      const pending = await client.extensions({ ...lease, command: { action: 'prepare', kind: 'mcp',
        payload: JSON.stringify({ mcpServers: { demo: { url: 'https://example.com/mcp' } } }) } })
      if (pending.state !== 'prepared') throw Error('missing pending plan')
      const pendingId = randomUUID() as never
      await client.extensions({ ...lease, command: { action: 'commit', plan_id: pending.plan_id, operation_id: pendingId } })
      await started
      await application.close()
      expect(requestAborted).toBe(true)
      const saved = JSON.parse(state.files.get(`${root}\\control\\extensions.v1.json`)!.toString()) as {
        receipts: Array<{ operationId: string; state: string }>
      }
      expect(saved.receipts.find(receipt => receipt.operationId === pendingId)).toMatchObject({ state: 'unknown' })
    } finally { observed.mockRestore(); client.close(); await application.close() }
  })
  it('starts local-only DSH without migration capability and prepares an isolated Profile on demand', async () => {
    const state = fixture()
    const application = await startWindowsDesktopHostApplication(state.options, undefined, state.dependencies)
    const local = await application.host.bootstrapLocalProfile({
      keyHandle: 'windows-credential:local', unlockMaterial, ownerId: 'desktop-owner',
    })

    expect(application.host.supportsOfflineAccountRecovery()).toBe(false)
    expect(state.loadCurrentUserSid).toHaveBeenCalledOnce()
    expect(state.loadRegistrationFileBindings).toHaveBeenCalledOnce()
    expect(state.loadProfileListenerAttestor).toHaveBeenCalledOnce()
    expect(state.createProfileWorkerFactory).toHaveBeenCalledWith(expect.objectContaining({
      attestListener: state.attestListener,
      readyTimeoutMs: 30_000,
      abortTimeoutMs: 5_000,
    }))
    expect(state.createProfileWorker).toHaveBeenCalledWith(expect.objectContaining({
      profileId: local.profileId,
      profileRoot: `${root}\\profiles\\${local.profileId}`,
      pluginRoots: [`${root}\\profiles\\${local.profileId}\\plugins`],
    }))
    const inspectionAbort = new AbortController()
    expect(state.transportOptions()?.openSession('11111111-1111-4111-8111-111111111112', inspectionAbort.signal)).toBeDefined()
    await application.close()
    expect(state.dispose).toHaveBeenCalledOnce()
  })

  it('blocks only the Profile with a durable pending model claim after restart', async () => {
    const state = fixture()
    const first = await startWindowsDesktopHostApplication(state.options, undefined, state.dependencies)
    const local = await first.host.bootstrapLocalProfile({
      keyHandle: 'windows-credential:local', unlockMaterial, ownerId: 'desktop-owner',
    })
    await first.close()
    state.files.set(`${root}\\profiles\\${local.profileId}\\legacy-model-claim.v1.json`, Buffer.from(JSON.stringify({
      version: 1, profileId: local.profileId, candidateId: 'llm-deepseek:deepseek',
      operationId: randomUUID(), state: 'pending',
    })))
    const second = await startWindowsDesktopHostApplication(state.options, undefined, state.dependencies)
    try {
      await expect(second.host.restoreLocalProfile({
        profileId: local.profileId, bindingGeneration: local.bindingGeneration,
        keyHandle: 'windows-credential:local', unlockMaterial, ownerId: 'desktop-owner',
      }))
        .rejects.toMatchObject({ code: 'unavailable' })
      expect(state.createProfileWorker).toHaveBeenCalledTimes(1)
    } finally { await second.close() }
  })

  it('rejects unsupported platforms and mismatched trust material before loading native authority', async () => {
    for (const change of [
      { platform: 'darwin' },
      { arch: 'arm64' },
      { root: 'C:\\' },
      { root: String.raw`C:\Users\alice\bad:name` },
      { root: String.raw`C:\Users\alice\temp\..\DSH` },
      { root: `C:\\Users\\alice\\${String.fromCharCode(1)}DSH` },
      { registrationRoot: 'host' },
      { registrationRoot: String.raw`C:\Users\alice\.dsh\host` },
      { nodeExecutablePath: 'node.exe' },
      { dshEntrypointPath: 'dsh.js' },
      { pnpmEntrypointPath: 'pnpm.mjs' },
      { pnpmEntrypointPath: `C:\\runtime\\${String.fromCharCode(1)}pnpm.mjs` },
      { bundledPluginsRoot: String.raw`C:\Program Files\Slark\plugins` },
      { pnpmEntrypointPath: String.raw`C:\runtime\pnpm\bin\pnpm.mjs`, bundledPluginsRoot: 'plugins' },
      { workerEntry: new URL('https://example.com/worker.js') },
      { nativeModule: { ...fixture().options.nativeModule, path: 'koffi.node' } },
      { nativeModule: { ...fixture().options.nativeModule, path: String.raw`C:\native\..\koffi.node` } },
      { nativeModule: { ...fixture().options.nativeModule, path: String.raw`C:\native\other.node` } },
      { nativeModule: { ...fixture().options.nativeModule, sha256: 'X'.repeat(64) } },
      { accountKeyringSha256: 'invalid' },
      { accountKeyringSha256: '0'.repeat(64) },
      { installationPublicKey: 'invalid' },
      { installationPublicKey: 'A'.repeat(43) },
      { runtimeGeneration: 0 },
      { schemaGeneration: 1.5 },
      { maximumRegistryBytes: 0 },
      { maximumManagedFileBytes: Number.MAX_SAFE_INTEGER + 1 },
      { maximumJournalBytes: 0 },
      { profileReadyTimeoutMs: 0 },
      { maximumExtensionReceiptBytes: 0 },
      { profileAbortTimeoutMs: 0 },
    ]) {
      const state = fixture()
      await expect(startWindowsDesktopHostApplication(
        { ...state.options, ...change }, undefined, state.dependencies,
      )).rejects.toThrow()
      expect(state.loadCurrentUserSid).not.toHaveBeenCalled()
      expect(state.startTransport).not.toHaveBeenCalled()
    }
  })

  it('accepts a KeyObject identity and wires account clock and view activation callbacks', async () => {
    const state = fixture()
    const now = 1_780_000_000_000
    const clock = { now: vi.fn(() => now) }
    const application = await startWindowsDesktopHostApplication({
      ...state.options,
      installationPrivateKey: state.installationKeyObject,
    }, clock, state.dependencies)
    const local = await application.host.bootstrapLocalProfile({
      keyHandle: 'windows-credential:local', unlockMaterial, ownerId: 'local-owner',
    })
    const opened = await application.host.openLocalProfile({ profileId: local.profileId, ownerId: 'local-owner' })
    await expect(application.host.activateView({
      profileId: opened.profileId,
      viewLeaseId: opened.viewLeaseId,
      viewActivationHandle: opened.viewActivationHandle,
      leaseGeneration: opened.leaseGeneration,
      runtimeGeneration: opened.runtimeGeneration,
      ownerId: 'local-owner',
    })).resolves.toMatchObject({ origin: 'http://127.0.0.1:49152', activationGeneration: 1 })
    await expect(application.host.ensureAccountProfile({
      issuer,
      subject: accountId,
      authorityEnvironmentId: '018f0f4c-87f8-7e2d-a2f8-7b93d34e3181',
      accountBindingHandle: 'binding:account',
      authorityBindingVersion: 1,
      accountAccessToken: accountToken(state.accountPrivateKey, now),
      keyHandle: 'windows-credential:account',
      unlockMaterial,
      ownerId: 'account-owner',
    })).resolves.toMatchObject({ bindingGeneration: 1 })
    expect(clock.now).toHaveBeenCalled()
    await application.close()
  })

  it('uses platform defaults and forwards an optional failure observer', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    vi.spyOn(process, 'arch', 'get').mockReturnValue('x64')
    const state = fixture()
    const { platform: _platform, arch: _arch, ...base } = state.options
    const onFailure = vi.fn()
    const application = await startWindowsDesktopHostApplication({ ...base, onFailure }, undefined, state.dependencies)
    const local = await application.host.bootstrapLocalProfile({
      keyHandle: 'windows-credential:local', unlockMaterial, ownerId: 'default-owner',
    })
    expect(state.createProfileWorker).toHaveBeenCalledWith(expect.objectContaining({ profileId: local.profileId }))
    expect(state.transportOptions()).not.toHaveProperty('platform')
    expect(state.transportOptions()).not.toHaveProperty('arch')
    expect(state.transportOptions()?.onFailure).toBe(onFailure)
    await application.close()
  })

  it('rejects malformed in-memory private keys without exposing the crypto failure', async () => {
    const state = fixture()
    await expect(startWindowsDesktopHostApplication({
      ...state.options,
      installationPrivateKey: 'not-a-private-key',
    }, undefined, state.dependencies)).rejects.toMatchObject({ code: 'invalid_input' })
    expect(state.startTransport).not.toHaveBeenCalled()
  })

  it('loads exact ACL-pinned identity files only from the lock-owned initializer', async () => {
    const state = fixture()
    const identityRoot = `${root}\\identity`
    state.files.set(`${identityRoot}\\device-index-key.v1`, Buffer.alloc(32, 3))
    state.files.set(`${identityRoot}\\account-access-keyring.v2.json`, Buffer.from(state.accountAccessKeyring))
    state.files.set(`${identityRoot}\\installation-private-key.pem`, Buffer.from(state.installationPrivateKey))
    const startTransport = state.dependencies.startTransport
    if (startTransport === undefined) throw new Error('missing transport seam')
    const checkedStartTransport = vi.fn<NonNullable<
      StartWindowsDesktopHostApplicationDependencies['startTransport']
    >>(async (options, dependencies) => {
      expect(state.readPrivateFile).not.toHaveBeenCalled()
      return startTransport(options, dependencies)
    })

    const application = await startWindowsDesktopHostApplicationFromPrivateFiles({
      ...state.options,
      deviceIndexKeyPath: `${identityRoot}\\device-index-key.v1`,
      accountKeyringPath: `${identityRoot}\\account-access-keyring.v2.json`,
      installationPrivateKeyPath: `${identityRoot}\\installation-private-key.pem`,
    }, undefined, { ...state.dependencies, startTransport: checkedStartTransport })

    expect(state.readPrivateFile.mock.calls.slice(0, 3).map(([path]) => path)).toEqual([
      `${identityRoot}\\device-index-key.v1`,
      `${identityRoot}\\account-access-keyring.v2.json`,
      `${identityRoot}\\installation-private-key.pem`,
    ])
    await application.close()
  })

  it('rejects identity paths outside the isolated root before loading native authority', async () => {
    const state = fixture()
    await expect(startWindowsDesktopHostApplicationFromPrivateFiles({
      ...state.options,
      deviceIndexKeyPath: String.raw`C:\Users\alice\.dsh\device-index-key`,
      accountKeyringPath: `${root}\\identity\\account-access-keyring.v2.json`,
      installationPrivateKeyPath: `${root}\\identity\\installation-private-key.pem`,
    }, undefined, state.dependencies)).rejects.toMatchObject({ code: 'invalid_input' })
    expect(state.loadCurrentUserSid).not.toHaveBeenCalled()
    expect(state.readPrivateFile).not.toHaveBeenCalled()
  })

  it('rejects missing, empty, oversized, truncated, non-UTF8, and malformed private identity files', async () => {
    const cases: Array<{
      readonly prepare: (state: ReturnType<typeof fixture>, identityRoot: string) => void
      readonly code: 'invalid_input' | 'unavailable'
    }> = [
      { prepare: () => undefined, code: 'unavailable' },
      { prepare: (state, identityRoot) => {
        state.files.set(`${identityRoot}\\device-index-key.v1`, Buffer.alloc(0))
      }, code: 'unavailable' },
      { prepare: (state, identityRoot) => {
        state.files.set(`${identityRoot}\\device-index-key.v1`, Buffer.alloc(33))
      }, code: 'unavailable' },
      { prepare: (state, identityRoot) => {
        state.files.set(`${identityRoot}\\device-index-key.v1`, Buffer.alloc(31))
      }, code: 'unavailable' },
      { prepare: (state, identityRoot) => {
        state.files.set(`${identityRoot}\\device-index-key.v1`, Buffer.alloc(32, 3))
        state.files.set(`${identityRoot}\\account-access-keyring.v2.json`, Buffer.from([0xff]))
        state.files.set(`${identityRoot}\\installation-private-key.pem`, Buffer.from(state.installationPrivateKey))
      }, code: 'unavailable' },
      { prepare: (state, identityRoot) => {
        state.files.set(`${identityRoot}\\device-index-key.v1`, Buffer.alloc(32, 3))
        state.files.set(`${identityRoot}\\account-access-keyring.v2.json`, Buffer.from(state.accountAccessKeyring))
        state.files.set(`${identityRoot}\\installation-private-key.pem`, Buffer.from('not-a-private-key'))
      }, code: 'invalid_input' },
    ]
    for (const testCase of cases) {
      const state = fixture()
      const identityRoot = `${root}\\identity`
      testCase.prepare(state, identityRoot)
      await expect(startWindowsDesktopHostApplicationFromPrivateFiles({
        ...state.options,
        deviceIndexKeyPath: `${identityRoot}\\device-index-key.v1`,
        accountKeyringPath: `${identityRoot}\\account-access-keyring.v2.json`,
        installationPrivateKeyPath: `${identityRoot}\\installation-private-key.pem`,
      }, undefined, state.dependencies)).rejects.toMatchObject({ code: testCase.code })
    }
  })

  it('fails closed before owned-resource initialization and contains cleanup rejection', async () => {
    for (const closeFailure of [undefined, new Error('private close failure')]) {
      const state = fixture()
      const close = closeFailure === undefined
        ? vi.fn(async () => undefined)
        : vi.fn(async () => { throw closeFailure })
      const startTransport = vi.fn(async (options: StartWindowsHostTransportOptions) => {
        expect(() => options.openSession(randomUUID(), new AbortController().signal))
          .toThrow(expect.objectContaining({ code: 'unavailable' }))
        await options.quiesceOwnedResources()
        return { close } as unknown as WindowsHostTransport
      })
      await expect(startWindowsDesktopHostApplication(
        state.options, undefined, { ...state.dependencies, startTransport },
      )).rejects.toMatchObject({ code: 'unavailable' })
      expect(close).toHaveBeenCalledOnce()
    }
  })
})

it('wires Windows plugin commands, catalog lookup, and worker acknowledgement under one Profile', async () => {
  type Options = ConstructorParameters<typeof pluginExecutors.ProfilePluginExecutor>[0]
  const Original = pluginExecutors.ProfilePluginExecutor
  let callbacks: Options | undefined
  vi.spyOn(pluginExecutors, 'ProfilePluginExecutor').mockImplementation(class extends Original {
    constructor(options: Options) { super(options); callbacks = options }
  })
  const invoke = vi.spyOn(pluginCommands, 'runProfilePluginCommand').mockResolvedValue(undefined)
  const inspect = vi.spyOn(pluginScripts, 'inspectPluginScripts').mockResolvedValue(undefined)
  const acknowledge = vi.spyOn(pluginRuntime, 'waitForPluginRuntime').mockResolvedValue(undefined)
  vi.spyOn(fs, 'existsSync').mockReturnValue(true)
  vi.spyOn(appBoot, 'loadOverlayPatches').mockReturnValue([])
  const loadProfile = vi.spyOn(appBoot, 'loadProfileDirectory').mockReturnValue({
    name: 'web', dir: 'web', patchPath: 'patch', patches: [], skippedBundles: [],
    layers: [{ packageName: 'fixture', packageDir: 'fixture', patchPaths: [], patches: [{ insert: [{ id: 'fixture', name: 'fixture' }] }] }],
  })
  const directory = fs.mkdtempSync(join(tmpdir(), 'windows-startup-catalog-'))
  onTestFinished(() => { fs.rmSync(directory, { recursive: true, force: true }) })
  fs.writeFileSync(join(directory, 'catalog.v1.json'), JSON.stringify({ schemaVersion: 1, plugins: [{
    name: 'fixture', version: '1.0.0', file: 'fixture.tgz', sha256: 'a'.repeat(64), entryIds: ['fixture'],
    repository: 'https://example.com/fixture', sourceSha: 'b'.repeat(40),
  }] }), { mode: 0o600 })
  const catalog = BundledPluginCatalog.load(directory, process.getuid?.() ?? 0)
  const catalogLookup = vi.spyOn(BundledPluginCatalog, 'tryLoad').mockReturnValue(catalog)
  vi.spyOn(catalog, 'archiveFor').mockImplementation(spec => spec.startsWith('bundled:') ? 'fixture.tgz' : undefined)
  const state = fixture()
  const application = await startWindowsDesktopHostApplication({
    ...state.options, maximumExtensionReceiptBytes: 131072,
    pnpmEntrypointPath: String.raw`C:\runtime\pnpm.mjs`, bundledPluginsRoot: String.raw`C:\runtime\plugins`,
  }, undefined, state.dependencies)
  onTestFinished(async () => { await application.close() })
  const local = await application.host.bootstrapLocalProfile({
    keyHandle: 'windows-credential:local', unlockMaterial, ownerId: 'desktop-owner',
  })
  if (!callbacks) throw Error('missing Windows plugin composition')
  const context = { kind: 'plugin' as const, signal: new AbortController().signal, guard: vi.fn() }
  const profile = callbacks.resolve(local.profileId)
  expect(() => callbacks?.resolve('missing')).toThrow('stale')
  await callbacks.inspectScripts?.('fixture', 'fixture@1.0.0')
  expect(inspect).toHaveBeenCalledWith({ packageName: 'fixture', spec: 'fixture@1.0.0' })
  expect(callbacks.bundledPlugin?.('fixture', '1.0.0')).toMatchObject({ entryIds: ['fixture'] })
  expect(callbacks.bundledPlugin?.('missing', '1.0.0')).toBeUndefined()
  expect(callbacks.composedEntryIds?.(local.profileId)).toEqual(new Set(['fixture']))
  const plan = callbacks.togglePlan?.(local.profileId, 'fixture', false, '[]')
  if (!plan) throw Error('missing toggle plan')
  await callbacks.repair?.(profile, 'fixture', context)
  expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'repair', windows: expect.any(Object) as object }))
  await callbacks.remove?.(profile, 'fixture', context)
  expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'remove' }))
  await callbacks.install(profile, 'bundled:fixture@1.0.0', context)
  expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ archivePath: 'fixture.tgz' }))
  await callbacks.install(profile, 'fixture@1.0.0', context)
  expect(invoke.mock.lastCall?.[0]).not.toHaveProperty('allowBuild')
  await callbacks.install(profile, 'fixture@1.0.0', { ...context,
    buildApproval: { buildKey: 'fixture@1.0.0', digest: 'a'.repeat(64) },
  })
  expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ allowBuild: 'fixture@1.0.0' }))
  await callbacks.acknowledgeRemoval?.(local.profileId, ['include:fixture'], context)
  expect(acknowledge.mock.lastCall?.slice(1)).toEqual([[], context.signal, ['include:fixture'], []])
  await callbacks.acknowledgeToggle?.(local.profileId, plan, context)
  expect(acknowledge.mock.lastCall?.slice(1)).toEqual([plan.expected, context.signal, [], plan.disabled])
  await callbacks.acknowledge(local.profileId, 'fixture', context)
  expect(acknowledge.mock.lastCall?.[1]).toEqual([{ entryId: 'include:fixture', moduleName: 'fixture' }])
  loadProfile.mockImplementationOnce(() => { throw new Error('plugin_bundle_missing') })
  await callbacks.acknowledge(local.profileId, 'fixture', context)
  loadProfile.mockImplementationOnce(() => { throw new Error('unexpected') })
  await expect(callbacks.acknowledge(local.profileId, 'fixture', context)).rejects.toThrow('unexpected')
  loadProfile.mockImplementationOnce(() => { throw 'invalid composition' })
  await expect(callbacks.acknowledge(local.profileId, 'fixture', context)).rejects.toBe('invalid composition')
  const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValue(301_000)
  loadProfile.mockImplementationOnce(() => { throw new Error('plugin_bundle_missing') })
  await expect(callbacks.acknowledge(local.profileId, 'fixture', context)).rejects.toThrow('plugin_bundle_missing')
  clock.mockRestore()
  await application.close()
  catalogLookup.mockReturnValue(undefined)
  callbacks = undefined
  const second = fixture()
  const noCatalog = await startWindowsDesktopHostApplication({
    ...second.options, maximumExtensionReceiptBytes: 131072, pnpmEntrypointPath: String.raw`C:\runtime\pnpm.mjs`,
  }, undefined, second.dependencies)
  onTestFinished(async () => { await noCatalog.close() })
  const noCatalogOptions = callbacks as Options | undefined
  if (!noCatalogOptions) throw Error('missing uncatalogued plugin composition')
  expect(noCatalogOptions.bundledPlugin).toBeUndefined()
  await noCatalogOptions.install(profile, 'fixture@1.0.0', context)
  expect(invoke.mock.lastCall?.[0]).not.toHaveProperty('archivePath')
})

it('forwards the plugin-version probe through the authenticated Windows startup composition', async () => {
  const state = fixture()
  const inventory = vi.spyOn(pluginExecutors.ProfilePluginExecutor.prototype, 'inventory')
  const application = await startWindowsDesktopHostApplication({
    ...state.options, maximumExtensionReceiptBytes: 131072, pnpmEntrypointPath: String.raw`C:\runtime\pnpm.mjs`,
  }, undefined, state.dependencies)
  onTestFinished(async () => { await application.close() })
  const lifetime = new AbortController()
  const session = state.transportOptions()?.openSession(randomUUID(), lifetime.signal)
  if (!session) throw Error('missing plugin version control session')
  const client = await UnixHostClient.connectAuthenticatedTransport({
    trustedInstallationId: state.options.installationId,
    trustedInstallationPublicKey: state.options.installationPublicKey,
    trustedExecutableSignatureDigest: state.options.executableSignatureDigest,
  }, { call: async (frame, signal) => session.handleRequest(frame, signal ?? lifetime.signal),
    isConnected: () => !lifetime.signal.aborted, close: () => { lifetime.abort() } })
  const local = await client.bootstrapLocalProfile({ keyHandle: 'windows-credential:version-probe', unlockMaterial })
  const lease = await client.openLocalProfile({ profileSelector: local.profileSelector })
  state.files.set(`${root}\\profiles\\${local.profileId}\\profiles\\web\\package.json`,
    Buffer.from(JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: [] } } })))
  await expect(client.extensions({ ...lease, command: {
    action: 'inventory', kind: 'plugin', plugin_versions: 1,
  } })).resolves.toMatchObject({ state: 'inventory', plugin_versions: 1, plugin_update: true })
  expect(inventory.mock.lastCall).toEqual([local.profileId, true])
  client.close()
  await session.close()
})

it('normalizes SDDL alias SIDs to numeric form through the evidence canonicalizer', async () => {
  const { decodeEvidenceSddl } = await import('../src/windows-host-registration-native.ts')
  const canonicalize = (token: string): string =>
    ({ LA: 'S-1-5-21-1-2-3-500', SY: 'S-1-5-18', BA: 'S-1-5-32-544' })[token] ?? token
  const decoded = decodeEvidenceSddl(
    'O:LAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)',
    canonicalize,
  )
  expect(decoded.ownerSid).toBe('S-1-5-21-1-2-3-500')
  expect(decoded.daclProtected).toBe(true)
  expect(decoded.access.map(entry => entry.sid)).toEqual([
    'S-1-5-18',
    'S-1-5-32-544',
    'S-1-5-21-1-2-3-500',
  ])
  const passthrough = decodeEvidenceSddl('O:LAD:P(A;;FA;;;LA)')
  expect(passthrough.ownerSid).toBe('LA')
})

it('decodes the stock drive-root DACL mixing directory-service and file rights strings', async () => {
  const { decodeEvidenceSddl } = await import('../src/windows-host-registration-native.ts')
  // The stock C:\ DACL grants LC (FILE_APPEND_DATA / ADS list) to authenticated users.
  const decoded = decodeEvidenceSddl(
    'O:S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
    + 'G:S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
    + 'D:PAI(A;;LC;;;AU)(A;OICIIO;SDGXGWGR;;;AU)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)',
  )
  expect(decoded.access.map(entry => [entry.sid, entry.mask])).toEqual([
    ['AU', 0x4],
    ['AU', (0x10000 | 0x20000000 | 0x40000000 | 0x80000000) >>> 0],
    ['SY', 0x1f01ff],
    ['BA', 0x1f01ff],
    ['BU', 0x1200a9],
  ])
})

describe('readDshAppVersion', () => {
  it('reads the dsh package version beside the entrypoint and rejects manifests without one', () => {
    const read = vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.1-alpha.2' }))
    expect(readDshAppVersion(String.raw`C:\runtime\app\node_modules\@deepseek-ai\dsh\lib\bin.js`)).toBe('0.2.1-alpha.2')
    expect(read).toHaveBeenCalledWith(String.raw`C:\runtime\app\node_modules\@deepseek-ai\dsh\package.json`, 'utf8')
    read.mockReturnValue(JSON.stringify({ name: '@deepseek-ai/dsh' }))
    expect(() => readDshAppVersion(String.raw`C:\runtime\dsh\lib\bin.js`))
      .toThrow(String.raw`dsh package manifest C:\runtime\dsh\package.json must hold a non-empty version string`)
    read.mockReturnValue(JSON.stringify(['not-an-object']))
    expect(() => readDshAppVersion(String.raw`C:\runtime\dsh\lib\bin.js`)).toThrow('must hold a non-empty version string')
    for (const invalid of [null, 'invalid', { version: '' }, { version: '   ' }, { version: 1 }]) {
      read.mockReturnValue(JSON.stringify(invalid))
      expect(() => readDshAppVersion(String.raw`C:\runtime\dsh\lib\bin.js`)).toThrow('must hold a non-empty version string')
    }
  })
})

it('starts with the default runtime-version reader when none is injected', async () => {
  const state = fixture()
  const { readDshRuntimeVersion: _read, ...dependencies } = state.dependencies
  const application = await startWindowsDesktopHostApplication(state.options, undefined, dependencies)
  await application.close()
})
