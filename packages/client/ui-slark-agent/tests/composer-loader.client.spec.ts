import type { SlarkAccountInjected } from '../src/client/SlarkAccountLauncher.tsx'
// @vitest-environment jsdom
import { UiConversation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ChatTimelineRegistry } from '@deepseek-ai/dsh-client-ui-chat/src/client/timeline.ts'
import { collaborationDiscussionRequestId } from '@deepseek-ai/dsh-api-session-controller/src/collaboration-discussion.ts'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
/** REQ-20260930-0004: YAML-loaded source through the real editor, trigger controller and submit machine. */
import { Context } from '@deepseek-ai/cordis'
import { SidebarRightTabRegistry } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/tab-registry.ts'
import { createSidebarRightController } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/service.ts'
import { createSidebarRightStore } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/stores.ts'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { createScope, scopeOf, MutableSessionEventSource } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionFace, SessionRetainInfo } from '@deepseek-ai/dsh-api-session-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import * as Triggers from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { SessionInputShell } from '@deepseek-ai/dsh-client-ui-conversation/src/client/input/facade.ts'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { webcrypto, createHash } from 'node:crypto'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createElement, useSyncExternalStore } from 'react'
import { fireEvent, render, within } from '@testing-library/react'
import { NativeDuetButton } from '../src/client/NativeDuetButton.tsx'
import { DraftPersistence, type DraftPersistenceInjected } from '../src/client/DraftPersistence.tsx'
import type { DraftBridge } from '../src/client/draft-persistence.ts'
import { ProjectScopePanel } from '../src/client/ProjectScopeDock.tsx'
import { panelRuntime, dockRuntime, dockTranslate } from './fixture-state.client.ts'
import { CollaborationTimeline } from '../src/client/CollaborationTimeline.tsx'
import * as SlarkSource from '../src/client/index.ts'
import type { DesktopCollaborationSourceInput, CollaborationSubmissionResponse } from '../src/client/collaboration-source.ts'
import { createScopedCollaborationSource, scopedCollaborationClipboard } from '../src/client/collaboration-source.ts'
import type { CollaborationPendingResponse, DesktopClarificationReplyInput, CollaborationClarificationResponse } from '../src/client/collaboration-dialogue.ts'
import { createCollaborationReplyMatcher } from '../src/client/collaboration-dialogue.ts'
import type { DraftAttachmentId } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { CollaborationResultsModel } from '../src/client/collaboration-results.ts'
import { ProjectScopeModel } from '../src/client/project-scope.ts'
import type { CollaborationResultsInjected } from '../src/client/CollaborationResultsDock.tsx'
import type { ProjectScopeInjected } from '../src/client/ProjectScopeDock.tsx'
import type { ScopeLauncherInjected } from '../src/client/ProjectScopeDock.tsx'

const agent = { assignment_id: 'assignment-1', project_id: 'project-1', agent_id: 'agent-1',
  enterprise_id: 'enterprise-1', enterprise_name: 'Company', project_name: '项目空间',
  name: 'Guide', publication_version: 2 }

type InvokeInput = Parameters<NonNullable<NonNullable<Window['__DSH_DESKTOP_HOST__']>['invokeEnterpriseAgent']>>[0]

async function bench(collaboration = false, remoteAvailable = true, servicesAvailable = collaboration,
  executionAvailable = collaboration, navigationAvailable = true, pluginRemote = false, conversationDraft?: DraftBridge,
  accountIdentity?: NonNullable<Window['__DSH_DESKTOP_HOST__']>['accountIdentity'],
  native?: Window['__DSH_NATIVE_WORKBENCH__'], groupMode?: 'mapped' | 'unmapped' | 'no-dedicated') {
  vi.stubGlobal('crypto', webcrypto)
  const priorNative = Object.getOwnPropertyDescriptor(window, '__DSH_NATIVE_WORKBENCH__')
  onTestFinished(() => {
    if (priorNative) Object.defineProperty(window, '__DSH_NATIVE_WORKBENCH__', priorNative)
    else Reflect.deleteProperty(window, '__DSH_NATIVE_WORKBENCH__')
  })
  if (native) Reflect.set(window, '__DSH_NATIVE_WORKBENCH__', native)
  const directory = await mkdtemp(join(tmpdir(), 'req0004-composer-'))
  const ctx = new Context(), id = SessionId('session-1')
  const prompt = vi.fn<SessionFace['prompt']>(async () => ({ ok: true, value: { accepted: true } }))
  const scope = createScope(ctx, id), session = { sessionId: id, prompt }
  let binding = { sessionId: id, session, ctx: scope.ctx, eventSource: new MutableSessionEventSource() }
  const otherBindings = new Map<SessionId, typeof binding>()
  const releaseLocator = vi.fn()
  const materialize = (key: SessionId) => {
    if (key === id) return binding
    let other = otherBindings.get(key)
    if (!other) {
      other = { sessionId: key, session: { sessionId: key, prompt }, ctx: createScope(ctx, key).ctx,
        eventSource: new MutableSessionEventSource() }
      otherBindings.set(key, other)
    }
    return other
  }

  const sessionOf = vi.fn((c: Context) => c === scope.ctx ? session : undefined)
  const mounted: { composer?: SessionInputShell } = {}
  onTestFinished(async () => {
    mounted.composer?.dispose()
    await ctx.fiber.dispose()
    Reflect.deleteProperty(window, '__DSH_DESKTOP_HOST__')
    vi.unstubAllGlobals()
    await rm(directory, { recursive: true, force: true })
  })
  // Session RPC and Desktop transport peers are fixtures; client owners below load through YAML.
  const retained = createSnapshotStore<SessionRetainInfo>({
    referenceCount: 1, retainedBy: { mainView: 1 }, retainedFacets: { conversation: 1 },
  })
  ctx.provide('sessions', {
    retainInfo: () => retained,
    retain: (key: SessionId) => {
      const owned = materialize(key)
      return { sessionId: key, binding: owned, release: releaseLocator }
    },
    discussionRequestId: collaborationDiscussionRequestId,
    scope: (key: SessionId) => key === id && scope.fiber.uid !== null ? scope.ctx : undefined,
    scopeOf: (c: Context) => scopeOf(c),
    sessionOf,
    binding: (key: SessionId) => key === id ? binding : otherBindings.get(key),
  } as never)
  const sidebarTabs = new SidebarRightTabRegistry(ctx)
  sidebarTabs.register({ id: 'fixture/guide', kind: 'guide', title: () => 'Guide' })
  const { controller: sidebar, adopt, show: showSidebar, measure } = createSidebarRightController(sidebarTabs, () => {}, {
    autoFullscreen: () => false,
    openWithFocus: (_sessionId, open) => { open() },
    closeWithFocus: (_sessionId, _paneId, close) => { close() },
  })
  const sidebarStore = createSidebarRightStore(() => ({ kind: 'guide', title: 'Guide' })).create()
  const releaseSidebar = adopt(id, sidebarStore)
  showSidebar(id)
  measure(id, () => true)
  ctx.provide('sidebarRightTabs', sidebarTabs)
  ctx.provide('sidebarRight', sidebar)
  ctx.effect(() => () => { releaseSidebar(); sidebar.tabDomain.dispose() })
  new UiConversation(ctx, ctx.sessions)
  const chatTimeline = new ChatTimelineRegistry()
  ctx.provide('chatTimeline', chatTimeline)
  ctx.effect(() => () => { chatTimeline.dispose() })
  ctx.provide('conversation', { input: { for: () => {
    if (!mounted.composer) throw Error('composer not mounted')
    return mounted.composer
  } } } as never)
  const invoke = vi.fn(async (_input: InvokeInput) => ({ ok: true as const,
    value: { invocation_id: 'invocation-1', state: 'accepted' } }))
  const workspaceId = '38c7c5cb-38fc-466f-9d92-89cc49f84051'
  const workspace = { id: workspaceId, archived: false, ready: true, dedicated: false,
    siblings: [] as SessionId[], subscribers: 0, onSubscribe: () => {} }
  const workspaceListeners = new Set<() => void>()
  const connectionListeners = new Set<() => void>()
  ctx.provide('workspaces', { list: {
    getSnapshot: () => ({ phase: workspace.ready ? 'ready' : 'loading', state: 'idle', error: null,
      archivedSessionIds: workspace.archived ? [id] : [],
      ...(groupMode === 'no-dedicated' ? {} : {
        dedicatedCollaborationSessionIds: workspace.dedicated ? [id] : [] }),
      items: [{ workspaceId: workspace.id, sessionIds: [id, ...workspace.siblings] }] }),
    subscribe: (listener: () => void) => {
      workspaceListeners.add(listener)
      workspace.subscribers++; workspace.onSubscribe()
      return () => { workspace.subscribers--; workspaceListeners.delete(listener) }
    },
  } } as never)
  const originals: { source: { workspace_id: string; session_id: string; source_message_id: string; source_revision: string }
    snapshot_digest: string
    original_message: string }[] = []
  const sourceReads = vi.fn<typeof ctx.remote.session.collaborationSources>(async input => ({ ok: true,
    value: { items: originals.filter(item => item.source.session_id === input.sessionId
      && (input.snapshotDigest === undefined || item.snapshot_digest === input.snapshotDigest))
      .map(item => ({ ...item, ...(input.includeTimeline ? { timeline_position: null } : {}) })) } }))
  const openSession = vi.fn((key: SessionId): void => { materialize(key) })
  if (servicesAvailable) {
    const namespace = { collaborationSources: sourceReads }
    if (remoteAvailable) {
      if (pluginRemote) {
        await ctx.plugin({ name: 'composer-test-remote-owner', apply(owner: Context) {
          owner.provide('remote', { session: namespace } as never)
          owner.provide('remote.session', namespace as never)
        } })
      } else {
        ctx.provide('remote', { session: namespace } as never)
        ctx.provide('remote.session', namespace as never)
      }
    }
    ctx.provide('connection', { generation: { getSnapshot: () => 1, subscribe: (listener: () => void) => {
      connectionListeners.add(listener); return () => { connectionListeners.delete(listener) }
    } } } as never)
    if (navigationAvailable) ctx.provide('uiWorkspace', { openSession } as never)
  }
  const submit = vi.fn(async (input: DesktopCollaborationSourceInput): Promise<CollaborationSubmissionResponse> => {
    originals.push({ source: { workspace_id: input.workspace_id, session_id: input.session_id,
      source_message_id: input.source_message_id, source_revision: input.source_revision }, snapshot_digest: 'a'.repeat(64),
    original_message: input.original_message })
    return { ok: true as const,
      value: { source: { workspace_id: input.workspace_id, session_id: input.session_id,
        source_message_id: input.source_message_id, source_revision: input.source_revision },
      submission_state: 'accepted', invocation_id: 'invocation-v2' } }
  })
  const pending = vi.fn(async (input: { source: typeof originals[number]['source'] }): Promise<CollaborationPendingResponse> =>
    ({ ok: true, value: { source: input.source, plan: null, pending_items: [], frozen_task_count: 0 } }))
  const clarify = vi.fn(async (input: DesktopClarificationReplyInput): Promise<CollaborationClarificationResponse> =>
    ({ ok: true, value: { source: { ...input.source, source_revision: '1' }, submission_state: 'accepted', invocation_id: 'clarified-v2' } }))
  const deliveries = vi.fn(async (input: { source: typeof originals[number]['source'] }) => ({ ok: true, value: { deliveries: [{
    delivery_id: 'delivery-v2', invocation_id: 'invocation-v2', delivery_state: 'pending', delivery_state_version: '1',
    source_locator: input.source, source_snapshot_digest: 'a'.repeat(64), execution_state: 'succeeded', invocation_state_version: '2',
    target_display_snapshot: { agent_name: agent.name, project_name: agent.project_name }, answer: 'fixture reply' }] } }))
  let scopeVersion = '1', selectedProjects = [agent.project_id]
  const scopeDirectory = vi.fn<NonNullable<NonNullable<Window['__DSH_DESKTOP_HOST__']>['collaborationWorkspace']>>(async (input) => {
    if (input.operation.kind === 'apply') {
      scopeVersion = String(Number(scopeVersion) + 1); selectedProjects = [...input.operation.selected_project_ids]
    }
    if (input.operation.kind === 'get' || input.operation.kind === 'apply') return { ok: true,
      value: { workspace_id: input.workspace_id, version: scopeVersion, selected_project_ids: selectedProjects } }
    if (input.operation.kind === 'projects') return { ok: true,
      value: { items: [{ project_id: agent.project_id, project_name: agent.project_name }], next_cursor: null } }
    return { ok: true, value: {
      items: [{ project_id: agent.project_id, agent_id: agent.agent_id, agent_name: agent.name,
        project_name: agent.project_name, available: true, capability_snapshot: 'a'.repeat(64), reason_code: 'ready' },
      { project_id: 'stopped-project', agent_id: 'stopped-agent', agent_name: 'Guide', project_name: 'Stopped',
        available: false, capability_snapshot: 'b'.repeat(64), reason_code: 'agent_stopped' }],
      next_cursor: null, scope_version: scopeVersion,
    } }
  })
  Reflect.set(window, '__DSH_DESKTOP_HOST__', {
    conversationDraft, ...(accountIdentity ? { accountIdentity } : {}),
    collaborationScopeAvailable: collaboration, collaborationExecutionAvailable: executionAvailable,
    collaborationWorkspace: scopeDirectory, collaborationSubmit: submit,
    collaborationDeliveries: deliveries, collaborationPending: pending, collaborationClarify: clarify,
    ...(groupMode ? { collaborationGroupPreparation: async () => ({ state: 'missing' as const }),
      collaborationGroupMessages: async () => ({ state: 'missing' as const }) } : {}),
    ...(groupMode === 'mapped' ? { collaborationConversations: async () => ({ ok: true as const,
      value: { items: [{ workspace_id: workspaceId, session_id: id, first_source_at: '1', last_activity_at: '1',
        source_count: 1, pending_count: 0, planning_count: 0, running_count: 0, issue_count: 0,
        first_pending_digest: null, pinned: false, archived: false }], global_pending_count: 0 } }) } : {}),
    enterpriseAgents: async () => ({ ok: true, invocationAvailable: true, items: [agent] }),
    invokeEnterpriseAgent: invoke,
  })
  const plugins = {
    locale: { apply(c: Context) {
      const locale = new LocaleRuntime(c)
      locale.setLocale('zh')
      c.provide('locale', locale)
    } },
    slots: SlotRegistry,
    anchor: { inject: ['slots'], apply(c: Context) {
      c.slots.register({ name: 'root', children: {
        'settings.launcher': { kind: 'single', scope: 'root' },
        'conversation.input.right': { kind: 'list', scope: 'session' },
        'conversation.input.overlay': { kind: 'list', scope: 'session' },
        'conversation.input.dock': { kind: 'list', scope: 'session' },
        'conversation.input.toolbar': { kind: 'list', scope: 'session' },
        'conversation.trajectory.external': { kind: 'list', scope: 'session' },
        'conversation.chat.timeline': { kind: 'single', scope: 'session' },
        'sidebar.right.pane.tab': { kind: 'keyed', scope: 'session' },
        'sidebar.right.pane.tab.title': { kind: 'keyed', scope: 'session' },
      } } as never, () => null)
    } },
    triggers: Triggers, source: SlarkSource,
  }
  const yaml = join(directory, 'cordis.yml')
  await writeFile(yaml, JSON.stringify(Object.keys(plugins).map(key => ({ id: key, name: `composer-test:${key}` }))))
  ctx.baseUrl = pathToFileURL(directory).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const internal = ctx.loader.internal
  if (!internal) throw Error('expected native Loader')
  const fixtureImport = async (specifier: string) => {
    const plugin = plugins[specifier.slice('composer-test:'.length) as keyof typeof plugins]
    if (!plugin) throw Error('unexpected plugin')
    return typeof plugin === 'function' ? { default: plugin } : plugin
  }
  ctx.loader.internal = new Proxy(internal, {
    get(target, key) {
      if (key === 'import') return fixtureImport
      const value: unknown = Reflect.get(target, key, target)
      const bound: unknown = typeof value === 'function' ? value.bind(target) : value
      return bound
    },
  })
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(yaml).href } })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) await entry.fiber?.await()
  const controller = ctx.inputTriggers.sessionOf(scope.ctx)
  const sink = vi.fn(async () => ({ kind: 'success' as const }))
  const composer = new SessionInputShell({ actx: scope.ctx, inputTriggers: () => controller, defaultSink: sink,
    commandAttachments: { serialize: async () => [], release: () => {}, unsupportedNotice: () => 'unsupported' } })
  mounted.composer = composer
  scope.ctx.on('slash/input-insert-reference', request =>
    composer.insertReference(request.reference, request.span) ? true : undefined)
  const pick = async (prefix: string, suffix: string) => {
    composer.setDraft(`${prefix}@Gui`)
    await vi.waitFor(() => {
      const rows = controller.menu.getSnapshot().groups.find(group => group.source === 'slark-agent')?.items
      expect(rows?.[0]?.label).toBe('Guide · 项目空间')
    })
    controller.pick('slark-agent', 0)
    expect(composer.snapshot.occurrences).toHaveLength(1)
    // Detect coordinates count the chip as one character; clipboard coordinates retain its full display text.
    const end = prefix.length + 2
    if (suffix) expect(composer.insertText(suffix, { start: end, end, draftRev: composer.snapshot.draftRev })).toBe(true)
  }
  return { rebind: async (keepPrevious = false) => {
    const previous = binding
    if (!keepPrevious) await previous.ctx.fiber.dispose()
    binding = { ...binding, ctx: createScope(ctx, id).ctx, eventSource: new MutableSessionEventSource() }
    return () => previous.ctx.fiber.dispose()
  }, releaseLocator, chatTimeline, ctx, composer, controller, invoke, sink, pick, submit, prompt, sessionOf,
  scopeDirectory, workspace, sourceReads, showSidebar,
  workspaceChanged: () => { workspaceListeners.forEach((listener) => { listener() }) },
  connectionChanged: () => { connectionListeners.forEach((listener) => { listener() }) },
  deliveries, pending, clarify, originals, openSession, closeSession: () => scope.fiber.dispose() }
}

it('restores the first @ query when the YAML-loaded workspace feed becomes ready', async () => {
  const f = await bench(true)
  f.workspace.ready = false; f.workspaceChanged()
  f.composer.setDraft('@Gui')
  await vi.waitFor(() => { expect(f.controller.menu.getSnapshot().open).toBe(false) })
  const draft = f.composer.snapshot.draft
  f.workspace.ready = true; f.workspaceChanged()
  await vi.waitFor(() => { expect(f.controller.menu.getSnapshot().groups.find(group => group.source === 'slark-agent')?.items[0]?.label).toBe('Guide · 项目空间') })
  expect(f.composer.snapshot.draft).toBe(draft)
  expect(f.submit).not.toHaveBeenCalled()
})

it('rechecks a retained @ query after Connection recovery without reviving an explicit dismissal', async () => {
  const f = await bench(true)
  f.scopeDirectory.mockResolvedValueOnce({ ok: false, errorCode: 'unavailable', refreshRequired: false })
  f.composer.setDraft('@Gui')
  await vi.waitFor(() => { expect(f.controller.menu.getSnapshot().open).toBe(false) })
  f.connectionChanged()
  await vi.waitFor(() => { expect(f.controller.menu.getSnapshot().groups[0]?.items[0]?.label).toBe('Guide · 项目空间') })
  f.controller.dismiss()
  const reads = f.scopeDirectory.mock.calls.length
  f.connectionChanged()
  expect(f.controller.menu.getSnapshot().open).toBe(false)
  expect(f.scopeDirectory).toHaveBeenCalledTimes(reads)
})

type PickedScopedReference = {
  submission_mode?: 'planning'
  kind: 'collaboration-v2'
  workspace_id: string
  session_id: string
  source_id: string
  original_source_id?: string
  project_id: string
  project_name: string
  agent_id: string
  agent_name: string
  capability_snapshot: string
}

