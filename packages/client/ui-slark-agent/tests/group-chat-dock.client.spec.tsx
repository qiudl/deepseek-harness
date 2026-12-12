// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { GroupChatDock } from '../src/client/GroupChatDock.tsx'
import type { CollaborationResultGroup, CollaborationResultsSnapshot } from '../src/client/collaboration-results.ts'
import { en } from '../src/client/locales.ts'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const sessionId = SessionId('original-session')
const groupId = '22222222-2222-4222-8222-222222222222'
afterEach(() => { cleanup(); vi.restoreAllMocks(); Reflect.deleteProperty(window, '__DSH_DESKTOP_HOST__') })

it('updates a retained original line when a later poll has no new messages', async () => {
  let tick: (() => void) | undefined
  vi.spyOn(window, 'setInterval').mockImplementation((callback, timeout) => {
    if (timeout === 20_000) tick ??= callback
    return 1 as never
  })
  const firstId = '33333333-3333-4333-8333-333333333333'
  const unrelated = '44444444-4444-4444-8444-444444444444'
  let reads = 0
  const page = vi.fn(async (command: { operation: string; after_seq?: number; attention_after_id?: string }) => {
    if (command.operation !== 'page') return { state: 'pending_empty' as const }
    reads++
    return { state: 'page' as const, items: reads === 1 ? [{ id: firstId, seq: 1, actor_kind: 'human',
      actor_ref: 'owner', body: 'Original request', created_at: 1 }] : [], next_seq: 1,
    has_more: false, last_seq: 1,
    attention_updates: reads === 1 ? [] : [{ id: firstId, reason_code: 'binding_source_revoked' as const },
      { id: unrelated, reason_code: 'binding_source_ambiguous' as const }],
    attention_next_id: reads === 2 ? unrelated : null }
  })
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 2 as const, last_seq: 1 })),
  collaborationGroupMessages: page }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  const original = await screen.findByText('Original request')
  expect(original.closest('article')?.querySelector('[role="status"]')).toBeNull()
  await act(async () => { tick?.() })
  await waitFor(() => { expect(original.closest('article')?.textContent)
    .toContain('The binding used for this request has ended.') })
  expect(screen.getAllByText('Original request')).toHaveLength(1)
  expect(document.querySelector(`[data-group-message-id="${unrelated}"]`)).toBeNull()
  await act(async () => { tick?.() })
  await waitFor(() => { expect(page.mock.calls.some(([command]) => command.operation === 'page' &&
    command.after_seq === 1 && command.attention_after_id === unrelated)).toBe(true) })
  await act(async () => { tick?.() })
  await waitFor(() => { expect(reads).toBe(4) })
  const last = page.mock.calls.filter(([command]) => command.operation === 'page').at(-1)![0]
  expect(last.attention_after_id).toBeUndefined()
})

it('renders the initial ambiguity on the exact original line without a result or retry action', async () => {
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 2 as const, last_seq: 1 })),
  collaborationGroupMessages: vi.fn(async (command: { operation: string }) => command.operation !== 'page'
    ? { state: 'pending_empty' as const }
    : { state: 'page' as const, items: [{ id: '33333333-3333-4333-8333-333333333333', seq: 1,
      actor_kind: 'human', actor_ref: 'owner', body: 'Choose a bot', created_at: 1,
      attention: { reason_code: 'binding_source_ambiguous' as const } }],
    next_seq: 1, has_more: false, last_seq: 1 }) }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  const line = await screen.findByText('Choose a bot')
  await waitFor(() => { expect(line.closest('article')?.querySelector('[role="status"]')?.textContent)
    .toBe('This twin has multiple bot bindings. Send a new request from the intended bot.') })
  expect(line.closest('article')?.querySelector('button')).toBeNull()
  expect(line.closest('article')?.querySelector('[data-task-id]')).toBeNull()
})

