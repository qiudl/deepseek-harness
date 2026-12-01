/** Actual driver-entry publication ordering; controlled origin/Cloud callbacks are component fixtures only. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { parseRuntimeEntryBinding, runtimeEntryReceiptDigest } from '@deepseek-ai/dsh-host-control-protocol'
import { type RuntimeEntryFactoryOptions } from '@deepseek-ai/dsh-api-session-controller/src/runtime-entry.ts'
import { RuntimeEntryJournal } from '@deepseek-ai/dsh-api-session-controller/src/runtime-entry-journal.ts'
import type { ProjectOperationOriginToken, ProjectOperationOrigins, ProjectOperationRuntimeEntryCandidate, ProjectOperationRuntimeEntryPublication } from '@deepseek-ai/dsh-api-session-controller'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { DesktopRuntimeEntryOrigin } from '../src/desktop-runtime-entry-origin.ts'
import type { DesktopRuntimeEntryOriginOptions, OriginalRuntimeEntryBindingRequest } from '../src/desktop-runtime-entry-origin.ts'
const fixture = JSON.parse(readFileSync(new URL('../../../host/control-protocol/tests/fixtures/project-operation-runtime-entry-v1.json',
  import.meta.url), 'utf8')) as { values: { binding: unknown } }
const digest = '1'.repeat(64)
async function harness({ installReader = true, allowHistoricalRead = true } = {}) {
  const ctx = new Context()
  onTestFinished(async () => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter([textResponse('ordinary business continued')])
  ctx.llm.registerAdapter(['mock'], adapter)
  const original = parseRuntimeEntryBinding(fixture.values.binding), now = Date.now()
  const binding = parseRuntimeEntryBinding({ ...original, grantIssuedAt: now - 1000, grantExpiresAt: now + 60000 })
  const agent = await ctx.agentLoop.create(SessionId(binding.sessionId), { provider: 'mock', model: 'mock' })
  const directory = mkdtempSync(join(tmpdir(), 'entry-publication-worker-')),
    journal = new RuntimeEntryJournal(join(directory, 'entry.sqlite'))
  onTestFinished(() => { journal.close(); rmSync(directory, { recursive: true, force: true }) })
  let current = true, metadataReads = 0, originalAvailable = true
  const metadata = { binding, dispatchGranted: true, sourceKind: 'primary_human' as const, originalAuthorityDigest: digest,
    accountAuthorityDigest: digest, taskRef: brandString<NonNullable<ProjectOperationRuntimeEntryCandidate['taskRef']>>('original-task'),
    projectId: brandString<ProjectOperationRuntimeEntryCandidate['projectId']>('original-admission-project'), isCurrent: () => current }
  const options: RuntimeEntryFactoryOptions = { journal, workerLifetimeId: '00000001-1111-4111-8111-000000000001',
    implementationDigest: digest, compositionDigest: digest, compositionAuthorityDigest: digest, registryGeneration: '1',
    readOriginalMetadata: async () => { metadataReads++; return originalAvailable ? metadata : undefined },
    readLoadedSession: async () => ({ session: agent.session, birthReceiptDigest: digest, instanceGeneration: '1',
      sessionAuthorityDigest: digest, logOffset: agent.session.seq, surfaceGeneration: agent.session.surface.contentGeneration,
      isCurrent: () => current }), isCurrentComposition: actual => current && actual === agent }
  let materializeCount = 0
  const publication = (request: OriginalRuntimeEntryBindingRequest): ProjectOperationRuntimeEntryPublication => {
    const witness = journal.read(request.entryId)
    if (!witness || witness.receipt.binding.consumerCommandId !== request.originalCommandId)
      throw Error('missing fixture original entry')
    return {
      attributionDigest: digest, observationDigest: digest, mappingDigest: digest,
      entryId: brandString<ProjectOperationRuntimeEntryPublication['entryId']>(witness.receipt.entryId),
      entryReceiptDigest: runtimeEntryReceiptDigest(witness.receipt), manifestDigest: witness.receipt.manifestDigest,
      projectId: metadata.projectId,
      sourceEventId: brandString<ProjectOperationRuntimeEntryPublication['sourceEventId']>(request.sourceEventId),
      sourceRevision: request.sourceRevision, payloadDigest: digest,
    }
  }
  const readHistoricalMetadata = vi.fn<NonNullable<DesktopRuntimeEntryOriginOptions['readHistoricalMetadata']>>(async () => metadata)
  const bindOriginalEntry = vi.fn<DesktopRuntimeEntryOriginOptions['bindOriginalEntry']>(async request => publication(request))
  const provider = new DesktopRuntimeEntryOrigin(ctx, { factoryOptions: options,
    isCurrent: actual => current && actual === agent,
    ...(allowHistoricalRead ? { readHistoricalMetadata } : {}),
    bindOriginalEntry,
  })
  onTestFinished(() => { provider.close() })
  const reader: ProjectOperationOrigins = provider.readerWith({ read: () => Object.freeze([]) })
  if (installReader) ctx.provide('projectOperationOrigins', reader)
  let captured: ProjectOperationOriginToken | undefined
  const remember = (token: ProjectOperationOriginToken) => { captured = token }
  const materialize = async () => {
    materializeCount++
    expect(journal.count()).toBe(1)
    return createUserMessage({ content: [{ type: 'text', text: 'feedback body' }], source: { kind: 'user' } })
  }
  return { ctx, agent, provider, reader, binding, journal, materialize, remember, metadata, adapter,
    publication, readHistoricalMetadata, bindOriginalEntry,
    token: () => captured, revoke: () => { current = false }, removeOriginal: () => { originalAvailable = false },
    counts: () => ({ bindCount: bindOriginalEntry.mock.calls.length, materializeCount }),
    metadataReads: () => metadataReads }
}

async function enterOriginal(h: Awaited<ReturnType<typeof harness>>, signal = new AbortController().signal) {
  const prepared = await h.provider.prepare(h.agent, h.binding.consumerCommandId, signal)
  if (prepared.kind !== 'prepared') throw Error('fixture original was not prepared')
  const result = await prepared.start(h.materialize)
  if (result.kind !== 'entered') throw Error('fixture original did not enter')
  return result.witness
}

function sourceReference(entryId: string) {
  return {
    sourceEventId: brandString<ProjectOperationRuntimeEntryPublication['sourceEventId']>('dsh-runtime-entry:' + entryId),
    sourceRevision: '1',
  }
}
describe('runtime entry publication provider', () => {
  it('preserves the existing operation reader and rejects foreign tokens', async () => {
    const provider = new DesktopRuntimeEntryOrigin({} as never, {} as never)
    const reader: ProjectOperationOrigins = provider.readerWith({ read: () => Object.freeze([]) })
    expect(reader.read({} as never)).toEqual([])
    expect(reader.readRuntimeEntry?.({} as never)).toBeNull()
    await expect(reader.bindRuntimeEntry?.({} as never,
      { sourceEventId: 'foreign' as never, sourceRevision: '1' })).resolves.toBeNull()
    expect(() => provider.readerWith(reader)).toThrow('already_bound')
  })
  it('publishes from the actual driver commit/readback before materializing and invalidates retained tokens', async () => {
    const h = await harness()
    let publication: ProjectOperationRuntimeEntryPublication | null | undefined
    h.ctx.on('project-operation/runtime-entry', async (token) => {
      h.remember(token)
      expect(h.journal.count()).toBe(1)
      expect(h.counts().materializeCount).toBe(0)
      const candidate = h.reader.readRuntimeEntry?.(token)
      if (!candidate) throw Error('missing candidate')
      expect(candidate.taskRef).toBe('original-task')
      expect(candidate?.projectId).toBe('original-admission-project')
      expect(Object.isFrozen(candidate)).toBe(true)
      expect(Object.keys(candidate ?? {})).toHaveLength(11)
      publication = await h.reader.bindRuntimeEntry?.(token,
        { sourceEventId: brandString<ProjectOperationRuntimeEntryPublication['sourceEventId']>('dsh-runtime-entry:' + candidate.entryId), sourceRevision: '1' })
      return true
    })
    const prepared = await h.provider.prepare(h.agent, h.binding.consumerCommandId, new AbortController().signal)
    expect(prepared.kind).toBe('prepared')
    if (prepared.kind !== 'prepared') throw Error('missing actual driver')
    await expect(prepared.start(h.materialize)).resolves.toMatchObject({ kind: 'entered' })
    expect(publication).toBeTruthy()
    expect(h.metadataReads()).toBe(1)
    expect(h.counts()).toEqual({ bindCount: 1, materializeCount: 1 })
    const retained = h.token()
    if (!retained) throw Error('missing event token')
    expect(h.reader.readRuntimeEntry?.(retained)).toBeNull()
    await expect(h.reader.bindRuntimeEntry?.(retained,
      { sourceEventId: brandString<ProjectOperationRuntimeEntryPublication['sourceEventId']>('dsh-runtime-entry:any'), sourceRevision: '1' })).resolves.toBeNull()
    expect(h.journal.count()).toBe(1)
  })
  it('denies worker replacement across await and retains the committed entry without a second wake', async () => {
    const h = await harness()
    h.ctx.on('project-operation/runtime-entry', async (token) => {
      h.remember(token)
      await Promise.resolve(); h.revoke()
      expect(h.reader.readRuntimeEntry?.(token)).toBeNull()
      return false
    })
    const prepared = await h.provider.prepare(h.agent, h.binding.consumerCommandId, new AbortController().signal)
    if (prepared.kind !== 'prepared') throw Error('missing actual driver')
    await prepared.start(h.materialize)
    expect(h.journal.count()).toBe(1)
    expect(h.counts()).toEqual({ bindCount: 0, materializeCount: 0 })
  })
  it('expires the original grant across an awaited event without materialization or new publication', async () => {
    const h = await harness()
    h.ctx.on('project-operation/runtime-entry', async (token) => {
      h.remember(token)
      const clock = vi.spyOn(Date, 'now').mockReturnValue(h.binding.grantExpiresAt)
      onTestFinished(() => { clock.mockRestore() })
      expect(h.reader.readRuntimeEntry?.(token)).toBeNull()
      return false
    })
    const prepared = await h.provider.prepare(h.agent, h.binding.consumerCommandId, new AbortController().signal)
    if (prepared.kind !== 'prepared') throw Error('missing actual driver')
    await prepared.start(h.materialize)
    expect(h.journal.count()).toBe(1)
    expect(h.counts()).toEqual({ bindCount: 0, materializeCount: 0 })
  })
  it('cancellation during the awaited event denies new publication and preserves historical entry', async () => {
    const h = await harness(), abort = new AbortController()
    h.ctx.on('project-operation/runtime-entry', async (token) => {
      h.remember(token); abort.abort()
      expect(h.reader.readRuntimeEntry?.(token)).toBeNull()
      return false
    })
    const prepared = await h.provider.prepare(h.agent, h.binding.consumerCommandId, abort.signal)
    if (prepared.kind !== 'prepared') throw Error('missing actual driver')
    await prepared.start(h.materialize)
    expect(h.journal.count()).toBe(1)
    expect(h.counts()).toEqual({ bindCount: 0, materializeCount: 0 })
  })

  it('does not prepare an entry with absent original metadata', async () => {
    const h = await harness()
    h.removeOriginal()
    await expect(h.provider.prepare(h.agent, h.binding.consumerCommandId, new AbortController().signal))
      .resolves.toEqual({ kind: 'unsupported' })
    expect(h.metadataReads()).toBe(1)
    expect(h.journal.count()).toBe(0)
    expect(h.counts()).toEqual({ bindCount: 0, materializeCount: 0 })
  })

  it('keeps original materialization when the publication reader is unavailable', async () => {
    const h = await harness({ installReader: false })
    const listener = vi.fn()
    h.ctx.on('project-operation/runtime-entry', listener)
    await enterOriginal(h)
    expect(listener).not.toHaveBeenCalled()
    expect(h.journal.count()).toBe(1)
    expect(h.counts()).toEqual({ bindCount: 0, materializeCount: 1 })
    expect(h.adapter.requests).toHaveLength(1)
  })

  it('rejects a mismatched live publication, then reuses the first accepted publication on the same token', async () => {
    const h = await harness()
    h.bindOriginalEntry.mockImplementationOnce(async request => ({
      ...h.publication(request), manifestDigest: '2'.repeat(64),
    }))
    const replies: (ProjectOperationRuntimeEntryPublication | null | undefined)[] = []
    h.ctx.on('project-operation/runtime-entry', async (token) => {
      const candidate = h.reader.readRuntimeEntry?.(token)
      if (!candidate) throw Error('missing fixture candidate')
      for (let attempt = 0; attempt < 3; attempt++) {
        replies.push(await h.reader.bindRuntimeEntry?.(token, sourceReference(candidate.entryId)))
      }
      return true
    })
    const witness = await enterOriginal(h)
    expect(replies).toHaveLength(3)
    expect(replies[0]).toBeNull()
    expect(replies[1]).toMatchObject({ entryId: witness.receipt.entryId, manifestDigest: witness.receipt.manifestDigest })
    expect(replies[2]).toBe(replies[1])
    expect(h.counts()).toEqual({ bindCount: 2, materializeCount: 1 })
    expect(h.journal.count()).toBe(1)
  })

  it('discards a live publication returned after its original authority was withdrawn', async () => {
    const h = await harness()
    h.bindOriginalEntry.mockImplementationOnce(async (request) => {
      const publication = h.publication(request)
      await Promise.resolve()
      h.revoke()
      return publication
    })
    let reply: ProjectOperationRuntimeEntryPublication | null | undefined
    h.ctx.on('project-operation/runtime-entry', async (token) => {
      const candidate = h.reader.readRuntimeEntry?.(token)
      if (!candidate) throw Error('missing fixture candidate')
      reply = await h.reader.bindRuntimeEntry?.(token, sourceReference(candidate.entryId))
      return true
    })
    const witness = await enterOriginal(h)
    expect(reply).toBeNull()
    expect(h.journal.read(witness.receipt.entryId)).toEqual(witness)
    expect(h.counts()).toEqual({ bindCount: 1, materializeCount: 0 })
    expect(h.adapter.requests).toHaveLength(0)
  })

  it.each(['listener failure', 'cancellation'] as const)(
    'preserves the original entry after %s in a live publication listener', async (failure) => {
      const h = await harness(), abort = new AbortController()
      const error = new Error(failure)
      const listener = vi.fn((token: ProjectOperationOriginToken) => {
        h.remember(token)
        if (failure === 'cancellation') abort.abort(error)
        throw error
      })
      h.ctx.on('project-operation/runtime-entry', listener)
      await enterOriginal(h, abort.signal)
      expect(listener).toHaveBeenCalledOnce()
      const token = h.token()
      if (!token) throw Error('missing fixture token')
      expect(h.reader.readRuntimeEntry?.(token)).toBeNull()
      expect(h.journal.count()).toBe(1)
      expect(h.counts()).toEqual({ bindCount: 0, materializeCount: failure === 'cancellation' ? 0 : 1 })
    },
  )

  it('rejects historical publication when the host has no historical reader', async () => {
    const h = await harness({ allowHistoricalRead: false })
    const witness = await enterOriginal(h)
    await expect(h.provider.publishOriginalEntry(witness.receipt.entryId, new AbortController().signal)).resolves.toBe(false)
    expect(h.bindOriginalEntry).not.toHaveBeenCalled()
  })

  it('rejects missing or mismatched durable original metadata before binding historical publication', async () => {
    const h = await harness()
    const witness = await enterOriginal(h), signal = new AbortController().signal
    for (const metadata of [
      undefined,
      { ...h.metadata, originalAuthorityDigest: '2'.repeat(64) },
      { ...h.metadata, binding: parseRuntimeEntryBinding({ ...h.binding, rootPayloadDigest: '3'.repeat(64) }) },
    ]) {
      h.readHistoricalMetadata.mockResolvedValueOnce(metadata)
      await expect(h.provider.publishOriginalEntry(witness.receipt.entryId, signal)).resolves.toBe(false)
    }
    expect(h.readHistoricalMetadata).toHaveBeenCalledWith(h.binding.consumerCommandId, signal)
    expect(h.bindOriginalEntry).not.toHaveBeenCalled()
    expect(h.journal.count()).toBe(1)
    expect(h.adapter.requests).toHaveLength(1)
  })

  it('reuses the recorded entry for historical publication without another dispatch or a second bind inside the event', async () => {
    const h = await harness()
    const witness = await enterOriginal(h), entryId = witness.receipt.entryId, signal = new AbortController().signal
    const historical = await h.provider.prepare(h.agent, h.binding.consumerCommandId, signal)
    expect(historical).toEqual({ kind: 'historical', witness })
    let published: ProjectOperationRuntimeEntryPublication | null | undefined
    const listener = vi.fn(async (token: ProjectOperationOriginToken) => {
      h.remember(token)
      expect(h.reader.readRuntimeEntry?.(token)).toMatchObject({ entryId })
      published = await h.reader.bindRuntimeEntry?.(token, sourceReference(entryId))
      return true
    })
    h.ctx.on('project-operation/runtime-entry', listener)
    h.bindOriginalEntry
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(async request => ({ ...h.publication(request), manifestDigest: '2'.repeat(64) }))
    await expect(h.provider.publishOriginalEntry(entryId, signal)).resolves.toBe(false)
    await expect(h.provider.publishOriginalEntry(entryId, signal)).resolves.toBe(false)
    expect(listener).not.toHaveBeenCalled()
    await expect(h.provider.publishOriginalEntry(entryId, signal)).resolves.toBe(true)
    expect(listener).toHaveBeenCalledOnce()
    expect(published).toMatchObject({ entryId, manifestDigest: witness.receipt.manifestDigest })
    expect(Object.isFrozen(published)).toBe(true)
    expect(h.counts()).toEqual({ bindCount: 3, materializeCount: 1 })
    expect(h.adapter.requests).toHaveLength(1)
    const token = h.token()
    if (!token) throw Error('missing fixture token')
    expect(h.reader.readRuntimeEntry?.(token)).toBeNull()
  })

  it('rejects a historical publication if original authority is lost while awaiting the Host', async () => {
    const h = await harness(), witness = await enterOriginal(h)
    const listener = vi.fn()
    h.ctx.on('project-operation/runtime-entry', listener)
    h.bindOriginalEntry.mockImplementationOnce(async (request) => {
      const publication = h.publication(request)
      await Promise.resolve()
      h.revoke()
      return publication
    })
    await expect(h.provider.publishOriginalEntry(witness.receipt.entryId, new AbortController().signal)).resolves.toBe(false)
    expect(listener).not.toHaveBeenCalled()
    expect(h.journal.read(witness.receipt.entryId)).toEqual(witness)
    expect(h.counts()).toEqual({ bindCount: 1, materializeCount: 1 })
  })

  it.each(['listener failure', 'cancellation'] as const)(
    'revokes the historical publication token after %s', async (failure) => {
      const h = await harness(), witness = await enterOriginal(h), abort = new AbortController(), error = new Error(failure)
      h.ctx.on('project-operation/runtime-entry', (token) => {
        h.remember(token)
        if (failure === 'cancellation') abort.abort(error)
        throw error
      })
      const publish = h.provider.publishOriginalEntry(witness.receipt.entryId, abort.signal)
      if (failure === 'cancellation') await expect(publish).rejects.toBe(error)
      else await expect(publish).resolves.toBe(false)
      const token = h.token()
      if (!token) throw Error('missing fixture token')
      expect(h.reader.readRuntimeEntry?.(token)).toBeNull()
      expect(h.journal.read(witness.receipt.entryId)).toEqual(witness)
      expect(h.counts()).toEqual({ bindCount: 1, materializeCount: 1 })
    },
  )
})
