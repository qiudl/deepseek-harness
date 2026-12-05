import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  inspectNativeSourceFormat,
  NATIVE_SOURCE_APP_ID,
  NATIVE_SOURCE_SCHEMAS,
} from '../src/project-operation-memory-native-format.ts'

vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>()
  return {
    ...fs,
    openSync: vi.fn(fs.openSync),
    lstatSync: vi.fn(fs.lstatSync),
    readSync: vi.fn(fs.readSync),
  }
})
afterEach(() => vi.restoreAllMocks())

const identity = {
  profileId: 'native-format-profile',
  installationId: 'native-format-installation',
  publicKeyDigest: 'a'.repeat(64),
  databaseId: 'native-format-database',
  state: 'published',
} as const
const limits = { permanentRows: 32, permanentBytes: 2048, transientRows: 8, transientBytes: 2048 }
const unavailable = { code: 'unavailable' }

function fixture() {
  const folder = fs.mkdtempSync(join(tmpdir(), 'dsh-native-format-'))
  onTestFinished(() => { fs.rmSync(folder, { recursive: true, force: true }) })
  const path = join(folder, 'memory.sqlite')
  return {
    path,
    inspect: (expected: Parameters<typeof inspectNativeSourceFormat>[1] = identity) => inspectNativeSourceFormat(path, expected),
  }
}

function open(path: string) {
  fs.closeSync(fs.openSync(path, 'a', 0o600))
  return new DatabaseSync(path)
}

function edit(path: string, write: (db: DatabaseSync) => void) {
  const db = open(path)
  try { write(db) } finally { db.close() }
}

function createLedger(path: string) {
  edit(path, (db) => {
    db.exec(`PRAGMA application_id=${NATIVE_SOURCE_APP_ID}; PRAGMA user_version=1`)
    for (const [, , sql] of NATIVE_SOURCE_SCHEMAS) db.exec(sql)
    db.prepare('INSERT INTO memory_identity VALUES(1, ?, ?, ?, ?, ?)')
      .run(identity.profileId, identity.installationId, identity.publicKeyDigest, identity.databaseId, JSON.stringify(limits))
    db.prepare('INSERT INTO memory_ranges VALUES(?, 0, 1, ?)').run('b'.repeat(64), 'c'.repeat(86))
    const payload = '{"kind":"published-fixture"}'
    const bytes = Buffer.byteLength(payload) + Buffer.byteLength('page') + Buffer.byteLength('published') + 128
    db.prepare("INSERT INTO memory_records VALUES('published', 'page', ?, 100, ?, 2, ?)").run(payload, bytes, bytes + 256)
    db.prepare("INSERT INTO memory_budget VALUES('permanent', 1, 320, 1, 320), ('transient', 1, ?, 2, ?)")
      .run(bytes, bytes + 256)
  })
}

