/** Readonly provider inspection follows the same real scoped selection and unloaded sentinel as dispatch. */
import { Context } from '@deepseek-ai/cordis'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import Tools from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { expect, it, onTestFinished, vi } from 'vitest'

it('returns the actual inherited and scoped identity without invoking it, and never bypasses an unloaded scope', async () => {
  const ctx = new Context(), presetKey = {}, agentKey = {}, scopes: { preset?: Scope; agent?: Scope; replacement?: Scope } = {}
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  expect(() => ctx.tools.inspectRegistry()).toThrow('selected tool registry is unavailable')
  const root = new NativeToolRegistry()
  ctx.tools.setRoot(root)
  await ctx.plugin({ inject: ['tools', 'systemPrompt'], apply(owner: Context) {
    scopes.preset = createScope(owner, presetKey)
    scopes.agent = createScope(owner, agentKey, { parent: presetKey })
  } })
  const preset = scopes.preset, agent = scopes.agent
  if (!preset || !agent) throw Error('missing real scoped registrations')
  const presetRoot = new NativeToolRegistry()
  preset.ctx.tools.setRoot(presetRoot)
  const queried = vi.spyOn(root, 'getAll')
  expect(ctx.tools.inspectRegistry()).toBe(root)
  expect(ctx.tools.inspectRegistry(agentKey)).toBe(presetRoot)
  const own = new NativeToolRegistry()
  agent.ctx.tools.setRoot(own)
  expect(ctx.tools.inspectRegistry(agentKey)).toBe(own)
  expect(ctx.tools.inspectRegistry(presetKey)).toBe(presetRoot)
  expect(queried).not.toHaveBeenCalled()
  await agent.dispose()
  expect(() => ctx.tools.inspectRegistry(agentKey)).toThrow('selected tool registry is unavailable')
  expect(ctx.tools.inspectRegistry(presetKey)).toBe(presetRoot)
  await ctx.plugin({ inject: ['tools', 'systemPrompt'], apply(owner: Context) {
    scopes.replacement = createScope(owner, agentKey)
  } })
  if (!scopes.replacement) throw Error('missing new owner for the same scope')
  const replacement = new NativeToolRegistry()
  scopes.replacement.ctx.tools.setRoot(replacement)
  expect(ctx.tools.inspectRegistry(agentKey)).toBe(replacement)
})