it('polls original-line attention while older message pages still need an explicit load', async () => {
  let tick: (() => void) | undefined
  vi.spyOn(window, 'setInterval').mockImplementation((callback, timeout) => {
    if (timeout === 20_000) tick ??= callback
    return 1 as never
  })
  const id = '33333333-3333-4333-8333-333333333333'
  let reads = 0
  const page = vi.fn(async (command: { operation: string; after_seq?: number }) => {
    if (command.operation !== 'page') return { state: 'pending_empty' as const }
    reads++
    return { state: 'page' as const, items: [{ id: reads === 1 ? id : '44444444-4444-4444-8444-444444444444',
      seq: reads === 1 ? 1 : 2, actor_kind: 'human', actor_ref: 'owner',
      body: reads === 1 ? 'Visible original' : 'Unloaded history', created_at: 1 }],
    next_seq: reads === 1 ? 1 : 2, has_more: true, last_seq: 100,
    attention_updates: reads === 1 ? [] : [{ id, reason_code: 'binding_source_revoked' as const }],
    attention_next_id: null }
  })
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 2 as const, last_seq: 100 })),
  collaborationGroupMessages: page }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  const line = await screen.findByText('Visible original')
  await act(async () => { tick?.() })
  await waitFor(() => { expect(line.closest('article')?.textContent)
    .toContain('The binding used for this request has ended.') })
  expect(screen.queryByText('Unloaded history')).toBeNull()
  expect(screen.getByRole('button', { name: 'Load more group messages' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Load more group messages' }))
  await screen.findByText('Unloaded history')
  const requests = page.mock.calls.filter(([command]) => command.operation === 'page')
  expect(requests.map(([command]) => command.after_seq)).toEqual([0, 1, 1])
})

it('pages group messages inside the original Session and follows a recorded send', async () => {
  let tick: (() => void) | undefined
  vi.spyOn(window, 'setInterval').mockImplementation((callback, timeout) => {
    if (timeout === 20_000) tick = callback
    return 1 as never
  })
  const preparation = vi.fn(async () => ({ state: 'group_active' as const, group_id: groupId,
    workspace_id: workspaceId, session_id: sessionId, version: 2 as const, last_seq: 3 }))
  const page = vi.fn(async (input: { operation: string; after_seq?: number }) => input.operation === 'page'
    ? { state: 'page' as const,
      items: [{ id: `message-${(input.after_seq ?? 0) + 1}`, seq: (input.after_seq ?? 0) + 1,
        actor_kind: input.after_seq === 2 ? 'bot' : 'human',
        actor_ref: input.after_seq === 2 ? 'helper-bot' : 'owner',
        body: `message ${(input.after_seq ?? 0) + 1}`,
        created_at: input.after_seq === 2 ? Number.NaN : 1 }],
      next_seq: (input.after_seq ?? 0) + 1, has_more: input.after_seq === 0, last_seq: 3 }
    : { state: 'pending_empty' as const })
  const pageCalls = () => page.mock.calls.filter(([command]) => command.operation === 'page')
  const host = { collaborationGroupPreparation: preparation, collaborationGroupMessages: page }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  await waitFor(() => { expect(screen.getByText('message 1')).toBeTruthy() })
  expect(page).toHaveBeenCalledWith({ operation: 'page', workspace_id: workspaceId,
    session_id: sessionId, after_seq: 0, limit: 50 })
  act(() => { tick?.() })
  await waitFor(() => { expect(preparation).toHaveBeenCalledTimes(2) })
  await waitFor(() => { expect(pageCalls()).toHaveLength(2) })
  fireEvent.click(screen.getByRole('button', { name: 'Load more group messages' }))
  await waitFor(() => { expect(screen.getByText('message 2')).toBeTruthy() })
  window.dispatchEvent(new CustomEvent('dsh-slark-group-message-recorded', { detail: null }))
  window.dispatchEvent(new CustomEvent('dsh-slark-group-message-recorded', {
    detail: { workspace_id: workspaceId, session_id: 'other' },
  }))
  expect(pageCalls()).toHaveLength(3)
  window.dispatchEvent(new CustomEvent('dsh-slark-group-message-recorded', {
    detail: { workspace_id: workspaceId, session_id: sessionId, group_id: groupId },
  }))
  await waitFor(() => { expect(screen.getByText('message 3')).toBeTruthy() })
  expect(screen.getByText('helper-bot')).toBeTruthy()
  expect(screen.getByText('message 3').closest('article')?.querySelector('time')).toBeNull()
  expect(pageCalls()).toHaveLength(4)
})

it('shows an Agent result under the exact committed group message with its actor and time', async () => {
  const messageId = '33333333-3333-4333-8333-333333333333'
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 2 as const, last_seq: 1 })),
  collaborationGroupMessages: vi.fn(async (command: { operation: string }) => command.operation === 'page'
    ? { state: 'page' as const, items: [{ id: messageId, seq: 1, actor_kind: 'human',
      actor_ref: 'owner', body: '@Agent investigate', created_at: Date.UTC(2026, 9, 22, 12) }],
    next_seq: 1, has_more: false, last_seq: 1 }
    : { state: 'pending_empty' as const }) }
  const source = { workspace_id: workspaceId, session_id: sessionId,
    source_message_id: messageId, source_revision: '1' }
  const result: CollaborationResultGroup = { original: { source, snapshot_digest: 'digest',
    original_message: '@Agent investigate', timeline_position: null }, phase: 'ready',
  replies: [{ delivery_id: 'delivery-1', invocation_id: 'invocation-1', task_id: 'task-1',
    delivery_state: 'delivered', delivery_state_version: '1', source_locator: source,
    source_snapshot_digest: 'digest', execution_state: 'succeeded', answer: 'Issue fixed' }],
  execution: { phase: 'ready', tasks: [{ taskId: 'task-1', agentName: 'Fixer',
    projectName: 'Test project', question: 'investigate' }], outcomes: { 'task-1': 'recorded' } } }
  const results: CollaborationResultsSnapshot = { phase: 'ready', groups: [{ ...result, original: { ...result.original,
    source: { ...result.original.source, workspace_id: '44444444-4444-4444-8444-444444444444' } },
  replies: [{ ...result.replies[0]!, answer: 'Private other workspace' }] }, result] }
  const resultsModel = { subscribe: () => () => {}, getSnapshot: () => results }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId, resultsModel,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  const message = await screen.findByText('@Agent investigate')
  const article = message.closest('article')
  expect(article?.getAttribute('data-group-message-id')).toBe(messageId)
  expect(article?.querySelector('time')?.dateTime).toBe('2026-10-22T12:00:00.000Z')
  expect(article?.textContent).toContain('Group member')
  expect(article?.textContent).toContain('Fixer')
  expect(article?.textContent).toContain('Issue fixed')
  expect(article?.textContent).toContain('Only you can see this Agent result')
  expect(article?.textContent).not.toContain('Private other workspace')
  expect(article?.querySelector('[data-task-id="task-1"]')).toBeTruthy()
})

