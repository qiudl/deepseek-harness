import { assertRuntimeEntryOriginArtifacts } from './account-runtime-entry-origin.ts'
import { parseHostRuntimeEntryOriginsJson } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostBotGroupPublicKeyring } from '@deepseek-ai/dsh-host-control-protocol'
import { parseHostTaskCoordinationEnvironments, type HostTaskCoordinationEnvironment } from '@deepseek-ai/dsh-host-control-protocol'
import type { ProjectOperationMemoryDatabases } from './project-operation-memory-databases.ts'
import { ProjectOperationMemoryDatabaseFiles } from './project-operation-memory-database-files.ts'
import { projectOperationMemoryDatabases, projectOperationMemoryStoreLayout } from './project-operation-memory-stores.ts'
import type { ProjectOperationMemoryStoreRole } from './project-operation-memory-stores.ts'
import { parseHostProjectMemoryEnvironments, type HostProjectMemoryEnvironment } from '@deepseek-ai/dsh-host-control-protocol'
import type { HostBotGroupPublicKeyring } from '@deepseek-ai/dsh-host-control-protocol'
import { rootWorkerOperations } from './root-worker-operations.ts'
import { TwinBindingReceipts } from './twin-binding-receipts.ts'
import { createWindowsTwinBindingReceiptFile } from './twin-binding-receipt-files.ts'
import { createHash, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { parseDocument } from 'yaml'
import { loadProfileDirectory, loadOverlayPatches, type ProfileLayer } from '@deepseek-ai/dsh-app-boot'
import { DshAccountAccessTokenVerifier } from './account-access-token.ts'
import { DesktopHost } from './desktop-host.ts'
import { createSkillHubPackageStoreFactory } from './skillhub-package-install.ts'
import { ProfileExtensionOperations, type ExtensionExecutionContext } from './extension-operations.ts'
import { ProfileExtensionExecutor } from './profile-extension-executor.ts'
import { ProfileMcpExecutor } from './profile-mcp-executor.ts'
import { ProfilePluginExecutor } from './profile-plugin-executor.ts'
import { runProfilePluginCommand } from './plugin-command.ts'
import { inspectPluginScripts } from './plugin-script-preflight.ts'
import { planPluginToggle } from './plugin-toggle-plan.ts'
import { composedEntryIds, pluginBundleEntries } from './plugin-bundle-entries.ts'
import { BundledPluginCatalog, bundledDependencySpec, parseBundledPluginSpec } from './bundled-plugins.ts'
import { prepareBundledPluginUpgrade } from './plugin-upgrade-plan.ts'
import { waitForPluginRuntime } from './plugin-runtime-ack.ts'
import { reloadProfileMcpRuntime } from './mcp-runtime-ack.ts'
import { WindowsMcpStorage } from './windows-mcp-storage.ts'
import { WindowsExtensionReceipts } from './windows-extension-receipts.ts'
import {
  DshWebProfileWorkerFactory,
  type DshWebProfileWorkerFactoryOptions,
  type ProfileListenerAttestor,
} from './dsh-web-profile-worker.ts'
import { ProfileRegistry } from './profile-registry.ts'
import { ProfileClaimMarker, WindowsProfileClaimMarkerFiles } from './legacy-claim-marker.ts'
import { executeRemoteSessionCommand, SessionCommandAuthority } from './session-command.ts'
import type { HostClock, PersonProfileRecord, ProfileWorkerFactory } from './types.ts'
import { HostAuthorityError } from './types.ts'
import { createHostDiagnostics } from './host-diagnostics.ts'
import { HostControlAuthority } from './unix-transport.ts'
import type { HostExtensionKind } from '@deepseek-ai/dsh-host-control-protocol'
import { loadWindowsCurrentUserSid } from './windows-current-user-native.ts'
import { WindowsHostJournal } from './windows-host-journal.ts'
import { loadWindowsHostRegistrationFileBindings } from './windows-host-registration-native.ts'
import {
  assertWindowsHostPrivatePathEvidence,
  windowsHostPrivateSecurityDescriptor,
  type WindowsHostRegistrationFileBindings,
} from './windows-host-registration.ts'
import {
  startWindowsHostTransport,
  type StartWindowsHostTransportDependencies,
  type StartWindowsHostTransportOptions,
  type WindowsHostTransport,
} from './windows-host-transport.ts'
import { prepareWindowsIsolatedProfile } from './windows-isolated-profile.ts'
import { loadWindowsProfileListenerAttestor } from './windows-profile-listener-attestor.ts'
import { createWindowsProfileRegistryFileAuthority } from './windows-profile-registry-files.ts'
import {
  loadPinnedWindowsVaultNativeModule,
  type WindowsVaultNativeModulePin,
} from './windows-pinned-vault-native.ts'
import { loadWindowsWorkerIoCancellation } from './windows-worker-io-cancellation.ts'
import { ProfileWorkerSupervisor, collaborationWorkerReaders } from './worker-supervisor.ts'
import { BotUpgradePolicies } from './slark-bot-upgrade-policy.ts'
import { assertWindowsPluginTreeCapturable, verifyWindowsLegacyBundledBotSource, verifyWindowsProfileRollbackArchive } from './windows-bundled-plugin-recovery.ts'

export {
  loadWindowsLegacySourceProbe,
  loadWindowsLocalProfileStorage,
} from './windows-local-profile-storage-native.ts'

const PUBLIC_KEY = /^[A-Za-z0-9_-]{43}$/u
const SHA256 = /^[0-9a-f]{64}$/u
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u
const DRIVE_ROOTED_PATH = /^[A-Za-z]:\\/u

/**
 * Read the running dsh app's version from the manifest beside its entrypoint.
 * `dshEntrypointPath` is `<...>/app/node_modules/@deepseek-ai/dsh/lib/bin.js`.
 * @param dshEntrypointPath - absolute dsh app entrypoint path.
 * @returns the dsh package version string.
 */
export function readDshAppVersion(dshEntrypointPath: string): string {
  const manifestPath = win32.join(win32.dirname(win32.dirname(dshEntrypointPath)), 'package.json')
  const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const version = typeof manifest === 'object' && manifest !== null && !Array.isArray(manifest)
    ? (manifest as { version?: unknown }).version
    : undefined
  if (typeof version !== 'string' || version.trim() === '') {
    throw new Error(`dsh package manifest ${manifestPath} must hold a non-empty version string`)
  }
  return version
}

/**
 * REQ-20261028-0021: bundled plugins declare the DSH platform packages as peerDependencies
 * (dsh-duet is self-contained, but ds-bot imports @deepseek-ai/dsh-llm etc. directly). pnpm cannot
 * resolve those internal packages from a registry, so a bundled install leaves the Profile
 * node_modules without them and the plugin host entry fails ERR_MODULE_NOT_FOUND on reload
 * (executor_failed). The runtime already ships them, so expose them to the Profile by junction
 * instead of duplicating bytes. `dshEntrypointPath` is `<...>/app/node_modules/@deepseek-ai/dsh/lib/bin.js`.
 */
export function linkBundledPluginPeerPackages(webRootPath: string, dshEntrypointPath: string): void {
  const appNodeModules = win32.dirname(win32.dirname(
    win32.dirname(win32.dirname(dshEntrypointPath))))
  const destination = win32.join(webRootPath, 'node_modules', '@deepseek-ai')
  for (const name of ['dsh-llm', 'dsh-tools', 'dsh-web'] as const) {
    // A missing runtime package or an already-linked destination is a no-op, never a reason to
    // fail the plugin install itself (self-contained plugins ignore the links).
    try {
      const source = win32.join(appNodeModules, '@deepseek-ai', name)
      if (!lstatSync(source).isDirectory()) continue
      const link = win32.join(destination, name)
      if (existsSync(link)) continue
      mkdirSync(destination, { recursive: true, mode: 0o700 })
      symlinkSync(source, link, 'junction')
    } catch { /* best effort */ }
  }
}

/** Non-secret, embedding-pinned inputs for the private Windows Host composition. */
export interface WindowsDesktopHostBaseConfig extends Omit<
  StartWindowsHostTransportOptions,
  'allowedExecutableDigests' | 'diagnosticsRoot' | 'initializeOwnedResources' | 'openSession' | 'quiesceOwnedResources'
> {
  readonly root: string
  readonly nodeExecutablePath: string
  readonly dshEntrypointPath: string
  /** REQ-20261010-0013: sealed bundled pnpm entrypoint; presence enables the Windows plugin channel. */
  readonly pnpmEntrypointPath?: string
  /** REQ-20261010-0013: embedding catalog root for `bundled:` plugin sources; requires pnpmEntrypointPath. */
  readonly bundledPluginsRoot?: string
  readonly accountKeyringSha256: string
  readonly hostInstanceId: string
  readonly runtimeGeneration: number
  readonly schemaGeneration: number
  readonly allowedDesktopExecutableDigests: ReadonlySet<string>
  readonly nativeModule: WindowsVaultNativeModulePin
  readonly maximumRegistryBytes: number
  readonly maximumManagedFileBytes: number
  readonly maximumJournalBytes: number
  /** Explicit receipt capacity enables MCP extensions; omission retains the existing local-only composition. */
  readonly maximumExtensionReceiptBytes?: number
  /** Nonsecret signed-carrier JSON; mutually exclusive with the typed environment array. */
  readonly taskCoordinationEnvironmentsJson?: string
  /** REQ-20261208-0002: same pilot switch as the Unix composition; the cordis patch already maps it. */
  readonly enablePrivateTwin?: boolean
  readonly runtimeEntryOriginsJson?: string
  readonly botGroupPublicKeyringsJson?: string
  readonly taskCoordinationEnvironments?: readonly HostTaskCoordinationEnvironment[]
  readonly projectOperationMemoryEnvironmentsJson?: string
  readonly projectOperationMemoryEnvironments?: readonly HostProjectMemoryEnvironment[]
  readonly operationOriginKeyrings?: readonly HostBotGroupPublicKeyring[]
  readonly profileReadyTimeoutMs: number
  readonly profileAbortTimeoutMs: number
}

/** Trusted in-memory inputs used by embedders and deterministic tests. */
export interface WindowsDesktopHostConfig extends WindowsDesktopHostBaseConfig {
  readonly deviceIndexKey: Uint8Array
  readonly accountAccessKeyring: string
  readonly installationPrivateKey: KeyObject | string | Buffer
}

/** Private files read through stable Windows handles only after the Host lock is held. */
export interface WindowsDesktopHostPrivateFileConfig extends WindowsDesktopHostBaseConfig {
  readonly deviceIndexKeyPath: string
  readonly accountKeyringPath: string
  readonly installationPrivateKeyPath: string
}

/** Running Windows Host; transport shutdown also quiesces every Profile child before lock release. */
export interface WindowsDesktopHostApplication {
  readonly host: DesktopHost
  readonly workers: ProfileWorkerSupervisor
  readonly commandAuthority: SessionCommandAuthority
  readonly transport: WindowsHostTransport
  close(): Promise<void>
}

type StartTransport = (
  options: StartWindowsHostTransportOptions,
  dependencies?: StartWindowsHostTransportDependencies,
) => Promise<WindowsHostTransport>

/** Native and process seams used only by deterministic composition tests. */
export interface StartWindowsDesktopHostApplicationDependencies {
  readonly loadCurrentUserSid?: typeof loadWindowsCurrentUserSid
  readonly loadRegistrationFileBindings?: typeof loadWindowsHostRegistrationFileBindings
  readonly loadProfileListenerAttestor?: typeof loadWindowsProfileListenerAttestor
  readonly loadWorkerIoCancellation?: typeof loadWindowsWorkerIoCancellation
  readonly createProfileWorkerFactory?: (options: DshWebProfileWorkerFactoryOptions) => ProfileWorkerFactory
  readonly startTransport?: StartTransport
  /** Reads the running dsh app's version for bundle peer checks; defaults to {@link readDshAppVersion}. */
  readonly readDshRuntimeVersion?: (dshEntrypointPath: string) => string
}

function positive(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

function windowsRoot(value: string): boolean {
  return DRIVE_ROOTED_PATH.test(value) && !CONTROL_CHARACTER.test(value)
    && !value.slice(2).includes(':') && win32.normalize(value) === value
}

interface WindowsOwnedTrust {
  readonly deviceIndexKey: Buffer
  readonly accountAccessKeyring: string
  readonly installationPrivateKey: KeyObject
}

function validatePublicConfig(config: WindowsDesktopHostBaseConfig): void {
  if ((config.platform ?? process.platform) !== 'win32' || (config.arch ?? process.arch) !== 'x64'
    || !windowsRoot(config.root) || !windowsRoot(config.registrationRoot)
    || win32.dirname(config.root) === config.root
    || config.registrationRoot !== win32.join(config.root, 'host')
    || !win32.isAbsolute(config.nodeExecutablePath) || !win32.isAbsolute(config.dshEntrypointPath)
    || (config.pnpmEntrypointPath !== undefined
      && (!win32.isAbsolute(config.pnpmEntrypointPath) || CONTROL_CHARACTER.test(config.pnpmEntrypointPath)))
    || (config.bundledPluginsRoot !== undefined
      && (config.pnpmEntrypointPath === undefined || !windowsRoot(config.bundledPluginsRoot)))
    || config.workerEntry.protocol !== 'file:'
    || !win32.isAbsolute(config.nativeModule.path)
    || win32.normalize(config.nativeModule.path) !== config.nativeModule.path
    || win32.basename(config.nativeModule.path) !== 'koffi.node'
    || !SHA256.test(config.nativeModule.sha256)
    || !SHA256.test(config.accountKeyringSha256)
    || !PUBLIC_KEY.test(config.installationPublicKey)
    || !positive(config.runtimeGeneration) || !positive(config.schemaGeneration)
    || !positive(config.maximumRegistryBytes) || !positive(config.maximumManagedFileBytes)
    || !positive(config.maximumJournalBytes) || !positive(config.profileReadyTimeoutMs)
    || (config.maximumExtensionReceiptBytes !== undefined && !positive(config.maximumExtensionReceiptBytes))
    || (config.taskCoordinationEnvironmentsJson !== undefined && config.taskCoordinationEnvironments !== undefined)
    || (config.projectOperationMemoryEnvironmentsJson !== undefined && config.projectOperationMemoryEnvironments !== undefined)
    || !positive(config.profileAbortTimeoutMs)) throw new HostAuthorityError('invalid_input')
}

function validateOwnedTrust(
  config: WindowsDesktopHostBaseConfig,
  trust: {
    readonly deviceIndexKey: Uint8Array
    readonly accountAccessKeyring: string
    readonly installationPrivateKey: KeyObject | string | Buffer
  },
): WindowsOwnedTrust {
  if (trust.deviceIndexKey.byteLength !== 32
    || createHash('sha256').update(trust.accountAccessKeyring).digest('hex') !== config.accountKeyringSha256) {
    throw new HostAuthorityError('invalid_input')
  }
  let privateKey: KeyObject
  try {
    privateKey = trust.installationPrivateKey instanceof Object && 'type' in trust.installationPrivateKey
      ? trust.installationPrivateKey
      : createPrivateKey(trust.installationPrivateKey)
    const derived = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url')
    if (privateKey.asymmetricKeyType !== 'ed25519' || derived !== config.installationPublicKey) {
      throw new HostAuthorityError('invalid_input')
    }
  } catch (error) {
    if (error instanceof HostAuthorityError) throw error
    throw new HostAuthorityError('invalid_input')
  }
  return {
    deviceIndexKey: Buffer.from(trust.deviceIndexKey),
    accountAccessKeyring: trust.accountAccessKeyring,
    installationPrivateKey: privateKey,
  }
}

function ownedPrivateFile(
  bindings: WindowsHostRegistrationFileBindings,
  path: string,
  maximumBytes: number,
  userSid: string,
): Buffer {
  const file = bindings.readPrivateFile(path, maximumBytes)
  if (file === undefined || file.contents.length < 1 || file.contents.length > maximumBytes) {
    throw new HostAuthorityError('unavailable')
  }
  assertWindowsHostPrivatePathEvidence(file.evidence, 'file', userSid)
  return Buffer.from(file.contents)
}

function privateFilePath(root: string, path: string, filename: string): boolean {
  return windowsRoot(path) && path === win32.join(root, 'identity', filename)
}

function loadOwnedTrustFromPrivateFiles(
  config: WindowsDesktopHostPrivateFileConfig,
  userSid: string,
  bindings: WindowsHostRegistrationFileBindings,
): WindowsOwnedTrust {
  const deviceIndexKey = ownedPrivateFile(bindings, config.deviceIndexKeyPath, 32, userSid)
  if (deviceIndexKey.length !== 32) throw new HostAuthorityError('unavailable')
  const keyring = ownedPrivateFile(bindings, config.accountKeyringPath, 16 * 1024, userSid)
  const privateKey = ownedPrivateFile(bindings, config.installationPrivateKeyPath, 16 * 1024, userSid)
  let accountAccessKeyring: string
  try {
    accountAccessKeyring = new TextDecoder('utf-8', { fatal: true }).decode(keyring)
  } catch {
    throw new HostAuthorityError('unavailable')
  }
  return validateOwnedTrust(config, {
    deviceIndexKey,
    accountAccessKeyring,
    installationPrivateKey: privateKey,
  })
}

/**
 * Assemble the Windows Host with local Profile availability independent of migration support.
 * Migration capabilities remain absent until a Windows-native journal and import target are wired.
 * @param config - Explicit Windows paths, release trust anchors, and in-memory private identity.
 * @param clock - Clock used for authorization and Profile registry timestamps.
 * @param dependencies - Optional native loaders, transport, and Profile worker factory.
 * @returns Started Host owned by the caller; rejects invalid trust or failed startup.
 */
export async function startWindowsDesktopHostApplication(
  config: WindowsDesktopHostConfig,
  clock: HostClock = { now: Date.now },
  dependencies: StartWindowsDesktopHostApplicationDependencies = {},
): Promise<WindowsDesktopHostApplication> {
  validatePublicConfig(config)
  const trust = validateOwnedTrust(config, config)
  return startWindowsDesktopHostApplicationWithTrust(config, () => trust, clock, dependencies)
}

/**
 * Start from ACL-pinned files without ever placing private material in environment variables.
 * Private identity reads occur only after exclusive Host ownership has been acquired.
 * @param config - Explicit Windows configuration naming the exact private identity files.
 * @param clock - Clock used for authorization and Profile registry timestamps.
 * @param dependencies - Optional native loaders, transport, and Profile worker factory.
 * @returns Started Host owned by the caller; rejects invalid files, trust, or startup failures.
 */
export async function startWindowsDesktopHostApplicationFromPrivateFiles(
  config: WindowsDesktopHostPrivateFileConfig,
  clock: HostClock = { now: Date.now },
  dependencies: StartWindowsDesktopHostApplicationDependencies = {},
): Promise<WindowsDesktopHostApplication> {
  validatePublicConfig(config)
  if (!privateFilePath(config.root, config.deviceIndexKeyPath, 'device-index-key.v1')
    || !privateFilePath(config.root, config.accountKeyringPath, 'account-access-keyring.v2.json')
    || !privateFilePath(config.root, config.installationPrivateKeyPath, 'installation-private-key.pem')) {
    throw new HostAuthorityError('invalid_input')
  }
  return startWindowsDesktopHostApplicationWithTrust(
    config,
    (userSid, bindings) => loadOwnedTrustFromPrivateFiles(config, userSid, bindings),
    clock,
    dependencies,
  )
}

async function startWindowsDesktopHostApplicationWithTrust(
  config: WindowsDesktopHostBaseConfig,
  loadTrust: (userSid: string, bindings: WindowsHostRegistrationFileBindings) => WindowsOwnedTrust,
  clock: HostClock,
  dependencies: StartWindowsDesktopHostApplicationDependencies,
): Promise<WindowsDesktopHostApplication> {
  const diagnostics = createHostDiagnostics({ root: config.root })
  const readRuntimeVersion = dependencies.readDshRuntimeVersion ?? readDshAppVersion
  let pinnedNative: ReturnType<typeof loadPinnedWindowsVaultNativeModule> | undefined
  /* v8 ignore next 3 -- the signed native addon loader is exercised by the Windows platform lane. */
  const loadKoffi = () => Promise.resolve(
    pinnedNative ??= loadPinnedWindowsVaultNativeModule(config.nativeModule),
  )
  const nativeOptions = {
    platform: config.platform ?? process.platform,
    arch: config.arch ?? process.arch,
    loadKoffi,
  }
  /* v8 ignore next 5 -- the signed native adapter is exercised by the Windows platform lane. */
  const attestListener: ProfileListenerAttestor = await (
    dependencies.loadProfileListenerAttestor
      ?? (() => loadWindowsProfileListenerAttestor({ ...nativeOptions, loadKoffi }))
  )()
  const projectOperationMemoryEnvironments = config.projectOperationMemoryEnvironmentsJson === undefined
    ? parseHostProjectMemoryEnvironments(JSON.stringify(config.projectOperationMemoryEnvironments ?? []))
    : parseHostProjectMemoryEnvironments(config.projectOperationMemoryEnvironmentsJson)
  const taskCoordinationEnvironments = parseHostTaskCoordinationEnvironments(config.taskCoordinationEnvironmentsJson
    ?? JSON.stringify(config.taskCoordinationEnvironments ?? []))
  const runtimeEntryOrigins = parseHostRuntimeEntryOriginsJson(config.runtimeEntryOriginsJson)
  if (runtimeEntryOrigins) assertRuntimeEntryOriginArtifacts(runtimeEntryOrigins.artifactPins)
  if (config.botGroupPublicKeyringsJson !== undefined && config.operationOriginKeyrings !== undefined) throw new HostAuthorityError('invalid_input')
  const operationOriginKeyrings = config.botGroupPublicKeyringsJson === undefined ? config.operationOriginKeyrings : (() => {
    if (Buffer.byteLength(config.botGroupPublicKeyringsJson) > 32768) throw new HostAuthorityError('invalid_input')
    const value: unknown = JSON.parse(config.botGroupPublicKeyringsJson)
    if (!Array.isArray(value) || value.length > 4) throw new HostAuthorityError('invalid_input')
    const keys = value.map(parseHostBotGroupPublicKeyring)
    if (new Set(keys.map(key => key.environmentId)).size !== keys.length) throw new HostAuthorityError('invalid_input')
    return keys
  })()
  const profileWorkerOptions = {
    ...(config.enablePrivateTwin === true ? { enablePrivateTwin: true } : {}),
    ...(runtimeEntryOrigins ? { runtimeEntryOrigins } : {}),
    taskCoordinationEnvironments,
    projectOperationMemoryEnvironments,
    ...(operationOriginKeyrings === undefined ? {} : { operationOriginKeyrings }),
    nodeExecutablePath: config.nodeExecutablePath,
    dshEntrypointPath: config.dshEntrypointPath,
    attestListener,
    readyTimeoutMs: config.profileReadyTimeoutMs,
    abortTimeoutMs: config.profileAbortTimeoutMs,
  }
  /* v8 ignore next 7 -- Windows path admission and the packaged child process run in the Windows platform lane. */
  const defaultProfileWorkerFactory = dependencies.createProfileWorkerFactory === undefined
    ? new DshWebProfileWorkerFactory(profileWorkerOptions)
    : undefined
  /* v8 ignore next 2 -- the production factory callback is exercised with Windows paths in the Windows platform lane. */
  const createProfileWorker = dependencies.createProfileWorkerFactory?.(profileWorkerOptions)
    ?? (spec => (defaultProfileWorkerFactory as DshWebProfileWorkerFactory).create(spec))
  const workers = new ProfileWorkerSupervisor(createProfileWorker)
  let memoryDatabases: ProjectOperationMemoryDatabases | undefined
  let state: {
    readonly host: DesktopHost
    readonly commandAuthority: SessionCommandAuthority
    readonly authority: HostControlAuthority
    readonly extensionOperations?: ProfileExtensionOperations
  } | undefined
  /* v8 ignore next -- the signed native adapter is exercised by the Windows platform lane. */
  const loadCancellation = dependencies.loadWorkerIoCancellation
    ?? (() => loadWindowsWorkerIoCancellation({ ...nativeOptions, loadKoffi }))
  /* v8 ignore next -- the signed native adapter is exercised by the Windows platform lane. */
  const loadCurrentUserSid = dependencies.loadCurrentUserSid
    ?? (() => loadWindowsCurrentUserSid({ ...nativeOptions, loadKoffi }))
  /* v8 ignore next 5 -- the signed native adapter is exercised by the Windows platform lane. */
  const loadRegistrationFileBindings = dependencies.loadRegistrationFileBindings
    ?? (() => loadWindowsHostRegistrationFileBindings({
      ...nativeOptions,
      loadKoffi,
    }))
  /* v8 ignore next -- the production transport default is exercised by the Windows platform lane. */
  const startTransport = dependencies.startTransport ?? startWindowsHostTransport
  const transport = await startTransport({
    ...(config.platform === undefined ? {} : { platform: config.platform }),
    ...(config.arch === undefined ? {} : { arch: config.arch }),
    installationId: config.installationId,
    endpointRegistrationId: config.endpointRegistrationId,
    installationPublicKey: config.installationPublicKey,
    executableSignatureDigest: config.executableSignatureDigest,
    registrationRoot: config.registrationRoot,
    processNonce: config.processNonce,
    workerEntry: config.workerEntry,
    workerGeneration: config.workerGeneration,
    diagnosticsRoot: config.root,
    allowedPublisherThumbprints: config.allowedPublisherThumbprints,
    allowedExecutableDigests: config.allowedDesktopExecutableDigests,
    nativeModule: config.nativeModule,
    maxCancelAttempts: config.maxCancelAttempts,
    waitForCancelRetry: config.waitForCancelRetry,
    startupDeadline: config.startupDeadline,
    exitWithoutHandleDeadline: config.exitWithoutHandleDeadline,
    sessionCleanupDeadline: config.sessionCleanupDeadline,
    processFallback: config.processFallback,
    ...(config.onFailure === undefined ? {} : { onFailure: config.onFailure }),
    initializeOwnedResources: ({ userSid, bindings }) => {
      const trust = loadTrust(userSid, bindings)
      const accountAccessVerifier = new DshAccountAccessTokenVerifier(trust.accountAccessKeyring, {
        now: () => clock.now(),
      })
      const memoryFiles = (profileId: string, role: ProjectOperationMemoryStoreRole) => {
        if (!registry.resolveProfile(profileId as never)) throw new HostAuthorityError('stale')
        const profileRoot = win32.join(config.root, 'profiles', profileId)
        return ProjectOperationMemoryDatabaseFiles.windows({
          ...projectOperationMemoryStoreLayout(role, profileRoot, (...parts) => win32.join(...parts)),
          profileId, installationId: config.installationId, publicKey: config.installationPublicKey,
          userSid, pid: process.pid, processNonce: config.processNonce, bindings,
        })
      }
      const databases = projectOperationMemoryDatabases(memoryFiles)
      memoryDatabases = databases
      const registryRoot = win32.join(config.root, 'registry')
      const registryFiles = createWindowsProfileRegistryFileAuthority({
        root: registryRoot,
        userSid,
        maximumSnapshotBytes: config.maximumRegistryBytes,
        bindings,
      })
      const registry = new ProfileRegistry({
        root: registryRoot,
        snapshotPath: win32.join(registryRoot, 'profiles.json'),
        deviceIndexKey: trust.deviceIndexKey,
        clock,
        prepareRoot: (root) => { registryFiles.prepareRoot(root) },
        loadSnapshot: path => registryFiles.loadSnapshot(path),
        persistSnapshot: (path, root, snapshot) => { registryFiles.persistSnapshot(path, root, snapshot) },
      })
      const claimMarker = new ProfileClaimMarker(new WindowsProfileClaimMarkerFiles({
        profilesRoot: win32.join(config.root, 'profiles'), userSid, bindings,
      }))
      const ensureWorker = async (profile: PersonProfileRecord): Promise<void> => {
        const prepared = prepareWindowsIsolatedProfile({
          root: config.root,
          profileId: profile.profileId,
          userSid,
          maximumManagedFileBytes: config.maximumManagedFileBytes,
          prepareMcpStorage: config.maximumExtensionReceiptBytes !== undefined,
          bindings,
        })
        if (claimMarker.pending(profile.profileId)) throw new HostAuthorityError('unavailable')
        await workers.ensure({
          profileId: profile.profileId,
          // Same admission rule as the Unix composition: only verified Account Profiles may serve twin.
          ...(profile.kind === 'account' ? { allowPrivateTwin: true as const } : {}),
          profileRoot: prepared.profileRoot,
          credentialHandle: profile.keyHandle,
          pluginRoots: prepared.pluginRoots,
        })
      }
      const host = new DesktopHost({
        registry,
        clock,
        runtimeGeneration: config.runtimeGeneration,
        verifyAccountAccessToken: token => accountAccessVerifier.verify(token),
        verifySlarkAccountAccessToken: (token, expected) => accountAccessVerifier.verifySlarkFederated(token, expected),
        activateProfileView: profileId => workers.activate(profileId),
        ensureProfileWorker: ensureWorker,
      })
      const commandAuthority = new SessionCommandAuthority(new WindowsHostJournal({
        root: win32.join(config.root, 'control'),
        userSid,
        maximumJournalBytes: config.maximumJournalBytes,
        bindings,
      }), clock)
      const mcp = config.maximumExtensionReceiptBytes === undefined ? undefined : new ProfileMcpExecutor({
        storage: new WindowsMcpStorage({
          userSid, bindings, profileRoot: profileId => win32.join(config.root, 'profiles', profileId),
        }),
        reload: (profileId, signal, entryIds, guard, removedIds) => reloadProfileMcpRuntime({
          workers,
          resolveProfile: id => registry.resolveProfile(id as never),
          ensureWorker,
        }, profileId, signal, entryIds, guard, removedIds),
      })
      // REQ-20261010-0013: the sealed bundled pnpm enables the Windows plugin channel; the native
      // ACL channel (userSid + bindings) replaces every posix uid/mode check in the executors.
      const pnpmEntrypointPath = config.pnpmEntrypointPath
      let plugin: ProfilePluginExecutor | undefined
      if (mcp !== undefined && pnpmEntrypointPath !== undefined) {
        const windowsFiles = { userSid, bindings }
        const requiredProfile = (profileId: string): PersonProfileRecord => {
          const profile = registry.resolveProfile(profileId as never)
          if (!profile) throw new HostAuthorityError('stale')
          return profile
        }
        const profileRoot = (profileId: string): string => {
          requiredProfile(profileId)
          return win32.join(config.root, 'profiles', profileId)
        }
        const controlRoot = win32.join(config.root, 'control')
        const webRoot = (root: string): string => win32.join(root, 'profiles', 'web')
        // REQ-20261028-0021: this startup runs from verified bytes staged outside any package
        // directory, so the app-boot default that resolves `../package.json` from its own module
        // URL finds no manifest and every bundle peer check fails. Read the running dsh app's
        // version from its own manifest next to the entrypoint and pass it explicitly.
        const dshRuntimeVersion = readRuntimeVersion(config.dshEntrypointPath)
        const loadComposition = (root: string) => {
          const loaded = loadProfileDirectory('dsh', webRoot(root), config.dshEntrypointPath,
            { runtimeVersion: dshRuntimeVersion })
          const homePatch = win32.join(root, 'cordis.patch.yml')
          /* v8 ignore next -- ensureWorker materializes homePatch before any authorized extension operation. */
          const overlays = existsSync(homePatch) ? loadOverlayPatches('dsh', homePatch) : []
          return { loaded, overlays }
        }
        const bundledCatalog = BundledPluginCatalog.tryLoad(config.bundledPluginsRoot, 0)
        // Windows keeps the same reviewed declaration as macOS; only the file evidence differs.
        let botPolicies: BotUpgradePolicies | undefined
        if (bundledCatalog && config.bundledPluginsRoot) {
          try {
            botPolicies = BotUpgradePolicies.loadWindows(windowsFiles, config.bundledPluginsRoot, bundledCatalog)
          } catch (error) {
            // REQ-20261214-0016: 静默吞掉这个异常会让所有升级只看到 profile_upgrade_policy_unavailable。
            console.warn(`[dsh-host] bot upgrade policy unavailable: ${error instanceof Error ? error.message : 'unknown'}`)
            botPolicies = undefined
          }
        } else {
          console.warn(`[dsh-host] bot upgrade policy skipped: catalog=${Boolean(bundledCatalog)} root=${Boolean(config.bundledPluginsRoot)}`)
        }
        const commandBase = {
          nodeExecutablePath: config.nodeExecutablePath,
          dshEntrypointPath: config.dshEntrypointPath,
          pnpmEntrypointPath,
          controlRoot,
          uid: 0,
          windows: windowsFiles,
        }
        const runPlugin = (
          root: string, spec: string, context: ExtensionExecutionContext,
          action?: 'repair' | 'remove',
        ): Promise<void> => {
          if (action === undefined) { context.guard(); context.signal.throwIfAborted() }
          const archivePath = action === undefined ? bundledCatalog?.archiveFor(spec, webRoot(root)) : undefined
          return runProfilePluginCommand({
            ...commandBase, profileRoot: root, spec,
            signal: context.signal, guard: context.guard,
            ...(action ? { action } : {}),
            ...(archivePath ? { archivePath } : {}),
            ...(action === undefined && context.buildApproval ? { allowBuild: context.buildApproval.buildKey } : {}),
          })
        }
        const reactivatePlugin = async (
          profileId: string,
          expected: Parameters<typeof waitForPluginRuntime>[1],
          context: ExtensionExecutionContext,
          absent: Parameters<typeof waitForPluginRuntime>[3] = [],
          disabled: Parameters<typeof waitForPluginRuntime>[4] = [],
        ): Promise<void> => {
          context.guard(); context.signal.throwIfAborted()
          const profile = requiredProfile(profileId)
          await workers.dispose(profileId)
          context.guard(); context.signal.throwIfAborted()
          await ensureWorker(profile)
          context.guard(); context.signal.throwIfAborted()
          await waitForPluginRuntime(await workers.activate(profileId), expected, context.signal, absent, disabled)
        }
        plugin = new ProfilePluginExecutor({
          uid: 0,
          windows: windowsFiles,
          inspectScripts: (packageName, spec) => inspectPluginScripts({ packageName, spec }),
          togglePlan: (profileId, packageName, enabled, patch) => {
            const { loaded, overlays } = loadComposition(profileRoot(profileId))
            return planPluginToggle(loaded.layers, patch, overlays, packageName, enabled)
          },
          repair: (root, packageName, context) => runPlugin(root, packageName, context, 'repair'),
          remove: (root, packageName, context) => runPlugin(root, packageName, context, 'remove'),
          acknowledgeRemoval: (profileId, ids, context) => reactivatePlugin(profileId, [], context, ids),
          acknowledgeToggle: (profileId, plan, context) =>
            reactivatePlugin(profileId, plan.expected, context, [], plan.disabled),
          resolve: profileRoot,
          ...(bundledCatalog === undefined ? {} : {
            upgradePlan: async (profileId: string, packageName: string, spec: string, patch: string,
              originalDependency: string, repairLegacySource?: true) => {
              const requested = parseBundledPluginSpec(spec)
              const policy = botPolicies?.target(spec)
              if (packageName !== 'ds-bot' || requested?.name !== packageName || !policy) throw Error('profile_upgrade_policy_unavailable')
              const plugin = bundledCatalog.get(requested.name, requested.version)
              if (!plugin) throw Error('bundled_plugin_unavailable')
              const profile = requiredProfile(profileId)
              const root = profileRoot(profileId)
              const web = webRoot(root)
              const rollback = repairLegacySource && !originalDependency.startsWith('file:.bundled-plugins/')
                ? await verifyWindowsLegacyBundledBotSource(windowsFiles, bundledCatalog, web, originalDependency)
                : await verifyWindowsProfileRollbackArchive(windowsFiles, web, originalDependency, packageName, true)
              if (!botPolicies?.allows(policy, rollback.spec, rollback.digest)) throw Error('profile_upgrade_source_unsupported')
              await assertWindowsPluginTreeCapturable(windowsFiles, win32.join(web, 'node_modules', packageName))
              const { loaded, overlays } = loadComposition(root)
              // REQ-20261214-0016: 只要目标 bundle 还在组合里就允许升级；其它 bundle 的兼容性
              // 问题（例如 Windows profile 里的旧 dsh-worktable）不应当卡住 ds-bot 的升级。
              if (loaded.skippedBundles.some(skipped => skipped.packageName === packageName)) {
                appendFileSync(join(tmpdir(), 'dsh-runtime-incompatible.log'),
                  `${new Date().toISOString()} pid=${process.pid} target_skipped=${packageName}:${
                    loaded.skippedBundles.find(skipped => skipped.packageName === packageName)?.reason ?? 'unknown'
                  }\n`)
                throw Error('plugin_bundle_missing')
              }
              if (loaded.skippedBundles.length) {
                appendFileSync(join(tmpdir(), 'dsh-runtime-incompatible.log'),
                  `${new Date().toISOString()} pid=${process.pid} other_skipped_bundles=${
                    loaded.skippedBundles.map(skipped => `${skipped.packageName}:${skipped.reason}`).join('||')
                  }\n`)
              }
              const plan = await prepareBundledPluginUpgrade(bundledCatalog, plugin, loaded.layers, patch, overlays, 'ds-bot-settings-seat-v1')
              const document = parseDocument(plan.patch)
              if (document.errors.length || document.warnings.length) throw Error('invalid_patch')
              const local = document.toJSON() as ProfileLayer['patches']
              const layers = loaded.layers.map(layer => layer.packageName === packageName ? { ...layer, patches: plan.patches } : layer)
              // macOS 同样把 ui-settings-general 视为“仅禁用共享席位”的已审核行，Windows 需要一致。
              const sharedDisabled = new Set(['ui-settings-general'])
              const actual = pluginBundleEntries(layers, [...local, ...overlays], packageName, sharedDisabled).map(row => row.entryId.slice('include:'.length)).sort()
              if (JSON.stringify(actual) !== JSON.stringify([...plugin.entryIds].sort())) throw Error('plugin_entry_conflict')
              void profile
              return { patch: plan.patch, rollback: { spec: rollback.spec, digest: rollback.digest } }
            },
            bundledPlugin: (name: string, version: string) => {
              const entry = bundledCatalog.get(name, version)
              return entry && { entryIds: entry.entryIds, dependency: bundledDependencySpec(entry.sha256) }
            },
            composedEntryIds: (profileId: string) => {
              const { loaded, overlays } = loadComposition(profileRoot(profileId))
              return composedEntryIds(loaded.layers, [...loaded.patches, ...overlays])
            },
          }),
          install: async (root, spec, context) => {
            await runPlugin(root, spec, context)
            linkBundledPluginPeerPackages(webRoot(root), config.dshEntrypointPath)
          },
          acknowledge: async (profileId, packageName, context) => {
            // REQ-20261028-0021: the worker's plugin manager rewrites the Profile manifest while
            // it settles after an install, so the composition can momentarily lack the package the
            // manifest check just confirmed. Only the composition read retries — re-running the
            // worker reactivation would kill the worker before it can settle.
            // REQ-20261028-0021: the worker's plugin manager drops bundles it cannot resolve while
            // it relinks node_modules, so on a cold machine the composition can stay incomplete
            // for minutes. Wait within the operation's own lifetime instead of failing the
            // install at 90 seconds.
            const deadline = Date.now() + 300_000
            let expected: Parameters<typeof reactivatePlugin>[1] | undefined
            for (;;) {
              context.guard(); context.signal.throwIfAborted()
              try {
                const { loaded, overlays } = loadComposition(profileRoot(profileId))
                expected = pluginBundleEntries(loaded.layers, [...loaded.patches, ...overlays], packageName,
                  packageName === 'ds-bot' ? new Set(['ui-settings-general']) : undefined)
                break
              } catch (error) {
                if (!(error instanceof Error && error.message === 'plugin_bundle_missing') || Date.now() >= deadline) throw error
                await new Promise<void>((resolve) => { setTimeout(resolve, 200) })
              }
            }
            await reactivatePlugin(profileId, expected, context)
          },
        })
      }
      const extensionExecutor = mcp === undefined
        ? undefined
        : new ProfileExtensionExecutor(mcp, undefined, plugin)
      const extensionOperations = extensionExecutor && config.maximumExtensionReceiptBytes !== undefined
        ? new ProfileExtensionOperations(new WindowsExtensionReceipts({
          root: win32.join(config.root, 'control'), userSid, bindings, maximumBytes: config.maximumExtensionReceiptBytes,
        }), extensionExecutor, clock, diagnostics) : undefined
      const remoteSession = (profileId: string, command: Parameters<typeof executeRemoteSessionCommand>[0]['command'], signal: AbortSignal) =>
        executeRemoteSessionCommand({ authority: commandAuthority, workers, profileId, command, signal })
      const authority = new HostControlAuthority({
        identity: {
          hostInstanceId: config.hostInstanceId,
          installationId: config.installationId,
          installationPublicKey: config.installationPublicKey,
          installationPrivateKey: trust.installationPrivateKey,
          processNonce: config.processNonce,
          executableSignatureDigest: config.executableSignatureDigest,
          runtimeGeneration: config.runtimeGeneration,
          schemaGeneration: config.schemaGeneration,
        },
        host,
        taskCoordinationEnvironments,
        taskCoordinationReceiver: profileId => workers.taskCoordinationReceiver(profileId),
        // The shared HostControlAuthority owns the profile.private_twin frame and capability
        // advertisement; Windows only has to supply the receiver, exactly like the Unix startup.
        ...(config.enablePrivateTwin === true
          ? { privateTwinWorkerReceiver: workers.privateTwinWorkerReceiver.bind(workers) } : {}),
        ...(runtimeEntryOrigins ? { runtimeEntryOrigins, runtimeEntryKeyrings: operationOriginKeyrings ?? [],
          runtimeEntryReceiver: (profileId: string) => workers.taskCoordinationReceiver(profileId),
          runtimeEntryProfileRoot: (profileId: string) => {
            if (!registry.resolveProfile(profileId as never)) throw new HostAuthorityError('stale')
            const profileRoot = win32.join(config.root, 'profiles', profileId)
            assertWindowsHostPrivatePathEvidence(bindings.ensurePrivateDirectory(
              profileRoot, windowsHostPrivateSecurityDescriptor(userSid)), 'directory', userSid)
            return profileRoot
          },
        } : {}),
        ...databases.services(
          { installationId: config.installationId, publicKey: config.installationPublicKey },
          projectOperationMemoryEnvironments,
        ),
        createTwinBindingReceiptStore: (profileId) => {
          if (!registry.resolveProfile(profileId as never)) throw new HostAuthorityError('stale')
          return new TwinBindingReceipts({ profileId, installationId: config.installationId,
            publicKey: config.installationPublicKey,
            file: createWindowsTwinBindingReceiptFile(
              win32.join(config.root, 'profiles', profileId, 'twin-binding-receipts'), userSid, bindings) })
        },
        createSkillHubPackageStore: createSkillHubPackageStoreFactory((profileId) => {
          /* v8 ignore next -- authorization just resolved this Profile; only concurrent removal reaches this guard. */
          if (!registry.resolveProfile(profileId as never)) throw new HostAuthorityError('stale')
          const packagesRoot = win32.join(config.root, 'profiles', profileId, 'skillhub-packages')
          assertWindowsHostPrivatePathEvidence(bindings.ensurePrivateDirectory(
            packagesRoot, windowsHostPrivateSecurityDescriptor(userSid)), 'directory', userSid)
          return packagesRoot
        }),
        diagnostics,
        ...collaborationWorkerReaders(workers),
        nativeRoomPreparationReceiver: workers.nativeRoomPreparationReceiver.bind(workers),
        rootAnalysisSupported: true,
        rootCaptureSupported: true,
        rootAnalysisRecoverySupported: true,
        sourceAnalysisRecoverySupported: true,
        sourceLiveResumeSupported: true,
        rootLookupSupported: true,
        rootPendingLookupSupported: true,
        rootLiveResumeSupported: true,
        collaborationAnalysis: (profileId, command, signal) => workers.collaborationAnalysis(profileId, command, signal),
        ...rootWorkerOperations(workers),
        collaborationDeliveryReceiver: profileId => workers.collaborationDeliveryReceiver(profileId),
        remoteSession,
        remoteBotChatSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotRoomSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotRoomAttachmentSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotAttachmentSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotRoomUpdateSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotChannelMirrorMutationSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotSettingsUpdateSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotGeneralSettingsUpdateSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotProvidersMutationSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotConnectorsMutationSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotFeedbackClearSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotSecretsMutationSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotCapabilityLibraryMutationSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotDeleteSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotDuplicateSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotCreateSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotScheduleMutationSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotMemoryMutationSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotUpdateMutationSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteBotRoomLifecycleSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiAssetGzipSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotRoomsSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotRoomHistorySupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotRoomDetailsSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotSettingsSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotMemorySupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotRoomMemorySupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotSchedulesSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotScheduleHistorySupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotAboutSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotUsageSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotGeneralSettingsSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotProvidersSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotConnectorsSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotFeedbackSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotSecretsSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotCapabilityLibrarySupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotFoldersSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotAvatarSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotAttachmentPreviewSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiBotAttachmentDownloadSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiRead: (profileId, endpoint, payload, signal) => workers.remoteUiRead(profileId, endpoint, payload, signal),
        remoteUiItemChunksSupported: dependencies.createProfileWorkerFactory === undefined,
        remoteUiStream: (profileId, endpoint, payload, signal, itemChunks) =>
          workers.remoteUiStream(profileId, endpoint, payload, signal, itemChunks),
        ...(mcp && extensionOperations && extensionExecutor ? { extensions: {
          operations: extensionOperations,
          kinds: plugin ? ['plugin', 'mcp'] as const : ['mcp'] as const,
          ...(plugin ? { pluginRemove: true, pluginUpdate: true, pluginToggle: true } : {}),
          mcpRemove: true, mcpUpdate: true,
          inventory: (profileId: string, kind: HostExtensionKind, signal?: AbortSignal, versions?: boolean) =>
            extensionExecutor.inventory(profileId, kind, signal, versions),
        } } : {}),
        profilePersistenceGeneration: () => 1,
        now: () => clock.now(),
      })
      state = { host, commandAuthority, authority, ...(extensionOperations ? { extensionOperations } : {}) }
    },
    openSession: (ownerId, signal) => {
      if (state === undefined) throw new HostAuthorityError('unavailable')
      return state.authority.openSession(ownerId, signal)
    },
    quiesceOwnedResources: async () => {
      // A completed connection is not the end of the Host process: the transport injects this
      // extension surface once, so disposing it here would reject every later install, update or
      // toggle with `unavailable` while inventory kept working (REQ-20261212-0007).
      try { await state?.extensionOperations?.quiesce() } finally { await workers.disposeAll() }
      await memoryDatabases?.close()
    },
  }, { loadCancellation, loadCurrentUserSid, loadRegistrationFileBindings })
  if (state === undefined) {
    await transport.close().catch(() => undefined)
    throw new HostAuthorityError('unavailable')
  }
  return {
    host: state.host,
    workers,
    commandAuthority: state.commandAuthority,
    transport,
    close: () => transport.close(),
  }
}
