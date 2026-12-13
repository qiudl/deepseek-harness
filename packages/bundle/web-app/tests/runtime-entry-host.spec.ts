/** Actual worker bootstrap/Agent/JSONL/DSBot allocator; Source authorization signer is a controlled component fixture. */
import { Context, FiberState } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import { createHash, generateKeyPairSync, sign, randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { encodeRuntimeEntryMetadataAuthorization, parseRuntimeEntryMetadataAuthorization,
  type RuntimeEntryMetadataAuthorization } from '../../../host/control-protocol/src/runtime-entry-metadata-authorization.ts'
import { readRuntimeEntryFrontier, readRuntimeEntryMetadataAuthorization } from '../../../api/session-controller/src/runtime-entry-journal.ts'
import { DesktopRuntimeEntryHost } from '../src/desktop-runtime-entry-host.ts'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
const dsBotRoot = process.env.REQ0006_DSBOT_SOURCE_ROOT
const fixture = JSON.parse(readFileSync(new URL('../../../host/control-protocol/tests/fixtures/runtime-entry-metadata-authorization-v1.json', import.meta.url), 'utf8')) as { value: RuntimeEntryMetadataAuthorization }
const fields = ['namespaceId', 'consumerCommandId', 'commandDigest', 'consumerAttemptId', 'consumerStepGrantId',
  'rootTaskId', 'rootTraceId', 'executionCommandId', 'terminalDeliveryId', 'terminalResultDigest', 'messageId', 'sessionId',
  'expectedEventCount', 'expectedLogDigest', 'hostEpoch', 'grantIssuedAt', 'grantExpiresAt'] as const
async function harness({
  isolateArtifacts = false, differentBot = false, taskRef = fixture.value.metadata.taskRef,
} = {}) {
  if (!dsBotRoot) throw Error('explicit reviewed DSBot source required')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'native-worker-bootstrap-'))), ctx = new Context()
  vi.stubEnv('DSH_HOME', root); vi.stubEnv('DSH_PROFILE_ID', fixture.value.metadata.binding.hostProfileId)
  onTestFinished(async () => { await ctx.fiber.dispose(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }) })
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], new MockAdapter([textResponse('business body after entry')]))
  const b = fixture.value.metadata.binding, agent = await ctx.agentLoop.create(SessionId(b.sessionId), { provider: 'mock', model: 'mock' })
  const keys = generateKeyPairSync('ed25519'), now = Date.now(), keyring = { version: 1 as const,
    environmentId: fixture.value.authorityEnvironmentId, issuer: fixture.value.issuer,
    keys: [{ kid: fixture.value.keyId, publicKeyPem: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
      validFrom: now - 60000, validUntil: now + 600000 }] }
  const pins = ['project-operation-native-entry.js', 'project-operation-journal.js'].map((name) => {
    const original = join(dsBotRoot, 'src/host', name)
    const path = isolateArtifacts ? join(root, name) : original
    if (isolateArtifacts) copyFileSync(original, path)
    return { path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }
  })
  const lifetime = new AbortController(), workerId = randomUUID()
  let host!: DesktopRuntimeEntryHost
  const owner = ctx.plugin({ name: 'actual-native-bootstrap-owner',
    inject: ['tools', 'agentLoop', 'sessions', 'agents', 'sessionPersistence'], apply(c: Context) {
      host = new DesktopRuntimeEntryHost(c, { schemaVersion: 1, implementationDigest: '1'.repeat(64),
        compositionDigest: '2'.repeat(64), artifactPins: pins }, [keyring], b.hostProfileId, workerId, lifetime.signal)
      c.provide('runtimeEntryConsumerHost', host.service)
      const reader = host.readerWith({ read: () => Object.freeze([]) }); c.provide('projectOperationOrigins', reader)
    } })
  await owner.await()
  const home = join(root, 'bot'); mkdirSync(home, { mode: 0o700 })
  const statePath = join(home, 'state.json')
  const localBotId = differentBot ? randomUUID() : b.botId
  writeFileSync(statePath, JSON.stringify({ version: 1, revision: 1, mainBotIds: [localBotId], bots: {
    [localBotId]: { id: localBotId, sessionId: agent.id, name: 'Native fixture Bot', role: '', instructions: '', createdAt: 1 } },
  rooms: {}, exchanges: [], exchangeTurns: {}, questions: {}, whaleStored: true }), { flag: 'wx', mode: 0o600 })
  const [store, external, operations] = await Promise.all(['store', 'external-group', 'project-operations'].map(name =>
    import(/* @vite-ignore */ pathToFileURL(join(dsBotRoot, 'src/host', name + '.js')).href) as Promise<{ install(rt: Runtime): void }>))
  if (!store || !external || !operations) throw Error('actual module closure missing')
  type Runtime = { ctx: Context
    home: string
    statePath: string
    config: { slarkExternalGroup: boolean }
    defaults: object
    warn(): void
    load?: () => Promise<void>
    projectOperationObserver?: { settled(): Promise<void> } }
  let rt: Runtime | undefined
  const child = ctx.plugin({ name: 'actual-dsbot-native-worker-fixture', inject: ['sessions', 'sessionPersistence', 'tools'],
    async apply(c: Context) { rt = { ctx: c, home, statePath, config: { slarkExternalGroup: true }, defaults: {}, warn() {} }
      store.install(rt); if (!rt.load) throw Error('actual store missing'); await rt.load(); external.install(rt); operations.install(rt) } })
  await child.await()
  if (!rt?.projectOperationObserver) throw Error('actual observer missing')
  await rt.projectOperationObserver.settled()
  const snapshot = await ctx.agentLoop.readOriginalInvocationEntrySession(agent)
  if (!snapshot?.prefixLogDigest) throw Error('actual exclusive prefix missing')
  const m = { ...fixture.value.metadata.consumerGrantMetadata, expectedEventCount: snapshot.logOffset,
    expectedLogDigest: snapshot.prefixLogDigest, grantIssuedAt: now - 1000, grantExpiresAt: now + 60000 }
  m.consumerGrantDigest = createHash('sha256').update('slark.project-operation-runtime-entry-consumer-grant/v1\0' + JSON.stringify(fields.map(key => m[key]))).digest('hex')
  const raw = { ...fixture.value, requestId: randomUUID(), issuedAt: now, expiresAt: now + 60000,
    metadata: { ...fixture.value.metadata, taskRef, consumerGrantMetadata: m, binding: { ...b,
      grantIssuedAt: m.grantIssuedAt,
      grantExpiresAt: m.grantExpiresAt, consumerGrantDigest: m.consumerGrantDigest } } }
  const unsigned = parseRuntimeEntryMetadataAuthorization(raw), proof = parseRuntimeEntryMetadataAuthorization({ ...unsigned,
    signature: sign(null, Buffer.from(encodeRuntimeEntryMetadataAuthorization(unsigned)), keys.privateKey).toString('base64url') })
  const grant = { root_task_id: m.rootTaskId, root_trace_id: m.rootTraceId, execution_command_id: m.executionCommandId,
    delivery_id: m.terminalDeliveryId, result_digest: m.terminalResultDigest, message_id: m.messageId, command_id: m.consumerCommandId,
    expected_event_count: m.expectedEventCount, expected_log_digest: m.expectedLogDigest, task_revision: 1, session_id: m.sessionId,
    command_digest: m.commandDigest, consumer_attempt_id: m.consumerAttemptId, consumer_step_id: m.consumerStepGrantId,
    issued_at: new Date(m.grantIssuedAt).toISOString(), expires_at: new Date(m.grantExpiresAt).toISOString(), dispatch_granted: true }
  const account = { authorityEnvironmentId: proof.authorityEnvironmentId, accountIssuer: proof.accountIssuer,
      accountSubject: proof.accountSubject, accountBindingId: proof.accountBindingId, accountBindingVersion: proof.accountBindingVersion,
      hostProfileId: b.hostProfileId }, peer = proof.peer, signal = new AbortController().signal
  return { root, ctx, agent, host, proof, grant, account, peer, signal, lifetime, rt, pins, localBotId,
    disposeOwner: () => owner.dispose(),
    disposeProducer: () => child.dispose(),
    signMetadata: (value: RuntimeEntryMetadataAuthorization) => parseRuntimeEntryMetadataAuthorization({ ...value,
      signature: sign(null, Buffer.from(encodeRuntimeEntryMetadataAuthorization(value)), keys.privateKey).toString('base64url') }) }
}
it.skipIf(!dsBotRoot).each([
  { taskRef: fixture.value.metadata.taskRef },
  { taskRef: null },
])('durably records one original entry before materializing the body (taskRef=$taskRef)', async ({ taskRef }) => {
  const h = await harness({ taskRef })
  let bodies = 0
  expect(h.ctx.fiber.state, 'real owner state').toBe(FiberState.ACTIVE)
  expect(h.ctx.get('runtimeEntryConsumerHost'), 'same installed private provider').toBe(h.host.service)
  expect(h.ctx.agents.get(h.agent.id), 'same actual Agent').toBe(h.agent)
  expect(h.ctx.sessions.get(h.agent.id), 'same actual Session').toBe(h.agent.session)
  expect(h.host.service.supports(h.agent)).toBe(true)
  const result = await h.host.withStart(h.proof, h.grant, h.account, h.peer, h.signal, async () => {
    const original = await h.host.service.readOriginal(h.grant.command_id, h.signal)
    expect(original.metadata.taskRef).toBe(taskRef)
    const preparation = await h.host.service.prepareEntry(h.agent, h.grant.command_id, h.signal)
    expect(preparation.kind).toBe('prepared')
    if (preparation.kind !== 'prepared') throw Error('actual preparation missing')
    return preparation.start(async () => {
      bodies++
      expect(readRuntimeEntryFrontier(join(h.root, 'runtime-entry.sqlite')).effectHead).toBe('1')
      const source = new DatabaseSync(join(h.root, 'bot/project-operations.sqlite'), { readOnly: true })
      try { expect(source.prepare('SELECT count(*) AS n FROM runtime_entry_candidates').get()?.n).toBe(1)
        expect(source.prepare('SELECT count(*) AS n FROM runtime_entry_publications').get()?.n).toBe(0) } finally { source.close() }
      return createUserMessage({ content: [{ type: 'text', text: 'body materialized once' }], source: { kind: 'user' } })
    })
  })
  expect(result.kind).toBe('entered'); expect(bodies).toBe(1)
  await h.agent.whenIdle()
  expect(readRuntimeEntryMetadataAuthorization(join(h.root, 'runtime-entry.sqlite'), h.grant.command_id)).toEqual(h.proof)
  await expect(h.host.service.readOriginal(h.grant.command_id, h.signal)).rejects.toThrow('unavailable')
})
it.skipIf(!dsBotRoot)('cancels an active original Agent and drains it before closing the native journal', async () => {
  const h = await harness()
  const materializing = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<undefined>()
  onTestFinished(() => { release.resolve(undefined) })
  let bodies = 0
  let ownerClosed = false
  const request = h.host.withStart(h.proof, h.grant, h.account, h.peer, h.signal, async (active) => {
    const preparation = await h.host.service.prepareEntry(h.agent, h.grant.command_id, active)
    if (preparation.kind !== 'prepared') throw Error('actual preparation missing')
    return preparation.start(async (signal) => {
      materializing.resolve(signal)
      await release.promise
      signal.throwIfAborted()
      bodies++
      return createUserMessage({ content: [{ type: 'text', text: 'unexpected body' }], source: { kind: 'user' } })
    })
  })
  const signal = await Promise.race([materializing.promise, request.then(() => { throw Error('materializer did not enter') })])
  const closing = h.disposeOwner().then(() => { ownerClosed = true })
  const journal = join(h.root, 'runtime-entry.sqlite')
  try {
    await vi.waitFor(() => { expect(signal.aborted).toBe(true) })
    expect(ownerClosed).toBe(false)
    expect(readRuntimeEntryFrontier(journal).effectHead).toBe('1')
  } finally {
    release.resolve(undefined)
    await Promise.all([request, closing])
  }
  await expect(request).resolves.toMatchObject({ kind: 'entered' })
  expect(bodies).toBe(0)
  expect(readRuntimeEntryMetadataAuthorization(journal, h.grant.command_id)).toEqual(h.proof)
  await expect(h.host.service.readOriginal(h.grant.command_id, h.signal)).rejects.toThrow('unavailable')
})
it.skipIf(!dsBotRoot)('invalidates an original preparation when the Agent selects a new native executor', async () => {
  const h = await harness()
  const selected = h.ctx.tools.inspectExecutor(h.agent)
  const materialize = vi.fn(async () => createUserMessage({
    content: [{ type: 'text', text: 'unexpected body' }], source: { kind: 'user' },
  }))
  await h.host.withStart(h.proof, h.grant, h.account, h.peer, h.signal, async (active) => {
    const preparation = await h.host.service.prepareEntry(h.agent, h.grant.command_id, active)
    if (preparation.kind !== 'prepared') throw Error('actual preparation missing')
    const replacement = new NativeToolExecutor(h.agent.ctx)
    const dispose = h.agent.ctx.tools.setExecutor(replacement)
    try {
      expect(h.ctx.tools.inspectExecutor(h.agent)).toBe(replacement)
      expect(replacement).not.toBe(selected)
      expect(h.host.service.supports(h.agent)).toBe(true)
      await expect(h.host.service.readOriginal(h.grant.command_id, active)).rejects.toThrow('unavailable')
      await expect(preparation.start(materialize)).resolves.toEqual({ kind: 'gap', reason: 'fence_lost' })
    } finally { dispose() }
  })
  expect(materialize).not.toHaveBeenCalled()
  expect(readRuntimeEntryFrontier(join(h.root, 'runtime-entry.sqlite')).effectHead).toBe('0')
})