it('keeps each Agent outcome attached to its own group message', async () => {
  const states = [
    { state: 'succeeded', label: 'Completed' },
    { state: 'indeterminate', label: 'Execution outcome is not confirmed.' },
    { state: 'running', label: 'Running in background' },
    { state: 'failed', label: 'Not completed' },
  ] as const
  const messages = states.map((_, index) => ({
    id: `33333333-3333-4333-8333-33333333333${index}`,
    seq: index + 1, actor_kind: 'human', actor_ref: 'owner',
    body: `request ${index}`, created_at: 1,
  }))
  const groups = states.map(({ state }, index): CollaborationResultGroup => {
    const source = { workspace_id: workspaceId, session_id: sessionId,
      source_message_id: messages[index]!.id, source_revision: '1' }
    return { original: { source, snapshot_digest: 'digest', original_message: `request ${index}`,
      timeline_position: null }, phase: 'ready',
    replies: [{ delivery_id: `delivery-${index}`, invocation_id: `invocation-${index}`,
      task_id: `task-${index}`, delivery_state: 'delivered', delivery_state_version: '1',
      source_locator: source, source_snapshot_digest: 'digest', execution_state: state }],
    execution: { phase: 'ready', tasks: [{ taskId: `task-${index}`, agentName: `Agent ${index}`,
      projectName: 'Test project', question: `request ${index}` }],
    outcomes: { [`task-${index}`]: 'recorded' } } }
  })
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 2 as const,
    last_seq: messages.length })),
  collaborationGroupMessages: vi.fn(async () => ({ state: 'page' as const, items: messages,
    next_seq: messages.length, has_more: false, last_seq: messages.length })) }
  const results: CollaborationResultsSnapshot = { phase: 'ready', groups }
  const resultsModel = { subscribe: () => () => {}, getSnapshot: () => results }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId, resultsModel,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  await screen.findByText('request 0')
  for (const [index, { label }] of states.entries()) {
    const article = screen.getByText(`request ${index}`).closest('article')
    expect(article?.textContent).toContain(`Agent ${index}`)
    expect(article?.textContent).toContain(label)
    expect(article?.textContent).not.toContain(`Agent ${(index + 1) % states.length}`)
  }
})

it('labels the public Agent task event without exposing a private answer', async () => {
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 2 as const,
    last_seq: 1 })),
  collaborationGroupMessages: vi.fn(async () => ({ state: 'page' as const,
    items: [{ id: '33333333-3333-4333-8333-333333333333', seq: 1,
      actor_kind: 'system', actor_ref: 'slark-agent-result',
      body: 'Task task-1 is succeeded. Details require project access.', created_at: 1 }],
    next_seq: 1, has_more: false, last_seq: 1 })) }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  const message = await screen.findByText('Task task-1 is succeeded. Details require project access.')
  const article = message.closest('article')
  expect(article?.textContent).toContain('Agent task status')
  expect(article?.textContent).not.toContain('slark-agent-result')
})

