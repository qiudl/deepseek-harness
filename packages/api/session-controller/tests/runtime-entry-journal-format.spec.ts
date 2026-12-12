/** Runtime-entry's unpublished DELETE-only format rejects foreign/WAL files before any SQLite open. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { parseRuntimeEntryMetadataAuthorization } from '@deepseek-ai/dsh-host-control-protocol'
import { RuntimeEntryJournal, readRuntimeEntryFrontier, readRuntimeEntryWitness, readRuntimeEntryWitnessByAttempt } from '../src/runtime-entry-journal.ts'

const entryId = '00000000-0000-4000-8000-000000000013'
function fixture(mode: 'DELETE' | 'WAL', own: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-entry-format-'))
  chmodSync(dir, 0o700)
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const path = join(dir, 'entry.sqlite')
  if (own) { const journal = new RuntimeEntryJournal(path); journal.close() }
  const sql = own ? `PRAGMA journal_mode=${mode}; CREATE TABLE unexpected(id TEXT);`
    : `PRAGMA journal_mode=${mode}; PRAGMA synchronous=FULL; PRAGMA application_id=123; PRAGMA user_version=7; CREATE TABLE original(value TEXT); INSERT INTO original VALUES('synthetic original data');`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { DatabaseSync } from 'node:sqlite'; import { chmodSync, writeSync } from 'node:fs';
     const db = new DatabaseSync(${JSON.stringify(path)}); db.exec(${JSON.stringify(sql)}); chmodSync(${JSON.stringify(path)},0o600);
     ${mode === 'WAL' ? "writeSync(1, 'wal ready'); process.kill(process.pid, 'SIGKILL'); process.exit(2)" : 'db.close()'}`],
  { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' })
  if (mode === 'WAL') {
    expect(result.stdout, result.stderr).toBe('wal ready')
    // Windows reports a self-termination through TerminateProcess as exit code 1.
    expect(result).toMatchObject(process.platform === 'win32'
      ? { status: 1, signal: null }
      : { status: null, signal: 'SIGKILL' })
    expect(statSync(path + '-wal').size).toBeGreaterThan(0)
    expect(statSync(path + '-shm').size).toBeGreaterThan(0)
  } else expect(result.status, result.stderr).toBe(0)
  return { dir, path }
}
function snapshot(dir: string) {
  return readdirSync(dir).sort().map((name) => {
    const path = join(dir, name), stat = statSync(path)
    return { name, bytes: stat.size, mode: stat.mode, hash: createHash('sha256').update(readFileSync(path)).digest('hex') }
  })
}
describe('runtime-entry zero-write format rejection', () => {
  for (const target of ['writer', 'reader'] as const) for (const mode of ['DELETE', 'WAL'] as const) for (const own of [false, true])
    it(`${target} preserves ${own ? 'unknown own-purpose catalog' : 'foreign purpose'} ${mode} files`, () => {
      const f = fixture(mode, own), before = snapshot(f.dir)
      expect(() => {
        if (target === 'reader') readRuntimeEntryWitness(f.path, entryId)
        else { const journal = new RuntimeEntryJournal(f.path); journal.close() }
      }).toThrow()
      expect(snapshot(f.dir)).toEqual(before)
    })
  for (const target of ['writer', 'reader'] as const)
    it(`${target} never manufactures missing SHM for a foreign WAL database`, () => {
      const f = fixture('WAL', false)
      unlinkSync(f.path + '-shm')
      const before = snapshot(f.dir)
      expect(() => {
        if (target === 'reader') readRuntimeEntryWitness(f.path, entryId)
        else { const journal = new RuntimeEntryJournal(f.path); journal.close() }
      }).toThrow()
      expect(snapshot(f.dir)).toEqual(before)
    })
  it('reopens the actual DELETE journal and reads an absent entry without changing its files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-entry-format-positive-'))
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
    const path = join(dir, 'entry.sqlite'), first = new RuntimeEntryJournal(path)
    first.close()
    const before = snapshot(dir), reopened = new RuntimeEntryJournal(path)
    expect(reopened.count()).toBe(0)
    expect(reopened.read(entryId)).toBeUndefined()
    expect(reopened.byAttempt(entryId)).toBeUndefined()
    expect(readRuntimeEntryWitnessByAttempt(path, entryId, entryId)).toBeUndefined()
    reopened.close()
    expect(snapshot(dir)).toEqual(before)
  })

  it('refuses absent or truncated journals without creating a writer lock on invalid bytes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-entry-invalid-header-'))
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
    const path = join(dir, 'entry.sqlite')
    expect(() => readRuntimeEntryWitness(path, entryId)).toThrow('runtime_entry_missing')
    expect(snapshot(dir)).toEqual([])
    for (const bytes of ['', 'SQLite format 3\0']) {
      writeFileSync(path, bytes, { mode: 0o600 })
      const before = snapshot(dir)
      expect(() => readRuntimeEntryWitness(path, entryId)).toThrow('runtime_entry_wrong_purpose')
      expect(() => new RuntimeEntryJournal(path)).toThrow('runtime_entry_wrong_purpose')
      expect(snapshot(dir)).toEqual(before)
    }
  })

  it('refuses a WAL-mode main file even after SQLite removes its sidecars', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-entry-wal-header-'))
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
    const path = join(dir, 'entry.sqlite')
    new RuntimeEntryJournal(path).close()
    const db = new DatabaseSync(path)
    try { expect(db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode).toBe('wal') }
    finally { db.close() }

    const before = snapshot(dir)
    expect(before.map(file => file.name)).toEqual(['entry.sqlite'])
    expect([...readFileSync(path).subarray(18, 20)]).toEqual([2, 2])
    expect(() => readRuntimeEntryWitness(path, entryId)).toThrow('runtime_entry_unsupported_journal_mode')
    expect(() => new RuntimeEntryJournal(path)).toThrow('runtime_entry_unsupported_journal_mode')
    expect(snapshot(dir)).toEqual(before)
  })

  it.skipIf(process.platform === 'win32')('propagates a filesystem error while probing a WAL sidecar', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-entry-sidecar-error-'))
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
    const original = join(dir, 'entry.sqlite'), path = join(dir, 'x'.repeat(252))
    new RuntimeEntryJournal(original).close()
    renameSync(original, path)
    const before = snapshot(dir)
    const failure = { code: 'ENAMETOOLONG', path: path + '-wal', syscall: 'lstat' }
    expect(() => readRuntimeEntryFrontier(path)).toThrow(expect.objectContaining(failure))
    expect(() => { new RuntimeEntryJournal(path).close() }).toThrow(expect.objectContaining(failure))
    expect(snapshot(dir)).toEqual(before)
    renameSync(path, original)
    expect(readRuntimeEntryFrontier(original).effectHead).toBe('0')
  })

  it.each([
    { pragma: 'application_id', wrongValue: 123, target: 'reader' },
    { pragma: 'user_version', wrongValue: 99, target: 'writer' },
  ])('refuses the $target when SQLite $pragma changes after the header check', ({ pragma, wrongValue, target }) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-entry-catalog-purpose-'))
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
    const path = join(dir, 'entry.sqlite')
    new RuntimeEntryJournal(path).close()
    const frontier = readRuntimeEntryFrontier(path)
    const open = fs.openSync.bind(fs), close = fs.closeSync.bind(fs)
    let headerDescriptor: number | undefined
    let originalValue: number | undefined
    let afterChange: ReturnType<typeof snapshot> | undefined
    let changed = false
    const opened = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      const fd = open(...args)
      if (args[0] === path && headerDescriptor === undefined) headerDescriptor = fd
      return fd
    })
    const closed = vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
      close(fd)
      if (fd !== headerDescriptor || changed) return
      changed = true
      const db = new DatabaseSync(path)
      try {
        const value = db.prepare(`PRAGMA ${pragma}`).get()?.[pragma]
        if (typeof value !== 'number') throw Error('missing SQLite pragma in fixture')
        originalValue = value
        db.exec(`PRAGMA ${pragma}=${wrongValue}`)
        expect(db.prepare(`PRAGMA ${pragma}`).get()?.[pragma]).toBe(wrongValue)
      } finally { db.close() }
      afterChange = snapshot(dir)
    })
    syncBuiltinESMExports()
    try {
      const reopen = () => { new RuntimeEntryJournal(path).close() }
      expect(target === 'reader' ? () => readRuntimeEntryFrontier(path) : reopen).toThrow('runtime_entry_wrong_purpose')
    } finally { closed.mockRestore(); opened.mockRestore(); syncBuiltinESMExports() }
    expect(afterChange).toBeDefined()
    expect(afterChange?.map(file => file.name)).toEqual(['entry.sqlite'])
    expect(snapshot(dir)).toEqual(afterChange)
    if (originalValue === undefined) throw Error('fixture did not change SQLite pragma')
    const restored = new DatabaseSync(path)
    try { restored.exec(`PRAGMA ${pragma}=${originalValue}`) } finally { restored.close() }
    expect(readRuntimeEntryFrontier(path)).toEqual(frontier)
  })

  it.skipIf(process.platform === 'win32')('refuses a byte-identical replacement after catalog inspection', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-entry-catalog-identity-'))
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
    const path = join(dir, 'entry.sqlite'), spare = join(dir, 'replacement.sqlite')
    new RuntimeEntryJournal(path).close()
    const before = snapshot(dir)
    copyFileSync(path, spare)
    const close = Reflect.get(DatabaseSync.prototype, 'close')
    const spy = vi.spyOn(DatabaseSync.prototype, 'close').mockImplementationOnce(function (this: DatabaseSync) {
      close.call(this)
      renameSync(spare, path)
    })
    try {
      expect(() => readRuntimeEntryFrontier(path)).toThrow('runtime_entry_file_replaced')
      expect(spy).toHaveBeenCalledTimes(1)
    } finally { spy.mockRestore() }
    expect(snapshot(dir)).toEqual(before)
    expect(readRuntimeEntryFrontier(path).effectHead).toBe('0')
  })

  it('releases the writer lock when an existing journal cannot use FULL durability', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-entry-durability-'))
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
    const path = join(dir, 'entry.sqlite')
    new RuntimeEntryJournal(path).close()
    const frontier = readRuntimeEntryFrontier(path), before = snapshot(dir)

    const exec = Reflect.get(DatabaseSync.prototype, 'exec')
    const probe = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
      if (!sql.includes('PRAGMA synchronous=FULL')) {
        exec.call(this, sql)
        return
      }
      exec.call(this, sql.replace('PRAGMA synchronous=FULL', 'PRAGMA synchronous=NORMAL'))
      expect(this.prepare('PRAGMA synchronous').get()?.synchronous).toBe(1)
    })
    try {
      expect(() => { new RuntimeEntryJournal(path).close() }).toThrow('runtime_entry_durability_unavailable')
    } finally { probe.mockRestore() }
    expect(snapshot(dir)).toEqual(before)
    expect(readRuntimeEntryFrontier(path)).toEqual(frontier)

    const reopened = new RuntimeEntryJournal(path)
    try { expect(reopened.count()).toBe(0) } finally { reopened.close() }
    expect(snapshot(dir)).toEqual(before)
  })

  it('rolls back a partially created SQLite schema and leaves the unmarked file intact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-entry-init-'))
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
    const path = join(dir, 'entry.sqlite')

    const exec = Reflect.get(DatabaseSync.prototype, 'exec')
    let tableCreates = 0
    const probe = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
      if (sql.startsWith('CREATE TABLE') && ++tableCreates === 2) {
        exec.call(this, 'CREATE TABLE invalid_schema(')
        return
      }
      exec.call(this, sql)
    })
    try {
      expect(() => { new RuntimeEntryJournal(path).close() }).toThrow(/incomplete input/i)
    } finally { probe.mockRestore() }
    expect(tableCreates).toBe(2)
    expect(readdirSync(dir)).toEqual(['entry.sqlite'])

    const db = new DatabaseSync(path, { readOnly: true })
    try {
      expect(db.prepare('SELECT name FROM sqlite_master').all()).toEqual([])
      expect(db.prepare('PRAGMA application_id').get()?.application_id).toBe(0)
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(0)
    } finally { db.close() }

    const beforeRetry = snapshot(dir)
    expect(() => { new RuntimeEntryJournal(path).close() }).toThrow('runtime_entry_wrong_purpose')
    expect(snapshot(dir)).toEqual(beforeRetry)
  })

  it.skipIf(process.platform === 'win32').each(['descriptor', 'writer lock'] as const)(
    'refuses a byte-identical journal replacement while opening the %s', (phase) => {
      const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-entry-open-identity-'))
      onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
      const path = join(dir, 'entry.sqlite'), spare = join(dir, 'replacement.sqlite')
      new RuntimeEntryJournal(path).close()
      const frontier = readRuntimeEntryFrontier(path), before = snapshot(dir)
      copyFileSync(path, spare)
      const replacementInode = statSync(spare).ino
      expect(replacementInode).not.toBe(statSync(path).ino)

      const open = fs.openSync.bind(fs), trigger = phase === 'descriptor' ? path : path + '.writer-lock'
      const probe = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
        if (args[0] !== trigger) return open(...args)
        if (phase === 'descriptor') {
          renameSync(spare, path)
          return open(...args)
        }
        const fd = open(...args)
        renameSync(spare, path)
        return fd
      })
      syncBuiltinESMExports()
      try {
        const reopen = () => { new RuntimeEntryJournal(path).close() }
        expect(phase === 'descriptor' ? () => readRuntimeEntryFrontier(path) : reopen)
          .toThrow('runtime_entry_file_replaced')
      } finally { probe.mockRestore(); syncBuiltinESMExports() }
      expect(statSync(path).ino).toBe(replacementInode)
      expect(snapshot(dir)).toEqual(before)
      const reopened = new RuntimeEntryJournal(path)
      try { expect(readRuntimeEntryFrontier(path)).toEqual(frontier) } finally { reopened.close() }
    },
  )

  it.skipIf(process.platform === 'win32')('refuses journal aliases and unsafe permissions before opening SQLite', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-entry-aliases-'))
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
    const path = join(dir, 'entry.sqlite')
    new RuntimeEntryJournal(path).close()
    const alias = join(dir, 'alias.sqlite')
    symlinkSync(path, alias)
    expect(() => readRuntimeEntryWitness(alias, entryId)).toThrow('runtime_entry_unsafe_file')
    expect(() => new RuntimeEntryJournal(alias)).toThrow('runtime_entry_unsafe_file')
    unlinkSync(alias)
    linkSync(path, alias)
    expect(() => readRuntimeEntryWitness(path, entryId)).toThrow('runtime_entry_unsafe_file')
    expect(() => new RuntimeEntryJournal(path)).toThrow('runtime_entry_unsafe_file')
    unlinkSync(alias)
    chmodSync(path, 0o644)
    const before = snapshot(dir)
    expect(() => readRuntimeEntryWitness(path, entryId)).toThrow('runtime_entry_unsafe_file')
    expect(() => new RuntimeEntryJournal(path)).toThrow('runtime_entry_unsafe_file')
    expect(snapshot(dir)).toEqual(before)
  })

  it.skipIf(process.platform === 'win32')('rejects byte-identical replacement of an open writer journal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-entry-identity-'))
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
    const path = join(dir, 'entry.sqlite'), retired = join(dir, 'retired.sqlite')
    const writer = new RuntimeEntryJournal(path)
    try {
      renameSync(path, retired)
      copyFileSync(retired, path)
      expect(() => writer.count()).toThrow('runtime_entry_file_replaced')
      expect(() => writer.read(entryId)).toThrow('runtime_entry_file_replaced')
    } finally { writer.close() }
    expect(readFileSync(path)).toEqual(readFileSync(retired))
    expect(readRuntimeEntryWitness(path, entryId)).toBeUndefined()
  })

  it('refuses a changed trigger even when the expected catalog names are still present', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-entry-trigger-'))
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
    const path = join(dir, 'entry.sqlite')
    new RuntimeEntryJournal(path).close()
    const db = new DatabaseSync(path)
    try {
      db.exec('DROP TRIGGER runtime_entries_no_update; CREATE TRIGGER runtime_entries_no_update BEFORE UPDATE ON runtime_entries BEGIN SELECT 1; END')
    } finally { db.close() }
    const before = snapshot(dir)
    expect(() => readRuntimeEntryWitness(path, entryId)).toThrow('runtime_entry_catalog_changed')
    expect(() => new RuntimeEntryJournal(path)).toThrow('runtime_entry_catalog_changed')
    expect(snapshot(dir)).toEqual(before)
  })

  it('rolls back a metadata reservation if the current Account fence is lost before commit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-entry-metadata-fence-'))
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
    const proof = parseRuntimeEntryMetadataAuthorization((JSON.parse(readFileSync(new URL(
      '../../../host/control-protocol/tests/fixtures/runtime-entry-metadata-authorization-v1.json', import.meta.url,
    ), 'utf8')) as { value: unknown }).value)
    const path = join(dir, 'entry.sqlite'), writer = new RuntimeEntryJournal(path)
    const id = proof.metadata.binding.consumerCommandId
    try {
      const before = readRuntimeEntryFrontier(path)
      const bytes = readFileSync(path)
      expect(writer.canRetainMetadataAuthorization(id)).toBe(true)
      expect(() => writer.retainMetadataAuthorization(proof, () => false)).toThrow('runtime_entry_fence_lost')
      let checks = 0
      expect(() => writer.retainMetadataAuthorization(proof, () => ++checks === 1)).toThrow('runtime_entry_fence_lost')
      expect(checks).toBe(2)
      expect(writer.metadataAuthorization(id)).toBeUndefined()
      expect(readRuntimeEntryFrontier(path)).toEqual(before)
      expect(readFileSync(path)).toEqual(bytes)
      expect(writer.retainMetadataAuthorization(proof, () => true)).toEqual(proof)
      const after = readRuntimeEntryFrontier(path)
      expect(writer.retainMetadataAuthorization(proof, () => true)).toEqual(proof)
      expect(() => writer.retainMetadataAuthorization({ ...proof, issuedAt: proof.issuedAt + 1 }, () => true))
        .toThrow('runtime_entry_metadata_conflict')
      expect(writer.metadataAuthorization(id)).toEqual(proof)
      expect(readRuntimeEntryFrontier(path)).toEqual(after)
    } finally { writer.close() }
  })
})