it.skipIf(!dsBotRoot)('keeps original entry preparation unavailable under a separately registered tool executor', async () => {
  const h = await harness()
  const execute = vi.fn(async () => { throw Error('unexpected tool execution') })
  const executor = { describe: () => ({ schemas: [], knownNames: [] }), execute }
  const dispose = h.agent.ctx.tools.setExecutor(executor)
  try {
    expect(h.ctx.tools.inspectExecutor(h.agent)).toBe(executor)
    expect(h.host.service.supports(h.agent)).toBe(false)
    await h.host.withStart(h.proof, h.grant, h.account, h.peer, h.signal, async (active) => {
      await expect(h.host.service.prepareEntry(h.agent, h.grant.command_id, active)).resolves.toMatchObject({ kind: 'unsupported' })
    })
  } finally { dispose() }
  expect(execute).not.toHaveBeenCalled()
  expect(readRuntimeEntryFrontier(join(h.root, 'runtime-entry.sqlite')).effectHead).toBe('0')
})

it.skipIf(!dsBotRoot)('rejects a fresh proof under another actual Account before retaining metadata or entering a body', async () => {
  const h = await harness(); let bodies = 0
  await expect(h.host.withStart(h.proof, h.grant, { ...h.account, accountSubject: 'other-account' }, h.peer, h.signal,
    async () => { bodies++ })).rejects.toThrow('unavailable')
  expect(bodies).toBe(0)
  expect(readRuntimeEntryMetadataAuthorization(join(h.root, 'runtime-entry.sqlite'), h.grant.command_id)).toBeUndefined()
})