it('shows unresolved work and owner-only follow-ups at their original group positions', async () => {
  const messages = Array.from({ length: 5 }, (_, index) => ({
    id: `33333333-3333-4333-8333-33333333333${index}`, seq: index + 1,
    actor_kind: 'human', actor_ref: 'owner', body: `request ${index}`, created_at: 1,
  }))
  const base = (index: number): CollaborationResultGroup => ({
    original: { source: { workspace_id: workspaceId, session_id: sessionId,
      source_message_id: messages[index]!.id, source_revision: '1' },
    snapshot_digest: 'digest', original_message: `request ${index}`, timeline_position: null },
    phase: 'ready', replies: [],
  })
  const task = (index: number, recorded: boolean): CollaborationResultGroup => ({
    ...base(index), execution: { phase: 'ready', tasks: [{ taskId: `task-${index}`,
      agentName: `Agent ${index}`, projectName: 'Project A', question: `request ${index}` }],
    outcomes: recorded ? { [`task-${index}`]: 'recorded' } : {} },
  })
  const source = base(4).original.source
  const groups: CollaborationResultGroup[] = [
    { ...base(0), phase: 'error' }, base(1), task(2, true), task(3, false),
    { ...base(4), execution: { phase: 'ready', tasks: [{ taskId: 'task-4',
      agentName: 'Agent 4', projectName: 'Project A', question: 'request 4' }],
    outcomes: { 'task-4': 'recorded' } },
    pending: [{ pending_item_id: 'pending-1', revision: '1', reason: 'clarify',
      question: 'Which repository?', mentions: [] }],
    provisionalResponses: [{ source, sourceDigest: 'digest', invocationId: 'invocation-1',
      taskId: 'unlisted-task', seq: '1', fence: 'fence', text: 'Checking repository',
      textDigest: 'a'.repeat(64), agentName: 'Helper', projectName: 'Project A' }],
    replies: [{ delivery_id: 'delivery-1', invocation_id: 'invocation-2', task_id: 'other-task',
      delivery_state: 'delivered', delivery_state_version: '1', source_locator: source,
      source_snapshot_digest: 'digest', execution_state: 'succeeded', answer: 'Private finding',
      target_display_snapshot: { agent_name: 'Reviewer', project_name: 'Project A' } },
    { delivery_id: 'delivery-2', invocation_id: 'invocation-3', task_id: 'another-task',
      delivery_state: 'delivered', delivery_state_version: '1', source_locator: source,
      source_snapshot_digest: 'digest', execution_state: 'succeeded', answer: 'Another private finding' }] },
  ]
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 2 as const,
    last_seq: messages.length })),
  collaborationGroupMessages: vi.fn(async () => ({ state: 'page' as const, items: messages,
    next_seq: messages.length, has_more: false, last_seq: messages.length })) }
  const results: CollaborationResultsSnapshot = { phase: 'ready', groups }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    resultsModel: { subscribe: () => () => {}, getSnapshot: () => results },
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  await screen.findByText('request 0')
  const article = (index: number) => screen.getByText(`request ${index}`).closest('article')?.textContent
  expect(article(0)).toContain(en['task.readUnavailable'])
  expect(article(1)).toContain(en['task.awaitingResult'])
  expect(article(2)).toContain(en['task.waiting'])
  expect(article(3)).toContain(en['task.planned'])
  expect(article(4)).toContain('Which repository?')
  expect(article(4)).toContain('Helper: Checking repository')
  expect(article(4)).toContain('Reviewer: Private finding')
  expect(article(4)).toContain(`${en['task.assignment']}: Another private finding`)
  expect(article(3)).not.toContain('Private finding')
})

it('shows preparing state without reading the group ledger', async () => {
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'preparing' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 1 as const })),
  collaborationGroupMessages: vi.fn() }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  await waitFor(() => { expect(screen.getByText('Group chat is preparing. Try again shortly.')).toBeTruthy() })
  expect(host.collaborationGroupMessages).not.toHaveBeenCalled()
})

it('upgrades a prepared original Session only after an authoritative active lookup', async () => {
  let active = false, attempts = 0
  const preparation = vi.fn(async () => active
    ? { state: 'group_active' as const, group_id: groupId, workspace_id: workspaceId,
      session_id: sessionId, version: 2 as const, last_seq: 0 }
    : { state: 'preparing' as const, group_id: groupId, workspace_id: workspaceId,
      session_id: sessionId, version: 1 as const, last_seq: 0 })
  const activation = vi.fn(async (_input: { request_id: string; workspace_id: string; session_id: string }) => {
    attempts++
    if (attempts === 1) return { state: 'retry_required' as const }
    active = true
    return { state: 'group_active' as const, group_id: groupId, version: 2 as const }
  })
  const messages = vi.fn(async (command: { operation: string }) => command.operation === 'page'
    ? { state: 'page' as const, items: [], next_seq: 0, has_more: false, last_seq: 0 }
    : { state: 'pending_empty' as const })
  const host = { collaborationGroupPreparation: preparation,
    collaborationGroupActivation: activation, collaborationGroupMessages: messages }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  const button = await screen.findByRole('button', { name: 'Upgrade to group chat' })
  expect(messages).not.toHaveBeenCalled()
  fireEvent.click(button)
  await waitFor(() => { expect(screen.getByText('Group chat upgrade is not confirmed. Try again.')).toBeTruthy() })
  fireEvent.click(button)
  await waitFor(() => { expect(screen.getByText('Group chat is active. Waiting for the first message.')).toBeTruthy() })
  expect(activation).toHaveBeenCalledTimes(2)
  expect(activation.mock.calls[0]?.[0]).toEqual(activation.mock.calls[1]?.[0])
  expect(activation.mock.calls[0]?.[0]).toMatchObject({ workspace_id: workspaceId, session_id: sessionId })
  expect(preparation).toHaveBeenCalledTimes(2)
})

