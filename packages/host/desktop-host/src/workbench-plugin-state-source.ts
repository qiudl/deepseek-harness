import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { isMap, isScalar, isSeq, parseDocument } from 'yaml'
import {
  parseWorkbenchPluginPin, parseWorkbenchPluginState,
  type WorkbenchPluginPin, type WorkbenchPluginState,
} from '@deepseek-ai/dsh-host-control-protocol'
import { checkedBytes } from './bundled-plugin-recovery.ts'
import type { BundledPluginCatalog } from './bundled-plugins.ts'
import { HostAuthorityError } from './types.ts'

const MAX_SOURCE_BYTES = 1_048_576
const emptyState: WorkbenchPluginState = { plugins: [], unavailable_count: 0 }

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HostAuthorityError('unavailable')
  return value as Record<string, unknown>
}

function localToggles(text: string | undefined): Map<string, boolean | undefined> {
  const document = parseDocument(text ?? '', { prettyErrors: false, uniqueKeys: true })
  const result = new Map<string, boolean | undefined>()
  if (document.errors.length || (document.contents !== null && !isSeq(document.contents))) {
    throw new HostAuthorityError('unavailable')
  }
  for (const row of document.contents?.items ?? []) {
    if (!isMap(row) || row.tag !== undefined) continue
    const id = row.get('id', true)
    if (!isScalar(id) || typeof id.value !== 'string' || id.tag !== undefined) continue
    const disabled = row.get('disabled', true)
    result.set(id.value, row.items.length === 2 && isScalar(disabled) && disabled.tag === undefined
      && typeof disabled.value === 'boolean' ? !disabled.value : undefined)
  }
  return result
}

function projectPluginState(
  manifestText: string, webPatch: string | undefined, homePatch: string | undefined,
  catalog?: Pick<BundledPluginCatalog, 'getForDependency'>,
): WorkbenchPluginState {
  const manifest = object(JSON.parse(manifestText))
  const profile = object(object(manifest.dsh ?? {}).profile ?? {})
  const selected: unknown = profile.bundles ?? []
  if (!Array.isArray(selected) || selected.length > 128
    || selected.some(name => typeof name !== 'string') || new Set(selected).size !== selected.length) {
    throw new HostAuthorityError('unavailable')
  }
  const dependencies = object(manifest.dependencies ?? {})
  const names = new Set<string>(selected)
  for (const [name, source] of Object.entries(dependencies)) {
    if (catalog?.getForDependency(name, source)) names.add(name)
  }
  const local = localToggles(webPatch), home = localToggles(homePatch)
  const plugins: WorkbenchPluginPin[] = []
  let unavailableCount = 0
  for (const name of [...names].sort()) {
    if (!Object.hasOwn(dependencies, name)) continue
    const dependency = dependencies[name]
    const bundled = catalog?.getForDependency(name, dependency)
    let enabled: boolean | undefined
    if (bundled && Array.isArray(profile.bundles)) {
      if (!selected.includes(name)) enabled = false
      else {
        const [firstId] = bundled.entryIds
        const first = firstId === undefined ? undefined : local.get(firstId)
        if (typeof first === 'boolean' && bundled.entryIds.every(id => !home.has(id) && local.get(id) === first)) enabled = first
      }
    }
    const pin = parseWorkbenchPluginPin({ name, source: bundled ? 'bundled' : 'npm',
      version: bundled?.version ?? dependency, ...(enabled === undefined ? {} : { enabled }) })
    if (pin) plugins.push(pin)
    else unavailableCount++
  }
  const state = parseWorkbenchPluginState({ plugins, unavailable_count: unavailableCount })
  if (!state) throw new HostAuthorityError('unavailable')
  return state
}

/**
 * Read the Profile's recorded plugin pins without resolving installed code or bringing up a worker.
 * @param profileRoot Owner-private Profile selected through the Host.
 * @param uid Required operating-system owner.
 * @param signal Request lifetime.
 * @param catalog Trusted embedding catalog for known content-addressed dependencies.
 * @returns Stable portable selections and a count of unavailable declared sources.
 */
export async function readWorkbenchPluginState(
  profileRoot: string, uid: number, signal: AbortSignal, catalog?: Pick<BundledPluginCatalog, 'getForDependency'>,
): Promise<WorkbenchPluginState> {
  const profiles = join(profileRoot, 'profiles'), web = join(profiles, 'web')
  const paths = [profileRoot, profiles, web]
  const directories = async () => {
    const ids: string[] = []
    for (const path of paths) {
      const stat = await lstat(path, { bigint: true })
      if (!stat.isDirectory() || stat.uid !== BigInt(uid) || (stat.mode & 0o022n) !== 0n) {
        throw new HostAuthorityError('unavailable')
      }
      ids.push(`${stat.dev}:${stat.ino}`)
    }
    if (await realpath(web) !== join(await realpath(profileRoot), 'profiles', 'web')) {
      throw new HostAuthorityError('unavailable')
    }
    return ids.join('/')
  }
  const read = async (path: string): Promise<string | undefined> => {
    signal.throwIfAborted()
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(await checkedBytes(path, uid, MAX_SOURCE_BYTES))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
  signal.throwIfAborted()
  let before: string
  try { before = await directories() } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState
    throw error
  }
  const files = [join(web, 'package.json'), join(web, 'cordis.patch.yml'), join(profileRoot, 'cordis.patch.yml')] as const
  const parts = await Promise.all(files.map(read))
  const current = await Promise.all(files.map(read))
  if (parts.some((value, index) => value !== current[index]) || await directories() !== before) {
    throw new HostAuthorityError('stale')
  }
  signal.throwIfAborted()
  const [manifest, webPatch, homePatch] = parts
  return manifest === undefined ? emptyState : projectPluginState(manifest, webPatch, homePatch, catalog)
}
