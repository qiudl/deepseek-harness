# Sessions

English | [中文](session.zh.md)

The in-memory, event-sourced model of [dsh-session](../../packages/core/session). A `Session` is an **append-only log** of typed `SessionEvent`s — the single source of truth for an agent's whole interaction history. The LLM message history is *derived* from the log, never stored separately; replay is re-derivation from the same events. How the log is made **durable** (the persistence seam, backends, crash recovery) is the sibling concern on [persistence.md](persistence.md).

Source: [`packages/core/session/src/types.ts`](../../packages/core/session/src/types.ts)

`CollaborationTaskDurableCut` is a Host-only same-worker durable prefix witness: original call/result event references and the current turn end, checked against the actual loaded Session and stored events. It contains no message body or execution permission. A terminal prefix does not settle asynchronous children/providers; whole-task quiescence remains unknown unless every tracked body was cancelled before dispatch with its original durable cancellation result and turn end.

## `SessionEventMap` — the event vocabulary

The append-only event types. Merge-extensible: a plugin declares extra event types via declaration merging — e.g. the [compaction seam](compaction.md) adds `compaction/start` / `compaction/summary` / `compaction/end`, and `@deepseek-ai/dsh-hook-protocol` adds log-only `hook/invoked` / `hook/result` records for a hook bridge. Like `compaction/*`, these are NOT `SurfaceEventType`s (no `surfaceOp`). The generated [persistence log event catalog](../persistence-catalog.md) enumerates every member — core and merged — with its payload, surface badge, and declaration site.

```ts type-equiv
/** A user-role specialization of the shared message representation. */
interface UserMessage extends MessageBase {
  readonly role: 'user'
}
```

```ts type-equiv
/**
 * The merge-extensible, append-only source of truth for an agent interaction.
 * Message history is derived from this log. Every event is lossless JSON and
 * sequence numbers stay contiguous. Assistant attempt events embed their exact
 * compact raw streams so persistence stores one durable settlement per attempt.
 */
interface SessionEventMap {
  /**
   * Opens turn `turn` before the loop claims queued input or runs pre-step.
   * Rejection, empty input, cancellation, or failure may close it with no
   * step; otherwise the following identified `user/message` event or batch
   * records the messages entering the step.
   */
  'turn/start': { turn: number }
  /**
   * Closes turn `turn` with the {@link TurnEndReason} that ended it. A turn
   * with no entered step has no `step/start` or `step/end`. The loop does not await a
   * flush at turn boundaries: `dsh-session-checkpoint-policy` owns the
   * per-request durability checkpoint, and consumers that read storage after
   * `whenIdle()` flush themselves. Success commits the turn; rejection is
   * reported live and does not prevent later work.
   */
  'turn/end': { turn: number; reason: TurnEndReason }
  /** Opens step `step` of turn `turn` — one model call plus the tool executions it requested. */
  'step/start': { turn: number; step: number }
  /** Closes step `step` of turn `turn`. */
  'step/end': { turn: number; step: number }
  /**
   * A user-role message on the model-visible surface: a direct human prompt
   * (the queued message claimed for this turn), a synthetic `agent.inject()`
   * context (file-change notices, subdir AGENTS.md, skill content, cron
   * notifications, …), or an entered goal continuation round. All three
   * project their `content` verbatim; `source` tells them apart.
   */
  'user/message': UserMessage
  /** An incremental agent session change admitted at the named turn and step. */
  'developer/message': {
    turn: number
    step: number
    message: DeveloperMessage
    /** Earlier request/header defining every tool addition; required exactly when additions are present. */
    headerSeq?: SessionSeq
  }
  /**
   * System instructions and notices on the model-visible surface. The first
   * accepted assembly reserves node 0, even with empty content. Later admissions
   * append new or changed sections independently of the route's capabilities.
   * Source metadata identifies canonical text and notices; retired records remove
   * a source from committed state. Empty active text withdraws its instructions
   * while preserving the source. Earlier messages retain their positions.
   * `source.reset` replaces committed state, including when compaction rebuilds
   * the initial system node from current instructions.
   * Empty system nodes remain in the surface but produce no model message.
   */
  'system/message': { turn: number; step: number; message: SystemMessage }
  /**
   * Assembled assistant message for one step (derived history uses this).
   * Carries the step's `usage` when the adapter reported token accounting, so
   * the model output and its accounting travel together (there is no separate
   * usage record). `usage` is absent when the adapter reported none. A turn
   * cancelled mid-stream finalizes its delivered text/reasoning prefix as this
   * event with `interrupted: true`; undispatched tool calls are absent. The
   * marker distinguishes that prefix without re-deriving interruption from turn
   * boundaries. An aborted turn with no such event streamed no visible content.
   */
  'assistant/message': {
    turn: number
    step: number
    message: AssistantMessage
    /** Exact timed model stream, compacted without joining delta boundaries. */
    stream: AssistantStreamRecord[]
    usage?: TokenUsage
    interrupted?: true
  }
  /**
   * One model attempt that committed no surface message. The embedded stream
   * preserves a failed, retried, cancelled, or stream-error attempt that
   * reached settlement without fabricating model-visible history.
   */
  'assistant/attempt': { turn: number; step: number; stream: AssistantStreamRecord[] }
  /**
   * The model requested one tool invocation: `name` with the raw `arguments`
   * JSON string exactly as the model produced it (unparsed). `callId` pairs the
   * call with its `tool/result`.
   */
  'tool/call': { turn: number; step: number; callId: ToolCallId; name: string; arguments: string }
  /**
   * A completed tool call's model-facing result, optional internal failure
   * identity and user-facing reason, and optional tool-private `meta`
   * presentation payload. The reason remains outside the model-facing message.
   * `meta` is
   * opaque to the core (the producing tool owns its shape and reads it back in
   * `presentResult`) but MUST be JSON-serializable: `Session.append`
   * runtime-validates all event data with `isJsonValue`, so a non-serializable
   * `meta` is rejected at the source, and the durable log reproduces the
   * identical card on replay. Absent
   * unless the tool attaches one (e.g. `dsh-tool-fs` carries its result-time
   * contextual diff here).
   */
  'tool/result': {
    turn: number
    step: number
    message: ToolResultMessage
    /**
     * Optional failure identity and raw user-facing reason, outside model content;
     * allowed only when the message has `isError: true`.
     */
    error?: { name: string; code: string; reason?: string }
    meta?: JsonValue
  }
  /**
   * Full header for the next request, appended inside its step before dispatch.
   * It is log-only; the latest snapshot reconstructs the request header.
   */
  'request/header': {
    header: EpochHeader
    reason: RequestHeaderReason
    /** This request begins a distinct model-message series, independently of the header reason. */
    startsSeries?: true
  }
  /**
   * Route metadata for the next request, logged only when the route, capacity,
   * or system prompt update mode changes. It does not participate in request
   * reconstruction, header equality, or system-section admission. The bound
   * prepared call's capabilities determine adapter representation.
   */
  'request/context': RequestContext
  /**
   * Separates inherited or restored history from later lifecycle-owned work.
   * This log-only marker need not be at {@link Session.firstLiveSeq}: a fork
   * seed can already contain its tagged marker and child-owned synthetic
   * closers before construction.
   *
   * A fresh fork child owns one `{ inherited: true }` marker at its exact
   * inherited-prefix cut, even when that prefix ends in an ancestor marker.
   * `buildForkSeed` appends that marker before any synthetic closers; the
   * `Session` constructor supplies it when given only the inherited prefix.
   * The last tagged marker is the current Session's cut; untagged markers
   * keep ordinary restore and replay lifecycle boundaries.
   *
   * Only the `Session` constructor and `buildForkSeed` may create this marker.
   * Session append does not reject other writers, so a plugin appending one
   * would silently classify every live bracket before it as seed history.
   *
   * An owner of a standalone open/close bracket (`compaction/start` …
   * `compaction/end`) reads it because seed history and live work are otherwise
   * byte-identical: an unmatched opening marker before this event belongs to
   * an ended lifecycle, whatever ended it. NOT a liveness signal about other
   * writers — a concurrently live session holds its own boundary elsewhere,
   * so tolerating concurrent writers needs a signal beyond the log.
   */
  'session/end-seed': { inherited?: true }
}
```

`UserMessage` is the identified, frozen user-role value shared by ordinary prompts, injected context, steering, and live inbox events. Event wrappers add only event-local position or outcome facts; the loop adds only driver-owned routing state while an item remains pending.

<a id="the-request-header-event-requestheader"></a>

### The request header event: `request/header`

The request envelope — the `EpochHeader` (call config + markers for adapter-supplied defaults + assembled tool schemas) — is logged session state, so every conversation request is a pure function of the log (the reconstructability Agent Note). The rendered system prompt is not part of the header: it is derived history, the `system/message` event at surface node 0 and any later in-history system node ([decision](../../.agents/notes/implemented/architecture/2026-09-02-system-prompt-as-surface-node.md)), so ordinary prompt changes append system nodes and leave the header unchanged. A full `request/header` snapshot with reason `'initial'` or `'resume'` records each loop-instance boundary; a changed request appends a snapshot with reason `'change'`; and an unchanged envelope beginning an explicitly declared message series or following a surface replacement appends a snapshot with reason `'series'`. An `'initial'`, `'resume'`, or `'change'` snapshot carries `startsSeries: true` when that request also begins a series; reason `'series'` already records that fact. Ordinary append-only later Turns, further Steps, and retries in the same model-message series inherit the latest snapshot. `requestHeaderStateDefinition.apply` reconstructs the header by selecting the latest snapshot; `session.requestHeader()` returns that state. The event is not a `SurfaceEventType`: it produces no LLM message.

```ts type-equiv
/**
 * Logged request state outside derived history: call config and tools. The
 * system prompt is derived history — the initial and subsequent `system/message` nodes.
 * The latest full `request/header` snapshot reconstructs the header; canonical
 * empty optional fields are absent.
 */
interface EpochHeader {
  /** The conversation's call configuration (provider, model, reasoning effort, and sampling scalars). */
  config: LlmCallConfig
  /** Effective config fields materialized from the exact adapter rather than proposed by a caller. */
  adapterDefaults?: LlmCallConfigAdapterDefaults
  /** Assembled tool schemas; absent for a tool-less request. */
  tools?: ToolSchema[]
  /** Retired request text; system prompts belong to system/message events.
   * @persistenceReserved
   */
  system?: never
}
```

Current event acceptance requires canonical `request/header.header`: any `system` field is forbidden, and `tools: []` and `adapterDefaults: {}` must be omitted. Whitespace-only system-message content, `config.stop: []`, and nested extensions remain unchanged. Seed, append, and current persistence reads reject noncanonical headers rather than silently normalizing them; [the V3 envelope decision](../../.agents/notes/implemented/architecture/2026-09-06-v3-canonical-session-envelopes.md) owns historical conversion. Legacy v0 logs containing `request/header-delta` or its full-snapshot `fallback` reason are rejected rather than replayed incompletely.

### The route capacity event: `request/context`

Route context metadata is separate logged state, appended beside `request/header` in the same step only when provider, model, capacity, or `systemPromptUpdate` changes. These fields describe the prepared route and remain outside `EpochHeader`; they do not select system admission or become LLM messages. `session.requestContext()` returns the latest record, the state of `requestContextStateDefinition`. An absent `contextWindow` or `systemPromptUpdate` clears the previous route’s corresponding value.

```ts type-equiv
/** Registration-bound metadata for one resolved model route. */
interface RequestContext {
  /** Registered provider route the metadata belongs to. */
  provider: string
  /** Provider-owned model id the metadata belongs to. */
  model: string
  /** Maximum combined request and response context in tokens, when advertised. */
  contextWindow?: number
  /** `'in-history'` when the route reads the latest `system` message at any position as the effective system prompt. */
  systemPromptUpdate?: SystemPromptUpdate
}
```

## `SessionEvent<T>` — one log entry

A proper discriminated union over `type` (not independent `type`/`data` unions), so `switch (event.type)` narrows `event.data` without casts. `seq` is the monotonic position in the log (`seq = log.length`); `time` is epoch ms.

```ts type-equiv
/** Sequence number of one existing event in a Session log. */
type SessionSeq = BrandedNumber<'SessionSeq'>
```

```ts type-equiv
/** A Session log gap, prefix length, or read offset, which may equal the event count. */
type SessionLogOffset = BrandedNumber<'SessionLogOffset'>
```

```ts type-equiv
/** Inclusive Session event watermark, or `-1` before any event exists. */
type SessionSeqCursor = SessionSeq | -1
```

```ts type-equiv
/** One existing Session event position, or explicit absence. */
type OptionalSessionSeq = SessionSeq | null
```

`SessionSeq(value)` and `SessionLogOffset(value)` admit only non-negative safe integers and reject negative zero. They add compile-time brands without changing the serialized number; arithmetic returns an ordinary `number` that callers must admit again through the constructor for its intended role.

```ts type-equiv
/**
 * One immutable entry in the session log.
 *
 * A proper discriminated union over `type` (not independent `type`/`data`
 * unions), so `switch (event.type)` narrows `event.data` without casts.
 *
 * The {@link sourceEventSeqs} and {@link surfaceOp} fields are conditional:
 * they only exist on {@link SurfaceEventType} variants (`system/message`, `user/message`,
 * `assistant/message`, `tool/result`).
 * Non-surface events (boundary markers, attempts, errors) never carry
 * surface metadata — the compiler enforces this at `Session.append()`
 * call sites.
 */
type SessionEvent<T extends SessionEventType = SessionEventType> = {
  [K in SessionEventType]: {
    type: K
    /** Monotonic sequence number within the session. */
    seq: SessionSeq
    /** Unix epoch milliseconds. */
    time: number
    data: SessionEventMap[K]
    /**
     * Marks an event a reader may safely skip when it does not recognize
     * `type`. Absent means required: a reader meeting an unrecognized type
     * without this marker MUST refuse to reconstruct the session instead of
     * silently dropping the event, because an unrecognized required event may
     * change how the rest of the log is interpreted. A writer sets `true` only
     * on purely informational records whose loss cannot affect reconstruction;
     * defaulting to required means a forgotten marker over-refuses (an
     * inconvenience) rather than silently resuming a gutted session.
     */
    ignorable?: true
  } & (K extends SurfaceEventType ? SurfaceIntent<K> : {
    surfaceOp?: never
    sourceEventSeqs?: never
  })
}[T]
```

`SessionEventType = keyof SessionEventMap`. Because `SessionEventMap` is merge-extensible, switches over `SessionEvent` must NOT use `assertNever` — a plugin-added variant is a valid unknown value; handle the known cases and fall through `default`.

Every surface event requires `surfaceOp`; known log-only events forbid both surface metadata fields. Native unknown or obsolete ignorable envelopes remain opaque. `assistant/message` embeds its provider stream and forbids `sourceEventSeqs`. System, user, and tool surface events may cite a complete non-empty set of unique earlier events when source attribution or replacement coverage requires it. A `tool/result` may carry `data.error` only when its message has `isError: true`; failure identity remains optional for failed results.

<a id="surface-types"></a>

## Surface types

