/** Actual original consumer/Account/Main/frame/HTTP/Loader/native/JSONL; source enrollment, model and permits are controlled. */
import { randomUUID } from 'node:crypto'
import { readFile, rename, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Context, symbols } from '@deepseek-ai/cordis'
import { collaborationJournalDigest } from '@deepseek-ai/dsh-api-session-controller'
import { openCollaborationTaskCoordinationJournal } from '@deepseek-ai/dsh-api-session-controller/src/collaboration-task-coordination-journal.ts'
import { collaborationTaskEventDigest } from '@deepseek-ai/dsh-api-session-controller/src/collaboration-task-durability.ts'
import { openRuntimeEntryFeedbackMetadata } from '@deepseek-ai/dsh-api-session-controller/src/runtime-entry-feedback-metadata.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import { decodeHostControlFrame, encodeHostControlFrame, parseHostRemoteSessionJson,
  parseRuntimeEntryAnalysisCommand, parseRuntimeEntryOriginCommand } from '@deepseek-ai/dsh-host-control-protocol'
import { SessionId, SessionLogOffset, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { LEASE_FILENAME, SessionWriteLease } from '@deepseek-ai/dsh-session-persistence-jsonl/src/lease.ts'
import { HostControlAuthority, UnixHostClient } from '../../../host/desktop-host/src/unix-transport.ts'
import { ProfileWorkerSupervisor } from '../../../host/desktop-host/src/worker-supervisor.ts'
import { taskFixture } from '../../../host/desktop-host/tests/task-coordination.test-support.ts'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import { DesktopTaskCoordination } from '../src/desktop-task-coordination.ts'
import { actualTaskLoader } from './task-coordination-loader.test-support.ts'

it.each(['complete', 'missing-profile', 'missing-worker'] as const)('preserves the original with %s Worker identity', async (identity) => {
  const f = await taskFixture(), signal = new AbortController().signal
  const rt = await actualTaskLoader({
    profileId: identity === 'missing-profile' ? undefined : f.profile.profileId,
    workerId: identity === 'missing-worker' ? undefined : f.workerId, environment: f.environment,
    ...(identity === 'complete' ? {} : { runtimeEntryKeyring: f.environment.keyring }),
    body: async () => { throw Error('read or fence must not execute a tool') } })
  const actualAccount = { authorityEnvironmentId: f.account.authorityEnvironmentId, accountIssuer: f.account.issuer,
    accountSubject: f.account.subject, hostProfileId: f.profile.profileId,
    accountBindingId: f.account.accountBindingHandle, accountBindingVersion: f.account.authorityBindingVersion }
  const { installationId, publicKey, hostInstanceId, processNonce } = f.peer
  const actualPeer = { installationId, publicKey, hostInstanceId, processNonce }
  const authorization = { binding_key: 'b'.repeat(64), actualAccount, actualPeer }
  const query = { target: rt.target, selection: rt.selection, delivery_id: rt.start.delivery_id }
  const executionRead = { action: 'read', target: rt.target, selection: rt.selection }
  const nativeRead = parseRuntimeEntryAnalysisCommand({ action: 'root_execution_journal', purpose: 'runtime_entry',
    operation: { action: 'read', ...query } })
  expect(rt.ctx.get('runtimeEntryConsumerHost')).toBeUndefined()
  await expect(rt.execute({ action: 'root_execution_journal', operation: executionRead,
    binding_key: authorization.binding_key }, signal)).resolves.toEqual(rt.execution)
  if (identity !== 'complete')
    await expect(stat(join(rt.directory, 'runtime-entry.sqlite'))).rejects.toMatchObject({ code: 'ENOENT' })
  const unsupported = await rt.post({ ...nativeRead, ...authorization, actualWorkerId: f.workerId }, signal)
  if (identity === 'missing-worker') {
    expect(unsupported.status).toBe(422)
    expect(await unsupported.json()).toEqual({ error: 'unavailable' })
  } else {
    expect(unsupported.status).toBe(200)
    expect(await unsupported.json()).toEqual({ supported: false, record: null })
  }

  const operation = parseRuntimeEntryOriginCommand({ purpose: 'runtime_entry_observe', ...query })
  const nativePrepare = parseRuntimeEntryAnalysisCommand({ action: 'root_feedback', purpose: 'runtime_entry',
    operation: { action: 'consumer_prepare', ...query, expected_event_count: rt.record.command.expected_event_count,
      expected_log_digest: rt.record.command.expected_log_digest } })
  for (const command of [{ ...nativeRead, actualWorkerId: randomUUID() },
    { ...nativePrepare, actualWorkerId: f.workerId },
    { action: 'runtime_entry_locate', operation, actualWorkerId: f.workerId }]) {
    const refused = await rt.post({ ...command, ...authorization }, signal)
    expect(refused.status).toBe(422)
    expect(refused.headers.get('cache-control')).toBe('no-store')
    expect(await refused.json()).toEqual({ error: 'unavailable' })
  }

  const canonical = { namespace_id: rt.root.namespace_id, root_task_id: rt.root.root_task_id, root_trace_id: rt.root.root_trace_id }
  const transferRequestId = randomUUID(), payloadDigest = collaborationJournalDigest(canonical)
  const fence = f.create({ operation: 'fence', transferRequestId, payloadDigest },
    { ...f.scope, canonicalRef: { kind: 'dsh_root', ...canonical } })
  const command = { action: 'task_coordination', request: fence, ...authorization }
  const journal = await rt.controller.openCollaborationTaskCoordinationJournal()
  const denial = (errorCode: string) => ({ kind: 'task_coordination', record: { ok: false, errorCode } })
  await expect(rt.execute({ ...command, actualAccount: { ...actualAccount, accountSubject: randomUUID() } }, signal))
    .resolves.toEqual(denial('unauthorized'))
  await expect(rt.execute({ ...command, request: null }, signal)).resolves.toEqual(denial('unavailable'))
  expect(journal.request(transferRequestId)).toBeUndefined()
  if (identity === 'complete') {
    await expect(rt.execute(command, signal)).resolves.toMatchObject({
      kind: 'task_coordination', record: { ok: true, record: { status: 'closed' } },
    })
    const retained = journal.request(transferRequestId)
    expect(retained).toMatchObject({ canonicalDigest: payloadDigest })
    await expect(rt.execute(command, signal)).resolves.toEqual(denial('replayed'))
    expect(journal.request(transferRequestId)).toEqual(retained)
  } else {
    await expect(rt.execute(command, signal)).resolves.toEqual(denial('unauthorized'))
    expect(journal.request(transferRequestId)).toBeUndefined()
  }
  expect(await rt.controller.collaborationRootConsumption({ action: 'consumer_read', ...query }, signal))
    .toMatchObject({ record: rt.record, observation: { status: 'not_enqueued' } })
  expect(rt.adapter.requests).toHaveLength(0)
})

type TaskFixture = Awaited<ReturnType<typeof actualTaskLoader>>

it('fails closed through the actual worker route and preserves the prepared original', async () => {
  const f = await taskFixture(), signal = new AbortController().signal
  const rt = await actualTaskLoader({ profileId: f.profile.profileId, workerId: f.workerId, environment: f.environment,
    body: async () => { throw Error('read or fence must not execute a tool') } })
  const actualAccount = { authorityEnvironmentId: f.account.authorityEnvironmentId, accountIssuer: f.account.issuer,
    accountSubject: f.account.subject, hostProfileId: f.profile.profileId,
    accountBindingId: f.account.accountBindingHandle, accountBindingVersion: f.account.authorityBindingVersion }
  const { installationId, publicKey, hostInstanceId, processNonce } = f.peer
  const actualPeer = { installationId, publicKey, hostInstanceId, processNonce }
  const authorization = { binding_key: 'b'.repeat(64), actualAccount, actualPeer }
  const query = { target: rt.target, selection: rt.selection, delivery_id: rt.start.delivery_id }
  const nativeRead = parseRuntimeEntryAnalysisCommand({ action: 'root_execution_journal', purpose: 'runtime_entry',
    operation: { action: 'read', ...query } })
  expect(rt.ctx.get('runtimeEntryConsumerHost')).toBeUndefined()
  const unsupported = await rt.post({ ...nativeRead, ...authorization, actualWorkerId: f.workerId }, signal)
  expect(unsupported.status).toBe(200)
  expect(await unsupported.json()).toEqual({ supported: false, record: null })

  const operation = parseRuntimeEntryOriginCommand({ purpose: 'runtime_entry_observe', ...query })
  for (const command of [{ ...nativeRead, actualWorkerId: randomUUID() },
    { action: 'runtime_entry_locate', operation, actualWorkerId: f.workerId }]) {
    const refused = await rt.post({ ...command, ...authorization }, signal)
    expect(refused.status).toBe(422)
    expect(refused.headers.get('cache-control')).toBe('no-store')
    expect(await refused.json()).toEqual({ error: 'unavailable' })
  }

  const canonical = { namespace_id: rt.root.namespace_id, root_task_id: rt.root.root_task_id, root_trace_id: rt.root.root_trace_id }
  const transferRequestId = randomUUID(), payloadDigest = collaborationJournalDigest(canonical)
  const fence = f.create({ operation: 'fence', transferRequestId, payloadDigest },
    { ...f.scope, canonicalRef: { kind: 'dsh_root', ...canonical } })
  const command = { action: 'task_coordination', request: fence, ...authorization }
  const journal = await rt.controller.openCollaborationTaskCoordinationJournal()
  const denial = (errorCode: string) => ({ kind: 'task_coordination', record: { ok: false, errorCode } })
  await expect(rt.execute({ ...command, actualAccount: { ...actualAccount, accountSubject: randomUUID() } }, signal))
    .resolves.toEqual(denial('unauthorized'))
  await expect(rt.execute({ ...command, request: null }, signal)).resolves.toEqual(denial('unavailable'))
  expect(journal.request(transferRequestId)).toBeUndefined()
  await expect(rt.execute(command, signal)).resolves.toMatchObject({
    kind: 'task_coordination', record: { ok: true, record: { status: 'closed' } },
  })
  const retained = journal.request(transferRequestId)
  expect(retained).toMatchObject({ canonicalDigest: payloadDigest })
  await expect(rt.execute(command, signal)).resolves.toEqual(denial('replayed'))
  expect(journal.request(transferRequestId)).toEqual(retained)
  expect(await rt.controller.collaborationRootConsumption({ action: 'consumer_read', ...query }, signal))
    .toMatchObject({ record: rt.record, observation: { status: 'not_enqueued' } })
  expect(rt.adapter.requests).toHaveLength(0)
})

it('applies a signed Root floor to unassociated consumers only for their original Account and Profile', async () => {
  const f = await taskFixture(), signal = new AbortController().signal
  const unexpected = () => { throw Error('Root floor inspection must not initiate native execution') }
  const rt = await actualTaskLoader({ profileId: f.profile.profileId, workerId: f.workerId, body: unexpected,
    configureRuntimeEntryHost: (ctx) => { ctx.provide('runtimeEntryConsumerHost', {
      lifetime: signal, supports: agent => ctx.agents.get(agent.id) === agent, canPrepare: () => true,
      readLoadedSession: agent => ctx.agentLoop.readOriginalInvocationEntrySession(agent),
      readOriginal: unexpected, prepareEntry: unexpected,
    }) } })
  const { ctx, controller, execution, record } = rt
  const journal = await controller.openCollaborationTaskCoordinationJournal()
  const account = { authorityEnvironmentId: f.account.authorityEnvironmentId, accountIssuer: f.account.issuer,
    accountSubject: f.account.subject, hostProfileId: f.profile.profileId,
    accountBindingId: f.account.accountBindingHandle, accountBindingVersion: f.account.authorityBindingVersion }
  const { installationId, publicKey, hostInstanceId, processNonce } = f.peer
  const peer = { installationId, publicKey, hostInstanceId, processNonce }
  const canonical = { namespace_id: rt.root.namespace_id, root_task_id: rt.root.root_task_id, root_trace_id: rt.root.root_trace_id }
  const digest = collaborationJournalDigest(canonical)
  const query = { target: rt.target, selection: rt.selection, delivery_id: rt.start.delivery_id }
  const read = (identity?: typeof account) => controller.collaborationRuntimeEntryConsumption({ action: 'consumer_read', ...query }, signal, identity)
  const prepare = (identity?: typeof account) => controller.collaborationRuntimeEntryConsumption({ action: 'consumer_prepare',
    ...query, expected_event_count: record.command.expected_event_count,
    expected_log_digest: record.command.expected_log_digest }, signal, identity)
  const startLegacy = (identity?: typeof account, request = signal) =>
    controller.collaborationRootConsumption(rt.start, request, identity)
  const snapshot = () => Promise.all(['collaboration_consumption_v1', 'collaboration_root_execution_v1', 'runtime_entry_feedback_metadata_v1']
    .map(name => readFile(join(rt.directory, 'state', name + '.json'))))
  const before = await snapshot()
  expect(await read(account)).toMatchObject({ kind: 'consumer', record })
  let service: DesktopTaskCoordination | undefined
  const owner = ctx.plugin({ name: 'fixture-root-floor-owner', apply(scope: Context) {
    service = new DesktopTaskCoordination(scope, controller, journal,
      [f.environment], f.profile.profileId, f.workerId, signal, f.options.now)
  } })
  await owner.await()
  if (!service) throw Error('missing actual coordination service')
  const transferRequestId = randomUUID()
  const fence = f.create({ operation: 'fence', transferRequestId, payloadDigest: digest },
    { ...f.scope, canonicalRef: { kind: 'dsh_root', ...canonical } })
  try {
    await expect(service.operate(fence, account, peer, signal)).resolves.toMatchObject({ ok: true, record: { status: 'closed' } })
    expect(journal.association(execution.execution_command_id)).toBeUndefined()
    expect(journal.request(transferRequestId)).toMatchObject({ canonicalDigest: digest, floorDigest: fence.directive.floorDigest })
    expect(ctx.collaborationTaskFloors.read(digest, account)).toBe('closed')
    const differentRoot = collaborationJournalDigest({ ...canonical, root_trace_id: f.root.root_trace_id })
    expect(ctx.collaborationTaskFloors.read(differentRoot, account)).toBeNull()
    await expect(startLegacy()).rejects.toThrow('task_coordination_identity_unavailable')
    await expect(startLegacy(account)).rejects.toThrow('task_coordination_closed')
    for (const operation of [read, prepare]) {
      await expect(operation()).rejects.toThrow('task_coordination_identity_unavailable')
      await expect(operation(account)).rejects.toThrow('task_coordination_closed')
      for (const key of ['authorityEnvironmentId', 'accountIssuer', 'accountSubject', 'hostProfileId'] as const) {
        const other = { ...account, [key]: randomUUID() }
        expect(ctx.collaborationTaskFloors.read(digest, other)).toBeNull()
        expect(await operation(other)).toMatchObject({ kind: 'consumer', record })
      }
    }
    for (const key of ['authorityEnvironmentId', 'accountIssuer', 'accountSubject', 'hostProfileId'] as const) {
      const request = new AbortController(), stop = Error('reached legacy start preflight')
      const off = ctx.on('task-coordination/consumer-prepare', ({ commandId }) => {
        if (commandId === execution.execution_command_id) request.abort(stop)
      })
      try { await expect(startLegacy({ ...account, [key]: randomUUID() }, request.signal)).rejects.toBe(stop) }
      finally { off() }
    }
  } finally { await owner.dispose() }

  expect(ctx.get('collaborationTaskFloors')).toBeUndefined()
  await expect(read(account)).rejects.toThrow('task_coordination_closed')
  await expect(prepare(account)).rejects.toThrow('task_coordination_closed')
  await expect(startLegacy(account)).rejects.toThrow('task_coordination_floor_unavailable')
  expect(await controller.inspectRuntimeEntryConsumer({ ...query, purpose: 'runtime_entry_observe' }, signal)).toEqual(record)
  expect(await snapshot()).toEqual(before)
  expect(journal.jobs(execution.execution_command_id)).toEqual([])
  expect(rt.adapter.requests).toHaveLength(0)
})

it('reads the first durable native execution header only under the current Session and Host', async () => {
  const f = await taskFixture()
  const firstHost = new AbortController(), request = new AbortController()
  const unsupported = { supported: false, record: null }
  const unexpected = () => { throw Error('metadata read must not authorize or prepare an execution') }
  let supports = true, admission = true, snapshotCurrent = true
  let snapshotState: 'missing' | 'stale' | 'missing digest' | undefined
  let afterRead: (() => void | Promise<void>) | undefined
  const canPrepare = vi.fn((_commandId?: string) => admission)
  const install = (ctx: Context, lifetime: AbortSignal) => ctx.provide('runtimeEntryConsumerHost', {
    lifetime, supports: agent => supports && ctx.agents.get(agent.id) === agent, canPrepare,
    readLoadedSession: async (agent) => {
      const witness = await ctx.agentLoop.readOriginalInvocationEntrySession(agent)
      if (!witness || !witness.isCurrent()) throw Error('missing actual original Session witness')
      await afterRead?.()
      if (snapshotState === 'missing') return undefined
      if (snapshotState === 'stale') return { ...witness, isCurrent: () => false }
      if (snapshotState === 'missing digest') return { ...witness, prefixLogDigest: undefined }
      return { ...witness, isCurrent: () => snapshotCurrent && witness.isCurrent() }
    },
    readOriginal: unexpected, prepareEntry: unexpected,
  })
  let removeHost: ReturnType<typeof install> | undefined
  const rt = await actualTaskLoader({ profileId: f.profile.profileId, workerId: f.workerId, body: unexpected,
    configureRuntimeEntryHost: (ctx) => { removeHost = install(ctx, firstHost.signal) } })
  const { ctx, controller, execution, record } = rt
  const coordinates = { target: rt.target, selection: rt.selection, delivery_id: rt.start.delivery_id }
  const read = (query = coordinates, signal = request.signal) =>
    controller.collaborationRuntimeEntryExecution({ action: 'read', ...query }, signal)
  const inspect = (query = coordinates) =>
    controller.inspectRuntimeEntryConsumer({ purpose: 'runtime_entry_observe', ...query }, request.signal)
  const prepare = { action: 'consumer_prepare', ...coordinates,
    expected_event_count: record.command.expected_event_count, expected_log_digest: record.command.expected_log_digest }
  const consume = (operation: unknown) => controller.collaborationRuntimeEntryConsumption(operation, request.signal)
  const consumerOperations = [prepare, rt.start]
  const files = ['runtime_entry_feedback_metadata_v1', 'collaboration_delivery_v2', 'collaboration_root_execution_v1',
    'collaboration_consumption_v1']
  const snapshot = () => Promise.all(files.map(name => readFile(join(rt.directory, 'state', name + '.json'))))
  const before = await snapshot()
  const original = { supported: true, record: execution }
  expect(await read()).toEqual(original)
  expect(canPrepare).toHaveBeenLastCalledWith(record.command.command_id)
  expect(await inspect()).toEqual(record)
  const executionRead = { action: 'read', ...coordinates }
  expect(() => parseRuntimeEntryAnalysisCommand({ action: 'root_feedback', purpose: 'runtime_entry', operation: executionRead }))
    .toThrow('invalid_runtime_entry_carrier')
  await expect(consume(executionRead)).rejects.toThrow('runtime_entry_consumer_operation_invalid')

  const now = Date.now()
  const expired = { ...rt.start.grant, issued_at: new Date(now - 2_000).toISOString(),
    expires_at: new Date(now - 1_000).toISOString() }
  const preflight = vi.fn()
  const offPreflight = ctx.on('task-coordination/consumer-prepare', ({ commandId }) => { preflight(commandId) })
  try {
    await expect(consume({ ...rt.start, grant: expired })).rejects.toThrow('collaboration_consumption_grant_expired')
    await expect(consume({ ...prepare, expected_event_count: prepare.expected_event_count + 1 }))
      .rejects.toThrow('collaboration_feedback_session_changed')
    const otherLogDigest = prepare.expected_log_digest.replace(/^./, first => first === '0' ? '1' : '0')
    await expect(consume({ ...prepare, expected_log_digest: otherLogDigest }))
      .rejects.toThrow('collaboration_feedback_session_changed')
    expect(preflight).not.toHaveBeenCalled()
    await expect(consume(prepare)).resolves.toMatchObject({ kind: 'consumer', record })
    expect(preflight).toHaveBeenCalledExactlyOnceWith(execution.execution_command_id)
  } finally { offPreflight() }

  const offSnapshotInvalidation = ctx.on('task-coordination/consumer-prepare', () => { snapshotCurrent = false })
  try {
    await expect(consume(prepare)).rejects.toThrow('runtime_entry_unsupported')
  } finally {
    offSnapshotInvalidation()
    snapshotCurrent = true
  }
  expect(await snapshot()).toEqual(before)
  expect(rt.adapter.requests).toHaveLength(0)

  for (const query of [{ ...coordinates, delivery_id: randomUUID() },
    { ...coordinates, target: { ...coordinates.target, source_revision: '2' } }]) {
    expect(await read(query)).toEqual(unsupported)
    expect(await inspect(query)).toBeNull()
  }
  const wrongSelection = { ...coordinates, selection: { ...coordinates.selection, task_id: randomUUID() } }
  await expect(read(wrongSelection)).rejects.toThrow('runtime_entry_execution_missing')
  await expect(inspect(wrongSelection)).rejects.toThrow('runtime_entry_execution_missing')

  await rt.workspace.detachSession(rt.agent.id)
  try {
    await expect(read()).rejects.toThrow('collaboration_session_workspace_mismatch')
    await expect(inspect()).rejects.toThrow('collaboration_session_workspace_mismatch')
  } finally { await rt.workspace.attachSession(rt.agent.id) }

  supports = false
  expect(await read()).toEqual(unsupported)
  for (const operation of consumerOperations) await expect(consume(operation)).rejects.toThrow('runtime_entry_unsupported')
  supports = true
  admission = false
  expect(await read()).toEqual(unsupported)
  for (const operation of consumerOperations) await expect(consume(operation)).rejects.toThrow('runtime_entry_unsupported')
  admission = true
  for (const state of ['missing', 'stale', 'missing digest'] as const) {
    snapshotState = state
    try {
      expect(await read()).toEqual(unsupported)
      for (const operation of consumerOperations) await expect(consume(operation)).rejects.toThrow('runtime_entry_unsupported')
      expect(await inspect()).toEqual(record)
      expect(await snapshot()).toEqual(before)
    } finally { snapshotState = undefined }
    expect(await read()).toEqual(original)
  }

  for (const state of ['missing', 'stale', 'missing digest'] as const) {
    for (const operation of consumerOperations) {
      let reads = 0
      afterRead = () => { if (++reads === 2) snapshotState = state }
      try {
        await expect(consume(operation)).rejects.toThrow('runtime_entry_unsupported')
        expect(reads).toBe(2)
      } finally {
        afterRead = undefined
        snapshotState = undefined
      }
      expect(await inspect()).toEqual(record)
      expect(await snapshot()).toEqual(before)
    }
  }

  const storage = ctx.get('storageDomain')
  const owner = [...ctx.loader.entries()].find(entry => entry.options.id === 'domain')?.fiber?.ctx
  if (!storage || !owner) throw Error('missing Loader storage owner')
  const headers = storage.get('runtime_entry_feedback_metadata_v1')?.table('headers')
  if (!headers) throw Error('missing first durable terminal headers')
  const headerKey = collaborationJournalDigest([coordinates.target.namespace_id, coordinates.delivery_id])
  const durableHeader = headers.get(headerKey)
  expect(durableHeader).toMatchObject({ delivery_id: coordinates.delivery_id,
    source_locator: { session_id: rt.agent.id, workspace_id: rt.workspace.id } })
  const getHeader = headers.get.bind(headers)
  for (const operation of consumerOperations) {
    const probe = vi.spyOn(headers, 'get').mockImplementationOnce(getHeader).mockReturnValueOnce(undefined)
    try {
      await expect(consume(operation)).rejects.toThrow('runtime_entry_unsupported')
      expect(probe.mock.calls).toEqual([[headerKey], [headerKey]])
      expect(probe.mock.results.map((result): unknown => result.value)).toEqual([durableHeader, undefined])
    } finally { probe.mockRestore() }
    expect(await inspect()).toEqual(record)
    expect(await snapshot()).toEqual(before)
  }

  owner.set('storageDomain', undefined)
  try {
    await expect(read()).rejects.toThrow('runtime_entry_metadata_storage_unavailable')
    await expect(inspect()).rejects.toThrow('runtime_entry_metadata_storage_unavailable')
  } finally { owner.set('storageDomain', storage) }

  try {
    afterRead = () => { firstHost.abort(Error('metadata Host lifetime ended')) }
    await expect(read()).rejects.toThrow('metadata Host lifetime ended')
    await Promise.resolve(removeHost?.())
    expect(await read()).toEqual(unsupported)
    for (const operation of consumerOperations) await expect(consume(operation)).rejects.toThrow('runtime_entry_unsupported')
    const replacement = new AbortController()
    removeHost = install(ctx, replacement.signal)
    afterRead = async () => {
      await Promise.resolve(removeHost?.())
      removeHost = install(ctx, replacement.signal)
    }
    await expect(read()).rejects.toThrow('runtime_entry_consumer_authority_lost')

    const alternate = new AbortController()
    afterRead = () => { alternate.abort(Error('metadata parent request withdrawn')) }
    await expect(read(coordinates, alternate.signal)).rejects.toThrow('metadata parent request withdrawn')
    afterRead = () => { supports = false }
    await expect(read()).rejects.toThrow('runtime_entry_consumer_authority_lost')
    supports = true
    afterRead = undefined

    const selectOriginal = controller.collaborationRuntimeEntryExecution.bind(controller)
    for (const operation of consumerOperations) {
      const previousHost = ctx.get('runtimeEntryConsumerHost')
      const select = vi.spyOn(controller, 'collaborationRuntimeEntryExecution').mockImplementationOnce(async (...args) => {
        const result = await selectOriginal(...args)
        expect(result).toEqual(original)
        expect(ctx.get('runtimeEntryConsumerHost')).toBe(previousHost)
        await Promise.resolve(removeHost?.())
        removeHost = install(ctx, replacement.signal)
        expect(ctx.get('runtimeEntryConsumerHost')).not.toBe(previousHost)
        expect(replacement.signal.aborted).toBe(false)
        return result
      })
      try {
        await expect(consume(operation)).rejects.toThrow('runtime_entry_consumer_authority_lost')
        expect(select).toHaveBeenCalledOnce()
        await expect(select.mock.results[0]?.value).resolves.toEqual(original)
      } finally { select.mockRestore() }
      expect(await inspect()).toEqual(record)
      expect(await snapshot()).toEqual(before)
    }

    expect(await read()).toEqual(original)
    expect(await inspect()).toEqual(record)
    expect(await consume(prepare)).toMatchObject({ kind: 'consumer', record })
    expect(await snapshot()).toEqual(before)
    expect(rt.adapter.requests).toHaveLength(0)

    const controllerOwner = [...ctx.loader.entries()].find(entry => entry.options.id === 'controller')?.fiber
    if (!controllerOwner) throw Error('missing Loader controller')
    await controllerOwner.restart()
    await ctx.loader.await()
    const cold = ctx.sessionController
    expect(cold).not.toBe(controller)
    expect(storage.get('collaboration_root_execution_v1')).toBeUndefined()
    const open = storage.open.bind(storage)
    const opens = vi.spyOn(storage, 'open').mockImplementation(async (spec) => {
      const domain = await open(spec)
      if (spec.name === 'collaboration_root_execution_v1') owner.set('storageDomain', undefined)
      return domain
    })
    const readCold = () => cold.collaborationRuntimeEntryExecution({ action: 'read', ...coordinates }, request.signal)
    try {
      expect(await readCold()).toEqual(unsupported)
      expect(ctx.get('storageDomain')).toBeUndefined()
      expect(opens.mock.calls.map(([spec]) => spec.name)).toEqual(['collaboration_root_execution_v1'])
      expect(storage.get('runtime_entry_feedback_metadata_v1')).toBeUndefined()
    } finally { opens.mockRestore(); owner.set('storageDomain', storage) }
    expect(await readCold()).toEqual(original)
    await expect(cold.inspectRuntimeEntryConsumer({ purpose: 'runtime_entry_observe', ...coordinates }, request.signal))
      .resolves.toEqual(record)
    expect(await snapshot()).toEqual(before)
    expect(rt.adapter.requests).toHaveLength(0)
  } finally { await Promise.resolve(removeHost?.()) }
})

it('reads only the admitted execution and Root in the original Session workspace', async () => {
  const f = await taskFixture()
  const rt = await actualTaskLoader({ profileId: f.profile.profileId, workerId: f.workerId,
    body: async () => { throw Error('task coordination inspection must not execute a tool') } })
  const signal = new AbortController().signal
  const { execution, controller } = rt
  const canonical = {
    namespace_id: rt.root.namespace_id, root_task_id: rt.root.root_task_id, root_trace_id: rt.root.root_trace_id,
  }
  const inspectExecution = () => controller.inspectCollaborationTaskExecution(execution.execution_command_id, signal)
  const inspectRoot = () => controller.inspectCollaborationTaskRoot(canonical, signal)
  const original = await inspectExecution()
  expect(original.execution).toEqual(execution)
  expect(original.root).toMatchObject({ ...canonical, command_id: rt.root.command_id, state: 'admitted' })
  expect(await inspectRoot()).toEqual({ root: original.root, executions: [execution], consumers: [rt.record] })

  const names = ['collaboration_root_submission_v1', 'collaboration_root_execution_v1', 'collaboration_consumption_v1']
  const snapshot = () => Promise.all(names.map(name => readFile(join(rt.directory, 'state', name + '.json'))))
  const before = await snapshot()
  await expect(controller.inspectCollaborationTaskExecution(randomUUID(), signal)).rejects.toThrow('task_coordination_execution_missing')
  const otherTrace = brandString<typeof canonical.root_trace_id>(randomUUID().replaceAll('-', ''))
  await expect(controller.inspectCollaborationTaskRoot({ ...canonical, root_trace_id: otherTrace }, signal))
    .rejects.toThrow('task_coordination_root_mismatch')

  const storage = rt.ctx.get('storageDomain')
  const domainOwner = [...rt.ctx.loader.entries()].find(entry => entry.options.id === 'domain')?.fiber?.ctx
  const commands = storage?.get('collaboration_root_execution_v1')?.table('commands')
  const originalRow = commands && [...commands.entries()][0]
  if (!storage || !domainOwner || !commands || !originalRow) throw Error('missing stored execution command or owner')
  const [key, stored] = originalRow
  expect(stored).toEqual(execution)
  const otherRoot = { ...execution.root, root_trace_id: otherTrace }
  const command = { schema_version: execution.schema_version, root: otherRoot, selection: execution.selection,
    execution_command_id: execution.execution_command_id }
  await commands.put(key, { ...execution, ...command, command_digest: collaborationJournalDigest(command),
    receipt: { ...execution.receipt, root_trace_id: otherRoot.root_trace_id } })
  try {
    const mismatched = await snapshot()
    await expect(inspectExecution()).rejects.toThrow('task_coordination_root_mismatch')
    expect(await snapshot()).toEqual(mismatched)
  } finally { await commands.put(key, stored) }

  await rt.workspace.detachSession(rt.agent.id)
  try {
    await expect(inspectExecution()).rejects.toThrow('collaboration_session_workspace_mismatch')
    await expect(inspectRoot()).rejects.toThrow('collaboration_session_workspace_mismatch')
  } finally { await rt.workspace.attachSession(rt.agent.id) }

  domainOwner.set('storageDomain', undefined)
  try {
    expect(rt.ctx.get('storageDomain')).toBeUndefined()
    await expect(inspectExecution()).rejects.toThrow('task_coordination_storage_unavailable')
    await expect(inspectRoot()).rejects.toThrow('task_coordination_storage_unavailable')
    await expect(controller.openCollaborationTaskCoordinationJournal()).rejects.toThrow('task_coordination_storage_unavailable')
  } finally { domainOwner.set('storageDomain', storage) }

  expect(await inspectExecution()).toEqual(original)
  expect(await inspectRoot()).toEqual({ root: original.root, executions: [execution], consumers: [rt.record] })
  expect(await snapshot()).toEqual(before)
  expect(rt.adapter.requests).toHaveLength(0)
})

it.each(['command', 'Root'] as const)('stops the live original consumer only by its matching %s', async (stopBy) => {
  const f = await taskFixture()
  let bodyCount = 0
  const rt = await actualTaskLoader({ profileId: f.profile.profileId, workerId: f.workerId,
    body: async () => { bodyCount++; return 'unexpected body' } })
  const { controller, execution } = rt
  const account = { authorityEnvironmentId: f.account.authorityEnvironmentId, accountIssuer: f.account.issuer,
    accountSubject: f.account.subject, hostProfileId: f.profile.profileId }
  const canonical = { namespace_id: rt.root.namespace_id, root_task_id: rt.root.root_task_id, root_trace_id: rt.root.root_trace_id }
  const digest = collaborationJournalDigest(canonical)
  const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  const parent = new AbortController()
  let active: AbortSignal | undefined
  rt.ctx.on('task-coordination/consumer-start', ({ commandId, agent, signal }) => {
    expect(commandId).toBe(execution.execution_command_id)
    expect(agent).toBe(rt.agent)
    active = signal
  })
  rt.ctx.on('tools/execute', async (_exec, next) => {
    entered.resolve(undefined)
    await release.promise
    return next()
  })

  const start = controller.collaborationRootConsumption(rt.start, parent.signal, stopBy === 'Root' ? account : undefined)
  try {
    await Promise.race([entered.promise, start.then(() => { throw Error('original consumer ended before the tool wrapper') })])
    if (!active) throw Error('original consumer did not publish its lifetime')
    const view = () => rt.ctx.get('collaborationTaskExecutions')?.read(rt.agent.id, 1)
    const expectRunning = () => {
      expect(active?.aborted).toBe(false)
      expect(view()?.commandId).toBe(execution.execution_command_id)
      expect(bodyCount).toBe(0)
    }
    controller.stopCollaborationTaskExecution(randomUUID())
    expectRunning()
    controller.stopCollaborationTaskRoot(collaborationJournalDigest({ ...canonical, root_trace_id: randomUUID() }), account)
    expectRunning()
    for (const key of ['authorityEnvironmentId', 'accountIssuer', 'accountSubject', 'hostProfileId'] as const) {
      controller.stopCollaborationTaskRoot(digest, { ...account, [key]: randomUUID() })
      expectRunning()
    }

    if (stopBy === 'Root') controller.stopCollaborationTaskRoot(digest, account)
    else {
      controller.stopCollaborationTaskRoot(digest, account)
      expectRunning()
      controller.stopCollaborationTaskExecution(execution.execution_command_id)
    }
    expect(active.reason).toMatchObject({ message: 'task_coordination_closed' })
    expect(parent.signal.aborted).toBe(false)
    expect(view()).toBeNull()
    release.resolve(undefined)
    await expect(start).resolves.toMatchObject({ kind: 'consumer' })
    expect(rt.agent.status).toBe('idle')
    expect(bodyCount).toBe(0)
    const original = await controller.inspectCollaborationTaskExecution(execution.execution_command_id, parent.signal)
    expect(original.execution).toEqual(execution)
  } finally {
    parent.abort()
    release.resolve(undefined)
    await start.catch(() => {})
  }
})

it.each(['first delivery', 'first legacy query after restart'] as const)(
  'keeps the original legacy reply when opening terminal headers fails on %s', async (phase) => {
    const f = await taskFixture(), signal = new AbortController().signal
    const unexpected = () => { throw Error('legacy journal recovery must not authorize or start an execution') }
    const headerDomain = 'runtime_entry_feedback_metadata_v1', replyDomain = 'collaboration_delivery_v2'
    let holder: Awaited<ReturnType<typeof openRuntimeEntryFeedbackMetadata>> | undefined
    const rt = await actualTaskLoader({ profileId: f.profile.profileId, workerId: f.workerId, body: unexpected,
      async configureRuntimeEntryHost(ctx) {
        ctx.provide('runtimeEntryConsumerHost', {
          lifetime: signal, supports: agent => ctx.agents.get(agent.id) === agent, canPrepare: () => true,
          readLoadedSession: agent => ctx.agentLoop.readOriginalInvocationEntrySession(agent),
          readOriginal: unexpected, prepareEntry: unexpected,
        })
        if (phase === 'first delivery') {
          const facility = ctx.get('storageDomain')
          if (!facility) throw Error('missing actual Loader storage')
          holder = await openRuntimeEntryFeedbackMetadata(facility)
        }
      } })
    const { ctx, record } = rt
    const facility = ctx.get('storageDomain')
    const owner = [...ctx.loader.entries()].find(entry => entry.options.id === 'controller')?.fiber
    if (!facility || !owner) throw Error('missing actual Loader controller or storage')
    const restart = async () => { await owner.restart(); await ctx.loader.await() }
    const query = { target: rt.target, selection: rt.selection, delivery_id: rt.start.delivery_id }
    const readLegacy = () => ctx.sessionController.collaborationRootConsumption({ action: 'consumer_read', ...query }, signal)
    const readNative = () => ctx.sessionController.collaborationRuntimeEntryExecution({ action: 'read', ...query }, signal)
    const snapshot = () => Promise.all([replyDomain, 'collaboration_root_submission_v1',
      'collaboration_root_execution_v1', 'collaboration_consumption_v1'].map(name => readFile(join(rt.directory, 'state', name + '.json'))))
    const before = await snapshot()
    if (phase === 'first legacy query after restart') {
      await restart()
      expect(facility.get(replyDomain)).toBeUndefined()
      holder = await openRuntimeEntryFeedbackMetadata(facility)
    }
    if (!holder) throw Error('missing held terminal header journal')
    const held = facility.get(headerDomain)
    const persistedHeader = holder.read(rt.root.namespace_id, query.delivery_id)
    if (phase === 'first delivery') expect(persistedHeader).toBeUndefined()
    else expect(persistedHeader).toMatchObject({ delivery_id: query.delivery_id, result_digest: record.binding.result_digest })
    const opens = vi.spyOn(facility, 'open')
    try {
      const original = await readLegacy()
      expect(original).toMatchObject({ kind: 'consumer', record, observation: { status: 'not_enqueued' } })
      expect(await readLegacy()).toEqual(original)
      expect(await readNative()).toEqual({ supported: false, record: null })
      expect(facility.get(headerDomain)).toBe(held)
      expect(facility.get(replyDomain)).toBeDefined()
      const failedOpenCount = phase === 'first delivery' ? 0 : 1
      expect(opens.mock.calls.filter(([spec]) => spec.name === headerDomain)).toHaveLength(failedOpenCount)

      await holder.close()
      await restart()
      expect(facility.get(replyDomain)).toBeUndefined()
      expect(await readLegacy()).toEqual(original)
      expect(await readNative()).toEqual(persistedHeader
        ? { supported: true, record: rt.execution }
        : { supported: false, record: null })
      expect(opens.mock.calls.filter(([spec]) => spec.name === headerDomain)).toHaveLength(failedOpenCount + 1)
      expect(await snapshot()).toEqual(before)
      expect(rt.adapter.requests).toHaveLength(0)
    } finally { opens.mockRestore(); await holder.close() }
  },
)

it.each(['legacy observer missing at preflight', 'native observer missing at preflight', 'native association closed', 'observer disappears', 'final flush fails', 'running record fails'] as const)(
  'preserves the original consumer on %s', async (failure) => {
    const f = await taskFixture(), signal = new AbortController().signal
    const closedNativeAssociation = failure === 'native association closed'
    const native = closedNativeAssociation || failure === 'native observer missing at preflight'
    const verifyNativeReadback = failure === 'observer disappears' || failure === 'final flush fails'
    const missingAtPreflight = failure === 'native observer missing at preflight' || failure === 'legacy observer missing at preflight'
    const unexpectedNativeEntry = () => { throw Error('missing observer must prevent native entry') }
    const bodyEntered = Promise.withResolvers<boolean>(), releaseBody = Promise.withResolvers<undefined>()
    let runningRequest: Promise<unknown> | undefined
    let effects = 0
    const rt = await actualTaskLoader({ profileId: f.profile.profileId, workerId: f.workerId,
      ...(native || verifyNativeReadback ? { configureRuntimeEntryHost: (ctx: Context) => { ctx.provide('runtimeEntryConsumerHost', {
        lifetime: signal, supports: agent => ctx.agents.get(agent.id) === agent, canPrepare: () => true,
        readLoadedSession: agent => ctx.agentLoop.readOriginalInvocationEntrySession(agent),
        readOriginal: unexpectedNativeEntry, prepareEntry: unexpectedNativeEntry,
      }) } } : {}),
      body: async () => {
        if (closedNativeAssociation || missingAtPreflight || failure === 'observer disappears')
          throw Error('missing observer must prevent effects')
        if (failure === 'running record fails') {
          bodyEntered.resolve(true)
          await releaseBody.promise
        } else effects++
        return 'isolated effect'
      } })
    onTestFinished(async () => {
      bodyEntered.resolve(false)
      releaseBody.resolve(undefined)
      if (runningRequest) await Promise.allSettled([runningRequest])
    })
    const { ctx, controller, execution, agent } = rt
    const journal = await controller.openCollaborationTaskCoordinationJournal()
    const account = { authorityEnvironmentId: f.account.authorityEnvironmentId, accountIssuer: f.account.issuer,
      accountSubject: f.account.subject, hostProfileId: f.profile.profileId,
      accountBindingId: f.account.accountBindingHandle, accountBindingVersion: f.account.authorityBindingVersion }
    const { installationId, publicKey, hostInstanceId, processNonce } = f.peer
    let service: DesktopTaskCoordination | undefined
    const observer = ctx.plugin({ name: 'fixture-legacy-start-observer', inject: ['tools', 'sessions', 'collaborationTaskExecutions'],
      apply(scope: Context) {
        service = new DesktopTaskCoordination(scope, controller, journal,
          [f.environment], f.profile.profileId, f.workerId, signal, f.options.now)
      } })
    await observer.await()
    if (!service) throw Error('missing actual coordination observer')

    const canonical = { namespace_id: rt.root.namespace_id, root_task_id: rt.root.root_task_id,
      root_trace_id: rt.root.root_trace_id }
    const scope = { ...f.scope, canonicalRef: { kind: 'dsh_root' as const, ...canonical } }
    const peer = { installationId, publicKey, hostInstanceId, processNonce }
    const attach = f.create({ operation: 'attach', grant: { kind: 'root_execution', scopeId: rt.root.namespace_id,
      originalId: execution.execution_command_id, snapshotDigest: 'e'.repeat(64) }, localExecution: { kind: 'dsh_command',
      commandId: execution.execution_command_id, invocationId: execution.receipt.invocation_id,
      sessionId: agent.id, commandDigest: execution.command_digest } }, scope)
    await expect(service.operate(attach, account, peer, signal))
      .resolves.toMatchObject({ ok: true, record: { status: 'attached' } })
    const consume = native
      ? controller.collaborationRuntimeEntryConsumption.bind(controller)
      : controller.collaborationRootConsumption.bind(controller)
    const start = () => consume(rt.start, signal, account)
    const snapshot = () => Promise.all(['collaboration_task_coordination_v1', 'collaboration_consumption_v1']
      .map(name => readFile(join(rt.directory, 'state', name + '.json'))))
    if (closedNativeAssociation) {
      const read = { action: 'consumer_read', target: rt.start.target, selection: rt.start.selection,
        delivery_id: rt.start.delivery_id }
      const association = journal.association(execution.execution_command_id)
      if (!association) throw Error('expected the attached coordination floor')
      expect(journal.blocked(association.floorDigest)).toBe(false)
      await expect(consume(read, signal, account)).resolves.toMatchObject({ kind: 'consumer', record: rt.record })
      const fence = f.create({ operation: 'fence', transferRequestId: randomUUID(),
        payloadDigest: collaborationJournalDigest(canonical) }, scope)
      try {
        await expect(service.operate(fence, account, peer, signal))
          .resolves.toMatchObject({ ok: true, record: { status: 'closed' } })
        expect(journal.blocked(association.floorDigest)).toBe(true)
        const before = await snapshot()
        await expect(consume(read, signal, account)).rejects.toThrow('task_coordination_closed')
        await expect(start()).rejects.toThrow('task_coordination_closed')
        expect(await snapshot()).toEqual(before)
        expect(journal.jobs(execution.execution_command_id)).toEqual([])
        expect(agent.status).toBe('idle')
        expect(rt.adapter.requests).toHaveLength(0)
      } finally { await observer.dispose() }
      return
    }
    if (missingAtPreflight) {
      const before = await snapshot()
      await observer.dispose()
      const preflight = vi.fn(), wake = vi.fn()
      const stopPreflight = ctx.on('task-coordination/consumer-prepare', ({ commandId }) => { preflight(commandId) })
      const stopWake = ctx.on('task-coordination/consumer-start', ({ commandId }) => { wake(commandId) })
      try {
        await expect(start()).rejects.toThrow('task_coordination_observer_unavailable')
        await expect(start()).rejects.toThrow('task_coordination_observer_unavailable')
        expect(preflight.mock.calls).toEqual([[execution.execution_command_id], [execution.execution_command_id]])
        expect(wake).not.toHaveBeenCalled()
        const read = { action: 'consumer_read', target: rt.start.target, selection: rt.start.selection, delivery_id: rt.start.delivery_id }
        await expect(consume(read, signal, account))
          .resolves.toMatchObject({ kind: 'consumer', record: rt.record, observation: { status: 'not_enqueued' } })
        expect(await snapshot()).toEqual(before)
        expect(journal.jobs(execution.execution_command_id)).toEqual([])
        expect(journal.calls(execution.execution_command_id)).toEqual([])
        expect(agent.status).toBe('idle')
        expect(agent.session.seq).toBe(rt.record.command.expected_event_count)
        expect(rt.adapter.requests).toHaveLength(0)
      } finally { stopPreflight(); stopWake() }
      return
    }
    const cancelled = vi.fn()
    const offExecution = ctx.on('tools/execute', async (exec, next) => {
      const release = () => { cancelled(); releaseBody.resolve(undefined) }
      exec.signal.addEventListener('abort', release, { once: true })
      try { return await next() }
      finally { exec.signal.removeEventListener('abort', release) }
    })
    const denied = Error('legacy running record unavailable')
    const flush = vi.spyOn(ctx.sessions, 'flush')
    const states: string[] = []
    let activeAtWriteFailure = false, queued: Buffer[] | undefined
    const write = journal.recordJob.bind(journal)
    const writes = vi.spyOn(journal, 'recordJob').mockImplementation(async (entry) => {
      expect(entry.commandId).toBe(execution.execution_command_id)
      states.push(entry.state)
      if (failure === 'running record fails' && entry.state === 'running') {
        if (!await bodyEntered.promise) throw Error('fixture stopped before the tool body entered')
        activeAtWriteFailure = agent.status !== 'idle'
        throw denied
      }
      await write(entry)
      if (failure === 'observer disappears') {
        queued = await snapshot()
        await observer.dispose()
      }
      if (failure === 'final flush fails' && entry.state === 'returned_not_durable') flush.mockResolvedValueOnce(false)
    })
    const finished = vi.fn(), settling = vi.fn()
    const stopSettling = ctx.on('task-coordination/consumer-settling', ({ commandId }) => { settling(commandId) })
    const stopFinished = ctx.on('task-coordination/consumer-finished', ({ commandId, agent: selected }) => {
      finished(commandId, selected === agent)
    })
    try {
      if (failure === 'running record fails') {
        runningRequest = start()
        await expect(runningRequest).rejects.toBe(denied)
      } else await expect(start()).rejects.toThrow(failure === 'observer disappears'
        ? 'task_coordination_observer_unavailable' : 'task_coordination_result_not_durable')
      expect(finished).toHaveBeenCalledExactlyOnceWith(execution.execution_command_id, true)
      expect(settling).not.toHaveBeenCalled()
      expect(activeAtWriteFailure).toBe(failure === 'running record fails')
      expect(cancelled).toHaveBeenCalledTimes(failure === 'running record fails' ? 1 : 0)
      expect(agent.status).toBe('idle')
      const jobState = failure === 'final flush fails' ? 'returned_not_durable' : 'queued'
      const expectedStates = failure === 'observer disappears' ? ['queued']
        : failure === 'running record fails' ? ['queued', 'running'] : ['queued', 'running', 'returned_not_durable']
      expect(states).toEqual(expectedStates)
      expect(journal.jobs(execution.execution_command_id)).toMatchObject([{ state: jobState }])
      if (failure === 'observer disappears') {
        expect(await snapshot()).toEqual(queued)
        expect(journal.calls(execution.execution_command_id)).toEqual([])
        expect(agent.session.seq).toBe(rt.record.command.expected_event_count)
        expect(rt.adapter.requests).toHaveLength(0)
      }
      if (failure === 'final flush fails') {
        expect(journal.calls(execution.execution_command_id)).toMatchObject([{ state: 'settled' }])
        expect(await ctx.sessions.flush(agent.session)).toBe(true)
      }
      const before = await snapshot(), requests = rt.adapter.requests.length, seq = agent.session.seq
      const retained = await start()
      expect(retained).toMatchObject({ kind: 'consumer', record: {
        state: failure === 'observer disappears' ? 'started' : 'consumed', command: rt.record.command, grant: rt.start.grant,
      } })
      expect(await start()).toEqual(retained)
      if (verifyNativeReadback) {
        if (retained.kind !== 'consumer') throw Error('expected the original consumer result')
        const observation = failure === 'observer disappears' ? 'claimed_or_removed' : 'context_applied'
        const nativeResult = await controller.collaborationRuntimeEntryConsumption({
          action: 'consumer_read', target: rt.start.target, selection: rt.start.selection, delivery_id: rt.start.delivery_id,
        }, signal, account)
        expect(nativeResult).toMatchObject({ kind: 'consumer', record: retained.record, observation: { status: observation } })
        expect(nativeResult.commit).toEqual(retained.commit)
      }
      expect(writes).toHaveBeenCalledTimes(expectedStates.length)
      expect(finished).toHaveBeenCalledOnce()
      expect(await snapshot()).toEqual(before)
      expect(agent.session.seq).toBe(seq)
      expect(rt.adapter.requests).toHaveLength(requests)
      expect(effects).toBe(failure === 'final flush fails' ? 1 : 0)
    } finally {
      releaseBody.resolve(undefined); offExecution(); stopSettling(); stopFinished()
      flush.mockRestore(); writes.mockRestore(); await observer.dispose()
    }
  },
)

it.each(['coordination', 'feedback headers'] as const)('closes the other Profile journals when opening %s fails', async (failed) => {
  const f = await taskFixture()
  const rt = await actualTaskLoader({ profileId: f.profile.profileId, workerId: f.workerId,
    body: async () => { throw Error('journal recovery must not execute a tool') } })
  const facility = rt.ctx.get('storageDomain')
  const controller = [...rt.ctx.loader.entries()].find(entry => entry.options.id === 'controller')?.fiber
  if (!facility || !controller) throw Error('missing Loader controller or storage')
  const healthy = ['collaboration_source_v2', 'collaboration_root_submission_v1', 'collaboration_root_execution_v1',
    'collaboration_delivery_v2', 'collaboration_consumption_v1']
  expect(healthy.filter(name => facility.get(name) !== undefined)).toEqual(healthy)

  const coordination = failed === 'coordination'
  const domain = coordination ? 'collaboration_task_coordination_v1' : 'runtime_entry_feedback_metadata_v1'
  const holder = await (coordination ? openCollaborationTaskCoordinationJournal(facility) : openRuntimeEntryFeedbackMetadata(facility))
  const held = facility.get(domain)
  expect(held).toBeDefined()
  const signal = new AbortController().signal
  const unexpected = () => { throw Error('metadata recovery must not prepare an execution') }
  const removeNativeReader = coordination ? undefined : rt.ctx.provide('runtimeEntryConsumerHost', {
    lifetime: signal, supports: agent => agent === rt.agent,
    canPrepare: unexpected, readLoadedSession: unexpected, readOriginal: unexpected, prepareEntry: unexpected,
  })
  const query = { target: rt.target, selection: rt.selection, delivery_id: rt.start.delivery_id }
  const opens = vi.spyOn(facility, 'open')
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (coordination) {
        await expect(rt.controller.openCollaborationTaskCoordinationJournal()).rejects.toMatchObject({ code: 'already-open' })
      } else {
        await expect(rt.controller.collaborationRuntimeEntryExecution({ action: 'read', ...query }, signal))
          .resolves.toEqual({ supported: false, record: null })
      }
    }
    expect(opens.mock.calls.filter(([spec]) => spec.name === domain)).toHaveLength(1)
    await controller.restart()
    await rt.ctx.loader.await()
    const reloaded = rt.ctx.sessionController
    expect(Reflect.get(reloaded, symbols.original)).not.toBe(Reflect.get(rt.controller, symbols.original))
    expect(healthy.filter(name => facility.get(name) !== undefined)).toEqual([])
    expect(facility.get(domain)).toBe(held)

    await holder.close()
    expect(facility.get(domain)).toBeUndefined()
    if (coordination) {
      const resumed = await reloaded.openCollaborationTaskCoordinationJournal()
      expect(resumed.jobs(rt.execution.execution_command_id)).toEqual([])
    } else {
      await expect(reloaded.collaborationRuntimeEntryExecution({ action: 'read', ...query }, signal))
        .resolves.toEqual({ supported: false, record: null })
    }
    expect(facility.get(domain)).toBeDefined()
    expect(opens.mock.calls.filter(([spec]) => spec.name === domain)).toHaveLength(2)
  } finally {
    opens.mockRestore()
    await holder.close()
    await Promise.resolve(removeNativeReader?.())
  }

  const original = await rt.ctx.sessionController.collaborationRootConsumption({ action: 'consumer_read', ...query }, signal)
  expect(original).toMatchObject({ record: rt.record })
  expect(rt.adapter.requests).toHaveLength(0)
})

