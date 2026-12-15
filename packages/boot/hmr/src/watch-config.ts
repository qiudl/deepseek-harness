/** Exact-path watching for live profile patch files outside Cordis module roots. */
import { dirname, relative, resolve, sep } from 'node:path'
import { statSync, type BigIntStats } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { watch, type ChokidarOptions } from 'chokidar'
import type { Context } from '@deepseek-ai/cordis'

const registrations = new WeakMap<Context, Set<string>>()

async function findWatchRoot(filename: string): Promise<{ filename: string; root: string; depth: number }> {
  let root = dirname(filename)
  let depth = 0
  while (true) {
    try {
      if (!(await stat(root)).isDirectory()) throw new Error(`config watch parent is not a directory: ${root}`)
      const canonicalRoot = await realpath(root)
      return { filename: resolve(canonicalRoot, relative(root, filename)), root: canonicalRoot, depth }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = dirname(root)
      if (parent === root) throw error
      root = parent
      depth += 1
    }
  }
}

function versionOf(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}

async function configVersion(filename: string): Promise<string | undefined> {
  try {
    return versionOf(await stat(filename, { bigint: true }))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Watch one patch path and its parent chain without subscribing to sibling files or directories.
 * Missing parents are observed as they appear; refresh callbacks run serially.
 * @param ctx Context that owns watcher disposal and receives refresh failures.
 * @param filename Absolute patch-file path.
 * @param options Deployment watcher options; configuration watches enable write stabilization by default.
 * @param refresh Callback for additions, changes, and removals.
 * @param inTransaction Whether disposal is running inside the refresh being removed.
 * @returns A disposer that closes the watcher and drains its current refresh.
 * @throws When path resolution, watcher startup, or effect registration fails.
 */
export async function watchConfig(
  ctx: Context, filename: string, options: ChokidarOptions, refresh: () => Promise<void> | void,
  inTransaction: () => boolean = () => false,
): Promise<() => Promise<void>> {
  const target = await findWatchRoot(filename)
  const reconciliation = process.platform === 'darwin' ? new AbortController() : undefined
  const initialVersion = reconciliation ? await configVersion(target.filename) : undefined
  const paths = registrations.get(ctx) ?? new Set<string>()
  registrations.set(ctx, paths)
  if (paths.has(target.filename)) throw new Error(`config path already registered: ${filename}`)
  const { cwd: _cwd, ignored: _ignored, ...watchOptions } = options
  const watcher = watch(target.root, {
    // Stabilized events bypass Chokidar's lossy 50 ms change-event throttle.
    awaitWriteFinish: true, ...watchOptions, depth: target.depth, ignoreInitial: false,
    ignored: (path) => {
      const remainder = relative(resolve(path), target.filename)
      return remainder === '..' || remainder.startsWith(`..${sep}`)
    },
  })
  paths.add(target.filename)
  const state = { dirty: false }
  let running: Promise<void> | undefined
  let creation: Promise<void> | undefined
  let reportedVersion = initialVersion
  let reportedByFallback = false
  let nativeRevision = 0
  let disposed = false
  const onChange = () => {
    state.dirty = true
    if (running) return
    running = (async () => {
      while (state.dirty) {
        state.dirty = false
        try {
          await refresh()
        } catch (reason) {
          const error = reason instanceof Error ? reason : new Error(String(reason), { cause: reason })
          ctx.logger.warn('config reload at %C failed', filename)
          ctx.logger.warn(error)
        }
      }
    })().finally(() => {
      running = undefined
      // A native event can arrive after the loop exits and before this callback.
      if (state.dirty && !disposed) onChange()
    })
  }
  const onNativeChange = (path: string) => {
    const observed = resolve(path)
    if (disposed || (observed !== filename && observed !== target.filename)) return
    if (!reconciliation) {
      onChange()
      return
    }
    nativeRevision++
    // Capture the version before invoking refresh, which enters the HMR queue
    // synchronously and can itself publish another configuration.
    try {
      const info = statSync(target.filename, { bigint: true, throwIfNoEntry: false })
      const version = info && versionOf(info)
      if (reportedByFallback && version === reportedVersion) return
      reportedByFallback = false
      reportedVersion = version
    } catch (error) {
      onError(error)
    }
    onChange()
  }
  watcher.on('add', onNativeChange)
  watcher.on('change', onNativeChange)
  watcher.on('unlink', onNativeChange)
  const ready = Promise.withResolvers<void>()
  let pending = true
  watcher.once('ready', () => { pending = false; ready.resolve() })
  const onError = (error: unknown): void => {
    // A watcher error after disposal is not actionable: this registration's
    // path is gone and no refresh will run.
    if (disposed) return
    if (pending) { pending = false; ready.reject(error) } else { ctx.logger.warn(error) }
  }
  watcher.on('error', onError)
  const dispose = async () => {
    disposed = true
    reconciliation?.abort()
    // `close()` drops every listener but leaves a scheduled write-settle poll;
    // its straggler stats a file this teardown is deleting, which Windows
    // reports as EPERM, and an 'error' emission with no listener is rethrown
    // as an uncaught exception. Re-attach across the close.
    const closing = watcher.close()
    watcher.on('error', onError)
    await closing
    await creation
    paths.delete(target.filename)
    if (!inTransaction()) await running
  }
  try {
    await ready.promise
    const release = ctx.effect(() => dispose, 'hmr.watchConfig()')
    // macOS can miss a target publication even when the parent watcher is ready.
    if (reconciliation && !reconciliation.signal.aborted) {
      const signal = reconciliation.signal
      const settle = watcher.options.awaitWriteFinish
      const stopped = () => signal.aborted
      creation = (async () => {
        let candidate = initialVersion
        let since = performance.now()
        let addedFile = initialVersion !== undefined
        let lookupFailed = false
        while (!stopped()) {
          try {
            const revision = nativeRevision
            const version = await configVersion(target.filename)
            if (stopped()) return
            if (version === undefined) addedFile = false
            else if (!addedFile) {
              watcher.add(target.filename)
              addedFile = true
            }
            const now = performance.now()
            if (version !== candidate || lookupFailed) { candidate = version; since = now }
            lookupFailed = false
            if (revision === nativeRevision && version !== reportedVersion &&
              (version === undefined || now - since >= (settle ? settle.stabilityThreshold : 0))) {
              reportedVersion = version
              reportedByFallback = true
              onChange()
            }
          } catch (error) {
            // Replacement can race a lookup while the native watcher is silent.
            if (!lookupFailed) onError(error)
            lookupFailed = true
          }
          await delay(settle ? settle.pollInterval : 100, undefined, { signal, ref: false })
        }
      })().catch((error: unknown) => { if (!stopped()) onError(error) })
    }
    return release
  } catch (error) {
    await dispose()
    throw error
  }
}