it('keeps one activation request across a preparing refresh and blocks a second click in flight', async () => {
  let tick: (() => void) | undefined
  vi.spyOn(window, 'setInterval').mockImplementation((callback, timeout) => {
    if (timeout === 20_000) tick = callback
    return 1 as never
  })
  const delayed = Promise.withResolvers<{ state: 'retry_required' }>()
  const activation = vi.fn(() => delayed.promise)
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'preparing' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 1 as const })),
  collaborationGroupActivation: activation, collaborationGroupMessages: vi.fn() }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  const button = await screen.findByRole('button', { name: 'Upgrade to group chat' })
  act(() => { tick?.() })
  await waitFor(() => { expect(host.collaborationGroupPreparation).toHaveBeenCalledTimes(2) })
  fireEvent.click(button)
  fireEvent.click(button)
  expect(activation).toHaveBeenCalledTimes(1)
  await act(async () => { delayed.resolve({ state: 'retry_required' }); await delayed.promise })
  expect(screen.getByText('Group chat upgrade is not confirmed. Try again.')).toBeTruthy()
})

it('keeps the original Session preparing until the mapping confirms activation', async () => {
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'preparing' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 1 as const })),
  collaborationGroupActivation: vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, version: 2 as const })), collaborationGroupMessages: vi.fn() }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Upgrade to group chat' }))
  await waitFor(() => { expect(host.collaborationGroupPreparation).toHaveBeenCalledTimes(2) })
  expect(screen.getByText('Group chat is preparing. Try again shortly.')).toBeTruthy()
  expect(host.collaborationGroupMessages).not.toHaveBeenCalled()
})

it.each(['refused', 'stale', 'stale_success'] as const)(
  'keeps group activation unconfirmed on %s Host response', async (kind) => {
    const delayed = Promise.withResolvers<never>()
    const activation = vi.fn(() => delayed.promise)
    const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'preparing' as const,
      group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 1 as const })),
    collaborationGroupActivation: activation, collaborationGroupMessages: vi.fn() }
    Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
    render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
      t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
    const button = await screen.findByRole('button', { name: 'Upgrade to group chat' })
    fireEvent.click(button)
    await waitFor(() => { expect(activation).toHaveBeenCalledTimes(1) })
    if (kind !== 'refused') Reflect.set(window, '__DSH_DESKTOP_HOST__', { ...host })
    await act(async () => {
      if (kind === 'stale_success') delayed.resolve({ state: 'group_active', group_id: groupId, version: 2 } as never)
      else delayed.reject(Error('offline'))
      await delayed.promise.catch(() => undefined)
    })
    if (kind === 'refused') expect(screen.getByText('Group chat upgrade is not confirmed. Try again.')).toBeTruthy()
    else expect(screen.queryByText('Group chat upgrade is not confirmed. Try again.')).toBeNull()
  },
)

it('does not start activation from a stale Host button', async () => {
  const activation = vi.fn()
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'preparing' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 1 as const })),
  collaborationGroupActivation: activation, collaborationGroupMessages: vi.fn() }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  const button = await screen.findByRole('button', { name: 'Upgrade to group chat' })
  Reflect.set(window, '__DSH_DESKTOP_HOST__', { ...host })
  fireEvent.click(button)
  expect(activation).not.toHaveBeenCalled()
})

it('requires explicit confirmation before releasing a recorded key from another window', async () => {
  const requestId = '44444444-4444-4444-8444-444444444444'
  const digest = 'a'.repeat(64)
  const messages = vi.fn(async (command: { operation: string }) => {
    if (command.operation === 'page') return { state: 'page', items: [], next_seq: 0, has_more: false, last_seq: 0 }
    if (command.operation === 'pending_status') return { state: 'pending_status', request_id: requestId, digest }
    if (command.operation === 'receipt') return { state: 'recorded', message_id: 'one', seq: 1 }
    return { state: 'acknowledged' }
  })
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 2 as const, last_seq: 1 })),
  collaborationGroupMessages: messages }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  const confirm = await screen.findByRole('button', { name: 'Confirm previous draft is cleared' })
  expect(messages.mock.calls.filter(([command]) => command.operation === 'pending_ack')).toHaveLength(0)
  fireEvent.click(confirm)
  await waitFor(() => {
    expect(messages.mock.calls.filter(([command]) => command.operation === 'pending_ack')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Confirm previous draft is cleared' })).toBeNull()
  })
  expect(messages).toHaveBeenCalledWith({ operation: 'pending_ack', workspace_id: workspaceId,
    session_id: sessionId, group_id: groupId, request_id: requestId, digest })
})

