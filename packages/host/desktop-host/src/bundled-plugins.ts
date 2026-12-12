import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

/** Embedding-owned plugin archives the Host may install without network access. */
export interface BundledPlugin {
  readonly name: string
  readonly version: string
  readonly file: string
  readonly sha256: string
  /** Root entry IDs the bundle patch inserts; an existing row with the same ID is a conflict. */
  readonly entryIds: readonly string[]
}

const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u
// Prerelease pins are exact (the catalog also pins sha256), so the strict core triplet plus an
// optional prerelease suffix is accepted; build metadata stays rejected.
const version = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u
const bundledSpec = new RegExp('^bundled:((?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*)@'
  + '((?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?)$', 'u')
const archiveName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.tgz$/u
const sha256 = /^[0-9a-f]{64}$/u
const entryId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const MAX_CATALOG_BYTES = 65_536
// macOS keeps 34 versioned pins for recovery and adds one plugin for the private Workbench pilot.
const MAX_CATALOG_PLUGINS = 35
const MAX_ARCHIVE_BYTES = 33_554_432
/** Profile-owned, content-addressed archive directory relative to `profiles/web`. */
export const BUNDLED_ARCHIVE_DIRECTORY = '.bundled-plugins'

/** @param sha256 Archive digest. @returns Profile-relative dependency pnpm records for a materialized archive. */
export function bundledDependencySpec(sha256: string): string {
  return `file:${BUNDLED_ARCHIVE_DIRECTORY}/${sha256}.tgz`
}

/** @param spec Package source. @returns Exact bundled identity, or undefined for every other source. */
export function parseBundledPluginSpec(spec: string): { name: string; version: string } | undefined {
  const [, name, exactVersion] = (spec.length <= 256 ? bundledSpec.exec(spec) : null) ?? []
  return name && exactVersion ? { name, version: exactVersion } : undefined
}

function trustedEmbeddingPath(path: string, directory: boolean, uid: number): void {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) throw Error('unsafe_bundled_plugins')
  // POSIX ownership and mode evidence; Windows embedding roots are ACL-protected install directories.
  if (process.platform !== 'win32'
    && ((stat.uid !== uid && stat.uid !== 0) || (stat.mode & 0o022) !== 0)) throw Error('unsafe_bundled_plugins')
}

function parse(value: unknown): BundledPlugin[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid_bundled_plugins')
  const catalog = value as Record<string, unknown>
  if (Object.keys(catalog).sort().join(',') !== 'plugins,schemaVersion' || catalog.schemaVersion !== 1
    || !Array.isArray(catalog.plugins) || !catalog.plugins.length || catalog.plugins.length > MAX_CATALOG_PLUGINS) throw Error('invalid_bundled_plugins')
  const identities = new Set<string>(); const files = new Set<string>(); const digests = new Set<string>()
  return catalog.plugins.map((raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('invalid_bundled_plugins')
    const row = raw as Record<string, unknown>
    if (Object.keys(row).sort().join(',') !== 'entryIds,file,name,repository,sha256,sourceSha,version'
      || typeof row.name !== 'string' || row.name.length > 214 || !packageName.test(row.name)
      || typeof row.version !== 'string' || !version.test(row.version)
      || identities.has(`${row.name}@${row.version}`)
      || typeof row.file !== 'string' || !archiveName.test(row.file) || files.has(row.file)
      || typeof row.sha256 !== 'string' || !sha256.test(row.sha256) || digests.has(row.sha256)
      || typeof row.repository !== 'string' || !row.repository.startsWith('https://')
      || typeof row.sourceSha !== 'string' || !/^[0-9a-f]{40}$/u.test(row.sourceSha)
      || !Array.isArray(row.entryIds) || row.entryIds.length > 32
      || row.entryIds.some(id => typeof id !== 'string' || !entryId.test(id))) throw Error('invalid_bundled_plugins')
    identities.add(`${row.name}@${row.version}`); files.add(row.file); digests.add(row.sha256)
    return { name: row.name, version: row.version, file: row.file, sha256: row.sha256, entryIds: [...row.entryIds as string[]] }
  })
}