it.skipIf(!dsBotRoot)('retains no Original metadata for expired proofs, invalid signatures, or a different command', async () => {
  const h = await harness(), now = Date.now(), work = vi.fn(async () => undefined)
  const expired = h.signMetadata({ ...h.proof, issuedAt: now - 2_000, expiresAt: now - 1_000 })
  const invalidSignature = { ...h.proof, signature: Buffer.alloc(64, 7).toString('base64url') }
  for (const proof of [expired, invalidSignature]) {
    await expect(h.host.withStart(proof, h.grant, h.account, h.peer, h.signal, work))
      .rejects.toThrow('runtime_entry_unavailable')
  }
  const otherCommandId = randomUUID()
  await expect(h.host.withStart(h.proof, { ...h.grant, command_id: otherCommandId }, h.account, h.peer, h.signal, work))
    .rejects.toThrow('runtime_entry_unavailable')
  await expect(h.host.analyze({ actualWorkerId: randomUUID() }, h.signal)).rejects.toThrow('runtime_entry_unavailable')
  expect(work).not.toHaveBeenCalled()
  const journal = join(h.root, 'runtime-entry.sqlite')
  expect(readRuntimeEntryMetadataAuthorization(journal, h.grant.command_id)).toBeUndefined()
  expect(readRuntimeEntryMetadataAuthorization(journal, otherCommandId)).toBeUndefined()
  expect(readRuntimeEntryFrontier(journal).effectHead).toBe('0')
})

