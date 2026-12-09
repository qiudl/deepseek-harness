import { createHash } from 'node:crypto'
import { lstat, opendir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { parseSkillFile } from '#hub-skills'
import {
  workbenchSkillLocation, WORKBENCH_SKILL_MAX_ENTRIES, WORKBENCH_SKILL_MAX_MARKDOWN_BYTES,
  type HostControlSha256, type WorkbenchSkillEntry, type WorkbenchSkillSelection, type WorkbenchSkillSource,
  workbenchSkillResourcePath, WORKBENCH_SKILL_RESOURCE_MAX_ENTRIES, WORKBENCH_SKILL_RESOURCE_MAX_BYTES,
  WORKBENCH_SKILL_RESOURCE_CHUNK_BYTES, type WorkbenchSkillResource, type WorkbenchSkillResourceRead, type WorkbenchSkillResources,
} from '@deepseek-ai/dsh-host-control-protocol'
import { checkedBytes } from './bundled-plugin-recovery.ts'
import { HostAuthorityError } from './types.ts'

const empty: WorkbenchSkillSource = { kind: 'list', entries: [], unavailable_count: 0 }

async function ownedDirectory(path: string, uid: number): Promise<string> {
  const stat = await lstat(path, { bigint: true })
  if (!stat.isDirectory() || stat.uid !== BigInt(uid) || (stat.mode & 0o022n) !== 0n) {
    throw new HostAuthorityError('unavailable')
  }
  return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`
}

function unavailableEntry(error: unknown): boolean {
  return error instanceof HostAuthorityError && ['unavailable', 'runtime_incompatible'].includes(error.code)
    || error instanceof Error && ['ENOENT', 'ELOOP', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
}

async function readSkill(root: string, uid: number, id: string, signal: AbortSignal):
Promise<{ entry: WorkbenchSkillEntry; markdown: Buffer }> {
  const location = workbenchSkillLocation(id)
  if (!location) throw new HostAuthorityError('invalid_input')
  signal.throwIfAborted()
  const { bundled, name } = location
  const directory = bundled ? join(root, name) : root
  const stamp = await ownedDirectory(directory, uid)
  if (await realpath(directory) !== directory) throw new HostAuthorityError('unavailable')
  const markdown = await checkedBytes(join(directory, bundled ? 'SKILL.md' : `${name}.md`), uid, WORKBENCH_SKILL_MAX_MARKDOWN_BYTES)
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(markdown) } catch { throw new HostAuthorityError('unavailable') }
  const { meta, body } = parseSkillFile(text)
  if (meta.name !== name || typeof meta.description !== 'string' || !meta.description.trim()
    || !body.trim() || text.includes('\0')) throw new HostAuthorityError('unavailable')
  let hasResources = false
  if (bundled) {
    const contents = await opendir(directory)
    for await (const item of contents) {
      signal.throwIfAborted()
      if (item.name !== 'SKILL.md') { hasResources = true; break }
    }
  }
  if (await ownedDirectory(directory, uid) !== stamp) throw new HostAuthorityError('stale')
  signal.throwIfAborted()
  return {
    entry: { id, markdown_digest: createHash('sha256').update(markdown).digest('hex') as HostControlSha256,
      model_invocable: meta['disable-model-invocation'] !== true, user_invocable: meta['user-invocable'] !== false,
      has_resources: hasResources },
    markdown,
  }
}

/**
 * Preview Profile-local Skills or read one exact Markdown revision using existing local identifiers.
 * @param profileRoot Profile directory selected by the authorized Host.
 * @param uid Expected owner of every directory and file used.
 * @param signal Read lifetime.
 * @param selection Previously previewed entry and Markdown digest, when reading its text.
 * @returns A metadata preview or one Markdown document. Resource files stay on the source device.
 */
export async function readWorkbenchSkillSource(
  profileRoot: string, uid: number, signal: AbortSignal, selection?: WorkbenchSkillSelection,
): Promise<WorkbenchSkillSource> {
  signal.throwIfAborted()
  const profileStamp = await ownedDirectory(profileRoot, uid)
  const root = join(await realpath(profileRoot), 'skills')
  let rootStamp: string
  try { rootStamp = await ownedDirectory(root, uid) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    if (selection) throw new HostAuthorityError('stale')
    return empty
  }
  if (await realpath(root) !== root) throw new HostAuthorityError('unavailable')

  let result: WorkbenchSkillSource
  if (selection) {
    try {
      const { entry, markdown } = await readSkill(root, uid, selection.id, signal)
      if (entry.markdown_digest !== selection.markdown_digest) throw new HostAuthorityError('stale')
      result = { kind: 'markdown', entry, markdown_base64url: markdown.toString('base64url') }
    } catch (error) {
      if (unavailableEntry(error)) throw new HostAuthorityError('stale')
      throw error
    }
  } else {
    const ids: string[] = []
    const skills = await opendir(root)
    for await (const item of skills) {
      signal.throwIfAborted()
      if (item.name.startsWith('.')) continue
      const id = item.name.endsWith('.md') ? `flat-${item.name.slice(0, -3)}` : `bundle-${item.name}`
      if (!workbenchSkillLocation(id)) continue
      ids.push(id)
      if (ids.length > WORKBENCH_SKILL_MAX_ENTRIES) throw new HostAuthorityError('unavailable')
    }
    const entries: WorkbenchSkillEntry[] = []
    let unavailableCount = 0
    for (const id of ids.sort()) {
      try { entries.push((await readSkill(root, uid, id, signal)).entry) } catch (error) {
        if (!unavailableEntry(error)) throw error
        unavailableCount++
      }
    }
    result = { kind: 'list', entries, unavailable_count: unavailableCount }
  }
  if (await ownedDirectory(profileRoot, uid) !== profileStamp || await ownedDirectory(root, uid) !== rootStamp) {
    throw new HostAuthorityError('stale')
  }
  signal.throwIfAborted()
  return result
}

const MAX_RESOURCE_TOTAL_BYTES = 64 * 1024 * 1024
const noResources: WorkbenchSkillResources = { kind: 'manifest', files: [], unavailable_count: 0 }

function resourceDescriptor(relativePath: string, bytes: Buffer): WorkbenchSkillResource {
  return { relative_path: relativePath, content_digest: createHash('sha256').update(bytes).digest('hex') as HostControlSha256,
    byte_size: bytes.length }
}

async function skillResourceManifest(root: string, uid: number, signal: AbortSignal): Promise<WorkbenchSkillResources> {
  const files: WorkbenchSkillResource[] = [], seen = new Set<string>()
  let entries = 0, bytes = 0, unavailableCount = 0
  const visit = async (directory: string, relative: string): Promise<void> => {
    const stamp = await ownedDirectory(directory, uid)
    if (await realpath(directory) !== directory) throw new HostAuthorityError('unavailable')
    for await (const item of await opendir(directory)) {
      signal.throwIfAborted()
      if (!relative && item.name === 'SKILL.md') continue
      if (++entries > WORKBENCH_SKILL_RESOURCE_MAX_ENTRIES) throw new HostAuthorityError('unavailable')
      const path = relative ? `${relative}/${item.name}` : item.name
      if (!workbenchSkillResourcePath(path) || (!item.isFile() && !item.isDirectory())) { unavailableCount++; continue }
      const key = path.normalize('NFC').toLowerCase()
      if (seen.has(key)) throw new HostAuthorityError('unavailable')
      seen.add(key)
      const absolute = join(directory, item.name)
      if (item.isDirectory()) { await visit(absolute, path); continue }
      let contents: Buffer
      try { contents = await checkedBytes(absolute, uid, WORKBENCH_SKILL_RESOURCE_MAX_BYTES) } catch (error) {
        if (!unavailableEntry(error)) throw error
        unavailableCount++
        continue
      }
      bytes += contents.length
      if (bytes > MAX_RESOURCE_TOTAL_BYTES) throw new HostAuthorityError('unavailable')
      files.push(resourceDescriptor(path, contents))
    }
    if (await ownedDirectory(directory, uid) !== stamp) throw new HostAuthorityError('stale')
  }
  await visit(root, '')
  files.sort((left, right) => Number(left.relative_path > right.relative_path) - Number(left.relative_path < right.relative_path))
  return { kind: 'manifest', files, unavailable_count: unavailableCount }
}

async function skillResourceChunk(
  root: string, uid: number, read: WorkbenchSkillResourceRead, signal: AbortSignal,
): Promise<WorkbenchSkillResources> {
  if (!workbenchSkillResourcePath(read.relative_path) || !Number.isSafeInteger(read.offset) || read.offset < 0) {
    throw new HostAuthorityError('invalid_input')
  }
  const parts = read.relative_path.split('/')
  const parents = [root]
  let directory = root
  for (const segment of parts.slice(0, -1)) {
    directory = join(directory, segment)
    parents.push(directory)
  }
  try {
    const stamps: string[] = []
    for (const parent of parents) {
      stamps.push(await ownedDirectory(parent, uid))
      if (await realpath(parent) !== parent) throw new HostAuthorityError('unavailable')
    }
    signal.throwIfAborted()
    const bytes = await checkedBytes(join(root, ...parts), uid, WORKBENCH_SKILL_RESOURCE_MAX_BYTES)
    const file = resourceDescriptor(read.relative_path, bytes)
    if (file.content_digest !== read.content_digest) throw new HostAuthorityError('stale')
    if (read.offset >= Math.max(file.byte_size, 1)) throw new HostAuthorityError('invalid_input')
    for (const [index, parent] of parents.entries()) {
      if (await ownedDirectory(parent, uid) !== stamps[index]) throw new HostAuthorityError('stale')
    }
    signal.throwIfAborted()
    return { kind: 'chunk', file, offset: read.offset,
      bytes_base64url: bytes.subarray(read.offset, read.offset + WORKBENCH_SKILL_RESOURCE_CHUNK_BYTES).toString('base64url') }
  } catch (error) {
    if (unavailableEntry(error)) throw new HostAuthorityError('stale')
    throw error
  }
}

/**
 * Inspect portable resources or read one range from the exact digest reported in a preview.
 * @param profileRoot Profile selected by the authorized Host.
 * @param uid Required owner of directories and files used.
 * @param signal Read lifetime.
 * @param selection Previewed Skill and its current Markdown digest.
 * @param read Optional relative file, its previewed content digest and requested byte offset.
 * @returns Resource metadata or one bounded range. No asset is installed or published.
 */
export async function readWorkbenchSkillResources(
  profileRoot: string, uid: number, signal: AbortSignal, selection: WorkbenchSkillSelection, read?: WorkbenchSkillResourceRead,
): Promise<WorkbenchSkillResources> {
  const location = workbenchSkillLocation(selection.id)
  if (!location) throw new HostAuthorityError('invalid_input')
  signal.throwIfAborted()
  const profileStamp = await ownedDirectory(profileRoot, uid)
  await readWorkbenchSkillSource(profileRoot, uid, signal, selection)
  if (!location.bundled) {
    if (read) throw new HostAuthorityError('invalid_input')
    return noResources
  }
  const root = join(await realpath(profileRoot), 'skills')
  const rootStamp = await ownedDirectory(root, uid)
  const directory = join(root, location.name)
  const resources = read ? await skillResourceChunk(directory, uid, read, signal) : await skillResourceManifest(directory, uid, signal)
  await readWorkbenchSkillSource(profileRoot, uid, signal, selection)
  if (await ownedDirectory(profileRoot, uid) !== profileStamp || await ownedDirectory(root, uid) !== rootStamp) {
    throw new HostAuthorityError('stale')
  }
  return resources
}