/** Read-only catalog of embedding archives; every archive is re-hashed before it is copied. */
export class BundledPluginCatalog {
  private constructor(private readonly root: string, private readonly uid: number, private readonly plugins: readonly BundledPlugin[]) {}

  /**
   * @param root Absolute embedding directory holding `catalog.v1.json` and archives.
   * @param uid Host owner; embedding files may be owned by it or by root, but never group/world writable.
   * @returns Validated catalog; archives are verified lazily at materialization.
   */
  static load(root: string, uid: number): BundledPluginCatalog {
    if (!isAbsolute(root)) throw Error('unsafe_bundled_plugins')
    trustedEmbeddingPath(root, true, uid)
    const path = join(root, 'catalog.v1.json')
    trustedEmbeddingPath(path, false, uid)
    const bytes = readFileSync(path)
    if (!bytes.length || bytes.length > MAX_CATALOG_BYTES) throw Error('invalid_bundled_plugins')
    return new BundledPluginCatalog(root, uid, parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))))
  }

  /**
   * @param root Configured embedding directory, if any. @param uid Host owner.
   * @returns Catalog, or undefined when absent or damaged: a bad embedding disables `bundled:` sources but never the Host.
   */
  static tryLoad(root: string | undefined, uid: number): BundledPluginCatalog | undefined {
    if (root === undefined) return undefined
    try { return BundledPluginCatalog.load(root, uid) } catch { return undefined }
  }

  /** @returns Exact catalog row for an identity, or undefined. */
  get(name: string, exactVersion: string): BundledPlugin | undefined {
    return this.plugins.find(plugin => plugin.name === name && plugin.version === exactVersion)
  }

  /** @param name Declared package name. @param spec Manifest dependency source. @returns Exact catalog archive identity, or undefined. */
  getForDependency(name: string, spec: unknown): BundledPlugin | undefined {
    return this.plugins.find(plugin => plugin.name === name && spec === bundledDependencySpec(plugin.sha256))
  }

  /** Locate an explicit legacy ds-bot dependency in this Slark embedding's shipped catalogs.
   * @param dependency Profile manifest dependency.
   * @param webRoot Authorized Profile web root for resolving the dependency.
   * @returns The current catalog identity and bytes rehashed from the shipped source, if recognized.
   */
  legacyBotArchive(dependency: string, webRoot: string): { plugin: BundledPlugin; bytes: Buffer } | undefined {
    if (!dependency.startsWith('file:') || dependency.includes('\0')) return
    const path = resolve(webRoot, dependency.slice(5))
    const plugin = this.plugins.find(row => row.name === 'ds-bot' && row.file === basename(path))
    if (!plugin) return
    let adjacentCatalog: BundledPluginCatalog | undefined
    if (path !== join(this.root, plugin.file)) {
      const runtime = dirname(this.root)
      const resources = dirname(runtime)
      const defaults = join(resources, 'dsh-default-plugins')
      if (basename(this.root) !== 'private-twin-plugins' || basename(runtime) !== 'dsh-runtime'
        || basename(resources) !== 'Resources' || basename(dirname(resources)) !== 'Contents'
        || path !== join(defaults, plugin.file) || realpathSync(defaults) !== defaults) return
      adjacentCatalog = BundledPluginCatalog.load(defaults, this.uid)
    }
    const prior = (adjacentCatalog ?? this).get(plugin.name, plugin.version)
    if (!prior || prior.file !== plugin.file || prior.sha256 !== plugin.sha256 || realpathSync(path) !== path) return
    return { plugin, bytes: (adjacentCatalog ?? this).readArchive(prior) }
  }

  /** @param plugin Catalog-owned row. @returns Re-hashed embedding archive bytes without writing Profile files. */
  readArchive(plugin: BundledPlugin): Buffer {
    if (this.get(plugin.name, plugin.version) !== plugin) throw Error('invalid_bundled_plugins')
    trustedEmbeddingPath(this.root, true, this.uid)
    const source = join(this.root, plugin.file)
    trustedEmbeddingPath(source, false, this.uid)
    const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const before = fstatSync(fd)
      // POSIX ownership and mode evidence; the embedding root is an ACL-protected install
      // directory on Windows, where libuv reports every writable file as mode 0666.
      if (!before.isFile() || (process.platform !== 'win32'
        && (![this.uid, 0].includes(before.uid) || (before.mode & 0o022) !== 0))
        || before.size < 1 || before.size > MAX_ARCHIVE_BYTES) throw Error('unsafe_bundled_plugins')
      const bytes = Buffer.alloc(before.size)
      let offset = 0
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
        if (!count) throw Error('bundled_plugin_digest_mismatch')
        offset += count
      }
      const after = fstatSync(fd)
      const current = lstatSync(source)
      if (!bytes.length || bytes.length > MAX_ARCHIVE_BYTES
        || before.size !== bytes.length || before.size !== after.size || before.mtimeMs !== after.mtimeMs
        || before.ctimeMs !== after.ctimeMs || current.isSymbolicLink() || current.dev !== after.dev
        || current.ino !== after.ino || current.mode !== after.mode
        || createHash('sha256').update(bytes).digest('hex') !== plugin.sha256) throw Error('bundled_plugin_digest_mismatch')
      return bytes
    } finally { closeSync(fd) }
  }

  /**
   * Copy one verified archive into `<webRoot>/.bundled-plugins/<sha256>.tgz` without replacing existing content.
   * @param plugin Catalog row. @param webRoot Selected `profiles/web` directory owned by the Host user.
   * @returns Absolute Profile-owned archive path whose content equals the catalog digest.
   */
  materialize(plugin: BundledPlugin, webRoot: string): string {
    return this.copy(plugin, webRoot)
  }

  /**
   * @param spec Confirmed package source. @param webRoot Selected `profiles/web` directory.
   * @returns Materialized archive for a `bundled:` source, or undefined for every other source.
   */
  archiveFor(spec: string, webRoot: string): string | undefined {
    const bundled = parseBundledPluginSpec(spec)
    if (!bundled) return undefined
    const plugin = this.get(bundled.name, bundled.version)
    if (!plugin) throw Error('bundled_plugin_unavailable')
    return this.copy(plugin, webRoot)
  }

  private copy(plugin: BundledPlugin, webRoot: string): string {
    if (this.get(plugin.name, plugin.version) !== plugin || !isAbsolute(webRoot)) throw Error('invalid_bundled_plugins')
    const bytes = this.readArchive(plugin)
    const directory = join(webRoot, BUNDLED_ARCHIVE_DIRECTORY)
    try { mkdirSync(directory, { mode: 0o700 }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const stat = lstatSync(directory)
    // The destination lives under the Host-verified private web root; Windows reports mode 0666
    // for writable directories, so ownership and mode bits are POSIX-only evidence there.
    if (stat.isSymbolicLink() || !stat.isDirectory() || (process.platform !== 'win32'
      && (stat.uid !== this.uid || (stat.mode & 0o022) !== 0))) throw Error('unsafe_bundled_plugins')
    const target = join(directory, `${plugin.sha256}.tgz`)
    try {
      const existing = lstatSync(target)
      if (existing.isSymbolicLink() || !existing.isFile()
        || (process.platform !== 'win32' && existing.uid !== this.uid)
        || createHash('sha256').update(readFileSync(target)).digest('hex') !== plugin.sha256) throw Error('bundled_plugin_conflict')
      return target
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const temporary = join(directory, `.${randomUUID()}.partial`)
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    let published = false
    try {
      try { writeFileSync(fd, bytes); fsyncSync(fd) } finally { closeSync(fd) }
      renameSync(temporary, target); published = true
      // Directory fsync orders the durable rename on POSIX filesystems; Windows has no
      // directory-handle fsync, and the ACL-anchored parent chain covers the publication.
      if (process.platform !== 'win32') {
        const handle = openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW)
        try { fsyncSync(handle) } finally { closeSync(handle) }
      }
    } finally { if (!published) unlinkSync(temporary) }
    return target
  }
}
