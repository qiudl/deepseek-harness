import { createHash } from 'node:crypto'
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { HostControlSha256, WorkbenchSkillSelection } from '@deepseek-ai/dsh-host-control-protocol'
import { readWorkbenchSkillResources, readWorkbenchSkillSource } from '../src/workbench-skill-source.ts'

const faults = vi.hoisted(() => ({ displaced: '', recheck: '', recheckAt: 2, reads: 0, duplicate: '', unreadable: '' }))
vi.mock('node:fs/promises', async (load) => {
  const actual = await load<typeof import('node:fs/promises')>()
  return {
    ...actual,
    async realpath(path: string) {
      const resolved = await actual.realpath(path)
      return path === faults.displaced ? `${resolved}.elsewhere` : resolved
    },
    async lstat(path: string, options?: { bigint?: boolean }) {
      if (path === faults.recheck && ++faults.reads === faults.recheckAt) await actual.writeFile(join(path, '.changed'), '')
      return actual.lstat(path, options)
    },
    async open(path: string, flags: number) {
      if (path === faults.unreadable) throw Object.assign(Error('fixture access denied'), { code: 'EACCES' })
      return actual.open(path, flags)
    },
    async opendir(path: string) {
      const directory = await actual.opendir(path)
      if (path === faults.duplicate) {
        const iterate = directory[Symbol.asyncIterator].bind(directory)
        Object.defineProperty(directory, Symbol.asyncIterator, { value: async function* () {
          for await (const item of { [Symbol.asyncIterator]: iterate }) { yield item; yield item }
        } })
      }
      return directory
    },
  }
})

const body = (name: string, extra = '') => `---\nname: ${name}\ndescription: Local fixture\n${extra}---\nRead the selected input.\n`
const digest = (value: string) => createHash('sha256').update(value).digest('hex') as HostControlSha256

async function fixture() {
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'dsh-workbench-skill-')))
  onTestFinished(async () => { await rm(profile, { recursive: true, force: true }) })
  const skills = join(profile, 'skills')
  return { profile, skills, read: (selection?: WorkbenchSkillSelection, signal = new AbortController().signal) =>
    readWorkbenchSkillSource(profile, process.getuid!(), signal, selection) }
}