Message-producing types (`SurfaceEventType`: `system/message`, `developer/message`, `user/message`, `assistant/message`, `tool/result`) declare placement in the ordered derived surface. System messages contain section updates and full resets; the [system-prompt package](../../packages/core/system-prompt/README.md) owns their meaning. A system message at node 0 permits only a system replacement over exactly that node; later system nodes can be shadowed by compaction. See the [session surface Agent Note](../../.agents/notes/implemented/architecture/2026-06-18-session-surface.md).

### `SurfaceEventType` — the message-producing subset of event types

```ts type-equiv
/**
 * The subset of {@link SessionEventType} values whose events produce LLM
 * messages and are eligible to appear on the ordered surface. Only these
 * event types may carry {@link SurfaceOp}; system, user, and tool events may also cite
 * earlier sources through {@link SessionEvent.sourceEventSeqs}.
 */
type SurfaceEventType =
  | 'system/message'
  | 'developer/message'
  | 'user/message'
  | 'assistant/message'
  | 'tool/result'
```

### `SurfaceOp` — how an event entered the surface

```ts type-equiv
/**
 * How a session event entered the ordered surface. Only valid on
 * {@link SurfaceEventType} events.
 *
 * - `'append'`: added to the tail — normal path for user/assistant/tool
 *   messages.
 * - `{ op: 'replace', startSeq, endSeq }`: replaces surface nodes from `startSeq`
 *   (inclusive) through `endSeq` (inclusive) with this node. Both must exist as
 *   surface nodes in the current surface. `startSeq === endSeq` replaces a single
 *   node. The node's {@link SessionEvent.sourceEventSeqs} must include every
 *   shadowed surface node. Used by compaction; any surface-replacing producer
 *   may use it.
 */
type SurfaceOp =
  | 'append'
  | { op: 'replace'; startSeq: SessionSeq; endSeq: SessionSeq }
```

`'append'` adds at the tail. `replace` has exactly `op`, `startSeq`, and `endSeq`; it shadows the inclusive span between current surface nodes and inserts the new event in their place. Equal endpoints replace one entry. All referenced events must precede the new event in the log. Positions follow surface order, not numeric sequence order.

### `SurfaceIntent` — the parameter to `session.append()`

```ts type-equiv
/**
 * Surface placement and cited source-event seqs for {@link Session.append}. Required on
 * message-producing events and forbidden on log-only events.
 */
type SurfaceIntent<T extends SurfaceEventType = SurfaceEventType> = {
  surfaceOp: SurfaceOp
} & (T extends 'assistant/message' ? {
  /** Assistant messages embed their provider stream instead of citing source events. */
  sourceEventSeqs?: never
} : {
  /** Complete non-empty set of known earlier source-event seqs. */
  sourceEventSeqs?: SessionSeq[]
})
```

Required for `SurfaceEventType` events — every message-producing event must declare how it joins the surface, the sole source of derived model history. A human-facing transcript is the other projection and reads the log's append-origin events instead, because the surface deliberately shadows the ranges a replacement summarizes (`isAppendSurfaceEvent` in [dsh-session](../../packages/core/session/README.md)). Non-surface types reject it at compile time.

`assistant/message` cannot carry `sourceEventSeqs`; its `stream` owns exact provider evidence. Other surface events omit the field when they cite no earlier event and use a complete non-empty list when they do.

<a id="plugin-owned-message-projections"></a>
### Plugin-owned message projections

