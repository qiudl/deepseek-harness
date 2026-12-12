import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { AgentModel, foldModelSelection, modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createLiveSession, MemorySessionDataService, restoreCheckpoint } from '@deepseek-ai/dsh-agent-loop-testkit'
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { SESSION_FORMAT_VERSION, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ApiSessionAgentController,
  ApiSessionCwdConflict,
  ApiSessionPresetConflict,
  ApiSessionSubagentOwnership,
  ApiSessionNotFound,
  inspectApiSession,
} from '../src/agent.ts'
import { attachStoredSession, installSessionReadTestServices, mountTestPersistence, storeSession } from './test-remote.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

const roots: Context[] = []

/** Session cwd roots created per test, removed after their context settles. */
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function harness(): Promise<{ ctx: Context; agents: ApiSessionAgentController }> {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await mountTestPersistence(ctx)
  await installSessionReadTestServices(ctx)
  await ctx.sessionProjections.register(agentPresetProjectionDefinition)
  await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
    saveSelection: () => Promise.resolve(),
  } as never)
  const agents = new ApiSessionAgentController(ctx)
  agents.initialize()
  return { ctx, agents }
}

function header(id: string, cwd: string | null = '/workspace'): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: brandString<SessionId>(id),
    createdAt: 1,
    isSeeded: false,
    ...(cwd === null ? {} : { cwd }),
  }
}

/** An Agent over a Session created live on the mounted provider, which stores it. */
async function agent(ctx: Context, meta: SessionHeader): Promise<Agent> {
  const session = await createLiveSession(ctx, { id: meta.id, meta })
  const model = new AgentModel(() => {
    // This fixture exercises the missing registration diagnostic.
    // oxlint-disable-next-line typescript/no-deprecated
    const state = ctx.sessionProjections.stateOf(session, 'modelSelection')
    if (state === undefined) throw new Error('required modelSelection projection')
    return modelSelectionProjectionDefinition.stateSchema.parse(state)
  }, session, { provider: 'fixture', model: 'fixture-model' })
  return { id: meta.id, session, model, status: 'idle', ctx } as Partial<Agent> as Agent
}

/** A retained observation of an ordinary stored Session, as the Host hands one to a resume. */
function observationOf(meta: SessionHeader): SessionObservation {
  return {
    source: 'prepared',
    header: meta,
    events: [],
    cursor: -1,
    projections: { asOfSeq: -1, values: {} },
    retain: vi.fn(),
    [Symbol.dispose]: vi.fn(),
  } as unknown as SessionObservation
}

function unpublishedAgent(ctx: Context, meta: SessionHeader): Agent {
  return {
    id: meta.id,
    session: { id: meta.id, header: meta, events: [] },
    status: 'idle',
    ctx,
  } as unknown as Agent
}

describe('ApiSession identity failures', () => {
  it('describes cwd conflicts with and without a recorded cwd', () => {
    expect(new ApiSessionCwdConflict(brandString<SessionId>('missing-cwd'), '/wanted', undefined).message)
      .toContain('records no cwd')
    expect(new ApiSessionCwdConflict(brandString<SessionId>('wrong-cwd'), '/wanted', '/existing').message)
      .toContain('belongs to "/existing"')
    expect(new ApiSessionPresetConflict(brandString<SessionId>('no-preset'), 'wanted', undefined, true).message)
      .toContain('runs agent preset "(none)"')
  })
})

