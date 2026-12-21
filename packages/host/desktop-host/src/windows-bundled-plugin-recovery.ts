import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { parseDocument } from 'yaml'
import { archiveInventory, type ArchiveFile } from './bundled-plugin-recovery.ts'
import { parseBundledPluginSpec, type BundledPluginCatalog } from './bundled-plugins.ts'
import { HostAuthorityError } from './types.ts'
import {
  assertWindowsExtensionDirectory,
  readWindowsExtensionPrivateBytes,
  readWindowsExtensionStateFile,
  type WindowsExtensionFiles,
} from './windows-extension-files.ts'

/**
 * Windows counterparts of the POSIX rollback-source verification: the same bounded archive
 * inventory and installed-tree comparison, with NTFS ACL evidence standing in for uid/mode and
 * without ever relaxing the integrity checks themselves.
 */
const MAX_ENTRIES = 8192
const MAX_BYTES = 128 * 1024 * 1024
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024

const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

function assertWithinBounds(root: string, path: string): void {
  const parts = relative(root, path).split(sep).filter(Boolean)
  if (parts.length > 64) throw new HostAuthorityError('runtime_incompatible')
}

async function verifyWindowsInstalledFiles(
  channel: WindowsExtensionFiles, root: string, expected: Map<string, ArchiveFile>,
): Promise<void> {
  const directories = new Set<string>()
  for (const path of expected.keys()) {
    const parts = path.split('/')
    for (let length = 1; length < parts.length; length++) directories.add(parts.slice(0, length).join('/'))
  }
  let entries = 0
  let bytes = 0
  const seen = new Set<string>()
  const visit = async (directory: string): Promise<void> => {
    assertWindowsExtensionDirectory(channel, directory)
    assertWithinBounds(root, directory)
    const path = relative(root, directory).split(sep).join('/')
    if (path && !directories.has(path)) throw new HostAuthorityError('runtime_incompatible')
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (++entries > MAX_ENTRIES) throw new HostAuthorityError('runtime_incompatible')
      const absolute = join(directory, entry.name)
      if (entry.isDirectory()) {
        await visit(absolute)
        continue
      }
      const name = relative(root, absolute).split(sep).join('/')
      const file = expected.get(name)
      if (!entry.isFile() || !file) throw new HostAuthorityError('runtime_incompatible')
      const content = readWindowsExtensionPrivateBytes(channel, absolute, file.size)
      if (!content) throw new HostAuthorityError('runtime_incompatible')
      bytes += content.length
      if (bytes > MAX_BYTES || content.length !== file.size || digest(content) !== file.digest) {
        throw new HostAuthorityError('runtime_incompatible')
      }
      seen.add(name)
    }
  }
  await visit(root)
  if (seen.size !== expected.size) throw new HostAuthorityError('runtime_incompatible')
}

/**
 * Verify a Profile-owned historical archive before considering it for rollback on Windows.
 * @param channel Native ACL bindings and expected owner.
 * @param webRoot Authorized Profile web root.
 * @param dependency Exact recorded file dependency.
 * @param packageName Installed bundle identity.
 * @param verifyInstalled Require the installed tree to match the archive before an upgrade.
 * @returns Exact historical bundled identity and archive digest.
 */
export async function verifyWindowsProfileRollbackArchive(
  channel: WindowsExtensionFiles, webRoot: string, dependency: string, packageName: string,
  verifyInstalled = false,
): Promise<{ spec: string; digest: string }> {
  try {
    const match = /^file:\.bundled-plugins\/([0-9a-f]{64})\.tgz$/u.exec(dependency)
    if (!match?.[1]) throw new HostAuthorityError('runtime_incompatible')
    const directory = join(webRoot, '.bundled-plugins')
    assertWindowsExtensionDirectory(channel, directory)
    const bytes = readWindowsExtensionPrivateBytes(channel, join(directory, `${match[1]}.tgz`), MAX_ARCHIVE_BYTES)
    if (!bytes || digest(bytes) !== match[1]) throw new HostAuthorityError('runtime_incompatible')
    const { files, metadata } = await archiveInventory(bytes, true)
    const manifest = metadata.get('package.json')
    if (!manifest) throw new HostAuthorityError('runtime_incompatible')
    const identity: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifest))
    if (!identity || typeof identity !== 'object' || Array.isArray(identity)) throw new HostAuthorityError('runtime_incompatible')
    const row = identity as Record<string, unknown>
    if (row.name !== packageName || typeof row.version !== 'string') throw new HostAuthorityError('runtime_incompatible')
    const spec = `bundled:${packageName}@${row.version}`
    if (!parseBundledPluginSpec(spec)) throw new HostAuthorityError('runtime_incompatible')
    if (verifyInstalled) await verifyWindowsInstalledFiles(channel, join(webRoot, 'node_modules', packageName), files)
    return { spec, digest: match[1] }
  } catch (error) {
    if (error instanceof HostAuthorityError) throw error
    // REQ-20261214-0016: 非 HostAuthorityError 会被归一成 runtime_incompatible，先留原因。
    console.warn(`[dsh-host] rollback archive check threw: ${error instanceof Error ? error.message : 'unknown'}`)
    throw new HostAuthorityError('runtime_incompatible')
  }
}

/**
 * Verify a legacy Bot source (pre-hash archive dependency) on Windows through the embedding
 * catalog and the Profile lockfile, exactly like the POSIX path.
 * @param channel Native ACL bindings and expected owner.
 * @param catalog Trusted embedding catalog.
 * @param webRoot Authorized Profile web root.
 * @param dependency Original manifest dependency.
 * @returns Exact bundled identity and the archive digest authorized for rollback.
 */
