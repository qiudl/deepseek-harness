import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { HostControlSha256, WorkbenchSkillSelection } from '@deepseek-ai/dsh-host-control-protocol'
import { readWorkbenchSkillSource } from '../src/workbench-skill-source.ts'

const faults = vi.hoisted(() => ({ displaced: '', recheck: '', reads: 0 }))
vi.mock('node:fs/promises', async (load) => {
  const actual = await load<typeof import('node:fs/promises')>()
  return {
    ...actual,
    async realpath(path: string) {
      const resolved = await actual.realpath(path)
      return path === faults.displaced ? `${resolved}.elsewhere` : resolved
    },
    async lstat(path: string, options?: { bigint?: boolean }) {
      if (path === faults.recheck && ++faults.reads === 2) await actual.writeFile(join(path, '.changed'), '')
      return actual.lstat(path, options)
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