async function appendScoped(f: Awaited<ReturnType<typeof bench>>, index: number,
  patch: Record<string, unknown> = {}, source = 'slark-agent') {
  const original = f.composer.snapshot
  const ref = { ...JSON.parse(original.occurrences[0]!.ref) as PickedScopedReference,
    source_id: `50000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
    project_id: `project-${index}`, project_name: `空间${index}`,
    agent_id: `reviewer-${index}`, agent_name: `Reviewer${index}`, ...patch }
  const end = original.draft.length - original.occurrences.reduce((sum, o) => sum + o.length - 1, 0)
  const name = `${ref.agent_name} · ${ref.project_name}`
  expect(f.composer.insertReference({ source, ref: JSON.stringify(ref), label: name, clipboardText: '@' + name },
    { start: end, end, draftRev: original.draftRev })).toBe(true)
  const latest = f.composer.snapshot
  const next = latest.draft.length - latest.occurrences.reduce((sum, o) => sum + o.length - 1, 0)
  expect(f.composer.insertText('测试接口；', { start: next, end: next, draftRev: latest.draftRev })).toBe(true)
}

it('YAML-loaded result registration receives the real composer admission event and reads its original coordinates', async () => {
  const f = await bench(true)
  expect(f.ctx.slots.entries('conversation.input.dock').some(entry => entry.options.id === 'slark-agent-tasks')).toBe(false)
  const entry = f.ctx.slots.entries('slark.collaboration.history')[0]
  expect(entry).toBeDefined()
  const bindings: unknown = Reflect.apply(entry!.inject!, undefined, ['session-1'])
  if (!bindings || typeof bindings !== 'object' || !('hooks' in bindings) ||
    !bindings.hooks || typeof bindings.hooks !== 'object' || !('slarkResults' in bindings.hooks) ||
    !(bindings.hooks.slarkResults instanceof CollaborationResultsModel)) throw Error('expected registered results model')
  const model = bindings.hooks.slarkResults, remove = model.subscribe(() => {})
  try {
    await vi.waitFor(() => { expect(f.sourceReads).toHaveBeenCalledTimes(1) })
    await f.pick('', '请检查登录问题')
    f.composer.submit()
    await vi.waitFor(() => { expect(model.getSnapshot().groups[0]?.replies[0]?.answer).toBe('fixture reply') })
    expect(f.deliveries.mock.calls[0]?.[0].source.source_message_id).toBe(f.submit.mock.calls[0]?.[0].source_message_id)
    expect(f.submit.mock.contexts[0]).toBe(window.__DSH_DESKTOP_HOST__)
    expect(f.sink).not.toHaveBeenCalled(); expect(f.invoke).not.toHaveBeenCalled()
  } finally { remove() }
})

it('sends an explicit scoped Agent from the real composer without opening the collaboration panel', async () => {
  const { composer, pick, submit, scopeDirectory, invoke, sink } = await bench(true)
  await pick(' \n', '请检查登录问题')
  const snapshot = composer.snapshot, occurrence = snapshot.occurrences[0]!
  const ref = JSON.parse(occurrence.ref) as { source_id: string }
  composer.submit(); composer.submit()
  await vi.waitFor(() => { expect(composer.snapshot.draft).toBe('') })
  expect(submit).toHaveBeenCalledTimes(1)
  expect(submit).toHaveBeenCalledWith({ workspace_id: '38c7c5cb-38fc-466f-9d92-89cc49f84051', session_id: 'session-1',
    source_message_id: ref.source_id, source_revision: '1', original_message: snapshot.draft,
    active_mentions: [{ mention_id: ref.source_id,
      source_span: { source_message_id: ref.source_id, source_revision: '1', start: occurrence.offset, end: occurrence.offset + occurrence.length },
      display_snapshot: { agent_name: 'Guide', project_name: '项目空间' },
      binding: { kind: 'resolved', target: { project_id: agent.project_id, agent_id: agent.agent_id }, capability_snapshot: 'a'.repeat(64) } }] })
  expect(scopeDirectory).toHaveBeenCalledWith({ workspace_id: '38c7c5cb-38fc-466f-9d92-89cc49f84051', session_id: 'session-1',
    operation: { kind: 'agents', query: { limit: 20, query: 'Gui' } } })
  expect(invoke).not.toHaveBeenCalled(); expect(sink).not.toHaveBeenCalled()
})

it('routes a frozen discussion from the YAML-loaded composer as one exact ordinary prompt', async () => {
  const f = await bench(true)
  await f.pick('\n  只讨论 ', '\n先不要执行或分配。')
  const original = f.composer.snapshot.draft
  f.submit.mockImplementation(async input => ({ ok: true, value: { source: {
    workspace_id: input.workspace_id, session_id: input.session_id,
    source_message_id: input.source_message_id, source_revision: input.source_revision,
  }, submission_state: 'discussion' } }))
  f.composer.submit(); f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.snapshot.draft).toBe('') })
  expect(f.submit).toHaveBeenCalledOnce(); expect(f.prompt).toHaveBeenCalledOnce()
  expect(f.prompt).toHaveBeenCalledWith([{ type: 'text', text: original }], 'queue', expect.any(AbortSignal),
    collaborationDiscussionRequestId(f.submit.mock.calls[0]![0]))
  expect(JSON.stringify(f.prompt.mock.calls[0]!.slice(0, 2))).toMatchInlineSnapshot('"[[{"type":"text","text":"\\n  只讨论 @Guide · 项目空间 \\n先不要执行或分配。"}],"queue"]"')
  expect(f.invoke).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('retains an uncertain ordinary discussion and retries its same Source and prompt identity', async () => {
  const f = await bench(true)
  await f.pick('', '只讨论，不执行。')
  const original = f.composer.snapshot.draft
  f.submit.mockImplementation(async input => ({ ok: true, value: { source: {
    workspace_id: input.workspace_id, session_id: input.session_id,
    source_message_id: input.source_message_id, source_revision: input.source_revision,
  }, submission_state: 'discussion' } }))
  f.prompt.mockRejectedValueOnce(Error('lost normal prompt reply'))
  f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe(original)
  f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.snapshot.draft).toBe('') })
  expect(f.submit.mock.calls[1]![0]).toEqual(f.submit.mock.calls[0]![0])
  expect(f.prompt.mock.calls[1]?.[3]).toBe(f.prompt.mock.calls[0]?.[3])
  expect(f.invoke).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it.each(['invocation', 'session', 'unconfirmed'] as const)('never routes a malformed discussion (%s) to normal chat', async (mode) => {
  const f = await bench(true)
  await f.pick('', '只讨论，不执行。')
  const original = f.composer.snapshot.draft
  f.submit.mockImplementation(async input => ({ ok: true, value: { source: {
    workspace_id: input.workspace_id, session_id: mode === 'session' ? 'other' : input.session_id,
    source_message_id: input.source_message_id, source_revision: input.source_revision,
  }, submission_state: mode === 'unconfirmed' ? 'unconfirmed' as 'discussion' : 'discussion',
  ...(mode === 'invocation' ? { invocation_id: 'foreign' } : {}) } }))
  f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe(original)
  expect(f.prompt).not.toHaveBeenCalled(); expect(f.invoke).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it.each(['missing-session', 'refused', 'changed-workspace'] as const)('retains a frozen discussion when normal chat is %s', async (mode) => {
  const f = await bench(true)
  await f.pick('', '只讨论。')
  const original = f.composer.snapshot.draft
  f.submit.mockImplementation(async (input) => {
    if (mode === 'missing-session') f.sessionOf.mockReturnValue(undefined)
    return { ok: true, value: { source: { workspace_id: input.workspace_id, session_id: input.session_id,
      source_message_id: input.source_message_id, source_revision: input.source_revision }, submission_state: 'discussion' } }
  })
  f.prompt.mockImplementationOnce(async () => {
    if (mode === 'refused') return { ok: false, error: new RemoteError('session/agent-busy', 'unavailable', { reason: 'fixture' }) }
    f.workspace.id = '50000000-0000-4000-8000-000000000099'
    return { ok: true, value: { accepted: true } }
  })
  f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe(original)
  expect(f.prompt).toHaveBeenCalledTimes(mode === 'missing-session' ? 0 : 1)
  expect(f.invoke).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('aborts the confirmed discussion prompt without consuming its original draft', async () => {
  const f = await bench(true), controller = new AbortController()
  await f.pick('', '只讨论。')
  const outcome = await f.controller.adjudicate(f.composer.snapshot.draft.trim(), controller.signal, { attachments: 0 })
  const scoped = f.ctx.sessions.scope(SessionId('session-1'))
  if (!scoped || !outcome || typeof outcome !== 'object' || !('claim' in outcome)) throw Error('missing scoped claim')
  f.submit.mockImplementation(async input => ({ ok: true, value: { source: { workspace_id: input.workspace_id,
    session_id: input.session_id, source_message_id: input.source_message_id, source_revision: input.source_revision }, submission_state: 'discussion' } }))
  f.prompt.mockImplementationOnce(async () => { controller.abort(); return { ok: true, value: { accepted: true } } })
  await expect(outcome.claim.submit('', scoped, [])).rejects.toThrow()
  expect(f.composer.snapshot.draft).not.toBe('')
  expect(f.prompt).toHaveBeenCalledOnce(); expect(f.sink).not.toHaveBeenCalled(); expect(f.invoke).not.toHaveBeenCalled()
})

it('submits two explicit scoped Agent chips as one original Source without ordinary chat or duplicate sends', async () => {
  const f = await bench(true)
  await f.pick('', '检查代码；')
  const first = f.composer.snapshot.occurrences[0]!
  const firstRef = JSON.parse(first.ref) as { source_id: string }
  await appendScoped(f, 2)
  const original = f.composer.snapshot
  expect(original.occurrences).toHaveLength(2)
  f.composer.submit(); f.composer.submit()
  await vi.waitFor(() => { expect(f.submit).toHaveBeenCalledTimes(1) })
  await vi.waitFor(() => { expect(f.composer.snapshot.draft).toBe('') })
  const input = f.submit.mock.calls[0]![0]
  expect(input.original_message).toBe(original.draft)
  expect(input.source_message_id).toBe(firstRef.source_id)
  expect(input.active_mentions).toEqual(original.occurrences.map((occurrence) => {
    const r = JSON.parse(occurrence.ref) as PickedScopedReference
    return { mention_id: r.source_id,
      source_span: { source_message_id: firstRef.source_id, source_revision: '1', start: occurrence.offset, end: occurrence.offset + occurrence.length },
      display_snapshot: { agent_name: r.agent_name, project_name: r.project_name },
      binding: { kind: 'resolved', target: { project_id: r.project_id, agent_id: r.agent_id }, capability_snapshot: r.capability_snapshot } }
  }))
  expect(f.invoke).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it.each([10, 11])('bounds a scoped message to ten explicit chips (count %i)', async (count) => {
  const f = await bench(true)
  await f.pick('', '检查代码；')
  for (let index = 2; index <= count; index++) await appendScoped(f, index)
  const original = f.composer.snapshot.draft
  f.composer.submit()
  if (count === 10) {
    await vi.waitFor(() => { expect(f.submit).toHaveBeenCalledTimes(1) })
    expect(f.submit.mock.calls[0]![0].active_mentions).toHaveLength(10)
  } else {
    await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
    expect(f.submit).not.toHaveBeenCalled()
    expect(f.composer.snapshot.draft).toBe(original)
  }
  expect(f.invoke).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it.each(['duplicate', 'other-workspace', 'other-session', 'other-source', 'mixed', 'submission-mode'])('refuses a second invalid scoped chip (%s) without local fallback', async (mode) => {
  const f = await bench(true)
  await f.pick('', '检查代码；')
  const r = JSON.parse(f.composer.snapshot.occurrences[0]!.ref) as PickedScopedReference
  await appendScoped(f, 2, mode === 'duplicate' ? { source_id: r.source_id }
    : mode === 'other-workspace' ? { workspace_id: '50000000-0000-4000-8000-000000000009' }
      : mode === 'other-session' ? { session_id: 'other-session' }
        : mode === 'other-source' ? { original_source_id: '50000000-0000-4000-8000-000000000009' } : mode === 'submission-mode' ? { submission_mode: 'planning' } : {}, mode === 'mixed' ? 'local-ref' : 'slark-agent')
  const original = f.composer.snapshot.draft
  f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe(original)
  expect(f.submit).not.toHaveBeenCalled(); expect(f.invoke).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('retains both explicit chips and the same complete Source after an unknown multi-target response', async () => {
  const f = await bench(true)
  await f.pick('', '检查代码；')
  await appendScoped(f, 2)
  const original = f.composer.snapshot.draft
  f.submit.mockResolvedValue({ ok: false, errorCode: 'collaboration_submission_unavailable', reconciliationRequired: true })
  f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe(original)
  expect(f.composer.snapshot.occurrences).toHaveLength(2)
  f.composer.submit()
  await vi.waitFor(() => { expect(f.submit).toHaveBeenCalledTimes(2) })
  expect(f.submit.mock.calls[1]![0]).toEqual(f.submit.mock.calls[0]![0])
  expect(f.invoke).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('keeps the original Source after removing its first chip from an uncertain multi-target draft', async () => {
  const f = await bench(true)
  await f.pick('', '检查代码；')
  const first = f.composer.snapshot
  const end = first.draft.length - first.occurrences[0]!.length + 1
  const { source_id: _source, original_source_id: _original, ...candidate } = JSON.parse(first.occurrences[0]!.ref) as PickedScopedReference
  const second = createScopedCollaborationSource(f.ctx, key => key).onPick({
    candidate: { name: 'Guide', label: 'Guide · 项目空间', value: JSON.stringify(candidate) },
    session: { sessionId: 'session-1' as SessionId }, position: 'inline', via: 'menu', action: 'pick',
    span: { start: end, end, draftRev: first.draftRev },
  })
  if (!second || typeof second !== 'object' || !('insert' in second)) throw Error('second scoped pick unavailable')
  expect(f.composer.insertReference(second.insert, { start: end, end, draftRev: first.draftRev })).toBe(true)
  expect(f.composer.snapshot.occurrences).toHaveLength(2)
  f.submit.mockResolvedValue({ ok: false, errorCode: 'collaboration_submission_unavailable', reconciliationRequired: true })
  f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  const originalId = f.submit.mock.calls[0]![0].source_message_id
  expect(f.composer.insertText('', { start: 0, end: 1, draftRev: f.composer.snapshot.draftRev })).toBe(true)
  expect(f.composer.snapshot.occurrences).toHaveLength(1)
  f.composer.submit()
  await vi.waitFor(() => { expect(f.submit).toHaveBeenCalledTimes(2) })
  expect(f.submit.mock.calls[1]![0].source_message_id).toBe(originalId)
  expect(f.invoke).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('retains an unknown submission and uses the same Source on a deliberate retry or edit', async () => {
  const { composer, pick, submit, invoke, sink } = await bench(true)
  await pick('', '请检查登录问题')
  const original = composer.snapshot.draft
  submit.mockResolvedValue({ ok: false, errorCode: 'collaboration_submission_unavailable', reconciliationRequired: true })
  composer.submit()
  await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.level).toBe('error') })
  expect(composer.snapshot.draft).toBe(original)
  expect(submit).toHaveBeenCalledTimes(1)
  composer.submit()
  await vi.waitFor(() => { expect(submit).toHaveBeenCalledTimes(2) })
  await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.seq).toBe(2) })
  expect(submit.mock.calls[1]?.[0]).toEqual(submit.mock.calls[0]?.[0])
  const end = composer.snapshot.draft.length - composer.snapshot.occurrences[0]!.length + 1
  expect(composer.insertText('，补充检查', { start: end, end, draftRev: composer.snapshot.draftRev })).toBe(true)
  composer.submit()
  await vi.waitFor(() => { expect(submit).toHaveBeenCalledTimes(3) })
  expect(submit.mock.calls[2]?.[0].source_message_id).toBe(submit.mock.calls[0]?.[0].source_message_id)
  expect(submit.mock.calls[2]?.[0].source_revision).toBe('1')
  expect(invoke).not.toHaveBeenCalled(); expect(sink).not.toHaveBeenCalled()
})

it.each(['workspace', 'archive', 'bridge'] as const)('refuses a picked chip after %s changes', async (change) => {
  const { composer, pick, submit, workspace, invoke, sink } = await bench(true)
  await pick('', '请检查登录问题')
  const original = composer.snapshot.draft
  if (change === 'workspace') workspace.id = '48c7c5cb-38fc-466f-9d92-89cc49f84051'
  else if (change === 'archive') workspace.archived = true
  else Reflect.set(window, '__DSH_DESKTOP_HOST__', { collaborationScopeAvailable: true, collaborationExecutionAvailable: false })
  composer.submit()
  await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.level).toBe('error') })
  expect(composer.snapshot.draft).toBe(original)
  expect(submit).not.toHaveBeenCalled(); expect(invoke).not.toHaveBeenCalled(); expect(sink).not.toHaveBeenCalled()
})

it.each(['collaborationScopeAvailable', 'collaborationExecutionAvailable'] as const)('refuses a picked chip when the same Host disables %s', async (capability) => {
  const { composer, pick, submit, invoke, sink } = await bench(true)
  await pick('', '请检查登录问题')
  const original = composer.snapshot.draft, host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('Desktop bridge missing')
  Reflect.set(host, capability, false)
  composer.submit()
  await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.level).toBe('error') })
  expect(composer.snapshot.draft).toBe(original)
  expect(submit).not.toHaveBeenCalled(); expect(invoke).not.toHaveBeenCalled(); expect(sink).not.toHaveBeenCalled()
})

it('does not consume the original draft for a late acceptance after workspace ownership changes', async () => {
  const { composer, pick, submit, workspace, sink } = await bench(true)
  await pick('', '请检查登录问题')
  const original = composer.snapshot.draft
  let finish: (value: CollaborationSubmissionResponse) => void = () => { throw Error('not started') }
  submit.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
  composer.submit()
  await vi.waitFor(() => { expect(submit).toHaveBeenCalledTimes(1) })
  const input = submit.mock.calls[0]![0]
  workspace.archived = true
  finish({ ok: true, value: { source: { workspace_id: input.workspace_id, session_id: input.session_id,
    source_message_id: input.source_message_id, source_revision: input.source_revision }, submission_state: 'accepted' } })
  await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.level).toBe('error') })
  expect(composer.snapshot.draft).toBe(original); expect(sink).not.toHaveBeenCalled()
})

it('transport loss and a substituted accepted Source preserve the draft without falling through', async () => {
  const { composer, pick, submit, invoke, sink } = await bench(true)
  await pick('', '请检查登录问题')
  const original = composer.snapshot.draft
  submit.mockRejectedValueOnce(Error('private transport detail'))
  composer.submit()
  await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.level).toBe('error') })
  expect(composer.notices.getSnapshot()?.text).not.toContain('private transport detail')
  expect(composer.snapshot.draft).toBe(original)
  submit.mockImplementation(async input => ({ ok: true, value: { source: { workspace_id: input.workspace_id,
    session_id: 'other-session', source_message_id: input.source_message_id, source_revision: input.source_revision }, submission_state: 'accepted' } }))
  composer.submit()
  await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.seq).toBe(2) })
  expect(composer.snapshot.draft).toBe(original); expect(invoke).not.toHaveBeenCalled(); expect(sink).not.toHaveBeenCalled()
})

it.each(['submission_state', 'source_revision'] as const)('rejects a runtime reply with substituted %s', async (field) => {
  const { composer, pick, submit, invoke, sink } = await bench(true)
  await pick('', '请检查登录问题')
  const original = composer.snapshot.draft
  submit.mockImplementation(async (input) => {
    const value = { source: { workspace_id: input.workspace_id, session_id: input.session_id,
      source_message_id: input.source_message_id, source_revision: input.source_revision }, submission_state: 'accepted' as const }
    if (field === 'source_revision') Reflect.set(value.source, field, '2')
    else Reflect.set(value, field, 'pending')
    return { ok: true, value }
  })
  composer.submit()
  await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.level).toBe('error') })
  expect(composer.snapshot.draft).toBe(original)
  expect(invoke).not.toHaveBeenCalled(); expect(sink).not.toHaveBeenCalled()
})

it.each([
  { prefix: '请 ', suffix: '检查登录问题' },
  { prefix: '🧭 请\n', suffix: '检查登录问题' },
  { prefix: '', suffix: '检查登录问题' },
  { prefix: '  \n 请 ', suffix: '检查登录问题  ' },
  { prefix: '请检查登录问题 ', suffix: '' },
])('sends one explicit Agent from natural language %j', async ({ prefix, suffix }) => {
  const { composer, invoke, sink, pick } = await bench()
  await pick(prefix, suffix)
  expect(composer.snapshot.occurrences[0]).toMatchObject({ label: 'Guide · 项目空间', offset: prefix.length })
  const ref = JSON.parse(composer.snapshot.occurrences[0]!.ref) as { logical_key: string }
  composer.submit()
  composer.submit()
  await vi.waitFor(() => { expect(composer.snapshot.draft).toBe('') })
  expect(invoke).toHaveBeenCalledTimes(1)
  const question = `${prefix} ${suffix}`.trim()
  const key = createHash('sha256').update(JSON.stringify([2, ref.logical_key, question])).digest('hex')
  expect(invoke).toHaveBeenCalledWith({ session_id: 'session-1', logical_key: key,
    assignment_id: agent.assignment_id, project_id: agent.project_id, agent_id: agent.agent_id,
    publication_version: 2, question })
  expect(sink).not.toHaveBeenCalled()
})

it('refuses a new reference when Web Crypto is missing without falling through', async () => {
  const { composer, invoke, sink, pick } = await bench()
  await pick('请 ', '检查')
  vi.stubGlobal('crypto', {})
  composer.submit()
  await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.level).toBe('error') })
  expect(composer.snapshot.occurrences).toHaveLength(1)
  expect(invoke).not.toHaveBeenCalled()
  expect(sink).not.toHaveBeenCalled()
})

it('refuses a changed draft after asynchronous adjudication', async () => {
  const { composer, invoke, sink, pick } = await bench()
  await pick('请 ', '检查')
  let finish: (value: ArrayBuffer) => void = () => { throw Error('digest not started') }
  const pending = new Promise<ArrayBuffer>((resolve) => { finish = resolve })
  const digest = vi.fn(() => pending)
  vi.stubGlobal('crypto', { subtle: { digest } })
  composer.submit()
  expect(digest).toHaveBeenCalledTimes(1)
  composer.setDraft('新的草稿')
  finish(new ArrayBuffer(32))
  await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.level).toBe('error') })
  expect(composer.snapshot.draft).toBe('新的草稿')
  expect(invoke).not.toHaveBeenCalled()
  expect(sink).not.toHaveBeenCalled()
})

it('aborts adjudication on composer disposal without invoking or falling through', async () => {
  const { composer, controller, invoke, sink, pick } = await bench()
  await pick('请 ', '检查')
  let finish: (value: ArrayBuffer) => void = () => { throw Error('digest not started') }
  const pending = new Promise<ArrayBuffer>((resolve) => { finish = resolve })
  const digest = vi.fn(() => pending)
  vi.stubGlobal('crypto', { subtle: { digest } })
  const adjudicate = vi.spyOn(controller, 'adjudicate')
  composer.submit()
  expect(digest).toHaveBeenCalledTimes(1)
  composer.dispose()
  finish(new ArrayBuffer(32))
  await expect(adjudicate.mock.results[0]?.value).rejects.toThrow()
  expect(invoke).not.toHaveBeenCalled()
  expect(sink).not.toHaveBeenCalled()
})

it('serializes an ordinary inline reference once and leaves literal @ text in normal chat', async () => {
  const { ctx, composer, invoke, sink } = await bench()
  const serialize = vi.fn(async () => '<file>local</file>')
  const unregister = ctx.inputTriggers.registerSource({ trigger: '@', name: 'local-ref',
    candidates: async () => [], onPick: () => undefined,
    codec: { clipboardText: ref => ref, serialize } })
  composer.setDraft('正文 @local')
  expect(composer.insertReference({ source: 'local-ref', ref: 'local', label: 'local', clipboardText: '@local' },
    { start: 3, end: 9, draftRev: composer.snapshot.draftRev })).toBe(true)
  composer.submit()
  await vi.waitFor(() => { expect(sink).toHaveBeenCalledTimes(1) })
  expect(serialize).toHaveBeenCalledTimes(1)
  expect(sink).toHaveBeenCalledWith('正文 <file>local</file>', [], 'queue', expect.any(AbortSignal), expect.any(Function))
  composer.setDraft('正文 @Guide 只是文字')
  composer.submit()
  await vi.waitFor(() => { expect(sink).toHaveBeenCalledTimes(2) })
  expect(invoke).not.toHaveBeenCalled()
  unregister()
})

it('keeps the reference after rejection and adjudicates the edited task again', async () => {
  const { composer, invoke, sink, pick } = await bench()
  await pick('请 ', '检查登录问题')
  invoke.mockResolvedValueOnce({ ok: false, errorCode: 'offline' } as never)
  composer.submit()
  await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.level).toBe('error') })
  expect(composer.snapshot.phase).toBe('plain')
  expect(composer.snapshot.occurrences).toHaveLength(1)
  const end = '请 '.length + 2 + '检查登录问题'.length
  expect(composer.insertText('并给出建议', { start: end, end, draftRev: composer.snapshot.draftRev })).toBe(true)
  composer.submit()
  await vi.waitFor(() => { expect(composer.snapshot.draft).toBe('') })
  expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ question: '请  检查登录问题并给出建议' }))
  expect(invoke.mock.calls[0]?.[0]?.logical_key).not.toBe(invoke.mock.calls[1]?.[0]?.logical_key)
  expect(invoke).toHaveBeenCalledTimes(2)
  expect(sink).not.toHaveBeenCalled()
})

it('reuses the content-bound key when an unchanged task is retried', async () => {
  const { composer, invoke, sink, pick } = await bench()
  await pick('请 ', '检查')
  invoke.mockResolvedValueOnce({ ok: false, errorCode: 'response_lost' } as never)
  composer.submit()
  await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.level).toBe('error') })
  composer.submit()
  await vi.waitFor(() => { expect(composer.snapshot.draft).toBe('') })
  expect(invoke).toHaveBeenCalledTimes(2)
  expect(invoke.mock.calls[0]?.[0]).toEqual(invoke.mock.calls[1]?.[0])
  expect(sink).not.toHaveBeenCalled()
})

it('refuses multiple targets and attachments while retaining ordinary chat', async () => {
  const { composer, invoke, sink, pick } = await bench()
  await pick('请 ', '检查')
  const occurrence = composer.snapshot.occurrences[0]!
  const end = '请 '.length + 2 + '检查'.length
  expect(composer.insertReference({ source: occurrence.source, ref: occurrence.ref, label: occurrence.label,
    clipboardText: occurrence.clipboardText }, { start: end, end, draftRev: composer.snapshot.draftRev })).toBe(true)
  const draft = composer.snapshot.draft
  composer.submit()
  await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.level).toBe('error') })
  expect(composer.snapshot.draft).toBe(draft)
  expect(invoke).not.toHaveBeenCalled()
  expect(sink).not.toHaveBeenCalled()
  await pick('请 ', '检查')
  composer.addAttachments(['image-1'] as never)
  composer.submit()
  await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.seq).toBe(2) })
  expect(invoke).not.toHaveBeenCalled()
  expect(sink).not.toHaveBeenCalled()
  composer.pruneAttachments([])
  composer.setDraft('普通聊天')
  composer.submit()
  await vi.waitFor(() => { expect(sink).toHaveBeenCalledTimes(1) })
  expect(sink).toHaveBeenCalledWith('普通聊天', [], 'queue', expect.any(AbortSignal), expect.any(Function))
})

it('removes the source on Loader disposal and refuses to serialize its orphaned chip', async () => {
  const { ctx, composer, controller, invoke, sink, pick } = await bench()
  await pick('请 ', '检查')
  const entry = [...ctx.loader.entries()].find(item => item.options.name === 'composer-test:source')
  expect(entry?.fiber).toBeDefined()
  await entry!.fiber!.dispose()
  composer.submit()
  await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.level).toBe('error') })
  expect(composer.snapshot.occurrences).toHaveLength(1)
  expect(invoke).not.toHaveBeenCalled()
  expect(sink).not.toHaveBeenCalled()
  controller.track('@Gui', 4, { tier: 'plain' }, composer.snapshot.draftRev)
  await vi.waitFor(() => {
    expect(controller.menu.getSnapshot().groups.some(group => group.source === 'slark-agent')).toBe(false)
  })
})

function pendingPage(source: DesktopCollaborationSourceInput | DesktopClarificationReplyInput['source'], revision = '3'): CollaborationPendingResponse {
  return { ok: true, value: { source: { workspace_id: source.workspace_id, session_id: source.session_id,
    source_message_id: source.source_message_id, source_revision: source.source_revision },
  plan: { plan_id: 'plan-dialogue', plan_revision: revision, state_version: revision, input_version: '1',
    planning_state: 'clarify', route_decision: 'collaboration' }, frozen_task_count: 0,
  pending_items: [{ pending_item_id: 'pending-dialogue', revision: '1', reason: 'task_ambiguous',
    question: '请说明需要检查哪个登录问题？', mentions: [{ mention_id: 'original-mention', agent_name: 'Guide', project_name: '项目空间' }] }] } }
}

it('asks the committed natural question and routes a plain reply through Main in the YAML-loaded composer', async () => {
  const f = await bench(true)
  await f.pick('', '请检查')
  const original = f.composer.snapshot.draft
  f.submit.mockImplementation(async (input) => {
    f.originals.push({ source: { workspace_id: input.workspace_id, session_id: input.session_id,
      source_message_id: input.source_message_id, source_revision: input.source_revision },
    snapshot_digest: 'a'.repeat(64), original_message: input.original_message })
    return { ok: false, errorCode: 'pending', reconciliationRequired: true }
  })
  f.pending.mockImplementation(async input => pendingPage(input.source))
  f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.snapshot.draft).toBe('') })
  expect(f.composer.notices.getSnapshot()?.text).toContain('请说明需要检查哪个登录问题？')
  expect(f.composer.notices.getSnapshot()?.text).not.toContain('任务已受理')
  f.composer.setDraft('请检查登录后返回首页的问题')
  f.composer.submit(); f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.snapshot.draft).toBe('') })
  expect(f.clarify).toHaveBeenCalledTimes(1)
  expect(f.clarify).toHaveBeenCalledWith({ source: f.originals[0]!.source, plan_id: 'plan-dialogue', expected_plan_revision: '3',
    pending_item_ids: ['pending-dialogue'], reply_input: { workspace_id: f.workspace.id, session_id: 'session-1',
      source_message_id: f.clarify.mock.calls[0]?.[0].reply_input.source_message_id, source_revision: '1',
      original_message: '请检查登录后返回首页的问题', active_mentions: [] } })
  expect(f.clarify.mock.calls[0]?.[0].reply_input.source_message_id).toMatch(/^clarify-[a-f0-9]{64}$/u)
  expect(f.submit.mock.calls[0]?.[0].original_message).toBe(original)
  expect(f.submit).toHaveBeenCalledTimes(1)
  expect(f.invoke).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('recovers a pending Source after a cold client mount without resubmitting its original or adding a new @', async () => {
  const f = await bench(true)
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior-source', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' })
  f.pending.mockImplementation(async input => pendingPage(input.source))
  f.composer.setDraft('请检查登录后返回首页的问题')
  f.composer.submit()
  await vi.waitFor(() => { expect(f.clarify).toHaveBeenCalledTimes(1) })
  await vi.waitFor(() => { expect(f.composer.snapshot.draft).toBe('') })
  expect(f.clarify.mock.calls[0]?.[0].source.source_message_id).toBe('prior-source')
  expect(f.submit).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('keeps an uncertain passive reply identity when the plan revision changes', async () => {
  const f = await bench(true)
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior-source', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' })
  f.pending.mockImplementation(async input => pendingPage(input.source))
  f.clarify.mockResolvedValue({ ok: false, errorCode: 'lost', reconciliationRequired: true })
  const draft = '请检查登录问题'
  f.composer.setDraft(draft); f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  const first = f.clarify.mock.calls[0]![0]
  f.pending.mockImplementation(async input => pendingPage(input.source, '5'))
  f.composer.submit()
  await vi.waitFor(() => { expect(f.clarify).toHaveBeenCalledTimes(2) })
  expect(f.clarify.mock.calls[1]![0].reply_input).toEqual(first.reply_input)
  expect(f.composer.snapshot.draft).toBe(draft); expect(f.sink).not.toHaveBeenCalled()
})

it('does not silently choose among multiple original pending requests', async () => {
  const f = await bench(true)
  for (const id of ['first', 'second']) f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: id, source_revision: '1' },
    snapshot_digest: (id === 'first' ? 'a' : 'b').repeat(64), original_message: '@Guide · 项目空间 请检查' })
  f.pending.mockImplementation(async input => pendingPage(input.source))
  f.composer.setDraft('检查登录问题'); f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe('检查登录问题')
  expect(f.clarify).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('uses the same durable reply identity after a second cold mount and a newer plan revision', async () => {
  const requests: DesktopClarificationReplyInput[] = []
  for (const revision of ['3', '5']) {
    const f = await bench(true)
    f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior-source', source_revision: '1' },
      snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' })
    f.pending.mockImplementation(async input => pendingPage(input.source, revision))
    f.composer.setDraft('请检查登录问题'); f.composer.submit()
    await vi.waitFor(() => { expect(f.clarify).toHaveBeenCalledTimes(1) })
    await vi.waitFor(() => { expect(f.composer.snapshot.draft).toBe('') })
    requests.push(f.clarify.mock.calls[0]![0])
    f.composer.dispose(); await f.ctx.fiber.dispose()
  }
  expect(requests[0]!.reply_input).toEqual(requests[1]!.reply_input)
  expect(requests.map(request => request.expected_plan_revision)).toEqual(['3', '5'])
})

it('consumes only a committed passive reply and shows the remaining natural question', async () => {
  const f = await bench(true)
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior-source', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' })
  f.pending.mockImplementation(async input => pendingPage(input.source))
  f.clarify.mockImplementation(async input => ({ ok: true, value: { source: input.source,
    submission_state: 'clarification_recorded', reply_source: input.reply_input } }))
  f.composer.setDraft('还没想好'); f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.snapshot.draft).toBe('') })
  expect(f.composer.notices.getSnapshot()?.text).toContain('请说明需要检查哪个登录问题？')
  expect(f.composer.notices.getSnapshot()?.text).not.toContain('任务已受理')
  expect(f.submit).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('does not consume an uncertain passive reply because another window advanced the plan', async () => {
  const f = await bench(true)
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior-source', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' })
  f.pending.mockImplementation(async input => pendingPage(input.source))
  f.clarify.mockImplementation(async () => {
    f.pending.mockImplementation(async input => pendingPage(input.source, '5'))
    return { ok: false, errorCode: 'lost', reconciliationRequired: true }
  })
  f.composer.setDraft('检查登录问题'); f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe('检查登录问题')
  expect(f.pending).toHaveBeenCalledTimes(1); expect(f.sink).not.toHaveBeenCalled()
})

it.each(['workspace', 'archive', 'bridge'] as const)('refuses passive reply discovery after %s changes', async (change) => {
  const f = await bench(true)
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior-source', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' })
  let finish: (response: CollaborationPendingResponse) => void = () => { throw Error('not started') }
  f.pending.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
  f.composer.setDraft('检查登录问题'); f.composer.submit()
  await vi.waitFor(() => { expect(f.pending).toHaveBeenCalledTimes(1) })
  if (change === 'workspace') f.workspace.id = '48c7c5cb-38fc-466f-9d92-89cc49f84051'
  else if (change === 'archive') f.workspace.archived = true
  else Reflect.set(window, '__DSH_DESKTOP_HOST__', {})
  finish(pendingPage(f.originals[0]!.source))
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe('检查登录问题')
  expect(f.clarify).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('releases in-flight passive discovery when its YAML source is unloaded', async () => {
  const f = await bench(true)
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior-source', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' })
  let finish: (response: CollaborationPendingResponse) => void = () => { throw Error('not started') }
  f.pending.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
  f.composer.setDraft('检查登录问题'); f.composer.submit()
  await vi.waitFor(() => { expect(f.pending).toHaveBeenCalledTimes(1) })
  const entry = [...f.ctx.loader.entries()].find(item => item.options.name === 'composer-test:source')
  await entry!.fiber!.dispose()
  finish(pendingPage(f.originals[0]!.source))
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe('检查登录问题')
  expect(f.clarify).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('never treats frozen tasks as accepted and passes ordinary chat when there is no pending request', async () => {
  const f = await bench(true)
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior-source', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' })
  f.pending.mockImplementation(async input => ({ ok: true, value: { source: input.source,
    plan: { plan_id: 'ready-plan', plan_revision: '3', state_version: '3', input_version: '1', planning_state: 'ready', route_decision: 'collaboration' },
    pending_items: [], frozen_task_count: 1 } }))
  f.composer.setDraft('普通聊天'); f.composer.submit()
  await vi.waitFor(() => { expect(f.sink).toHaveBeenCalledTimes(1) })
  expect(f.clarify).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled()
})

it('retains a plain reply when Main records a different reply identity', async () => {
  const f = await bench(true)
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior-source', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' })
  f.pending.mockImplementation(async input => pendingPage(input.source))
  f.clarify.mockImplementation(async input => ({ ok: true, value: { source: input.source,
    submission_state: 'clarification_recorded', reply_source: { ...input.reply_input, source_message_id: 'different-reply' } } }))
  f.composer.setDraft('检查登录问题'); f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe('检查登录问题')
  expect(f.clarify).toHaveBeenCalledTimes(1); expect(f.sink).not.toHaveBeenCalled()
})

it('retains a recorded reply after ownership changes while reading its remaining question', async () => {
  const f = await bench(true)
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior-source', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' })
  let finish: (response: CollaborationPendingResponse) => void = () => { throw Error('not started') }
  f.pending.mockImplementationOnce(async input => pendingPage(input.source))
    .mockImplementation(() => new Promise((resolve) => { finish = resolve }))
  f.clarify.mockImplementation(async input => ({ ok: true, value: { source: input.source,
    submission_state: 'clarification_recorded', reply_source: input.reply_input } }))
  f.composer.setDraft('检查登录问题'); f.composer.submit()
  await vi.waitFor(() => { expect(f.pending).toHaveBeenCalledTimes(2) })
  f.workspace.archived = true
  finish(pendingPage(f.originals[0]!.source))
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe('检查登录问题')
  expect(f.clarify).toHaveBeenCalledTimes(1); expect(f.sink).not.toHaveBeenCalled()
})

it('discovers the single pending original on a second feed page before routing a plain reply', async () => {
  const f = await bench(true)
  const first = { source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'first', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 已完成任务' }
  const second = { ...first, source: { ...first.source, source_message_id: 'second' }, snapshot_digest: 'b'.repeat(64) }
  f.sourceReads.mockImplementation(async input => ({ ok: true, value: input.cursor ? { items: [second] }
    : { items: [first], next_cursor: first.snapshot_digest } }))
  f.pending.mockImplementation(async input => input.source.source_message_id === 'second' ? pendingPage(input.source)
    : { ok: true, value: { source: input.source, plan: null, pending_items: [], frozen_task_count: 0 } })
  f.composer.setDraft('检查登录后返回首页'); f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.snapshot.draft).toBe('') })
  expect(f.sourceReads).toHaveBeenNthCalledWith(2, { sessionId: SessionId('session-1'), cursor: first.snapshot_digest }, expect.any(AbortSignal))
  expect(f.clarify.mock.calls[0]?.[0].source.source_message_id).toBe('second')
  expect(f.submit).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it.each(['rejected-feed', 'unavailable-feed', 'rejected-plan', 'planning', 'multiple-items', 'oversized-reply', 'missing-crypto'] as const)
('retains a plain clarification draft when discovery is unsafe (%s)', async (mode) => {
  const f = await bench(true)
  const original = { source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' }
  f.originals.push(original)
  f.pending.mockImplementation(async input => pendingPage(input.source))
  if (mode === 'rejected-feed') f.sourceReads.mockRejectedValueOnce(Error('private RPC failure'))
  if (mode === 'unavailable-feed') f.sourceReads.mockResolvedValueOnce({ ok: false,
    error: Object.assign(new Error('unavailable'), { name: 'RemoteError', isDSHRemoteError: true as const,
      code: 'gateway/internal' as const, details: {} }) })
  if (mode === 'rejected-plan') f.pending.mockRejectedValueOnce(Error('private Main failure'))
  if (mode === 'planning') f.pending.mockResolvedValueOnce({ ok: true, value: { source: original.source,
    plan: { plan_id: 'plan', plan_revision: '1', state_version: '1', input_version: '1', planning_state: 'planning', route_decision: 'undecided' },
    pending_items: [], frozen_task_count: 0 } })
  if (mode === 'multiple-items') f.pending.mockImplementationOnce(async (input) => {
    const value = pendingPage(input.source)
    if (!value.ok) throw Error('invalid pending fixture')
    return { ok: true, value: { ...value.value, pending_items: [...value.value.pending_items,
      { ...value.value.pending_items[0]!, pending_item_id: 'second' }] } }
  })
  if (mode === 'missing-crypto') vi.stubGlobal('crypto', {})
  const draft = mode === 'oversized-reply' ? 'x'.repeat(32 * 1024 + 1) : '请检查登录问题'
  f.composer.setDraft(draft); f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe(draft)
  expect(f.composer.notices.getSnapshot()?.text).not.toMatch(/private/u)
  expect(f.clarify).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it.each(['wrong-workspace', 'wrong-session', 'invalid-digest', 'duplicate-digest', 'duplicate-source', 'empty-text',
  'oversized-page', 'too-many-items', 'empty-cursor', 'wrong-cursor', 'repeated-cursor'] as const)
('refuses an invalid Session feed instead of guessing a pending original (%s)', async (mode) => {
  const f = await bench(true)
  const original = { source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' }
  let items = [original], next_cursor: string | undefined
  if (mode === 'wrong-workspace') items = [{ ...original, source: { ...original.source, workspace_id: 'other' } }]
  if (mode === 'wrong-session') items = [{ ...original, source: { ...original.source, session_id: 'other' } }]
  if (mode === 'invalid-digest') items = [{ ...original, snapshot_digest: 'invalid' }]
  if (mode === 'duplicate-digest') items = [original, { ...original, source: { ...original.source, source_message_id: 'second' } }]
  if (mode === 'duplicate-source') items = [original, { ...original, snapshot_digest: 'b'.repeat(64) }]
  if (mode === 'empty-text') items = [{ ...original, original_message: ' ' }]
  if (mode === 'oversized-page') items = [{ ...original, original_message: 'x'.repeat(256 * 1024) }]
  if (mode === 'too-many-items') items = Array.from({ length: 9 }, () => original)
  if (mode === 'empty-cursor') { items = []; next_cursor = original.snapshot_digest }
  if (mode === 'wrong-cursor') next_cursor = 'other'
  if (mode === 'repeated-cursor') next_cursor = original.snapshot_digest
  f.sourceReads.mockResolvedValue({ ok: true, value: { items, ...(next_cursor === undefined ? {} : { next_cursor }) } })
  f.composer.setDraft('请检查登录问题'); f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe('请检查登录问题')
  expect(f.clarify).not.toHaveBeenCalled(); expect(f.pending).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('retains a plain reply after a clarification transport failure and can retry deliberately', async () => {
  const f = await bench(true)
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' })
  f.pending.mockImplementation(async input => pendingPage(input.source))
  f.clarify.mockRejectedValueOnce(Error('private transport failure'))
  f.composer.setDraft('检查登录问题'); f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe('检查登录问题')
  const first = f.clarify.mock.calls[0]?.[0]
  f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.snapshot.draft).toBe('') })
  expect(f.clarify).toHaveBeenCalledTimes(2)
  expect(f.clarify.mock.calls[1]?.[0]).toEqual(first)
  expect(f.sink).not.toHaveBeenCalled()
})

it.each(['empty-question', 'failed-question'] as const)('consumes a committed reply when the remaining-question read is %s', async (mode) => {
  const f = await bench(true)
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' })
  f.pending.mockImplementationOnce(async input => pendingPage(input.source))
  if (mode === 'empty-question') f.pending.mockImplementation(async input => ({ ok: true,
    value: { source: input.source, plan: null, pending_items: [], frozen_task_count: 0 } }))
  else f.pending.mockRejectedValueOnce(Error('remaining question disconnected'))
  f.clarify.mockImplementation(async input => ({ ok: true, value: { source: input.source,
    submission_state: 'clarification_recorded', reply_source: input.reply_input } }))
  f.composer.setDraft('检查登录问题'); f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.snapshot.draft).toBe('') })
  expect(f.composer.notices.getSnapshot()?.text).not.toContain('任务已受理')
  expect(f.clarify).toHaveBeenCalledTimes(1); expect(f.sink).not.toHaveBeenCalled()
})

it.each(['collaborationScopeAvailable', 'collaborationExecutionAvailable'] as const)
('refuses Agent candidates when %s is disabled during the directory read', async (capability) => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__, read = f.scopeDirectory.getMockImplementation()
  if (!host || !read) throw Error('missing Main directory fixture')
  f.scopeDirectory.mockImplementationOnce(async (input) => {
    const value = await read(input)
    host[capability] = false
    return value
  })
  const source = createScopedCollaborationSource(f.ctx, key => key)
  const rows = await source.candidates({ sessionId: SessionId('session-1') }, { query: 'Guide', position: 'inline',
    drilled: false, signal: new AbortController().signal })
  expect(rows).toEqual([])
  expect(f.submit).not.toHaveBeenCalled()
})

it('refuses malformed clipboard metadata while retaining the full display label of a picked scoped Agent', async () => {
  const f = await bench(true)
  await f.pick('', '请检查')
  const picked = f.composer.snapshot.occurrences[0]
  if (!picked) throw Error('missing picked Agent')
  expect(scopedCollaborationClipboard(picked.ref)).toBe('@Guide · 项目空间')
  const reference = JSON.parse(picked.ref) as PickedScopedReference
  const { source_id: _sourceId, original_source_id: _originalId, ...unpicked } = reference
  const invalid = ['{', 'null', '[]', 'x'.repeat(4097), JSON.stringify(unpicked),
    ...[
      { ...reference, unexpected: true }, { ...reference, kind: 'other' }, { ...reference, workspace_id: 'bad' },
      { ...reference, session_id: '' }, { ...reference, project_id: '' }, { ...reference, agent_id: '' },
      { ...reference, project_name: '' }, { ...reference, agent_name: 'x'.repeat(513) },
      { ...reference, capability_snapshot: 'bad' }, { ...reference, source_id: 'bad' },
      { ...reference, original_source_id: 'bad' }, { ...unpicked, original_source_id: reference.source_id },
    ].map(value => JSON.stringify(value))]
  for (const value of invalid) expect(scopedCollaborationClipboard(value)).toBeUndefined()
  const source = createScopedCollaborationSource(f.ctx, key => key), session = { sessionId: SessionId('session-1') }
  const candidates = await source.candidates(session, { query: '', position: 'inline', drilled: false, signal: new AbortController().signal })
  const candidate = candidates[0]
  if (!candidate) throw Error('missing Agent candidate')
  const pickArgs = { session, position: 'inline' as const, via: 'menu' as const, action: 'pick' as const,
    span: { start: 0, end: 1, draftRev: f.composer.snapshot.draftRev } }
  for (const value of invalid.filter(value => value !== JSON.stringify(unpicked)))
    expect(source.onPick({ ...pickArgs, candidate: { ...candidate, value } })).toBeUndefined()
  const { value: _candidateValue, ...missingValue } = candidate
  expect(source.onPick({ ...pickArgs, candidate: missingValue })).toBeUndefined()
  expect(source.onPick({ ...pickArgs, candidate: { ...candidate, value: picked.ref } })).toBeUndefined()
})

it.each(['rejected-directory', 'unavailable-directory', 'wrong-category', 'archived', 'no-executor', 'missing-submit'] as const)
('keeps an unavailable Agent directory out of the composer menu (%s)', async (mode) => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Desktop bridge')
  if (mode === 'rejected-directory') f.scopeDirectory.mockRejectedValueOnce(Error('directory disconnected'))
  if (mode === 'unavailable-directory') f.scopeDirectory.mockResolvedValueOnce({ ok: false, errorCode: 'unavailable', refreshRequired: false })
  if (mode === 'wrong-category') f.scopeDirectory.mockResolvedValueOnce({ ok: true, value: { items: [], next_cursor: null } })
  if (mode === 'archived') f.workspace.archived = true
  if (mode === 'no-executor') host.collaborationExecutionAvailable = false
  if (mode === 'missing-submit') delete host.collaborationSubmit
  const source = createScopedCollaborationSource(f.ctx, key => key)
  expect(await source.candidates({ sessionId: SessionId('session-1') }, { query: 'Guide', position: 'inline', drilled: false,
    signal: new AbortController().signal })).toEqual([])
  expect(f.submit).not.toHaveBeenCalled()
})

it.each(['args', 'scope', 'draft', 'abort'] as const)('refuses a captured scoped claim after %s changes', async (mode) => {
  const f = await bench(true), controller = new AbortController()
  await f.pick('', '请检查')
  const draft = f.composer.snapshot.draft
  const result = await f.controller.adjudicate(draft.trim(), controller.signal, { attachments: 0 })
  if (!result || typeof result !== 'object' || !('claim' in result)) throw Error('missing collaboration claim')
  const scoped = f.ctx.sessions.scope(SessionId('session-1'))
  if (!scoped) throw Error('missing Session scope')
  if (mode === 'draft') f.composer.setDraft('修改后的任务')
  if (mode === 'abort') controller.abort()
  const pending = result.claim.submit(mode === 'args' ? 'unexpected' : '', mode === 'scope' ? f.ctx : scoped, [])
  if (mode === 'abort') await expect(pending).rejects.toThrow()
  else expect(await pending).toMatchObject({ kind: 'error' })
  expect(f.submit).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('registers scope management without result polling or submission for a scope-only bridge', async () => {
  const f = await bench(true, true, true, false)
  const entries = f.ctx.slots.entries('conversation.input.dock').map(entry => entry.options.id)
  expect(f.ctx.slots.entries('conversation.input.toolbar').map(entry => entry.options.id)).toContain('slark-project-scope')
  expect(entries).not.toContain('slark-collaboration-results')
  expect(entries).not.toContain('slark-agent-tasks')
  f.composer.setDraft('@Gui')
  await vi.waitFor(() => { expect(f.controller.menu.getSnapshot().groups.some(group => group.status === 'pending')).toBe(false) })
  expect(f.controller.menu.getSnapshot().groups.find(group => group.source === 'slark-agent')?.items ?? []).toEqual([])
  expect(f.sourceReads).not.toHaveBeenCalled()
  expect(f.submit).not.toHaveBeenCalled()
  expect(f.deliveries).not.toHaveBeenCalled()
})

it('uses the YAML-registered project panel commands and disposes its cached Session model on unload', async () => {
  const f = await bench(true)
  const entry = f.ctx.slots.entries('conversation.input.toolbar').find(item => item.options.id === 'slark-project-scope')
  if (!entry?.inject) throw Error('missing project scope registration')
  const value: unknown = Reflect.apply(entry.inject, undefined, [SessionId('session-1')])
  if (!value || typeof value !== 'object' || !('hooks' in value) || !value.hooks || typeof value.hooks !== 'object'
    || !('slarkScope' in value.hooks) || !(value.hooks.slarkScope instanceof ProjectScopeModel)
    || !['refreshScope', 'applyScope', 'loadProjects', 'loadAgents'].every(key => typeof Reflect.get(value, key) === 'function'))
    throw Error('invalid registered project scope bindings')
  const bindings = value as ProjectScopeInjected, model = bindings.hooks.slarkScope
  expect(Reflect.apply(entry.inject, undefined, [SessionId('session-1')])).toBe(bindings)
  await bindings.refreshScope()
  expect(model.getSnapshot().scope?.selected_project_ids).toEqual([agent.project_id])
  await bindings.applyScope([agent.project_id, 'second-project'])
  expect(model.getSnapshot().scope?.selected_project_ids).toEqual([agent.project_id, 'second-project'])
  expect(f.scopeDirectory).toHaveBeenCalledWith(expect.objectContaining({ operation: { kind: 'apply',
    expected_version: '1', selected_project_ids: [agent.project_id, 'second-project'] } }))
  f.scopeDirectory.mockResolvedValueOnce({ ok: true, value: { items: [], next_cursor: 'project-page' } })
  await model.loadProjects(true); await bindings.loadProjects()
  expect(f.scopeDirectory).toHaveBeenLastCalledWith(expect.objectContaining({ operation: { kind: 'projects', query: { limit: 20, cursor: 'project-page' } } }))
  f.scopeDirectory.mockResolvedValueOnce({ ok: true, value: { items: [], next_cursor: 'agent-page', scope_version: '2' } })
  await model.loadAgents(true); await bindings.loadAgents()
  expect(f.scopeDirectory).toHaveBeenLastCalledWith(expect.objectContaining({ operation: { kind: 'agents', query: { limit: 20, cursor: 'agent-page' } } }))
  const plugin = [...f.ctx.loader.entries()].find(item => item.options.name === 'composer-test:source')
  if (!plugin?.fiber) throw Error('missing loaded Slark source')
  await plugin.fiber.dispose()
  expect(f.ctx.slots.entries('conversation.input.toolbar').some(item => item.options.id === 'slark-project-scope')).toBe(false)
  const before = f.scopeDirectory.mock.calls.length
  await bindings.refreshScope(); await bindings.applyScope(['other'])
  expect(f.scopeDirectory).toHaveBeenCalledTimes(before)
  expect(model.getSnapshot().scope).toBeNull()
})

it.each([false, true])('shares pending readonly requests between the YAML-mounted chat and sidebar without caching replies (close chat %s)', async (closeChat) => {
  const f = await bench(true), id = SessionId('session-1')
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: id,
    source_message_id: 'original', source_revision: '1' }, snapshot_digest: 'a'.repeat(64),
  original_message: '@Guide · Project original' })
  const chat = f.ctx.slots.entries('conversation.chat.timeline')[0]
  const sidebar = f.ctx.slots.entries('slark.collaboration.history')[0]
  if (!chat?.inject || !sidebar?.inject) throw Error('missing readonly history registration')
  const timeline = (Reflect.apply(chat.inject, undefined, [id]) as CollaborationResultsInjected).hooks.slarkResults
  const history = (Reflect.apply(sidebar.inject, undefined, [id]) as CollaborationResultsInjected).hooks.slarkResults
  const delivery = f.deliveries.getMockImplementation(), pending = f.pending.getMockImplementation()
  if (!delivery || !pending) throw Error('missing readonly bridge fixture')
  const deliveryGate = Promise.withResolvers<undefined>(), pendingGate = Promise.withResolvers<undefined>()
  f.deliveries.mockImplementation(async (request) => { await deliveryGate.promise; return delivery(request) })
  f.pending.mockImplementation(async (request) => { await pendingGate.promise; return pending(request) })
  const reads = [timeline.refresh(), history.refresh()]
  try {
    await vi.waitFor(() => { expect(f.deliveries.mock.calls.length).toBeGreaterThan(0) })
    if (closeChat) timeline.dispose()
    deliveryGate.resolve(undefined)
    await vi.waitFor(() => { expect(f.pending.mock.calls.length).toBeGreaterThan(0) })
    pendingGate.resolve(undefined)
    await Promise.all(reads)
    expect(f.deliveries).toHaveBeenCalledOnce()
    expect(f.pending).toHaveBeenCalledOnce()
    expect(timeline.getSnapshot().groups[0]?.replies[0]?.answer).toBe(closeChat ? undefined : 'fixture reply')
    expect(history.getSnapshot().groups[0]?.replies[0]?.answer).toBe('fixture reply')
    await history.refresh()
    expect(f.deliveries).toHaveBeenCalledTimes(2)
    expect(f.pending).toHaveBeenCalledTimes(2)
    expect(f.submit).not.toHaveBeenCalled(); expect(f.clarify).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
  } finally {
    deliveryGate.resolve(undefined); pendingGate.resolve(undefined)
    await Promise.allSettled(reads)
  }
})

it('reads collaboration history through a plugin-owned Remote with strict Cordis injection', async () => {
  const f = await bench(true, true, true, true, true, true)
  const entry = f.ctx.slots.entries('slark.collaboration.history')[0]
  if (!entry?.inject) throw Error('missing results registration')
  const bindings = Reflect.apply(entry.inject, undefined, [SessionId('session-1')]) as CollaborationResultsInjected
  const model = bindings.hooks.slarkResults
  await model.refresh()
  expect(f.sourceReads).toHaveBeenCalledOnce()
  expect(model.getSnapshot().phase).toBe('ready')
  const plugin = [...f.ctx.loader.entries()].find(item => item.options.name === 'composer-test:source')
  if (!plugin?.fiber) throw Error('missing loaded Slark source')
  await plugin.fiber.dispose()
  await model.refresh()
  expect(f.sourceReads).toHaveBeenCalledOnce()
})

it('uses YAML-registered result paging commands and retains their model only for the original Session', async () => {
  const f = await bench(true)
  const entry = f.ctx.slots.entries('slark.collaboration.history')[0]
  if (!entry?.inject) throw Error('missing results registration')
  const value: unknown = Reflect.apply(entry.inject, undefined, [SessionId('session-1')])
  if (!value || typeof value !== 'object' || !('hooks' in value) || !value.hooks || typeof value.hooks !== 'object'
    || !('slarkResults' in value.hooks) || !(value.hooks.slarkResults instanceof CollaborationResultsModel)
    || !['loadSources', 'loadReplies'].every(key => typeof Reflect.get(value, key) === 'function'))
    throw Error('invalid registered results bindings')
  const bindings = value as CollaborationResultsInjected, model = bindings.hooks.slarkResults
  expect(Reflect.apply(entry.inject, undefined, [SessionId('session-1')])).toBe(bindings)
  const first = { source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'first', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 第一个任务', timeline_position: null }
  const second = { ...first, source: { ...first.source, source_message_id: 'second' }, snapshot_digest: 'b'.repeat(64) }
  f.sourceReads.mockImplementation(async input => ({ ok: true, value: input.cursor ? { items: [second] }
    : { items: [first], next_cursor: first.snapshot_digest } }))
  const delivery = f.deliveries.getMockImplementation()
  if (!delivery) throw Error('missing Main delivery fixture')
  f.deliveries.mockImplementation(async (input) => {
    const result = await delivery(input)
    return { ok: true, value: { deliveries: result.value.deliveries.map(item => ({ ...item,
      delivery_id: 'after_delivery_id' in input ? 'second-reply' : 'delivery-v2',
      source_snapshot_digest: input.source.source_message_id === 'second' ? second.snapshot_digest : first.snapshot_digest })),
    ...('after_delivery_id' in input || input.source.source_message_id === 'second' ? {} : { next_cursor: 'delivery-v2' }) } }
  })
  await model.refresh(); await bindings.loadSources(); await bindings.loadReplies(first.snapshot_digest)
  expect(model.getSnapshot().groups).toHaveLength(2)
  expect(model.getSnapshot().groups[0]?.replies.map(item => item.delivery_id)).toEqual(['delivery-v2', 'second-reply'])
  expect(f.sourceReads).toHaveBeenLastCalledWith({ sessionId: SessionId('session-1'), cursor: first.snapshot_digest, includeTimeline: true }, expect.any(AbortSignal))
  expect(f.deliveries).toHaveBeenLastCalledWith({ source: first.source, limit: 50, after_delivery_id: 'delivery-v2' })
  const plugin = [...f.ctx.loader.entries()].find(item => item.options.name === 'composer-test:source')
  if (!plugin?.fiber) throw Error('missing loaded Slark source')
  await plugin.fiber.dispose()
  expect(model.getSnapshot().groups).toEqual([])
  expect(f.submit).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('loads sibling collaboration history through the YAML-registered workspace reader without submitting work', async () => {
  const f = await bench(true)
  f.workspace.siblings.push(SessionId('session-2'))
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-2', source_message_id: 'sibling', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 其他会话的任务' })
  const entry = f.ctx.slots.entries('slark.collaboration.history')[0]
  if (!entry?.inject) throw Error('missing results registration')
  const value: unknown = Reflect.apply(entry.inject, undefined, [SessionId('session-1')])
  if (!value || typeof value !== 'object' || !('hooks' in value) || !value.hooks || typeof value.hooks !== 'object'
    || !('slarkResults' in value.hooks) || !(value.hooks.slarkResults instanceof CollaborationResultsModel))
    throw Error('invalid registered results model')
  const model = value.hooks.slarkResults
  await model.refresh()
  expect(model.getSnapshot()).toMatchObject({ workspaceHistory: true, phase: 'ready',
    groups: [{ original: f.originals[0], replies: [{ answer: 'fixture reply' }] }] })
  expect(f.sourceReads.mock.calls.map(([input]) => input.sessionId)).toEqual(['session-1', 'session-2'])
  expect(f.deliveries).toHaveBeenCalledWith({ source: f.originals[0]!.source, limit: 50 })
  expect(f.submit).not.toHaveBeenCalled(); expect(f.clarify).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
  f.workspace.siblings.length = 0
  await model.refresh()
  expect(model.getSnapshot().groups).toEqual([])
  await f.ctx.fiber.dispose()
  await model.refresh()
  expect(f.sourceReads).toHaveBeenCalledTimes(3)
})

it('navigates from a YAML-registered record to its verified original Session without sending another task', async () => {
  const f = await bench(true)
  f.workspace.siblings.push(SessionId('session-2'))
  const original = { source: { workspace_id: f.workspace.id, session_id: 'session-2', source_message_id: 'older', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 原始任务' }
  f.originals.push(original)
  const entry = f.ctx.slots.entries('slark.collaboration.history')[0]
  if (!entry?.inject) throw Error('missing results registration')
  const bindings = Reflect.apply(entry.inject, undefined, [SessionId('session-1')]) as CollaborationResultsInjected
  await bindings.hooks.slarkResults.refresh()
  await bindings.locateOriginal?.(original.snapshot_digest)
  expect(f.openSession).toHaveBeenCalledWith(SessionId('session-2'))
  expect(f.releaseLocator).toHaveBeenCalledOnce()
  expect(f.sourceReads).toHaveBeenCalledWith({ sessionId: SessionId('session-2'), snapshotDigest: original.snapshot_digest, includeTimeline: true }, expect.any(AbortSignal))
  const target = Reflect.apply(entry.inject, undefined, [SessionId('session-2')]) as CollaborationResultsInjected
  await vi.waitFor(() => { expect(target.hooks.slarkResults.getSnapshot().phase).toBe('ready') })
  expect(target.hooks.slarkResults.getSnapshot().focus?.snapshotDigest).toBe(original.snapshot_digest)
  expect(target.hooks.slarkResults.getSnapshot().groups[0]?.original).toEqual({ ...original, timeline_position: null })
  expect(f.submit).not.toHaveBeenCalled(); expect(f.clarify).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it.each(['missing-navigation', 'membership-change'] as const)('explains an unavailable Source navigation without submitting work: %s', async (mode) => {
  const f = await bench(true, true, true, true, mode !== 'missing-navigation')
  f.workspace.siblings = [SessionId('session-2')]
  const original = { source: { workspace_id: f.workspace.id, session_id: 'session-2', source_message_id: 'original', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide original' }
  f.originals.push(original)
  const entry = f.ctx.slots.entries('slark.collaboration.history')[0]
  if (!entry?.inject) throw Error('missing results registration')
  const value = Reflect.apply(entry.inject, undefined, [SessionId('session-1')]) as CollaborationResultsInjected
  await value.hooks.slarkResults.refresh()
  if (mode === 'membership-change') f.workspace.onSubscribe = () => { f.workspace.siblings = [] }
  await value.locateOriginal?.(original.snapshot_digest)
  expect(f.openSession).not.toHaveBeenCalled()
  if (mode === 'missing-navigation') expect(value.hooks.slarkResults.getSnapshot().location?.status).toBe('unavailable')
  else {
    expect(value.hooks.slarkResults.getSnapshot().groups).toEqual([])
    expect(f.releaseLocator).toHaveBeenCalledOnce()
  }
  expect(f.submit).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('Source locator cannot recreate a registered result model after its owning YAML plugin is disposed', async () => {
  const f = await bench(true)
  const entry = f.ctx.slots.entries('slark.collaboration.history')[0]
  if (!entry?.inject) throw Error('missing results registration')
  const value = Reflect.apply(entry.inject, undefined, [SessionId('session-1')]) as CollaborationResultsInjected
  const plugin = [...f.ctx.loader.entries()].find(item => item.options.name === 'composer-test:source')
  if (!plugin?.fiber) throw Error('missing loaded Slark source')
  await plugin.fiber.dispose()
  await value.locateOriginal?.('a'.repeat(64))
  expect(() => { Reflect.apply(entry.inject!, undefined, [SessionId('session-1')]) }).toThrow('collaboration_view_closed')
  expect(f.sourceReads).not.toHaveBeenCalled(); expect(f.openSession).not.toHaveBeenCalled()
})

it('refuses plain reply discovery without the current Session Remote service', async () => {
  const f = await bench(true, false)
  f.composer.setDraft('请检查登录问题'); f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe('请检查登录问题')
  expect(f.sourceReads).not.toHaveBeenCalled(); expect(f.clarify).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('does not route a plain clarification reply with an attachment', async () => {
  const f = await bench(true)
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' })
  f.pending.mockImplementation(async input => pendingPage(input.source))
  f.composer.setDraft('请检查登录问题'); f.composer.addAttachments(['image-1' as DraftAttachmentId]); f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe('请检查登录问题')
  expect(f.composer.snapshot.attachmentIds).toHaveLength(1)
  expect(f.clarify).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it.each(['args', 'scope', 'draft', 'missing-method'] as const)('refuses a captured passive reply after %s changes', async (mode) => {
  const f = await bench(true)
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' })
  f.pending.mockImplementation(async input => pendingPage(input.source))
  f.composer.setDraft('请检查登录问题')
  const result = await f.controller.adjudicate(f.composer.snapshot.draft, new AbortController().signal, { attachments: 0 })
  if (!result || typeof result !== 'object' || !('claim' in result)) throw Error('missing passive claim')
  const scoped = f.ctx.sessions.scope(SessionId('session-1')), host = window.__DSH_DESKTOP_HOST__
  if (!scoped || !host) throw Error('missing current Session or Host')
  if (mode === 'draft') f.composer.setDraft('修改后的回复')
  if (mode === 'missing-method') delete host.collaborationClarify
  expect(await result.claim.submit(mode === 'args' ? 'unexpected' : '', mode === 'scope' ? f.ctx : scoped, []))
    .toMatchObject({ kind: 'error' })
  expect(f.clarify).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('cancels the remaining question read of a committed passive reply without consuming its draft', async () => {
  const f = await bench(true), controller = new AbortController()
  f.originals.push({ source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'prior', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · 项目空间 请检查' })
  let release: ((value: CollaborationPendingResponse) => void) | undefined
  f.pending.mockImplementationOnce(async input => pendingPage(input.source))
    .mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
  f.clarify.mockImplementation(async input => ({ ok: true, value: { source: input.source,
    submission_state: 'clarification_recorded', reply_source: input.reply_input } }))
  f.composer.setDraft('请检查登录问题')
  const result = await f.controller.adjudicate(f.composer.snapshot.draft, controller.signal, { attachments: 0 })
  const scoped = f.ctx.sessions.scope(SessionId('session-1'))
  if (!scoped || !result || typeof result !== 'object' || !('claim' in result)) throw Error('missing passive claim')
  const active = result.claim.submit('', scoped, [])
  onTestFinished(async () => { release?.(pendingPage(f.originals[0]!.source)); await active.catch(() => {}) })
  await vi.waitFor(() => { expect(f.pending).toHaveBeenCalledTimes(2) })
  controller.abort()
  await expect(active).rejects.toThrow()
  release?.(pendingPage(f.originals[0]!.source))
  expect(f.composer.snapshot.draft).toBe('请检查登录问题')
  expect(f.clarify).toHaveBeenCalledTimes(1); expect(f.sink).not.toHaveBeenCalled()
})

it('routes plain text from the original active Session to one durable group command', async () => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Host')
  const recorded = vi.fn((event: Event) => event)
  window.addEventListener('dsh-slark-group-message-recorded', recorded)
  onTestFinished(() => { window.removeEventListener('dsh-slark-group-message-recorded', recorded) })
  onTestFinished(() => { localStorage.clear() })
  const groupId = '22222222-2222-4222-8222-222222222222'
  host.collaborationGroupPreparation = vi.fn(async () => ({ state: 'group_active' as const, group_id: groupId,
    workspace_id: f.workspace.id, session_id: 'session-1', version: 2 as const, last_seq: 0 }))
  const messages = vi.fn(async (command: { operation: string }) => command.operation === 'pending_claim'
    ? { state: 'pending' as const, request_id: '33333333-3333-4333-8333-333333333333' }
    : command.operation === 'receipt' ? { state: 'missing' as const }
      : command.operation === 'pending_ack' ? { state: 'acknowledged' as const }
        : { state: 'recorded' as const, message_id: '33333333-3333-4333-8333-333333333333', seq: 1 })
  host.collaborationGroupMessages = messages
  const source = createScopedCollaborationSource(f.ctx, key => key, () => true)
  const session = { sessionId: SessionId('session-1') }
  f.composer.setDraft('hello group')
  expect(source.matchEnterPlainText?.(session)).toBe(true)
  const outcome = await source.matchEnter?.(session, 'hello group', new AbortController().signal, { attachments: 0 })
  const scoped = f.ctx.sessions.scope(session.sessionId)
  if (!outcome || typeof outcome !== 'object' || !('claim' in outcome) || !scoped) throw Error('missing group claim')
  expect(await outcome.claim.submit('', scoped, [])).toMatchObject({ kind: 'success' })
  const recordedEvent = recorded.mock.calls[0]?.[0]
  if (!(recordedEvent instanceof CustomEvent)) throw Error('missing group message event')
  expect(recordedEvent.detail).toMatchObject({ group_id: groupId,
    message_id: '33333333-3333-4333-8333-333333333333', seq: 1 })
  expect(messages).toHaveBeenCalledWith(expect.objectContaining({ operation: 'send',
    workspace_id: f.workspace.id, session_id: 'session-1', body: 'hello group' }))
  expect(messages).not.toHaveBeenCalledWith(expect.objectContaining({ operation: 'pending_ack' }))
  f.composer.setDraft('')
  await vi.waitFor(() => { expect(messages).toHaveBeenCalledWith(expect.objectContaining({ operation: 'pending_ack' })) })
  expect(f.submit).not.toHaveBeenCalled()
  expect(f.sink).not.toHaveBeenCalled()
})

it('records a picked Agent chip as a project-qualified group target', async () => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Host')
  const groupId = '22222222-2222-4222-8222-222222222222'
  host.collaborationGroupPreparation = vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: f.workspace.id, session_id: 'session-1',
    version: 2 as const, last_seq: 0 }))
  const messages = vi.fn(async (command: { operation: string }) => command.operation === 'pending_claim'
    ? { state: 'pending' as const, request_id: '33333333-3333-4333-8333-333333333333' }
    : command.operation === 'receipt' ? { state: 'missing' as const }
      : { state: 'recorded' as const, message_id: groupId, seq: 1 })
  host.collaborationGroupMessages = messages
  await f.pick('', ' 请检查登录问题')
  const work = vi.fn(async () => ({ ok: true as const, planning: 'recorded' as const,
    root: {}, checkpoint: {}, execution: { ok: true as const, status: 'recorded' as const,
      rootTraceId: 'a'.repeat(32), tasks: ['task-1'] } }))
  host.collaborationGroupWork = work
  const source = createScopedCollaborationSource(f.ctx, key => key, () => true)
  const session = { sessionId: SessionId('session-1') }
  const body = f.composer.snapshot.draft
  const outcome = await source.matchEnter?.(session, body,
    new AbortController().signal, { attachments: 0 })
  const scoped = f.ctx.sessions.scope(session.sessionId)
  if (!outcome || typeof outcome !== 'object' || !('claim' in outcome) || !scoped)
    throw Error('missing Agent group claim')
  expect(await outcome.claim.submit('', scoped, [])).toMatchObject({ kind: 'success' })
  const actorRef = `slark-agent:${createHash('sha256').update(JSON.stringify([
    'slark_group_agent_v1', 'project-1', 'agent-1',
  ])).digest('hex')}`
  expect(messages).toHaveBeenCalledWith(expect.objectContaining({ operation: 'send',
    mention_refs: [actorRef], mention_spans: [expect.objectContaining({
      actor_ref: actorRef, agent_name: 'Guide', project_name: '项目空间',
    })], body }))
  expect(work).toHaveBeenCalledOnce()
  expect(work).toHaveBeenCalledWith({ workspace_id: f.workspace.id,
    session_id: 'session-1', message_id: groupId })
  expect(f.submit).not.toHaveBeenCalled()
})

it('does not submit a group Agent chip without an actual work request', async () => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Host')
  host.collaborationGroupPreparation = vi.fn(async () => ({ state: 'group_active' as const,
    group_id: '22222222-2222-4222-8222-222222222222', workspace_id: f.workspace.id,
    session_id: 'session-1', version: 2 as const, last_seq: 0 }))
  const messages = vi.fn()
  host.collaborationGroupMessages = messages
  await f.pick('', '')
  const source = createScopedCollaborationSource(f.ctx, key => key, () => true)
  const session = { sessionId: SessionId('session-1') }
  await expect(source.matchEnter?.(session, f.composer.snapshot.draft.trim(),
    new AbortController().signal, { attachments: 0 })).rejects.toThrow('submit.question')
  expect(messages).not.toHaveBeenCalled()
})

it('rejects duplicate Agent chips in one group request before recording work', async () => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Host')
  host.collaborationGroupPreparation = vi.fn(async () => ({ state: 'group_active' as const,
    group_id: '22222222-2222-4222-8222-222222222222', workspace_id: f.workspace.id,
    session_id: 'session-1', version: 2 as const, last_seq: 0 }))
  const messages = vi.fn()
  host.collaborationGroupMessages = messages
  await f.pick('请 ', '检查')
  const first = f.composer.snapshot, occurrence = first.occurrences[0]!
  const end = '请 '.length + 2 + '检查'.length
  expect(f.composer.insertReference({ source: occurrence.source, ref: occurrence.ref,
    label: occurrence.label, clipboardText: occurrence.clipboardText },
  { start: end, end, draftRev: first.draftRev })).toBe(true)
  const source = createScopedCollaborationSource(f.ctx, key => key, () => true)
  const session = { sessionId: SessionId('session-1') }
  await expect(source.matchEnter?.(session, f.composer.snapshot.draft.trim(),
    new AbortController().signal, { attachments: 0 })).rejects.toThrow('submit.unavailable')
  expect(messages).not.toHaveBeenCalled()
})

it('keeps an addressed group draft when the Agent work bridge is unavailable', async () => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Host')
  const groupId = '22222222-2222-4222-8222-222222222222'
  host.collaborationGroupPreparation = vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: f.workspace.id, session_id: 'session-1',
    version: 2 as const, last_seq: 0 }))
  const messages = vi.fn(async (command: { operation: string }) =>
    command.operation === 'pending_claim'
      ? { state: 'pending' as const, request_id: '33333333-3333-4333-8333-333333333333' }
      : command.operation === 'receipt' ? { state: 'missing' as const }
        : { state: 'recorded' as const, message_id: groupId, seq: 1 })
  host.collaborationGroupMessages = messages
  Reflect.deleteProperty(host, 'collaborationGroupWork')
  await f.pick('', ' 请检查登录问题')
  const source = createScopedCollaborationSource(f.ctx, key => key, () => true)
  const session = { sessionId: SessionId('session-1') }, body = f.composer.snapshot.draft
  const outcome = await source.matchEnter?.(session, body,
    new AbortController().signal, { attachments: 0 })
  const scoped = f.ctx.sessions.scope(session.sessionId)
  if (!outcome || typeof outcome !== 'object' || !('claim' in outcome) || !scoped)
    throw Error('missing Agent group claim')
  expect(await outcome.claim.submit('', scoped, [])).toMatchObject({ kind: 'error', text: 'group.uncertain' })
  expect(f.composer.snapshot.draft).toBe(body)
  expect(messages).not.toHaveBeenCalledWith(expect.objectContaining({ operation: 'pending_ack' }))
})

it.each(['uncertain', 'rejected'] as const)(
  'keeps the addressed group draft when Agent work is %s', async (failure) => {
    const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
    if (!host) throw Error('missing Host')
    const groupId = '22222222-2222-4222-8222-222222222222'
    host.collaborationGroupPreparation = vi.fn(async () => ({ state: 'group_active' as const,
      group_id: groupId, workspace_id: f.workspace.id, session_id: 'session-1',
      version: 2 as const, last_seq: 0 }))
    const messages = vi.fn(async (command: { operation: string }) => command.operation === 'pending_claim'
      ? { state: 'pending' as const, request_id: '33333333-3333-4333-8333-333333333333' }
      : command.operation === 'receipt' ? { state: 'missing' as const }
        : { state: 'recorded' as const, message_id: groupId, seq: 1 })
    host.collaborationGroupMessages = messages
    host.collaborationGroupWork = vi.fn(async () => {
      if (failure === 'rejected') throw Error('Host work channel failed')
      return { ok: true as const, planning: 'recorded' as const, root: {}, checkpoint: {},
        execution: { ok: false as const, errorCode: 'collaboration_group_execution_retry_required',
          reconciliationRequired: true as const } }
    })
    await f.pick('', ' 请检查登录问题')
    const source = createScopedCollaborationSource(f.ctx, key => key, () => true)
    const session = { sessionId: SessionId('session-1') }, body = f.composer.snapshot.draft
    const outcome = await source.matchEnter?.(session, body,
      new AbortController().signal, { attachments: 0 })
    const scoped = f.ctx.sessions.scope(session.sessionId)
    if (!outcome || typeof outcome !== 'object' || !('claim' in outcome) || !scoped)
      throw Error('missing Agent group claim')
    expect(await outcome.claim.submit('', scoped, [])).toMatchObject({ kind: 'error' })
    expect(f.composer.snapshot.draft).toBe(body)
    expect(messages).not.toHaveBeenCalledWith(expect.objectContaining({ operation: 'pending_ack' }))
  })

it('keeps an addressed group draft for same-message retry when Root planning is uncertain', async () => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Host')
  const groupId = '22222222-2222-4222-8222-222222222222'
  host.collaborationGroupPreparation = vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: f.workspace.id, session_id: 'session-1',
    version: 2 as const, last_seq: 0 }))
  const messages = vi.fn(async (command: { operation: string }) => command.operation === 'pending_claim'
    ? { state: 'pending' as const, request_id: '33333333-3333-4333-8333-333333333333' }
    : command.operation === 'receipt' ? { state: 'missing' as const }
      : { state: 'recorded' as const, message_id: groupId, seq: 1 })
  host.collaborationGroupMessages = messages
  const work = vi.fn(async () => ({ ok: false as const,
    errorCode: 'collaboration_group_work_retry_required', reconciliationRequired: true }))
  host.collaborationGroupWork = work
  await f.pick('', ' 请检查登录问题')
  const source = createScopedCollaborationSource(f.ctx, key => key, () => true)
  const session = { sessionId: SessionId('session-1') }, body = f.composer.snapshot.draft
  const outcome = await source.matchEnter?.(session, body,
    new AbortController().signal, { attachments: 0 })
  const scoped = f.ctx.sessions.scope(session.sessionId)
  if (!outcome || typeof outcome !== 'object' || !('claim' in outcome) || !scoped)
    throw Error('missing Agent group claim')
  expect(await outcome.claim.submit('', scoped, [])).toMatchObject({ kind: 'error' })
  expect(f.composer.snapshot.draft).toBe(body)
  expect(work).toHaveBeenCalledWith({ workspace_id: f.workspace.id,
    session_id: 'session-1', message_id: groupId })
  expect(messages).not.toHaveBeenCalledWith(expect.objectContaining({ operation: 'pending_ack' }))
})

it('registers the group ledger dock only for a verified group bridge', async () => {
  const f = await bench(true, true, true, false, true, false, undefined, undefined, undefined, 'unmapped')
  const entry = f.ctx.slots.entries('conversation.input.dock').find(item => item.options.id === 'slark-group-chat')
  if (!entry?.inject) throw Error('missing group dock')
  const bindings = Reflect.apply(entry.inject, undefined, [SessionId('session-1')]) as {
    workspaceId(): string | undefined
    subscribeWorkspace(listener: () => void): () => void
  }
  expect(bindings.workspaceId()).toBe(f.workspace.id)
  const changed = vi.fn(), unsubscribe = bindings.subscribeWorkspace(changed)
  f.workspaceChanged()
  expect(changed).toHaveBeenCalledOnce()
  unsubscribe()
  expect(f.controller.adjudicatesPlainText()).toBe(false)
  f.workspace.dedicated = true
  expect(f.controller.adjudicatesPlainText()).toBe(true)
  f.workspace.archived = true
  expect(bindings.workspaceId()).toBeUndefined()
  expect(f.controller.adjudicatesPlainText()).toBe(false)
})

it('binds the group dock to the owner Session result model when collaboration is active', async () => {
  const f = await bench(true, true, true, true, true, false,
    undefined, undefined, undefined, 'mapped')
  const entry = f.ctx.slots.entries('conversation.input.dock')
    .find(item => item.options.id === 'slark-group-chat')
  if (!entry?.inject) throw Error('missing active collaboration group dock')
  const bindings = Reflect.apply(entry.inject, undefined, [SessionId('session-1')]) as {
    sessionId: SessionId
    host: Window['__DSH_DESKTOP_HOST__']
    workspaceId(): string | undefined
    subscribeWorkspace(listener: () => void): () => void
    resultsModel: { getSnapshot(): unknown }
  }
  expect(bindings.sessionId).toBe(SessionId('session-1'))
  expect(bindings.host).toBe(window.__DSH_DESKTOP_HOST__)
  expect(bindings.workspaceId()).toBe(f.workspace.id)
  expect(bindings.resultsModel.getSnapshot()).toHaveProperty('groups')
  const changed = vi.fn(), unsubscribe = bindings.subscribeWorkspace(changed)
  f.workspaceChanged()
  expect(changed).toHaveBeenCalledOnce()
  unsubscribe()
})

it('arbitrates plain text for a recovered collaboration row from the Host index', async () => {
  const f = await bench(true, true, true, false, true, false, undefined, undefined, undefined, 'mapped')
  await vi.waitFor(() => { expect(f.controller.adjudicatesPlainText()).toBe(true) })
  expect(f.workspace.dedicated).toBe(false)
})

it('leaves ordinary input untouched when the workspace has no collaboration session list', async () => {
  const f = await bench(true, true, true, false, true, false, undefined, undefined, undefined, 'no-dedicated')
  expect(f.controller.adjudicatesPlainText()).toBe(false)
})

it('keeps original Source input fenced while a mapped group is preparing', async () => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Host')
  host.collaborationGroupPreparation = vi.fn(async () => ({ state: 'preparing' as const,
    group_id: '22222222-2222-4222-8222-222222222222', workspace_id: f.workspace.id,
    session_id: 'session-1', version: 1 as const }))
  const source = createScopedCollaborationSource(f.ctx, key => key, () => true)
  f.composer.setDraft('hello')
  await expect(source.matchEnter?.({ sessionId: SessionId('session-1') }, 'hello',
    new AbortController().signal, { attachments: 0 })).rejects.toThrow('group.preparing')
  expect(f.submit).not.toHaveBeenCalled()
  expect(f.sink).not.toHaveBeenCalled()
})

it.each(['lookup_failed', 'retry_required', 'missing_messages', 'attachments'] as const)
('keeps the original Session draft when group admission is %s', async (mode) => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Host')
  const groupId = '22222222-2222-4222-8222-222222222222'
  host.collaborationGroupPreparation = mode === 'lookup_failed' ? vi.fn(async () => { throw Error('offline') })
    : vi.fn(async () => mode === 'retry_required' ? { state: 'retry_required' as const }
      : { state: 'group_active' as const, group_id: groupId, workspace_id: f.workspace.id,
        session_id: 'session-1', version: 2 as const, last_seq: 0 })
  if (mode !== 'missing_messages') host.collaborationGroupMessages = vi.fn(async () => ({
    state: 'recorded' as const, message_id: groupId, seq: 1 }))
  const source = createScopedCollaborationSource(f.ctx, key => key, () => true)
  f.composer.setDraft('hello')
  await expect(source.matchEnter?.({ sessionId: SessionId('session-1') }, 'hello',
    new AbortController().signal, { attachments: mode === 'attachments' ? 1 : 0 }))
    .rejects.toThrow(mode === 'attachments' ? 'group.textOnly' : 'group.uncertain')
  expect(f.submit).not.toHaveBeenCalled()
  expect(f.sink).not.toHaveBeenCalled()
})

it('rejects a stale group lookup after the authenticated Host changes', async () => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Host')
  const pending = Promise.withResolvers<{
    state: 'group_active'
    group_id: string
    workspace_id: string
    session_id: string
    version: 2
    last_seq: 0
  }>()
  host.collaborationGroupPreparation = vi.fn(() => pending.promise)
  const source = createScopedCollaborationSource(f.ctx, key => key, () => true)
  f.composer.setDraft('hello')
  const adjudication = source.matchEnter?.({ sessionId: SessionId('session-1') }, 'hello',
    new AbortController().signal, { attachments: 0 })
  Reflect.set(window, '__DSH_DESKTOP_HOST__', { ...host })
  pending.resolve({ state: 'group_active', group_id: '22222222-2222-4222-8222-222222222222',
    workspace_id: f.workspace.id, session_id: 'session-1', version: 2, last_seq: 0 })
  await expect(adjudication).rejects.toThrow('submit.changed')
})

it('retains a group claim after draft changes or an uncertain send', async () => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Host')
  const groupId = '22222222-2222-4222-8222-222222222222'
  onTestFinished(() => { localStorage.clear() })
  host.collaborationGroupPreparation = vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: f.workspace.id, session_id: 'session-1', version: 2 as const, last_seq: 0 }))
  const messages = vi.fn(async () => ({ state: 'retry_required' as const }))
  host.collaborationGroupMessages = messages
  const source = createScopedCollaborationSource(f.ctx, key => key, () => true)
  const session = { sessionId: SessionId('session-1') }, signal = new AbortController().signal
  f.composer.setDraft('hello')
  const first = await source.matchEnter?.(session, 'hello', signal, { attachments: 0 })
  const scoped = f.ctx.sessions.scope(session.sessionId)
  if (!first || typeof first !== 'object' || !('claim' in first) || !scoped) throw Error('missing group claim')
  f.composer.setDraft('changed')
  expect(await first.claim.submit('', scoped, [])).toMatchObject({ kind: 'error', text: 'submit.changed' })
  f.composer.setDraft('hello')
  expect(await first.claim.submit('', scoped, [])).toMatchObject({ kind: 'error', text: 'group.uncertain' })
  expect(messages).toHaveBeenCalledTimes(1)
})

it('falls through to the original Session input when no group was mapped', async () => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Host')
  host.collaborationGroupPreparation = vi.fn(async () => ({ state: 'missing' as const }))
  const source = createScopedCollaborationSource(f.ctx, key => key, () => true)
  f.composer.setDraft('ordinary input')
  expect(source.matchEnterPlainText?.({ sessionId: SessionId('session-1') })).toBe(true)
  expect(await source.matchEnter?.({ sessionId: SessionId('session-1') }, 'ordinary input',
    new AbortController().signal, { attachments: 0 })).toBeUndefined()
})

it.each(['parent_storage_refused', 'host_changed', 'pending_other', 'receipt_uncertain'] as const)
('keeps the original Session draft when group send is %s', async (mode) => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Host')
  const groupId = '22222222-2222-4222-8222-222222222222'
  host.collaborationGroupPreparation = vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: f.workspace.id, session_id: 'session-1', version: 2 as const, last_seq: 0 }))
  let pendingDigest = ''
  host.collaborationGroupMessages = vi.fn(async (command: { operation: string; digest?: string }) => {
    if (mode === 'host_changed') Reflect.set(window, '__DSH_DESKTOP_HOST__', { ...host })
    if (command.operation === 'pending_claim' && mode === 'pending_other') pendingDigest = command.digest ?? ''
    return command.operation === 'pending_claim' ? mode === 'pending_other'
      ? { state: 'pending_other' as const } : mode === 'parent_storage_refused'
        ? { state: 'retry_required' as const }
        : { state: 'pending' as const, request_id: '33333333-3333-4333-8333-333333333333' }
      : command.operation === 'pending_status' && mode === 'pending_other'
        ? { state: 'pending_status' as const,
          request_id: '33333333-3333-4333-8333-333333333333', digest: pendingDigest }
        : command.operation === 'receipt' ? mode === 'receipt_uncertain'
          ? { state: 'retry_required' as const } : { state: 'missing' as const }
          : { state: 'recorded' as const, message_id: groupId, seq: 1 }
  })
  const source = createScopedCollaborationSource(f.ctx, key => key, () => true)
  const session = { sessionId: SessionId('session-1') }
  f.composer.setDraft('hello')
  const outcome = await source.matchEnter?.(session, 'hello', new AbortController().signal, { attachments: 0 })
  const scoped = f.ctx.sessions.scope(session.sessionId)
  if (!outcome || typeof outcome !== 'object' || !('claim' in outcome) || !scoped) throw Error('missing group claim')
  const expected = mode === 'pending_other' ? 'group.pendingOther' : 'group.uncertain'
  expect(await outcome.claim.submit('', scoped, [])).toMatchObject({ kind: 'error', text: expected })
  expect(f.submit).not.toHaveBeenCalled()
})

it('acknowledges the recorded group key after the composer clears its draft', async () => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Host')
  const groupId = '22222222-2222-4222-8222-222222222222'
  const requestId = '33333333-3333-4333-8333-333333333333'
  host.collaborationGroupPreparation = vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: f.workspace.id, session_id: 'session-1', version: 2 as const, last_seq: 0 }))
  const messages = vi.fn(async (command: { operation: string }) => command.operation === 'pending_claim'
    ? { state: 'pending' as const, request_id: requestId }
    : command.operation === 'receipt' ? { state: 'recorded' as const, message_id: groupId, seq: 1 }
      : { state: 'acknowledged' as const })
  host.collaborationGroupMessages = messages
  const source = createScopedCollaborationSource(f.ctx, key => key, () => true)
  const session = { sessionId: SessionId('session-1') }
  f.composer.setDraft('hello')
  const outcome = await source.matchEnter?.(session, 'hello', new AbortController().signal, { attachments: 0 })
  const scoped = f.ctx.sessions.scope(session.sessionId)
  if (!outcome || typeof outcome !== 'object' || !('claim' in outcome) || !scoped) throw Error('missing group claim')
  expect(await outcome.claim.submit('', scoped, [])).toMatchObject({ kind: 'success', text: 'group.recorded' })
  expect(messages.mock.calls.map(([command]) => command.operation)).toEqual(['pending_claim', 'receipt'])
  f.composer.setDraft('')
  await vi.waitFor(() => { expect(messages.mock.calls.map(([command]) => command.operation)).toEqual([
    'pending_claim', 'receipt', 'pending_ack']) })
})

it('public reply and scoped Source owners ignore unknown Sessions and stale input lines', async () => {
  const f = await bench(true), signal = new AbortController().signal
  f.composer.setDraft('请检查登录问题')
  const reply = createCollaborationReplyMatcher(f.ctx, key => key, () => f.workspace.id)
  expect(await reply({ sessionId: SessionId('other') }, '请检查登录问题', signal, { attachments: 0 })).toBeUndefined()
  expect(await reply({ sessionId: SessionId('session-1') }, 'other line', signal, { attachments: 0 })).toBeUndefined()
  const source = createScopedCollaborationSource(f.ctx, key => key)
  expect(await source.matchEnter?.({ sessionId: SessionId('other') }, '请检查登录问题', signal, { attachments: 0 })).toBeUndefined()
  await f.pick('', '请检查登录问题')
  await expect(source.matchEnter?.({ sessionId: SessionId('session-1') }, 'other line', signal, { attachments: 0 }))
    .rejects.toThrow('submit.textOnlyV2')
})

it.each(['missing-pending', 'rejected-pending', 'changed-owner'] as const)
('retains a rejected scoped send when its pending projection is %s', async (mode) => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Host')
  await f.pick('', '请检查登录问题')
  const draft = f.composer.snapshot.draft
  f.submit.mockResolvedValueOnce({ ok: false, errorCode: 'unavailable', reconciliationRequired: false })
  if (mode === 'missing-pending') delete host.collaborationPending
  if (mode === 'rejected-pending') f.pending.mockRejectedValueOnce(Error('Main disconnected'))
  if (mode === 'changed-owner') f.pending.mockImplementationOnce(async (input) => {
    f.workspace.archived = true
    return pendingPage(input.source)
  })
  f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe(draft)
  expect(f.submit).toHaveBeenCalledTimes(1); expect(f.sink).not.toHaveBeenCalled()
})

it('does not mount v2 history when connected services exist but scope mode is disabled', async () => {
  const f = await bench(false, true, true)
  expect(f.ctx.slots.entries('conversation.input.dock').map(entry => entry.options.id)).toContain('slark-agent-tasks')
  expect(f.ctx.slots.entries('conversation.input.dock').map(entry => entry.options.id)).not.toContain('slark-collaboration-results')
  expect(f.sourceReads).not.toHaveBeenCalled()
})

it('refuses a legacy claim if scope mode is enabled between adjudication and send', async () => {
  const f = await bench(), host = window.__DSH_DESKTOP_HOST__
  if (!host) throw Error('missing Host')
  await f.pick('', '请检查')
  const outcome = await f.controller.adjudicate(f.composer.snapshot.draft.trim(), new AbortController().signal, { attachments: 0 })
  const scoped = f.ctx.sessions.scope(SessionId('session-1'))
  if (!scoped || !outcome || typeof outcome !== 'object' || !('claim' in outcome)) throw Error('missing legacy claim')
  host.collaborationScopeAvailable = true
  expect(await outcome.claim.submit('', scoped, [])).toMatchObject({ kind: 'error' })
  expect(f.invoke).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('refuses picking a directory candidate after the real Session scope is disposed', async () => {
  const f = await bench(true), source = createScopedCollaborationSource(f.ctx, key => key), session = { sessionId: SessionId('session-1') }
  const rows = await source.candidates(session, { query: '', position: 'inline', drilled: false, signal: new AbortController().signal })
  const candidate = rows[0]
  if (!candidate) throw Error('missing directory candidate')
  await f.closeSession()
  expect(source.onPick({ candidate, session, position: 'inline', via: 'menu', action: 'pick',
    span: { start: 0, end: 1, draftRev: f.composer.snapshot.draftRev } })).toBeUndefined()
  expect(f.submit).not.toHaveBeenCalled()
})

it.each(['malformed', 'other-workspace', 'other-origin'] as const)
('refuses extending a restored scoped selection whose existing reference is %s', async (mode) => {
  const f = await bench(true), source = createScopedCollaborationSource(f.ctx, key => key), session = { sessionId: SessionId('session-1') }
  await f.pick('', '请检查')
  const picked = f.composer.snapshot.occurrences[0]
  if (!picked) throw Error('missing picked Agent')
  const rows = await source.candidates(session, { query: '', position: 'inline', drilled: false, signal: new AbortController().signal })
  const candidate = rows[0]
  if (!candidate) throw Error('missing candidate')
  if (mode === 'other-origin') await appendScoped(f, 2, { original_source_id: '50000000-0000-4000-8000-000000000099' })
  else {
    const reference = JSON.parse(picked.ref) as PickedScopedReference
    f.composer.setDraft('')
    expect(f.composer.insertReference({ source: 'slark-agent', ref: mode === 'malformed' ? '{'
      : JSON.stringify({ ...reference, workspace_id: '50000000-0000-4000-8000-000000000099' }),
    label: picked.label, clipboardText: picked.clipboardText }, { start: 0, end: 0, draftRev: f.composer.snapshot.draftRev })).toBe(true)
  }
  expect(source.onPick({ candidate, session, position: 'inline', via: 'menu', action: 'pick',
    span: { start: 0, end: 1, draftRev: f.composer.snapshot.draftRev } })).toBeUndefined()
  expect(f.submit).not.toHaveBeenCalled()
})

it('preserves the original identity of a restored scoped chip without an original-source field', async () => {
  const f = await bench(true)
  await f.pick('', '请检查')
  const picked = f.composer.snapshot.occurrences[0]
  if (!picked) throw Error('missing Agent chip')
  const { original_source_id: _originalId, ...reference } = JSON.parse(picked.ref) as PickedScopedReference
  f.composer.setDraft('')
  expect(f.composer.insertReference({ source: picked.source, ref: JSON.stringify(reference), label: picked.label,
    clipboardText: picked.clipboardText }, { start: 0, end: 0, draftRev: f.composer.snapshot.draftRev })).toBe(true)
  const source = createScopedCollaborationSource(f.ctx, key => key), session = { sessionId: SessionId('session-1') }
  const rows = await source.candidates(session, { query: '', position: 'inline', drilled: false, signal: new AbortController().signal })
  const candidate = rows[0]
  if (!candidate) throw Error('missing directory candidate')
  const next = source.onPick({ candidate, session, position: 'inline', via: 'menu', action: 'pick',
    span: { start: 0, end: 1, draftRev: f.composer.snapshot.draftRev } })
  if (!next || typeof next !== 'object' || !('insert' in next)) throw Error('missing next scoped reference')
  expect(JSON.parse(next.insert.ref)).toMatchObject({ original_source_id: reference.source_id })
  const end = f.composer.snapshot.draft.length - picked.length + 1
  expect(f.composer.insertText('请检查', { start: end, end, draftRev: f.composer.snapshot.draftRev })).toBe(true)
  f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.snapshot.draft).toBe('') })
  expect(f.submit.mock.calls[0]?.[0].source_message_id).toBe(reference.source_id)
  expect(f.submit.mock.calls[0]?.[0].active_mentions[0]?.mention_id).toBe(reference.source_id)
})

it('declines ordinary references and refuses an Agent-only scoped draft without a task', async () => {
  const f = await bench(true), source = createScopedCollaborationSource(f.ctx, key => key)
  expect(f.composer.insertReference({ source: 'ordinary', ref: 'file', label: 'File', clipboardText: '@File' },
    { start: 0, end: 0, draftRev: f.composer.snapshot.draftRev })).toBe(true)
  expect(await source.matchEnter?.({ sessionId: SessionId('session-1') }, f.composer.snapshot.draft,
    new AbortController().signal, { attachments: 0 })).toBeUndefined()
  await f.pick('', '')
  const draft = f.composer.snapshot.draft
  f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe(draft)
  expect(f.submit).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('aborts a scoped send while reading its rejected submission projection', async () => {
  const f = await bench(true), controller = new AbortController()
  await f.pick('', '请检查')
  const outcome = await f.controller.adjudicate(f.composer.snapshot.draft.trim(), controller.signal, { attachments: 0 })
  const scoped = f.ctx.sessions.scope(SessionId('session-1'))
  if (!scoped || !outcome || typeof outcome !== 'object' || !('claim' in outcome)) throw Error('missing scoped claim')
  f.submit.mockResolvedValueOnce({ ok: false, errorCode: 'pending', reconciliationRequired: true })
  f.pending.mockImplementationOnce(async (input) => { controller.abort(); return pendingPage(input.source) })
  await expect(outcome.claim.submit('', scoped, [])).rejects.toThrow()
  expect(f.composer.snapshot.draft).not.toBe('')
  expect(f.submit).toHaveBeenCalledTimes(1); expect(f.sink).not.toHaveBeenCalled()
})

it('cancels the Session feed read of a passive reply without querying Main or consuming the draft', async () => {
  const f = await bench(true), controller = new AbortController()
  let release: ((value: Awaited<ReturnType<typeof f.sourceReads>>) => void) | undefined
  f.sourceReads.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
  f.composer.setDraft('请检查登录问题')
  const active = f.controller.adjudicate(f.composer.snapshot.draft, controller.signal, { attachments: 0 })
  onTestFinished(async () => { release?.({ ok: true, value: { items: [] } }); await active.catch(() => {}) })
  await vi.waitFor(() => { expect(f.sourceReads).toHaveBeenCalledTimes(1) })
  controller.abort(); await expect(active).rejects.toThrow()
  release?.({ ok: true, value: { items: [] } })
  expect(f.pending).not.toHaveBeenCalled(); expect(f.clarify).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
  expect(f.composer.snapshot.draft).toBe('请检查登录问题')
})

const rootTaskId = 'bfb432fd-a2a2-4cbd-b1dc-4648c8944081', rootTraceId = 'a'.repeat(32)
it('shows saved planning and refreshes original history when automatic execution is unavailable', async () => {
  const { composer, pick, submit, sink, invoke } = await bench(true)
  const host = window.__DSH_DESKTOP_HOST__!
  Reflect.set(host, 'collaborationPlanningAvailable', true)
  Reflect.set(host, 'collaborationExecutionAvailable', false)
  await pick('', '请检查登录问题')
  const admitted = vi.fn()
  window.addEventListener('dsh-slark-collaboration-admitted', admitted)
  onTestFinished(() => { window.removeEventListener('dsh-slark-collaboration-admitted', admitted) })
  submit.mockImplementation(async input => ({ ok: true, value: { source: {
    workspace_id: input.workspace_id, session_id: input.session_id,
    source_message_id: input.source_message_id, source_revision: input.source_revision },
  submission_state: 'planning_recorded', root_task_id: rootTaskId, root_trace_id: rootTraceId } } as never))
  composer.submit()
  await vi.waitFor(() => { expect(composer.snapshot.draft).toBe('') })
  expect(composer.notices.getSnapshot()?.text).toBe(`规划已保存，尚未开始执行。追踪编号：${rootTraceId}`)
  expect(admitted).toHaveBeenCalledTimes(1); expect(sink).not.toHaveBeenCalled(); expect(invoke).not.toHaveBeenCalled()
})
it('ordinary root-planning send dispatches its authorized frozen task without a panel action', async () => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__!
  host.collaborationPlanningAvailable = true
  host.collaborationExecutionAvailable = false
  const execute = vi.fn<NonNullable<typeof host.collaborationRootExecution>>(async request =>
    request.action === 'preview' ? { ok: true, rootTraceId, previewId: rootTaskId, executionEnabled: true,
      tasks: [{ taskId: rootTaskId, question: '请检查登录问题', agentName: agent.name, projectName: agent.project_name }] }
      : { ok: true, status: 'recorded' })
  host.collaborationRootExecution = execute
  f.submit.mockImplementation(async input => ({ ok: true, value: { source: {
    workspace_id: input.workspace_id, session_id: input.session_id,
    source_message_id: input.source_message_id, source_revision: input.source_revision },
  submission_state: 'planning_recorded', root_task_id: rootTaskId, root_trace_id: rootTraceId } }))
  await f.pick('', '请检查登录问题')
  f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.snapshot.draft).toBe('') })
  const sent = f.submit.mock.calls[0]![0]
  expect(execute.mock.calls.map(([request]) => request)).toEqual([
    { action: 'preview', source: { workspace_id: sent.workspace_id, session_id: sent.session_id,
      source_message_id: sent.source_message_id, source_revision: sent.source_revision } },
    { action: 'confirm', previewId: rootTaskId, taskId: rootTaskId },
  ])
  expect(f.composer.notices.getSnapshot()?.text).toBe(`任务已派发。追踪编号：${rootTraceId}`)
  expect(f.submit).toHaveBeenCalledTimes(1)
  expect(f.sink).not.toHaveBeenCalled(); expect(f.prompt).not.toHaveBeenCalled(); expect(f.invoke).not.toHaveBeenCalled()
})

it.each(['disabled', 'rejected', 'changed-bridge'] as const)('root dispatch reports %s without retaining a resendable draft', async (mode) => {
  const f = await bench(true), host = window.__DSH_DESKTOP_HOST__!
  host.collaborationPlanningAvailable = true
  host.collaborationExecutionAvailable = false
  const execute = vi.fn<NonNullable<typeof host.collaborationRootExecution>>(async (request) => {
    if (mode === 'changed-bridge') Reflect.set(window, '__DSH_DESKTOP_HOST__', { ...host })
    return request.action === 'preview' ? { ok: true, rootTraceId, previewId: rootTaskId, executionEnabled: mode !== 'disabled',
      tasks: [{ taskId: rootTaskId }] } : { ok: false }
  })
  host.collaborationRootExecution = execute
  f.submit.mockImplementation(async input => ({ ok: true, value: { source: {
    workspace_id: input.workspace_id, session_id: input.session_id,
    source_message_id: input.source_message_id, source_revision: input.source_revision },
  submission_state: 'planning_recorded', root_task_id: rootTaskId, root_trace_id: rootTraceId } }))
  await f.pick('', '请检查登录问题')
  f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.snapshot.draft).toBe('') })
  expect(f.composer.notices.getSnapshot()?.text).toBe(mode === 'disabled'
    ? `规划已保存，任务尚未全部派发。追踪编号：${rootTraceId}`
    : `规划已保存，派发结果待核对。请勿重复发送。追踪编号：${rootTraceId}`)
  expect(execute).toHaveBeenCalledTimes(mode === 'rejected' ? 2 : 1)
  expect(f.submit).toHaveBeenCalledTimes(1)
  expect(f.sink).not.toHaveBeenCalled(); expect(f.invoke).not.toHaveBeenCalled()
})

it.each(['accepted', 'bad-trace', 'extra-private', 'missing-root', 'changed-source', 'missing-value', 'null-value'] as const)(
  'root planning refuses %s replies and retains the original draft', async (change) => {
    const { composer, pick, submit, sink } = await bench(true)
    const host = window.__DSH_DESKTOP_HOST__!
    Reflect.set(host, 'collaborationPlanningAvailable', true)
    Reflect.set(host, 'collaborationExecutionAvailable', false)
    await pick('', '请检查登录问题')
    const draft = composer.snapshot.draft
    submit.mockImplementation(async (input) => {
      const value = { source: { workspace_id: input.workspace_id, session_id: input.session_id,
        source_message_id: input.source_message_id, source_revision: input.source_revision },
      submission_state: 'planning_recorded', root_task_id: rootTaskId, root_trace_id: rootTraceId }
      if (change === 'missing-value') return { ok: true } as never
      if (change === 'null-value') return { ok: true, value: null } as never
      if (change === 'accepted') value.submission_state = 'accepted'
      if (change === 'bad-trace') value.root_trace_id = '0'.repeat(32)
      if (change === 'missing-root') Reflect.deleteProperty(value, 'root_task_id')
      if (change === 'extra-private') Reflect.set(value, 'grant', 'private')
      if (change === 'changed-source') value.source.session_id = 'other'
      return { ok: true, value } as never
    })
    composer.submit()
    await vi.waitFor(() => { expect(composer.notices.getSnapshot()?.level).toBe('error') })
    expect(composer.snapshot.draft).toBe(draft); expect(sink).not.toHaveBeenCalled()
  })

it.each(['conversation.trajectory.external', 'slark.collaboration.history'] as const)(
  'YAML-loaded %s reads displayed audit and execution evidence without submitting work', async (slot) => {
    const f = await bench(true), bridge = window.__DSH_DESKTOP_HOST__
    if (!bridge) throw Error('missing Desktop fixture')
    bridge.collaborationPlanningAvailable = true
    const root = { root_task_id: rootTaskId, root_trace_id: rootTraceId, task_revision: '1', state_version: '1',
      state: 'active', intent_state: 'active' }
    const event = { event_id: 'settlement', root_seq: 1, task_revision: 1, type: 'execution_observed', phase: 'execution_succeeded',
      occurred_at: '2026-10-07T00:00:00.000Z', recorded_at: '2026-10-07T00:00:00.000Z',
      trace_context: { root_task_id: rootTaskId, root_trace_id: rootTraceId, task_revision: 1 } }
    const read = vi.fn<NonNullable<typeof bridge.collaborationRootExecution>>(async (request) => {
      if (request.action !== 'trace') throw Error('history cannot execute work')
      return { ok: true, value: { root, events: [event], next_after_seq: null, coverage: 'partial',
        ...(request.cursor.evidence ? { execution: { event_id: 'settlement', attempt_id: 'attempt', state: 'succeeded',
          digest: 'a'.repeat(64), events: [{ sequence: 1, observedAt: 0, type: 'file.completed', success: true }],
          next_after_sequence: null, provider_visibility: 'boundary_only' } } : {}) } }
    })
    bridge.collaborationRootExecution = read
    const original = { source: { workspace_id: f.workspace.id, session_id: 'session-1', source_message_id: 'first', source_revision: '1' },
      snapshot_digest: 'a'.repeat(64), original_message: '@Guide 原始任务' }
    f.originals.push(original)
    const entry = f.ctx.slots.entries(slot).find(e => slot === 'slark.collaboration.history'
    || e.options.id === 'slark-collaboration-trace')
    if (!entry?.inject) throw Error('missing readonly history registration')
    const bindings = Reflect.apply(entry.inject, undefined, [SessionId('session-1')]) as CollaborationResultsInjected
    if (!bindings.traceAction || !bindings.traceEvidenceAction) throw Error('missing readonly trajectory commands')
    await bindings.hooks.slarkResults.refresh()
    await bindings.traceEvidenceAction(original.snapshot_digest, 'settlement')
    expect(read).not.toHaveBeenCalled()
    await bindings.traceAction(original.snapshot_digest)
    expect(bindings.hooks.slarkResults.getSnapshot().groups[0]?.trace?.page?.root.root_trace_id).toBe(rootTraceId)
    await bindings.traceEvidenceAction(original.snapshot_digest, 'settlement')
    expect(read.mock.calls.map(([request]) => request)).toEqual([
      { action: 'trace', source: original.source, cursor: { after_seq: 0, limit: 20 } },
      { action: 'trace', source: original.source, cursor: { after_seq: 0, limit: 20, evidence: { event_id: 'settlement', after_sequence: 0 } } },
    ])
    expect(bindings.hooks.slarkResults.getSnapshot().groups[0]?.trace?.execution?.page?.events)
      .toEqual([{ sequence: 1, observedAt: 0, type: 'file.completed', success: true }])
    expect(f.submit).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled(); expect(f.prompt).not.toHaveBeenCalled()
    expect(f.invoke).not.toHaveBeenCalled()
  })
it.each([false,true])('retained root drafts use recovery after root rollout closes, legacy execution=%s',async(legacy)=>{
  const { composer,pick,submit,sink,invoke }=await bench(true)
  const host=window.__DSH_DESKTOP_HOST__!
  Reflect.set(host,'collaborationPlanningAvailable',true)
  await pick('','请检查登录问题')
  const draft=composer.snapshot.draft
  const recovered=vi.fn(async(input:DesktopCollaborationSourceInput)=>({ ok:true as const,value:{ source:{ workspace_id:input.workspace_id,session_id:input.session_id,source_message_id:input.source_message_id,source_revision:input.source_revision },submission_state:'planning_recorded' as const,root_task_id:rootTaskId,root_trace_id:rootTraceId } }))
  Reflect.set(host,'collaborationRecover',recovered)
  Reflect.set(host,'collaborationPlanningAvailable',false)
  Reflect.set(host,'collaborationScopeAvailable',legacy)
  Reflect.set(host,'collaborationExecutionAvailable',legacy)
  composer.submit()
  await vi.waitFor(()=>{expect(composer.snapshot.draft).toBe('')})
  expect(recovered).toHaveBeenCalledTimes(1)
  expect(recovered.mock.calls[0]?.[0].original_message).toBe(draft)
  expect(composer.notices.getSnapshot()?.text).toContain(rootTraceId)
  expect(submit).not.toHaveBeenCalled();expect(sink).not.toHaveBeenCalled();expect(invoke).not.toHaveBeenCalled()
})

it.each(['missing','rejected','bad-receipt'] as const)('closed-root recovery retains the original draft when %s',async(mode)=>{
  const { composer,pick,submit,sink }=await bench(true),host=window.__DSH_DESKTOP_HOST__!
  Reflect.set(host,'collaborationPlanningAvailable',true)
  await pick('','请检查登录问题')
  const draft=composer.snapshot.draft,ref=composer.snapshot.occurrences[0]?.ref
  Reflect.set(host,'collaborationPlanningAvailable',false)
  if(mode!=='missing')Reflect.set(host,'collaborationRecover',vi.fn(async()=>mode==='rejected'?{ ok:false,errorCode:'missing',reconciliationRequired:true }:{ ok:true,value:{ submission_state:'accepted' } }))
  composer.submit()
  await vi.waitFor(()=>{expect(composer.notices.getSnapshot()?.level).toBe('error')})
  expect(composer.snapshot.draft).toBe(draft);expect(composer.snapshot.occurrences[0]?.ref).toBe(ref)
  expect(submit).not.toHaveBeenCalled();expect(sink).not.toHaveBeenCalled()
})

it('routes task confirmation and expired-preview consumption through the YAML-loaded original Session binding', async () => {
  const f = await bench(true)
  const bridge = window.__DSH_DESKTOP_HOST__
  if (!bridge) throw Error('missing Desktop fixture')
  bridge.collaborationPlanningAvailable = true
  const execution = vi.fn<NonNullable<typeof bridge.collaborationRootExecution>>(async request =>
    request.action === 'preview' ? { ok:true,previewId:'main-preview',rootTraceId:'b'.repeat(32),executionEnabled:true,
      tasks:[{ taskId:'task',question:'Do the displayed work',agentName:'Guide',projectName:'Project' }] }
      : { ok:true,status:'recorded' })
  bridge.collaborationRootExecution = execution
  const original = { source:{ workspace_id:f.workspace.id,session_id:'session-1',source_message_id:'first',source_revision:'1' },
    snapshot_digest:'a'.repeat(64),original_message:'@Guide 原始任务' }
  f.originals.push(original)
  const entry=f.ctx.slots.entries('slark.collaboration.history')[0]
  if(!entry?.inject) throw Error('missing results registration')
  const value: unknown=Reflect.apply(entry.inject,undefined,[SessionId('session-1')])
  if(!value || typeof value!=='object' || !('executionAction' in value) || typeof value.executionAction!=='function') throw Error('missing command')
  const bindings=value as CollaborationResultsInjected
  await bindings.hooks.slarkResults.refresh()
  expect(execution).not.toHaveBeenCalled()
  await bindings.executionAction(original.snapshot_digest)
  expect(execution).toHaveBeenCalledWith({ action:'preview',source:original.source })
  await bindings.executionAction(original.snapshot_digest,'task')
  expect(execution).toHaveBeenLastCalledWith({ action:'confirm',previewId:'main-preview',taskId:'task' })
  expect(bindings.hooks.slarkResults.getSnapshot().groups[0]?.execution?.outcomes?.task).toBe('recorded')
  const deliveries = f.deliveries.getMockImplementation()!
  f.deliveries.mockImplementation(async (input) => {
    const result = await deliveries(input)
    return { ...result, value: { deliveries: result.value.deliveries.map(reply => ({ ...reply, task_id: 'task' })) } }
  })
  await bindings.hooks.slarkResults.refresh()
  execution.mockResolvedValueOnce({ ok: false, errorCode: 'collaboration_execution_preview_expired', reconciliationRequired: false })
    .mockResolvedValueOnce({ ok: true, previewId: 'fresh-preview', rootTraceId: 'b'.repeat(32), executionEnabled: true,
      tasks: [{ taskId: 'task', question: 'Do the displayed work', agentName: 'Guide', projectName: 'Project' }] })
    .mockResolvedValueOnce({ ok: true, rootTraceId: 'b'.repeat(32), consumptionAcknowledged: true, status: 'context_applied', continuationObserved: true })
  await bindings.consumptionAction?.(original.snapshot_digest, 'delivery-v2')
  expect(execution.mock.calls.slice(-3).map(([request]) => request.action)).toEqual(['consume', 'preview', 'consume'])
  expect(execution).toHaveBeenLastCalledWith({ action: 'consume', previewId: 'fresh-preview', taskId: 'task', deliveryId: 'delivery-v2' })
  expect(bindings.hooks.slarkResults.getSnapshot().groups[0]?.execution).toMatchObject({ outcomes: { task: 'recorded' }, consumptions: { 'delivery-v2': 'continued' } })
  expect(f.submit).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
  const plugin=[...f.ctx.loader.entries()].find(item=>item.options.name==='composer-test:source')
  if(!plugin?.fiber) throw Error('missing loaded source')
  await plugin.fiber.dispose()
  await bindings.executionAction(original.snapshot_digest,'task')
  await bindings.consumptionAction?.(original.snapshot_digest,'delivery')
  expect(execution).toHaveBeenCalledTimes(5)
})

it('keeps the scoped draft when its Host disappears before submission', async () => {
  const f = await bench(true)
  await f.pick('', '检查代码；')
  const draft = f.composer.snapshot.draft
  Reflect.deleteProperty(window, '__DSH_DESKTOP_HOST__')
  f.composer.submit()
  await vi.waitFor(() => { expect(f.composer.notices.getSnapshot()?.level).toBe('error') })
  expect(f.composer.snapshot.draft).toBe(draft)
  expect(f.submit).not.toHaveBeenCalled()
  expect(f.sink).not.toHaveBeenCalled()
})

it('YAML-loaded trajectory and dock share the original Source model and unload their registrations', async () => {
  const f = await bench(true)
  const dock = f.ctx.slots.entries('conversation.chat.timeline')[0]
  const trace = f.ctx.slots.entries('conversation.trajectory.external').find(e => e.options.id === 'slark-collaboration-trace')
  expect(trace).toBeDefined()
  const a = Reflect.apply(dock!.inject!, undefined, [SessionId('session-1')]) as CollaborationResultsInjected
  const b = Reflect.apply(trace!.inject!, undefined, [SessionId('session-1')]) as CollaborationResultsInjected
  expect(b.hooks.slarkResults).toBe(a.hooks.slarkResults)
  expect(typeof b.traceAction).toBe('function')
  await f.pick('', '请检查登录问题'); f.composer.submit()
  await vi.waitFor(() => { expect(f.originals).toHaveLength(1) })
  await b.hooks.slarkResults.refresh()
  expect(b.hooks.slarkResults.getSnapshot().groups[0]?.original.original_message).toContain('请检查登录问题')
  const conversation = f.ctx.uiConversation.binding(SessionId('session-1'))
  const stop = conversation.snapshot.subscribe(() => {})
  onTestFinished(stop)
  await vi.waitFor(() => { expect(conversation.snapshot.getSnapshot().activeTargets.has('trajectory')).toBe(true) })
  const slots = f.ctx.slots
  const plugin = [...f.ctx.loader.entries()].find(item => item.options.name === 'composer-test:source')
  if (!plugin?.fiber) throw Error('missing Slark plugin')
  await plugin.fiber.dispose()
  expect(slots.entries('conversation.trajectory.external')).toEqual([])
  await vi.waitFor(() => { expect(conversation.snapshot.getSnapshot().activeTargets.has('trajectory')).toBe(false) })
})


it('inserts a directory-selected scoped Agent into the existing composer without sending', async () => {
  const f = await bench(true)
  const entry = f.ctx.slots.entries('conversation.input.toolbar').find(item => item.options.id === 'slark-project-scope')
  if (!entry?.inject) throw Error('missing scope panel')
  const bindings = Reflect.apply(entry.inject, undefined, [SessionId('session-1')]) as ProjectScopeInjected
  await bindings.refreshScope()
  f.composer.setDraft('请检查这个方案：')
  expect(typeof Reflect.get(bindings, 'insertAgent')).toBe('function')
  const model = bindings.hooks.slarkScope, focus = vi.spyOn(f.composer, 'focus')
  const insert = vi.spyOn(bindings, 'insertAgent')
  const props: Parameters<typeof ProjectScopePanel>[0] = { ...panelRuntime('session-1'), ...bindings, renderSlot: () => null,
    useInput: selector => selector(useSyncExternalStore(
      listener => f.composer.state.subscribe(listener), () => f.composer.state.getSnapshot())),
    inputActions: f.composer.actions, t: dockTranslate,
    useSlarkScope: selector => selector(useSyncExternalStore(model.subscribe, model.getSnapshot)) }
  const view = render(createElement(ProjectScopePanel, props))
  onTestFinished(() => { view.unmount() })
  await vi.waitFor(() => { expect(within(view.container).getByTestId<HTMLButtonElement>('slark-scope-mention-project-1-agent-1').disabled).toBe(false) })
  await vi.waitFor(() => { expect(model.agentForMention(agent.project_id, agent.agent_id)).toBeDefined() })
  const capture = vi.spyOn(f.composer.actions, 'captureInsertion')
  const edit = vi.spyOn(f.composer, 'insertReference')
  fireEvent.click(within(view.container).getByTestId('slark-scope-mention-project-1-agent-1'))
  expect(capture).toHaveBeenCalledOnce()
  expect(edit).toHaveBeenCalledOnce()
  expect(insert).toHaveReturnedWith(true)
  expect(focus).toHaveBeenCalledTimes(1)
  expect(f.composer.snapshot.draft).toBe('请检查这个方案：@Guide · 项目空间 ')
  expect(f.composer.snapshot.occurrences).toHaveLength(1)
  const reference: unknown = JSON.parse(f.composer.snapshot.occurrences[0]?.ref ?? '')
  expect(reference).toMatchObject({ project_id: agent.project_id, agent_id: agent.agent_id })
  await expect(`draft=${JSON.stringify(f.composer.snapshot.draft)}\nmention=${f.composer.snapshot.occurrences[0]?.label}\ncollaboration-submissions=${f.submit.mock.calls.length}\nordinary-model-prompts=${f.prompt.mock.calls.length}\n`).toMatchFileSnapshot(join(process.cwd(), 'packages/client/ui-slark-agent/tests/expected/directory-mentions.expected.txt'))
  expect(f.submit).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled(); expect(f.prompt).not.toHaveBeenCalled()
})


it.each(['unknown-project', 'unknown-agent', 'unavailable', 'scope-cleared', 'stale-draft', 'archived', 'moved', 'bridge-changed', 'session-closed', 'scope-missing', 'plugin-closed', 'claimed', 'scope-only', 'mode-closed', 'invalid-span'] as const)(
  'directory insertion preserves the draft and never sends when %s', async (mode) => {
    const f = await bench(true, true, true, mode !== 'scope-only')
    const entry = f.ctx.slots.entries('conversation.input.toolbar').find(item => item.options.id === 'slark-project-scope')
    if (!entry?.inject) throw Error('missing scope panel')
    const bindings = Reflect.apply(entry.inject, undefined, [SessionId('session-1')]) as ProjectScopeInjected
    await bindings.refreshScope()
    f.composer.setDraft('保留这个草稿')
    let span = f.composer.actions.captureInsertion()
    let projectId = agent.project_id, agentId = agent.agent_id
    if (mode === 'unknown-project') projectId = 'not-selected'
    if (mode === 'unknown-agent') agentId = 'not-loaded'
    if (mode === 'unavailable') {
      await bindings.applyScope([agent.project_id, 'stopped-project'])
      projectId = 'stopped-project'; agentId = 'stopped-agent'
    }
    if (mode === 'scope-cleared') await bindings.applyScope([])
    if (mode === 'stale-draft') f.composer.setDraft('用户的新草稿')
    if (mode === 'archived') f.workspace.archived = true
    if (mode === 'moved') f.workspace.id = '48c7c5cb-38fc-466f-9d92-89cc49f84051'
    if (mode === 'bridge-changed') Reflect.set(window, '__DSH_DESKTOP_HOST__', { ...window.__DSH_DESKTOP_HOST__ })
    if (mode === 'mode-closed' && window.__DSH_DESKTOP_HOST__) window.__DSH_DESKTOP_HOST__.collaborationExecutionAvailable = false
    if (mode === 'invalid-span') span = { ...span, start: -1, end: -1 }
    if (mode === 'session-closed') await f.closeSession()
    if (mode === 'scope-missing') vi.spyOn(f.ctx.sessions, 'scope').mockReturnValue(undefined)
    if (mode === 'plugin-closed') {
      const plugin = [...f.ctx.loader.entries()].find(item => item.options.name === 'composer-test:source')
      await plugin?.fiber?.dispose()
    }
    if (mode === 'claimed') {
      f.composer.setDraft('')
      expect(f.composer.beginCommand({ name: 'other', token: '/other ', submit: async () => ({ kind: 'success' }) }, f.composer.actions.captureInsertion())).toBe(true)
      expect(f.composer.snapshot.phase).toBe('claimed')
      span = f.composer.actions.captureInsertion()
    }
    const draft = f.composer.snapshot.draft
    expect(bindings.insertAgent(projectId, agentId, span)).toBe(false)
    expect(f.composer.snapshot.draft).toBe(draft)
    expect(f.composer.snapshot.occurrences).toHaveLength(0)
    expect(f.submit).not.toHaveBeenCalled(); expect(f.invoke).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
  })

it('directory picks share the original Source with an existing structured Agent mention', async () => {
  const f = await bench(true)
  await f.pick('', '检查交互；')
  const entry = f.ctx.slots.entries('conversation.input.toolbar').find(item => item.options.id === 'slark-project-scope')
  if (!entry?.inject) throw Error('missing scope panel')
  const bindings = Reflect.apply(entry.inject, undefined, [SessionId('session-1')]) as ProjectScopeInjected
  await bindings.refreshScope()
  expect(bindings.insertAgent(agent.project_id, agent.agent_id, f.composer.actions.captureInsertion())).toBe(true)
  const refs = f.composer.snapshot.occurrences.map(item => JSON.parse(item.ref) as { source_id: string; original_source_id: string })
  expect(refs).toHaveLength(2)
  expect(refs[0]?.source_id).not.toBe(refs[1]?.source_id)
  expect(refs[0]?.original_source_id).toBe(refs[1]?.original_source_id)
  expect(f.submit).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it('opens one real sidebar page from the YAML launcher and removes its type and history slot on unload', async () => {
  const f = await bench(true), id = SessionId('session-1')
  const entry = f.ctx.slots.entries('conversation.input.toolbar').find(item => item.options.id === 'slark-project-scope')
  if (!entry?.inject) throw Error('missing scope launcher')
  const bindings = Reflect.apply(entry.inject, undefined, [id]) as ProjectScopeInjected & ScopeLauncherInjected
  f.composer.setDraft('保留聊天草稿')
  bindings.openCollaboration(); bindings.openCollaboration()
  const tabs = f.ctx.sidebarRight.tabsIn(id).filter(tab => tab.kind === 'slark-collaboration')
  expect(tabs).toHaveLength(1)
  expect(tabs[0]?.title).toBe('Slark 协同')
  const definition = f.ctx.sidebarRightTabs.get('slark-collaboration')
  const guide = definition?.guide?.[0]
  if (!guide?.title || !guide.description) throw Error('missing collaboration guide')
  expect(guide.icon).toBeDefined()
  expect(guide.title()).toBe('Slark 协同')
  expect(guide.description()).toContain('@Agent')
  expect(f.ctx.slots.entries('conversation.input.dock').map(item => item.options.id)).toEqual([
    'slark-collaboration-activity',
  ])
  expect(f.ctx.slots.entries('slark.collaboration.history')).toHaveLength(1)
  const panel = f.ctx.slots.entries('sidebar.right.pane.tab').find(item => item.options.key === definition?.id)
  if (!panel?.inject) throw Error('missing collaboration page')
  const injectPanel = panel.inject
  expect(Reflect.apply(injectPanel, undefined, [id])).toBe(bindings)
  expect(f.composer.snapshot.draft).toBe('保留聊天草稿')
  expect(f.submit).not.toHaveBeenCalled(); expect(f.prompt).not.toHaveBeenCalled()
  const plugin = [...f.ctx.loader.entries()].find(item => item.options.name === 'composer-test:source')
  await plugin?.fiber?.dispose()
  expect(f.ctx.sidebarRightTabs.get('slark-collaboration')).toBeUndefined()
  expect(f.ctx.slots.entries('slark.collaboration.history')).toHaveLength(0)
  bindings.openCollaboration()
  expect(f.ctx.sidebarRight.tabsIn(id).filter(tab => tab.kind === 'slark-collaboration')).toHaveLength(1)
  expect(() => { Reflect.apply(injectPanel, undefined, [id]) }).toThrow('collaboration_view_closed')
})

it('does not open another Session from a stale collaboration launcher', async () => {
  const f = await bench(true), id = SessionId('session-1')
  const entry = f.ctx.slots.entries('conversation.input.toolbar').find(item => item.options.id === 'slark-project-scope')
  if (!entry?.inject) throw Error('missing scope launcher')
  const bindings = Reflect.apply(entry.inject, undefined, [id]) as ScopeLauncherInjected
  const opened = vi.spyOn(f.ctx.sidebarRight, 'openTab')
  f.showSidebar(SessionId('other'))
  bindings.openCollaboration()
  expect(opened).not.toHaveBeenCalled()
})

it.each(['missing', 'closed'] as const)('refuses a collaboration page without a live Session owner (%s)', async (mode) => {
  const f = await bench(true)
  const entry = f.ctx.slots.entries('conversation.input.toolbar').find(item => item.options.id === 'slark-project-scope')
  if (!entry?.inject) throw Error('missing scope launcher')
  const injectLauncher = entry.inject
  const bindings = Reflect.apply(injectLauncher, undefined, [SessionId('session-1')]) as ProjectScopeInjected
  await bindings.refreshScope()
  if (mode === 'closed') {
    await f.closeSession()
    expect(bindings.hooks.slarkScope.agentForMention(agent.project_id, agent.agent_id)).toBeUndefined()
  }
  const id = SessionId(mode === 'missing' ? 'missing' : 'session-1')
  expect(() => { Reflect.apply(injectLauncher, undefined, [id]) }).toThrow('collaboration_view_closed')
  expect(f.composer.snapshot.draft).toBe('')
  expect(f.submit).not.toHaveBeenCalled(); expect(f.prompt).not.toHaveBeenCalled()
})

it.each([false, true])('replaces the sidebar scope model when the same Session receives a new Controller owner (previous live=%s)', async (keepPrevious) => {
  const f = await bench(true), id = SessionId('session-1')
  const entry = f.ctx.slots.entries('conversation.input.toolbar').find(item => item.options.id === 'slark-project-scope')
  if (!entry?.inject) throw Error('missing scope launcher')
  const first = Reflect.apply(entry.inject, undefined, [id]) as ProjectScopeInjected
  await first.refreshScope()
  const closePrevious = await f.rebind(keepPrevious)
  const next = Reflect.apply(entry.inject, undefined, [id]) as ProjectScopeInjected
  expect(next.hooks.slarkScope).not.toBe(first.hooks.slarkScope)
  expect(first.hooks.slarkScope.agentForMention(agent.project_id, agent.agent_id)).toBeUndefined()
  expect(first.insertAgent(agent.project_id, agent.agent_id, f.composer.actions.captureInsertion())).toBe(false)
  await next.refreshScope()
  expect(next.hooks.slarkScope.getSnapshot().scope?.selected_project_ids).toEqual([agent.project_id])
  await closePrevious()
  expect(Reflect.apply(entry.inject, undefined, [id])).toBe(next)
  expect(next.hooks.slarkScope.getSnapshot().scope?.selected_project_ids).toEqual([agent.project_id])
})


it('publishes YAML-owned timeline records only while viewed, keeps ordinary events empty and clears on plugin removal', async () => {
  const f = await bench(true), id = SessionId('session-1')
  const entry = f.ctx.slots.entries('conversation.chat.timeline')[0]
  if (!entry?.inject) throw Error('missing timeline registration')
  const bindings = Reflect.apply(entry.inject, undefined, [id]) as CollaborationResultsInjected
  const model = bindings.hooks.slarkResults
  const original = { source: { workspace_id: f.workspace.id, session_id: id, source_message_id: 'original', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · Project original',
    timeline_position: { after_sequence: null, local_order: '1' } }
  f.sourceReads.mockImplementation(async () => ({ ok: true, value: { items: [original] } }))
  const records = f.chatTimeline.source(id), changed = vi.fn(), off = records.subscribe(changed)
  const conversation = f.ctx.uiConversation.binding(id), stopActivity = conversation.snapshot.subscribe(() => {})
  await vi.waitFor(() => { expect(records.getSnapshot()).toEqual([
    { recordId: original.snapshot_digest, afterSequence: null, localOrder: '1' },
  ]) })
  const before = records.getSnapshot()
  await model.refresh()
  expect(records.getSnapshot()).toBe(before)
  expect(conversation.snapshot.getSnapshot().activeTargets.has('slark-collaboration')).toBe(true)
  expect(f.ctx.sessions.binding(id)!.eventSource.getSnapshot().entries).toEqual([])
  await bindings.loadSources(); await bindings.loadReplies(original.snapshot_digest)
  await bindings.executionAction(original.snapshot_digest, 'task', true)
  f.sourceReads.mockImplementation(async () => ({ ok: true, value: { items: [{ ...original, timeline_position: null }] } }))
  await model.refresh()
  expect(records.getSnapshot()).toEqual([])
  await model.refresh()
  expect(model.getSnapshot().groups[0]?.original.timeline_position).toBeNull()
  expect(f.submit).not.toHaveBeenCalled(); expect(f.prompt).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
  off(); stopActivity()
  const plugin = [...f.ctx.loader.entries()].find(item => item.options.name === 'composer-test:source')
  if (!plugin?.fiber) throw Error('missing Slark plugin')
  await plugin.fiber.dispose()
  expect(records.getSnapshot()).toEqual([])
  expect(() => { Reflect.apply(entry.inject!, undefined, [id]) }).toThrow('collaboration_view_closed')
})


it('rebinds collaboration activity and readonly history when the same Session receives a fresh Controller scope', async () => {
  const f = await bench(true), id = SessionId('session-1')
  const entry = f.ctx.slots.entries('conversation.chat.timeline')[0]
  if (!entry?.inject) throw Error('missing timeline registration')
  const before = Reflect.apply(entry.inject, undefined, [id]) as CollaborationResultsInjected
  await f.rebind()
  const after = Reflect.apply(entry.inject, undefined, [id]) as CollaborationResultsInjected
  expect(after).not.toBe(before)
  expect(after.hooks.slarkResults).not.toBe(before.hooks.slarkResults)
  await before.hooks.slarkResults.refresh()
  expect(f.sourceReads).not.toHaveBeenCalled()
  await after.hooks.slarkResults.refresh()
  expect(f.sourceReads).toHaveBeenCalledOnce()
  expect(f.submit).not.toHaveBeenCalled(); expect(f.prompt).not.toHaveBeenCalled()
})

it('restores old and multi-target replies through the YAML registrant without dispatching another task', async () => {
  const f = await bench(true), id = SessionId('session-1')
  const originals = ['new', 'old'].map((message, index) => ({
    source: { workspace_id: f.workspace.id, session_id: id, source_message_id: message, source_revision: '1' },
    snapshot_digest: String(index + 1).repeat(64), original_message: `@Guide · Project ${message}`,
    timeline_position: { after_sequence: null, local_order: String(2 - index) },
  }))
  f.sourceReads.mockResolvedValue({ ok: true, value: { items: originals } })
  const projections = originals.map(original => ({ ok: true, value: {
    deliveries: (original === originals[0] ? ['A', 'B'] : ['old']).map(target => ({
      delivery_id: `${original.source.source_message_id}-${target}`, invocation_id: `invocation-${target}`,
      delivery_state: 'delivered', delivery_state_version: '2', source_locator: original.source,
      source_snapshot_digest: original.snapshot_digest, execution_state: 'succeeded', invocation_state_version: '3',
      target_display_snapshot: { agent_name: 'Guide', project_name: target }, answer: `answer-${target}`,
    })),
  } }))
  const releases: Array<() => void> = []
  f.deliveries.mockImplementation(async (input) => {
    await new Promise<void>((resolve) => { releases.push(resolve) })
    return projections[originals.findIndex(item => item.source.source_message_id === input.source.source_message_id)]!
  })
  const entry = f.ctx.slots.entries('conversation.chat.timeline')[0]
  if (!entry?.inject) throw Error('missing timeline registration')
  const bindings = Reflect.apply(entry.inject, undefined, [id]) as CollaborationResultsInjected
  const model = bindings.hooks.slarkResults, read = model.refresh()
  onTestFinished(async () => { releases.forEach((release) => { release() }); await read })
  await vi.waitFor(() => { expect(releases).toHaveLength(2) })
  expect(model.getSnapshot()).toMatchObject({ phase: 'loading', groups: [
    { original: originals[0], replies: [], phase: 'loading' }, { original: originals[1], replies: [], phase: 'loading' },
  ] })
  releases.shift()!()
  await vi.waitFor(() => { expect(model.getSnapshot().groups[0]?.replies.map(reply => reply.answer)).toEqual(['answer-A', 'answer-B']) })
  expect(model.getSnapshot().phase).toBe('loading')
  expect(model.getSnapshot().groups[1]?.replies).toEqual([])
  releases.splice(0).forEach((release) => { release() })
  await read
  expect(model.getSnapshot().groups.map(group => group.original.source.source_message_id)).toEqual(['new', 'old'])
  expect(model.getSnapshot().groups.flatMap(group => group.replies.map(reply => reply.answer)))
    .toEqual(['answer-A', 'answer-B', 'answer-old'])
  // Later automatic reads retain the same immutable reply identities and require no new submission.
  f.deliveries.mockImplementation(async input =>
    projections[originals.findIndex(item => item.source.source_message_id === input.source.source_message_id)]!)
  const props: Parameters<typeof CollaborationTimeline>[0] = {
    ...dockRuntime(id), recordId: null, t: dockTranslate,
    useSlarkResults: selector => selector(useSyncExternalStore(model.subscribe, model.getSnapshot)),
    loadSources: () => bindings.loadSources(), loadReplies: digest => bindings.loadReplies(digest),
    executionAction: (digest, taskId, reconcile) => bindings.executionAction(digest, taskId, reconcile),
  }
  const view = render(createElement('div', undefined, ...originals.map(original =>
    createElement(CollaborationTimeline, { ...props, key: original.snapshot_digest, recordId: original.snapshot_digest }))))
  onTestFinished(() => { view.unmount() })
  expect(view.container.querySelectorAll('[data-testid=slark-timeline-original]')).toHaveLength(2)
  expect(view.container.querySelectorAll('[data-testid=slark-timeline-reply]')).toHaveLength(3)
  expect(view.container.textContent).toMatch(/Guide · A.*answer-A.*Guide · B.*answer-B.*answer-old/s)
  await expect(`${view.container.textContent}\n`).toMatchFileSnapshot(join(process.cwd(),
    'packages/client/ui-slark-agent/tests/expected/history-recovery.expected.txt'))
  expect(f.submit).not.toHaveBeenCalled(); expect(f.prompt).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
})

it.each(['source', 'empty', 'read-error'] as const)('loads %s collaboration history from the blank Conversation composer before mounting Chat or the sidebar', async (mode) => {
  const f = await bench(true), id = SessionId('session-1')
  const original = { source: { workspace_id: f.workspace.id, session_id: id, source_message_id: 'original', source_revision: '1' },
    snapshot_digest: 'a'.repeat(64), original_message: '@Guide · Project original',
    timeline_position: { after_sequence: null, local_order: '1' } }
  f.sourceReads.mockImplementation(async () => {
    if (mode === 'read-error') throw Error('history unavailable')
    return { ok: true, value: { items: mode === 'source' ? [original] : [] } }
  })
  const conversation = f.ctx.uiConversation.binding(id)
  const off = conversation.snapshot.subscribe(() => {})
  onTestFinished(off)
  // A blank Conversation mounts its composer but refuses the Chat view until an independent activity is observed.
  for (const entry of [...f.ctx.slots.entries('conversation.input.dock'), ...f.ctx.slots.entries('conversation.input.toolbar')]) {
    if (entry.inject) Reflect.apply(entry.inject, undefined, [id])
    if (entry.options.id === 'slark-collaboration-activity') {
      const component = entry.component
      if (typeof component !== 'function') throw Error('missing collaboration activity component')
      expect(Reflect.apply(component, undefined, [dockRuntime(id)])).toBeNull()
    }
  }
  await vi.waitFor(() => { expect(f.sourceReads).toHaveBeenCalled() })
  await vi.waitFor(() => {
    expect(conversation.snapshot.getSnapshot().activeTargets.has('slark-collaboration')).toBe(mode !== 'empty')
  })
  const records = f.chatTimeline.source(id)
  const offRecords = records.subscribe(() => {})
  onTestFinished(offRecords)
  expect(records.getSnapshot()).toEqual(mode === 'source'
    ? [{ recordId: original.snapshot_digest, afterSequence: null, localOrder: '1' }] : [])
  if (mode === 'source') {
    const entry = f.ctx.slots.entries('conversation.chat.timeline')[0]
    if (!entry?.inject) throw Error('missing timeline registration')
    const bindings = Reflect.apply(entry.inject, undefined, [id]) as CollaborationResultsInjected
    const model = bindings.hooks.slarkResults
    const props: Parameters<typeof CollaborationTimeline>[0] = {
      ...dockRuntime(id), recordId: original.snapshot_digest, t: dockTranslate,
      useSlarkResults: selector => selector(useSyncExternalStore(model.subscribe, model.getSnapshot)),
      loadSources: () => bindings.loadSources(), loadReplies: digest => bindings.loadReplies(digest),
      executionAction: (digest, taskId, reconcile) => bindings.executionAction(digest, taskId, reconcile),
    }
    const view = render(createElement(CollaborationTimeline, props))
    onTestFinished(() => { view.unmount() })
    await expect(`${view.container.textContent}\n`).toMatchFileSnapshot(join(process.cwd(),
      'packages/client/ui-slark-agent/tests/expected/blank-conversation-collaboration.expected.txt'))
  }
  expect(f.ctx.sessions.binding(id)!.eventSource.getSnapshot().entries).toEqual([])
  expect(f.submit).not.toHaveBeenCalled(); expect(f.prompt).not.toHaveBeenCalled(); expect(f.sink).not.toHaveBeenCalled()
  const plugin = [...f.ctx.loader.entries()].find(item => item.options.name === 'composer-test:source')
  if (!plugin?.fiber) throw Error('missing Slark plugin')
  await plugin.fiber.dispose()
  expect(records.getSnapshot()).toEqual([])
  expect(conversation.snapshot.getSnapshot().activeTargets.has('slark-collaboration')).toBe(false)
})

it('releases composer-initialized history observers when its Session Controller closes without another view mount', async () => {
  const f = await bench(true), id = SessionId('session-1')
  const originalObservers = f.workspace.subscribers
  const conversation = f.ctx.uiConversation.binding(id)
  const off = conversation.snapshot.subscribe(() => {})
  onTestFinished(off)
  for (const entry of [...f.ctx.slots.entries('conversation.input.dock'), ...f.ctx.slots.entries('conversation.input.toolbar')]) {
    if (entry.inject) Reflect.apply(entry.inject, undefined, [id])
  }
  await vi.waitFor(() => { expect(f.sourceReads).toHaveBeenCalled() })
  expect(f.workspace.subscribers).toBe(originalObservers + 3)
  await f.closeSession()
  expect(f.workspace.subscribers).toBe(0)
  expect(f.chatTimeline.source(id).getSnapshot()).toEqual([])
  expect(f.submit).not.toHaveBeenCalled(); expect(f.prompt).not.toHaveBeenCalled()
})

it('refuses history for absent or closed Session Controllers and replaces a retained previous Controller without keeping its observers', async () => {
  const f = await bench(true), id = SessionId('session-1')
  const entry = f.ctx.slots.entries('conversation.chat.timeline')[0]
  if (!entry?.inject) throw Error('missing timeline registration')
  const inject = entry.inject
  expect(() => { Reflect.apply(inject, undefined, [SessionId('absent')]) }).toThrow('collaboration_view_closed')
  const before = Reflect.apply(inject, undefined, [id]) as CollaborationResultsInjected
  const closePrevious = await f.rebind(true)
  const after = Reflect.apply(inject, undefined, [id]) as CollaborationResultsInjected
  expect(after.hooks.slarkResults).not.toBe(before.hooks.slarkResults)
  expect(f.workspace.subscribers).toBe(3)
  await closePrevious()
  expect(f.workspace.subscribers).toBe(2)
  await before.hooks.slarkResults.refresh()
  expect(f.sourceReads).not.toHaveBeenCalled()
  await f.ctx.sessions.binding(id)!.ctx.fiber.dispose()
  expect(f.workspace.subscribers).toBe(0)
  expect(() => { Reflect.apply(inject, undefined, [id]) }).toThrow('collaboration_view_closed')
})


it('YAML-loaded draft slot restores text and keeps Session persistence when the dock is hidden', async () => {
  let stored = { revision: 1, text: '@Guide · 项目空间 待发送' }
  const bridge = vi.fn<DraftBridge>(async (request) => {
    expect(request.sessionId).toBe('session-1')
    if (request.action === 'write') {
      expect(request.revision).toBe(stored.revision)
      stored = { revision: stored.revision + 1, text: request.text }
    }
    return { ok: true, value: { ...stored } }
  })
  const f = await bench(true, true, true, true, true, false, bridge)
  const entry = f.ctx.slots.entries('conversation.input.dock').find(item => item.options.id === 'slark-draft-persistence')
  if (!entry?.inject) throw Error('missing draft slot')
  expect(entry.component).toBe(DraftPersistence)
  const bindings = Reflect.apply(entry.inject, undefined, [SessionId('session-1')]) as DraftPersistenceInjected
  const props: Parameters<typeof DraftPersistence>[0] = { ...dockRuntime('session-1'),
    useDraftPersistence: selector => selector(useSyncExternalStore(
      listener => bindings.hooks.draftPersistence.subscribe(listener), () => bindings.hooks.draftPersistence.getSnapshot())),
    retryDraft: () => bindings.retryDraft(), inputActions: f.composer.actions, t: dockTranslate }
  const view = render(createElement(DraftPersistence, props))
  onTestFinished(() => { view.unmount() })
  await vi.waitFor(() => { expect(f.composer.snapshot.draft).toBe(stored.text) })
  expect(f.composer.snapshot.occurrences).toHaveLength(0)
  f.composer.setDraft('保留新的文字')
  await vi.waitFor(() => { expect(stored.text).toBe('保留新的文字') })
  f.composer.setDraft('')
  await vi.waitFor(() => { expect(stored.text).toBe('') })
  view.unmount()
  f.composer.setDraft('unmounted')
  await vi.waitFor(() => { expect(stored.text).toBe('unmounted') })
  expect(f.submit).not.toHaveBeenCalled(); expect(f.invoke).not.toHaveBeenCalled(); expect(f.prompt).not.toHaveBeenCalled()
  const slots = f.ctx.slots
  await f.ctx.fiber.dispose()
  expect(slots.entries('conversation.input.dock')).toEqual([])
})


it('loads the Slark identity through the YAML launcher and ignores late account reads after disposal', async () => {
  const pending = Promise.withResolvers<{ name: string; avatarUrl: null } | null>()
  const accountIdentity = vi.fn(() => pending.promise)
  const f = await bench(false, true, false, false, true, false, undefined, accountIdentity)
  const slots = f.ctx.slots
  const entry = slots.entries('settings.launcher')[0]
  if (!entry?.inject) throw Error('missing account launcher')
  const injected = Reflect.apply(entry.inject, undefined, []) as Partial<SlarkAccountInjected>
  if (!injected.hooks || !injected.refreshAccount) throw Error('missing account bindings')
  const reading = injected.refreshAccount()
  expect(accountIdentity).toHaveBeenCalledOnce()
  await f.ctx.fiber.dispose()
  pending.resolve({ name: 'Late account', avatarUrl: null })
  await reading
  expect(injected.hooks.slarkAccount.getSnapshot()).toBeNull()
  expect(slots.entries('settings.launcher')).toEqual([])
})


it('publishes the current Slark identity, discards superseded reads and clears it when refresh fails', async () => {
  type Identity = { name: string; avatarUrl: null } | null
  const first = Promise.withResolvers<Identity>(), second = Promise.withResolvers<Identity>()
  const accountIdentity = vi.fn<() => Promise<Identity>>()
    .mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise)
    .mockRejectedValueOnce(Error('account unavailable'))
  const f = await bench(false, true, false, false, true, false, undefined, accountIdentity)
  const entry = f.ctx.slots.entries('settings.launcher')[0]
  if (!entry?.inject) throw Error('missing account launcher')
  const injected = Reflect.apply(entry.inject, undefined, []) as Partial<SlarkAccountInjected>
  if (!injected.hooks || !injected.refreshAccount) throw Error('missing account bindings')
  const earlier = injected.refreshAccount(), current = injected.refreshAccount()
  second.resolve({ name: 'Current account', avatarUrl: null })
  await current
  expect(injected.hooks.slarkAccount.getSnapshot()).toEqual({ name: 'Current account', avatarUrl: null })
  first.resolve({ name: 'Earlier account', avatarUrl: null })
  await earlier
  expect(injected.hooks.slarkAccount.getSnapshot()).toEqual({ name: 'Current account', avatarUrl: null })
  await injected.refreshAccount()
  expect(injected.hooks.slarkAccount.getSnapshot()).toBeNull()
})


it('YAML-loaded native composer keeps the original Session target and removes contributions on disposal', async () => {
  const pending = Promise.withResolvers<undefined>()
  const start = vi.fn(() => pending.promise)
  const nativeDraft: DraftBridge = vi.fn(async () => ({ ok: true, value: { revision: 0, text: '' } }))
  const desktopDraft: DraftBridge = vi.fn(async () => { throw Error('desktop draft must not own native storage') })
  const f = await bench(false, true, false, false, true, false, desktopDraft, undefined,
    { duetStart: start, conversationDraft: nativeDraft })
  const slots = f.ctx.slots
  const entry = slots.entries('conversation.input.right').find(item => item.options.id === 'slark-native-duet')
  if (!entry?.inject) throw Error('missing native Duet action')
  expect(entry.component).toBe(NativeDuetButton)
  const bindings = Reflect.apply(entry.inject, undefined, [SessionId('session-1')]) as { start(sessionId: string): Promise<void> }
  const draft = slots.entries('conversation.input.dock').find(item => item.options.id === 'slark-draft-persistence')
  if (!draft?.inject) throw Error('missing native draft')
  expect(Reflect.apply(draft.inject, undefined, [SessionId('session-1')])).toHaveProperty('retryDraft')
  await vi.waitFor(() => { expect(nativeDraft).toHaveBeenCalledWith({ action: 'read', sessionId: 'session-1' }) })
  expect(desktopDraft).not.toHaveBeenCalled()
  const view = render(createElement(NativeDuetButton, { ...dockRuntime('session-1'), t: dockTranslate, ...bindings }))
  onTestFinished(() => { view.unmount(); pending.resolve(undefined) })
  fireEvent.click(view.getByRole('button', { name: 'Duet 语音对话' }))
  expect(start).toHaveBeenCalledExactlyOnceWith('session-1')
  view.unmount()
  const plugin = [...f.ctx.loader.entries()].find(item => item.options.name === 'composer-test:source')
  if (!plugin) throw Error('missing loaded source')
  await plugin.fiber?.dispose()
  expect(slots.entries('conversation.input.right')).toEqual([])
  expect(slots.entries('conversation.input.dock')).toEqual([])
  pending.resolve(undefined); await pending.promise
  expect(start).toHaveBeenCalledTimes(1)
  expect(desktopDraft).not.toHaveBeenCalled()
  expect(f.prompt).not.toHaveBeenCalled()
})

it('YAML-loaded browser composer exposes no native call without a native capability', async () => {
  const f = await bench()
  expect(f.ctx.slots.entries('conversation.input.right')).toEqual([])
})

for (const withCall of [false, true]) {
  it(`YAML-loaded composer binds advertised dictation ${withCall ? 'with' : 'without'} native calls`, async () => {
    let prepare: (() => Promise<boolean>) | undefined
    const start = vi.fn(async () => {}), dictate = vi.fn(async () => 'native draft')
    const f = await bench(false, true, false, false, true, false, undefined, undefined,
      { dictate, conversationDraftLifecycle: { onPrepare(handler) { prepare = handler; return () => {} } },
        ...(withCall ? { duetStart: start } : {}) })
    const entry = f.ctx.slots.entries('conversation.input.right').find(item => item.options.id === 'slark-native-duet')
    if (!entry?.inject) throw Error('missing native dictation action')
    const injected = Reflect.apply(entry.inject, undefined, [SessionId('session-1')]) as { holdDraft: () => () => void }
    expect(typeof injected.holdDraft).toBe('function')
    expect(injected).toEqual({ dictate, holdDraft: injected.holdDraft, ...(withCall ? { start } : {}) })
    const release = injected.holdDraft()
    if (!prepare) throw Error('missing draft lifecycle')
    expect(await prepare()).toBe(false); release(); expect(await prepare()).toBe(true)
    expect(f.prompt).not.toHaveBeenCalled()
  })
}


it('retries the semantic draft through the visible button and prepares without a React draft commit', async () => {
  let stored = { revision: 0, text: '' }, writable = false
  let prepare: (() => Promise<boolean>) | undefined
  const release = vi.fn()
  const bridge: DraftBridge = async (request) => {
    if (request.action === 'read') return { ok: true, value: stored }
    if (!writable) return { ok: false }
    stored = { revision: stored.revision + 1, text: request.text }
    return { ok: true, value: stored }
  }
  const f = await bench(false, true, false, false, true, false, undefined, undefined, {
    conversationDraft: bridge, conversationDraftLifecycle: { onPrepare(handler) { prepare = handler; return release } },
  })
  const entry = f.ctx.slots.entries('conversation.input.dock').find(item => item.options.id === 'slark-draft-persistence')
  if (!entry?.inject || !prepare) throw Error('missing draft preparation')
  const bindings = Reflect.apply(entry.inject, undefined, [SessionId('session-1')]) as DraftPersistenceInjected
  expect(Reflect.apply(entry.inject, undefined, [SessionId('session-1')])).toBe(bindings)
  expect(() => { Reflect.apply(entry.inject!, undefined, [SessionId('missing-session')]) }).toThrow('draft_unavailable')
  const view = render(createElement(DraftPersistence, { ...dockRuntime('session-1'), t: dockTranslate,
    useDraftPersistence: selector => selector(useSyncExternalStore(
      listener => bindings.hooks.draftPersistence.subscribe(listener), () => bindings.hooks.draftPersistence.getSnapshot())),
    retryDraft: () => bindings.retryDraft(),
  }))
  onTestFinished(() => { view.unmount() })
  f.composer.setDraft('original editable draft')
  await vi.waitFor(() => { expect(view.getByTestId('slark-draft-unsaved')).toBeTruthy() })
  expect(await prepare()).toBe(false)
  writable = true; f.composer.setDraft('latest semantic text')
  fireEvent.click(view.getByTestId('slark-draft-retry'))
  await bindings.retryDraft() // a second action cannot start another retry
  await vi.waitFor(() => { expect(view.queryByTestId('slark-draft-unsaved')).toBeNull() })
  expect(stored.text).toBe('latest semantic text')
  f.composer.setDraft('typed immediately before a native Profile click')
  expect(await prepare()).toBe(true)
  expect(stored.text).toBe('typed immediately before a native Profile click')
  await f.ctx.fiber.dispose(); expect(release).toHaveBeenCalledOnce()
  await bindings.retryDraft()
})


it('does not publish a late retry result into a disposed Session dock', async () => {
  const pending = Promise.withResolvers<unknown>()
  let reads = 0
  const bridge: DraftBridge = () => ++reads === 1 ? Promise.resolve({ ok: false }) : pending.promise
  const f = await bench(false, true, false, false, true, false, undefined, undefined, { conversationDraft: bridge })
  const entry = f.ctx.slots.entries('conversation.input.dock').find(item => item.options.id === 'slark-draft-persistence')
  if (!entry?.inject) throw Error('missing draft dock')
  const bindings = Reflect.apply(entry.inject, undefined, [SessionId('session-1')]) as DraftPersistenceInjected
  await vi.waitFor(() => { expect(bindings.hooks.draftPersistence.getSnapshot().failed).toBe(true) })
  const retrying = bindings.retryDraft()
  expect(bindings.hooks.draftPersistence.getSnapshot().retrying).toBe(true)
  await f.ctx.fiber.dispose()
  pending.resolve({ ok: true, value: { revision: 0, text: '' } }); await retrying
  expect(bindings.hooks.draftPersistence.getSnapshot().failed).toBe(true)
  await bindings.retryDraft()
})
