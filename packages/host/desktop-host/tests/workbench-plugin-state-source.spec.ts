import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { readWorkbenchPluginState } from '../src/workbench-plugin-state-source.ts'

const faults = vi.hoisted(() => ({ displaced: undefined as string | undefined }))
vi.mock('node:fs/promises', async (load) => {
  const actual = await load<typeof import('node:fs/promises')>()
  return { ...actual, async realpath(path: string) {
    const resolved = await actual.realpath(path)
    return path === faults.displaced ? `${resolved}.elsewhere` : resolved
  } }
})

const localDigest = 'a'.repeat(64)
const plugin = { name: 'ds-bot', version: '0.3.8-slark.1', file: 'bot.tgz', sha256: localDigest, entryIds: ['bot', 'room'] }
const catalog = {
  getForDependency: (name: string, dependency: unknown) =>
    name === plugin.name && dependency === `file:.bundled-plugins/${localDigest}.tgz` ? plugin : undefined,
}

async function fixture(onTestFinished: (cleanup: () => Promise<void>) => void) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-workbench-plugin-'))
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
  const web = join(root, 'profiles/web')
  const manifest = join(web, 'package.json'), webPatch = join(web, 'cordis.patch.yml'), homePatch = join(root, 'cordis.patch.yml')
  const read = (signal = new AbortController().signal) => readWorkbenchPluginState(root, process.getuid!(), signal, catalog)
  const save = (value: unknown) => writeFile(manifest, JSON.stringify(value), { mode: 0o600 })
  return { root, web, manifest, webPatch, homePatch, read, save }
}

describe.skipIf(process.platform === 'win32')('Workbench plugin selections', () => {
  it('reads manifest pins without installed packages, excludes machine-specific sources, and retains explicit bundled toggles', async ({ onTestFinished }) => {
    const { root, web, manifest, webPatch, homePatch, read, save } = await fixture(onTestFinished)
    await expect(read()).resolves.toEqual({ plugins: [], unavailable_count: 0 })
    await mkdir(web, { recursive: true, mode: 0o700 })
    await expect(read()).resolves.toEqual({ plugins: [], unavailable_count: 0 })
    const input = { dependencies: { 'ds-bot': `file:.bundled-plugins/${localDigest}.tgz`, '@scope/exact': '4.5.6',
      relative: 'file:/private/key', ranged: '^4.5.6', ordinary: '3.4.5' }, dsh: { profile: {
      bundles: ['ranged', 'ds-bot', 'relative', 'shipped-template', '@scope/exact'],
    } } }
    await save(input)
    const before = await readFile(manifest, 'utf8')
    const disabled = '- id: bot\n  disabled: true\n- id: room\n  disabled: true\n'
    await writeFile(webPatch, disabled, { mode: 0o600 })
    const npm = { name: '@scope/exact', version: '4.5.6', source: 'npm' }
    const bot = { name: 'ds-bot', version: plugin.version, source: 'bundled' }
    await expect(read()).resolves.toEqual({ plugins: [npm, { ...bot, enabled: false }], unavailable_count: 2 })
    expect(await readFile(manifest, 'utf8')).toBe(before)
    expect(await readFile(webPatch, 'utf8')).toBe(disabled)
    await writeFile(homePatch, '- id: bot\n  disabled: false\n')
    await expect(read()).resolves.toEqual({ plugins: [npm, bot], unavailable_count: 2 })
    await rm(homePatch)
    await writeFile(webPatch, disabled.replace('disabled: true', 'disabled: false'))
    await expect(read()).resolves.toEqual({ plugins: [npm, bot], unavailable_count: 2 })
    await writeFile(webPatch, '- ignored\n- disabled: true\n- id: bot\n  disabled: !!str true\n- id: room\n  disabled: true\n  config: fixture\n')
    await expect(read()).resolves.toEqual({ plugins: [npm, bot], unavailable_count: 2 })
    await writeFile(webPatch, disabled.replaceAll('true', 'false'))
    await expect(read()).resolves.toEqual({ plugins: [npm, { ...bot, enabled: true }], unavailable_count: 2 })
    await expect(readWorkbenchPluginState(root, process.getuid!(), new AbortController().signal, {
      getForDependency: name => name === plugin.name ? { ...plugin, entryIds: [] } : undefined,
    })).resolves.toEqual({ plugins: [npm, bot], unavailable_count: 2 })
    input.dsh.profile.bundles = ['@scope/exact']
    await save(input)
    await expect(read()).resolves.toEqual({ plugins: [npm, { ...bot, enabled: false }], unavailable_count: 0 })
    delete (input.dependencies as Partial<typeof input.dependencies>)['ds-bot']
    await save(input)
    await expect(read()).resolves.toEqual({ plugins: [npm], unavailable_count: 0 })
  })

  it('rejects structurally invalid source files, unsafe directories and links', async ({ onTestFinished }) => {
    const { root, web, manifest, webPatch, read, save } = await fixture(onTestFinished)
    await expect(read(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    await mkdir(web, { recursive: true, mode: 0o700 })
    for (const value of [null, [], '{}', { dsh: { profile: { bundles: 'bad' } } },
      { dsh: { profile: { bundles: ['item', 'item'] } } }, { dsh: { profile: { bundles: [7] } } },
      { dsh: { profile: { bundles: Array.from({ length: 129 }, (_, i) => `bundle-${i}`) } } }]) {
      await save(value)
      await expect(read()).rejects.toMatchObject({ code: 'unavailable' })
    }
    await save({})
    await writeFile(webPatch, 'bad: map\n', { mode: 0o600 })
    await expect(read()).rejects.toMatchObject({ code: 'unavailable' })
    await writeFile(webPatch, '- id: [')
    await expect(read()).rejects.toMatchObject({ code: 'unavailable' })
    await rm(webPatch)
    await chmod(web, 0o777)
    await expect(read()).rejects.toMatchObject({ code: 'unavailable' })
    await chmod(web, 0o700)
    faults.displaced = web
    try { await expect(read()).rejects.toMatchObject({ code: 'unavailable' }) } finally { faults.displaced = undefined }
    const count = Array.from({ length: 128 }, (_, i) => `bundle-${i}`)
    await save({ dsh: { profile: { bundles: count } }, dependencies: {
      ...Object.fromEntries(count.map(name => [name, '1.2.3'])), 'ds-bot': `file:.bundled-plugins/${localDigest}.tgz`,
    } })
    await expect(read()).rejects.toMatchObject({ code: 'unavailable' })
    const foreign = join(root, 'foreign.json')
    await writeFile(foreign, '{}')
    await rm(manifest)
    await symlink(foreign, manifest)
    await expect(read()).rejects.toMatchObject({ code: 'ELOOP' })
    await rm(manifest)
    await writeFile(manifest, Buffer.alloc(1_048_577, 65))
    await expect(read()).rejects.toMatchObject({ code: 'runtime_incompatible' })
    await writeFile(manifest, Buffer.from([255]))
    await expect(read()).rejects.toThrow(TypeError)
  })

  it('invalidates a snapshot if projection inputs changed while the selection was being read', async ({ onTestFinished }) => {
    const { root, web, manifest, save } = await fixture(onTestFinished)
    await mkdir(web, { recursive: true, mode: 0o700 })
    await save({})
    const signal = new AbortController().signal
    const required = vi.spyOn(signal, 'throwIfAborted')
    required.mockImplementation(() => {
      if (required.mock.calls.length === 5) writeFileSync(manifest, '{"dependencies":{}}')
    })
    await expect(readWorkbenchPluginState(root, process.getuid!(), signal)).rejects.toMatchObject({ code: 'stale' })
  })
})