it.skipIf(!dsBotRoot)('cancels an actual queued original request at the signed proof deadline without entering a body', async () => {
  const h = await harness(), now = Date.now(), proof = h.signMetadata({ ...h.proof, issuedAt: now, expiresAt: now + 100 })
  let bodies = 0
  await h.host.withStart(proof, h.grant, h.account, h.peer, h.signal, async (active) => {
    await new Promise<void>((resolve) => { active.addEventListener('abort', () =>{  resolve() }, { once: true }) })
    expect(active.aborted).toBe(true)
    await expect(h.host.service.readOriginal(h.grant.command_id, active)).rejects.toThrow('unavailable')
    const prepared = await h.host.service.prepareEntry(h.agent, h.grant.command_id, active)
    expect(prepared.kind).toBe('unsupported')
    if (prepared.kind === 'prepared') await prepared.start(async () => { bodies++; throw Error('expired body') })
  })
  expect(bodies).toBe(0)
  expect(readRuntimeEntryFrontier(join(h.root, 'runtime-entry.sqlite')).effectHead).toBe('0')
})
it.skipIf(!dsBotRoot).each(['before', 'after'] as const)('requires the actual producer when it unmounts %s the first metadata read', async (when) => {
  const h = await harness(), before = h.agent.session.seq
  await h.host.withStart(h.proof, h.grant, h.account, h.peer, h.signal, async (active) => {
    if (when === 'after') await h.host.service.readOriginal(h.grant.command_id, active)
    await h.disposeProducer()
    await expect(h.host.service.readOriginal(h.grant.command_id, active)).rejects.toThrow('unavailable')
    await expect(h.host.service.prepareEntry(h.agent, h.grant.command_id, active)).rejects.toThrow('unavailable')
  })
  expect(h.agent.session.seq).toBe(before)
  expect(readRuntimeEntryFrontier(join(h.root, 'runtime-entry.sqlite')).effectHead).toBe('0')
})

