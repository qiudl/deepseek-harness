import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { boot, loadOptionalPatches } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import type { ModuleLoaderV2 } from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { startHttpMcpFixture } from '../../../mcp/mcp-client/tests/http-fixture.ts'
import { FileExtensionReceipts, ProfileExtensionOperations } from '../src/extension-operations.ts'
import { ProfileMcpExecutor } from '../src/profile-mcp-executor.ts'

it('loads the installed Hub MCP rows through the real Loader and calls the discovered MCP tool', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hmcp-load-')); const profileId = randomUUID()
  const web = join(root, 'profiles', 'web'); mkdirSync(web, { recursive: true, mode: 0o700 })
  const config = join(web, 'cordis.yml')
  writeFileSync(config, JSON.stringify([
    { id: 'session-data', name: '@deepseek-ai/dsh-session-data-persisted' },
    { id: 'session-projections', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-registry-native' },
  ]))
  const endpoint = await startHttpMcpFixture()
  const replacement = await startHttpMcpFixture()
  let ctx: Context | undefined
  const executor = new ProfileMcpExecutor({ profileRoot: (id) => { if (id !== profileId) throw Error('wrong Profile'); return root },
    uid: process.getuid!(), reload: async () => {
      await ctx?.fiber.dispose()
      ctx = await boot('host-mcp-test', config, loadOptionalPatches('host-mcp-test', join(web, 'cordis.patch.yml')),
        (context) => {
          // Resolve real plugins through Vitest so coverage needs no built lib tree.
          context.loader.internal = {
            version: 'v2',
            loadCache: new Map() as ModuleLoaderV2['loadCache'],
            register() { throw Error('unexpected Loader register') },
            getOrCreateModuleJob() { throw Error('unexpected Loader module job') },
            resolveSync() { throw Error('unexpected Loader resolve') },
            load() { throw Error('unexpected Loader load') },
            async import(specifier: string) {
              if (specifier === '@deepseek-ai/dsh-session-data-persisted') return import('@deepseek-ai/dsh-session-data-persisted')
              if (specifier === '@deepseek-ai/dsh-session-projection') return import('@deepseek-ai/dsh-session-projection')
              if (specifier === '@deepseek-ai/dsh-system-prompt') return import('@deepseek-ai/dsh-system-prompt')
              if (specifier === '@deepseek-ai/dsh-tools') return import('@deepseek-ai/dsh-tools')
              if (specifier === '@deepseek-ai/dsh-tool-registry-native') return import('@deepseek-ai/dsh-tool-registry-native')
              if (specifier === '@deepseek-ai/dsh-mcp-client') return import('@deepseek-ai/dsh-mcp-client')
              throw Error(`unexpected Loader import: ${specifier}`)
            },
          }
        })
    } })
  const operations = new ProfileExtensionOperations(new FileExtensionReceipts(join(root, 'receipts'), process.getuid!()), executor, { now: () => 1000 })
  onTestFinished(async () => {
    await operations.dispose(); await ctx?.fiber.dispose(); await endpoint.close(); await replacement.close()
    rmSync(root, { recursive: true, force: true })
  })
  const plan = await operations.prepare(() => profileId, 'mcp', JSON.stringify({ mcpServers: { installed: { url: endpoint.url } } }))
  const id = randomUUID(); operations.commit(() => profileId, plan.planId, id); await operations.settled()
  expect(operations.status(() => profileId, id).state).toBe('succeeded')
  if (!ctx) throw Error('Profile did not start')
  expect(ctx.tools.get('mcp__installed__ping')).toBeDefined()
  const result = await ctx.tools.execute({ signal: new AbortController().signal, calls: [{ type: 'tool-call', id: ToolCallId('installed-ping'), name: 'mcp__installed__ping', arguments: '{}' }] })
  expect(result.results[0]!.result.isError).toBe(false)
  expect(result.results[0]!.result.content).toContainEqual({ type: 'text', text: 'pong' })
  const update = await operations.prepare(() => profileId, 'mcp', JSON.stringify({ action: 'update', id: 'mcp-installed',
    mcpServers: { installed: { url: replacement.url, headers: { Authorization: 'fixture-new' } } } }))
  const updateId = randomUUID(); operations.commit(() => profileId, update.planId, updateId); await operations.settled()
  expect(operations.status(() => profileId, updateId).state).toBe('succeeded')
  const oldRequests = endpoint.authorization.length
  const updatedResult = await ctx.tools.execute({ signal: new AbortController().signal, calls: [{ type: 'tool-call', id: ToolCallId('updated-ping'), name: 'mcp__installed__ping', arguments: '{}' }] })
  expect(updatedResult.results[0]!.result.isError).toBe(false)
  expect(replacement.authorization).toContain('fixture-new')
  expect(endpoint.authorization.length).toBe(oldRequests)
  const removal = await operations.prepare(() => profileId, 'mcp', JSON.stringify({ action: 'remove', id: 'mcp-installed' }))
  expect(ctx.tools.get('mcp__installed__ping')).toBeDefined()
  const removalId = randomUUID(); operations.commit(() => profileId, removal.planId, removalId); await operations.settled()
  expect(operations.status(() => profileId, removalId).state).toBe('succeeded')
  expect(ctx.tools.get('mcp__installed__ping')).toBeUndefined()
  expect(await executor.inventory(profileId)).toEqual([])
}, 20_000)