describe('ApiSession Agent lookup and recovery', () => {
  it('maps a missing durable observation without hiding other storage failures', async () => {
    const { ctx } = await harness()
    const observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
    observe.mockRejectedValueOnce(new SessionQueryError('missing', 'SESSION_QUERY_SESSION_NOT_FOUND'))
    await expect(inspectApiSession(ctx, brandString<SessionId>('absent'))).rejects.toBeInstanceOf(ApiSessionNotFound)
    const failure = new Error('storage failed')
    observe.mockRejectedValueOnce(failure)
    await expect(inspectApiSession(ctx, brandString<SessionId>('broken'))).rejects.toBe(failure)
  })
  it('resumes directly from a retained observation and rejects an invalid observed header', async () => {
    const { ctx, agents } = await harness()
    const meta = header('observed-resume')
    const resumed = unpublishedAgent(ctx, meta)
    const resume = vi.spyOn(ctx.agents, 'resume').mockResolvedValue({
      agent: resumed,
      dispose: () => Promise.resolve(),
    })
    const observed = observationOf(meta)

    await expect(agents.resolveObservedAgent(observed)).resolves.toEqual({ agent: resumed })
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: meta.id }))

    const invalid = {
      ...observed,
      header: header('observed-without-cwd', null),
    } as SessionObservation
    await expect(agents.resolveObservedAgent(invalid)).resolves.toMatchObject({
      error: { code: 'session/not-found' },
    })
  })

  it('projects live Agent contexts and maps missing cold identities through Typert lookup failures', async () => {
    const { ctx } = await harness()
    const live = await agent(ctx, header('live'))
    await ctx.agents.register(live)
    const host = ctx.typert.contexts.getHost('agent')
    if (host === undefined) throw new Error('Agent Context resolver was not registered')

    await expect(host.resolve(live.id)).resolves.toBe(live.ctx)
    await expect(host.resolve(brandString<SessionId>('missing'))).rejects.toMatchObject({ code: 'session/not-found' })
  })

  it('returns raced ordinary Agents and ownership failures after resume throws', async () => {
    const ordinary = await harness()
    const ordinaryMeta = await storeSession(ordinary.ctx, header('ordinary-race'))
    // The raced winner publishes the stored log live, as another resume of the same Session would.
    vi.spyOn(ordinary.ctx.agents, 'resume').mockImplementation(async () => {
      const session = await attachStoredSession(ordinary.ctx, ordinaryMeta.id)
      await ordinary.ctx.agents.register({ id: session.id, session, status: 'idle', ctx: ordinary.ctx } as Agent)
      throw new Error('raced publication')
    })
    const resolved = await ordinary.agents.resolveAgent(ordinaryMeta.id)
    expect(resolved).toEqual({ agent: ordinary.ctx.agents.get(ordinaryMeta.id) })

    // A retained observation of an ordinary Session races with a subagent child created under its id.
    const child = await harness()
    const childMeta = header('child-race')
    vi.spyOn(child.ctx.agents, 'resume').mockImplementation(async () => {
      await agent(child.ctx, { ...childMeta, parentSession: brandString<SessionId>('parent'), origin: 'subagent' })
      throw new Error('raced child publication')
    })
    await expect(child.agents.resolveObservedAgent(observationOf(childMeta))).resolves.toMatchObject({
      error: { code: 'session/agent-busy' },
    })
  })

  it('reports not-found and ordinary resume failures without fabricating an Agent', async () => {
    const missing = await harness()
    await expect(missing.agents.resolveAgent(brandString<SessionId>('missing'))).resolves.toMatchObject({
      error: { code: 'session/not-found' },
    })

    const failed = await harness()
    const meta = await storeSession(failed.ctx, header('failed'))
    vi.spyOn(failed.ctx.agents, 'resume').mockRejectedValue(new Error('factory unavailable'))
    await expect(failed.agents.resolveAgent(meta.id)).resolves.toMatchObject({
      error: { code: 'gateway/internal', message: expect.stringContaining('factory unavailable') as string },
    })
  })

  it('identifies a held Session writer without classifying other resume failures as contention', async () => {
    const { ctx, agents } = await harness()
    const meta = await storeSession(ctx, header('owned-session'))
    const resume = vi.spyOn(ctx.agents, 'resume').mockRejectedValue(new SessionAlreadyOwnedError(meta.id))
    await expect(agents.resolveAgent(meta.id)).resolves.toMatchObject({
      error: { code: 'session/writer-held', details: { sessionId: meta.id } },
    })
    resume.mockRejectedValue(Object.assign(new Error('another module copy'), { name: 'SessionAlreadyOwnedError' }))
    await expect(agents.resolveAgent(meta.id)).resolves.toMatchObject({
      error: { code: 'session/writer-held', details: { sessionId: meta.id } },
    })
    resume.mockRejectedValue(new Error('unrelated failure'))
    await expect(agents.resolveAgent(meta.id)).resolves.toMatchObject({
      error: { code: 'gateway/internal' },
    })
  })

  it('retains resume diagnostics for a Session the backend stores', async () => {
    const { ctx, agents } = await harness()
    const meta = header('stored-resume')
    await createLiveSession(ctx, { id: meta.id, meta })
    vi.spyOn(ctx.agents, 'resume').mockRejectedValue(new Error('factory unavailable'))
    await expect(agents.resolveAgent(meta.id)).resolves.toMatchObject({
      error: { code: 'gateway/internal', message: expect.stringContaining('factory unavailable') as string },
    })
  })

  it('requires projected observations before activation', async () => {
    const { agents } = await harness()
    const meta = header('unprojected-observation')
    const observed = {
      source: 'prepared',
      header: meta,
      events: [],
      cursor: -1,
      retain: vi.fn(),
      [Symbol.dispose]: vi.fn(),
    } as unknown as SessionObservation

    expect(() => agents.presetForObservation(observed)).toThrow(
      'Agent activation requires a projected Session observation',
    )
  })
})

