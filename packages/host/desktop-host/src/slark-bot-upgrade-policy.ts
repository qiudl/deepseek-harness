import { ProfileUpgradeFailure } from './profile-upgrade-failure.ts'
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BundledPlugin, BundledPluginCatalog } from './bundled-plugins.ts'
import { parseBundledPluginSpec } from './bundled-plugins.ts'
import {
  assertWindowsExtensionDirectory,
  readWindowsExtensionStateFile,
  type WindowsExtensionFiles,
} from './windows-extension-files.ts'

const sha256 = /^[0-9a-f]{64}$/u
const semver = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u
/** One reviewed data adapter bound to immutable source and target archives, never a script supplied by a renderer. */
export interface BotUpgradePolicy {
  readonly policy: 'ds-bot-v1'
  readonly plugin: BundledPlugin
  readonly sources: readonly Readonly<{ version: string; sha256: string }>[]
}

/** Slark's embedding-owned Bot migration declarations, separate from the package installation catalog. */
export class BotUpgradePolicies {
  private constructor(private readonly policies: readonly BotUpgradePolicy[]) {}

  /**
   * Load a bounded declaration from the same trusted embedding directory as the package catalog.
   * @param root Trusted bundle-catalog resource directory.
   * @param uid Embedding owner; root-owned signed application resources are also accepted.
   * @param catalog Already-validated embedding package catalog.
   * @returns Exact supported paths; missing or invalid resources throw without changing a Profile.
   */
  static load(root: string, uid: number, catalog: BundledPluginCatalog): BotUpgradePolicies {
    // POSIX owner channel: the signed resource directory and the declaration file carry uid/mode.
    const directory = lstatSync(root)
    if (!directory.isDirectory() || directory.isSymbolicLink() || ![uid, 0].includes(directory.uid)
      || (directory.mode & 0o022) !== 0) throw new ProfileUpgradeFailure('invalid_bot_upgrade_policy')
    const fd = openSync(join(root, 'profile-upgrades.v1.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let raw: unknown
    try {
      const before = fstatSync(fd)
      if (!before.isFile() || before.nlink !== 1 || ![uid, 0].includes(before.uid) || (before.mode & 0o022) !== 0
        || before.size < 1 || before.size > 65_536) throw new ProfileUpgradeFailure('invalid_bot_upgrade_policy')
      const bytes = readFileSync(fd), after = fstatSync(fd)
      if (bytes.length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs
        || after.ctimeMs !== before.ctimeMs) throw new ProfileUpgradeFailure('invalid_bot_upgrade_policy')
      raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    } catch { throw new ProfileUpgradeFailure('invalid_bot_upgrade_policy') } finally { closeSync(fd) }
    return BotUpgradePolicies.fromDeclaration(raw, catalog)
  }

  /**
   * Validate one already-read declaration; the caller supplies the platform-specific file evidence.
   * @param raw Parsed declaration JSON.
   * @param catalog Already-validated embedding package catalog.
   * @returns Exact supported upgrade paths, or throws without touching a Profile.
   */
  static fromDeclaration(raw: unknown, catalog: BundledPluginCatalog): BotUpgradePolicies {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ProfileUpgradeFailure('invalid_bot_upgrade_policy')
    const value = raw as Record<string, unknown>
    if (Object.keys(value).sort().join(',') !== 'schemaVersion,upgrades' || value.schemaVersion !== 1
      || !Array.isArray(value.upgrades) || value.upgrades.length > 32) throw new ProfileUpgradeFailure('invalid_bot_upgrade_policy')
    const targets = new Set<string>()
    const policies = value.upgrades.map((input: unknown): BotUpgradePolicy => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ProfileUpgradeFailure('invalid_bot_upgrade_policy')
      const row = input as Record<string, unknown>
      if (Object.keys(row).sort().join(',') !== 'name,policy,sources,targetSha256,targetVersion'
        || row.policy !== 'ds-bot-v1' || row.name !== 'ds-bot' || typeof row.targetVersion !== 'string'
        || row.targetVersion.length > 64 || !semver.test(row.targetVersion)
        || typeof row.targetSha256 !== 'string' || !sha256.test(row.targetSha256)
        || !Array.isArray(row.sources) || !row.sources.length || row.sources.length > 32
        || targets.has(row.targetVersion)) throw new ProfileUpgradeFailure('invalid_bot_upgrade_policy')
      const plugin = catalog.get(row.name, row.targetVersion)
      if (!plugin || plugin.sha256 !== row.targetSha256) throw new ProfileUpgradeFailure('invalid_bot_upgrade_policy')
      const sourceDigests = new Set<string>()
      const sources = row.sources.map((input: unknown) => {
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ProfileUpgradeFailure('invalid_bot_upgrade_policy')
        const source = input as Record<string, unknown>
        if (Object.keys(source).sort().join(',') !== 'sha256,version' || typeof source.version !== 'string'
          || source.version.length > 64 || !semver.test(source.version) || typeof source.sha256 !== 'string'
          || !sha256.test(source.sha256) || sourceDigests.has(source.sha256) || source.sha256 === plugin.sha256) {
          throw new ProfileUpgradeFailure('invalid_bot_upgrade_policy')
        }
        sourceDigests.add(source.sha256)
        return Object.freeze({ version: source.version, sha256: source.sha256 })
      })
      targets.add(row.targetVersion)
      return Object.freeze({ policy: 'ds-bot-v1', plugin, sources: Object.freeze(sources) })
    })
    return new BotUpgradePolicies(Object.freeze(policies))
  }

  /**
   * Load the same declaration from a Windows embedding resource directory, where the ACL evidence
   * stands in for POSIX owner bits.
   * @param channel Native ACL bindings and expected owner.
   * @param root Trusted bundle-catalog resource directory.
   * @param catalog Already-validated embedding package catalog.
   */
  static loadWindows(channel: WindowsExtensionFiles, root: string, catalog: BundledPluginCatalog): BotUpgradePolicies {
    assertWindowsExtensionDirectory(channel, root)
    let text: string | null
    try {
      text = readWindowsExtensionStateFile(channel, join(root, 'profile-upgrades.v1.json'), 65_536, 'invalid_bot_upgrade_policy')
    } catch { throw new ProfileUpgradeFailure('invalid_bot_upgrade_policy') }
    if (text === null) throw new ProfileUpgradeFailure('invalid_bot_upgrade_policy')
    let raw: unknown
    try { raw = JSON.parse(text) } catch { throw new ProfileUpgradeFailure('invalid_bot_upgrade_policy') }
    return BotUpgradePolicies.fromDeclaration(raw, catalog)
  }

  /**
   * Resolve an explicitly declared target; package version alone never implies a migration path.
   * @param spec Exact bundled source requested through the Host.
   * @returns Catalog-bound migration policy, or undefined for unsupported sources or targets.
   */
  target(spec: string): BotUpgradePolicy | undefined {
    const requested = parseBundledPluginSpec(spec)
    return requested && this.policies.find(policy => policy.plugin.name === requested.name && policy.plugin.version === requested.version)
  }

  /**
   * Match a historical archive verified independently against its installed tree.
   * @param target Policy returned by this declaration owner.
   * @param sourceSpec Verified historical bundled identity.
   * @param sourceDigest Verified historical archive SHA-256.
   * @returns Whether this exact source-to-target path is declared supported.
   */
  allows(target: BotUpgradePolicy, sourceSpec: string, sourceDigest: string): boolean {
    if (!this.policies.includes(target)) return false
    const source = parseBundledPluginSpec(sourceSpec)
    return source?.name === target.plugin.name
      && target.sources.some(row => row.version === source.version && row.sha256 === sourceDigest)
  }
}

/** Resolve a requested bundled Bot and its declared upgrade policy.
 * @param catalog Active embedding catalog.
 * @param policies Optional embedding upgrade declarations.
 * @param packageName Requested Profile package name.
 * @param spec Requested bundled target.
 * @returns Catalog archive and policy for the declared target.
 */
export function resolveBundledBotUpgrade(catalog: BundledPluginCatalog, policies: BotUpgradePolicies | undefined,
  packageName: string, spec: string): { plugin: BundledPlugin; policy: BotUpgradePolicy } {
  const requested = parseBundledPluginSpec(spec)
  const policy = policies?.target(spec)
  if (packageName !== 'ds-bot' || requested?.name !== packageName || !policy) throw Error('profile_upgrade_policy_unavailable')
  const plugin = catalog.get(requested.name, requested.version)
  if (!plugin) throw Error('bundled_plugin_unavailable')
  return { plugin, policy }
}