async function checkInheritedCapture(rt: TaskFixture, events: readonly SessionEvent[], call: SessionEvent,
  capture: () => Promise<unknown>): Promise<void> {
  const persistence = rt.ctx.sessionPersistence
  const id = SessionId('inherited-durable-capture')
  const inheritedEventCount = SessionLogOffset(events.length)
  const seeded = await persistence.create({ ...rt.agent.session.header, id, isSeeded: true }, { inheritedEventCount })
  try {
    await seeded.append([...events, {
      type: 'session/end-seed', seq: SessionSeq(inheritedEventCount), time: Date.now(), data: { inherited: true },
    }])
    const witness = await seeded.runtimeEntrySnapshot?.()
    expect(witness?.isCurrent()).toBe(true)
    expect(witness?.prefixLogDigest).toBeUndefined()
  } finally { await seeded.close() }

  const open = persistence.open.bind(persistence)
  const reader = await open(id, 'read')
  try {
    expect(reader.inheritedEventCount).toBe(inheritedEventCount)
    expect((await reader.read(call.seq, 1)).events).toEqual([call])
    const read = vi.spyOn(reader, 'read'), close = vi.spyOn(reader, 'close')
    let supplied = false
    const probe = vi.spyOn(persistence, 'open').mockImplementation(async (...args) => {
      if (args[0] !== rt.agent.id || args[1] !== 'read') return open(...args)
      supplied = true
      return reader
    })
    try {
      expect(await capture()).toBeNull()
      expect(supplied).toBe(true)
      expect(read).not.toHaveBeenCalled()
      expect(close).toHaveBeenCalledOnce()
    } finally { probe.mockRestore(); close.mockRestore(); read.mockRestore() }
  } finally { await reader.close() }
}