describe('ApiSession model selection', () => {
  it('replays adapter-defaulted effort as absent and consumes matching pending intent', async () => {
    const { ctx } = await harness()
    const logged = await agent(ctx, header('default-effort'))
    logged.session.append('model/selection', { provider: 'provider', model: 'model' })
    logged.session.append('request/header', {
      header: { config: { provider: 'provider', model: 'model', reasoningEffort: 'high' as never },
        adapterDefaults: { reasoningEffort: true } },
      reason: 'initial',
    })
    expect(modelSelectionProjectionDefinition.stateVersion).toBe(3)
    expect(foldModelSelection(logged.session.snapshotEvents())).toEqual({
      lastUsed: { provider: 'provider', model: 'model' }, pending: null,
    })
  })

  it('refolds version 2 cached model selection from the durable events', async () => {
    const ctx = new Context()
    roots.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
    const meta = header('old-model-cache')
    const session = await createLiveSession(ctx, { id: meta.id, meta })
    session.append('model/selection', { provider: 'actual', model: 'model' })
    const { checkpoint } = restoreCheckpoint(ctx, {
      modelSelection: { ver: 2, seq: SessionSeq(0), val: { lastUsed: null, pending: { provider: 'stale', model: 'model' } } },
    }, {
      header: session.header, events: session.snapshotEvents(), inheritedEventCount: session.inheritedEventCount, eventState: 'shared-frozen',
    })
    expect(checkpoint.modelSelection).toMatchObject({ ver: 3, val: { pending: { provider: 'actual', model: 'model' } } })
  })

  it('requires the model-selection projection', async () => {
    const { ctx, agents } = await harness()
    const live = await agent(ctx, header('missing-model-projection'))
    vi.spyOn(ctx.sessionProjections, 'stateOf').mockReturnValue(undefined)

    expect(() => live.model.current()).toThrow('required modelSelection projection')
    expect(() => agents.inspectSelectionFor(live)).toThrow('required modelSelection projection')
  })

  it('reads a reasoning-free request and consumes only the exact pending selection', async () => {
    const { ctx, agents } = await harness()
    const logged = await agent(ctx, header('logged-model'))
    logged.session.append('request/header', {
      header: { config: { provider: 'logged-provider', model: 'logged-model' } },
      reason: 'initial',
    })
    expect(logged.model.current()).toEqual({
      provider: 'logged-provider',
      model: 'logged-model',
    })
    expect(agents.inspectSelectionFor(logged)).toEqual({ provider: 'logged-provider', model: 'logged-model' })

    const pending = await agent(ctx, header('pending-model'))
    const selection = pending.model
    selection.select({
      provider: 'selected-provider',
      model: 'selected-model',
      reasoningEffort: 'high' as never,
    })
    expect(selection.current()).toMatchObject({
      provider: 'selected-provider', model: 'selected-model', reasoningEffort: 'high',
    })
    const seqBeforeRead = pending.session.seq
    expect(agents.inspectSelectionFor(pending)).toEqual(selection.current())
    expect(pending.session.seq).toBe(seqBeforeRead)
    pending.session.append('request/header', {
      header: { config: { provider: 'selected-provider', model: 'selected-model', reasoningEffort: 'high' as never } },
      reason: 'initial',
    })
    expect(selection.current()).toEqual({ provider: 'selected-provider', model: 'selected-model', reasoningEffort: 'high' })

    const untouched = await agent(ctx, header('uninstalled-model'))
    expect(agents.inspectSelectionFor(untouched)).toEqual({ provider: 'fixture', model: 'fixture-model' })
    vi.spyOn(untouched.model, 'selected').mockReturnValue(undefined)
    expect(agents.inspectSelectionFor(untouched)).toEqual({ provider: 'fixture', model: 'fixture-model' })
  })
})

