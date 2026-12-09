/** Owner-only readers for active JSONL session generations. */
import { constants } from 'node:fs'
import { lstat, open, readFile, readdir, realpath } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { SessionId, type SessionHeader } from '@deepseek-ai/dsh-session/types'
import type { SessionInspection, SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import { SessionPersistenceRevision, SessionFormatUnsupportedError } from '@deepseek-ai/dsh-session-persistence'
import { createSessionFormatCatalogWithChildren, historicalSessionFormatCatalog, sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import { historicalChildCatalogSource } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import type { SessionFormatArtifact, SessionFormatHeader, SessionFormatJsonObject } from '@deepseek-ai/dsh-session-format'
import { parseGenerationLogFilename, scanLog } from './format.ts'
import { LEASE_FILENAME } from './lease-filename.ts'
import { createZstdFrameDecoder, decompressZstdFrame, scanZstdFrames } from './zstd.ts'
import {
  migrationSourceInventoryDigest,
  type MigrationExportSource,
  type MigrationOwnerStateBundle,
} from './migration-export.ts'

const MAX_LOG_BYTES = 256 * 1024 * 1024

/** Count and aggregate byte limits for a local Session preview. */
export type SessionReadLimits = Readonly<{ maxSessions: number; maxBytes: number }>
/** Parsed Session events and an opaque revision, kept inside the storage owner. */
export type StoredSessionInspection = Readonly<{
  inspection: SessionInspection
  revision: ReturnType<typeof SessionPersistenceRevision>
}>
type Stored = Readonly<{
  path: string
  header: SessionHeader
  sizeBytes: number
}> & StoredSessionInspection
type HistoricalStored = Readonly<{
  path: string
  header: SessionFormatHeader
  artifact: SessionFormatArtifact
  plaintext: Buffer
  sizeBytes: number
  revision: ReturnType<typeof SessionPersistenceRevision>
}>

function physicalRevision(stat: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) {
  return SessionPersistenceRevision([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'))
}

/** Schema owners decode their own documents; this adapter assembles the mandatory migration set. */
export class SchemaAwareMigrationOwnerStateSource {
  constructor(private readonly readers: {
    settings(signal?: AbortSignal): Promise<unknown>
    credentials(signal?: AbortSignal): Promise<unknown>
    workspace(signal?: AbortSignal): Promise<unknown>
    profile(signal?: AbortSignal): Promise<unknown>
  }) {}

  /**
   * Read and validate the complete owner-state document set.
   * @param signal - cancellation shared with each schema-owned reader.
   * @returns the canonical four-document migration bundle.
   */
  async read(signal?: AbortSignal): Promise<MigrationOwnerStateBundle> {
    signal?.throwIfAborted()
    const [settings, credentials, workspace, profile] = await Promise.all([
      this.readers.settings(signal), this.readers.credentials(signal),
      this.readers.workspace(signal), this.readers.profile(signal),
    ])
    const state: MigrationOwnerStateBundle = {
      version: 1,
      documents: [
        { kind: 'settings', schemaVersion: 1, value: settings },
        { kind: 'credentials', schemaVersion: 1, value: credentials },
        { kind: 'workspace', schemaVersion: 1, value: workspace },
        { kind: 'profile', schemaVersion: 1, value: profile },
      ],
    }
    migrationSourceInventoryDigest([], state)
    return state
  }
}

/** Production source adapter; it follows no links and decodes through the package-owned JSONL parser. */
export class FileJsonlMigrationExportSource implements MigrationExportSource {
  private readonly reader: FileJsonlSessionReader

  constructor(
    root: string,
    expectedUid: number,
    private readonly ownerState: { read(signal?: AbortSignal): Promise<MigrationOwnerStateBundle> },
  ) {
    this.reader = new FileJsonlSessionReader(root, expectedUid)
  }

  async inventoryDigest(signal?: AbortSignal): Promise<string> {
    const [snapshots, ownerState] = await Promise.all([
      this.listSnapshots(signal), this.readOwnerState(signal),
    ])
    return migrationSourceInventoryDigest(snapshots, ownerState)
  }

  async readOwnerState(signal?: AbortSignal): Promise<MigrationOwnerStateBundle> {
    return structuredClone(await this.ownerState.read(signal))
  }

  async listSnapshots(signal?: AbortSignal): Promise<SessionPersistenceSnapshot[]> {
    return (await this.reader.scan(signal)).map(row => ({ header: structuredClone(row.header), revision: row.revision }))
  }

  async inspect(id: ReturnType<typeof SessionId>, signal?: AbortSignal): Promise<SessionInspection> {
    const rows = (await this.reader.scan(signal)).filter(row => row.header.id === id)
    if (rows.length !== 1) throw new Error('migration_source_not_found')
    return structuredClone(rows[0]?.inspection as SessionInspection)
  }

  async readStoredRevision(
    id: ReturnType<typeof SessionId>,
    signal?: AbortSignal,
  ): Promise<ReturnType<typeof SessionPersistenceRevision> | undefined> {
    const rows = (await this.reader.scan(signal)).filter(row => row.header.id === id)
    return rows[0]?.revision
  }
}

/**
 * Read session inspections for a Host-owned preview without materializing owner state or a successor generation.
 * The inspections contain raw local events and must be projected before crossing the Host boundary.
 * @param root - active session root selected by the authenticated Host.
 * @param expectedUid - system user that owns the source root and files.
 * @param limits - positive limits for selected sessions and their aggregate byte footprint.
 * @param signal - optional cancellation for the read.
 * @returns inspected events and opaque local revisions, sorted by session ID.
 */
export async function readStoredSessionInspections(
  root: string, expectedUid: number, limits: SessionReadLimits, signal?: AbortSignal,
): Promise<StoredSessionInspection[]> {
  if (!Number.isSafeInteger(limits.maxSessions) || limits.maxSessions < 1
    || !Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 1) {
    throw new Error('migration_export_source_invalid')
  }
  const rows = await new FileJsonlSessionReader(root, expectedUid).scan(signal, limits)
  return rows.map(({ inspection, revision }) => ({ inspection, revision }))
}

class FileJsonlSessionReader {
  private readonly root: string

  constructor(root: string, private readonly expectedUid: number) {
    this.root = resolve(root)
    if (!Number.isSafeInteger(expectedUid) || expectedUid < 0) throw new Error('migration_export_source_invalid')
  }

  async scan(signal?: AbortSignal, limits?: SessionReadLimits): Promise<Stored[]> {
    signal?.throwIfAborted()
    const root = await this.checkedDirectory(this.root)
    const pending: (Stored | HistoricalStored)[] = []
    let totalBytes = 0
    for (const project of await readdir(root, { withFileTypes: true })) {
      signal?.throwIfAborted()
      if (project.name === 'owner-state.json' && project.isFile() && !project.isSymbolicLink()) continue
      if (!project.isDirectory() || project.isSymbolicLink()) throw new Error('migration_export_source_unsafe')
      const projectPath = await this.checkedDirectory(join(root, project.name))
      for (const session of await readdir(projectPath, { withFileTypes: true })) {
        signal?.throwIfAborted()
        if (!session.isDirectory() || session.isSymbolicLink()) throw new Error('migration_export_source_unsafe')
        const sessionPath = await this.checkedDirectory(join(projectPath, session.name))
        const directoryNames = (await readdir(sessionPath)).sort()
        if (directoryNames.length === 0 && session.name === 'preset-user-default') continue
        const names = directoryNames.filter(name => name !== LEASE_FILENAME)
        const ordinaryGenerations = names.flatMap((name) => {
          const version = parseGenerationLogFilename(name, 'none')
          return version === undefined ? [] : [{ name, version }]
        })
        const compressedGenerations = names.flatMap((name) => {
          const version = parseGenerationLogFilename(name, 'zstd')
          return version === undefined ? [] : [{ name, version }]
        })
        const metadata = names.filter(name => name === 'migration-records.json')
        if (ordinaryGenerations.length + compressedGenerations.length + metadata.length !== names.length
          || ordinaryGenerations.length + compressedGenerations.length < 1
          || (ordinaryGenerations.length > 0 && compressedGenerations.length > 0)) {
          throw new Error('migration_export_source_unsafe')
        }
        for (const name of names) await this.checkedRegularFile(join(sessionPath, name))
        if (directoryNames.includes(LEASE_FILENAME)) await this.checkedLeaseFile(join(sessionPath, LEASE_FILENAME))
        const generations = ordinaryGenerations.length > 0 ? ordinaryGenerations : compressedGenerations
        const selected = generations.sort((left, right) => right.version - left.version)[0]
        /* v8 ignore next -- validation established a nonempty locally built array, with no async boundary before selection. */
        if (!selected) throw new Error('migration_export_source_unsafe')
        if (limits && pending.length >= limits.maxSessions) throw new Error('migration_export_source_too_large')
        const row = await this.readLog(join(sessionPath, selected.name), compressedGenerations.length > 0,
          selected.version, signal, limits && limits.maxBytes - totalBytes)
        totalBytes += row.sizeBytes
        pending.push(row)
      }
    }
    const ids = new Set<string>()
    for (const row of pending) {
      if (ids.has(row.header.id)) throw new Error('migration_source_duplicate')
      ids.add(row.header.id)
    }
    const childrenByParent = new Map<string, SessionFormatJsonObject[]>()
    for (const candidate of pending) {
      const parent = candidate.header.parentSession
      if (!parent) continue
      const child = 'artifact' in candidate
        ? historicalChildCatalogSource(candidate.artifact)
        : { childId: candidate.header.id, childCreatedAt: candidate.header.createdAt,
          descriptorCount: 0, descriptor: null }
      const children = childrenByParent.get(parent) ?? []
      children.push(child)
      childrenByParent.set(parent, children)
    }
    const rows: Stored[] = pending.map((row) => {
      signal?.throwIfAborted()
      if (!('artifact' in row)) return row
      const availableBytes = limits && limits.maxBytes - totalBytes + row.sizeBytes
      const normalized = this.upgradeForeignLog(row.plaintext, childrenByParent.get(row.header.id) ?? [], availableBytes)
      const sizeBytes = Math.max(row.sizeBytes, normalized.byteLength)
      totalBytes += sizeBytes - row.sizeBytes
      const decoded = scanLog(normalized)
      return { path: row.path, header: decoded.meta,
        inspection: { meta: decoded.meta, inheritedEventCount: decoded.inheritedEventCount, events: decoded.events },
        revision: row.revision, sizeBytes }
    })
    for (const row of pending) {
      signal?.throwIfAborted()
      if (physicalRevision(await lstat(row.path, { bigint: true })) !== row.revision) throw new Error('migration_source_changed')
    }
    return rows.sort((left, right) => left.header.id.localeCompare(right.header.id, 'en'))
  }

  private async readLog(
    path: string, zstd: boolean, generationVersion: number, signal?: AbortSignal, remainingBytes?: number,
  ): Promise<Stored | HistoricalStored> {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const before = await handle.stat({ bigint: true })
      if (!before.isFile() || before.uid !== BigInt(this.expectedUid) || (before.mode & 0o077n) !== 0n
        || before.nlink !== 1n || before.size < 1n || before.size > BigInt(MAX_LOG_BYTES)) {
        throw new Error('migration_export_source_unsafe')
      }
      signal?.throwIfAborted()
      let bytes: Buffer
      if (remainingBytes === undefined) {
        bytes = await readFile(handle)
      } else {
        if (before.size > BigInt(remainingBytes)) throw new Error('migration_export_source_too_large')
        bytes = Buffer.alloc(Number(before.size))
        let offset = 0
        while (offset < bytes.length) {
          signal?.throwIfAborted()
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
          if (bytesRead === 0) throw new Error('migration_source_changed')
          offset += bytesRead
        }
      }
      signal?.throwIfAborted()
      const after = await handle.stat({ bigint: true })
      if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
        || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
        throw new Error('migration_source_changed')
      }
      let plaintext = bytes
      if (zstd) {
        const frames = scanZstdFrames(bytes)
        if (frames.frames.length === 0 || frames.tornStart !== undefined
          || frames.frames.at(-1)?.end !== bytes.byteLength) throw new Error('migration_export_source_corrupt')
        const decodedFrames: Buffer[] = []
        let decodedBytes = 0
        if (remainingBytes === undefined) {
          const decoder = createZstdFrameDecoder()
          try {
            for (const frame of decoder.decode(bytes, frames.frames)) {
              signal?.throwIfAborted()
              decodedBytes += frame.byteLength
              if (decodedBytes > MAX_LOG_BYTES) throw new Error('migration_export_source_too_large')
              decodedFrames.push(Buffer.from(frame))
            }
          } finally { decoder.close() }
        } else {
          const cap = Math.min(MAX_LOG_BYTES, remainingBytes)
          for (const range of frames.frames) {
            signal?.throwIfAborted()
            if (decodedBytes >= cap) throw new Error('migration_export_source_too_large')
            const frame = await decompressZstdFrame(bytes.subarray(range.start, range.end), cap - decodedBytes)
              .catch((error: unknown) => {
                if (error instanceof Error && 'code' in error && error.code === 'ERR_BUFFER_TOO_LARGE') {
                  throw new Error('migration_export_source_too_large')
                }
                throw error
              })
            decodedBytes += frame.byteLength
            decodedFrames.push(frame)
          }
          signal?.throwIfAborted()
        }
        plaintext = Buffer.concat(decodedFrames, decodedBytes)
      }
      const sizeBytes = Math.max(bytes.byteLength, plaintext.byteLength)
      const newline = plaintext.indexOf(0x0A)
      let physicalHeader: { version?: unknown } | null
      try {
        physicalHeader = JSON.parse(plaintext.subarray(0, newline < 0 ? plaintext.length : newline).toString('utf8')) as { version?: unknown } | null
      } catch {
        throw new Error('migration_export_source_corrupt')
      }
      if (physicalHeader?.version !== generationVersion) throw new Error('migration_export_source_corrupt')
      let decoded: ReturnType<typeof scanLog>
      try {
        decoded = scanLog(plaintext)
        if (decoded.committedBytes !== plaintext.byteLength) {
          throw new Error('migration_export_source_corrupt')
        }
      } catch (error) {
        // Decision B (recommended default, owner-vetoable): a released foreign log
        // (v0/v1 physical, upstream-identical to the fork 0.1.2-era store) is read
        // through the build-static adjacent chain. Scope-bearing fork stores are
        // NOT upstream v0 and fail in the v0 codec's exact-keys check — that path
        // stays blocked pending decision A (P5 durable-scope routing, REQ-0019).
        if (!(error instanceof SessionFormatUnsupportedError)) throw error
        const artifact = this.restoreForeignLog(plaintext)
        return { path, header: artifact.header, artifact, plaintext, revision: physicalRevision(before), sizeBytes }
      }
      const revision = physicalRevision(before)
      return {
        path, header: decoded.meta,
        inspection: { meta: decoded.meta, inheritedEventCount: decoded.inheritedEventCount, events: decoded.events },
        revision, sizeBytes,
      }
    } finally {
      await handle.close()
    }
  }

  /** Translate a released foreign physical log to the current format buffer. */
  private restoreForeignLog(plaintext: Buffer): SessionFormatArtifact {
    const text = plaintext.toString('utf8')
    const lines = text.split('\n').filter(line => line.length !== 0)
    const firstLine = lines[0] as string
    const headerValue = JSON.parse(firstLine) as unknown
    const rowValues = lines.slice(1).map(line => JSON.parse(line) as unknown)
    const restore = historicalSessionFormatCatalog.createRestore(headerValue, {
      recovery: 'recoverable',
      validation: 'current',
    })
    for (const rowValue of rowValues) restore.decodeRow(rowValue)
    return restore.finish()
  }

  /** Convert only after the complete source inventory supplies child relationships. */
  private upgradeForeignLog(
    plaintext: Buffer, children: readonly SessionFormatJsonObject[], maxBytes?: number,
  ): Buffer {
    const lines = plaintext.toString('utf8').split('\n').filter(line => line.length !== 0)
    const restore = createSessionFormatCatalogWithChildren(children).createRestore(JSON.parse(lines[0] as string), {
      recovery: 'recoverable', validation: 'current',
    })
    for (const line of lines.slice(1)) restore.decodeRow(JSON.parse(line))
    const current = restore.finish()
    const header = JSON.stringify(
      sessionFormatCatalog.encodeCurrentHeader(current.header, current.inheritedEventCount),
    )
    const linesToEncode = [`${header}\n`]
    let size = Buffer.byteLength(header) + 1
    if (maxBytes !== undefined && size > maxBytes) throw new Error('migration_export_source_too_large')
    for (const event of current.events) {
      const line = `${JSON.stringify(sessionFormatCatalog.encodeCurrentEvent(event))}\n`
      size += Buffer.byteLength(line)
      if (maxBytes !== undefined && size > maxBytes) throw new Error('migration_export_source_too_large')
      linesToEncode.push(line)
    }
    return Buffer.from(linesToEncode.join(''), 'utf8')
  }

  private async checkedDirectory(path: string): Promise<string> {
    const metadata = await lstat(path)
    if (!metadata.isDirectory() || metadata.isSymbolicLink() || metadata.uid !== this.expectedUid
      || (metadata.mode & 0o077) !== 0) throw new Error('migration_export_source_unsafe')
    const canonicalRoot = path === this.root ? await realpath(path) : await realpath(this.root)
    const actual = await realpath(path)
    const within = relative(canonicalRoot, actual)
    if (path !== this.root && (!within || within === '..' || within.startsWith(`..${sep}`))) {
      throw new Error('migration_export_source_unsafe')
    }
    return actual
  }

  private async checkedRegularFile(path: string): Promise<void> {
    const metadata = await lstat(path)
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.uid !== this.expectedUid
      || metadata.nlink !== 1 || (metadata.mode & 0o077) !== 0) throw new Error('migration_export_source_unsafe')
  }

  private async checkedLeaseFile(path: string): Promise<void> {
    const metadata = await lstat(path)
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.uid !== this.expectedUid
      || metadata.nlink !== 1 || metadata.size !== 0 || (metadata.mode & 0o022) !== 0) {
      throw new Error('migration_export_source_unsafe')
    }
  }
}
