import { createHash, randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { HostControlSha256, WorkbenchSkillInstallCommand } from '@deepseek-ai/dsh-host-control-protocol'
import { WorkbenchSkillInstall } from '../src/workbench-skill-install.ts'

function digest(bytes: Buffer): HostControlSha256 {
  return createHash('sha256').update(bytes).digest('hex') as HostControlSha256
}

function fixture() {
  const owner = new AbortController()
  const transfer = new WorkbenchSkillInstall()
  const install = vi.fn(async () => {})
  const verifyTarget = vi.fn(async () => {})
  const input = { binding: 'account-a', ownerSignal: owner.signal, signal: owner.signal, verifyTarget, install }
  const operationId = randomUUID()
  const markdown = Buffer.from('---\nname: checklist\ndescription: Portable checklist\n---\nCheck the bundle.\n')
  const asset = Buffer.from('check one\ncheck two\n')
  const begin: WorkbenchSkillInstallCommand = {
    kind: 'begin', operation_id: operationId, name: 'checklist', target_fingerprint: digest(Buffer.from('preview')),
    markdown_digest: digest(markdown), markdown_bytes: markdown.length, files: [
      { relative_path: 'references/check.txt', content_digest: digest(asset), byte_size: asset.length },
    ],
  }
  const part = (file_index: number, offset: number, bytes: Buffer): WorkbenchSkillInstallCommand => ({
    kind: 'write', operation_id: operationId, file_index, offset, bytes_base64url: bytes.toString('base64url'),
  })
  const finish: WorkbenchSkillInstallCommand = { kind: 'commit', operation_id: operationId }
  return { owner, transfer, install, verifyTarget, input, begin, part, finish, markdown, asset }
}

describe('confirmed Workbench Skill install', () => {
  it('waits for every byte, then installs once and returns a scoped receipt on retry', async () => {
    const data = fixture()
    try {
      const send = (command: WorkbenchSkillInstallCommand) => data.transfer.run(data.input, command)
      await expect(send(data.begin)).resolves.toMatchObject({ kind: 'started' })
      await expect(send(data.part(0, 0, data.markdown))).resolves.toMatchObject({ kind: 'staged', next_offset: data.markdown.length })
      await expect(send(data.finish)).rejects.toMatchObject({ code: 'stale' })
      expect(data.install).not.toHaveBeenCalled()
      await send(data.part(1, 0, data.asset))
      const receipt = await send(data.finish)
      await expect(send(data.finish)).resolves.toEqual(receipt)
      expect(receipt).toMatchObject({ kind: 'installed' })
      expect(data.install).toHaveBeenCalledExactlyOnceWith('checklist', data.markdown.toString('utf8'), [
        { path: 'references/check.txt', data: data.asset, executable: false },
      ], expect.any(AbortSignal))
      expect(data.verifyTarget).toHaveBeenCalledTimes(2)
      await expect(data.transfer.run({ ...data.input, binding: 'account-b' }, data.finish)).rejects.toMatchObject({ code: 'stale' })
    } finally { data.owner.abort() }
  })

  it('rejects a corrupt attachment before writing and frees a disconnected transfer', async () => {
    const data = fixture()
    try {
      await data.transfer.run(data.input, data.begin)
      await data.transfer.run(data.input, data.part(0, 0, data.markdown))
      await data.transfer.run(data.input, data.part(1, 0, Buffer.alloc(data.asset.length)))
      await expect(data.transfer.run(data.input, data.finish)).rejects.toMatchObject({ code: 'stale' })
      expect(data.install).not.toHaveBeenCalled()
      await data.transfer.run(data.input, data.begin)
      await expect(data.transfer.run(data.input, { ...data.finish, kind: 'abort' })).resolves.toMatchObject({ kind: 'aborted' })
      await expect(data.transfer.run(data.input, data.finish)).rejects.toMatchObject({ code: 'stale' })
      await data.transfer.run(data.input, data.begin)
    } finally { data.owner.abort() }
    const next = fixture()
    try {
      await expect(data.transfer.run(next.input, next.begin)).resolves.toMatchObject({ kind: 'started' })
    } finally { next.owner.abort() }
  })
})
