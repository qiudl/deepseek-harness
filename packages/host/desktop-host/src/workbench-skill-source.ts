import { createHash } from 'node:crypto'
import { lstat, opendir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { parseSkillFile } from '#hub-skills'
import {
  workbenchSkillLocation, WORKBENCH_SKILL_MAX_ENTRIES, WORKBENCH_SKILL_MAX_MARKDOWN_BYTES,
  type HostControlSha256, type WorkbenchSkillEntry, type WorkbenchSkillSelection, type WorkbenchSkillSource,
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
