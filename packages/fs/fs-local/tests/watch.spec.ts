/** Watch initialization and asynchronous release at the Chokidar adapter. */
import { Context } from '@deepseek-ai/cordis'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import * as chokidar from 'chokidar'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { LocalFileSystem } from '../src/index.ts'

vi.mock('chokidar', async (importOriginal) => {
  const original = await importOriginal<typeof import('chokidar')>()
  return { ...original, watch: vi.fn(original.watch) }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return { ...original, readdir: vi.fn(original.readdir) }
})

afterEach(() => { vi.restoreAllMocks() })

async function setup(kind: 'file' | 'directory' | 'missing' = 'file') {
  const watcher = new chokidar.FSWatcher()
  onTestFinished(() => watcher.close())
  const started = Promise.withResolvers<undefined>()
  const watch = vi.mocked(chokidar.watch).mockReset().mockImplementation(() => {
    started.resolve(undefined)
    return watcher
  })
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LocalFileSystem)
  const path = resolve('/workspace/file.txt')
  const target = { targetKey: FsTargetKey(path), displayPath: 'file.txt' }
  const stat = vi.spyOn(ctx.fs, 'stat').mockResolvedValue(kind === 'missing'
    ? undefined : { type: kind, version: FsVersion('v1'), size: 1 })
  const changed = vi.fn<(error?: Error) => void>()
  const controller = new AbortController()
  onTestFinished(() => { controller.abort() })
  return { watcher, watch, fs: ctx.fs, target, changed, controller, path, stat, started: started.promise }
}

