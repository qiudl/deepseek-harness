import {
  chmod, copyFile, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, unlink, writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SESSION_FORMAT_VERSION, SessionId, SessionSeq, type SessionEvent, type SessionHeader,
} from '@deepseek-ai/dsh-session'
import { SessionFormatUnsupportedMigrationError } from '@deepseek-ai/dsh-session-format'
import { FileOwnerJsonlMigrationGenerationTarget } from '../src/migration-import.ts'
import {
  FileJsonlMigrationExportSource, readStoredSessionInspections, SchemaAwareMigrationOwnerStateSource,
} from '../src/migration-export-source.ts'
import * as sessionReader from '../src/migration-export-source.ts'
import { migrationSourceInventoryDigest, type MigrationOwnerStateBundle } from '../src/migration-export.ts'
import { compressZstdFrame } from '../src/zstd.ts'

const uid = process.getuid?.() ?? 0
const roots: string[] = []
const ownerState: MigrationOwnerStateBundle = {
  version: 1,
  documents: [
    { kind: 'settings', schemaVersion: 1, value: {} },
    { kind: 'credentials', schemaVersion: 1, value: { refs: {}, records: {} } },
    { kind: 'workspace', schemaVersion: 1, value: { grants: [] } },
    { kind: 'profile', schemaVersion: 1, value: { name: 'web', customPlugins: [] } },
  ],
}
const header: SessionHeader = {
  version: SESSION_FORMAT_VERSION,
  id: SessionId('export-source'),
  createdAt: 1,
  isSeeded: false,
}
const events: SessionEvent[] = [
  { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
  { type: 'turn/end', seq: SessionSeq(1), time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
]

afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

async function fixture(): Promise<{
  root: string
  project: string
  session: string
  log: string
  target: FileOwnerJsonlMigrationGenerationTarget
  source: FileJsonlMigrationExportSource
}> {
  const base = await tempRoot('dsh-migration-export-source-')
  const target = new FileOwnerJsonlMigrationGenerationTarget(base, uid, 4)
  const active = await target.activePersistenceConfig()
  await target.importOwnerState(4, ownerState)
  await target.importSession(4, header, events)
  const project = join(active.root, '_no-cwd')
  const session = join(project, header.id)
  const log = join(session, `session.v${SESSION_FORMAT_VERSION}.jsonl`)
  return {
    root: active.root,
    project,
    session,
    log,
    target,
    source: new FileJsonlMigrationExportSource(active.root, uid, { read: async () => ownerState }),
  }
}

async function manualLog(name: string, lines: readonly unknown[]): Promise<FileJsonlMigrationExportSource> {
  const root = await tempRoot('dsh-migration-export-manual-')
  const session = join(root, '_no-cwd', 'manual')
  await mkdir(session, { recursive: true, mode: 0o700 })
  await writeFile(join(session, name), lines.map(line => `${JSON.stringify(line)}\n`).join(''), { mode: 0o600 })
  return new FileJsonlMigrationExportSource(root, uid, { read: async () => ownerState })
}

describe('SchemaAwareMigrationOwnerStateSource', () => {
  it('reads the complete owner-owned schema set and validates it before publication', async () => {
    const readers = {
      settings: vi.fn(async () => ({ setting: true })),
      credentials: vi.fn<() => Promise<unknown>>(async () => ({ refs: {}, records: {} })),
      workspace: vi.fn(async () => ({ grants: ['/workspace'] })),
      profile: vi.fn(async () => ({ name: 'sdk', customPlugins: [] })),
    }
    const source = new SchemaAwareMigrationOwnerStateSource(readers)
    const state = await source.read()
    expect(state.version).toBe(1)
    expect(state.documents.map(document => document.kind)).toEqual([
      'settings', 'credentials', 'workspace', 'profile',
    ])
    expect(Object.values(readers).every(reader => reader.mock.calls.length === 1)).toBe(true)

    const controller = new AbortController()
    controller.abort()
    await expect(source.read(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })

    readers.credentials.mockResolvedValueOnce({ refs: [] })
    await expect(source.read()).rejects.toThrow(/owner_state_invalid/u)
  })
})

describe('FileJsonlMigrationExportSource', () => {
  it('reads the existing active generation through the target without creating Profile state', async () => {
    const base = await tempRoot('dsh-workbench-active-')
    const target = new FileOwnerJsonlMigrationGenerationTarget(base, uid, 4)
    const limits = { maxSessions: 1, maxBytes: 4096 }
    await expect(target.readActiveSessionInspections(limits)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(target.readActiveSessionInspections(limits, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    expect(await readdir(base)).toEqual([])

    const { root } = await target.activePersistenceConfig()
    await target.importSession(4, header, events)
    const rows = await target.readActiveSessionInspections(limits, new AbortController().signal)
    expect(rows).toMatchObject({ generation: 4, sessions: [{ inspection: { meta: { id: header.id }, events } }] })
    expect(await readdir(root)).toEqual(['_no-cwd'])
  })

  it('discards Session inspections when another writer switches the active generation', async () => {
    const { target } = await fixture()
    await target.prepareEmptyGeneration(5)
    const readSessions = sessionReader.readStoredSessionInspections
    vi.spyOn(sessionReader, 'readStoredSessionInspections').mockImplementationOnce(async (...args) => {
      const result = await readSessions(...args)
      await target.commitGeneration(4, 5)
      return result
    })
    await expect(target.readActiveSessionInspections({ maxSessions: 1, maxBytes: 4096 }))
      .rejects.toThrow(/source_changed/u)
    expect(await target.activeGeneration()).toBe(5)
  })

  it('reads all Session inspections without consulting owner state or changing generations', async () => {
    const { root, log, session } = await fixture()
    const logBytes = await readFile(log)
    const sessionFiles = (await readdir(session)).sort()
    const ownerStatePath = join(root, 'owner-state.json')
    const ownerStateSentinel = '{invalid owner state'
    await writeFile(ownerStatePath, ownerStateSentinel)

    const sessions = await readStoredSessionInspections(root, uid, { maxSessions: 1, maxBytes: logBytes.byteLength })
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.inspection).toMatchObject({ meta: { id: header.id }, events })
    expect(await readFile(log)).toEqual(logBytes)
    expect((await readdir(session)).sort()).toEqual(sessionFiles)
    expect(await readFile(ownerStatePath, 'utf8')).toBe(ownerStateSentinel)
  })

  it('refuses an excess Session count, combined source size, and cancelled reads', async () => {
    const { root, log, target } = await fixture()
    await target.importSession(4, { ...header, id: SessionId('export-second') }, events)
    const byteLength = (await stat(log)).size
    await expect(readStoredSessionInspections(root, uid, { maxSessions: 1, maxBytes: byteLength * 4 }))
      .rejects.toThrow(/source_too_large/u)
    await expect(readStoredSessionInspections(root, uid, { maxSessions: 2, maxBytes: byteLength }))
      .rejects.toThrow(/source_too_large/u)
    await expect(readStoredSessionInspections(root, uid, { maxSessions: 0, maxBytes: byteLength }))
      .rejects.toThrow(/source_invalid/u)
    const cancel = new AbortController()
    cancel.abort()
    await expect(readStoredSessionInspections(root, uid, { maxSessions: 2, maxBytes: byteLength * 4 }, cancel.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
  })

  it('accounts for decoded bytes and reads an installed-writer V3 fixture without a successor', async () => {
    const root = await tempRoot('dsh-workbench-read-v3-')
    const directory = join(root, '_no-cwd', 'fixture')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const path = join(directory, 'session.v3.jsonl.zstd')
    const bytes = await readFile(new URL('./fixtures/released-v3-old-writer.jsonl.zstd', import.meta.url))
    await writeFile(path, bytes, { mode: 0o600 })
    await expect(readStoredSessionInspections(root, uid, { maxSessions: 1, maxBytes: bytes.byteLength }))
      .rejects.toThrow(/source_too_large/u)
    const sessions = await readStoredSessionInspections(root, uid, { maxSessions: 1, maxBytes: 4 * 1024 * 1024 })
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.inspection.meta.version).toBe(SESSION_FORMAT_VERSION)
    expect(sessions[0]?.inspection.events.length).toBeGreaterThan(0)
    expect(await readFile(path)).toEqual(bytes)
    expect(await readdir(directory)).toEqual(['session.v3.jsonl.zstd'])
  })

  it('preserves the upstream V0 log when its event order cannot be migrated safely', async () => {
    const root = await tempRoot('dsh-workbench-read-v0-')
    const directory = join(root, '_no-cwd', 'fixture')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const path = join(directory, 'session.jsonl')
    const bytes = await readFile(new URL('./fixtures/released-v0-real-shapes.jsonl', import.meta.url))
    await writeFile(path, bytes, { mode: 0o600 })
    await expect(readStoredSessionInspections(root, uid, { maxSessions: 1, maxBytes: 4 * 1024 * 1024 }))
      .rejects.toBeInstanceOf(SessionFormatUnsupportedMigrationError)
    expect(await readFile(path)).toEqual(bytes)
    expect(await readdir(directory)).toEqual(['session.jsonl'])
  })

  it.each(['header', 'events'] as const)('charges historical %s that expand during normalization', async (part) => {
    const root = await tempRoot('dsh-workbench-normalize-')
    const record = { type: 'session', version: 0, id: 'legacy', createdAt: 1, delegationDepth: 0 }
    const records = part === 'header' ? [record] : [record, events[0]]
    const bytes = Buffer.from(records.map(value => `${JSON.stringify(value)}\n`).join(''))
    const directory = join(root, '_no-cwd', record.id)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await writeFile(join(directory, 'session.jsonl'), bytes, { mode: 0o600 })
    await expect(readStoredSessionInspections(root, uid, { maxSessions: 1, maxBytes: bytes.byteLength }))
      .rejects.toThrow(/source_too_large/u)
    const sessions = await readStoredSessionInspections(root, uid, { maxSessions: 1, maxBytes: 1024 })
    expect(sessions[0]?.inspection.meta).toMatchObject({ id: record.id, version: SESSION_FORMAT_VERSION })
  })

  it('charges successive compressed frames and rejects a damaged checksum below budget', async () => {
    const root = await tempRoot('dsh-workbench-multiframe-')
    const directory = join(root, '_no-cwd', 'fixture')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const log = join(directory, `session.v${SESSION_FORMAT_VERSION}.jsonl.zstd`)
    const first = `${JSON.stringify({ ...header, type: 'session', delegationDepth: 0 })}${' '.repeat(1024)}\n`
    const openingFrame = await compressZstdFrame(first)
    const eventFrame = await compressZstdFrame(`${JSON.stringify(events[0])}\n`)
    await writeFile(log, Buffer.concat([openingFrame, eventFrame]), { mode: 0o600 })
    await expect(readStoredSessionInspections(root, uid, { maxSessions: 1, maxBytes: Buffer.byteLength(first) }))
      .rejects.toThrow(/source_too_large/u)

    eventFrame[eventFrame.length - 1] = (eventFrame.at(-1) ?? 0) ^ 1
    await writeFile(log, Buffer.concat([openingFrame, eventFrame]))
    await expect(readStoredSessionInspections(root, uid, { maxSessions: 1, maxBytes: 4096 }))
      .rejects.toMatchObject({ code: expect.stringMatching(/^ZSTD_/u) })
  })

  it('preserves current-format parent and child identities alongside their events', async () => {
    const { source, target } = await fixture()
    const child = { ...header, id: SessionId('export-child'), parentSession: header.id }
    await target.importSession(4, child, events)
    const snapshots = await source.listSnapshots()
    expect(snapshots).toHaveLength(2)
    expect(snapshots.map(snapshot => snapshot.header.id).sort()).toEqual(['export-child', 'export-source'])
    expect(snapshots.find(snapshot => snapshot.header.id === child.id)?.header.parentSession).toBe(header.id)
    expect((await source.inspect(child.id)).events).toEqual(events)
    expect((await source.inspect(header.id)).events).toEqual(events)
  })
  it('reads stable snapshots, cloned owner state, inspections, revisions, and inventory digests', async () => {
    const { source, target } = await fixture()
    await target.importSession(4, { ...header, id: SessionId('a-first') }, [])
    const snapshots = await source.listSnapshots()
    expect(snapshots.map(snapshot => snapshot.header.id)).toEqual(['a-first', 'export-source'])
    expect((await source.inspect(header.id)).events).toEqual(events)
    expect(await source.readStoredRevision(header.id)).toBe(snapshots[1]?.revision)
    expect(await source.readStoredRevision(SessionId('missing'))).toBeUndefined()
    await expect(source.inspect(SessionId('missing'))).rejects.toThrow(/not_found/u)
    expect(await source.inventoryDigest()).toBe(migrationSourceInventoryDigest(snapshots, ownerState))
    const cloned = await source.readOwnerState()
    expect(cloned).toEqual(ownerState)
    expect(cloned).not.toBe(ownerState)
  })

  it('rejects invalid owner identities and duplicate session ids', async () => {
    expect(() => new FileJsonlMigrationExportSource('/tmp', -1, { read: async () => ownerState }))
      .toThrow(/source_invalid/u)
    expect(() => new FileJsonlMigrationExportSource('/tmp', 0.5, { read: async () => ownerState }))
      .toThrow(/source_invalid/u)

    const { root, session, log, source } = await fixture()
    const duplicate = join(root, 'other', 'duplicate')
    await mkdir(duplicate, { recursive: true, mode: 0o700 })
    await copyFile(log, join(duplicate, `session.v${SESSION_FORMAT_VERSION}.jsonl`))
    await chmod(join(duplicate, `session.v${SESSION_FORMAT_VERSION}.jsonl`), 0o600)
    await expect(source.listSnapshots()).rejects.toThrow(/source_duplicate/u)
    await expect(source.inspect(header.id)).rejects.toThrow(/source_duplicate/u)
    await expect(source.readStoredRevision(header.id)).rejects.toThrow(/source_duplicate/u)
    expect(await readdir(session)).toContain(`session.v${SESSION_FORMAT_VERSION}.jsonl`)
  })

  it('accepts the reserved empty preset directory and rejects unsafe directory entries', async () => {
    const accepted = await fixture()
    await mkdir(join(accepted.project, 'preset-user-default'), { mode: 0o700 })
    await expect(accepted.source.listSnapshots()).resolves.toHaveLength(1)

    const topFile = await fixture()
    await writeFile(join(topFile.root, 'rogue'), 'unsafe', { mode: 0o600 })
    await expect(topFile.source.listSnapshots()).rejects.toThrow(/source_unsafe/u)

    const projectLink = await fixture()
    const outside = await tempRoot('dsh-migration-export-outside-')
    await symlink(outside, join(projectLink.root, 'linked'))
    await expect(projectLink.source.listSnapshots()).rejects.toThrow(/source_unsafe/u)

    const sessionFile = await fixture()
    await writeFile(join(sessionFile.project, 'rogue'), 'unsafe', { mode: 0o600 })
    await expect(sessionFile.source.listSnapshots()).rejects.toThrow(/source_unsafe/u)

    const empty = await fixture()
    await mkdir(join(empty.project, 'empty'), { mode: 0o700 })
    await expect(empty.source.listSnapshots()).rejects.toThrow(/source_unsafe/u)
  })

  it('rejects mixed, missing, linked, permissive, and malformed generation files', async () => {
    const mixed = await fixture()
    await writeFile(join(mixed.session, 'session.jsonl.zstd'), 'unsafe', { mode: 0o600 })
    await expect(mixed.source.listSnapshots()).rejects.toThrow(/source_unsafe/u)

    const unexpected = await fixture()
    await writeFile(join(unexpected.session, 'unexpected'), 'unsafe', { mode: 0o600 })
    await expect(unexpected.source.listSnapshots()).rejects.toThrow(/source_unsafe/u)

    const linked = await fixture()
    await link(linked.log, join(linked.session, `session.v${SESSION_FORMAT_VERSION + 1}.jsonl`))
    await expect(linked.source.listSnapshots()).rejects.toThrow(/source_unsafe/u)

    const permissive = await fixture()
    await chmod(permissive.log, 0o644)
    await expect(permissive.source.listSnapshots()).rejects.toThrow(/source_unsafe/u)

    const empty = await fixture()
    await writeFile(empty.log, '')
    await expect(empty.source.listSnapshots()).rejects.toThrow(/source_unsafe/u)

    const corrupt = await fixture()
    await writeFile(corrupt.log, '{not-json}\n', { mode: 0o600 })
    await expect(corrupt.source.listSnapshots()).rejects.toThrow()

    const torn = await fixture()
    await writeFile(torn.log, `${await readFile(torn.log, 'utf8')}{"partial"`, { mode: 0o600 })
    await expect(torn.source.listSnapshots()).rejects.toThrow(/source_corrupt/u)

    const newline = await manualLog('session.jsonl', [])
    const newlineRoot = roots.at(-1)
    if (newlineRoot === undefined) throw new Error('missing test root')
    await writeFile(join(newlineRoot, '_no-cwd', 'manual', 'session.jsonl'), '\n', { mode: 0o600 })
    await expect(newline.listSnapshots()).rejects.toThrow(/corrupt/u)

    const permissiveRoot = await fixture()
    await chmod(permissiveRoot.root, 0o755)
    await expect(permissiveRoot.source.listSnapshots()).rejects.toThrow(/source_unsafe/u)
  })

  it('validates the optional lease file independently of immutable generations', async () => {
    const valid = await fixture()
    await writeFile(join(valid.session, 'session.lock'), '', { mode: 0o644 })
    await expect(valid.source.listSnapshots()).resolves.toHaveLength(1)

    const content = await fixture()
    await writeFile(join(content.session, 'session.lock'), 'locked', { mode: 0o644 })
    await expect(content.source.listSnapshots()).rejects.toThrow(/source_unsafe/u)

    const writable = await fixture()
    await writeFile(join(writable.session, 'session.lock'), '', { mode: 0o666 })
    await chmod(join(writable.session, 'session.lock'), 0o666)
    await expect(writable.source.listSnapshots()).rejects.toThrow(/source_unsafe/u)

    const linked = await fixture()
    const lease = join(linked.session, 'session.lock')
    await writeFile(lease, '', { mode: 0o644 })
    await link(lease, join(linked.session, 'lease-copy'))
    await unlink(join(linked.session, 'lease-copy'))
    const outside = join(await tempRoot('dsh-migration-export-lease-'), 'lease')
    await writeFile(outside, '', { mode: 0o644 })
    await unlink(lease)
    await link(outside, lease)
    await expect(linked.source.listSnapshots()).rejects.toThrow(/source_unsafe/u)
  })

  it('upgrades released v0 logs with and without events', async () => {
    const legacyHeader = { type: 'session', version: 0, id: 'manual', createdAt: 1, delegationDepth: 0 }
    const event = { type: 'turn/start', seq: 0, time: 2, data: { turn: 1 } }
    expect((await (await manualLog('session.jsonl', [legacyHeader])).inspect(SessionId('manual'))).events)
      .toEqual([])
    expect((await (await manualLog('session.jsonl', [legacyHeader, event])).inspect(SessionId('manual'))).events)
      .toHaveLength(1)
  })

  it('completes a released parent catalog from the full legacy source inventory', async () => {
    const root = await tempRoot('dsh-migration-export-related-')
    const project = join(root, '_no-cwd')
    for (const [id, header] of [
      ['parent', { type: 'session', version: 0, id: 'parent', createdAt: 1, delegationDepth: 0 }],
      ['child', { type: 'session', version: 0, id: 'child', createdAt: 2, delegationDepth: 1,
        parentSession: 'parent', origin: 'subagent' }],
    ] as const) {
      const directory = join(project, id)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await writeFile(join(directory, 'session.jsonl'), `${JSON.stringify(header)}\n`, { mode: 0o600 })
    }
    const source = new FileJsonlMigrationExportSource(root, uid, { read: async () => ownerState })
    const parent = await source.inspect(SessionId('parent'))
    expect(parent.events.some(event => event.type === 'subagent/catalog'
      && (event.data as { childId?: string }).childId === 'child')).toBe(true)
  })

  it('imports the default V3 Zstandard output of the released 0.1.6-alpha.2 writer without changing it', async () => {
    const root = await tempRoot('dsh-migration-export-released-v3-')
    const session = join(root, 'project', 'req0002-old-writer-history')
    await mkdir(session, { recursive: true, mode: 0o700 })
    const log = join(session, 'session.v3.jsonl.zstd')
    const bytes = await readFile(new URL('./fixtures/released-v3-old-writer.jsonl.zstd', import.meta.url))
    await writeFile(log, bytes, { mode: 0o600 })
    // A retained predecessor is normal after a released writer migrates its generation.
    await writeFile(join(session, 'session.jsonl.zstd'), await compressZstdFrame(JSON.stringify({
      type: 'session', version: 0, id: 'req0002-old-writer-history', createdAt: 1, delegationDepth: 0,
    }) + '\n'), { mode: 0o600 })
    const names = await readdir(session)
    const source = new FileJsonlMigrationExportSource(root, uid, { read: async () => ownerState })
    const snapshots = await source.listSnapshots()
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]?.header.version).toBe(SESSION_FORMAT_VERSION)
    const imported = await source.inspect(SessionId('req0002-old-writer-history'))
    expect(JSON.stringify(imported.events)).toContain('REQ-20260929-0002 old-writer historical prompt')
    expect(JSON.stringify(imported.events)).toContain('REQ-20260929-0002 historical assistant reply')
    expect(await readFile(log)).toEqual(bytes)
    expect((await stat(log)).mode & 0o777).toBe(0o600)
    expect(await readdir(session)).toEqual(names)
  })

  it('continues to refuse mixed encodings when the compressed generation is versioned', async () => {
    const mixed = await fixture()
    await writeFile(join(mixed.session, 'session.v3.jsonl.zstd'),
      await readFile(new URL('./fixtures/released-v3-old-writer.jsonl.zstd', import.meta.url)), { mode: 0o600 })
    const before = await readFile(mixed.log)
    await expect(mixed.source.listSnapshots()).rejects.toThrow(/source_unsafe/u)
    expect(await readFile(mixed.log)).toEqual(before)
  })

  it.each(['future', 'corrupt', 'mismatched'] as const)('refuses a %s compressed successor without falling back or changing its source', async (fault) => {
    const root = await tempRoot('dsh-migration-export-zstd-refusal-')
    const session = join(root, 'project', 'req0002-old-writer-history')
    await mkdir(session, { recursive: true, mode: 0o700 })
    const original = await readFile(new URL('./fixtures/released-v3-old-writer.jsonl.zstd', import.meta.url))
    await writeFile(join(session, 'session.v3.jsonl.zstd'), original, { mode: 0o600 })
    const name = fault === 'future' ? 'session.v99.jsonl.zstd' : 'session.v4.jsonl.zstd'
    const bytes = fault === 'future' ? await compressZstdFrame(JSON.stringify({
      type: 'session', version: 99, id: 'req0002-old-writer-history', createdAt: 1, delegationDepth: 0,
    }) + '\n') : fault === 'corrupt' ? Buffer.concat([original, Buffer.of(0)]) : original
    const log = join(session, name)
    await writeFile(log, bytes, { mode: 0o600 })
    const names = await readdir(session)
    const source = new FileJsonlMigrationExportSource(root, uid, { read: async () => ownerState })
    await expect(source.listSnapshots()).rejects.toThrow()
    await expect(source.listSnapshots()).rejects.toThrow()
    expect(await readFile(log)).toEqual(bytes)
    expect(await readFile(join(session, 'session.v3.jsonl.zstd'))).toEqual(original)
    expect((await stat(log)).mode & 0o777).toBe(0o600)
    expect(await readdir(session)).toEqual(names)
  })

  it('decodes complete legacy zstd frames and rejects corrupt compressed input', async () => {
    const legacyHeader = { type: 'session', version: 0, id: 'compressed', createdAt: 1, delegationDepth: 0 }
    const root = await tempRoot('dsh-migration-export-zstd-')
    const session = join(root, '_no-cwd', 'compressed')
    await mkdir(session, { recursive: true, mode: 0o700 })
    const bytes = Buffer.concat([
      await compressZstdFrame(`${JSON.stringify(legacyHeader)}\n`),
      await compressZstdFrame(`${JSON.stringify({ type: 'turn/start', seq: 0, time: 2, data: { turn: 1 } })}\n`),
    ])
    await writeFile(join(session, 'session.jsonl.zstd'), bytes, { mode: 0o600 })
    const source = new FileJsonlMigrationExportSource(root, uid, { read: async () => ownerState })
    await expect(source.inspect(SessionId('compressed'))).resolves.toMatchObject({ events: [{ type: 'turn/start' }] })

    await writeFile(join(session, 'session.jsonl.zstd'), Buffer.concat([bytes, Buffer.of(0)]), { mode: 0o600 })
    await expect(source.listSnapshots()).rejects.toThrow(/source_corrupt/u)

    const corrupt = await tempRoot('dsh-migration-export-zstd-corrupt-')
    const corruptSession = join(corrupt, '_no-cwd', 'corrupt')
    await mkdir(corruptSession, { recursive: true, mode: 0o700 })
    await writeFile(join(corruptSession, 'session.jsonl.zstd'), 'not-zstd', { mode: 0o600 })
    await expect(new FileJsonlMigrationExportSource(corrupt, uid, { read: async () => ownerState }).listSnapshots())
      .rejects.toThrow(/corrupt/u)
  })
})
