import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { create } from 'tar'
import { expect, it, onTestFinished } from 'vitest'
import { installedRuntimeEntryOrigins } from '../src/installed-runtime-entry-origins.ts'

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

it.skipIf(process.platform === 'win32')('projects macOS native pins only onto the matching installed Profile bundle', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'runtime-entry-origins-')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const runtime = join(root, 'runtime.js')
  const files = {
    'package.json': JSON.stringify({ name: 'ds-bot', version: '0.3.8-slark.1.4' }),
    'index.js': 'plugin entry',
    'src/host/project-operation-native-entry.js': 'entry source',
    'src/host/project-operation-journal.js': 'journal source',
    'src/host/other.js': 'an imported module',
  }
  const packageRoot = join(root, 'package')
  await mkdir(join(packageRoot, 'src', 'host'), { recursive: true, mode: 0o700 })
  for (const [path, content] of Object.entries(files)) await writeFile(join(packageRoot, path), content, { mode: 0o600 })
  await writeFile(runtime, 'runtime', { mode: 0o600 })
  const archive = join(root, 'ds-bot.tgz')
  await create({ gzip: true, cwd: root, file: archive, portable: true }, ['package'])
  const bytes = await readFile(archive)
  const archiveSha256 = hash(bytes)
  const boot = {
    schemaVersion: 2,
    implementationDigest: hash('entry'),
    compositionDigest: hash('composition'),
    historicalCompositionDigests: [hash('previous composition')],
    runtimeArtifactPins: [{ path: runtime, sha256: hash('runtime') }],
    plugin: { packageName: 'ds-bot', packageVersion: '0.3.8-slark.1.4', sourceSha: 'a'.repeat(40),
      archiveSha256,
      artifactPins: Object.entries(files).slice(0, 4).map(([relativePath, content]) => ({ relativePath, sha256: hash(content) })) },
  }
  const origins = installedRuntimeEntryOrigins(JSON.stringify(boot), process.getuid!()).forProfile!
  const profile = join(root, 'owned')
  expect(await origins(profile)).toBeUndefined()

  const web = join(profile, 'profiles', 'web')
  const installed = join(web, 'node_modules', 'ds-bot')
  await mkdir(join(web, '.bundled-plugins'), { recursive: true, mode: 0o700 })
  await writeFile(join(web, 'package.json'), JSON.stringify({ dependencies: { 'ds-bot': 'file:.bundled-plugins/' + archiveSha256 + '.tgz' } }))
  await writeFile(join(web, '.bundled-plugins', archiveSha256 + '.tgz'), bytes)
  await cp(packageRoot, installed, { recursive: true })
  const actual = await origins(profile)
  expect(actual).toMatchObject({ schemaVersion: 1, implementationDigest: boot.implementationDigest,
    compositionDigest: boot.compositionDigest, historicalCompositionDigests: boot.historicalCompositionDigests })
  expect(actual?.artifactPins.map(pin => pin.path)).toEqual([
    runtime, ...boot.plugin.artifactPins.map(pin => join(installed, pin.relativePath)),
  ])

  await writeFile(join(installed, 'src/host/other.js'), 'drifted dependency')
  expect(await origins(profile)).toBeUndefined()
  await writeFile(join(installed, 'src/host/other.js'), files['src/host/other.js'])
  await writeFile(runtime, 'drifted runtime')
  expect(await origins(profile)).toBeUndefined()
  await writeFile(runtime, 'runtime')
  const aliased = join(root, 'aliased')
  await symlink(profile, aliased)
  expect(await origins(aliased)).toBeUndefined()

  const traversal = structuredClone(boot)
  traversal.plugin.artifactPins[0]!.relativePath = '../package.json'
  expect(() => installedRuntimeEntryOrigins(JSON.stringify(traversal), process.getuid!())).toThrow('invalid_runtime_entry_bootstrap')
})