it.skipIf(process.platform === 'win32')('lists local Markdown metadata, reads one digest-bound document and leaves resource bytes private', async () => {
  const { skills, read } = await fixture()
  const flat = body('same')
  const bundle = body('same', 'disable-model-invocation: true\nuser-invocable: false\n')
  const selected = { id: 'bundle-same', markdown_digest: digest(bundle) }
  await expect(read()).resolves.toEqual({ kind: 'list', entries: [], unavailable_count: 0 })
  await expect(read(selected)).rejects.toMatchObject({ code: 'stale' })
  await mkdir(join(skills, 'same'), { recursive: true, mode: 0o700 })
  await writeFile(join(skills, 'same.md'), flat)
  await writeFile(join(skills, 'same', 'SKILL.md'), bundle)
  await writeFile(join(skills, 'same', 'private.txt'), 'device only')
  await writeFile(join(skills, 'wrong.md'), body('different'))
  await writeFile(join(skills, 'invalid-utf8.md'), Buffer.from([0xff]))
  await writeFile(join(skills, '.private'), 'device only')
  await writeFile(join(skills, 'Cannot-Be-A-Skill'), 'not an identifier')
  const bundled = { ...selected, model_invocable: false, user_invocable: false, has_resources: true }
  await expect(read()).resolves.toEqual({ kind: 'list', entries: [bundled,
    { id: 'flat-same', markdown_digest: digest(flat), model_invocable: true, user_invocable: true, has_resources: false }], unavailable_count: 2 })
  await expect(read(selected)).resolves.toEqual({ kind: 'markdown', entry: bundled,
    markdown_base64url: Buffer.from(bundle).toString('base64url') })
  expect(await readFile(join(skills, 'same', 'private.txt'), 'utf8')).toBe('device only')
  const changed = bundle.replace('selected input', 'changed input')
  await writeFile(join(skills, 'same', 'SKILL.md'), changed)
  await expect(read(selected)).rejects.toMatchObject({ code: 'stale' })
  await expect(read({ id: 'flat-wrong', markdown_digest: digest(flat) })).rejects.toMatchObject({ code: 'stale' })
  await expect(read({ id: 'flat-../private', markdown_digest: digest(flat) })).rejects.toMatchObject({ code: 'invalid_input' })
  await expect(read(undefined, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
})

it.skipIf(process.platform === 'win32')('rejects linked or unsafe roots and blocks a directory change during inspection', async () => {
  const { skills, profile, read } = await fixture()
  await mkdir(skills, { mode: 0o700 })
  await chmod(skills, 0o777)
  await expect(read()).rejects.toMatchObject({ code: 'unavailable' })
  await chmod(skills, 0o700)
  await symlink(join(profile, 'outside.md'), join(skills, 'outside.md'))
  await writeFile(join(profile, 'outside.md'), body('outside'))
  await expect(read()).resolves.toEqual({ kind: 'list', entries: [], unavailable_count: 1 })
  faults.displaced = skills
  try { await expect(read()).rejects.toMatchObject({ code: 'unavailable' }) } finally { faults.displaced = '' }
  const bundled = join(skills, 'bundle')
  await mkdir(bundled, { mode: 0o700 })
  await writeFile(join(bundled, 'SKILL.md'), body('bundle'))
  faults.displaced = bundled
  try { await expect(read()).resolves.toMatchObject({ unavailable_count: 2 }) } finally { faults.displaced = '' }
  faults.recheck = bundled
  faults.reads = 0
  try { await expect(read()).rejects.toMatchObject({ code: 'stale' }) } finally { faults.recheck = '' }
  faults.recheck = skills
  faults.reads = 0
  try { await expect(read()).rejects.toMatchObject({ code: 'stale' }) } finally { faults.recheck = '' }
})

it.skipIf(process.platform === 'win32')('bounds the entry count and Markdown read size', async () => {
  const { skills, read } = await fixture()
  await mkdir(skills, { mode: 0o700 })
  await writeFile(join(skills, 'large.md'), Buffer.alloc(32_769, 97))
  await expect(read()).resolves.toEqual({ kind: 'list', entries: [], unavailable_count: 1 })
  await Promise.all(Array.from({ length: 128 }, (_, n) => writeFile(join(skills, `fixture-${n}.md`), '')))
  await expect(read()).rejects.toMatchObject({ code: 'unavailable' })
})

it.skipIf(process.platform === 'win32')('reads a portable resource manifest and ranges from its exact selected digests', async () => {
  const { profile, skills } = await fixture()
  const uid = process.getuid!(), signal = new AbortController().signal
  const markdown = body('bundle')
  const selection = { id: 'bundle-bundle', markdown_digest: digest(markdown) }
  const bundle = join(skills, 'bundle'), nested = join(bundle, 'references')
  await mkdir(nested, { recursive: true, mode: 0o700 })
  await writeFile(join(bundle, 'SKILL.md'), markdown)
  await writeFile(join(bundle, 'secret.pem'), 'local only')
  await writeFile(join(bundle, '.env'), 'local only')
  await writeFile(join(bundle, 'empty.txt'), '')
  await symlink(join(bundle, 'SKILL.md'), join(bundle, 'alias.txt'))
  await link(join(bundle, 'SKILL.md'), join(bundle, 'hardlink.txt'))
  await expect(readWorkbenchSkillResources(profile, uid, signal, selection)).rejects.toMatchObject({ code: 'stale' })
  await rm(join(bundle, 'hardlink.txt'))
  const data = 'a'.repeat(32_768) + 'tail'
  const relativePath = 'references/示例.txt'
  await writeFile(join(bundle, relativePath), data)
  const file = { relative_path: relativePath, content_digest: digest(data), byte_size: data.length }
  const empty = { relative_path: 'empty.txt', content_digest: digest(''), byte_size: 0 }
  await expect(readWorkbenchSkillResources(profile, uid, signal, selection)).resolves.toEqual({
    kind: 'manifest', files: [empty, file], unavailable_count: 3,
  })
  await expect(readWorkbenchSkillResources(profile, uid, signal, selection, { ...file, offset: 0 })).resolves.toEqual({
    kind: 'chunk', file, offset: 0, bytes_base64url: Buffer.from(data.slice(0, 32_768)).toString('base64url'),
  })
  await expect(readWorkbenchSkillResources(profile, uid, signal, selection, { ...file, offset: 32_768 })).resolves.toEqual({
    kind: 'chunk', file, offset: 32_768, bytes_base64url: Buffer.from('tail').toString('base64url'),
  })
  await expect(readWorkbenchSkillResources(profile, uid, signal, selection, { ...empty, offset: 0 })).resolves.toEqual({
    kind: 'chunk', file: empty, offset: 0, bytes_base64url: '',
  })
  await expect(readWorkbenchSkillResources(profile, uid, signal, selection, { ...file, offset: data.length }))
    .rejects.toMatchObject({ code: 'invalid_input' })
  await expect(readWorkbenchSkillResources(profile, uid, signal, selection, { ...file, relative_path: '../secret.pem', offset: 0 }))
    .rejects.toMatchObject({ code: 'invalid_input' })
  await expect(readWorkbenchSkillResources(profile, uid, signal, selection, { ...file, relative_path: 'alias.txt', offset: 0 }))
    .rejects.toMatchObject({ code: 'stale' })
  await writeFile(join(bundle, relativePath), data.replace('tail', 'edit'))
  await expect(readWorkbenchSkillResources(profile, uid, signal, selection, { ...file, offset: 32_768 }))
    .rejects.toMatchObject({ code: 'stale' })
  const flat = { id: 'flat-flat', markdown_digest: digest(body('flat')) }
  await writeFile(join(skills, 'flat.md'), body('flat'))
  await expect(readWorkbenchSkillResources(profile, uid, signal, flat))
    .resolves.toEqual({ kind: 'manifest', files: [], unavailable_count: 0 })
  await expect(readWorkbenchSkillResources(profile, uid, signal, flat, { ...file, offset: 0 }))
    .rejects.toMatchObject({ code: 'invalid_input' })
  await expect(readWorkbenchSkillResources(profile, uid, signal, { ...selection, id: '../bundle' }))
    .rejects.toMatchObject({ code: 'invalid_input' })
})

it.skipIf(process.platform === 'win32')('enforces resource inventory limits and rejects unstable parent paths', async () => {
  const { profile, skills } = await fixture()
  const uid = process.getuid!(), signal = new AbortController().signal
  const markdown = body('bundle'), selection = { id: 'bundle-bundle', markdown_digest: digest(markdown) }
  const bundle = join(skills, 'bundle'), nested = join(bundle, 'resources')
  await mkdir(nested, { recursive: true, mode: 0o700 })
  await writeFile(join(bundle, 'SKILL.md'), markdown)
  const resource = join(nested, 'asset.txt')
  await writeFile(resource, 'asset')
  const range = { relative_path: 'resources/asset.txt', content_digest: digest('asset'), offset: 0 }
  faults.duplicate = nested
  try { await expect(readWorkbenchSkillResources(profile, uid, signal, selection)).rejects.toMatchObject({ code: 'unavailable' }) }
  finally { faults.duplicate = '' }
  faults.unreadable = resource
  try { await expect(readWorkbenchSkillResources(profile, uid, signal, selection)).rejects.toMatchObject({ code: 'EACCES' }) }
  finally { faults.unreadable = '' }
  faults.recheck = profile
  faults.recheckAt = 6
  faults.reads = 0
  try { await expect(readWorkbenchSkillResources(profile, uid, signal, selection)).rejects.toMatchObject({ code: 'stale' }) }
  finally { faults.recheck = ''; faults.recheckAt = 2 }
  faults.displaced = nested
  try {
    await expect(readWorkbenchSkillResources(profile, uid, signal, selection)).rejects.toMatchObject({ code: 'unavailable' })
    await expect(readWorkbenchSkillResources(profile, uid, signal, selection, range)).rejects.toMatchObject({ code: 'stale' })
  } finally { faults.displaced = '' }
  faults.recheck = nested
  faults.reads = 0
  try { await expect(readWorkbenchSkillResources(profile, uid, signal, selection, range)).rejects.toMatchObject({ code: 'stale' }) }
  finally { faults.recheck = '' }
  faults.recheck = nested
  faults.reads = 0
  try {
    await rm(join(nested, '.changed'))
    await expect(readWorkbenchSkillResources(profile, uid, signal, selection)).rejects.toMatchObject({ code: 'stale' })
  } finally { faults.recheck = '' }
  await truncate(resource, 8 * 1024 * 1024 + 1)
  await expect(readWorkbenchSkillResources(profile, uid, signal, selection)).resolves.toMatchObject({ unavailable_count: 2 })
  await rm(nested, { recursive: true })
  const names = Array.from({ length: 129 }, (_, n) => join(bundle, `asset-${n}.txt`))
  await Promise.all(names.map(path => writeFile(path, '')))
  await expect(readWorkbenchSkillResources(profile, uid, signal, selection)).rejects.toMatchObject({ code: 'unavailable' })
  await Promise.all(names.slice(9).map(path => rm(path)))
  await Promise.all(names.slice(0, 9).map(path => truncate(path, 8 * 1024 * 1024)))
  await expect(readWorkbenchSkillResources(profile, uid, signal, selection)).rejects.toMatchObject({ code: 'unavailable' })
})