describe('local filesystem watch', () => {
  it.each(['file', 'missing'] as const)('waits for the parent watch of a %s target and awaits closure', async (kind) => {
    const h = await setup(kind)
    const pending = h.fs.watch(h.target, h.changed, h.controller.signal)
    await h.started
    const ignored = h.watch.mock.calls[0]![1]!.ignored
    if (typeof ignored !== 'function') throw new Error('Expected a target filter')
    expect(h.watch).toHaveBeenCalledExactlyOnceWith(dirname(h.path), { ignoreInitial: true, depth: 0, ignored })
    expect(ignored(dirname(h.path))).toBe(false)
    expect(ignored(h.path)).toBe(false)
    expect(ignored(join(dirname(h.path), 'unrelated.txt'))).toBe(true)
    let ready = false
    void pending.then(() => { ready = true })
    await Promise.resolve(undefined)
    expect(ready).toBe(false)
    h.watcher.emit('ready')
    const close = await pending
    h.watcher.emit('all', 'addDir', dirname(h.path))
    h.watcher.emit('all', 'change', join(dirname(h.path), 'unrelated.txt'))
    expect(h.changed).not.toHaveBeenCalled()
    h.watcher.emit('all', 'change', h.path)
    expect(h.changed).toHaveBeenCalledExactlyOnceWith()
    const closed = Promise.withResolvers<undefined>()
    onTestFinished(() => { closed.resolve(undefined) })
    const nativeClose = h.watcher.close.bind(h.watcher)
    vi.spyOn(h.watcher, 'close').mockImplementationOnce(async () => { await closed.promise; await nativeClose() })
    const closing = close()
    try {
      expect(h.watcher.closed).toBe(false)
    } finally {
      closed.resolve(undefined)
      await closing
    }
    expect(h.watcher.closed).toBe(true)
  })

  it('reconciles a missing target and deduplicates repeated native reports of the same version', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-local-watch-'))
    const ctx = new Context()
    const controller = new AbortController()
    const watcher = new chokidar.FSWatcher()
    onTestFinished(async () => {
      controller.abort()
      await watcher.close()
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })
    await ctx.plugin(LocalFileSystem)
    const local = ctx.fs as LocalFileSystem
    local.internals.platform = 'darwin'
    const path = join(root, 'chosen.txt')
    const target = await ctx.fs.resolve(path)
    const changed = vi.fn<(error?: Error) => void>()
    vi.mocked(chokidar.watch).mockImplementation(() => {
      queueMicrotask(() => { watcher.emit('ready') })
      return watcher
    })
    const close = await ctx.fs.watch(target, changed, controller.signal)
    try {
      await writeFile(join(root, 'sibling.txt'), 'ignored')
      await writeFile(path, 'created', { flag: 'wx' })
      await vi.waitFor(() => { expect(changed.mock.calls).toEqual([[]]) })
      await writeFile(path, 'changed')
      await vi.waitFor(() => { expect(changed.mock.calls).toEqual([[], []]) })
      await rm(path)
      await vi.waitFor(() => { expect(changed.mock.calls).toEqual([[], [], []]) })
      const readCurrent = vi.spyOn(ctx.fs, 'stat')
      watcher.emit('all', 'unlink', path)
      watcher.emit('all', 'unlink', path)
      await vi.waitFor(() => { expect(readCurrent).toHaveBeenCalledTimes(2) })
      await readCurrent.mock.results[1]?.value
      expect(changed.mock.calls).toEqual([[], [], []])
      await writeFile(path, 'recreated')
      watcher.emit('all', 'add', path)
      watcher.emit('all', 'add', path)
      await vi.waitFor(() => { expect(readCurrent).toHaveBeenCalledTimes(4) })
      await readCurrent.mock.results[3]?.value
      expect(changed.mock.calls).toEqual([[], [], [], []])
    } finally { await close() }
  })

  it('watches a directory itself without filtering its direct entries', async () => {
    const h = await setup('directory')
    const pending = h.fs.watch(h.target, h.changed, h.controller.signal)
    await h.started
    expect(h.watch.mock.calls[0]![0]).toBe(h.path)
    const ignored = h.watch.mock.calls[0]![1]!.ignored
    if (typeof ignored !== 'function') throw new Error('Expected a target filter')
    expect(ignored(join(h.path, 'child.txt'))).toBe(false)
    h.watcher.emit('ready')
    const close = await pending
    h.watcher.emit('all', 'change', join(h.path, 'child.txt'))
    expect(h.changed).toHaveBeenCalledExactlyOnceWith()
    await close()
  })

  it('reconciles direct directory entries without reporting metadata-only changes', async () => {
    const h = await setup('directory')
    const root = await mkdtemp(join(tmpdir(), 'dsh-local-watch-dir-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const local = h.fs as LocalFileSystem
    local.internals.platform = 'darwin'
    h.stat.mockRestore()
    const metadata = vi.spyOn(local, 'stat')
    const entries = vi.mocked(fsPromises.readdir).mockClear()
    const target = await local.resolve(root)
    const pending = local.watch(target, h.changed, h.controller.signal)
    await h.started
    h.watcher.emit('ready')
    const close = await pending
    try {
      await utimes(root, 1700000000, 1700000000)
      await vi.waitFor(() => { expect(entries.mock.calls.length).toBeGreaterThanOrEqual(3) })
      expect(h.changed).not.toHaveBeenCalled()
      const child = join(root, 'child.txt')
      const readsBeforeNative = entries.mock.calls.length
      h.watcher.emit('all', 'add', child)
      await vi.waitFor(() => { expect(entries.mock.calls.length).toBeGreaterThan(readsBeforeNative) })
      await entries.mock.results.at(-1)?.value
      expect(h.changed).not.toHaveBeenCalled()
      await writeFile(child, 'created')
      await vi.waitFor(() => { expect(h.changed).toHaveBeenCalledExactlyOnceWith() })
      // The initial metadata can stay cached while the directory publishes.
      expect(metadata).toHaveBeenCalledOnce()
      const reads = entries.mock.calls.length
      h.watcher.emit('all', 'add', child)
      h.watcher.emit('all', 'add', child)
      await vi.waitFor(() => { expect(entries.mock.calls.length).toBeGreaterThanOrEqual(reads + 2) })
      await entries.mock.results.at(-1)?.value
      expect(h.changed).toHaveBeenCalledExactlyOnceWith()
      h.watcher.emit('all', 'change', child)
      expect(h.changed.mock.calls).toEqual([[], []])

      const nativeClose = h.watcher.close.bind(h.watcher)
      vi.spyOn(h.watcher, 'close').mockImplementationOnce(async () => {
        h.watcher.emit('error', new Error('late watcher error'))
        await nativeClose()
      })
      h.watcher.emit('all', 'add', child)
    } finally { await close() }
    expect(h.changed.mock.calls).toEqual([[], []])
  })

  it.each(['ENOENT', 'ENOTDIR', 'EACCES'])('handles a directory scan failing with %s during initialization', async (code) => {
    const h = await setup('directory')
    const local = h.fs as LocalFileSystem
    local.internals.platform = 'darwin'
    const failure = Object.assign(new Error('directory scan failed'), { code })
    vi.mocked(fsPromises.readdir).mockRejectedValueOnce(failure)
    const pending = local.watch(h.target, h.changed, h.controller.signal)
    if (code === 'EACCES') {
      await expect(pending).rejects.toBe(failure)
      expect(h.watch).not.toHaveBeenCalled()
    } else {
      await h.started
      h.watcher.emit('ready')
      const close = await pending
      await close()
      expect(h.changed).not.toHaveBeenCalled()
    }
  })

  it('reports a failed lookup while reconciling a missing file', async () => {
    const h = await setup('missing')
    const local = h.fs as LocalFileSystem
    local.internals.platform = 'darwin'
    const failure = new Error('target lookup failed')
    const pending = local.watch(h.target, h.changed, h.controller.signal)
    await h.started
    h.stat.mockRejectedValueOnce(failure)
    h.watcher.emit('ready')
    const close = await pending
    try {
      await vi.waitFor(() => { expect(h.changed).toHaveBeenCalledExactlyOnceWith(failure) })
    } finally { await close() }
  })

  it('drains a directory scan interrupted by releasing the watch', async () => {
    const h = await setup('directory')
    const local = h.fs as LocalFileSystem
    local.internals.platform = 'darwin'
    const scan = Promise.withResolvers<never[]>()
    const scanning = Promise.withResolvers<undefined>()
    const readdir = vi.mocked(fsPromises.readdir)
    readdir.mockResolvedValueOnce([])
    readdir.mockImplementationOnce(() => {
      scanning.resolve(undefined)
      return scan.promise
    })
    const pending = local.watch(h.target, h.changed, h.controller.signal)
    await h.started
    h.watcher.emit('ready')
    const close = await pending
    await scanning.promise
    const closing = close()
    scan.resolve([])
    await closing
    expect(h.changed).not.toHaveBeenCalled()
  })

  it('does not acquire a watcher when cancelled during metadata lookup', async () => {
    const h = await setup()
    const metadata = Promise.withResolvers<undefined>()
    h.stat.mockReturnValueOnce(metadata.promise)
    const pending = h.fs.watch(h.target, h.changed, h.controller.signal)
    const rejected = expect(pending).rejects.toThrow()
    h.controller.abort()
    metadata.resolve(undefined)
    await rejected
    expect(h.watch).not.toHaveBeenCalled()
  })

  it('rejects an already-cancelled initialization without acquiring a watcher', async () => {
    const h = await setup()
    h.controller.abort()
    await expect(h.fs.watch(h.target, h.changed, h.controller.signal)).rejects.toThrow()
    expect(h.watch).not.toHaveBeenCalled()
  })

  it('closes the acquired watcher when initialization is cancelled', async () => {
    const h = await setup()
    const pending = h.fs.watch(h.target, h.changed, h.controller.signal)
    const rejected = expect(pending).rejects.toThrow()
    await h.started
    h.controller.abort()
    await rejected
    expect(h.watcher.closed).toBe(true)
    expect(h.changed).not.toHaveBeenCalled()
  })

  it('reports initialization errors and closes before rejecting', async () => {
    const h = await setup()
    const error = new Error('watch failed')
    const pending = h.fs.watch(h.target, h.changed, h.controller.signal)
    const rejected = expect(pending).rejects.toBe(error)
    await h.started
    h.watcher.emit('error', error)
    await rejected
    expect(h.changed).toHaveBeenCalledExactlyOnceWith(error)
    expect(h.watcher.closed).toBe(true)
  })

  it('normalizes watcher errors after initialization', async () => {
    const h = await setup()
    const pending = h.fs.watch(h.target, h.changed, h.controller.signal)
    await h.started
    h.watcher.emit('ready')
    const close = await pending
    const error = new Error('watch failed')
    h.watcher.emit('error', error)
    // EventEmitter callbacks can receive non-Error values from the external watcher.
    h.watcher.emit('error', 'watch unavailable')
    expect(h.changed.mock.calls).toEqual([[error], [new Error('watch unavailable')]])
    await close()
    expect(h.watcher.closed).toBe(true)
  })
})