it.skipIf(!dsBotRoot)('rejects original metadata when a different local Bot owns the Session', async () => {
  const h = await harness({ differentBot: true }), before = h.agent.session.seq
  const producer = h.ctx.get('dsBotSlarkExternalGroup') as { describeLocalBotSession(input: { sessionId: string }): unknown }
  expect(await producer.describeLocalBotSession({ sessionId: h.agent.id })).toMatchObject({
    botId: h.localBotId, sessionId: h.agent.id,
  })
  await h.host.withStart(h.proof, h.grant, h.account, h.peer, h.signal, async (active) => {
    await expect(h.host.service.readOriginal(h.grant.command_id, active)).rejects.toThrow('unavailable')
    await expect(h.host.service.prepareEntry(h.agent, h.grant.command_id, active)).rejects.toThrow('unavailable')
  })
  expect(h.agent.session.seq).toBe(before)
  expect(readRuntimeEntryFrontier(join(h.root, 'runtime-entry.sqlite')).effectHead).toBe('0')
})

it.skipIf(!dsBotRoot).each(['artifact content changes', 'artifact becomes a symlink', 'worker stops'] as const)(
  'revokes an existing original metadata context when %s', async (cause) => {
    const h = await harness({ isolateArtifacts: cause !== 'worker stops' })
    const originalSeq = h.agent.session.seq
    expect(h.host.service.supports(h.agent)).toBe(true)
    await h.host.withStart(h.proof, h.grant, h.account, h.peer, h.signal, async (active) => {
      const original = await h.host.service.readOriginal(h.grant.command_id, active)
      expect(original.metadata.isCurrent()).toBe(true)
      if (cause !== 'worker stops') {
        const pin = h.pins[0]
        if (!pin) throw Error('missing owned artifact pin')
        if (cause === 'artifact content changes') {
          writeFileSync(pin.path, '\n// Changed fixture copy\n', { flag: 'a' })
        } else {
          const moved = `${pin.path}.saved`
          renameSync(pin.path, moved)
          symlinkSync(moved, pin.path)
        }
      } else {
        h.lifetime.abort()
        expect(active.aborted).toBe(true)
      }
      expect(h.host.service.supports(h.agent)).toBe(false)
      await expect(h.host.service.readOriginal(h.grant.command_id, active)).rejects.toThrow('unavailable')
      await expect(h.host.service.prepareEntry(h.agent, h.grant.command_id, active)).resolves.toMatchObject({ kind: 'unsupported' })
    })
    expect(h.agent.session.seq).toBe(originalSeq)
    expect(readRuntimeEntryFrontier(join(h.root, 'runtime-entry.sqlite')).effectHead).toBe('0')
  },
)

