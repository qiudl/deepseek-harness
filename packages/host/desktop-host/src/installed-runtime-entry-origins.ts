import { isAbsolute, join, normalize } from 'node:path'
import {
  parseHostRuntimeEntryOriginsConfiguration,
  type HostRuntimeEntryOriginsConfiguration,
} from '@deepseek-ai/dsh-host-control-protocol'
import { assertRuntimeEntryOriginArtifacts } from './account-runtime-entry-origin.ts'
import { verifyProfileRollbackArchive } from './bundled-plugin-recovery.ts'
import { readExtensionStateFile } from './posix-extension-files.ts'

type Pin = HostRuntimeEntryOriginsConfiguration['artifactPins'][number]
type ResolveProfileOrigins = (profileRoot: string) => Promise<HostRuntimeEntryOriginsConfiguration | undefined>

const sha256 = /^[a-f0-9]{64}$/u
const version = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/u
function fields(value: unknown, keys: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join() !== keys) throw Error('invalid_runtime_entry_bootstrap')
  return value as Record<string, unknown>
}
function filePins(value: unknown, pathKey: 'path' | 'relativePath'): Pin[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) throw Error('invalid_runtime_entry_bootstrap')
  const seen = new Set<string>()
  return value.map((item) => {
    const row = fields(item, pathKey + ',sha256')
    const path = row[pathKey]
    if (typeof path !== 'string' || !path || !path.isWellFormed() || Buffer.byteLength(path) > 1536
      || /[\x00-\x1f\x7f\\]/u.test(path) || normalize(path) !== path
      || (pathKey === 'path' ? !isAbsolute(path) : isAbsolute(path) || path.split('/').some(p => !p || p === '.' || p === '..'))
      || typeof row.sha256 !== 'string' || !sha256.test(row.sha256) || seen.has(path)) throw Error('invalid_runtime_entry_bootstrap')
    seen.add(path)
    return { path, sha256: row.sha256 }
  })
}

/** Project the signed macOS boot policy onto the exact bundled DS-Bot installed in a Profile. */
export function installedRuntimeEntryOrigins(raw: string | undefined, uid: number): {
  static?: HostRuntimeEntryOriginsConfiguration
  forProfile?: ResolveProfileOrigins
} {
  if (raw === undefined) return {}
  if (Buffer.byteLength(raw) > 65_536) throw Error('invalid_runtime_entry_bootstrap')
  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== 'object' || !('schemaVersion' in value) || value.schemaVersion !== 2) {
    const fixed = parseHostRuntimeEntryOriginsConfiguration(value)
    assertRuntimeEntryOriginArtifacts(fixed.artifactPins)
    return { static: fixed }
  }

  const hasHistory = Object.hasOwn(value, 'historicalCompositionDigests')
  const historyKey = hasHistory ? ',historicalCompositionDigests' : ''
  const bundle = fields(value, 'compositionDigest' + historyKey + ',implementationDigest,plugin,runtimeArtifactPins,schemaVersion')
  const plugin = fields(bundle.plugin, 'archiveSha256,artifactPins,packageName,packageVersion,sourceSha')
  const { packageName, packageVersion, archiveSha256, sourceSha } = plugin
  if (packageName !== 'ds-bot' || typeof packageVersion !== 'string' || packageVersion.length > 64 || !version.test(packageVersion)
    || typeof archiveSha256 !== 'string' || !sha256.test(archiveSha256)
    || typeof sourceSha !== 'string' || !/^[a-f0-9]{40}$/u.test(sourceSha)) throw Error('invalid_runtime_entry_bootstrap')
  const runtimePins = filePins(bundle.runtimeArtifactPins, 'path')
  const pluginPins = filePins(plugin.artifactPins, 'relativePath')
  const requiredFiles = ['package.json', 'index.js',
    'src/host/project-operation-native-entry.js', 'src/host/project-operation-journal.js']
  if (runtimePins.length + pluginPins.length > 64 || requiredFiles.some(path => !pluginPins.some(pin => pin.path === path)))
    throw Error('invalid_runtime_entry_bootstrap')
  const { implementationDigest, compositionDigest } = bundle
  // Validate the worker's version-one format before initially advertising native support.
  const boot = parseHostRuntimeEntryOriginsConfiguration({
    schemaVersion: 1, implementationDigest, compositionDigest,
    ...(hasHistory ? { historicalCompositionDigests: bundle.historicalCompositionDigests } : {}),
    artifactPins: [...runtimePins, ...pluginPins.map(pin => ({ ...pin, path: join('/ds-bot', pin.path) }))],
  })

  return { async forProfile(profileRoot) {
    const webRoot = join(profileRoot, 'profiles', 'web')
    const expectedDependency = 'file:.bundled-plugins/' + archiveSha256 + '.tgz'
    try {
      const manifest: unknown = JSON.parse(readExtensionStateFile(join(webRoot, 'package.json'), uid, 1_048_576,
        'unsafe_plugin_state') ?? 'null')
      if (!manifest || typeof manifest !== 'object' || !('dependencies' in manifest)
        || !manifest.dependencies || typeof manifest.dependencies !== 'object'
        || !('ds-bot' in manifest.dependencies) || manifest.dependencies['ds-bot'] !== expectedDependency) return undefined
      const verified = await verifyProfileRollbackArchive(webRoot, expectedDependency, packageName, uid, true)
      if (verified.spec !== 'bundled:ds-bot@' + packageVersion || verified.digest !== archiveSha256) return undefined
      const packageRoot = join(webRoot, 'node_modules', packageName)
      const origins = parseHostRuntimeEntryOriginsConfiguration({
        schemaVersion: 1, implementationDigest, compositionDigest,
        ...(boot.historicalCompositionDigests ? { historicalCompositionDigests: boot.historicalCompositionDigests } : {}),
        artifactPins: [...runtimePins, ...pluginPins.map(pin => ({ ...pin, path: join(packageRoot, pin.path) }))],
      })
      assertRuntimeEntryOriginArtifacts(origins.artifactPins)
      return origins
    } catch {
      // An unavailable or drifted plugin cannot supply native evidence. The Profile can still start.
      return undefined
    }
  } }
}
