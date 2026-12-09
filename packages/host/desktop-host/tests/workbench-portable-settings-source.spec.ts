import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { projectWorkbenchPortableSettings, readWorkbenchPortableSettings } from '../src/workbench-portable-settings-source.ts'

const lifetime = () => new AbortController().signal
const faults = vi.hoisted(() => ({
  resolvedDirectory: undefined as string | undefined,
  beforeRead: undefined as { path: string; run(): void } | undefined,
}))

vi.mock('node:fs/promises', async (load) => {
  const actual = await load<typeof import('node:fs/promises')>()
  return {
    ...actual,
    async realpath(path: string) {
      const resolved = await actual.realpath(path)
      return path === faults.resolvedDirectory ? `${resolved}.replaced` : resolved
    },
    async open(path: string, flags: number) {
      const handle = await actual.open(path, flags)
      if (faults.beforeRead?.path === path) {
        const read = handle.read.bind(handle)
        Object.defineProperty(handle, 'read', { value: (...args: unknown[]) => {
          const fault = faults.beforeRead
          faults.beforeRead = undefined
          fault?.run()
          return Reflect.apply(read, handle, args)
        } })
      }
      return handle
    },
  }
})

function fixture() {
  const profile = mkdtempSync(join(tmpdir(), 'dsh-portable-prefs-'))
  onTestFinished(() => rmSync(profile, { recursive: true, force: true }))
  const directory = join(profile, 'migration-owner-state', '7')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const settingsPath = join(directory, 'settings.yaml')
  const uid = process.getuid!()
  return { profile, directory, settingsPath, uid }
}

it('projects supported preferences without evaluating YAML references or exposing other sections', () => {
  const text = [
    'secret: &local en',
    'locale: { preference: *local }',
    'ui-theme:',
    '  preference: dark',
    '  fontSize: 18',
    '  codeFontSize: 15',
    '  terminalFontSize: 19',
    '  textFontFamily: "Only installed on this Mac"',
    'default-model: { provider: fixture, apiKey: fixture-secret }',
    'workspace: { root: /private/fixture }',
  ].join('\n')
  expect(projectWorkbenchPortableSettings(text)).toEqual({
    theme: 'dark', textFontSize: 18, codeFontSize: 15, terminalFontSize: 19,
  })
  expect(projectWorkbenchPortableSettings([
    'locale: { preference: zh }',
    'ui-theme: { preference: light, fontSize: 10, codeFontSize: 9, terminalFontSize: 21 }',
  ].join('\n'))).toEqual({ locale: 'zh', theme: 'light', textFontSize: 10 })
  expect(projectWorkbenchPortableSettings('locale: { preference: en }\nui-theme: { preference: system }')).toEqual({
    locale: 'en', theme: 'system',
  })
  expect(projectWorkbenchPortableSettings('locale: { preference: fr }\nui-theme: { preference: !!str dark }')).toEqual({})
  expect(projectWorkbenchPortableSettings('')).toEqual({})
  expect(() => projectWorkbenchPortableSettings('- list')).toThrow()
  expect(() => projectWorkbenchPortableSettings('locale: { preference: en, preference: zh }')).toThrow()
})

it.skipIf(process.platform === 'win32')('reads only the private settings file and preserves its bytes and directory entries', async () => {
  const { profile, directory, settingsPath, uid } = fixture()
  const source = 'locale: { preference: en }\nui-theme: { fontSize: 17 }\n'
  writeFileSync(settingsPath, source, { mode: 0o600 })
  const files = readdirSync(directory)
  await expect(readWorkbenchPortableSettings(profile, 7, uid, lifetime())).resolves.toEqual({ locale: 'en', textFontSize: 17 })
  expect(readFileSync(settingsPath, 'utf8')).toBe(source)
  expect(readdirSync(directory)).toEqual(files)
  await expect(readWorkbenchPortableSettings(profile, 7, uid, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  writeFileSync(settingsPath, '')
  await expect(readWorkbenchPortableSettings(profile, 7, uid, lifetime())).resolves.toEqual({})
})

it.skipIf(process.platform === 'win32')('refuses public, linked, oversized or malformed settings files', async () => {
  const { profile, directory, settingsPath, uid } = fixture()
  writeFileSync(settingsPath, 'locale: { preference: en }', { mode: 0o644 })
  const read = () => readWorkbenchPortableSettings(profile, 7, uid, lifetime())
  await expect(read()).rejects.toMatchObject({ code: 'unavailable' })
  chmodSync(settingsPath, 0o600)
  const link = join(directory, 'link')
  linkSync(settingsPath, link)
  await expect(read()).rejects.toMatchObject({ code: 'unavailable' })
  rmSync(link)
  truncateSync(settingsPath, 16 * 1024 * 1024 + 1)
  await expect(read()).rejects.toMatchObject({ code: 'unavailable' })
  writeFileSync(settingsPath, Buffer.from([0xff]))
  await expect(read()).rejects.toThrow()
  rmSync(settingsPath)
  mkdirSync(settingsPath, { mode: 0o700 })
  await expect(read()).rejects.toMatchObject({ code: 'unavailable' })
})

it.skipIf(process.platform === 'win32')('refuses symlinked owner directories and never creates missing state', async () => {
  const { profile, directory, settingsPath, uid } = fixture()
  await expect(readWorkbenchPortableSettings(profile, 7, uid, lifetime())).rejects.toMatchObject({ code: 'ENOENT' })
  expect(readdirSync(directory)).toEqual([])
  chmodSync(directory, 0o755)
  await expect(readWorkbenchPortableSettings(profile, 7, uid, lifetime())).rejects.toMatchObject({ code: 'unavailable' })
  chmodSync(directory, 0o700)
  writeFileSync(settingsPath, '', { mode: 0o600 })
  symlinkSync(directory, join(profile, 'migration-owner-state', '8'))
  await expect(readWorkbenchPortableSettings(profile, 8, uid, lifetime())).rejects.toMatchObject({ code: 'unavailable' })
})

it.skipIf(process.platform === 'win32')('refuses a changed directory identity, a truncated file and atomic replacement', async () => {
  const { profile, directory, settingsPath, uid } = fixture()
  writeFileSync(settingsPath, 'locale: { preference: zh }', { mode: 0o600 })
  const read = () => readWorkbenchPortableSettings(profile, 7, uid, lifetime())
  try {
    faults.resolvedDirectory = directory
    await expect(read()).rejects.toMatchObject({ code: 'unavailable' })
    faults.resolvedDirectory = undefined

    faults.beforeRead = { path: settingsPath, run: () => truncateSync(settingsPath, 0) }
    await expect(read()).rejects.toMatchObject({ code: 'stale' })
    expect(readFileSync(settingsPath, 'utf8')).toBe('')

    writeFileSync(settingsPath, 'locale: { preference: zh }')
    const replacement = join(directory, 'next-settings')
    const nextContents = 'locale: { preference: en }'
    writeFileSync(replacement, nextContents, { mode: 0o600 })
    faults.beforeRead = { path: settingsPath, run: () => renameSync(replacement, settingsPath) }
    await expect(read()).rejects.toMatchObject({ code: 'stale' })
    expect(readFileSync(settingsPath, 'utf8')).toBe(nextContents)
    await expect(read()).resolves.toEqual({ locale: 'en' })
  } finally {
    faults.resolvedDirectory = undefined
    faults.beforeRead = undefined
  }
})