it.skipIf(!dsBotRoot)('preserves the active original context when the same command starts again', async () => {
  const h = await harness(), duplicate = vi.fn(async () => 'unexpected duplicate')
  await h.host.withStart(h.proof, h.grant, h.account, h.peer, h.signal, async (active) => {
    const original = await h.host.service.readOriginal(h.grant.command_id, active)
    await expect(h.host.withStart(h.proof, h.grant, h.account, h.peer, h.signal, duplicate))
      .rejects.toThrow('unavailable')
    expect(duplicate).not.toHaveBeenCalled()
    expect((await h.host.service.readOriginal(h.grant.command_id, active)).metadata).toBe(original.metadata)
  })
  await expect(h.host.service.readOriginal(h.grant.command_id, h.signal)).rejects.toThrow('unavailable')
  expect(readRuntimeEntryFrontier(join(h.root, 'runtime-entry.sqlite')).effectHead).toBe('0')
})

it.skipIf(!dsBotRoot)('invalidates the original context when the current tool registry changes', async () => {
  const h = await harness(), originalSeq = h.agent.session.seq
  await h.host.withStart(h.proof, h.grant, h.account, h.peer, h.signal, async (active) => {
    const original = await h.host.service.readOriginal(h.grant.command_id, active)
    const unregister = h.ctx.tools.register(defineTool({
      name: 'change_registry_fixture', description: 'Fixture tool registered after retaining the original metadata',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
      execute: async () => { throw Error('a stale context must never invoke this tool') },
    }))
    try {
      expect(original.metadata.isCurrent()).toBe(false)
      expect(h.host.service.supports(h.agent)).toBe(true)
      await expect(h.host.service.readOriginal(h.grant.command_id, active)).rejects.toThrow('unavailable')
      await expect(h.host.service.prepareEntry(h.agent, h.grant.command_id, active)).rejects.toThrow('unavailable')
    } finally { unregister() }
  })
  expect(h.agent.session.seq).toBe(originalSeq)
  expect(readRuntimeEntryFrontier(join(h.root, 'runtime-entry.sqlite')).effectHead).toBe('0')
})