export async function verifyWindowsLegacyBundledBotSource(
  channel: WindowsExtensionFiles, catalog: BundledPluginCatalog, webRoot: string, dependency: string,
): Promise<{ spec: string; digest: string }> {
  try {
    const source = catalog.legacyBotArchive(dependency, webRoot)
    if (!source) throw new HostAuthorityError('runtime_incompatible')
    const lockText = readWindowsExtensionStateFile(channel, join(webRoot, 'pnpm-lock.yaml'), 16_777_216, 'unsafe_plugin_state')
    if (lockText === null) throw new HostAuthorityError('runtime_incompatible')
    const lock = parseDocument(lockText)
    if (lock.errors.length || lock.warnings.length || !['9', '9.0'].includes(String(lock.get('lockfileVersion')))
      || lock.getIn(['importers', '.', 'dependencies', 'ds-bot', 'specifier']) !== dependency) {
      throw new HostAuthorityError('runtime_incompatible')
    }
    const version = lock.getIn(['importers', '.', 'dependencies', 'ds-bot', 'version'])
    if (typeof version !== 'string' || !version.startsWith('file:')
      || version.slice(5).replaceAll('\\', '/') !== dependency.slice(5).replaceAll('\\', '/')) {
      throw new HostAuthorityError('runtime_incompatible')
    }
    const { files, metadata } = await archiveInventory(source.bytes, true)
    const manifest = metadata.get('package.json')
    if (!manifest) throw new HostAuthorityError('runtime_incompatible')
    const identity = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifest)) as Record<string, unknown>
    const { plugin } = source
    if (identity?.name !== plugin.name || identity.version !== plugin.version) throw new HostAuthorityError('runtime_incompatible')
    await verifyWindowsInstalledFiles(channel, join(webRoot, 'node_modules', 'ds-bot'), files)
    return { spec: `bundled:${plugin.name}@${plugin.version}`, digest: plugin.sha256 }
  } catch (error) {
    if (error instanceof HostAuthorityError) throw error
    throw new HostAuthorityError('runtime_incompatible')
  }
}

/**
 * Prove the installed plugin tree is capturable without following links or executing it, and bound
 * its size the way the POSIX snapshot does before an upgrade rewrites it.
 * @param channel Native ACL bindings and expected owner.
 * @param root Absolute installed plugin directory.
 */
export async function assertWindowsPluginTreeCapturable(channel: WindowsExtensionFiles, root: string): Promise<void> {
  let entries = 0
  let bytes = 0
  const visit = async (directory: string): Promise<void> => {
    assertWindowsExtensionDirectory(channel, directory)
    assertWithinBounds(root, directory)
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (++entries > MAX_ENTRIES) throw Error('unsafe_plugin_tree')
      const absolute = join(directory, entry.name)
      if (entry.isDirectory()) {
        await visit(absolute)
        continue
      }
      if (!entry.isFile()) throw Error('unsafe_plugin_tree')
      const content = readWindowsExtensionPrivateBytes(channel, absolute, MAX_ARCHIVE_BYTES)
      if (!content) throw Error('unsafe_plugin_tree')
      bytes += content.length
      if (bytes > MAX_BYTES) throw Error('unsafe_plugin_tree')
    }
  }
  await visit(root)
}

/**
 * Capture a bounded snapshot of an installed plugin tree for upgrade recovery, using ACL evidence
 * and per-file content digests in place of POSIX inode and mode records.
 * @param channel Native ACL bindings and expected owner.
 * @param root Absolute installed plugin directory.
 * @returns Private snapshot bytes and their SHA-256 digest.
 */
export async function captureWindowsPluginTree(
  channel: WindowsExtensionFiles, root: string,
): Promise<{ bytes: Buffer; digest: string }> {
  const entries: { path: string; kind: 'directory' | 'file'; size?: number; digest?: string }[] = []
  let total = 0
  const visit = async (directory: string): Promise<void> => {
    assertWindowsExtensionDirectory(channel, directory)
    assertWithinBounds(root, directory)
    const directoryPath = relative(root, directory).split(sep).join('/')
    if (directoryPath) entries.push({ path: directoryPath, kind: 'directory' })
    for (const name of (await readdir(directory)).sort()) {
      if (entries.length >= MAX_ENTRIES) throw Error('unsafe_plugin_tree')
      const absolute = join(directory, name)
      const relativePath = relative(root, absolute).split(sep).join('/')
      if (relativePath.length > 4096) throw Error('unsafe_plugin_tree')
      const info = await readdir(directory, { withFileTypes: true })
      const entry = info.find(candidate => candidate.name === name)
      if (!entry) throw Error('unsafe_plugin_tree')
      if (entry.isDirectory()) {
        await visit(absolute)
        continue
      }
      if (!entry.isFile()) {
        appendFileSync(join(tmpdir(), 'dsh-runtime-incompatible.log'),
          `${new Date().toISOString()} pid=${process.pid} capture_nonfile=${absolute}\n`)
        throw Error('unsafe_plugin_tree')
      }
      const content = readWindowsExtensionPrivateBytes(channel, absolute, MAX_BYTES - total)
      if (!content) {
        appendFileSync(join(tmpdir(), 'dsh-runtime-incompatible.log'),
          `${new Date().toISOString()} pid=${process.pid} capture_read_null=${absolute} total=${total} max=${MAX_BYTES - total}\n`)
        throw Error('unsafe_plugin_tree')
      }
      total += content.length
      if (total > MAX_BYTES) throw Error('unsafe_plugin_tree')
      entries.push({ path: relativePath, kind: 'file', size: content.length, digest: digest(content) })
    }
  }
  await visit(root)
  const bytes = Buffer.from(JSON.stringify({ version: 1, entries }), 'utf8')
  if (bytes.length > MAX_BYTES) throw Error('unsafe_plugin_tree')
  return { bytes, digest: digest(bytes) }
}