async function checkDurableCapture(rt: TaskFixture): Promise<void> {
  const persistence = rt.ctx.sessionPersistence
  const commandId = rt.execution.execution_command_id
  const executionReader = rt.ctx.get('collaborationTaskExecutions')
  const captureDurable = executionReader?.captureDurable?.bind(executionReader)
  if (!captureDurable) throw Error('missing actual execution capture service')
  const capture = () => captureDurable(commandId, rt.agent)
  const reader = await persistence.open(rt.agent.id, 'read')
  let events: readonly SessionEvent[]
  try { ({ events } = await reader.read()) }
  finally { await reader.close() }
  const call = events.find(event => event.type === 'tool/call')
  const result = events.find(event => event.type === 'tool/result')
  const end = events.find(event => event.type === 'turn/end')
  if (!call || !result || !end) throw Error('missing complete persisted tool turn')

  const captured = await capture()
  if (!captured) throw Error('missing original durable capture')
  expect(captured.isCurrent()).toBe(true)
  expect(captured).toMatchObject({
    turn: 1, eventCount: events.length, prefixDigest: collaborationJournalDigest(events),
    state: {
      complete: true,
      pairs: [{
        callId: call.data.callId, toolName: call.data.name, callSeq: call.seq, callDigest: collaborationTaskEventDigest(call),
        resultSeq: result.seq, resultDigest: collaborationTaskEventDigest(result), abortedBeforeDispatch: false,
      }],
      end: { seq: end.seq, kind: 'completed', digest: collaborationTaskEventDigest(end) },
    },
  })

  const readOriginal = rt.ctx.agentLoop.readOriginalInvocationEntrySession.bind(rt.ctx.agentLoop)
  const noPrefix = vi.spyOn(rt.ctx.agentLoop, 'readOriginalInvocationEntrySession').mockImplementation(async (agent) => {
    const witness = await readOriginal(agent)
    if (!witness) throw Error('original Session witness disappeared')
    const { prefixLogDigest, ...withoutDigest } = witness
    expect(prefixLogDigest).toBe(captured.prefixDigest)
    return withoutDigest
  })
  try { expect(await capture()).toBeNull() } finally { noPrefix.mockRestore() }

  const expectUnavailableAfterRead = async (event: SessionEvent,
    observe: (original: SessionEvent) => SessionEvent | Promise<SessionEvent>,
    readerService: Pick<typeof persistence, 'open'> = persistence) => {
    let changed = false, closed = false
    const open = readerService.open.bind(readerService)
    const probe = vi.spyOn(readerService, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args)
      if (args[0] !== rt.agent.id || args[1] !== 'read') return handle
      const read = handle.read.bind(handle), close = handle.close.bind(handle)
      vi.spyOn(handle, 'read').mockImplementation(async (offset, length, options) => {
        const slice = await read(offset, length, options)
        if (offset !== event.seq || length !== 1) return slice
        const original = slice.events[0]
        expect(original).toEqual(event)
        if (original === undefined) throw Error('fixture did not read the real event')
        changed = true
        return { ...slice, events: [await observe(original)] }
      })
      vi.spyOn(handle, 'close').mockImplementation(async () => { await close(); closed = true })
      return handle
    })
    try {
      expect(await capture()).toBeNull()
      expect(changed).toBe(true)
      expect(closed).toBe(true)
    } finally { probe.mockRestore() }
  }
  for (const event of [call, result, end]) {
    await expectUnavailableAfterRead(event, original => ({ ...original, time: original.time + 1 }))
  }

  if (process.platform !== 'win32') {
    const metadata = await persistence.stat(rt.agent.id)
    if (metadata?.location?.kind !== 'jsonl') throw Error('missing actual JSONL log')
    const directory = dirname(metadata.location.path)
    const lock = join(directory, LEASE_FILENAME), saved = lock + '.original'
    const originalInode = (await stat(lock)).ino
    let replaced = false
    let successor: SessionWriteLease | undefined
    try {
      await expectUnavailableAfterRead(end, async (event) => {
        await rename(lock, saved)
        replaced = true
        successor = await SessionWriteLease.acquire(directory, rt.agent.id)
        expect(successor.isCurrent()).toBe(true)
        expect((await stat(lock)).ino).not.toBe(originalInode)
        expect(captured.isCurrent()).toBe(false)
        return event
      })
    } finally {
      try { await successor?.release() } finally { if (replaced) await rename(saved, lock) }
    }
    expect((await stat(lock)).ino).toBe(originalInode)
  }

  const recovered = await capture()
  expect(recovered?.prefixDigest).toBe(captured.prefixDigest)
  expect(recovered?.state).toEqual(captured.state)
  await checkInheritedCapture(rt, events, call, capture)

  await expectUnavailableAfterRead(end, async (event) => {
    rt.agent.session.append('session/title', { title: 'New durable title', messageSeqs: [], source: { kind: 'user' } })
    expect(await rt.ctx.sessions.flush(rt.agent.session)).toBe(true)
    expect(captured.isCurrent()).toBe(false)
    return event
  })
  const updated = await capture()
  const latest = await persistence.open(rt.agent.id, 'read')
  let updatedEvents: readonly SessionEvent[]
  try { updatedEvents = (await latest.read()).events }
  finally { await latest.close() }
  expect(updatedEvents).toHaveLength(events.length + 1)
  expect(updated?.eventCount).toBe(updatedEvents.length)
  expect(updated?.prefixDigest).toBe(collaborationJournalDigest(updatedEvents))
  expect(updated?.prefixDigest).not.toBe(captured.prefixDigest)
  expect(updated?.state).toEqual(captured.state)

  const loop = Reflect.get(rt.ctx.agentLoop, symbols.original) as object | undefined
  const originalPersistence = Reflect.get(persistence, symbols.original) as object | undefined
  if (!loop || !originalPersistence) throw Error('missing traced service targets')
  const loopOwner: unknown = Reflect.get(loop, 'ctx')
  const persistenceOwner: unknown = Reflect.get(originalPersistence, 'ctx')
  if (!Context.is(loopOwner) || !Context.is(persistenceOwner)) throw Error('missing Loader service owners')
  const plainLoop = { readOriginalInvocationEntrySession: readOriginal }
  const plainPersistence = { identity: persistence.identity, open: persistence.open.bind(persistence) }
  const replacement = { ...plainPersistence }
  try {
    loopOwner.set('agentLoop', plainLoop)
    persistenceOwner.set('sessionPersistence', plainPersistence)
    expect(rt.ctx.get('agentLoop')).toBe(plainLoop)
    expect(rt.ctx.get('sessionPersistence')).toBe(plainPersistence)
    const plain = await capture()
    expect(plain?.isCurrent()).toBe(true)
    expect(plain?.prefixDigest).toBe(updated?.prefixDigest)
    expect(plain?.state).toEqual(updated?.state)
    await expectUnavailableAfterRead(end, (event) => {
      persistenceOwner.set('sessionPersistence', replacement)
      expect(rt.ctx.get('sessionPersistence')).toBe(replacement)
      expect(plain?.isCurrent()).toBe(false)
      return event
    }, plainPersistence)
  } finally {
    persistenceOwner.set('sessionPersistence', originalPersistence)
    loopOwner.set('agentLoop', loop)
  }
  expect((await capture())?.prefixDigest).toBe(updated?.prefixDigest)
}

