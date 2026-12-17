/** REQ-20261020-0010: Bot members of the current original Session group. */
import { useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { ScopedAgentItem, WorkspaceBridge } from './project-scope.ts'
import { clearProxyIntent, readProxyIntent, writeProxyIntent } from './proxy-intent-store.ts'
import type { ProxyIntent } from './proxy-intent-store.ts'
import { clearLeaveDecisionIntent, readLeaveDecisionIntent, writeLeaveDecisionIntent } from './leave-decision-intent-store.ts'
import type { LeaveDecisionIntent } from './leave-decision-intent-store.ts'
import css from './GroupChatDock.module.css'

type Member = {
  member_id: string
  actor_kind: 'human' | 'bot' | 'slark_agent' | 'system'
  actor_ref: string
  role: 'owner' | 'member'
  cycle: number
  joined_seq: number
  sources: ('manual' | 'personal_proxy')[]
  agent: { project_id: string; agent_id: string } | null
}
type Snapshot = {
  state: 'snapshot'
  group_id: string
  membership_version: number
  last_seq: number
  members: Member[]
}
type Receipt = {
  state: 'recorded'
  operation: 'join' | 'agent_join' | 'leave' | 'proxy_attach' | 'proxy_revoke'
  member_id: string
  membership_version: number
  seq: number
}
export type GroupMemberCommand =
  | { operation: 'inflight'
    workspace_id: string
    session_id: string
    member_id: string
    after_delivery_id: string
    limit: number }
  | { operation: 'decide'
    workspace_id: string
    session_id: string
    request_id: string
    member_id: string
    member_cycle: number
    delivery_id: string
    decision: 'continue' | 'request_stop' }
  | { operation: 'bots'
    workspace_id: string
    session_id: string
    after_bot_id: string
    limit: number }
  | { operation: 'proxy_status'
    workspace_id: string
    session_id: string }
  | { operation: 'proxy_select'
    workspace_id: string
    session_id: string
    request_id: string
    expected_binding_epoch: number
    bot_id: string }
  | { operation: 'proxy_replace'
    workspace_id: string
    session_id: string
    request_id: string
    expected_binding_epoch: number
    bot_id: string }
  | { operation: 'proxy_unbind'
    workspace_id: string
    session_id: string
    request_id: string
    expected_binding_epoch: number }
  | { operation: 'proxy_attach'
    workspace_id: string
    session_id: string
    request_id: string
    expected_membership_version: number
    bot_id: string
    binding_id: string
    binding_epoch: number }
  | { operation: 'status'; workspace_id: string; session_id: string }
  | { operation: 'receipt'; workspace_id: string; session_id: string; request_id: string }
  | {
    operation: 'join'
    workspace_id: string
    session_id: string
    request_id: string
    expected_membership_version: number
    bot_id: string
  }
  | {
    operation: 'agent_join'
    workspace_id: string
    session_id: string
    request_id: string
    expected_membership_version: number
    project_id: string
    agent_id: string
  }
  | {
    operation: 'leave'
    workspace_id: string
    session_id: string
    request_id: string
    expected_membership_version: number
    member_id: string
  }
export type GroupMemberReply = Snapshot | Receipt |
  { state: 'inflight'
    member_id: string
    member_cycle: number
    deliveries: { delivery_id: string
      message_seq: number
      payload_digest: string
      state: 'pending_reconciliation'
      decision: 'continue' | 'request_stop' | null }[]
    next_cursor: string | null } |
  { state: 'decision_recorded'
    delivery_id: string
    member_id: string
    member_cycle: number
    decision: 'continue' | 'request_stop' } |
  { state: 'bot_roster'
    bots: { bot_id: string
      actor_ref: string
      display_name: string }[]
    next_cursor: string | null } |
  { state: 'proxy_binding'
    binding_id: string | null
    binding_epoch: number
    bot_ref: string | null
    binding_state: 'unbound' | 'active' | 'transferring' | 'needs_reselection' } |
  { state: 'proxy_bound'
    binding_id: string
    binding_epoch: number
    bot_ref: string } |
  { state: 'proxy_changed'
    operation: 'replace' | 'unbind'
    binding_id: string
    binding_epoch: number
    bot_ref: string | null
    binding_state: 'transferring' | 'unbound' } |
  { state: 'missing' | 'conflict' | 'retry_required' }
export interface GroupMemberBridge extends WorkspaceBridge {
  collaborationGroupMembers?(command: GroupMemberCommand): Promise<GroupMemberReply>
}
type Host = GroupMemberBridge
type Change = Extract<GroupMemberCommand, { operation: 'join' | 'agent_join' | 'leave' | 'proxy_attach' }>
type InFlight = Extract<GroupMemberReply, { state: 'inflight' }>
type Props = PropsLocale<'slarkAgent'> & {
  host: Host
  workspaceId: string
  sessionId: SessionId
  groupId: string
}
const botIdPattern = /^[A-Za-z0-9_-]{1,200}$/u
const memberLabel = (member: Member, choices: readonly ScopedAgentItem[]): string => {
  const agent = member.agent
  if (!agent) return member.actor_ref
  const loaded = choices.find(item => item.project_id === agent.project_id &&
    item.agent_id === agent.agent_id)
  return loaded ? `${loaded.agent_name} · ${loaded.project_name}` :
    `${agent.agent_id} · ${agent.project_id}`
}

export function GroupMemberDock({ host, workspaceId, sessionId, groupId, t }: Props) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [botId, setBotId] = useState('')
  const [roster, setRoster] = useState<Extract<GroupMemberReply, { state: 'bot_roster' }> | null>(null)
  const [rosterBusy, setRosterBusy] = useState(false)
  const [rosterUnavailable, setRosterUnavailable] = useState(false)
  const [agentChoices, setAgentChoices] = useState<ScopedAgentItem[]>([])
  const [agentCursor, setAgentCursor] = useState<string | null>(null)
  const [agentScopeVersion, setAgentScopeVersion] = useState<string | null>(null)
  const [agentBusy, setAgentBusy] = useState(false)
  const [agentUnavailable, setAgentUnavailable] = useState(false)
  const [proxyBusy, setProxyBusy] = useState(false)
  const [proxyUnavailable, setProxyUnavailable] = useState(false)
  const [proxyLabel, setProxyLabel] = useState<string | null>(null)
  const [proxyHandoffPending, setProxyHandoffPending] = useState(false)
  const [proxyNeedsReselection, setProxyNeedsReselection] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const [removalPending, setRemovalPending] = useState(false)
  const [removalNeedsDecision, setRemovalNeedsDecision] = useState(false)
  const [removalInventory, setRemovalInventory] = useState<InFlight | null>(null)
  const [decisionBusy, setDecisionBusy] = useState(false)
  const [decisionUnavailable, setDecisionUnavailable] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<Change | null>(null)
  const change = useRef<((command: Change) => Promise<void>) | null>(null)
  const pendingRef = useRef<Change | null>(null)
  const snapshotRef = useRef<Snapshot | null>(null)
  const botIdRef = useRef('')
  const rosterLoad = useRef<((after: string) => Promise<void>) | null>(null)
  const agentLoad = useRef<((after?: string) => Promise<void>) | null>(null)
  const proxySelect = useRef<(() => Promise<void>) | null>(null)
  const proxyUnbind = useRef<(() => Promise<void>) | null>(null)
  const proxyRequestId = useRef<string | null>(null)
  const unbindRequestId = useRef<string | null>(null)
  const pendingProxyIntent = useRef<ProxyIntent | null>(null)
  const pendingDecisionIntent = useRef<LeaveDecisionIntent | null>(null)
  useEffect(() => { snapshotRef.current = snapshot }, [snapshot])
  useEffect(() => { botIdRef.current = botId }, [botId])
  useEffect(() => {
    setSnapshot(null); setBotId(''); setUnavailable(false); setBusy(false); setPending(null)
    setRemovalPending(false); setRemovalNeedsDecision(false); setRemovalInventory(null)
    setDecisionBusy(false); setDecisionUnavailable(false)
    pendingDecisionIntent.current = readLeaveDecisionIntent(workspaceId, sessionId, groupId)
    snapshotRef.current = null; botIdRef.current = ''
    setRoster(null); setRosterBusy(false); setRosterUnavailable(false)
    setAgentChoices([]); setAgentCursor(null); setAgentScopeVersion(null)
    setAgentBusy(false); setAgentUnavailable(false)
    setProxyBusy(false); setProxyUnavailable(false); setProxyLabel(null)
    setProxyHandoffPending(false); setProxyNeedsReselection(false)
    const savedIntent = readProxyIntent(workspaceId, sessionId, groupId)
    pendingProxyIntent.current = savedIntent
    if (savedIntent?.bot_id) { setBotId(savedIntent.bot_id); botIdRef.current = savedIntent.bot_id }
    setProxyUnavailable(savedIntent !== null)
    proxyRequestId.current = savedIntent?.operation === 'proxy_unbind' ? null : savedIntent?.request_id ?? null
    unbindRequestId.current = savedIntent?.operation === 'proxy_unbind' ? savedIntent.request_id : null
    pendingRef.current = null
    if (!host.collaborationGroupMembers) return
    const operate = host.collaborationGroupMembers.bind(host)
    let disposed = false, inFlight = false, inFlightChange = false
    let proxyInFlight = false, proxyStatusInFlight = false, proxyStatusVersion = 0
    const current = () => !disposed && window.__DSH_DESKTOP_HOST__ === host
    const forgetProxyIntent = () => {
      pendingProxyIntent.current = null
      clearProxyIntent(workspaceId, sessionId, groupId)
    }
    const sendProxyIntent = async (intent: ProxyIntent): Promise<GroupMemberReply | null> => {
      if (pendingProxyIntent.current === null &&
        !writeProxyIntent(workspaceId, sessionId, groupId, intent)) return null
      pendingProxyIntent.current = intent
      const base = { workspace_id: workspaceId, session_id: sessionId,
        request_id: intent.request_id, expected_binding_epoch: intent.expected_binding_epoch }
      if (intent.operation === 'proxy_unbind')
        return operate({ operation: 'proxy_unbind', ...base })
      return operate({ operation: intent.operation, ...base, bot_id: intent.bot_id })
    }
    const loadProxyStatus = async () => {
      if (!current() || proxyInFlight || proxyStatusInFlight || !host.collaborationGroupMembers) return
      proxyStatusInFlight = true
      const version = proxyStatusVersion
      try {
        const result = await host.collaborationGroupMembers({ operation: 'proxy_status',
          workspace_id: workspaceId, session_id: sessionId })
        if (!current() || version !== proxyStatusVersion || result.state !== 'proxy_binding') return
        setProxyLabel(result.bot_ref)
        setProxyHandoffPending(result.binding_state === 'transferring')
        setProxyNeedsReselection(result.binding_state === 'needs_reselection')
      } catch { /* A missing Bot capability does not hide the group. Actions report their own errors. */ }
      finally { proxyStatusInFlight = false }
    }
    const load = async () => {
      if (!current() || inFlight || !host.collaborationGroupMembers) return
      inFlight = true
      try {
        const result = await host.collaborationGroupMembers({ operation: 'status',
          workspace_id: workspaceId, session_id: sessionId })
        if (!current()) return
        if (result.state !== 'snapshot' || result.group_id !== groupId) {
          setUnavailable(true); return
        }
        setSnapshot(result); setUnavailable(false)
        void loadProxyStatus()
      } catch { if (current()) setUnavailable(true) }
      finally { inFlight = false }
    }
    let rosterInFlight = false
    rosterLoad.current = async (after) => {
      /* v8 ignore next -- picker controls are disabled in flight and unmounted with the Host. */
      if (!current() || rosterInFlight || !host.collaborationGroupMembers) return
      rosterInFlight = true; setRosterBusy(true); setRosterUnavailable(false)
      try {
        const result = await host.collaborationGroupMembers({ operation: 'bots',
          workspace_id: workspaceId, session_id: sessionId, after_bot_id: after, limit: 50 })
        if (!current()) return
        if (result.state !== 'bot_roster') { setRosterUnavailable(true); return }
        setRoster(result)
      } catch { if (current()) setRosterUnavailable(true) }
      finally { rosterInFlight = false; if (current()) setRosterBusy(false) }
    }
    let agentInFlight = false
    agentLoad.current = async (after) => {
      if (!current() || agentInFlight || !host.collaborationWorkspace) return
      agentInFlight = true; setAgentBusy(true); setAgentUnavailable(false)
      try {
        const scope = await host.collaborationWorkspace({ workspace_id: workspaceId,
          session_id: sessionId, operation: { kind: 'get' } })
        if (!current()) return
        if (!scope.ok || !('selected_project_ids' in scope.value)) {
          setAgentUnavailable(true); return
        }
        const page = await host.collaborationWorkspace({ workspace_id: workspaceId,
          session_id: sessionId, operation: { kind: 'agents', query: {
            limit: 50, ...(after ? { cursor: after } : {}),
          } } })
        if (!current()) return
        if (!page.ok || !('items' in page.value) || !('scope_version' in page.value) ||
          page.value.scope_version !== scope.value.version) {
          setAgentUnavailable(true); return
        }
        const selected = new Set(scope.value.selected_project_ids)
        const choices = page.value.items.filter((item): item is ScopedAgentItem =>
          'agent_id' in item && selected.has(item.project_id) && item.available &&
          item.reason_code === 'ready')
        setAgentChoices(prior => after ? [...prior, ...choices] : choices)
        setAgentCursor(page.value.next_cursor)
        setAgentScopeVersion(scope.value.version)
      } catch { if (current()) setAgentUnavailable(true) }
      finally { agentInFlight = false; if (current()) setAgentBusy(false) }
    }
    change.current = async (command) => {
      /* v8 ignore next -- action controls are disabled during a change and removed with the Host. */
      if (!current() || !host.collaborationGroupMembers || inFlightChange) return
      inFlightChange = true
      pendingRef.current = command; setPending(command); setBusy(true); setUnavailable(false)
      try {
        const result = await host.collaborationGroupMembers(command)
        if (!current()) return
        if (result.state === 'recorded' && result.operation === command.operation) {
          pendingRef.current = null; setPending(null)
          if (command.operation === 'join') setBotId('')
          await load()
        } else if (result.state === 'conflict') {
          pendingRef.current = null; setPending(null); setUnavailable(true)
          await load()
        } else setUnavailable(true)
      } catch { if (current()) setUnavailable(true) }
      finally { inFlightChange = false; if (current()) setBusy(false) }
    }
    proxySelect.current = async () => {
      /* v8 ignore next -- the proxy button requires a snapshot, valid Bot and no pending command. */
      if (!current() || proxyInFlight || !host.collaborationGroupMembers ||
        !snapshotRef.current || !botIdPattern.test(botIdRef.current) || pendingRef.current) return
      proxyInFlight = true; proxyStatusVersion++; setProxyBusy(true); setProxyUnavailable(false)
      try {
        const selected = botIdRef.current
        let binding: { binding_id: string; binding_epoch: number; bot_ref: string } | null = null
        const saved = pendingProxyIntent.current
        if (saved) {
          if (saved.operation === 'proxy_unbind' || saved.bot_id !== selected) {
            setProxyUnavailable(true); return
          }
          const result = await sendProxyIntent(saved)
          if (!current()) return
          if (saved.operation === 'proxy_replace') {
            if (result?.state !== 'proxy_changed' || result.operation !== 'replace' ||
              result.bot_ref !== `deepseek-bot:${selected}`) { setProxyUnavailable(true); return }
            forgetProxyIntent(); proxyRequestId.current = null
            setProxyLabel(result.bot_ref); setProxyHandoffPending(true); setProxyNeedsReselection(false)
            return
          }
          if (result?.state !== 'proxy_bound' || result.bot_ref !== `deepseek-bot:${selected}`) {
            setProxyUnavailable(true); return
          }
          forgetProxyIntent(); proxyRequestId.current = null
          binding = result; setProxyLabel(result.bot_ref); setProxyNeedsReselection(false)
        } else {
          const status = await host.collaborationGroupMembers({ operation: 'proxy_status',
            workspace_id: workspaceId, session_id: sessionId })
          if (!current() || status.state !== 'proxy_binding') {
            if (current()) setProxyUnavailable(true)
            return
          }
          setProxyLabel(status.bot_ref)
          setProxyHandoffPending(status.binding_state === 'transferring')
          setProxyNeedsReselection(status.binding_state === 'needs_reselection')
          if (status.binding_state === 'active' && status.bot_ref === `deepseek-bot:${selected}` &&
          snapshotRef.current.members.some(member => member.actor_ref === status.bot_ref &&
            member.sources.includes('personal_proxy'))) return
          if (status.binding_state === 'active' && status.bot_ref === `deepseek-bot:${selected}`
          && status.binding_id) binding = { binding_id: status.binding_id,
            binding_epoch: status.binding_epoch, bot_ref: status.bot_ref }
          else if (status.binding_state === 'unbound') {
            const requestId = proxyRequestId.current ?? randomUUID()
            proxyRequestId.current = requestId
            const result = await sendProxyIntent({ operation: 'proxy_select', request_id: requestId,
              expected_binding_epoch: status.binding_epoch, bot_id: selected })
            if (!current() || result?.state !== 'proxy_bound' ||
            result.bot_ref !== `deepseek-bot:${selected}`) {
              if (current()) setProxyUnavailable(true)
              return
            }
            binding = result; forgetProxyIntent(); proxyRequestId.current = null; setProxyLabel(result.bot_ref)
            setProxyNeedsReselection(false)
          } else if (status.binding_state === 'active' ||
          status.binding_state === 'needs_reselection') {
            const requestId = proxyRequestId.current ?? randomUUID()
            proxyRequestId.current = requestId
            const result = await sendProxyIntent({ operation: 'proxy_replace', request_id: requestId,
              expected_binding_epoch: status.binding_epoch, bot_id: selected })
            if (!current() || result?.state !== 'proxy_changed' ||
            result.operation !== 'replace' || result.bot_ref !== `deepseek-bot:${selected}`) {
              if (current()) setProxyUnavailable(true)
              return
            }
            forgetProxyIntent(); proxyRequestId.current = null; setProxyLabel(result.bot_ref)
            setProxyHandoffPending(true); setProxyNeedsReselection(false)
            return
          }
        }
        const currentSnapshot = snapshotRef.current
        if (!binding) { setProxyUnavailable(true); return }
        void change.current?.({ operation: 'proxy_attach', workspace_id: workspaceId,
          session_id: sessionId, request_id: randomUUID(),
          expected_membership_version: currentSnapshot.membership_version,
          bot_id: selected, binding_id: binding.binding_id,
          binding_epoch: binding.binding_epoch })
      } catch { if (current()) setProxyUnavailable(true) }
      finally { proxyInFlight = false; if (current()) setProxyBusy(false) }
    }
    proxyUnbind.current = async () => {
      /* v8 ignore next -- the unbind button is disabled while a proxy command is active. */
      if (!current() || proxyInFlight || !host.collaborationGroupMembers) return
      proxyInFlight = true; proxyStatusVersion++; setProxyBusy(true); setProxyUnavailable(false)
      try {
        const saved = pendingProxyIntent.current
        if (saved && saved.operation !== 'proxy_unbind') { setProxyUnavailable(true); return }
        let result: GroupMemberReply | null
        if (saved) result = await sendProxyIntent(saved)
        else {
          const status = await host.collaborationGroupMembers({ operation: 'proxy_status',
            workspace_id: workspaceId, session_id: sessionId })
          if (!current() || status.state !== 'proxy_binding') {
            if (current()) setProxyUnavailable(true)
            return
          }
          if (status.binding_state === 'unbound') {
            setProxyLabel(null); setProxyHandoffPending(false); setProxyNeedsReselection(false); return
          }
          if (status.binding_state !== 'active') { setProxyUnavailable(true); return }
          const requestId = unbindRequestId.current ?? randomUUID()
          unbindRequestId.current = requestId
          result = await sendProxyIntent({ operation: 'proxy_unbind', request_id: requestId,
            expected_binding_epoch: status.binding_epoch, bot_id: null })
        }
        if (!current() || result?.state !== 'proxy_changed' || result.operation !== 'unbind' ||
          result.bot_ref !== null) {
          if (current()) setProxyUnavailable(true)
          return
        }
        forgetProxyIntent(); unbindRequestId.current = null; setProxyLabel(null); setProxyHandoffPending(true)
        setProxyNeedsReselection(false)
      } catch { if (current()) setProxyUnavailable(true) }
      finally { proxyInFlight = false; if (current()) setProxyBusy(false) }
    }
    void load()
    const timer = window.setInterval(() => { void load() }, 20_000)
    return () => { disposed = true; window.clearInterval(timer)
      change.current = null; rosterLoad.current = null; agentLoad.current = null; proxySelect.current = null
      proxyUnbind.current = null }
  }, [host, workspaceId, sessionId, groupId])
  const add = () => {
    /* v8 ignore next -- the Add button is disabled until a snapshot and valid Bot ID exist and while a change is pending. */
    if (!snapshot || !botIdPattern.test(botId) || pendingRef.current) return
    void change.current?.({ operation: 'join', workspace_id: workspaceId, session_id: sessionId,
      request_id: randomUUID(), expected_membership_version: snapshot.membership_version,
      bot_id: botId })
  }
  const addAgent = async (agent: ScopedAgentItem) => {
    if (!snapshot || !agentScopeVersion || !host.collaborationWorkspace || pendingRef.current ||
      busy || window.__DSH_DESKTOP_HOST__ !== host) return
    try {
      const scope = await host.collaborationWorkspace({ workspace_id: workspaceId,
        session_id: sessionId, operation: { kind: 'get' } })
      if (window.__DSH_DESKTOP_HOST__ !== host) return
      if (!scope.ok || !('selected_project_ids' in scope.value) ||
        scope.value.version !== agentScopeVersion ||
        !scope.value.selected_project_ids.includes(agent.project_id)) {
        setAgentUnavailable(true); return
      }
      void change.current?.({ operation: 'agent_join', workspace_id: workspaceId,
        session_id: sessionId, request_id: randomUUID(),
        expected_membership_version: snapshot.membership_version,
        project_id: agent.project_id, agent_id: agent.agent_id })
    } catch { if (window.__DSH_DESKTOP_HOST__ === host) setAgentUnavailable(true) }
  }
  const removeAgent = (memberId: string) => {
    if (!snapshot || pendingRef.current || busy || window.__DSH_DESKTOP_HOST__ !== host ||
      !snapshot.members.some(member => member.member_id === memberId && member.agent !== null)) return
    void change.current?.({ operation: 'leave', workspace_id: workspaceId,
      session_id: sessionId, request_id: randomUUID(),
      expected_membership_version: snapshot.membership_version, member_id: memberId })
  }
  const remove = async (memberId: string) => {
    /* v8 ignore next -- Remove buttons render only from a snapshot and are disabled while a change is pending. */
    if (!snapshot || pendingRef.current || removalPending || decisionBusy || !host.collaborationGroupMembers ||
      window.__DSH_DESKTOP_HOST__ !== host) return
    setRemovalPending(true); setRemovalNeedsDecision(false); setRemovalInventory(null)
    try {
      let cursor = ''
      let firstPage: InFlight | null = null
      let needsDecision = false
      do {
        const inventory = await host.collaborationGroupMembers({ operation: 'inflight',
          workspace_id: workspaceId, session_id: sessionId, member_id: memberId,
          after_delivery_id: cursor, limit: 100 })
        if (window.__DSH_DESKTOP_HOST__ !== host) return
        if (inventory.state !== 'inflight' || inventory.member_id !== memberId ||
          (firstPage !== null && inventory.member_cycle !== firstPage.member_cycle) ||
          (inventory.next_cursor !== null && inventory.next_cursor === cursor)) {
          setUnavailable(true); return
        }
        firstPage ??= inventory
        needsDecision ||= inventory.deliveries.some(item => item.decision === null)
        cursor = inventory.next_cursor ?? ''
        if (!inventory.next_cursor) break
      } while (true)
      if (needsDecision) {
        setRemovalInventory(firstPage); setRemovalNeedsDecision(true); return
      }
    } catch { if (window.__DSH_DESKTOP_HOST__ === host) setUnavailable(true); return }
    finally { if (window.__DSH_DESKTOP_HOST__ === host) setRemovalPending(false) }
    const currentSnapshot = snapshotRef.current
    if (!currentSnapshot?.members.some(member => member.member_id === memberId &&
      member.sources.includes('manual'))) { setUnavailable(true); return }
    void change.current?.({ operation: 'leave', workspace_id: workspaceId, session_id: sessionId,
      request_id: randomUUID(), expected_membership_version: currentSnapshot.membership_version,
      member_id: memberId })
  }
  const loadRemovalPage = async (cursor: string) => {
    /* v8 ignore next -- paging exists only while this inventory is rendered, with a live Host and enabled control. */
    if (!removalInventory || !host.collaborationGroupMembers || removalPending ||
      window.__DSH_DESKTOP_HOST__ !== host) return
    setRemovalPending(true); setUnavailable(false)
    try {
      const result = await host.collaborationGroupMembers({ operation: 'inflight',
        workspace_id: workspaceId, session_id: sessionId, member_id: removalInventory.member_id,
        after_delivery_id: cursor, limit: 100 })
      if (window.__DSH_DESKTOP_HOST__ !== host) return
      if (result.state !== 'inflight' || result.member_id !== removalInventory.member_id ||
        result.member_cycle !== removalInventory.member_cycle || result.next_cursor === cursor) {
        setUnavailable(true); return
      }
      setRemovalInventory(result)
    } catch { if (window.__DSH_DESKTOP_HOST__ === host) setUnavailable(true) }
    finally { if (window.__DSH_DESKTOP_HOST__ === host) setRemovalPending(false) }
  }
  const decide = async (deliveryId: string, decision: 'continue' | 'request_stop') => {
    /* v8 ignore next -- decision controls are rendered only for a live inventory and disabled while sending. */
    if (!removalInventory || !host.collaborationGroupMembers || decisionBusy ||
      window.__DSH_DESKTOP_HOST__ !== host) return
    const item = removalInventory.deliveries.find(row => row.delivery_id === deliveryId)
    /* v8 ignore next -- the event target is removed when its delivery or available decision changes. */
    if (!item || (item.decision !== null && item.decision !== decision &&
      pendingDecisionIntent.current?.delivery_id !== deliveryId)) return
    const saved = pendingDecisionIntent.current
    if (saved && (saved.member_id !== removalInventory.member_id ||
      saved.member_cycle !== removalInventory.member_cycle || saved.delivery_id !== deliveryId ||
      saved.decision !== decision)) { setDecisionUnavailable(true); return }
    const intent: LeaveDecisionIntent = saved ?? { request_id: randomUUID(),
      member_id: removalInventory.member_id, member_cycle: removalInventory.member_cycle,
      delivery_id: deliveryId, decision }
    if (!saved && !writeLeaveDecisionIntent(workspaceId, sessionId, groupId, intent)) {
      setDecisionUnavailable(true); return
    }
    pendingDecisionIntent.current = intent
    setDecisionBusy(true); setDecisionUnavailable(false)
    try {
      const result = await host.collaborationGroupMembers({ operation: 'decide',
        workspace_id: workspaceId, session_id: sessionId, ...intent })
      if (window.__DSH_DESKTOP_HOST__ !== host) return
      if (result.state !== 'decision_recorded' || result.delivery_id !== intent.delivery_id ||
        result.member_id !== intent.member_id || result.member_cycle !== intent.member_cycle ||
        result.decision !== intent.decision) { setDecisionUnavailable(true); return }
      clearLeaveDecisionIntent(workspaceId, sessionId, groupId)
      pendingDecisionIntent.current = null
      setRemovalInventory({ ...removalInventory,
        deliveries: removalInventory.deliveries.map(row => row.delivery_id === deliveryId
          ? { ...row, decision } : row) })
    } catch { if (window.__DSH_DESKTOP_HOST__ === host) setDecisionUnavailable(true) }
    finally { if (window.__DSH_DESKTOP_HOST__ === host) setDecisionBusy(false) }
  }
  if (!host.collaborationGroupMembers) return null
  return <section className={css.members} aria-label={t('group.members')}>
    <strong>{t('group.members')}</strong>
    {snapshot?.members.map(member => <div className={css.member} key={member.member_id}>
      <span>{memberLabel(member, agentChoices)}</span>
      {member.sources.includes('personal_proxy') && <small>{t('group.personalProxy')}</small>}
      {member.actor_kind === 'bot' && member.sources.includes('manual') &&
        <button type="button" disabled={busy || !!pending || removalPending || decisionBusy}
          onClick={() => { void remove(member.member_id) }}>
          {t('group.removeBot')}
        </button>}
      {member.actor_kind === 'slark_agent' && member.agent &&
        <button type="button" disabled={busy || !!pending}
          onClick={() => { removeAgent(member.member_id) }}>{t('group.removeAgent')}</button>}
    </div>)}
    <div className={css.memberAdd}>
      <label htmlFor="slark-group-bot-id">{t('group.botId')}</label>
      <input id="slark-group-bot-id" value={botId} maxLength={200}
        onChange={(event) => { setBotId(event.target.value) }} />
      <button type="button" disabled={rosterBusy}
        onClick={() => { void rosterLoad.current?.('') }}>{t('group.chooseBot')}</button>
      <button type="button" disabled={busy || !!pending || !botIdPattern.test(botId)}
        onClick={add}>{t('group.addBot')}</button>
      <button type="button" disabled={!snapshot || busy || proxyBusy || !!pending || !botIdPattern.test(botId)}
        onClick={() => { void proxySelect.current?.() }}>{t('group.makeProxy')}</button>
      <button type="button" disabled={busy || proxyBusy || !!pending}
        onClick={() => { void proxyUnbind.current?.() }}>{t('group.unbindProxy')}</button>
    </div>
    {roster && <div className={css.memberAdd}>
      {roster.bots.map(bot => <button key={bot.bot_id} type="button"
        onClick={() => { setBotId(bot.bot_id) }}>{bot.display_name}</button>)}
      {roster.next_cursor && <button type="button" disabled={rosterBusy}
        onClick={() => { void rosterLoad.current?.(roster.next_cursor as string) }}>
        {t('group.moreBots')}</button>}
    </div>}
    {rosterUnavailable && <p role="status">{t('group.botRosterUnavailable')}</p>}
    <div className={css.memberAdd}>
      <button type="button" disabled={agentBusy || busy || !!pending || !host.collaborationWorkspace}
        onClick={() => { void agentLoad.current?.() }}>{t('group.chooseAgent')}</button>
      {agentChoices.filter(agent => !snapshot?.members.some(member =>
        member.agent?.project_id === agent.project_id && member.agent.agent_id === agent.agent_id))
        .map(agent => <button type="button"
          key={`${agent.project_id}:${agent.agent_id}`}
          disabled={busy || !!pending || agentBusy}
          onClick={() => { void addAgent(agent) }}>
          {agent.agent_name} · {agent.project_name}
        </button>)}
      {agentCursor && <button type="button" disabled={agentBusy}
        onClick={() => { void agentLoad.current?.(agentCursor) }}>{t('group.moreAgents')}</button>}
    </div>
    {agentUnavailable && <p role="status">{t('group.agentRosterUnavailable')}</p>}
    {proxyLabel && <p>{t('group.personalProxy')}: {proxyLabel}</p>}
    {proxyHandoffPending && <p role="status">{t('group.proxyHandoffPending')}</p>}
    {proxyNeedsReselection && <p role="status">{t('group.proxyNeedsReselection')}</p>}
    {proxyUnavailable && <p role="status">{t('group.proxyUnavailable')}</p>}
    {unavailable && <p role="status">{t('group.memberUnavailable')}</p>}
    {removalNeedsDecision && <p role="status">{t('group.pendingWorkDecision')}</p>}
    {removalInventory && <div className={css.removalInventory}>
      {removalInventory.deliveries.map(item => <div key={item.delivery_id} className={css.removalItem}>
        <span>{t('group.pendingMessage')} #{item.message_seq}</span>
        {item.decision === 'continue' && <span>{t('group.workContinues')}</span>}
        {item.decision === 'request_stop' && <span>{t('group.stopAwaitingReceipt')}</span>}
        {(item.decision === null || pendingDecisionIntent.current?.delivery_id === item.delivery_id) && <>
          <button type="button" disabled={decisionBusy || removalPending}
            onClick={() => { void decide(item.delivery_id, 'continue') }}>{t('group.continueWork')}</button>
          <button type="button" disabled={decisionBusy || removalPending}
            onClick={() => { void decide(item.delivery_id, 'request_stop') }}>{t('group.requestStop')}</button>
        </>}
      </div>)}
      {removalInventory.next_cursor && <button type="button" disabled={removalPending || decisionBusy}
        onClick={() => { void loadRemovalPage(removalInventory.next_cursor as string) }}>
        {t('group.morePendingWork')}</button>}
    </div>}
    {decisionUnavailable && <p role="status">{t('group.decisionUnavailable')}</p>}
    {pending && <button type="button" disabled={busy}
      onClick={() => { void change.current?.(pending) }}>{t('group.retryMemberChange')}</button>}
  </section>
}