Content-changing plugins mark their event declaration with `@messageProjection` and register a pure definition through `ctx.sessions.registerMessageProjection()`. Session validates the complete decision through that definition before commit, applies its immutable message updates, and advances `contentGeneration`. It rejects missing interpreters, including on restore and detached folding; unloading a used definition blocks cached reads. Detached readers pass explicit definitions to `foldSurface(events, projections)` and apply `projectedMessages` through `deriveEventMessage()`. The installed format catalog assembles first-party definitions for offline readers. The [image-offload plugin](compaction.md#image-offload) owns its image-specific event and interpretation.

```ts type-equiv
/** Readonly history immediately before a message-projection event. */
interface SessionMessageProjectionContext {
  /** Current message-producing event sequences in model-visible order. */
  nodes: readonly SessionSeq[]
  /** Contiguous event window; entries at or beyond the candidate seq are not committed inputs. */
  events: readonly SessionEvent[]
  /** Absolute sequence of the window's first event. */
  baseSeq: SessionLogOffset
  /** Previously projected messages keyed by their original event sequences. */
  messages: ReadonlyMap<SessionSeq, Message>
}
```

```ts type-equiv
/** Pure interpretation of one plugin-owned event that changes existing message content. */
interface SessionMessageProjection<T extends SessionEventType = SessionEventType> {
  /** Event interpreted by this definition; declare it with `@messageProjection` in SessionEventMap. */
  type: T
  /**
   * Validate the complete durable decision before returning any updates. Preserve
   * message identities and publish immutable copies without mutating the input.
   * @param event - candidate event, not yet applied to the supplied history.
   * @param context - history preceding this decision.
   * @returns changed current messages keyed by their original sequences.
   * @throws when the durable decision cannot be applied to this history.
   */
  project(event: SessionEvent<T>, context: SessionMessageProjectionContext): ReadonlyMap<SessionSeq, Message>
}
```

### `SessionSurface` — the live readonly surface projection

`Session.surface` returns the session's stable `SessionSurface` view. The same incremental manager validates append candidates before commit and advances this projection from committed events; callers can observe membership and replacement generation but cannot invoke validation.

`SurfaceManager(log, baseSeq?, projections?)` can instead fold a contiguous loaded window whose first event has the absolute sequence `baseSeq`. Every event remains contiguous in that absolute sequence space, and a replacement that crosses the window head fails because its declared range is absent.

```ts type-equiv
/** One system node on the current surface, including an empty head. */
interface SystemSurfaceNode {
  readonly seq: SessionSeq
  /** Whether the logged content array has no blocks; a node with empty text blocks is not empty. */
  readonly isEmpty: boolean
}
```

```ts type-equiv
/** Readonly live projection of the message-producing session events. */
interface SessionSurface {
  /** Current surface event sequences in model-visible order. */
  readonly nodes: readonly SessionSeq[]
  /** Current system nodes in surface order, scanned from the surface on each read; citations do not affect membership. */
  readonly systemNodes: readonly SystemSurfaceNode[]
  /** Monotonic count of committed positional replacements. */
  readonly replaceGeneration: number
  /** Monotonic count of committed replacements and plugin-owned message changes. */
  readonly contentGeneration: number
}
```

### `SurfaceFoldReplacement` and `SurfaceFoldResult` — a complete surface replay

`foldSurface(events, projections)` returns detached current event sequences together with the actual sequences shadowed by each declared replacement range. The live manager uses the same transitions without retaining replacement history. Its `replaceGeneration` increments for each committed replacement so incremental consumers can distinguish pure tail growth from a rewrite.

```ts type-equiv
/** One replacement operation observed while folding a session surface. */
interface SurfaceFoldReplacement {
  /** Seq of the event that replaced the prior surface range. */
  seq: SessionSeq
  /** Declared inclusive start seq of the replaced surface range. */
  start: SessionSeq
  /** Declared inclusive end seq of the replaced surface range. */
  end: SessionSeq
  /** Actual surface entries removed by the operation, in surface order. */
  shadowedSeqs: SessionSeq[]
}
```

```ts type-equiv
/** Complete result of replaying the surface operations in a session log. */
interface SurfaceFoldResult {
  /** Current surface event sequences in model-visible order. */
  nodes: SessionSeq[]
  /** Replacement operations in event order. */
  replacements: SurfaceFoldReplacement[]
  /** Immutable projected messages, keyed by their original event sequences. */
  projectedMessages: ReadonlyMap<SessionSeq, Message>
}
```

## `Session` public API

### `SessionEventInput` — one proposed event

```ts type-equiv
/** One positional event call proposed for append, without assigned sequence or time. */
type SessionEventInput = {
  [K in SessionEventType]: readonly [type: K, data: SessionEventMap[K], ...opts: K extends SurfaceEventType ? [opts: SurfaceIntent<K>] : []]
}[SessionEventType]
```

Each array member keeps its event type paired with its payload and requires surface intent only for message-producing events.

`Session` is the interface that every Session-typed parameter, event payload, and `ctx.sessions` result names. `@deepseek-ai/dsh-session` declares it with its state accessors, append method, and history projections.

```ts type-equiv
/**
 * An event-sourced session: an append-only log of {@link SessionEvent}s with
 * its storage header, and the request state and message history derived from
 * that log. The Session Store package declares the implementing class over
 * Session data, and plugins reach live instances through `ctx.sessions`.
 * @typert object
 */
interface Session {
  /** The ordered surface over this session's event log. */
  readonly surface: SessionSurface

  /**
   * Detached, deep-frozen creation metadata (format version, cwd, lineage,
   * and whether fork history exists). Supplied by the Session data the
   * implementation is constructed over. Kept out of the event log — it is a
   * storage concern, not replayable conversation state.
   */
  readonly header: SessionHeader

  /** Number of leading events inherited from this Session's fork parent. */
  readonly inheritedEventCount: SessionLogOffset

  /** The session identity, derived from its durable header's single copy. */
  readonly id: SessionId

  /**
   * The constructor seed length (0 without one), before any marker appended
   * during construction. Seed events never publish on `session/event`. A
   * marker appended before the store attaches occupies this seq without
   * publishing either; otherwise this seq is available for the next append.
   *
   * This in-process offset is not persisted. A fork seed can already contain
   * the child's inherited marker and synthetic closers, so its child-owned
   * history starts at {@link inheritedEventCount}, before this offset. A
   * resumed Session's seed contains its full stored log, while its inherited
   * count keeps the durable fork cut. Consumers needing complete canonical
   * history start at seq 0.
   */
  readonly firstLiveSeq: SessionLogOffset

  /**
   * First event produced for this object lifecycle. A new fork includes its
   * child-owned seed marker and closers; a restored Session starts after its
   * complete stored prefix. This in-process capture offset is not persisted.
   */
  readonly firstLifecycleSeq: SessionLogOffset

  /**
   * Return the immutable event stored at one exact sequence number.
   * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
   * See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
   * @param seq - event sequence number.
   * @returns the accepted event, or undefined when the log does not contain it.
   */
  eventAt(seq: SessionSeq): SessionEvent | undefined

  /**
   * Materialize an immutable snapshot of a half-open event sequence range.
   * A full current snapshot is reused until the next append; every previously
   * returned snapshot remains stable after later appends.
   * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
   * See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
   * @param fromSeq - non-negative inclusive sequence number; defaults to the log start.
   * @param toSeqExclusive - non-negative exclusive sequence number; defaults to the current end.
   * @returns a frozen array of the selected deeply frozen events.
   */
  snapshotEvents(fromSeq?: SessionLogOffset, toSeqExclusive?: SessionLogOffset): readonly SessionEvent[]

  /**
   * Read an immutable snapshot of a half-open event sequence range.
   * The range is captured when the call starts; later appends do not change the result.
   * @param fromSeq - non-negative inclusive sequence number; defaults to the log start.
   * @param toSeqExclusive - non-negative exclusive sequence number; defaults to the current end.
   * @returns a frozen array of the selected deeply frozen events.
   */
  readEvents(fromSeq?: SessionLogOffset, toSeqExclusive?: SessionLogOffset): Promise<readonly SessionEvent[]>

  /**
   * Return this Session's events after its fork-inherited prefix.
   * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
   * See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
   * @returns a fresh array containing child-owned events in log order.
   */
  ownEvents(): readonly SessionEvent[]

  /**
   * Whether one existing event position is outside the fork-inherited prefix.
   * @param seq - event position in this Session.
   * @returns true when the event belongs to this Session rather than its parent.
   */
  isOwnSeq(seq: SessionSeq): boolean

  /** The next event's sequence number — always the log length (the `seq = log.length` contiguity contract). */
  readonly seq: SessionLogOffset

  /** Current event while synchronously notifying a batch's observers. */
  readonly currentBatchPublication: SessionEvent | undefined

  /**
   * Append consecutive events together after validating every candidate and dispatch.
   * Observers read the complete committed log and final message surface.
   * Listener registration changes during publication take effect on the next append.
   * Persistence listeners retain their own durability rules.
   * @param inputs - event payloads and surface intents in commit order. An empty array records no events.
   * @returns immutable committed events in the same order.
   * @throws if the Session cannot accept writes, including an empty append, or any candidate or synchronous dispatch validation fails.
   */
  append(inputs: readonly SessionEventInput[]): readonly SessionEvent[]

  /**
   * Append one typed event to the log and synchronously notify observers via
   * the store-owned, module-private publication hooks. The hot path never blocks
   * on I/O — persistence plugins buffer asynchronously. Once the event enters
   * the log, the append is committed: observer failures are logged and
   * contained per listener, so they do not change the return value or prevent
   * later listeners from observing the same accepted event.
   * Independent Sessions append without notifying store observers. Once a store
   * prepares or enters the instance, writes require a completed creation
   * announcement and remain disabled after removal.
   *
   * @param type - The event type (key of {@link SessionEventMap}).
   * @param data - The event payload; must be JSON-serializable.
   * @param opts - Surface metadata: `surfaceOp` controls how the event enters
   *   the ordered surface; `sourceEventSeqs` lists the seq numbers of earlier
   *   events this one derives from. REQUIRED for
   *   {@link SurfaceEventType} events (every message-producing event must
   *   declare how it joins the surface, the sole source of derived model
   *   history) and
   *   rejected by the compiler for non-surface types like `turn/start` or
   *   `assistant/attempt`. Assistant messages embed their exact provider
   *   stream and cannot cite top-level source events.
   * @returns the logged event — its assigned `seq`/`time` plus the SNAPSHOT of
   *   `data` that entered the log, so reading `event.data` back sees the logged
   *   value, never the caller's still-mutable input.
   * @throws if a store-owned Session is unentered or its creation announcement
   *   has not completed, or if `data` or surface
   *   metadata is not losslessly JSON-serializable
   *   (BigInt, function, symbol, undefined, negative zero, non-finite number,
   *   circular reference, sparse array, or an exotic object such as
   *   Map/Set/Date/class instance), or when the candidate violates the
   *   request-header empty-field or tool-error consistency rules, or the
   *   canonical surface contract (marker shape and eligibility, unique
   *   earlier source-event references, positional replacement validity, and complete
   *   shadowed-node coverage). One iterative pass reads, validates, and
   *   copies each nested value once, so a stateful getter cannot supply one value
   *   to validation and another to storage. The event log is the durable source
   *   of truth, so a bad event fails at the append site rather than later during
   *   a backend flush. A synchronous internal dispatch validation failure or an
   *   append reentered while this acceptance/publication boundary is open also
   *   rejects before the log changes.
   */
  append<T extends SessionEventType>(
    type: T,
    data: SessionEventMap[T],
    ...opts: T extends SurfaceEventType ? [opts: SurfaceIntent<T>] : []
  ): SessionEvent<T>

  /**
   * The {@link EpochHeader} in force after the log's last header event — the
   * header the NEXT request will be compared against — or undefined before
   * the first `request/header` snapshot. The Session implementation maintains
   * it incrementally: each header event is folded once, when first seen, so a
   * per-step read costs O(new events).
   * @returns the canonical folded header, or undefined when no header event exists yet.
   */
  requestHeader(): EpochHeader | undefined

  /**
   * Return the latest resolved route metadata, or `undefined` before the first
   * `request/context` event. The Session implementation folds each event once.
   * @returns the latest immutable route metadata.
   */
  requestContext(): RequestContext | undefined

  /**
   * Fold unseen committed events into capability-independent tool history.
   * Initial access reconstructs inherited history; later reads consume only new events.
   * @returns an immutable snapshot for LLM request projection, including historical addition definitions.
   */
  toolHistory(): ToolHistory

  /**
   * Derive the LLM message history by walking the ordered sequences of
   * message-producing events maintained by `surfaceOp` markers. The
   * surface is the single source of derived history: every message-producing
   * append records its `surfaceOp`, so a raw event with no marker (a chunk, a
   * turn boundary) is correctly absent, and a compaction `replace` deletes the
   * shadowed nodes from the derivation. The projection rules are
   * {@link deriveEventMessage}, with logged message projections applied
   * without changing node membership or message identity.
   *
   * CACHED: pure tail growth costs O(new nodes); a replacement or message projection
   * ({@link SessionSurface.contentGeneration}) rebuilds. The returned array is
   * a fresh snapshot per call (later appends never grow an array a caller
   * already holds); the `Message` objects in it are SHARED and **deep-frozen**.
   * Unchanged content reuses frozen event data; projected blocks are frozen
   * derived copies. Consumers cannot mutate the log through either form.
   * @returns a fresh array of the shared, frozen derived history.
   */
  deriveMessages(): Message[]

  /**
   * Project one event with all committed message projections applied.
   * The original durable event remains unchanged.
   * @param event - the event to project.
   * @returns the derived message, or null when the event produces none.
   */
  deriveEventMessage(event: SessionEvent): Message | null
}
```

`@deepseek-ai/dsh-session-store` declares the implementing class. The body-stripped declaration keeps the retained `Session.fromData` constructor and the data members synchronized with source, including the `readonlyView` member that `dsh-session-data` contributes through module augmentation. Store operations remain in the generated [`ctx.sessions` section](#ctxsessions--sessionstore).

```ts public-api
/**
 * An event-sourced session: an append-only log of {@link SessionEvent}s.
 *
 * Plain class (not a Service) — instances are constructed over session data,
 * and plugins reach live instances through `ctx.sessions`.
 */
declare class Session implements SessionInterface {
  get surface(): SessionSurface;
  readonly header: SessionHeader;
  readonly inheritedEventCount: SessionLogOffset;
  get id(): SessionId;
  readonly firstLiveSeq: SessionLogOffset;
  readonly firstLifecycleSeq: SessionLogOffset;
  /**
     * Construct a detached Session over data that no other Session was
     * constructed from: replay its events through the surface and append the
     * marker that `mode` requires. Appends go through the data.
     * @param data - writable data whose header, events, and inherited cut are validated.
     * @param options.mode - `create` for new data, `restore` for opened stored data.
     * @param options.projections - pure interpreters for plugin-owned message changes.
     * @returns a detached session.
     * @throws when an event fails surface replay or requires a missing message interpreter.
     */
  static fromData(
      data: SessionData,
      options: SessionConstructionOptions & { readonly projections?: readonly SessionMessageProjection[] },
    ): Session;
  /**
     * Return the immutable event stored at one exact sequence number.
     * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
     * See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
     * @param seq - event sequence number.
     * @returns the accepted event, or undefined when the log does not contain it.
     */
  eventAt(seq: SessionSeq): SessionEvent | undefined;
  /**
     * Materialize an immutable snapshot of a half-open event sequence range.
     * A full current snapshot is reused until the next append; every previously
     * returned snapshot remains stable after later appends.
     * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
     * See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
     * @param fromSeq - non-negative inclusive sequence number; defaults to the log start.
     * @param toSeqExclusive - non-negative exclusive sequence number; defaults to the current end.
     * @returns a frozen array of the selected deeply frozen events.
     */
  snapshotEvents(
      fromSeq: SessionLogOffset = SessionLogOffset(0),
      toSeqExclusive: SessionLogOffset = this.seq,
    ): readonly SessionEvent[];
  /**
     * Read an immutable snapshot of a half-open event sequence range.
     * The range is captured when the call starts; later appends do not change the result.
     * @param fromSeq - non-negative inclusive sequence number; defaults to the log start.
     * @param toSeqExclusive - non-negative exclusive sequence number; defaults to the current end.
     * @returns a frozen array of the selected deeply frozen events.
     */
  readEvents(
      fromSeq: SessionLogOffset = SessionLogOffset(0),
      toSeqExclusive: SessionLogOffset = this.seq,
    ): Promise<readonly SessionEvent[]>;
  /**
     * Return the read-only view of this Session's data: the same object on every
     * call, sharing the log and seeing later appends.
     * @returns the data's view.
     */
  readonlyView(): ReadonlySessionData;
  /**
     * Return this Session's events after its fork-inherited prefix.
     * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
     * See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
     * @returns a fresh array containing child-owned events in log order.
     */
  ownEvents(): readonly SessionEvent[];
  isOwnSeq(seq: SessionSeq): boolean;
  get seq(): SessionLogOffset;
  get currentBatchPublication(): SessionEvent | undefined;
  append(inputs: readonly SessionEventInput[]): readonly SessionEvent[];
  append<T extends SessionEventType>(
      type: T,
      data: SessionEventMap[T],
      ...opts: T extends SurfaceEventType ? [opts: SurfaceIntent<T>] : []
    ): SessionEvent<T>;
  /**
     * The {@link EpochHeader} in force after the log's last header event — the
     * header the NEXT request will be compared against — or undefined before
     * the first `request/header` snapshot. Read from the `requestHeader` state
     * the Store registers on `sessionData`.
     * @returns the immutable header, or undefined when no header event exists yet.
     */
  requestHeader(): EpochHeader | undefined;
  /**
     * Return the latest resolved route metadata, or `undefined` before the first
     * `request/context` event. Read from the `requestContext` state the Store
     * registers on `sessionData`.
     * @returns the latest immutable route metadata.
     */
  requestContext(): RequestContext | undefined;
  /**
     * Return the capability-independent tool history for request projection.
     * Read from the `toolHistory` state the Store registers on `sessionData`.
     * @returns the immutable snapshot: the current series' active declarations
     * with the historical additions recorded by developer messages, or the
     * complete active declarations alone while the latest header lacks its
     * update record.
     * @throws `HarnessError` with code `SESSION_STATE_UNREGISTERED` when the state is not registered.
     */
  toolHistory(): ToolHistory;
  deriveMessages(): Message[];
  deriveEventMessage(event: SessionEvent): Message | null;
}
```

## Derived history: `deriveMessages()` and `deriveEventMessage()`

`Session.deriveMessages()` projects the event log into the `Message[]` the model sees — cached (each surface node projected once, when first seen; a surface rewrite rebuilds) and frozen (a fresh array per call over shared, deep-frozen messages, so mutating logged history through a projection is unrepresentable). `deriveEventMessage(event)` is the per-node pure function the fold applies — public so external reconstructors project a log prefix with exactly the same rules and cannot disagree with the cache. The projection rules:

- `user/message` → a user message carrying exact `content`; an optional envelope remains log-only display metadata.
- `assistant/message` → an assistant message with the provider and model that produced it plus optional adapter-private replay state. Its embedded compact stream is replay, usage, and UI evidence rather than a second message. An **empty-content** `assistant/message` is also skipped — a max-tokens step cut off with no content still records an `assistant/message` to hold its stream, usage, provider, and model, but a content-less assistant turn must not enter the provider transcript.
- `tool/result` → a first-class tool-role message carrying its result content and tool-call identity.
- `user/message` (injected context, i.e. non-`user` source) → a user-role message carrying its `content` verbatim at its chronological position; its typed source names the producer and carries any producer-specific data.

Everything else (`turn/*`, `step/*`, `assistant/attempt`, plugin-owned `llm/retry`) is structural and does not project into a message. Token accounting expands the embedded stream on each `assistant/message` or `assistant/attempt`, while the message's top-level `usage` remains the committed-message authority when present. A failed model-request attempt therefore retains its provider usage without fabricating an assistant message. Current logical validation rejects request headers and assistant messages that omit provider/model instead of guessing a route; supported historical representations are normalized and validated by their adjacent format edge before a current Session exists.

## Fork through Session data

`data.fork(childId, { at, meta? })` creates writable child data through the `sessionData` service of the data's context. `at` is a required inclusive source event seq: the child inherits `[0..at]`, receives the tagged inherited marker, and closes an open tail with forked tool results and step/turn closers. The child header inherits the source `cwd` unless `meta.cwd` overrides it; other header fields come only from `meta`. Read-only data bounds the copied prefix by `persistedEventCount` when it is smaller. `buildForkCreation` computes the child header, seed, inherited cut, and `parentSource` bounds used by the provider.

Publish the child through `ctx.agents.createFromData`, or run the low-level lifecycle with `ctx.sessions.prepare`, `await childData.flush()`, `enter`, and `announce`. A boundary outside the log throws `SessionForkError` with code `INVALID_BOUNDARY`; array data, which does not implement fork, rejects with `SESSION_DATA_SERVICE_UNAVAILABLE`.

`SessionHeader.isSeeded` reports fork history without exposing a positional integer. `Session.inheritedEventCount` keeps the exact checked cut; `ownEvents()` returns events at and after it, and `isOwnSeq(seq)` accepts only an existing child-owned position.

<a id="session-data"></a>

## Session data

A `Session` is constructed over Session data: the header, the inherited cut, the event log, and, for writable data, the write handle. [`dsh-session-data`](../../packages/core/session-data/README.md) is the library that defines the data layer. `ReadonlySessionData` reads events and state and forks child data at an inclusive event; it also carries `persistedEventCount` for read opens. `SessionData` adds writes, `flush`, `close`, and `readonlyView`, and owns the write handle until `close()`. A writable instance returns one cached forwarding view; a read-only instance returns itself from `readonlyView()`. Views stay readable after the data closes. Business code depends on these interfaces. `ReadonlyArraySessionData` is the array-backed implementation in that package and holds all of its behavior, including `append`, `flush`, and `close`; a `writable` flag separates the two kinds of instance. A read-only instance rejects `append` with `SESSION_DATA_READONLY`, and `ArraySessionData` is the same class with the flag set. Array data holds no service context: it serves every read from its own events and rejects `fork`. A provider whose data uses services extends `ReadonlyArraySessionData` and computes a fork child's header and creation options with `buildForkCreation(source, childId, options)`.

The `ctx.sessionData` service creates new data from an identity and metadata (`create(id, meta?, options?)`, which builds the header internally) or from a complete header (`create(header, options?)`), and opens stored data for writing or for reading. Its abstract definition, `SessionDataService`, lives in `dsh-session-data`; the persisted provider is [`@deepseek-ai/dsh-session-data-persisted`](../../packages/session/session-data-persisted/README.md). Module augmentation contributes `Session.readonlyView` and `SessionStore.prepare(data, options)` to the definition interfaces, so a program that calls them loads that package. `SessionConstructionOptions` carries the shared `create`/`restore` mode; `prepare` and `Session.fromData(data, options)` leave data ownership with the caller and require publication through `enter` and `announce` (with `await data.flush()` before entering). Missing Sessions or an absent backend reject with `SessionPersistenceNotFoundError` from `dsh-session-persistence`; backend errors pass through unchanged. Other data failures use `HarnessError` codes exported by `dsh-session-data`: `SESSION_DATA_CORRUPT` when a read-open log fails validation, `SESSION_DATA_READONLY` when a read-only instance receives `append`, and `SESSION_DATA_SERVICE_UNAVAILABLE` when array data rejects `fork`.

`checkSessionLog` in `dsh-session` validates headers, event envelopes, sequence numbers, and inherited cuts, returning the `CheckSessionLogResult` an array-data constructor takes ownership of. Surface replay runs separately when the Session is constructed; `validateSessionLog` in `dsh-session-store` combines both checks without constructing a Session.

```ts type-equiv
/** A validated session log: header, inherited cut, and events. */
interface CheckSessionLogResult {
  /** Validated, deeply frozen header. */
  readonly header: SessionHeader
  /** Inherited event count validated against `header` and `events`. */
  readonly inheritedEventCount: SessionLogOffset
  /** Accepted seed events, contiguous from seq 0, in a new array owned by the caller. */
  readonly events: SessionEvent[]
}
```

```ts type-equiv
/** Read-only access to one Session's header, inherited cut, and events. */
interface ReadonlySessionData {
  /** Validated, deeply frozen header. */
  readonly header: SessionHeader
  /** Number of leading events inherited from the fork parent. */
  readonly inheritedEventCount: SessionLogOffset
  /** Sequence number of the next event, equal to the current event count. */
  readonly seq: SessionLogOffset
  /** Whether the data holds no event, that is, {@link seq} is 0. */
  readonly isEmpty: boolean
  /** Events read from storage, excluding in-memory interrupted-turn closers; only data opened for reading has it. */
  readonly persistedEventCount?: SessionLogOffset
  /**
   * Read an immutable snapshot of a half-open event range.
   * @param fromSeq - inclusive start; defaults to 0.
   * @param toSeqExclusive - exclusive end; defaults to {@link seq}.
   * @returns a frozen array of deeply frozen events.
   */
  readEvents(fromSeq?: SessionLogOffset, toSeqExclusive?: SessionLogOffset): Promise<readonly SessionEvent[]>
  /**
   * Transitional synchronous random access for the projection registry only.
   * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
   * Use a Projection state for derived Session data or {@link readEvents} for explicit event payloads.
   * See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
   * @param seq - event sequence number.
   * @returns the event, or undefined beyond the log.
   */
  eventAt(seq: SessionSeq): SessionEvent | undefined
  /**
   * Transitional synchronous range read for the projection registry only.
   * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
   * Use a Projection state for derived Session data or {@link readEvents} for explicit event payloads.
   * See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
   * @param fromSeq - inclusive start; defaults to 0.
   * @param toSeqExclusive - exclusive end; defaults to {@link seq}.
   * @returns a frozen array; the full-log array is reused until the next append.
   */
  snapshotEvents(fromSeq?: SessionLogOffset, toSeqExclusive?: SessionLogOffset): readonly SessionEvent[]
  /**
   * Read one registered state at the current log end through the `sessionData`
   * service that created this data; see {@link SessionDataService.getState}.
   * @param key - the registered state key.
   * @returns the state and its meta, or `undefined` when the key is not registered
   *   or a released generation has no cell for this data.
   */
  getState(key: string): SessionStateEntry<unknown> | undefined
  /**
   * Read every selected registered state at the current log end through the
   * `sessionData` service that created this data; see {@link SessionDataService.getStates}.
   * @param keys - optional key selection; omitted reads every registered key.
   * @returns the states and meta per served key.
   */
  getStates(keys?: SessionStateKeySelection): SessionStateSnapshot
  /**
   * Create writable child data whose log inherits events `[0..at]`, marks the
   * inherited cut, and closes a turn left open at `at` with forked results.
   * Service-backed data creates the child through the `create` of the
   * `sessionData` service bound at its construction, with this Session as the
   * parent source, so storage receives the complete child log at creation; the
   * child binds that same service. The shared parent prefix ends at `at + 1`,
   * or at {@link ReadonlySessionData.persistedEventCount} when that is smaller.
   * The child inherits the source header's `cwd` unless `options.meta.cwd`
   * overrides it; other header fields come only from `options.meta`.
   * @param childId - identity of the new child Session.
   * @param options - fork point and child header fields.
   * @returns writable child data owned by the caller until handed to `agents.createFromData`.
   * @throws {@link SessionForkError} with code `INVALID_BOUNDARY` when `at` is not an event of this data.
   * @throws `HarnessError` with code {@link SESSION_DATA_SERVICE_UNAVAILABLE} from array data, which does not implement
   *   fork, and when the bound service has expired; nothing is stored then.
   */
  fork(childId: SessionId, options: SessionForkOptions): Promise<SessionData>
}
```

```ts type-equiv
/** Writable Session data: the event log plus the write handle it owns. */
interface SessionData extends ReadonlySessionData {
  /** Offered by supported storage on the original create path. */
  readonly originalStorage?: OriginalSessionStorage
  /**
   * Add committed events to the in-memory log. Only `Session.append` calls this, after validation.
   * @param events - validated, deeply frozen events at the next sequence numbers.
   */
  append(events: readonly SessionEvent[]): void
  /**
   * Write the buffered prefix that storage has not received yet: seed events,
   * inherited or resume markers, and synthetic recovery closers. Call this
   * before handing the data to the Session Store and entering its Session. Once
   * the Session is in the store, the persistence backend's `session/event`
   * listener writes live events directly into the same handle; calling
   * `flush()` then can append the same events a second time.
   */
  flush(): Promise<void>
  /** Release the write handle; idempotent. The view stays readable. */
  close(): Promise<void>
  /**
   * Return this data's read-only view.
   * @returns the same object on every call; it shares the events and sees later appends.
   */
  readonlyView(): ReadonlySessionData
}
```

```ts type-equiv
/** Options for {@link SessionDataService.create}. */
interface SessionDataCreateOptions {
  /** Initial replay or fork events, contiguous from seq 0. */
  readonly seed?: readonly SessionEvent[]
  /** Exact fork-inherited prefix length; required when `header.isSeeded`. */
  readonly inheritedEventCount?: SessionLogOffset
  /** Fork parent: storage receives the complete child log, including the inherited marker, at creation. */
  readonly parentSource?: {
    /** Parent Session identity. */
    readonly sessionId: SessionId
    /** Exclusive parent prefix length within `seed`, excluding read-time repairs. */
    readonly endSeq: SessionLogOffset
  }
  /** Cancellation forwarded to storage. */
  readonly signal?: AbortSignal
}
```

State is registered and read by key. `ctx.sessionData.register(registration)` registers a `SessionStateDefinition`, optionally with its persisted form (`stateVersion`, `stateSchema`), on the service that creates the data; the service advances every registered state on each committed event, and `data.getState(key)` or `data.getStates(keys?)` reads the state at the current log end with its meta (`seq`, `stateVersion`, `registered`, `error`). The first read of a key on a data folds the log from `definition.init(header, inheritedEventCount)`; later reads apply only the events appended since. A read-only view shares the cells of the data that created it. The Session Store registers the kernel definitions through `ctx.inject(['sessionData'], …)` and keeps the first two internal to its `src/request-header.ts`, where only the Session reads them: `requestHeaderStateDefinition` canonicalizes the latest `request/header` snapshot, `requestContextStateDefinition` copies the latest `request/context` route metadata, and both start at `null`. `Session.requestHeader()` and `Session.requestContext()` read them by key, freeze each new state, and return `undefined` while the state is `null` or the key is not registered; `Session.toolHistory()` throws when its key is not registered.

```ts type-equiv
/**
 * One state derived from a Session log: a key naming the state, the state of
 * the empty log, and a pure transition over committed events. A registered
 * definition ({@link SessionDataService.register}) is read by key with
 * {@link ReadonlySessionData.getState}.
 */
interface SessionStateDefinition<K extends string, S> {
  /** Name of the state. */
  readonly key: K
  /**
   * State for the empty log and the Session's immutable metadata.
   * @param header - immutable metadata of the Session.
   * @param inheritedEventCount - exact fork-inherited prefix length.
   * @returns the initial state.
   */
  readonly init: (header: SessionHeader, inheritedEventCount: SessionLogOffset) => S
  /**
   * Pure transition from the state covering all prior events and one committed event to the next state.
   * @param state - the state covering all prior events.
   * @param event - the next committed event.
   * @returns the next state; the same reference when the event does not change it.
   */
  readonly apply: (state: S, event: SessionEvent) => S
}
```

`fork(childId, { at, meta })` creates writable child data through the `sessionData` service that created the data, with this data as the parent source and events `[0..at]` as the inherited prefix. For read-only data the shared parent prefix ends at `persistedEventCount` when that is smaller than `at + 1`, so in-memory closers are never shared. The fork rejects with `SessionForkError` code `INVALID_BOUNDARY` when `at` is not an event of the data, and with `SESSION_DATA_SERVICE_UNAVAILABLE` from array data, which does not implement fork, or when the bound service has expired with its plugin, before anything is stored. `ctx.agents.createFromData(data, { mode })` builds an agent on the child data.

<a id="why-a-turn-ended-turnendreasonmap"></a>

## Why a turn ended: `TurnEndReasonMap`

`turn/start` has no trigger field. The entered `user/message` batch records what entered each step, `llm/retry` records request recovery, and idle injection remains pending until a waking delivery reaches a later pre-step. Live turns retain the typed [`AgentCancelCause`](core.md#the-agent-handle) that stopped the driver; persistence uses the additional `{ kind: 'legacy' }` cause only when importing a supported coarse cancellation record that did not store its caller.

```ts type-equiv
/** Durable cancellation cause, including imports whose original coarse record carried no cause. */
type TurnEndCancelCause = AgentCancelCause | { readonly kind: 'legacy' }
```

```ts type-equiv
/**
 * Why a turn ended. Merge-extensible sum type.
 */
interface TurnEndReasonMap {
  completed: { kind: 'completed' }
  /** A cancellation request interrupted the live turn. */
  aborted: { kind: 'aborted'; reason: TurnEndCancelCause }

  blocked: { kind: 'blocked' }
  /**
   * The turn failed. `error` is always a structured failure: the `LlmError`
   * facts verbatim, or `{ message: errorChain(error), code }` flattened from
   * any other error under the `UNKNOWN` code. Released logs may also carry
   * `TOOL_ACTIVATION_FAILED`.
   */
  error: { kind: 'error'; error: LlmFailure }
  /** At least one step reached its output-token ceiling, even if a plugin continued the turn. */
  'max-tokens': { kind: 'max-tokens' }
  /**
   * A crash-orphaned turn was closed after the fact: agent-loop resume appends
   * this closer for a stored log whose last turn never ended, and session-query
   * synthesizes it on cold reads. The loop never emits this marker live, and
   * the events recorded before the crash remain intact.
   */
  interrupted: { kind: 'interrupted' }
  /**
   * Fork-seed construction closed a turn that was still open at the fork
   * boundary in the source session. Only fork seeds carry this marker — the
   * loop never emits it — and the source events before the boundary remain
   * intact in the child.
   */
  forked: { kind: 'forked' }
}
```

`max-tokens` mirrors the model-call `FinishReason` of the same name: any `max-tokens` step in a turn makes the whole turn end `max-tokens` rather than `completed` (the cut-short fact wins over a later continuation), so a consumer can tell a clean stop from a truncated one. Cancellation and errors remain distinct outcomes. The loop emits neither `interrupted` nor `forked` live: crash recovery synthesizes `interrupted` (see [persistence.md](persistence.md)), while fork-seed construction synthesizes `forked`. The map is merge-extensible.

## Execution enclosure and standalone events

A turn encloses one model-loop execution, not the whole session log. AgentLoop records injected `user/message` events only from entering pre-step batches inside a turn; plugin-owned log-only events may still appear between `turn/end` and the next `turn/start`, consuming event seqs without incrementing turn numbers. Persistence admits every contiguous accepted event into a bounded durable batch, while crash repair closes only a genuinely open trailing turn. A producer that needs an immediate durability barrier explicitly awaits `ctx.sessions.flush(session)`.

Merge-extensible event relations belong to the plugin that declares them, so core does not reject an unknown event merely because no turn is open. See [the standalone-event decision](../../.agents/notes/implemented/simplification/2026-07-28-remove-synthetic-log-only-turns.md).

## The end-seed boundary: `session/end-seed`

`buildForkSeed` appends `session/end-seed { inherited: true }` at the exact inherited-prefix cut before adding synthetic fork closers. The `Session` constructor retains that prepared marker or appends one when given only the inherited prefix. A restore retains the tagged marker and appends an ordinary `session/end-seed {}` only when its complete stored seed, which may be empty, does not already end in a marker. A creation without fork lineage appends the ordinary marker under the same condition when the seed or data it starts from holds events; an empty seed or empty data, like an omitted seed, adds none. Both forms are log-only and produce no message; only the constructor and `buildForkSeed` may create them.

For fork lineage, locate the LAST marker whose payload carries `inherited: true`; current-format decoding requires it exactly when `SessionHeader.isSeeded` is true and derives `inheritedEventCount` from its seq. For lifecycle ownership, locate the last `session/end-seed` of either form. Reopening a seed that already ends in any marker does not append another ordinary marker.

It exists because seed history and live work are otherwise byte-identical, which defeats any plugin owning a standalone open/close bracket: an unmatched `compaction/start` reads the same whether the writer crashed mid-compaction or is compacting right now. An opening marker before `session/end-seed` came from the constructor seed and belongs to an ended lifecycle, whatever ended it (a crash, a succeeding process, or a fork out of a still-running parent), so its owner may treat it as dead. That covers only brackets *this* session inherited: a concurrently live session holding an open bracket over the same history has its own boundary elsewhere, so tolerating concurrent writers needs a liveness signal beyond the log. Core writes the boundary and reads nothing from it — a bracket's vocabulary stays with its owning plugin, which is why crash repair closes turn/step/tool boundaries and never `compaction/*`.

Consumers that order Sessions by human activity exclude this boundary: picking a Session up is not work, so ordering by the log tail would float every opened Session to the top.

## Plugin-contributed log-only events

A plugin may declaration-merge extra `SessionEventMap` types. These are **log-only**: NOT `SurfaceEventType`s (they carry no `surfaceOp` and contribute nothing to derived history). Their owner decides whether they belong to an open execution turn or may stand between turns. The generated [persistence log event catalog](../persistence-catalog.md) enumerates every core and plugin-contributed event; the compaction seam's `compaction/*` semantics are discussed on [compaction.md](compaction.md).

When several events in one plugin-owned family assemble into one Web Client Conversation Node, every start, update, result, resource, or interruption event in that family carries or independently derives the same stable business id. This requirement applies to correlated Node families, not to every Session event; it lets the client group each event without guessing from adjacency or scanning history. See the [Conversation subsystem](conversation.md).

The hook bridges' `hook/invoked` / `hook/result` pairs (from `@deepseek-ai/dsh-hook-protocol`) correlate by `handlerId`. `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, and `Stop` fire inside the loop's open turn, so their `hook/*` records are turn-enclosed by construction. `SessionStart` gets no `hook/*` record because it runs before turn 1; its context remains pending in the inbox until a waking delivery opens a turn.

### Plugin records

Experimental packages declare plugin-owned state in `PluginRecordMap`: `appendPluginRecord()` uses each declaration to type its name and payload, and appends an event marked `ignorable: true` in the `plugin:` namespace. `pluginRecordOf()` reads stored records with unknown payloads regardless of current declarations. The [experimental persistence catalog](../experimental-persistence-catalog.md) lists current declarations. The [package README](../../packages/core/session-store/README.md#write-experimental-plugin-records) owns the caller restriction, retention, and read path.

```ts type-equiv
/**
 * Event type of an experimental plugin record: `plugin:` followed by
 * slash-separated segments of lowercase letters, digits, `.`, `_`, and `-`,
 * each starting with a letter or digit. A record type is never a
 * {@link SessionEventMap} member.
 */
type PluginRecordType = `plugin:${string}`
```

```ts type-equiv
/**
 * Payloads written by experimental packages, keyed by their `plugin:` record
 * names. Packages augment this map to type writes and enter the current plugin
 * record catalog; these declarations do not enter {@link SessionEventMap} or
 * released persistence schemas. Stored records still require owner validation.
 */
interface PluginRecordMap {}
```

```ts type-equiv
/**
 * One committed experimental plugin record, read from the log by
 * `pluginRecordOf`. The record's owner validates `data` before use, because a
 * restored record carries whatever JSON an earlier build of its owner wrote,
 * or a V3 event that a format migration renamed into the `plugin:` namespace held.
 */
interface PluginRecord {
  /** The record type, chosen by the owning plugin. */
  readonly type: PluginRecordType
  /** The record's position in the Session log. */
  readonly seq: SessionSeq
  /** Unix epoch milliseconds at append. */
  readonly time: number
  /** The JSON payload as committed. */
  readonly data: unknown
}
```

## Durability contract

What a persistence backend relies on: the durable log persists every event losslessly, and every Assistant attempt is one `assistant/message` or `assistant/attempt` whose embedded compact stream preserves the original timed chunks. `seq` stays contiguous across these settlements and all interleaved events. A backend may choose its own storage framing for an event batch as long as a handle's `read()` returns the exact appended events; current JSONL writes one row per event (see [persistence.md](persistence.md)). All `event.data` must be JSON-serializable; `Session.append` enforces this at the source (throwing on non-serializable data), so a bad event never enters the log and `session.snapshotEvents()` always equals what a backend can persist. Adding an event type that carries non-serializable data, corrupts core execution nesting, or violates its owner's declared relation is a breaking change to the on-disk format.

The backends that consume this contract are on [persistence.md](persistence.md).

## Session-log upload exclusions

`ctx.sessionLogDeepSeek.registerExclusion()` registers a caller-owned predicate over `SessionLogUploadRequest`. Any match omits the log contribution and its acceptance callback before reading Session events. No match preserves normal upload eligibility. The [package README](../../packages/session/session-log-deepseek/README.md#upload-exclusions) defines failure and disposal behavior.

```ts type-equiv
/** Request identity inspected before preparing a Session-log contribution. */
interface SessionLogUploadRequest {
  /** Live Session whose canonical log would be contributed. */
  readonly sessionId: SessionId
  /** Auxiliary request classification; absent for ordinary conversation requests. */
  readonly purpose?: string
}
```

```ts type-equiv
/**
 * Synchronous, side-effect-free upload exclusion owned by its registering plugin.
 * @param request - request identity; the predicate must not mutate it.
 * @returns `true` to omit the log field and acceptance callback, or `false` to keep checking eligibility.
 */
type SessionLogUploadExclusion = (request: SessionLogUploadRequest) => boolean
```

The optional `projectOperationOrigins` reader supplies historical original Root principal/project references for exact native events. Its opaque token is usable only during the awaited `project-operation/origin` event and before cancellation or the verified Cloud deadline. Consumers acknowledge only complete committed or idempotent reference revisions; no acknowledgment leaves a gap for fresh reconciliation. The [Session Controller](../../packages/api/session-controller/README.md) owns capture and the [Web App](../../packages/bundle/web-app/README.md) owns private verification and publication.

The optional `projectOperationMemoryAuthorizations.read(token)` service resolves a deeply immutable `ProjectOperationMemoryAuthorization` only for its live, opaque `ProjectOperationMemoryAuthorizationToken`. The private Host owns token creation and revokes it permanently on cancellation, deadline or provider replacement. `source_read` permits the five source read operations; `binding_activation_anchor` permits original confirmation metadata capture only. The original anchor remains historical while each new read plan pins the actual current source revision. Tokens cannot be queued or used to mint a SourceProof. Retained-recipient operations and public memory capability advertisement remain unavailable in this owner-private implementation.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxcollaborationtaskexecutions--collaborationtaskexecutions"></a>

### `ctx.collaborationTaskExecutions` — `CollaborationTaskExecutions`

Optional observation service provided only by the actual SessionController consumer lifecycle.

```ts cordis-catalog
/** Read original execution facts; a retained object grants no right after its signal is cancelled or its provider changes.
 * @param sessionId - Actual Agent Session.
 * @param turn - Actual batch consuming turn.
 * @returns The original live request fact, or null outside that consuming turn.
 */
read(sessionId: SessionId, turn: number): CollaborationTaskExecution | null

/** Capture metadata through the actual loaded Session writer, never a caller prefix or a cold restoration.
 * @param commandId - Original command currently owned by this consumer lifecycle.
 * @param agent - Actual already-loaded Agent belonging to that lifecycle.
 * @returns Exact durable prefix and folded event references, or null when unsupported/current ownership is lost.
 */
captureDurable?(commandId: CollaborationExecutionCommandId, agent: Agent): Promise<CollaborationTaskDurableCut | null>
```

Types: [Agent](core.md) · [SessionId](core.md)

Source: [`packages/api/session-controller/src/collaboration-task-coordination.ts`](../../packages/api/session-controller/src/collaboration-task-coordination.ts)

<a id="ctxcollaborationtaskfloors--collaborationtaskfloors"></a>

### `ctx.collaborationTaskFloors` — `CollaborationTaskFloors`

Readonly denial lookup; null never supplies execution permission.

```ts cordis-catalog
/** Verify original signed-floor candidates selected from an actual original local Root.
 * @param canonicalDigest - Independently recomputed exact local Root coordinates.
 * @param account - Actual current parent identity; no owner or original epoch is guessed from it.
 * @returns Closed/unknown denial, or null when this original Root has no matching floor.
 */
read(canonicalDigest: string, account: CollaborationTaskCurrentAccount): 'closed' | 'unknown' | null
```

Source: [`packages/api/session-controller/src/collaboration-task-coordination.ts`](../../packages/api/session-controller/src/collaboration-task-coordination.ts)

<a id="ctxprojectoperationmemoryauthorizations--projectoperationmemoryauthorizations"></a>

### `ctx.projectOperationMemoryAuthorizations` — `ProjectOperationMemoryAuthorizations`

Read-only request owner; no public mint, assertion callback, queue or transferable grant exists.

```ts cordis-catalog
/** Read while the captured request, local provider/worker and deadline remain live.
 * The owning Host separately rechecks actual Account before publication.
 * @param token - Opaque object supplied by the private authenticated Host call.
 * @returns Deeply immutable exact permission, or null on unknown/replaced/cancelled/expired/settled tokens.
 */
read(token: ProjectOperationMemoryAuthorizationToken): ProjectOperationMemoryAuthorization | null

/** Resolve only original effect metadata while this source-read token and its fixed facility remain current.
 * @param token - Current source-read token, never an anchor or retained-recipient token.
 * @param reference - Original entry identity and digest pins; no caller sequence or path is accepted.
 * @returns Exact original effect coordinates, or null without the actual facility/entry.
 */
readRuntimeEntryEffect?( token: ProjectOperationMemoryAuthorizationToken, reference: Readonly<{ entryId: ProjectOperationMemoryId entryReceiptDigest: ProjectOperationMemoryDigest manifestDigest: ProjectOperationMemoryDigest }>, ): Promise<ProjectOperationMemoryRuntimeEntryEffect | null>
```

Source: [`packages/api/session-controller/src/project-operation-memory-authorizations.ts`](../../packages/api/session-controller/src/project-operation-memory-authorizations.ts)

<a id="ctxprojectoperationorigins--projectoperationorigins"></a>

### `ctx.projectOperationOrigins` — `ProjectOperationOrigins`

Read-only consumer seam; no public method can mint or retain a live token.

```ts cordis-catalog
/** Read original references during publication.
 * @param token - Token supplied by the current origin event.
 * @returns Immutable references, or null after publication or for another provider's token.
 */
read(token: ProjectOperationOriginToken): readonly ProjectOperationOriginReference[] | null

/** Read one actual durable entry before feedback body materialization; absence means this provider cannot publish native entries.
 * @param token - Original process-local token from the awaited runtime-entry event.
 * @returns The same deeply immutable original candidate while its provider and request remain current, otherwise null.
 */
readRuntimeEntry?(token: ProjectOperationOriginToken): ProjectOperationRuntimeEntryCandidate | null

/** Verify the actual consumer-allocated mapping independently and publish through the original Cloud attribution chain.
 * @param token - The same live runtime-entry token; retained or queued tokens supply no authority.
 * @param reference - Only the original allocated event identity and revision; no body, sequence, owner or caller path is accepted.
 * @returns Verified historical metadata after current-authority checks, or null without a publication grant.
 */
bindRuntimeEntry?(token: ProjectOperationOriginToken, reference: Readonly<{ sourceEventId: Branded<'ProjectOperationSourceEventId'> sourceRevision: string }>): Promise<ProjectOperationRuntimeEntryPublication | null>
```

Types: [Branded](core.md)

Source: [`packages/api/session-controller/src/project-operation-origins.ts`](../../packages/api/session-controller/src/project-operation-origins.ts)

<a id="ctxrewind--rewindcontroller"></a>

### `ctx.rewind` — `RewindController`

A rewind is one Remote call: the plugin forks the source at the completed prefix before the retracted message's Turn, then archives the source with its running work stopped. The child is a seeded Session in the source's Workspace with `origin: 'rewind'` and the source as `parentSession`, which names the lineage a reader follows back through archived sources, and the Chat draws no inherited-history divider in the child, as the inherited history is the conversation's own; the caller titles the child and opens it. The archived source keeps the retracted message and everything after it. An archive that fails is logged and reported through `sourceArchived: false`, leaving the source listed; the child is returned either way. A request for a source whose rewind is in flight is refused, so two controls or two pages cannot rewind one source at once.

```ts cordis-catalog
/**
 * Continue the conversation from before one sent message in a new Session that takes this one's place. The
 * child inherits the completed prefix before the message's Turn and cancels the pending input it inherits,
 * so the retracted message runs in neither Session again; once the child is published, the source is archived
 * with its running work stopped, and an archive failure is logged and reported through `sourceArchived: false`.
 * A source whose rewind is in flight is refused, so two controls or two pages cannot rewind one source at once;
 * a settled rewind leaves the source open to another.
 * @param request - source Session and the message to retract.
 * @returns the child identity and whether the source archive committed.
 * @throws {RemoteError} `session/not-found`, `gateway/bad-request` for a subagent or side-conversation source,
 * `rewind/in-flight` if a rewind of the source is already running, `session/fork-unavailable` if the message is
 * outside a Turn or has no preceding completed Turn, `session/workspace-attach-failed` after publication, or
 * `gateway/internal`.
 */
@Remote('rewind') async rewind(request: RewindRequest): Promise<RewindResponse>
```

Source: [`packages/experimental/client-ui-rewind/src/index.ts`](../../packages/experimental/client-ui-rewind/src/index.ts)

<a id="ctxruntimeentryconsumerhost--runtimeentryconsumerhost"></a>

### `ctx.runtimeEntryConsumerHost` — `RuntimeEntryConsumerHost`

Implemented only by the actual authenticated worker bootstrap and retained across each original consumer request.

```ts cordis-catalog
/** Check the original loaded Agent against this boot's actual pinned providers.
 * @param agent - Actual registered loaded Agent.
 * @returns Whether the bootstrap's pinned implementation and selected tools remain installed. */
supports(agent: Agent): boolean

/** Check the original command's bounded metadata and pair admission before Source dispatch.
 * @param commandId - Existing prepared local command, if any.
 * @returns Whether bounded proof/pair admission is available before the first Source grant. */
canPrepare(commandId?: string): boolean

/** Read only the actual loaded Session's durable exclusive prefix.
 * @param agent - Same already-loaded runtime.
 * @returns Actual exclusive writer cut, or unsupported without restoring history. */
readLoadedSession(agent: Agent): Promise<RuntimeEntryLoadedSession | undefined>

/** Read only the original signed-proof context already verified by Main for this private request.
 * @param commandId - Existing durable consumer command.
 * @param signal - The original owned request cancellation.
 * @returns Original metadata and raw grant from that same response, without a new Source request. */
readOriginal(commandId: string, signal: AbortSignal): Promise<RuntimeEntryConsumerOriginal>

/** Prepare the original invocation through the private captured proof and driver.
 * @param agent - Actual retained Agent.
 * @param commandId - Existing original consumer command.
 * @param signal - Current owned lifecycle; no caller metadata enters the factory.
 * @returns Actual opaque driver preparation using only its private captured original-proof context. */
prepareEntry(agent: Agent, commandId: string, signal: AbortSignal): Promise<RuntimeEntryPreparation>
```

Types: [Agent](core.md)

Source: [`packages/api/session-controller/src/runtime-entry-consumer-host.ts`](../../packages/api/session-controller/src/runtime-entry-consumer-host.ts)

<a id="ctxsessionautoresume--sessionautoresume"></a>

### `ctx.sessionAutoResume` — `SessionAutoResume`

Host service behind the `sessionAutoResume` Remote namespace.

```ts cordis-catalog
/**
 * Stream the current startup candidates: one view on open, then one after
 * each coalesced change, until the carrier closes the stream or the service stops.
 * @param signal - cancellation owned by the Remote stream carrier.
 * @returns whole-view frames.
 */
@Remote({ mode: 'stream' }) async *watch(signal: AbortSignal): AsyncIterable<SessionAutoResumeView>

/**
 * Apply one user decision. Resumed Sessions join the restoration queue;
 * dismissed undecided Sessions are forgotten durably; dismissed settled
 * items leave this run's report; acknowledged earlier runs' reports are
 * deleted. Ids in any other state are ignored.
 * @param decision - Sessions to resume and to clear, and earlier runs to close.
 */
@Remote decide(decision: SessionAutoResumeDecision): void
```

Source: [`packages/experimental/session-auto-resume/src/index.ts`](../../packages/experimental/session-auto-resume/src/index.ts)

<a id="ctxsessioncontroller--sessioncontroller"></a>

### `ctx.sessionController` — `SessionController`

Host service backing the generated `ctx.remote.session` namespace.

```ts cordis-catalog
/**
 * Resolve or resume one ordinary Session for another Host API domain.
 * @param sessionId - Session identity whose Agent owns the operation.
 * @returns the live Agent or the stable Session-domain failure.
 */
resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult>

/**
 * Inspect one attached or persisted Session without activating its Agent.
 * @param sessionId - durable Session identity.
 * @param signal - optional caller cancellation for persistence reads.
 * @returns the current attached state or persisted header and event prefix.
 */
inspect( sessionId: SessionId, signal?: AbortSignal, ): Promise<SessionInspection>

/**
 * Capture workspace membership and the next model choice for a trusted Host caller.
 * Does not resume an Agent, append events, or invoke a provider. This Host-only
 * read supplies neither account authentication nor an executable adapter snapshot.
 * @param sessionId - ordinary Session identity registered under the workspace.
 * @param workspaceId - registry UUID; filesystem paths are not identities.
 * @param signal - optional cancellation, checked before and after asynchronous reads.
 * @returns an immutable minimal selection captured after membership revalidation.
 * @throws when the workspace is absent, ownership changes, or the caller cancels.
 */
async inspectWorkspaceModelSelection( sessionId: SessionId, workspaceId: WorkspaceId, signal?: AbortSignal, ): Promise<WorkspaceModelSelection>

/**
 * Prepare the source Session's next model under this Profile's registry. Recheck
 * workspace/session ownership and selection after credential preparation. The
 * returned call is process-local and one-shot; this does not issue Source authority,
 * resume an Agent, append events, or send a model request. No Remote method is exposed.
 * @param sessionId - ordinary Session registered under this workspace.
 * @param workspaceId - WorkspaceRegistry UUID.
 * @param signal - owning Host operation's cancellation, retained through dispatch.
 * @returns workspace/session identities and the captured executable model call with an 8192-token output cap.
 * @throws on ownership/selection change, unsupported capture, preparation failure or cancellation.
 */
async prepareWorkspaceModelSnapshot( sessionId: SessionId, workspaceId: WorkspaceId, signal: AbortSignal, ): Promise<Readonly<{ workspaceId: WorkspaceId sessionId: SessionId prepared: PreparedLlmSnapshotCall }>>

/**
 * Capture user content under this Profile's registry and actual prepared model.
 * Persist before returning the process-local call. Duplicate/restarted input returns
 * only its original snapshot, never a new executable handle or a model request. First capture
 * exposes Host-only analyze and analyzeClarification sharing one one-shot call. The caller
 * durably commits the full manifest before dispatch; clarification rereads all original/reply Sources.
 * The Profile bounds calls and rechecks original membership before and after that commit.
 * This Host-only queued operation has no Remote endpoint and grants no cloud authority.
 * @param input - exact Source coordinates, raw text and trusted classified mentions; no model or commit fields.
 * @param signal - caller cancellation, combined with the owning Profile lifetime through dispatch.
 * @returns first durable capture with its one-shot call, or original non-executable recovery.
 * @throws on invalid input, unavailable journal, changed ownership/selection, conflict or cancellation.
 */
async captureCollaborationSource(input: CollaborationSourceInput, signal: AbortSignal): Promise< | Readonly<{ kind: 'captured' snapshot: CollaborationSourceSnapshot prepared: PreparedLlmSnapshotCall analyze: (persist: (manifest: CollaborationAnalysisManifest, signal: AbortSignal) => Promise<void>, cancellation: AbortSignal) => Promise<CollaborationAnalysisResult> analyzeClarification: (input: CollaborationClarificationInput, persist: (manifest: CollaborationAnalysisManifest, signal: AbortSignal) => Promise<void>, cancellation: AbortSignal) => Promise<CollaborationAnalysisResult> }> | Readonly<{ kind: 'recovered' snapshot: CollaborationSourceSnapshot }> >

/**
 * Persist a new logical root before exposing its prepared analysis call. This opt-in Host API
 * does not classify continuations, authenticate namespaces/grants or submit to the cloud.
 * The source journal may commit first; failure leaves an inert source, never a published partial root.
 * @param value - Original source and current Host-authorized namespace/policy; root IDs are generated locally.
 * @param signal - Cancellation combined with Profile disposal; accepted writes drain on disposal.
 * @returns Original source and atomic source/root/outbox aggregate; recovered input has no executable call.
 */
async captureCollaborationRoot(value: CollaborationRootCaptureInput, signal: AbortSignal): Promise<CollaborationRootCapture>

/** Capture a cloud-recorded group message in the original fenced Session.
 * The cloud group Root admission independently verifies the committed message and current members.
 * @param value - Exact group Source input and Host-selected namespace/policy.
 * @param signal - Parent cancellation combined with Profile disposal.
 * @returns Original durable Root aggregate; recovery has no executable call.
 */
async captureCollaborationGroupRoot(value: CollaborationRootCaptureInput, signal: AbortSignal): Promise<CollaborationRootCapture>

/** Prepare a fresh one-shot analysis using an admitted root's original model and current credentials.
 * The original Source remains immutable. Membership is rechecked after preparation and around input/grant persistence.
 * This Host-only method has no Remote endpoint and grants no cloud authority.
 * @param value - Original namespace, command and Source lookup; no model overrides.
 * @param predecessor - Local journal reference selected by the private owner; cloud eligibility remains separate.
 * @param signal - Operation cancellation retained through the prepared call.
 * @returns original admitted root and private one-shot analysis closure, never a recovered executable handle.
 */
async prepareCollaborationRootPlanning(value: unknown, predecessor: CollaborationPlanningPredecessor, signal: AbortSignal): Promise<CollaborationRootPlanningPreparation>

/**
 * Read root signing metadata from the committed aggregate under current Profile membership.
 * @param value - Exact namespace, original command and Source coordinates; root overrides reject.
 * @param signal - Parent cancellation combined with Profile disposal.
 * @returns Frozen original binding without Source content, model preparation or signing authority.
 */
async inspectCollaborationRoot(value: unknown, signal: AbortSignal): Promise<CollaborationRootDescriptor>

/**
 * Read the committed root aggregate without model preparation or activation.
 * @param value - Namespace and original Source coordinates, optionally with the original command; supplied by the authenticated parent.
 * @param signal - Request cancellation combined with Profile disposal.
 * @returns Immutable pending or admitted record; changed membership and unknown roots reject.
 */
async readCollaborationRoot(value: unknown, signal: AbortSignal): Promise<CollaborationRootSubmission>

/**
 * Durably retain the original cloud admission receipt after parent Host authentication.
 * @param value - Original namespace, command and Source coordinates.
 * @param receipt - Cloud receipt verified by the parent; this method validates identity, not cloud authority.
 * @param signal - Cancellation before write; accepted writes drain, but cancellation may hide the acknowledgment.
 * @returns Committed admitted record; uncertainty requires rereading the original root, never recapture.
 */
async acceptCollaborationRoot(value: unknown, receipt: unknown, signal: AbortSignal): Promise<CollaborationRootSubmission>

/**
 * Retain exact concrete execution confirmations in this Profile before Main sends them to the cloud.
 * This private operation has no Remote endpoint and supplies no cloud authorization or model activity.
 * @param value - Exact read/prepare/accept operation with original root lookup and frozen task references.
 * @param signal - Caller cancellation combined with Profile disposal; accepted writes drain.
 * @returns Durable command/receipt, or null for a missing read. Current membership is checked around storage.
 */
async collaborationRootExecution(value: unknown, signal: AbortSignal): Promise<CollaborationExecutionRecord | null>

/**
 * Read durable original-Session consumption evidence or queue an explicitly authorized result once.
 * The parent authenticates current cloud result/continuation authority; root admission alone is insufficient.
 * Enqueue requires an attached idle Agent, an empty inbox and the exact observed Session prefix. It never wakes a model.
 * @param value - Private read/enqueue command with original root, frozen task and immutable delivery lookup.
 * @param signal - Parent lifetime combined with Profile disposal; accepted Session writes drain through flush.
 * @returns Persisted enqueue/consumption evidence. Removed or claimed messages are never automatically reinserted.
 */
async collaborationRootFeedback(value: unknown, signal: AbortSignal): Promise<CollaborationFeedbackObservation>

/** Execute a private durable consumer command under authenticated Main's current authority.
 * @param value - Consumer or first-reply operation with the original root and delivery; start requires a fresh cloud grant.
 * @param signal - Current parent and Profile lifetime; recovery never restores live wake permission.
 * @param account - Current parent-owned Account identity used only by denial floors.
 * @returns Durable consumer record or independent first-reply commit; only first start may wake the attached original Agent.
 */
async collaborationRootConsumption(value: unknown, signal: AbortSignal, account?: CollaborationTaskCurrentAccount): Promise< CollaborationConsumptionResult | CollaborationContinuationResult >

/** Capture the exact original consumed-step prefix through the Profile's real persistence barrier.
 * @param value - Original root, frozen execution and delivery; no caller event metadata.
 * @param signal - Authenticated parent request lifetime.
 * @returns Original durable Root/consumption and raw prefix for the private observer only.
 */
async captureCollaborationOperationOrigin(value: unknown, signal: AbortSignal): Promise<{ root: CollaborationRootSubmission record: Extract<CollaborationConsumptionRecord, { state: 'consumed' }> events: readonly import('@deepseek-ai/dsh-session').SessionEvent[] inheritedEventCount: number consumptionCommitDigest: string }>

/** Read the independent coordination metadata writer; this does not authorize an association or execution.
 * @returns The Profile-owned journal, closed only after live original consumers drain.
 */
async openCollaborationTaskCoordinationJournal(): Promise<CollaborationTaskCoordinationJournal>

/** Cancel only the live original consumer of an already-associated local command.
 * @param commandId - Original command selected by the authenticated stop control.
 */
stopCollaborationTaskExecution(commandId: string): void

/** Stop actual legacy consumers of the exact persisted Root under the same current parent identity.
 * @param canonicalDigest - Recomputed original local Root coordinates, never a new Root.
 * @param account - Original Account/environment/Profile facts verified by the authenticated stop handler.
 */
stopCollaborationTaskRoot(canonicalDigest: string, account: CollaborationTaskCurrentAccount): void

/** Inspect actual original command, Root and source membership for private task coordination.
 * @param commandId - Existing concrete local execution command, never a new Root selector.
 * @param signal - Current authenticated parent request cancellation.
 * @returns Original admitted command and Root; no Cloud birth snapshot is inferred from them.
 */
async inspectCollaborationTaskExecution(commandId: string, signal: AbortSignal): Promise<{ execution: Extract<CollaborationExecutionRecord, { state: 'admitted' }> root: Extract<CollaborationRootSubmission, { state: 'admitted' }> }>

/** Read only the real local Root and its original concrete commands for a signed stop control.
 * @param canonical - Exact original Root coordinates verified by the private worker handler.
 * @param signal - Original current Account control request cancellation.
 * @returns Real admitted Root, original execution commands and exact durable consumer records; unknown roots reject.
 */
async inspectCollaborationTaskRoot(canonical: Pick<CollaborationRootSubmission, 'namespace_id' | 'root_task_id' | 'root_trace_id'>, signal: AbortSignal): Promise<{ root: Extract<CollaborationRootSubmission, { state: 'admitted' }> executions: readonly CollaborationExecutionRecord[] consumers: readonly CollaborationConsumptionRecord[] }>

/** Read an actual execution and its first-durable terminal header without opening Root, Source, reply or Session history.
 * @param value - Exact native-purpose read with the original delivery selector.
 * @param signal - Current authenticated Account request.
 * @returns Original body-free metadata, or explicit local unsupported before any Source grant.
 */
async collaborationRuntimeEntryExecution(value: unknown, signal: AbortSignal): Promise<{ supported: boolean record: CollaborationExecutionRecord | null }>

/** Read the original native candidate's consumer identity without restoring an Agent or reading feedback bodies.
 * @param value - Exact original Root, task selection and terminal delivery.
 * @param signal - Current authenticated Account/Profile request.
 * @returns Existing original consumer record; absence supplies no execution or publication authority. */
async inspectRuntimeEntryConsumer(value: unknown, signal: AbortSignal): Promise<CollaborationConsumptionRecord | null>

/** Consume through the actual original-entry driver, with no body/history reads before its durable entry.
 * @param value - Closed native read/prepare/start operation under authenticated Main.
 * @param signal - Original current Account and worker request cancellation.
 * @param account - Actual Parent identity for denial-only canonical floors.
 * @returns Existing consumption vocabulary; loss after Source dispatch never falls back or wakes again.
 */
async collaborationRuntimeEntryConsumption(value: unknown, signal: AbortSignal, account?: CollaborationTaskCurrentAccount): Promise< CollaborationConsumptionResult >

/**
 * Read one durable Source from the owning Profile without model preparation or Agent activation.
 * @param target - Exact original Source identity; caller metadata is rejected.
 * @param signal - Caller cancellation combined with Profile disposal.
 * @returns Frozen identity and digest of the full original snapshot; missing records or changed membership reject.
 */
async inspectCollaborationSource(target: CollaborationSourceCoordinates, signal: AbortSignal): Promise< CollaborationSourceCoordinates & { readonly snapshot_digest: string } >

/**
 * Read the original committed content for the authenticated parent Host without model preparation.
 * @param target - Exact Source identity; content, model and commit overrides are rejected.
 * @param signal - Caller cancellation combined with Profile disposal.
 * @returns Original frozen journal snapshot after current Session and Workspace ownership checks; no executable handle.
 */
async readCollaborationSourceSnapshot(target: CollaborationSourceCoordinates, signal: AbortSignal): Promise<CollaborationSourceSnapshot>

/**
 * Freeze an independently authorized selection from this original Source's own Session.
 * The trusted coordinator establishes explicit user sharing intent before calling; metadata parsing alone does not.
 * @param value - Exact retained request without credentials, caller content, paths or renewable proofs.
 * @param signal - Parent operation cancellation, combined with current Profile disposal.
 * @returns immutable content after independent message/attachment reads, durable save and ownership revalidation.
 */
async captureCollaborationReference(value: unknown, signal: AbortSignal): Promise<CollaborationReferenceRecord>

/**
 * Derive a reservation request from independently authorized message/file selection and actual Profile content.
 * The trusted coordinator establishes explicit sharing intent before this Host-only operation; no Remote endpoint is provided.
 * @param value - Exact Source coordinates, locator/version, explicit range/whole choice, recipients and evidence.
 * @param signal - Parent cancellation, combined with current Profile disposal and owned read drainage.
 * @returns persisted immutable request and selected bytes with Profile-computed MIME, range, length and digests.
 */
async captureCollaborationReferenceSelection(value: unknown, signal: AbortSignal): Promise<CollaborationReferenceRecord>

/**
 * Read a separately committed reference selection and revalidate its original content before attestation.
 * @param target - Exact original Source coordinates, without caller-supplied content or commit fields.
 * @param requestDigest - Full immutable reference request digest; no record is created from this value.
 * @param signal - Current Parent operation cancellation, combined with Profile disposal.
 * @returns Source-bound grant only while the current Source, locator, version and selected bytes still match.
 */
async readCollaborationReferenceGrant(target: CollaborationSourceCoordinates, requestDigest: string, signal: AbortSignal): Promise< CollaborationReferenceRecord['descriptor'] & { readonly reference_request_digest: string } >

/**
 * Read bytes only from a separately captured reference after rechecking current ownership and actual content.
 * @param target - Original Source coordinates; this operation cannot capture a new selection.
 * @param requestDigest - Full committed reservation digest, including its recipients and evidence.
 * @param signal - Parent cancellation, combined with Profile disposal and owned read drainage.
 * @returns Immutable bounded record while Source, locator, version and selected bytes still match; no cloud transfer grant.
 */
async readCollaborationReferenceContent(target: CollaborationSourceCoordinates, requestDigest: string, signal: AbortSignal): Promise<CollaborationReferenceRecord>

/**
 * Save a readable cloud reply in the owning Profile without appending model-visible Session events.
 * The authenticated parent must establish namespace/target cloud authority. This operation checks
 * current local ownership and the original Source; it grants no cloud delivery acknowledgment.
 * @param value - Exact private delivery input; caller-supplied local commits are rejected.
 * @param signal - Parent cancellation, combined with Profile disposal.
 * @returns Original immutable reply after durable save and ownership revalidation; duplicates share its commit.
 */
async receiveCollaborationDelivery(value: unknown, signal: AbortSignal): Promise<CollaborationDeliveryRecord>

/**
 * Read original collaboration messages for the Client's Session result area without preparing a model.
 * @param request - Session identity and either a page cursor or one exact immutable snapshot digest; authority fields reject.
 * @param signal - Caller cancellation, combined with Profile disposal and serialized Source writes.
 * @returns At most eight complete messages within 256 KiB; no executable calls or cloud authorization.
 * @throws On malformed input, unknown cursor, corrupt storage, cancellation or changed original membership.
 */
@Remote('collaborationSources') async collaborationSources(request: SessionCollaborationSourcesRequest, signal: AbortSignal): Promise<SessionCollaborationSourcesValue>

/**
 * Read all visible Session rows without resuming an Agent.
 * @param _request - reserved empty list request.
 * @param signal - cancellation for persistence reads and summary generation.
 * @returns visible Session summaries ordered by activity.
 */
@Remote('list') async list(_request: SessionListRequest, signal: AbortSignal): Promise<SessionListValue>

/** Check current native ownership of one bounded cloud-index page without opening or changing a Session.
 * @param request - Workspace and Session pairs from one index page.
 * @param signal - Cancellation of the caller's read.
 * @returns Current ownership, pin and archive flags for each pair.
 */
@Remote('collaborationMembership') async collaborationMembership(request: SessionCollaborationMembershipRequest, signal: AbortSignal): Promise<SessionCollaborationMembershipValue>

/**
 * Search visible Session content without resuming an Agent. A non-owner
 * receives only the hits whose Session `allows()` admits; `hasMore`
 * describes the bounded result before that filtering.
 * @param request - literal message-content query.
 * @param signal - cancellation for list and search reads.
 * @returns authorized bounded Session search results.
 */
@Remote('search') async search(request: SessionSearchRequest, signal: AbortSignal): Promise<SessionSearchValue>

/**
 * Create one ordinary Session for a new conversation, reusing the named blank Session while it is reusable.
 * @param request - optional blank Session to reuse, location, and Agent preset.
 * @returns the created or reused Session identity and its preset when configured.
 */
@Remote('create') create(request: SessionCreateRequest): Promise<SessionCreateValue>

/**
 * Select one Session-local model after explicitly resuming the Session.
 * @param request - Session identity and requested model selection.
 * @returns the normalized selection installed for the Session.
 */
@Remote('selectModel') selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue>

/** Compatibility endpoint for desktop account setup in existing carriers. */
@Remote async initializeDefaultModel(): Promise<void>

/** Compatibility endpoint used by existing Slark mobile and web clients.
 * @returns The catalog and default model from the active Models service.
 */
@Remote('modelCatalog') async modelCatalog(): Promise<ModelCatalog>

/** Report the serving desktop's file opening capability.
 * @returns Whether the Desktop Files service can open a verified Host path.
 */
@Remote canOpenWorkspacePath(): boolean

/** Describe the serving desktop for authenticated file-action routes.
 * @returns The Host name and its file opening capabilities.
 */
workspaceDesktop(): { name: string; available: boolean; fileManager: 'finder' | 'explorer' | 'directory' | null }

/** Open a verified path using the current Desktop Files service.
 * @param request - Host path and requested desktop action.
 * @param signal - caller lifetime through path verification and opening.
 * @returns Confirmation after the desktop accepts the action.
 */
@Remote('openWorkspacePath') async openWorkspacePath(request: SessionOpenWorkspacePathRequest, signal: AbortSignal): Promise<SessionOpenWorkspacePathValue>

/** Query applications for a verified Host path.
 * @param request - Host path to inspect.
 * @param signal - caller lifetime through path verification and discovery.
 * @returns Registered desktop applications for the requested path.
 */
@Remote('workspacePathApplications') async workspacePathApplications( request: { readonly path: string }, signal: AbortSignal, ): Promise<readonly SessionWorkspacePathApplication[]>

/**
 * Rename one Session after explicitly resuming it.
 * @param request - Session identity and proposed title.
 * @returns the accepted title and durable event sequence.
 */
@Remote('rename') rename(request: SessionRenameRequest): Promise<SessionRenameValue>

/**
 * Delete one Session from user-visible listings without deleting its immutable log.
 * Active and queued Agent work is cancelled and drained before acknowledgement.
 * @param request - Session identity to hide durably.
 * @returns deletion confirmation after live work reaches idle.
 */
@Remote('delete') delete(request: SessionDeleteRequest): Promise<SessionDeleteValue>

/**
 * Fork one cold-readable exact event prefix into a new Session. An omitted
 * boundary selects the latest completed-turn prefix; an open cut receives
 * synthetic fork closers.
 * @param request - source Session, optional exact inclusive event boundary, migration preflight choice, and child origin.
 * @returns the new Session identity.
 */
@Remote('fork') fork(request: SessionForkRequest): Promise<SessionForkValue>

/**
 * Admit one prompt after explicitly resuming its Session.
 * @param request - Session identity, prompt content, source metadata, and delivery mode.
 * @param signal - caller cancellation before prompt admission begins.
 * @returns acknowledgement that the Agent accepted the prompt.
 */
@Remote('prompt') async prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue>

/**
 * Read one image from the attachment store after gateway authorization.
 * @param request - image reference and gateway permission scope; Session existence is not checked.
 * @returns the durable attachment reference and base64-encoded bytes.
 */
@Remote('attachment') attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue>

/**
 * Mutate one still-pending queue occurrence, resuming a cold Agent first.
 * @param request - Session, queue item, and requested mutation.
 * @returns acknowledgement that the queue mutation was applied.
 */
@Remote('updateQueue') updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue>

/**
 * Cancel one active Agent turn without dropping its pending inbox.
 * @param request - Session whose active Agent turn is cancelled.
 * @returns acknowledgement that cancellation was requested.
 */
@Remote('cancel') cancel(request: SessionCancelRequest): SessionCancelValue

/**
 * Read one cold-safe, message-aligned Session history page.
 * @param request - durable address, optional fixed cut, backward cursor, and page budget.
 * @param signal - cancellation for persistence reads.
 * @returns one chronological page with its inclusive cursor.
 */
@Remote events(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage>

/**
 * Subscribe to Session events without reading a snapshot.
 * @param request - Session address.
 * @param signal - subscription cancellation.
 * @returns readiness and subsequent events, without a snapshot.
 */
@Remote({ mode: 'stream' }) observeEvent(request: SessionObserveEventRequest, signal: AbortSignal): AsyncIterable<SessionEventFrame>

/**
 * Subscribe to Session projection changes.
 * @param request - target Session.
 * @param signal - subscription cancellation.
 * @returns readiness followed by one projection change frame per driven event.
 */
@Remote({ mode: 'stream' }) observeProjections(request: SessionProjectionsRequest, signal: AbortSignal): AsyncIterable<SessionProjectionFrame>

/**
 * Read passive Session state.
 * @param request - target Session.
 * @param signal - read cancellation.
 * @returns current passive state.
 */
@Remote state(request: SessionStateRequest, signal: AbortSignal): Promise<SessionState>

/**
 * Subscribe to complete Session state replacements.
 * @param request - target Session.
 * @param signal - subscription cancellation.
 * @returns complete passive state replacements.
 */
@Remote({ mode: 'stream' }) observeState(request: SessionStateRequest, signal: AbortSignal): AsyncIterable<SessionState>

/**
 * Wait for Session quiescence or pending input with bounded assistant output.
 * @param request - Session, wait bounds and output window.
 * @param signal - caller cancellation.
 * @returns stopping state and bounded assistant output.
 */
@Remote wait(request: SessionWaitRequest, signal: AbortSignal): Promise<SessionWaitValue>

/**
 * Follow one Session log from its opening or resume cursor.
 * @param request - durable address and last committed sequence already held by the caller.
 * @param signal - cancellation owned by the Remote stream carrier.
 * @returns a complete opening snapshot followed by gap-free durable event
 *   frames and optional cursorless assistant-stream frames.
 */
@Remote({ mode: 'stream' }) follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame>

/**
 * Read exact projections, returning cached hints only when migration is required.
 * @param request - Session whose current values are required.
 * @param signal - cancellation for the Session read.
 * @returns a sequenced baseline, cached hints when migration is deferred, or null when absent.
 */
@Remote('projections') projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue>

/**
 * Stream a complete live-control baseline followed by replacement frames.
 * @param signal - cancellation owned by the Remote stream carrier.
 * @returns one complete baseline followed by live replacement frames.
 */
@Remote({ mode: 'stream' }) async *control(signal: AbortSignal): AsyncIterable<SessionControlFrame>
```

Types: [ModelCatalog](settings.md) · [PreparedLlmSnapshotCall](llm-streaming.md) · [SessionId](core.md) · [SessionInspection](persistence.md) · [SessionSearchRequest](session-query.md) · [WorkspaceId](workspace.md)

Source: [`packages/api/session-controller/src/index.ts`](../../packages/api/session-controller/src/index.ts)

<a id="ctxsessiondata--sessiondataservice-abstract-seam"></a>

### `ctx.sessionData` — `SessionDataService` (abstract seam)

Service (`ctx.sessionData`) that creates and opens SessionData. Data binds the service instance that created it for its whole lifetime. Once this instance expires, because its plugin unloads or restarts, it creates and opens nothing more: `create` and a provider's `open` refuse with SESSION_DATA_SERVICE_UNAVAILABLE before any storage access, so a fork of data bound to an expired instance is refused and nothing is stored, as if the Session's persistence had failed. A replacement service never adopts existing data. The service also holds the State Map: registered state definitions and, per data view, one cell per key. A prepended `session/event` listener advances every live registration to the committed event in registration order; a read advances the read keys to the log end. A transition that throws stops its key at the watermark before the failure for that data: the key keeps the accepted prefix as its state, reports the thrown value through its meta, and folds no later event; other keys are unaffected. The service warns once per failed key.

```ts cordis-catalog
/**
 * Register one state definition on the calling context's fiber. Registrants
 * sharing a key share the first definition and are counted; a `stateVersion`
 * different from the live generation's throws synchronously. The final
 * release keeps the generation's cells readable without advancing them until
 * the key registers again, which starts a new generation from `init`.
 * @param registration - key, initial state, transition, and persisted form.
 * @returns the registration's effect disposer, awaitable to the handle after the registration handoff.
 * @throws `HarnessError` with code {@link SESSION_STATE_INVALID_PERSISTED_FORM}, synchronously, when the persisted
 *   form is invalid (`stateVersion` is not a non-negative integer, or `stateVersion` and `stateSchema` are not given
 *   together), and with code `SESSION_STATE_VERSION_CONFLICT` when the key is live at another `stateVersion`.
 */
register<K extends string, S>(registration: SessionStateRegistration<K, S>): SessionStateRegistrationResult<S>

/**
 * Read one registered state of `data` at its log end. A live key advances
 * first; a released key serves its existing cell without advancing.
 * @param data - the Session data, writable or view; cells are keyed by its view.
 * @param key - the registered state key.
 * @returns the state and its meta, or `undefined` when the key is not registered or a released generation has no cell for `data`.
 */
getState(data: ReadonlySessionData, key: string): SessionStateEntry<unknown> | undefined

/**
 * Read every selected registered state of `data` as {@link getState} does.
 * @param data - the Session data, writable or view; cells are keyed by its view.
 * @param keys - optional key selection; omitted reads every registered key, released generations with a cell for `data` included.
 * @returns the states and meta per served key; `asOfSeq` is the log end.
 */
getStates(data: ReadonlySessionData, keys?: SessionStateKeySelection): SessionStateSnapshot

/**
 * Read the stored states of a Session from the persisted cache: decodes the
 * stored rows for `header`; runs no transition and opens no log. The record
 * of `header.id` is accepted only when its lifecycle identity matches the
 * header, and each row is decoded through the registered `stateVersion` and
 * `stateSchema`. The base implementation serves nothing.
 * @param _header - the Session's header, the only identity witness.
 * @param _keys - optional key selection; omitted decodes every registered persisted key.
 * @param _options - `acceptLowerFormatVersion: true` also accepts a record written under a lower
 *   Session format version than the header's; omitted, the record must carry the header's.
 * @returns the decoded states with `asOfSeq` at the lowest served row, or `undefined` when no key decodes.
 */
getStatesFromCache( _header: SessionHeader, _keys?: SessionStateKeySelection, _options?: { readonly acceptLowerFormatVersion?: boolean }, ): SessionStateSnapshot | undefined

/**
 * Validate a new Session's header and seed and create its storage.
 * @param header - complete new header supplied by the caller.
 * @param options - seed, inherited cut, fork parent, and cancellation.
 * @returns writable data owned by the caller, not yet used to construct a Session.
 * @throws `HarnessError` with code {@link SESSION_DATA_SERVICE_UNAVAILABLE} once this service instance expired,
 *   before any storage access; when validation or storage creation fails, nothing is left open.
 */
create(header: SessionHeader, options?: SessionDataCreateOptions): Promise<SessionData>

/**
 * Create new Session data from its identity and optional storage metadata;
 * the service builds the current-format header internally.
 * @param id - new Session identity.
 * @param meta - caller-supplied storage metadata folded into the header.
 * @param options - seed, inherited cut, fork parent, and cancellation.
 * @returns writable data owned by the caller, not yet used to construct a Session.
 * @throws as the header overload.
 */
create(id: SessionId, meta?: SessionHeaderMeta, options?: SessionDataCreateOptions): Promise<SessionData>

/**
 * Open a stored Session for writing, close an interrupted final turn, and store the closers.
 * @param id - stored Session identity.
 * @param options - access mode and cancellation.
 * @returns writable data owned by the caller.
 * @throws `HarnessError` with code {@link SESSION_DATA_SERVICE_UNAVAILABLE} once this service instance expired,
 *   before any storage access; `SessionPersistenceNotFoundError` from
 *   `@deepseek-ai/dsh-session-persistence` when no stored Session has `id` or no persistence backend is mounted;
 *   other storage and validation errors unchanged.
 */
abstract open(id: SessionId, options: SessionDataWriteOptions): Promise<SessionData>

/**
 * Open a stored Session for reading: read its complete log, release the read
 * handle, and close an interrupted final turn in memory without storing the closers.
 * @param id - stored Session identity.
 * @param options - access mode and cancellation.
 * @returns a snapshot taken at open.
 * @throws `SESSION_DATA_SERVICE_UNAVAILABLE` and `SessionPersistenceNotFoundError` as for write opens; `HarnessError` with code
 *   {@link SESSION_DATA_CORRUPT} when the stored log fails Session validation; other storage errors unchanged.
 */
abstract open(id: SessionId, options: SessionDataReadOptions): Promise<ReadonlySessionData>
```

Types: [SessionHeader](persistence.md) · [SessionHeaderMeta](persistence.md) · [SessionId](core.md)

Source: [`packages/core/session-data/src/data.ts`](../../packages/core/session-data/src/data.ts)

<a id="ctxsessionlogdeepseek--sessionlogdeepseekservice"></a>

### `ctx.sessionLogDeepSeek` — `SessionLogDeepSeekService`

Incremental Session-log contributor with caller-owned upload exclusions.

```ts cordis-catalog
/**
 * Exclude matching requests before reading or preparing their log contribution.
 * Any matching rule suppresses both the field and its acceptance callback. With
 * no matching rules, normal upload eligibility applies. A throwing rule fails
 * this contribution; the request-extension registry omits it and reports the error.
 * @param exclude - synchronous, side-effect-free predicate; `true` skips this upload.
 * @returns effect disposer that removes this registration when called or when the caller unloads.
 */
registerExclusion(exclude: SessionLogUploadExclusion): () => Promise<void>
```

Source: [`packages/session/session-log-deepseek/src/index.ts`](../../packages/session/session-log-deepseek/src/index.ts)

<a id="ctxsessions--sessionstore"></a>

### `ctx.sessions` — `SessionStore`

The session store service (`ctx.sessions`): constructs Sessions from Session data, enters, announces, flushes, and looks up live sessions, and holds the registered message projections. The Session Store plugin provides the implementing service.

```ts cordis-catalog
/**
 * Register one event interpreter for live creation, restore, and fork.
 * Disposing the contribution makes sessions that used it refuse further derivation.
 * @param projection - pure definition owned by the event's plugin.
 * @returns the fiber-owned disposer.
 * @throws when another definition already owns this event type.
 */
registerMessageProjection(projection: SessionMessageProjection): () => Promise<void>

/**
 * Enter a session into the store: install the module-private
 * append publication hooks and add it to the store. Writes remain disabled
 * until {@link announce} completes successfully. Returns the DETACH
 * disposer (hooks + store removal). Does NOT emit `session/created` —
 * the caller yields this disposer inside its effect and THEN calls
 * {@link announce}, so a throwing `session/created` listener rolls the attach
 * back instead of leaking it.
 *
 * Re-checks the id for a duplicate: preparing a session and entering it are
 * separate public steps, and a caller may interleave arbitrary work between
 * them, so a stale prepared session must NOT overwrite a live store entry of
 * the same id — its detach disposer would later delete the REAL session.
 *
 * @param session - an unentered session; independent instances become store-owned.
 * @returns the detach disposer (publication hooks + store removal). When called from
 *   a synchronous `session/created` listener, removal and disposal wait until
 *   that creation dispatch unwinds.
 * @throws if a session with this id is already in the store.
 */
enter(session: Session): () => void

/** Emit `session/created` exactly once for an {@link enter}ed session (with
 * the carrier {@link enter} captured). Separate from {@link enter} so the
 * caller can yield the detach disposer first (rollback safety — see
 * {@link enter}). The Session remains read-only throughout synchronous
 * dispatch; successful completion enables appends. A failed announcement
 * leaves it read-only and cannot be retried.
 * @param session - the entered session to announce to listeners.
 * @throws if the session is not live or its announcement already began,
 *   including a reentrant call from a creation listener. */
announce(session: Session): void

/**
 * Dispatch the awaited `session/flush` durability checkpoint for `session`,
 * with the carrier captured at {@link enter}. THE flush entry point: the
 * store owns the carrier, so callers (the checkpoint policy's per-request
 * barrier, goal-round-driver's idle checkpoint, teardown drains, and consumers
 * that flush themselves before reading storage) must come through here
 * rather than dispatch a raw `ctx.parallel('session/flush', …)` — one owner
 * and one spelling.
 * @param session - the session whose buffered events must reach durable storage.
 * @returns whether at least one durability listener participated, after every
 *   listener has settled successfully.
 * @throws the first registered listener failure after every listener settles.
 */
flush(session: Session): Promise<boolean>

/**
 * Look up a live session.
 * @param id - the session id to look up.
 * @returns the session, or undefined when no live session has that id.
 */
get(id: SessionId): Session | undefined

/**
 * All live sessions, in creation order.
 * @returns a fresh array; mutating it does not affect the store.
 */
list(): Session[]

/**
 * Construct a store-owned, unentered Session from data that no other Session
 * was constructed from, with the store's message interpreters. Does not
 * flush; the caller retains ownership and pairs this with data flush,
 * `enter`, and `announce`.
 * @param data - writable data; the caller still owns it when this throws.
 * @param options.mode - `create` for new data, `restore` for opened stored data.
 * @returns the store-owned session, not yet entered and read-only until announced.
 * @throws if a session with the data's id already exists or surface replay fails.
 */
prepare(data: SessionData, options: SessionConstructionOptions): Session
```

Types: [SessionConstructionOptions](persistence.md) · [SessionId](core.md)

Source: [`packages/core/session/src/store.ts`](../../packages/core/session/src/store.ts)

<a id="ctxsidechat--sidechatcontroller"></a>

### `ctx.sidechat` — `SidechatController`

Register the `sideConversations` projection and `sidechat:policy` prompt section, and record each side conversation on its source upon its first post-fork turn, user message, logged command, compaction, or admitted user prompt so unused side tabs stay out of the source's Session panel until used. A resident source receives the record at once; a cold source is resumed through the Session Controller first, as the next prompt to it would. A source that already lists the side conversation is left alone, and a source that cannot be resumed is logged while the side conversation stays unlisted. Unload stops new `fork`, `archiveUnused`, and `session/event` admissions, drains in-flight forks and pending source records, and releases the projection last.

```ts cordis-catalog
/**
 * Fork a side conversation from the source's latest stored event, a running turn included, which requires a
 * started turn. Concurrent forks of the same source run in arrival order so numbered initial titles never
 * collide. The child records the source as its `parentSession` with `origin: 'side'`, joins the source's
 * Workspace, and never runs the input its source had queued: the inherited queue is canceled before the
 * child's setup. A subagent or a side conversation cannot be the source.
 * @param request - source Session and optional localized title prefix.
 * @returns the new Session identity.
 */
@Remote('fork') fork(request: SidechatForkRequest): Promise<SidechatForkValue>

/**
 * Silently archive a side conversation when its post-fork Host log contains no usage event.
 * @param request - side conversation Session identity.
 * @returns whether the side conversation was archived.
 */
@Remote('archiveUnused') archiveUnused(request: SidechatArchiveUnusedRequest): Promise<SidechatArchiveUnusedValue>
```

Source: [`packages/experimental/client-ui-sidechat/src/index.ts`](../../packages/experimental/client-ui-sidechat/src/index.ts)

<a id="api-session-events"></a>

### `api-session/*` events

<a id="api-sessionactivity--emit"></a>

#### `api-session/activity` — emit

One user-authored durable message advanced Session list activity.

```ts cordis-catalog
/**
 * One user-authored durable message advanced Session list activity.
 * @mode emit
 * @param sessionId - addressed Session identity.
 * @param updatedAt - durable message time used for list ordering.
 */
'api-session/activity'(sessionId: SessionId, updatedAt: number): void
```

Types: [SessionId](core.md)

Source: [`packages/api/session-controller/src/types.ts`](../../packages/api/session-controller/src/types.ts)

<a id="api-sessionadded--emit"></a>

#### `api-session/added` — emit

A Session became visible or its Agent was created or disposed. Consumers upsert the summary and replace its current running and availability state.

```ts cordis-catalog
/**
 * A Session became visible or its Agent was created or disposed.
 * Consumers upsert the summary and replace its current running and availability state.
 * @mode emit
 * @param summary - current list row for the Session.
 */
'api-session/added'(summary: SessionSummary): void
```

Source: [`packages/api/session-controller/src/types.ts`](../../packages/api/session-controller/src/types.ts)

<a id="api-sessionerror--emit"></a>

#### `api-session/error` — emit

One Agent failed outside a durable turn position.

```ts cordis-catalog
/**
 * One Agent failed outside a durable turn position.
 * @mode emit
 * @param sessionId - Agent and Session identity.
 * @param message - user-safe failure chain.
 */
'api-session/error'(sessionId: SessionId, message: string): void
```

Types: [SessionId](core.md)

Source: [`packages/api/session-controller/src/types.ts`](../../packages/api/session-controller/src/types.ts)

<a id="api-sessionremoved--emit"></a>

#### `api-session/removed` — emit

A Session left the live Host registry.

```ts cordis-catalog
/**
 * A Session left the live Host registry.
 * @mode emit
 * @param sessionId - removed Session identity.
 */
'api-session/removed'(sessionId: SessionId): void
```

Types: [SessionId](core.md)

Source: [`packages/api/session-controller/src/types.ts`](../../packages/api/session-controller/src/types.ts)

<a id="api-sessionstatus--emit"></a>

#### `api-session/status` — emit

One Agent changed running state.

```ts cordis-catalog
/**
 * One Agent changed running state.
 * @mode emit
 * @param sessionId - Agent and Session identity.
 * @param running - whether the Agent is running.
 */
'api-session/status'(sessionId: SessionId, running: boolean): void
```

Types: [SessionId](core.md)

Source: [`packages/api/session-controller/src/types.ts`](../../packages/api/session-controller/src/types.ts)

<a id="project-operation-events"></a>

### `project-operation/*` events

<a id="project-operationorigin--serial"></a>

#### `project-operation/origin` — serial

Await consumers within the authenticated bind request; tokens expire before it returns.

```ts cordis-catalog
/** Await consumers within the authenticated bind request; tokens expire before it returns.
 * @mode serial
 * @param token - Opaque token readable only from this publication's provider.
 * @param signal - Original authenticated request and Profile lifetime.
 * @returns True only after all matching reference revisions commit or already match; otherwise false or no acknowledgment.
 */
'project-operation/origin'(token: ProjectOperationOriginToken, signal: AbortSignal): Promise<boolean | void>
```

Source: [`packages/api/session-controller/src/project-operation-origins.ts`](../../packages/api/session-controller/src/project-operation-origins.ts)

<a id="project-operationruntime-entry--serial"></a>

#### `project-operation/runtime-entry` — serial

Append an original durable entry candidate and verify its independently read mapping before feedback body materialization.

```ts cordis-catalog
/** Append an original durable entry candidate and verify its independently read mapping before feedback body materialization.
 * @mode serial
 * @param token - Opaque token whose lifetime ends when this awaited event finishes; no public factory exists.
 * @param signal - Original execution and Profile lifetime; publication must remain current across every await.
 * @returns True only after the actual candidate and verified publication commit or already match, otherwise false or no acknowledgment.
 */
'project-operation/runtime-entry'(token: ProjectOperationOriginToken, signal: AbortSignal): Promise<boolean | void>
```

Source: [`packages/api/session-controller/src/project-operation-origins.ts`](../../packages/api/session-controller/src/project-operation-origins.ts)

<a id="session-events"></a>

### `session/*` events

<a id="sessioncreated--emit"></a>

#### `session/created` — emit

Read-only creation announcement after store entry. New events reject until every synchronous listener has returned successfully. A synchronous throw vetoes creation and rolls back with a paired disposal; detach requested during dispatch is deferred. A returned-promise rejection is logged but cannot retroactively veto this synchronous boundary. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only sessions entered through that agent's context.

```ts cordis-catalog
/**
 * Read-only creation announcement after store entry.
 * New events reject until every synchronous listener has returned successfully.
 * A synchronous throw vetoes creation and rolls back with a paired disposal;
 * detach requested during dispatch is deferred.
 * A returned-promise rejection is logged but cannot retroactively veto this
 * synchronous boundary.
 * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners
 * receive only sessions entered through that agent's context.
 * @param session - the session just entered and announced.
 * @mode emit
 */
'session/created'(this: Scoped<Session>, session: Session): void
```

Types: [Scoped](scope.md)

Source: [`packages/core/session/src/index.ts`](../../packages/core/session/src/index.ts)

<a id="sessiondisposed--emit"></a>

#### `session/disposed` — emit

Emitted once when an announced session leaves the store, including publication rollback, but never for an entry whose creation announcement did not begin. Listener failures are logged and contained. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`) reuses the owner scope.

```ts cordis-catalog
/**
 * Emitted once when an announced session leaves the store, including
 * publication rollback, but never for an entry whose creation announcement
 * did not begin. Listener failures are logged and contained.
 * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`) reuses the owner scope.
 * @param session - the session that is no longer live in the store.
 * @mode emit
 */
'session/disposed'(this: Scoped<Session>, session: Session): void
```

Types: [Scoped](scope.md)

Source: [`packages/core/session/src/index.ts`](../../packages/core/session/src/index.ts)

<a id="sessionevent--emit"></a>

#### `session/event` — emit

Post-commit, fire-and-forget append feed. The listener snapshot resolves before the log push, but callbacks run after it; observer failures are logged and contained without making the committed append fail. Array append commits every member before publishing them in order; `session.seq` and `session.surface` already include the complete batch. `session.currentBatchPublication` identifies the member being delivered. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only events from sessions entered through that agent's context.

```ts cordis-catalog
/**
 * Post-commit, fire-and-forget append feed. The listener snapshot resolves
 * before the log push, but callbacks run after it; observer failures are
 * logged and contained without making the committed append fail.
 * Array append commits every member before publishing them in order;
 * `session.seq` and `session.surface` already include the complete batch.
 * `session.currentBatchPublication` identifies the member being delivered.
 * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners
 * receive only events from sessions entered through that agent's context.
 * @param session - the session whose log grew.
 * @param event - the appended event, exactly as recorded.
 * @mode emit
 */
'session/event'(this: Scoped<Session>, session: Session, event: SessionEvent): void
```

Types: [Scoped](scope.md)

Source: [`packages/core/session/src/index.ts`](../../packages/core/session/src/index.ts)

<a id="sessionflush--parallel"></a>

#### `session/flush` — parallel

Awaited parallel durability checkpoint: every listener runs and the caller awaits all of them, with no waterfall veto. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`) reuses the session's owner scope.

```ts cordis-catalog
/**
 * Awaited parallel durability checkpoint: every listener runs and the
 * caller awaits all of them, with no waterfall veto. Scope-filtered dispatch
 * (`@deepseek-ai/dsh-scope`) reuses the session's owner scope.
 * @param session - the session whose buffered events must reach durable storage.
 * @mode parallel
 */
'session/flush'(this: Scoped<Session>, session: Session): Promise<void> | void
```

Types: [Scoped](scope.md)

Source: [`packages/core/session/src/index.ts`](../../packages/core/session/src/index.ts)

<a id="task-coordination-events"></a>

### `task-coordination/*` events

<a id="task-coordinationconsumer-finished--serial"></a>

#### `task-coordination/consumer-finished` — serial

Release denial-only bindings after the original Agent and cancellation drain have completed.

```ts cordis-catalog
/** Release denial-only bindings after the original Agent and cancellation drain have completed.
 * @mode serial
 * @param payload - The same original execution identity and owned signal; creates no permission.
 */
'task-coordination/consumer-finished'(payload: { commandId: CollaborationExecutionCommandId agent: Agent signal: AbortSignal }): void | Promise<void>
```

Types: [Agent](core.md)

Source: [`packages/api/session-controller/src/collaboration-task-coordination.ts`](../../packages/api/session-controller/src/collaboration-task-coordination.ts)

<a id="task-coordinationconsumer-prepare--serial"></a>

#### `task-coordination/consumer-prepare` — serial

Check the actual executor before consuming the original durable grant.

```ts cordis-catalog
/** Check the actual executor before consuming the original durable grant.
 * @mode serial
 * @param payload - Original local command, actual idle Agent and request cancellation.
 */
'task-coordination/consumer-prepare'(payload: { commandId: CollaborationExecutionCommandId agent: Agent signal: AbortSignal }): true | undefined | Promise<true | undefined>
```

Types: [Agent](core.md)

Source: [`packages/api/session-controller/src/collaboration-task-coordination.ts`](../../packages/api/session-controller/src/collaboration-task-coordination.ts)

<a id="task-coordinationconsumer-settling--serial"></a>

#### `task-coordination/consumer-settling` — serial

Verify the original observer after the actual persistence barrier and before marking settlement.

```ts cordis-catalog
/** Verify the original observer after the actual persistence barrier and before marking settlement.
 * @mode serial
 * @param payload - Original execution identity and captured request cancellation.
 */
'task-coordination/consumer-settling'(payload: { commandId: CollaborationExecutionCommandId agent: Agent signal: AbortSignal }): void | Promise<void>
```

Types: [Agent](core.md)

Source: [`packages/api/session-controller/src/collaboration-task-coordination.ts`](../../packages/api/session-controller/src/collaboration-task-coordination.ts)

<a id="task-coordinationconsumer-start--serial"></a>

#### `task-coordination/consumer-start` — serial

Prepare restrictions for the original admitted consumer before it is sent to its actual idle Agent.

```ts cordis-catalog
/** Prepare restrictions for the original admitted consumer before it is sent to its actual idle Agent.
 * @mode serial
 * @param payload - Existing local command, actual Agent and original request cancellation; emits no new grant.
 */
'task-coordination/consumer-start'(payload: { commandId: CollaborationExecutionCommandId agent: Agent signal: AbortSignal }): true | undefined | Promise<true | undefined>
```

Types: [Agent](core.md)

Source: [`packages/api/session-controller/src/collaboration-task-coordination.ts`](../../packages/api/session-controller/src/collaboration-task-coordination.ts)

<a id="timeline-events"></a>

### `timeline/*` events

<a id="timelineinstallation--emit"></a>

#### `timeline/installation` — emit

Collect the Timeline installations that can manage one Agent; the nearest one in the Agent's scope chain owns its planning tools. Each installation answers with its own record. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): an installation in a preset or Agent scope answers only for Agents in that scope.

```ts cordis-catalog
/**
 * Collect the Timeline installations that can manage one Agent; the
 * nearest one in the Agent's scope chain owns its planning tools. Each
 * installation answers with its own record.
 * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): an installation in a preset or Agent scope answers only for Agents in that scope.
 * @param installations - receives each answering installation's record.
 * @mode emit
 */
'timeline/installation'(this: Scoped<Agent>, installations: TimelineInstallation[]): void
```

Types: [Agent](core.md) · [Scoped](scope.md)

Source: [`packages/experimental/timeline/src/delegation.ts`](../../packages/experimental/timeline/src/delegation.ts)

<a id="timelinepriority--emit"></a>

#### `timeline/priority` — emit

A saved user edit entered or left P0. Model task patches do not emit it.

```ts cordis-catalog
/**
 * A saved user edit entered or left P0. Model task patches do not emit it.
 * @mode emit
 * @param session - the session that owns the task.
 */
'timeline/priority'(session: Session): void
```

Source: [`packages/experimental/timeline/src/storage.ts`](../../packages/experimental/timeline/src/storage.ts)
<!-- END GENERATED cordis-surface -->
