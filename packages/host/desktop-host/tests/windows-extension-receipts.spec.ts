import { randomUUID, createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { ProfileExtensionOperations, type ExtensionReceipt } from '../src/extension-operations.ts'
import { WindowsExtensionReceipts } from '../src/windows-extension-receipts.ts'
import { HostAuthorityError } from '../src/types.ts'
import type { WindowsHostPrivatePathEvidence, WindowsHostRegistrationFileBindings } from '../src/windows-host-registration.ts'

const root = String.raw`C:\Users\alice\AppData\Local\Slark\DSH\control`
const userSid = 'S-1-5-21-1000-2000-3000-1001'
function evidence(kind: 'directory' | 'file'): WindowsHostPrivatePathEvidence {
  return { kind, reparsePoint: false, linkCount: 1, ownerSid: userSid, daclProtected: true,
    access: [userSid, 'S-1-5-18', 'S-1-5-32-544'].map(sid => ({
      sid, type: 'allow' as const, mask: 0x1F01FF, inherited: false, objectInherit: true, containerInherit: true,
    })) }
}
function receipt(): ExtensionReceipt {
  return { version: 1, operationId: randomUUID(), profileId: randomUUID(), planId: randomUUID(), kind: 'mcp',
    digest: 'a'.repeat(64), state: 'running', cancellationRequested: false, createdAt: 1, updatedAt: 1 }
}
function fixture(initial?: Buffer, maximumBytes = 131072) {
  let contents = initial
  const bindings = {
    ensurePrivateDirectory: vi.fn(() => evidence('directory')),
    readPrivateFile: vi.fn<WindowsHostRegistrationFileBindings['readPrivateFile']>(() => contents === undefined ? undefined : { contents: Buffer.from(contents), evidence: evidence('file') }),
    replacePrivateFile: vi.fn((_path: string, next: Buffer) => { contents = Buffer.from(next); return evidence('file') }),
    acquirePrivateFileLease: vi.fn(() => ({ evidence: evidence('file'), initialize: vi.fn(), release: vi.fn() })),
  } satisfies WindowsHostRegistrationFileBindings
  const options = { root, userSid, maximumBytes, bindings }
  return { bindings, options, store: () => new WindowsExtensionReceipts(options), bytes: () => contents }
}

it('retains independent Profile receipts across store recreation and atomic replacement', () => {
  const f = fixture(); const a = receipt(); const b = receipt(); const store = f.store()
  expect(store.read(a.operationId)).toBeUndefined()
  store.write(a); store.write(b); store.write({ ...a, state: 'succeeded', updatedAt: 2 })
  const reopened = f.store()
  expect(reopened.read(a.operationId)?.state).toBe('succeeded')
  expect(reopened.list(b.profileId)).toEqual([b])
  expect(reopened.list(randomUUID())).toEqual([])
  expect(f.bindings.replacePrivateFile).toHaveBeenLastCalledWith(
    `${root}\\extensions.v1.json`, expect.any(Buffer), expect.stringContaining(userSid),
  )
})

it('recovers an interrupted operation through the shared owner without executing it again', async () => {
  const f = fixture(); const old = receipt(); f.store().write(old)
  const execute = vi.fn(async () => ({ state: 'succeeded' as const }))
  const owner = new ProfileExtensionOperations(f.store(), { revision: async () => 'revision', execute }, { now: () => 10 })
  try {
    expect(owner.status(() => old.profileId, old.operationId)).toMatchObject({ state: 'unknown', reason: 'interrupted' })
    const plan = await owner.prepare(() => old.profileId, 'mcp', '{}')
    expect(() => owner.commit(() => old.profileId, plan.planId, randomUUID())).toThrow('busy')
    expect(execute).not.toHaveBeenCalled()
    expect(f.store().read(old.operationId)?.state).toBe('unknown')
  } finally { await owner.dispose() }
})

it('rejects unsafe directory and file evidence before replacing any receipt', () => {
  for (const changed of [{ reparsePoint: true }, { ownerSid: 'S-1-5-21-999' }, { linkCount: 2 }, { daclProtected: false }]) {
    const row = receipt(); const f = fixture(); f.store().write(row)
    const before = f.bytes()
    vi.mocked(f.bindings.readPrivateFile).mockReturnValue({ contents: before!, evidence: { ...evidence('file'), ...changed } })
    expect(() => { f.store().write(row) }).toThrow()
    expect(f.bytes()).toEqual(before)
    expect(f.bindings.replacePrivateFile).toHaveBeenCalledTimes(1)
  }
  const f = fixture()
  vi.mocked(f.bindings.ensurePrivateDirectory).mockReturnValue({ ...evidence('directory'), reparsePoint: true })
  expect(() => f.store()).toThrow()
  expect(f.bindings.replacePrivateFile).not.toHaveBeenCalled()
})

it('reads the legacy operations array and rewrites it as receipts', () => {
  const old = receipt()
  const f = fixture(Buffer.from(JSON.stringify({ version: 1, operations: [old] })))
  const store = f.store()
  expect(store.read(old.operationId)?.state).toBe(old.state)
  store.write({ ...old, state: 'succeeded', updatedAt: 2 })
  expect(JSON.parse(f.bytes()!.toString('utf8'))).toEqual({ version: 1, receipts: [{ ...old, state: 'succeeded', updatedAt: 2 }] })
})

it('rejects corrupt, duplicate and oversized durable data without treating it as empty', () => {
  const a = receipt()
  for (const source of [Buffer.from('{'), Buffer.from([0xff]), Buffer.from('null'), Buffer.from('[]'), Buffer.from('{}'),
    Buffer.from(JSON.stringify({ version: 2, receipts: [] })),
    Buffer.from(JSON.stringify({ version: 1, receipts: [a, a] })),
    Buffer.from(JSON.stringify({ version: 1, receipts: [{ ...a, payload: 'private' }] })), Buffer.alloc(131073)]) {
    const f = fixture(source)
    expect(() => { f.store().write(a) }).toThrow()
    expect(f.bytes()).toEqual(source)
    expect(f.bindings.replacePrivateFile).not.toHaveBeenCalled()
  }
})

it('enforces exact total byte capacity and refuses unsafe identifiers and paths', () => {
  const a = receipt(); const bytes = Buffer.byteLength(JSON.stringify({ version: 1, receipts: [a] }))
  const exact = fixture(undefined, bytes); exact.store().write(a)
  const small = fixture(undefined, bytes - 1)
  expect(() => { small.store().write(a) }).toThrow()
  expect(small.bindings.replacePrivateFile).not.toHaveBeenCalled()
  expect(() => exact.store().read('../other')).toThrow()
  expect(() => exact.store().list('../other')).toThrow()
  for (const badRoot of ['relative', `${root}\\..\\other`, `${root}:stream`, '//server/share']) {
    expect(() => new WindowsExtensionReceipts({ ...exact.options, root: badRoot })).toThrow()
  }
})

it('preserves existing receipts when native publication fails', () => {
  const f = fixture(); const a = receipt(); f.store().write(a); const before = f.bytes()
  vi.mocked(f.bindings.replacePrivateFile).mockImplementation(() => { throw Error('publication_failed') })
  expect(() => { f.store().write({ ...a, state: 'succeeded' }) }).toThrow('publication_failed')
  expect(f.bytes()).toEqual(before)
})


it('recovers identical interrupted package installs newest first without fencing the older completion', async () => {
  const f = fixture(), profileId = randomUUID()
  const older = randomUUID(), newer = randomUUID()
  const intent = { action: 'install' as const, packageName: 'ds-bot', spec: 'bundled:ds-bot@0.3.8-slark.1',
    originalSpecDigest: 'b'.repeat(64), scopeDigest: 'c'.repeat(64), removedIds: [], stage: 'command_completed' as const }
  for (const [operationId, createdAt] of [[older, 1], [newer, 2]] as const) {
    f.store().write({ version: 1, operationId, profileId, planId: randomUUID(), kind: 'plugin',
      digest: 'a'.repeat(64), state: 'unknown', cancellationRequested: false, createdAt, updatedAt: createdAt,
      reason: 'executor_failed', pluginPackage: intent })
  }
  const completed: string[] = []
  const owner = new ProfileExtensionOperations(f.store(), {
    revision: async () => 'revision', execute: vi.fn(async () => ({ state: 'succeeded' as const })),
    validatePluginCompletion: async () => {},
    completePluginPackage: async (_profileId, original, context) => {
      context.guard(); completed.push(original.operationId)
      return { state: 'succeeded' as const }
    },
  }, { now: () => 10 })
  const authority = () => profileId
  try {
    await expect(owner.prepare(authority, 'plugin', JSON.stringify({
      action: 'complete-package', operationId: older,
    }))).rejects.toThrow('busy')
    for (const operationId of [newer, older]) {
      const plan = await owner.prepare(authority, 'plugin', JSON.stringify({
        action: 'complete-package', operationId,
      }))
      const recoveryId = randomUUID()
      owner.commit(authority, plan.planId, recoveryId)
      await owner.settled()
      expect(owner.status(authority, recoveryId)).toMatchObject({ state: 'succeeded', recoveryMode: 'complete' })
      expect(owner.status(authority, operationId).completedBy).toBe(recoveryId)
    }
    expect(completed).toEqual([newer, older])
  } finally { await owner.dispose() }
})

it('keeps different interrupted package intents fenced during completion', async () => {
  const f = fixture(), profileId = randomUUID()
  const older = randomUUID(), newer = randomUUID()
  const intent = { action: 'install' as const, packageName: 'fixture', spec: 'fixture@1.0.0',
    originalSpecDigest: 'b'.repeat(64), scopeDigest: 'c'.repeat(64), removedIds: [], stage: 'command_completed' as const }
  for (const [operationId, createdAt, pluginPackage] of [
    [older, 1, intent], [newer, 2, { ...intent, packageName: 'other', spec: 'other@1.0.0' }],
  ] as const) {
    f.store().write({ version: 1, operationId, profileId, planId: randomUUID(), kind: 'plugin',
      digest: 'a'.repeat(64), state: 'unknown', cancellationRequested: false, createdAt, updatedAt: createdAt,
      reason: 'executor_failed', pluginPackage })
  }
  const owner = new ProfileExtensionOperations(f.store(), {
    revision: async () => 'revision', execute: vi.fn(async () => ({ state: 'succeeded' as const })),
    validatePluginCompletion: async () => {}, completePluginPackage: async () => ({ state: 'succeeded' as const }),
  }, { now: () => 10 })
  const authority = () => profileId
  try {
    await expect(owner.prepare(authority, 'plugin', JSON.stringify({
      action: 'complete-package', operationId: newer,
    }))).rejects.toThrow('busy')
  } finally { await owner.dispose() }
})


it('records only stable extension failure codes and never carrier text', async () => {
  for (const [failure, reason] of [
    [new Error('plugin_scope_changed'), 'plugin_scope_changed'],
    [new Error('C:\\private\\profile\\secret'),
      `error_${createHash('sha256').update('C:\\private\\profile\\secret').digest('hex').slice(0, 16)}`],
    [Object.assign(new Error('package command failed'), { code: 'EBUSY' }), 'node_ebusy'],
    [new HostAuthorityError('stale', 'worker_start_failed'), 'worker_start_failed'],
  ] as const) {
    const f = fixture(), profileId = randomUUID(), diagnostics = { record: vi.fn() }
    const owner = new ProfileExtensionOperations(f.store(), {
      revision: async () => 'revision',
      execute: async () => { throw failure },
    }, { now: () => 10 }, diagnostics)
    try {
      const plan = await owner.prepare(() => profileId, 'plugin', JSON.stringify({
        packageName: 'fixture', spec: 'fixture@1.0.0',
      }))
      const operationId = randomUUID()
      owner.commit(() => profileId, plan.planId, operationId)
      await owner.settled()
      expect(owner.status(() => profileId, operationId).state).toBe('unknown')
      expect(diagnostics.record).toHaveBeenCalledWith({
        event: 'control-session', method: 'profile.extensions', reason,
      })
      expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain('secret')
    } finally { await owner.dispose() }
  }
})