it.each(['attached_fence', 'legacy_fence', 'late_attach', 'legacy_before_start', 'prepared_inventory', 'account_revoke', 'ignored_abort', 'clock_expired', 'flush_denied', 'scoped_native_allowed', 'scoped_native_fence', 'replaced_before_batch', 'unsupported_pregrant', 'durable_capture', 'allowed'] as const)(
  'retains the actual original consumer and final body fence through %s', async (mode) => {
    const f = await taskFixture(), entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>(),
      cancelled = Promise.withResolvers<undefined>(), bodyEntered = Promise.withResolvers<undefined>(),
      finishBody = Promise.withResolvers<undefined>()
    let bodyCount = 0, denyFlush = false
    const rt = await actualTaskLoader({ profileId: f.profile.profileId, workerId: f.workerId, environment: f.environment,
      concludeAfterTool: mode === 'durable_capture',
      body: async () => { bodyCount++; if (mode === 'flush_denied') denyFlush = true; bodyEntered.resolve(undefined); if (mode === 'ignored_abort') await finishBody.promise; return 'actual isolated effect' } })
    const allowed = mode === 'allowed' || mode === 'scoped_native_allowed' || mode === 'durable_capture'
    let checkedCapture = false
    let captureFailure: unknown
    if (mode === 'durable_capture') rt.ctx.on('task-coordination/consumer-settling', async ({ commandId, agent }) => {
      expect(commandId).toBe(rt.execution.execution_command_id)
      expect(agent).toBe(rt.agent)
      try { await checkDurableCapture(rt) }
      catch (error) { captureFailure = error; throw error }
      checkedCapture = true
    })
    if (mode === 'scoped_native_allowed' || mode === 'scoped_native_fence')
      rt.agent.ctx.tools.setExecutor(new NativeToolExecutor(rt.agent.ctx))
    if (mode === 'unsupported_pregrant') rt.agent.ctx.tools.setExecutor({ describe: () => ({ schemas: [] }),
      execute: async () => { throw Error('unsupported executor reached') } })
    rt.ctx.on('tools/execute', async (exec, next) => {
      entered.resolve(undefined)
      exec.signal.addEventListener('abort', () => { cancelled.resolve(undefined) }, { once: true })
      await release.promise
      exec.signal = new AbortController().signal
      return next()
    })
    const privateExecute = async (command: Parameters<ProfileWorkerSupervisor['collaborationAnalysis']>[1], signal: AbortSignal) =>
      parseHostRemoteSessionJson(await rt.execute(command, signal))
    const workers = new ProfileWorkerSupervisor(async () => ({ workerId: f.workerId, closeNotifications() {}, abort() {},
      done: Promise.resolve(undefined), collaborationAnalysis: privateExecute }))
    await workers.start({ profileId: f.profile.profileId, profileRoot: rt.directory, credentialHandle: 'controlled-fixture', pluginRoots: [] })
    onTestFinished(() => workers.disposeAll())
    const identity = { installationId: f.peer.installationId, installationPublicKey: f.peer.publicKey,
      installationPrivateKey: f.installation.privateKey, hostInstanceId: f.peer.hostInstanceId, processNonce: f.peer.processNonce,
      executableSignatureDigest: 'f'.repeat(64), runtimeGeneration: 1, schemaGeneration: 1 }
    const authority = new HostControlAuthority({ host: f.host, identity, now: f.options.now,
      profilePersistenceGeneration: () => 1, collaborationAnalysis: (profile, command, signal) =>
        workers.collaborationAnalysis(profile, command, signal),
      rootFeedbackSupported: true, taskCoordinationEnvironments: [f.environment],
      taskCoordinationReceiver: profile => workers.taskCoordinationReceiver(profile) })
    const lifetime = new AbortController(), session = authority.openSession(f.ownerId, lifetime.signal)
    const client = await UnixHostClient.connectAuthenticatedTransport({ trustedInstallationId: identity.installationId,
      trustedInstallationPublicKey: identity.installationPublicKey, trustedExecutableSignatureDigest: identity.executableSignatureDigest,
      now: f.options.now }, { call: async (frame) => {
      const response = await session.handleRequest(decodeHostControlFrame(encodeHostControlFrame(frame)))
      return decodeHostControlFrame(encodeHostControlFrame(response))
    }, isConnected: () => !lifetime.signal.aborted, close: () => { lifetime.abort(); session.close() } })
    onTestFinished(() =>{  client.close() })
    const account = { authorityEnvironmentId: f.account.authorityEnvironmentId, accountBindingHandle: f.account.accountBindingHandle,
      authorityBindingVersion: f.account.authorityBindingVersion, issuer: f.account.issuer, subject: f.account.subject }
    const scope = { ...f.scope, canonicalRef: { kind: 'dsh_root', namespace_id: rt.root.namespace_id,
      root_task_id: rt.root.root_task_id, root_trace_id: rt.root.root_trace_id } }
    const attachOriginal = async () => {
      const request = f.create({ operation: 'attach', grant: { kind: 'root_execution', scopeId: rt.root.namespace_id,
        originalId: rt.execution.execution_command_id, snapshotDigest: 'e'.repeat(64) }, localExecution: { kind: 'dsh_command',
        commandId: rt.execution.execution_command_id, invocationId: rt.execution.receipt.invocation_id,
        sessionId: rt.agent.id, commandDigest: rt.execution.command_digest } }, scope)
      expect(await client.operateTaskCoordination({ ...account, request })).toMatchObject({ ok: true, record: { status: 'attached' } })
    }
    try {
      if (!['legacy_fence', 'legacy_before_start', 'late_attach'].includes(mode)) await attachOriginal()
      if (mode === 'legacy_before_start' || mode === 'prepared_inventory') {
        const transferRequestId = randomUUID()
        expect(await client.operateTaskCoordination({ ...account, request: f.create({ operation: 'fence', transferRequestId,
          payloadDigest: 'd'.repeat(64) }, scope) })).toMatchObject({ ok: true, record: { status: 'closed' } })
        if (mode === 'prepared_inventory') {
          const inventory = await client.operateTaskCoordination({ ...account, request: f.create({ operation: 'observe',
            transferRequestId, inventoryId: null, cursor: null, pageSize: 50 }, scope) })
          if (!inventory.ok || inventory.record.status !== 'observed') throw Error('missing actual prepared inventory')
          expect(inventory.record.observation.items.some(item => item.kind === 'controller_job'
            && Object.is(item.commandId, rt.execution.execution_command_id) && item.jobId === rt.start.grant.command_id
            && item.state === 'queued' && item.disposition === 'not_started')).toBe(true)
          const controllerAccount = { authorityEnvironmentId: account.authorityEnvironmentId, accountIssuer: account.issuer,
            accountSubject: account.subject, hostProfileId: f.profile.profileId, accountBindingId: account.accountBindingHandle,
            accountBindingVersion: account.authorityBindingVersion }
          await expect(rt.controller.collaborationRootConsumption(rt.start, lifetime.signal, controllerAccount))
            .rejects.toThrow('task_coordination_closed')
        }
        await expect(client.collaborationAnalysis({ ...account, command: { action: 'root_feedback', operation: rt.start } }))
          .rejects.toThrow()
        expect(bodyCount).toBe(0)
        expect(rt.adapter.requests).toHaveLength(0)
        return
      }
      if (mode === 'replaced_before_batch') {
        rt.adapter.beforeResponse = () => {
          rt.adapter.beforeResponse = undefined
          rt.agent.ctx.tools.setExecutor(new NativeToolExecutor(rt.agent.ctx))
        }
        release.resolve(undefined)
        await expect(client.collaborationAnalysis({ ...account, command: { action: 'root_feedback', operation: rt.start } }))
          .rejects.toThrow()
        expect(bodyCount).toBe(0)
        const journal = await rt.controller.openCollaborationTaskCoordinationJournal()
        expect(journal.jobs(rt.execution.execution_command_id).map(job => job.state)).toEqual(['returned_not_durable'])
        return
      }
      if (mode === 'unsupported_pregrant') {
        await expect(client.collaborationAnalysis({ ...account, command: { action: 'root_feedback', operation: rt.start } }))
          .rejects.toThrow()
        const retained = await rt.controller.collaborationRootConsumption({ action: 'consumer_read', target: rt.start.target, selection: rt.start.selection, delivery_id: rt.start.delivery_id }, new AbortController().signal)
        expect(retained).toMatchObject({ record: { state: 'prepared' } })
        expect(bodyCount).toBe(0)
        expect(rt.adapter.requests).toHaveLength(0)
        return
      }
      if (mode === 'clock_expired') {
        rt.adapter.beforeResponse = () => { vi.spyOn(Date, 'now').mockReturnValue(Date.parse(rt.start.grant.expires_at)) }
        release.resolve(undefined)
      }
      if (mode === 'flush_denied') {
        const originalFlush = rt.ctx.sessions.flush.bind(rt.ctx.sessions)
        vi.spyOn(rt.ctx.sessions, 'flush').mockImplementation((...args) => denyFlush ? Promise.resolve(false) : originalFlush(...args))
        release.resolve(undefined)
      }
      const original = client.collaborationAnalysis({ ...account, command: { action: 'root_feedback', operation: rt.start } })
      let requestSettled = false
      const outcome = original.then((value) => { requestSettled = true; return { ok: true as const, value } },
        (error: unknown) => { requestSettled = true; return { ok: false as const, error } })
      if (mode === 'flush_denied') {
        await outcome
        await rt.agent.whenIdle()
        expect(bodyCount).toBe(1)
        const journal = await rt.controller.openCollaborationTaskCoordinationJournal()
        expect(journal.calls(rt.execution.execution_command_id).map(call => call.state)).toEqual(['returned_not_durable'])
        return
      }
      if (mode === 'clock_expired') {
        await outcome
        await rt.agent.whenIdle()
        expect(bodyCount).toBe(0)
        expect(rt.adapter.requests).toHaveLength(1)
        return
      }
      await Promise.race([entered.promise, outcome.then(() => { throw Error('actual consumer ended before wrapper') })])
      const view = rt.ctx.get('collaborationTaskExecutions')?.read(rt.agent.id, 1)
      expect(view?.commandId).toBe(rt.execution.execution_command_id)
      if (mode === 'durable_capture') {
        const captured = await rt.ctx.get('collaborationTaskExecutions')?.captureDurable?.(rt.execution.execution_command_id, rt.agent)
        expect(captured?.isCurrent()).toBe(true)
        expect(captured?.state).toMatchObject({
          pairs: [{ toolName: 'task_fixture_effect', resultSeq: null }], end: null,
        })
      }
      if (mode === 'ignored_abort') { release.resolve(undefined); await bodyEntered.promise }
      if (mode === 'late_attach') await attachOriginal()
      if (mode === 'account_revoke') {
        f.host.revokeOwner(f.ownerId)
        await cancelled.promise
      } else if (!allowed) {
        const transferRequestId = randomUUID()
        const result = await client.operateTaskCoordination({ ...account,
          request: f.create({ operation: 'fence', transferRequestId, payloadDigest: 'd'.repeat(64) }, scope) })
        expect(result).toMatchObject({ ok: true, record: { status: 'closed', fenceAck: { transferRequestId } } })
        await cancelled.promise
        const observed = await client.operateTaskCoordination({ ...account, request: f.create({ operation: 'observe', transferRequestId,
          inventoryId: null, cursor: null, pageSize: 50 }, scope) })
        expect(observed).toMatchObject({ ok: true, record: { status: 'observed', observation: {
          coverage: { native: mode === 'legacy_fence' || mode === 'late_attach' ? 'unknown' : 'complete', device: 'unsupported' }, quiescence: mode === 'legacy_fence' || mode === 'late_attach' ? 'unknown' : 'in_flight',
        } } })
        expect(JSON.stringify(observed)).not.toContain('isolated result')
        if (mode === 'late_attach') {
          if (!observed.ok || observed.record.status !== 'observed') throw Error('missing late attachment inventory')
          expect(observed.record.observation.items.some(item => item.kind === 'controller_job'
            && item.jobId === rt.start.grant.consumer_attempt_id && item.state === 'unknown'
            && item.disposition === 'effect_unknown')).toBe(true)
        }
        if (mode === 'ignored_abort') {
          expect(requestSettled).toBe(false)
          if (!observed.ok || observed.record.status !== 'observed') throw Error('missing actual body inventory')
          expect(observed.record.observation.items.some(item => item.kind === 'native_call'
            && item.state === 'body_entered' && item.disposition === 'running')).toBe(true)
        }
      }
      expect(bodyCount).toBe(mode === 'ignored_abort' ? 1 : 0)
      release.resolve(undefined)
      finishBody.resolve(undefined)
      await rt.agent.whenIdle()
      const result = await outcome
      if (captureFailure !== undefined) throw captureFailure
      expect(bodyCount).toBe(allowed || mode === 'ignored_abort' ? 1 : 0)
      if (mode === 'account_revoke') expect(result).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
      else expect(result.ok).toBe(true)
      expect(rt.ctx.get('collaborationTaskExecutions')?.read(rt.agent.id, 1)).toBeNull()
      if (mode === 'durable_capture') {
        expect(checkedCapture).toBe(true)
        expect(await rt.ctx.get('collaborationTaskExecutions')?.captureDurable?.(rt.execution.execution_command_id, rt.agent))
          .toBeNull()
      }
      expect(await rt.ctx.sessions.flush(rt.agent.session)).toBe(true)
      const stored = await rt.ctx.sessionPersistence.open(rt.agent.id, 'read')
      try {
        const { events } = await stored.read()
        expect(events.filter(event => event.type === 'tool/call')).toHaveLength(1)
        expect(events.filter(event => event.type === 'tool/result')).toHaveLength(1)
      } finally { await stored.close() }
      const originalIds = await rt.controller.collaborationRootExecution({ action: 'read', target: rt.target, selection: rt.selection },
        new AbortController().signal)
      expect(originalIds).toEqual(rt.execution)
    } finally { release.resolve(undefined); finishBody.resolve(undefined) }
  })