describe.skipIf(process.platform === 'win32')('Host native source format inspection', () => {
  it('accepts an absent, empty, or one-page pending source and requires content after publication', async () => {
    const f = fixture(), pending = { ...identity, state: 'pending' } as const
    await expect(f.inspect(pending)).resolves.toBeUndefined()
    expect(fs.existsSync(f.path)).toBe(false)
    await expect(f.inspect()).rejects.toMatchObject({ code: 'ENOENT' })
    fs.writeFileSync(f.path, '', { mode: 0o600 })
    await expect(f.inspect(pending)).resolves.toBeUndefined()
    await expect(f.inspect()).rejects.toMatchObject(unavailable)
    edit(f.path, (db) => { db.exec('VACUUM') })
    const before = fs.readFileSync(f.path)
    expect(before.length).toBeGreaterThan(0)
    await expect(f.inspect(pending)).resolves.toBeUndefined()
    await expect(f.inspect()).rejects.toMatchObject(unavailable)
    expect(fs.readFileSync(f.path)).toEqual(before)
  })

  it.each([
    ['application id', 'PRAGMA application_id=123'],
    ['version', 'PRAGMA user_version=2'],
    ['abandoned pages', 'CREATE TABLE leftover(v BLOB); INSERT INTO leftover VALUES(zeroblob(32768)); DROP TABLE leftover'],
  ])('does not initialize a schema-free pending file with %s', async (_name, sql) => {
    const f = fixture()
    edit(f.path, (db) => { db.exec(sql) })
    const before = fs.readFileSync(f.path)
    await expect(f.inspect({ ...identity, state: 'pending' })).rejects.toMatchObject(unavailable)
    expect(fs.readFileSync(f.path)).toEqual(before)
  })

  it('accepts the exact catalog and charges native ranges and publication through a real WAL', async () => {
    const f = fixture()
    createLedger(f.path)
    const pending = { ...identity, state: 'pending' } as const
    await expect(f.inspect(pending)).resolves.toBeUndefined()
    await expect(f.inspect()).resolves.toBeUndefined()
    const db = open(f.path)
    try {
      db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE memory_ranges SET signature=replace(signature, 'c', 'd')")
      const files = [f.path, f.path + '-wal', f.path + '-shm']
      for (const path of files) fs.chmodSync(path, 0o600)
      const before = files.map(path => fs.readFileSync(path))
      expect(before.every(bytes => bytes.length > 0)).toBe(true)
      await expect(f.inspect(pending)).resolves.toBeUndefined()
      await expect(f.inspect()).resolves.toBeUndefined()
      expect(files.map(path => fs.readFileSync(path))).toEqual(before)
    } finally { db.close() }
  })

  it('accepts an empty ledger only while both group budgets account for zero', async () => {
    const f = fixture()
    createLedger(f.path)
    edit(f.path, (db) => {
      db.exec(`
        DELETE FROM memory_records;
        DELETE FROM memory_ranges;
        UPDATE memory_budget SET actual_rows=0, actual_bytes=0, charged_rows=0, charged_bytes=0
      `)
    })
    await expect(f.inspect()).resolves.toBeUndefined()
    edit(f.path, (db) => { db.exec("DELETE FROM memory_budget WHERE group_name='permanent'") })
    const before = fs.readFileSync(f.path)
    await expect(f.inspect()).rejects.toMatchObject(unavailable)
    expect(fs.readFileSync(f.path)).toEqual(before)
  })

  it.each(['-wal', '-journal'])('refuses an empty pending main with a nonempty %s companion', async (suffix) => {
    const f = fixture(), before = Buffer.from('original companion bytes')
    fs.writeFileSync(f.path, '', { mode: 0o600 })
    fs.writeFileSync(f.path + suffix, before, { mode: 0o600 })
    await expect(f.inspect({ ...identity, state: 'pending' })).rejects.toMatchObject(unavailable)
    expect(fs.readFileSync(f.path)).toHaveLength(0)
    expect(fs.readFileSync(f.path + suffix)).toEqual(before)
  })

  it.each(['directory', 'symlink', 'hardlink', 'oversize', 'shared mode'] as const)(
    'refuses a %s sidecar before reading the SQLite catalog', async (kind) => {
      const f = fixture(), sidecar = f.path + '-shm'
      fs.writeFileSync(f.path, '', { mode: 0o600 })
      if (kind === 'directory') fs.mkdirSync(sidecar, { mode: 0o700 })
      if (kind === 'symlink') fs.symlinkSync(f.path, sidecar)
      if (kind === 'hardlink') fs.linkSync(f.path, sidecar)
      if (kind === 'oversize' || kind === 'shared mode') fs.writeFileSync(sidecar, '', { mode: 0o600 })
      if (kind === 'oversize') fs.truncateSync(sidecar, 16 * 1024 ** 2 + 1)
      if (kind === 'shared mode') fs.chmodSync(sidecar, 0o644)
      const before = fs.lstatSync(sidecar)
      await expect(f.inspect({ ...identity, state: 'pending' })).rejects.toMatchObject(unavailable)
      expect(fs.lstatSync(sidecar)).toMatchObject({ ino: before.ino, nlink: before.nlink, size: before.size, mode: before.mode })
    },
  )

  it('rejects a source replaced between pathname inspection and descriptor verification', async () => {
    const f = fixture(), content = Buffer.from('original private source')
    fs.writeFileSync(f.path, content, { mode: 0o600 })
    const native = await vi.importActual<typeof fs>('node:fs')
    vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (args[0] === f.path) {
        fs.renameSync(f.path, f.path + '.previous')
        fs.writeFileSync(f.path, content, { mode: 0o600 })
      }
      return native.openSync(...args)
    })
    await expect(f.inspect()).rejects.toMatchObject(unavailable)
    expect(fs.readFileSync(f.path)).toEqual(content)
    expect(fs.readFileSync(f.path + '.previous')).toEqual(content)
  })

  it.each(['copy EOF', 'checksum EOF', 'checksum changed'] as const)(
    'rejects %s while reading the same held source', async (fault) => {
      const f = fixture(), content = Buffer.from('original private source')
      fs.writeFileSync(f.path, content, { mode: 0o600 })
      const native = await vi.importActual<typeof fs>('node:fs')
      let fd: number | undefined
      let reads = 0
      vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
        const result = native.openSync(...args)
        if (args[0] === f.path) fd = result
        return result
      })
      vi.spyOn(fs, 'readSync').mockImplementation((...args) => {
        if (args[0] !== fd) return Reflect.apply(native.readSync, native, args)
        reads++
        if ((fault === 'copy EOF' && reads === 1) || (fault === 'checksum EOF' && reads === 2)) return 0
        const count: number = Reflect.apply(native.readSync, native, args)
        if (fault === 'checksum changed' && reads === 2 && Buffer.isBuffer(args[1])) args[1][0] = 0
        return count
      })
      await expect(f.inspect()).rejects.toMatchObject(unavailable)
      expect(reads).toBe(fault === 'copy EOF' ? 1 : 2)
      expect(fs.readFileSync(f.path)).toEqual(content)
    },
  )

  it.each(['appeared', 'I/O denied'] as const)('rejects a previously absent WAL that %s on recheck', async (fault) => {
    const f = fixture(), wal = f.path + '-wal'
    fs.writeFileSync(f.path, '', { mode: 0o600 })
    const native = await vi.importActual<typeof fs>('node:fs')
    let inspections = 0
    vi.spyOn(fs, 'lstatSync').mockImplementation((...args) => {
      if (args[0] === wal && ++inspections === 2) {
        if (fault === 'I/O denied') throw Object.assign(new Error('fixture WAL inspection denied'), { code: 'EACCES' })
        fs.writeFileSync(wal, 'late WAL', { mode: 0o600 })
      }
      return Reflect.apply(native.lstatSync, native, args)
    })
    await expect(f.inspect({ ...identity, state: 'pending' })).rejects.toMatchObject(
      fault === 'I/O denied' ? { code: 'EACCES' } : unavailable,
    )
    expect(inspections).toBe(2)
    expect(fs.readFileSync(f.path)).toHaveLength(0)
    if (fault === 'appeared') expect(fs.readFileSync(wal, 'utf8')).toBe('late WAL')
  })

  it.each([
    ['missing identity', 'DELETE FROM memory_identity'],
    ['wrong profile', "UPDATE memory_identity SET profile_id='another-profile'"],
    ['changed catalog', 'CREATE TABLE foreign_record(value TEXT) STRICT'],
    ['missing transient budget', "DELETE FROM memory_budget WHERE group_name='transient'"],
    ['incorrect actual rows', "UPDATE memory_budget SET actual_rows=0 WHERE group_name='permanent'"],
    ['incorrect actual bytes', "UPDATE memory_budget SET actual_bytes=319 WHERE group_name='permanent'"],
    ['incorrect charged rows', "UPDATE memory_budget SET charged_rows=2 WHERE group_name='permanent'"],
    ['incorrect charged bytes', "UPDATE memory_budget SET charged_bytes=321 WHERE group_name='permanent'"],
  ])('refuses a published ledger with %s without modifying it', async (_name, sql) => {
    const f = fixture()
    createLedger(f.path)
    edit(f.path, (db) => { db.exec(sql) })
    const before = fs.readFileSync(f.path)
    await expect(f.inspect()).rejects.toMatchObject(unavailable)
    expect(fs.readFileSync(f.path)).toEqual(before)
  })

  it.each([
    ['invalid JSON', '{'],
    ['null limits', 'null'],
    ['nonrecord limits', '[]'],
    ['missing limit fields', '{}'],
    ['string limit', JSON.stringify({ ...limits, transientRows: '8' })],
    ['fractional limit', JSON.stringify({ ...limits, transientRows: 8.5 })],
    ['zero limit', JSON.stringify({ ...limits, transientRows: 0 })],
    ['limit above format maximum', JSON.stringify({ ...limits, transientRows: 4097 })],
    ['more charged rows than the persisted limit', JSON.stringify({ ...limits, transientRows: 1 })],
    ['more charged bytes than the persisted limit', JSON.stringify({ ...limits, permanentBytes: 319 })],
  ])('refuses %s', async (_name, text) => {
    const f = fixture()
    createLedger(f.path)
    edit(f.path, (db) => { db.prepare('UPDATE memory_identity SET limits_json=?').run(text) })
    const before = fs.readFileSync(f.path)
    await expect(f.inspect()).rejects.toMatchObject(unavailable)
    expect(fs.readFileSync(f.path)).toEqual(before)
  })
})