describe('ApiSession create or adoption', () => {
  it('creates a missing persisted identity but propagates storage and ownership errors', async () => {
    const { ctx, agents } = await harness()
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-session-missing-'))
    tempDirs.push(cwd)
    const id = brandString<SessionId>('new-persisted-identity')
    const created = await agent(ctx, header(id, cwd))
    const observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
    observe.mockRejectedValueOnce(new SessionQueryError('missing', 'SESSION_QUERY_SESSION_NOT_FOUND'))
    const create = vi.spyOn(ctx.agents, 'create').mockResolvedValue({ agent: created, dispose: () => Promise.resolve() })
    expect((await agents.adoptExactSession(id, cwd, true)).agent).toBe(created)
    expect(create).toHaveBeenCalledOnce()

    const failure = new SessionQueryError('storage failed', 'SESSION_QUERY_PERSISTENCE_FAILED')
    observe.mockRejectedValueOnce(failure)
    await expect(agents.adoptExactSession(brandString<SessionId>('broken-identity'), cwd, true)).rejects.toBe(failure)

    const childId = brandString<SessionId>('persisted-child')
    observe.mockResolvedValueOnce({ header: { ...header(childId, cwd), origin: 'subagent' },
      [Symbol.dispose]: () => {} } as SessionObservation)
    await expect(agents.adoptExactSession(childId, cwd, true)).rejects.toBeInstanceOf(ApiSessionSubagentOwnership)
  })
  it('shares one in-flight creation between concurrent callers', async () => {
    const { ctx, agents } = await harness()
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-session-controller-concurrent-'))
    tempDirs.push(cwd)
    const meta = header('concurrent-create', cwd)
    const created = await agent(ctx, meta)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const create = vi.spyOn(ctx.agents, 'create').mockImplementation(async () => {
      await gate
      await ctx.agents.register(created)
      return { agent: created, dispose: () => Promise.resolve() }
    })

    const first = agents.adoptExactSession(meta.id, cwd, false)
    const second = agents.adoptExactSession(meta.id, cwd, false)
    release()

    await expect(Promise.all([first, second])).resolves.toEqual([{ agent: created }, { agent: created }])
    expect(create).toHaveBeenCalledOnce()
  })

  it('accepts a raced ordinary creation and rejects a raced attached child', async () => {
    const ordinary = await harness()
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-session-controller-create-'))
    tempDirs.push(cwd)
    const ordinaryMeta = header('create-race', cwd)
    const winner = await agent(ordinary.ctx, ordinaryMeta)
    vi.spyOn(ordinary.ctx.agents, 'create').mockImplementation(async () => {
      await ordinary.ctx.agents.register(winner)
      throw new Error('raced creation')
    })
    expect((await ordinary.agents.adoptExactSession(ordinaryMeta.id, cwd, false)).agent).toBe(winner)

    const child = await harness()
    const childCwd = mkdtempSync(join(tmpdir(), 'dsh-session-controller-child-'))
    tempDirs.push(childCwd)
    const childId = brandString<SessionId>('create-child-race')
    vi.spyOn(child.ctx.agents, 'create').mockImplementation(async () => {
      await createLiveSession(child.ctx, { id: childId,
        meta: { cwd: childCwd, parentSession: brandString<SessionId>('parent'), origin: 'subagent' },
      })
      throw new Error('raced child creation')
    })
    await expect(child.agents.adoptExactSession(childId, childCwd, false))
      .rejects.toBeInstanceOf(ApiSessionSubagentOwnership)
  })

  it('validates ownership and cwd on the Agent returned by creation', async () => {
    const child = await harness()
    const childCwd = mkdtempSync(join(tmpdir(), 'dsh-session-controller-returned-child-'))
    tempDirs.push(childCwd)
    const childMeta = {
      ...header('returned-child', childCwd),
      parentSession: brandString<SessionId>('parent'),
      origin: 'subagent' as const,
    }
    const childAgent = unpublishedAgent(child.ctx, childMeta)
    vi.spyOn(child.ctx.agents, 'create').mockResolvedValue({
      agent: childAgent,
      dispose: () => Promise.resolve(),
    })
    await expect(child.agents.adoptExactSession(childMeta.id, childCwd, false))
      .rejects.toBeInstanceOf(ApiSessionSubagentOwnership)

    const wrong = await harness()
    const requestedCwd = mkdtempSync(join(tmpdir(), 'dsh-session-controller-wrong-cwd-'))
    tempDirs.push(requestedCwd)
    const wrongAgent = unpublishedAgent(wrong.ctx, header('wrong-returned-cwd', '/other'))
    vi.spyOn(wrong.ctx.agents, 'create').mockResolvedValue({
      agent: wrongAgent,
      dispose: () => Promise.resolve(),
    })
    await expect(wrong.agents.adoptExactSession(wrongAgent.id, requestedCwd, false))
      .rejects.toBeInstanceOf(ApiSessionCwdConflict)
  })

  it('resumes a matching persisted identity and preserves its selected preset', async () => {
    const { ctx, agents } = await harness()
    const meta = { ...header('stored'), agentPreset: 'minimal' }
    const events = [{
      type: 'agent-preset/selected',
      seq: 0,
      time: 1,
      data: { agentPreset: 'minimal' },
    }] as SessionEvent[]
    await storeSession(ctx, meta, events)
    ctx.provide('agentPresets', {
      resolve: (id?: string) => Promise.resolve({ id: id ?? 'minimal' }),
      presetForSession: () => 'minimal',
      mount: () => Promise.resolve(),
    } as never)
    const resumed = {
      id: meta.id,
      session: {
        id: meta.id,
        header: meta,
        snapshotEvents: () => events,
        eventAt: (seq: number) => events[seq],
        seq: events.length,
      },
      status: 'idle',
      ctx,
    } as unknown as Agent
    const resume = vi.spyOn(ctx.agents, 'resume').mockResolvedValue({
      agent: resumed,
      dispose: () => Promise.resolve(),
    })

    const adopted = await agents.adoptExactSession(meta.id, '/workspace', true, 'minimal')
    expect(adopted.agent).toBe(resumed)
    expect(adopted.agentPreset).toBe('minimal')
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: meta.id }))
  })

  it('rejects an ownership race before resume and a persisted cwd conflict', async () => {
    const child = await harness()
    const childMeta = header('resume-child-race')
    // The preset resolution of a retained observation overlaps with a subagent child created under its id.
    child.ctx.provide('agentPresets', {
      resolve: async () => {
        await agent(child.ctx, { ...childMeta, parentSession: brandString<SessionId>('parent'), origin: 'subagent' })
        return Promise.resolve({ id: 'standard' })
      },
      mount: () => Promise.resolve(),
    } as never)
    await expect(child.agents.resolveObservedAgent(observationOf(childMeta))).resolves.toMatchObject({
      error: { code: 'session/agent-busy' },
    })

    const conflict = await harness()
    const stored = header('stored-cwd-conflict', '/stored')
    await storeSession(conflict.ctx, stored)
    await expect(conflict.agents.adoptExactSession(stored.id, '/requested', true))
      .rejects.toBeInstanceOf(ApiSessionCwdConflict)
  })

  it('rejects a different preset when adopting a persisted identity', async () => {
    const { ctx, agents } = await harness()
    const meta = { ...header('preset-conflict'), agentPreset: 'original' }
    await storeSession(ctx, meta)
    await expect(agents.adoptExactSession(meta.id, '/workspace', true, 'different'))
      .rejects.toBeInstanceOf(ApiSessionPresetConflict)
  })

  it('mints a new identity when a named Session has started', async () => {
    const { ctx, agents } = await harness()
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-started-session-'))
    tempDirs.push(cwd)
    const meta = header('already-started', cwd)
    const existing = await agent(ctx, meta)
    existing.session.append('turn/start', { turn: 1 })
    await ctx.agents.register(existing)
    const create = vi.spyOn(ctx.agents, 'create').mockImplementation(async options => ({
      agent: await agent(ctx, header(String(options.sessionId), cwd)), dispose: () => Promise.resolve(),
    }))
    const created = await agents.createSession({ sessionId: meta.id, cwd, reusable: () => true })
    expect(created.agent.id).not.toEqual(meta.id)
    expect(create).toHaveBeenCalledOnce()
  })

  it('serializes exact adoption and new-conversation claims for the same identity', async () => {
    const { ctx, agents } = await harness()
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-session-claim-order-'))
    tempDirs.push(cwd)
    const meta = header('ordered-claim', cwd)
    const existing = await agent(ctx, meta)
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>((resolve) => { enter = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    const create = vi.spyOn(ctx.agents, 'create').mockImplementation(async (options) => {
      if (options.sessionId === meta.id) {
        enter()
        await gate
        await ctx.agents.register(existing)
        return { agent: existing, dispose: () => Promise.resolve() }
      }
      return { agent: await agent(ctx, header(String(options.sessionId), cwd)), dispose: () => Promise.resolve() }
    })
    const exact = agents.adoptExactSession(meta.id, cwd, false)
    await entered
    const fresh = agents.createSession({ sessionId: meta.id, cwd, reusable: () => false })
    expect(create).toHaveBeenCalledOnce()
    release()
    expect((await exact).agent).toBe(existing)
    const result = await fresh
    expect(result.agent.id).not.toBe(meta.id)
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('captures the exact adoption preset before a queued new-conversation claim changes it', async () => {
    const { ctx, agents } = await harness()
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-session-preset-queue-'))
    tempDirs.push(cwd)
    const existing = await agent(ctx, header('preset-queue', cwd))
    existing.session.append('agent-preset/selected', { agentPreset: 'first' })
    await ctx.agents.register(existing)
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>((resolve) => { enter = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    let selectedPreset = 'first'
    ctx.provide('agentPresets', {
      resolve: (id?: string) => Promise.resolve({ id: id ?? 'first' }),
      presetForSession: () => selectedPreset,
      select: async (_agent: Agent, id: string) => {
        selectedPreset = id
        existing.session.append('agent-preset/selected', { agentPreset: id })
        enter()
        await gate
      },
    } as never)
    const exact = agents.adoptExactSession(existing.id, cwd, true, 'first')
    const newConversation = agents.createSession({ sessionId: existing.id, cwd, agentPreset: 'second', reusable: () => true })
    await entered
    try {
      const exactResult = await exact
      expect(exactResult.agent).toBe(existing)
      expect(exactResult.agentPreset).toBe('first')
    } finally {
      release()
    }
    const laterResult = await newConversation
    expect(laterResult.agent).toBe(existing)
    expect(laterResult.agentPreset).toBe('second')
  })

  it('checks the named Session cwd before resolving a requested preset', async () => {
    const { ctx, agents } = await harness()
    const existing = await agent(ctx, header('named-preset-order', '/existing'))
    await ctx.agents.register(existing)
    const resolve = vi.fn(() => Promise.reject(new Error('preset missing')))
    ctx.provide('agentPresets', { resolve } as never)
    await expect(agents.createSession({ sessionId: existing.id, cwd: '/other', agentPreset: 'missing', reusable: () => true }))
      .rejects.toBeInstanceOf(ApiSessionCwdConflict)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('surfaces directory creation failure', async () => {
    const { agents } = await harness()
    const parent = mkdtempSync(join(tmpdir(), 'dsh-session-controller-file-'))
    tempDirs.push(parent)
    const file = join(parent, 'file')
    writeFileSync(file, 'not a directory')
    await expect(agents.adoptExactSession(brandString<SessionId>('mkdir-failure'), join(file, 'child'), false))
      .rejects.toThrow('failed to ensure project directory')
    await expect(agents.createSession({ cwd: join(file, 'child'), reusable: () => false }))
      .rejects.toThrow('failed to ensure project directory')
  })
})