it('keeps a recorded key when the confirmation finds a changed parent key', async () => {
  const requestId = '44444444-4444-4444-8444-444444444444'
  const digest = 'a'.repeat(64)
  let statusCalls = 0
  const messages = vi.fn(async (command: { operation: string }) => {
    if (command.operation === 'page') return { state: 'page', items: [], next_seq: 0, has_more: false, last_seq: 0 }
    if (command.operation === 'pending_status') return { state: 'pending_status',
      request_id: ++statusCalls === 1 ? requestId : '55555555-5555-4555-8555-555555555555', digest }
    return { state: 'recorded', message_id: 'one', seq: 1 }
  })
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 2 as const, last_seq: 1 })),
  collaborationGroupMessages: messages }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  const confirm = await screen.findByRole('button', { name: 'Confirm previous draft is cleared' })
  fireEvent.click(confirm)
  await waitFor(() => { expect(statusCalls).toBe(2) })
  expect(messages.mock.calls.filter(([command]) => command.operation === 'pending_ack')).toHaveLength(0)
  expect(confirm).toBeTruthy()
})

it('does not offer recovery when the pending key or receipt is unverified', async () => {
  let mode: 'invalid' | 'missing' | 'offline' = 'invalid'
  let tick: (() => void) | undefined
  vi.spyOn(window, 'setInterval').mockImplementation((callback, timeout) => {
    if (timeout === 20_000) tick = callback
    return 1 as never
  })
  const messages = vi.fn(async (command: { operation: string }) => {
    if (command.operation === 'page') return { state: 'page', items: [], next_seq: 0, has_more: false, last_seq: 0 }
    if (mode === 'offline') throw Error('offline')
    if (command.operation === 'pending_status') return mode === 'invalid'
      ? { state: 'pending_status', request_id: 'invalid', digest: 'a'.repeat(64) }
      : { state: 'pending_status', request_id: '44444444-4444-4444-8444-444444444444', digest: 'a'.repeat(64) }
    return { state: 'missing' }
  })
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 2 as const, last_seq: 0 })),
  collaborationGroupMessages: messages }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  await waitFor(() => { expect(messages.mock.calls.filter(([command]) => command.operation === 'pending_status')).toHaveLength(1) })
  expect(screen.queryByRole('button', { name: 'Confirm previous draft is cleared' })).toBeNull()
  mode = 'missing'
  await act(async () => { tick?.() })
  await waitFor(() => { expect(messages.mock.calls.filter(([command]) => command.operation === 'pending_status')).toHaveLength(2) })
  await waitFor(() => { expect(messages.mock.calls.filter(([command]) => command.operation === 'receipt')).toHaveLength(1) })
  expect(screen.queryByRole('button', { name: 'Confirm previous draft is cleared' })).toBeNull()
  mode = 'offline'
  await act(async () => { tick?.() })
  await waitFor(() => { expect(messages.mock.calls.filter(([command]) => command.operation === 'pending_status')).toHaveLength(3) })
  expect(screen.queryByRole('button', { name: 'Confirm previous draft is cleared' })).toBeNull()
})

it('keeps the recovery prompt when receipt recheck or acknowledgment is refused', async () => {
  const requestId = '44444444-4444-4444-8444-444444444444'
  const digest = 'a'.repeat(64)
  let receiptCalls = 0, ackState = 'retry_required'
  const messages = vi.fn(async (command: { operation: string }) => {
    if (command.operation === 'page') return { state: 'page', items: [], next_seq: 0, has_more: false, last_seq: 0 }
    if (command.operation === 'pending_status') return { state: 'pending_status', request_id: requestId, digest }
    if (command.operation === 'receipt') return ++receiptCalls === 2
      ? { state: 'missing' } : { state: 'recorded', message_id: 'one', seq: 1 }
    return { state: ackState }
  })
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 2 as const, last_seq: 1 })),
  collaborationGroupMessages: messages }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  const button = await screen.findByRole('button', { name: 'Confirm previous draft is cleared' })
  fireEvent.click(button)
  await waitFor(() => { expect(receiptCalls).toBe(2) })
  expect(messages.mock.calls.filter(([command]) => command.operation === 'pending_ack')).toHaveLength(0)
  fireEvent.click(button)
  await waitFor(() => { expect(messages.mock.calls.filter(([command]) => command.operation === 'pending_ack')).toHaveLength(1) })
  expect(screen.getByRole('button', { name: 'Confirm previous draft is cleared' })).toBeTruthy()
  ackState = 'acknowledged'
  fireEvent.click(button)
  await waitFor(() => { expect(screen.queryByRole('button', { name: 'Confirm previous draft is cleared' })).toBeNull() })
})

it.each(['pending_status', 'receipt', 'error'] as const)(
  'ignores a late %s recovery check after Host replacement', async (delayedOperation) => {
    const delayed = Promise.withResolvers<never>()
    const messages = vi.fn((command: { operation: string }) => {
      if (command.operation === 'page') return Promise.resolve({ state: 'page', items: [], next_seq: 0,
        has_more: false, last_seq: 0 })
      if (command.operation === delayedOperation || (delayedOperation === 'error' && command.operation === 'pending_status'))
        return delayed.promise
      return Promise.resolve({ state: 'pending_status', request_id: '44444444-4444-4444-8444-444444444444',
        digest: 'a'.repeat(64) })
    })
    const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'group_active' as const,
      group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 2 as const, last_seq: 0 })),
    collaborationGroupMessages: messages }
    Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
    render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
      t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
    await waitFor(() => { expect(messages.mock.calls.some(([command]) => command.operation ===
      (delayedOperation === 'error' ? 'pending_status' : delayedOperation))).toBe(true) })
    Reflect.set(window, '__DSH_DESKTOP_HOST__', { ...host })
    await act(async () => {
      if (delayedOperation === 'error') delayed.reject(Error('offline'))
      else delayed.resolve((delayedOperation === 'receipt'
        ? { state: 'recorded', message_id: 'one', seq: 1 }
        : { state: 'pending_status', request_id: '44444444-4444-4444-8444-444444444444',
          digest: 'a'.repeat(64) }) as never)
      await delayed.promise.catch(() => undefined)
    })
    expect(screen.queryByRole('button', { name: 'Confirm previous draft is cleared' })).toBeNull()
  },
)

it('does not release a recorded key through a stale Host recovery button', async () => {
  const requestId = '44444444-4444-4444-8444-444444444444'
  const digest = 'a'.repeat(64)
  const delayed = Promise.withResolvers<never>()
  let statusCalls = 0
  const messages = vi.fn((command: { operation: string }) => {
    if (command.operation === 'page') return Promise.resolve({ state: 'page', items: [], next_seq: 0,
      has_more: false, last_seq: 0 })
    if (command.operation === 'pending_status') return ++statusCalls === 1
      ? Promise.resolve({ state: 'pending_status', request_id: requestId, digest }) : delayed.promise
    if (command.operation === 'receipt') return Promise.resolve({ state: 'recorded', message_id: 'one', seq: 1 })
    return Promise.resolve({ state: 'acknowledged' })
  })
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 2 as const, last_seq: 1 })),
  collaborationGroupMessages: messages }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  const button = await screen.findByRole('button', { name: 'Confirm previous draft is cleared' })
  Reflect.set(window, '__DSH_DESKTOP_HOST__', { ...host })
  fireEvent.click(button)
  expect(statusCalls).toBe(1)
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  fireEvent.click(button)
  await waitFor(() => { expect(statusCalls).toBe(2) })
  Reflect.set(window, '__DSH_DESKTOP_HOST__', { ...host })
  await act(async () => {
    delayed.resolve({ state: 'pending_status', request_id: requestId, digest } as never)
    await delayed.promise
  })
  expect(messages.mock.calls.filter(([command]) => command.operation === 'pending_ack')).toHaveLength(0)
})

it('recovers a missing original Session mapping and shows an empty active group', async () => {
  let tick: (() => void) | undefined
  vi.spyOn(window, 'setInterval').mockImplementation((callback, timeout) => {
    if (timeout === 20_000) tick = callback
    return 1 as never
  })
  const preparation = vi.fn().mockResolvedValueOnce({ state: 'missing' })
    .mockResolvedValueOnce({ state: 'preparing', group_id: groupId })
    .mockResolvedValue({ state: 'group_active', group_id: groupId })
  let nextPage: 'page' | 'retry_required' | 'offline' = 'page'
  const page = vi.fn(async (command: { operation: string }) => {
    if (command.operation !== 'page') return { state: 'pending_empty' }
    if (nextPage === 'retry_required') { nextPage = 'page'; return { state: 'retry_required' } }
    if (nextPage === 'offline') { nextPage = 'page'; throw Error('offline') }
    return { state: 'page', items: [], next_seq: 0, has_more: false, last_seq: 0 }
  })
  const pageCalls = () => page.mock.calls.filter(([command]) => command.operation === 'page')
  const host = { collaborationGroupPreparation: preparation, collaborationGroupMessages: page }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  await waitFor(() => { expect(preparation).toHaveBeenCalledTimes(1) })
  expect(screen.queryByRole('region', { name: 'Group chat' })).toBeNull()
  window.dispatchEvent(new CustomEvent('dsh-slark-group-message-recorded', {
    detail: { workspace_id: workspaceId, session_id: sessionId },
  }))
  expect(page).not.toHaveBeenCalled()
  await act(async () => { tick?.() })
  await waitFor(() => { expect(screen.getByText('Group chat is preparing. Try again shortly.')).toBeTruthy() })
  await act(async () => { tick?.() })
  await waitFor(() => { expect(screen.getByText('Group chat is active. Waiting for the first message.')).toBeTruthy() })
  expect(pageCalls()).toHaveLength(1)
  nextPage = 'retry_required'
  await act(async () => { tick?.() })
  await waitFor(() => { expect(screen.getByText('Group messages are unavailable. Try again shortly.')).toBeTruthy() })
  nextPage = 'offline'
  await act(async () => { tick?.() })
  await waitFor(() => { expect(pageCalls()).toHaveLength(3) })
})

it('hides a refused lookup and ignores a late page after Host replacement', async () => {
  const pending = Promise.withResolvers<{ state: 'page'; items: []; next_seq: 0; has_more: false; last_seq: 0 }>()
  const preparation = vi.fn().mockResolvedValueOnce({ state: 'retry_required' })
    .mockResolvedValue({ state: 'group_active', group_id: groupId })
  const page = vi.fn(() => pending.promise)
  const host = { collaborationGroupPreparation: preparation, collaborationGroupMessages: page }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  let tick: (() => void) | undefined
  vi.spyOn(window, 'setInterval').mockImplementation((callback, timeout) => {
    if (timeout === 20_000) tick = callback
    return 1 as never
  })
  const view = render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  await waitFor(() => { expect(screen.getByText('Group messages are unavailable. Try again shortly.')).toBeTruthy() })
  act(() => { tick?.() })
  await waitFor(() => { expect(page).toHaveBeenCalledTimes(1) })
  Reflect.set(window, '__DSH_DESKTOP_HOST__', { ...host })
  act(() => { tick?.() })
  await act(async () => { pending.resolve({ state: 'page', items: [], next_seq: 0, has_more: false, last_seq: 0 }); await pending.promise })
  expect(screen.queryByText('Group chat is active. Waiting for the first message.')).toBeNull()
  view.unmount()
})

it('fails closed on lookup errors and late responses after leaving the Session', async () => {
  const pending = Promise.withResolvers<{ state: 'group_active'; group_id: string }>()
  const preparation = vi.fn().mockRejectedValueOnce(Error('offline')).mockImplementationOnce(() => pending.promise)
  const host = { collaborationGroupPreparation: preparation, collaborationGroupMessages: vi.fn() }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  let tick: (() => void) | undefined
  vi.spyOn(window, 'setInterval').mockImplementation((callback, timeout) => {
    if (timeout === 20_000) tick = callback
    return 1 as never
  })
  const view = render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  await waitFor(() => { expect(screen.getByText('Group messages are unavailable. Try again shortly.')).toBeTruthy() })
  act(() => { tick?.() })
  await waitFor(() => { expect(preparation).toHaveBeenCalledTimes(2) })
  view.unmount()
  await act(async () => { pending.resolve({ state: 'group_active', group_id: groupId }); await pending.promise })
})

it('does not publish a page failure after the original Session view is gone', async () => {
  const pending = Promise.withResolvers<never>()
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 2 as const, last_seq: 0 })),
  collaborationGroupMessages: vi.fn(() => pending.promise) }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  const view = render(<GroupChatDock {...({ sessionId, host, workspaceId: () => workspaceId,
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  await waitFor(() => { expect(host.collaborationGroupMessages).toHaveBeenCalledTimes(1) })
  view.unmount()
  await act(async () => { pending.reject(Error('offline')); await pending.promise.catch(() => undefined) })
})

it('removes the previous workspace ledger immediately when the workspace changes', async () => {
  let selected = workspaceId, notify = () => {}
  const host = { collaborationGroupPreparation: vi.fn(async () => ({ state: 'group_active' as const,
    group_id: groupId, workspace_id: workspaceId, session_id: sessionId, version: 2 as const, last_seq: 1 })),
  collaborationGroupMessages: vi.fn(async () => ({ state: 'page' as const,
    items: [{ id: 'one', seq: 1, actor_kind: 'human', actor_ref: 'owner', body: 'private message', created_at: 1 }],
    next_seq: 1, has_more: false, last_seq: 1 })) }
  Reflect.set(window, '__DSH_DESKTOP_HOST__', host)
  render(<GroupChatDock {...({ sessionId, host, workspaceId: () => selected,
    subscribeWorkspace: (listener: () => void) => { notify = listener; return () => { notify = () => {} } },
    t: makeTranslate(en) } as Parameters<typeof GroupChatDock>[0])} />)
  await waitFor(() => { expect(screen.getByText('private message')).toBeTruthy() })
  act(() => { selected = '33333333-3333-4333-8333-333333333333'; notify() })
  expect(screen.queryByText('private message')).toBeNull()
})
