/** Real private stores and signatures; source-page inputs are controlled. No whole-chain or Right activation positive. */
import { brandString } from '@deepseek-ai/dsh-brand'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  RuntimeEntryJournal,
  readRuntimeEntryFrontier,
  type RuntimeEntryWitness,
} from '../../../api/session-controller/src/runtime-entry-journal.ts'
import { twinBindingFixture } from '../../control-protocol/tests/twin-binding-fixture.ts'
import {
  parseHostProjectMemoryDirective,
  parseHostProjectMemoryReadResult,
  createHostProjectOperationEvent,
  parseHostProjectMemoryEnvironment,
  parseHostProjectMemoryCheckpoint,
  parseHostProjectMemorySourceProof,
  parseHostProjectMemoryCommand,
  parseHostProjectMemoryReceipt,
  parseRuntimeEntryAttribution,
  parseRuntimeEntryBinding,
  parseRuntimeEntryObservation,
  encodeHostTwinBindingAck,
  encodeHostProjectMemorySourceProof,
  encodeHostProjectMemoryReceipt,
  encodeRuntimeEntryAttribution,
  encodeRuntimeEntryObservation,
  hostProjectMemoryReadResultDigest,
  hostProjectMemorySourceProofDigest,
  hostProjectMemoryBatchDigest,
  hostProjectMemoryHostAckDigest,
  hostProjectMemoryDirectiveDigest,
  runtimeEntryObservationDigest,
  runtimeEntryReceiptDigest,
} from '@deepseek-ai/dsh-host-control-protocol'
import type {
  HostProjectMemoryDirective,
  HostProjectMemoryHostAck,
  HostProjectMemoryReceipt,
  HostProjectMemoryStage,
  HostProjectOperationEvent,
} from '@deepseek-ai/dsh-host-control-protocol'
import { ProjectOperationMemoryDatabaseFiles } from '../src/project-operation-memory-database-files.ts'
import {
  ProjectOperationMemoryNativeDatabase,
  projectMemoryRecordBytes,
} from '../src/project-operation-memory-native-database.ts'
import { parseNativeActivationCut, ProjectOperationMemoryNativeCuts } from '../src/project-operation-memory-native-cut.ts'
import { ProjectOperationMemoryNativeSource } from '../src/project-operation-memory-native-source.ts'
import {
  ProjectOperationMemoryMetadata,
  projectOperationMemoryEventsDigest,
} from '../src/project-operation-memory-metadata.ts'
import { memoryDatabaseFixture } from './project-operation-memory.test-support.ts'

const data = JSON.parse(
  readFileSync(
    new URL('../../control-protocol/tests/fixtures/project-operation-memory-v3-owner-private.json', import.meta.url),
    'utf8',
  ),
) as { wire: { value: HostProjectMemoryDirective }[] }
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'req0006-native-source-')),
    installation = generateKeyPairSync('ed25519'),
    cloud = generateKeyPairSync('ed25519')
  const publicKey = installation.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url')
  const d = parseHostProjectMemoryDirective({
    ...data.wire[0]!.value,
    peer: { ...data.wire[0]!.value.peer, publicKey },
  })
  const base = { profileId: d.scope.sourceRef.hostProfileId!, installationId: d.peer!.installationId, publicKey }
  const policy = parseHostProjectMemoryEnvironment({
    audience: 'urn:slark:project-memory:v1',
    environmentKey: 'test',
    keyring: {
      version: 1,
      environmentId: d.authorityEnvironmentId,
      issuer: d.issuer,
      keys: [
        {
          kid: 'dsh-assertion-memory-test',
          publicKeyPem: cloud.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
          validFrom: 1,
          validUntil: 20000,
        },
      ],
    },
  })
  const old = await memoryDatabaseFixture(base),
    metadata = new ProjectOperationMemoryMetadata({ ...base, database: old.database })
  const filesOptions = {
    ...base,
    root: join(root, 'native'),
    storePurpose: 'native_source_export' as const,
    legacyRoots: [],
    uid: process.getuid!(),
    pid: process.pid,
    processNonce: randomUUID(),
  }
  const database = await ProjectOperationMemoryNativeDatabase.open(
    await ProjectOperationMemoryDatabaseFiles.posix(filesOptions),
  )
  const source = new ProjectOperationMemoryNativeSource({ ...base, database, environments: [policy] })
  const v = twinBindingFixture(),
    localPeer = {
      installationId: base.installationId,
      publicKey,
      hostInstanceId: d.peer!.hostInstanceId,
      processNonce: d.peer!.processNonce,
    }
  const directive = { ...v.directive, peer: localPeer },
    intent = metadata.begin(v.offer, directive, () => {})
  const anchor = {
    anchorId: intent.confirmation.anchorId,
    confirmationDigest: intent.confirmation.confirmationDigest,
    journalEpoch: randomUUID(),
    activationSequence: '0',
    syncStartSequence: '0',
    sourceAuthorityVersion: '1',
    ownership: {
      hostProfileId: base.profileId,
      botId: v.ack.botId,
      actorRef: 'deepseek-bot:' + v.ack.botId,
      sessionIds: ['owned-session'],
    },
  }
  const signer = (bytes: Buffer) => sign(null, bytes, installation.privateKey).toString('base64url')
  const acknowledge = () => {
    metadata.capture(anchor.anchorId, anchor, () => {})
    const unsigned = { ...v.ack, peer: localPeer }
    metadata.acknowledge(
      anchor.anchorId,
      { ...unsigned, signature: signer(Buffer.from(encodeHostTwinBindingAck(unsigned))) },
      () => {},
    )
    return metadata.find(d.scope, d.ownerUserId, d.authorityEnvironmentId)!
  }
  const runtimeRoot = join(root, 'runtime')
  mkdirSync(runtimeRoot, { mode: 0o700 })
  const path = join(runtimeRoot, 'runtime-entry.sqlite'),
    runtime = new RuntimeEntryJournal(path)
  onTestFinished(async () => {
    runtime.close()
    await database.close()
    rmSync(root, { recursive: true, force: true })
  })
  const input = {
    directive,
    command: { operation: 'confirm' as const, requestId: directive.requestId, offer: v.offer },
  }
  const frontier = () => readRuntimeEntryFrontier(path)
  const capture = () => source.captureActivation(input, intent.confirmation, anchor, frontier(), signer, () => {})
  const cutRecordKey = createHash('sha256').update(JSON.stringify([
    directive.authorityEnvironmentId, directive.ownerUserId, v.offer.directions[0].scope.scopeDigest,
  ])).digest('hex')
  const checkpoint = (sequence: string) =>
    parseHostProjectMemoryCheckpoint({
      journalEpoch: anchor.journalEpoch,
      sequence,
      scopeDigest: d.scope.scopeDigest,
      recipientDigest: '80ce40ba2ad4aae38a29d21e21fe0229e87ae35b2cbd6f20b886f9b98ec6b198',
    })
  const preparePage = (events: readonly HostProjectOperationEvent[] = [], readDirectiveDigest?: string) => {
    const result = parseHostProjectMemoryReadResult('delta_page', {
      events,
      scannedThroughSequence: '1',
      throughSequence: '1',
      checkpoint: checkpoint('1'),
      nextCursor: null,
      eof: true,
      coverage: { state: 'partial', fromSequence: '0', scannedThroughSequence: '1', throughSequence: '1', gaps: [] },
    })
    const unsigned = parseHostProjectMemorySourceProof({
      ...data.wire[1]!.value,
      issuer: d.accountIssuer,
      keyId: base.installationId,
      operation: 'delta_page',
      journalEpoch: anchor.journalEpoch,
      snapshotId: null,
      ...(readDirectiveDigest === undefined ? {} : { readDirectiveDigest }),
      resultDigest: hostProjectMemoryReadResultDigest('delta_page', result),
    })
    const proof = parseHostProjectMemorySourceProof({
      ...unsigned,
      signature: signer(Buffer.from(encodeHostProjectMemorySourceProof(unsigned))),
    })
    if (!('events' in result)) throw Error('actual page result missing')
    const publication = {
      proof,
      requestId: randomUUID(),
      previousCheckpoint: checkpoint('0'),
      checkpoint: checkpoint('1'),
      eventsDigest: projectOperationMemoryEventsDigest(events),
      eof: true,
    }
    const partial = {
      phase: 'stage',
      batchDigest: '0'.repeat(64),
      deliveryId: randomUUID(),
      batchId: randomUUID(),
      participantRole: 'source_export',
      readDirectiveDigest: proof.readDirectiveDigest,
      sourceProof: proof,
      sourceProofDigest: hostProjectMemorySourceProofDigest(proof),
      events,
      expectedCheckpoint: checkpoint('1'),
    }
    const command = parseHostProjectMemoryCommand('apply', {
      ...partial,
      batchDigest: hostProjectMemoryBatchDigest(
        {
          direction: 'dsh_to_slark',
          scopeDigest: d.scope.scopeDigest,
          recipientDigest: checkpoint('1').recipientDigest,
        },
        partial,
      ),
    }) as HostProjectMemoryStage
    return { proof, command, result, publication }
  }
  const page = (events: readonly HostProjectOperationEvent[] = []) => {
    const selected = preparePage(events)
    source.publishRead(selected.publication, selected.result, [], 2000, signer, () => {})
    return selected
  }
  const receiptFor = (
    ack: HostProjectMemoryHostAck,
    dispositions: readonly unknown[] = [],
    stage: HostProjectMemoryReceipt['stage'] = 'delivery_committed',
  ) => {
    const unsigned = parseHostProjectMemoryReceipt({
      schemaVersion: 1,
      issuer: d.issuer,
      keyId: 'dsh-assertion-memory-test',
      authorityEnvironmentId: d.authorityEnvironmentId,
      deliveryId: ack.deliveryId,
      batchId: ack.batchId,
      bindingId: ack.bindingId,
      bindingGeneration: ack.bindingGeneration,
      scopeVersion: ack.scopeVersion,
      scopeDigest: ack.scopeDigest,
      recipientDigest: ack.recipientDigest,
      readDirectiveDigest: ack.readDirectiveDigest,
      sourceProofDigest: ack.sourceProofDigest,
      applyDirectiveDigest: ack.applyDirectiveDigest,
      hostApplyAckDigest: hostProjectMemoryHostAckDigest(ack),
      batchDigest: ack.batchDigest,
      checkpoint: ack.checkpoint,
      stage,
      dispositions,
      committedAt: 2500,
      signature: 'A'.repeat(86),
    })
    const signature = sign(null, Buffer.from(encodeHostProjectMemoryReceipt(unsigned)), cloud.privateKey)
    return parseHostProjectMemoryReceipt({ ...unsigned, signature: signature.toString('base64url') })
  }
  return {
    source,
    d,
    anchor,
    intent,
    input,
    signer,
    frontier,
    capture,
    cutRecordKey,
    acknowledge,
    database,
    checkpoint,
    preparePage,
    page,
    receiptFor,
    runtime,
    cloud,
    base,
    policy,
  }
}

function nativeEvent(d: HostProjectMemoryDirective, entryId: string, invocationRef: string) {
  return createHostProjectOperationEvent({
    originSide: 'dsh',
    originActorRef: d.scope.sourceRef.actorRef,
    sourceEventId: 'dsh-runtime-entry:' + entryId,
    sourceRevision: '1',
    sourceSequence: '1',
    projectId: d.scope.projectId,
    occurredAt: 1000,
    kind: 'operation',
    taskRef: null,
    stepRef: null,
    invocationRef,
    evidenceRef: 'runtime-entry:' + entryId,
    sourcePolicy: 'owner_native_operation_fact_v1',
    sourceLocator: null,
    materialDependencies: [],
    content: {
      goalSummary: 'Handle original invocation feedback.',
      operationSummary: 'Start handling feedback in the DSH Bot runtime.', // Legacy protocol bytes.
      outcome: 'succeeded',
      resultSummary: 'Runtime entry for the original invocation feedback was durably recorded.',
      failureCode: null,
      unfinishedRefs: [],
      verification: 'observed_receipt',
    },
  })
}

function liveReference(d: HostProjectMemoryDirective, materialDependencies: readonly unknown[] = []) {
  const id = randomUUID()
  return createHostProjectOperationEvent({
    originSide: 'dsh',
    originActorRef: d.scope.sourceRef.actorRef,
    sourceEventId: id,
    sourceRevision: '1',
    sourceSequence: '1',
    projectId: d.scope.projectId,
    occurredAt: 1000,
    kind: 'operation',
    taskRef: null,
    stepRef: null,
    invocationRef: null,
    evidenceRef: null,
    sourcePolicy: 'live_reference_v1',
    sourceLocator: {
      providerId: d.scope.sourceRef.providerId,
      sourceEventId: id,
      sourceRevision: '1',
      sourceDigest: 'a'.repeat(64),
    },
    materialDependencies,
    content: null,
  })
}
describe.skipIf(process.platform === 'win32')('native source cut and original metadata delivery', () => {
  it('parses only detached activation coordinates with bounded decimal sequences and own data properties', async () => {
    const f = await fixture(), cut = f.capture()
    const parsed = parseNativeActivationCut(cut)
    expect(parsed).toEqual(cut)
    expect(parsed).not.toBe(cut)
    expect(Object.isFrozen(parsed)).toBe(true)
    expect(parseNativeActivationCut({ ...cut, effectHead: '9223372036854775807' }).effectHead).toBe('9223372036854775807')
    for (const value of [
      null,
      { ...cut, extra: 'unsupported' },
      { ...cut, journalId: 'not-a-journal' },
      { ...cut, journalEpoch: '0' },
      { ...cut, effectHead: '9223372036854775808' },
      { ...cut, activationSequence: '01' },
      { ...cut, scopeDigest: 'a'.repeat(63) },
    ]) {
      expect(() => parseNativeActivationCut(value)).toThrow('unavailable')
    }
    const getAnchor = vi.fn(() => cut.anchorId)
    const getter = Object.defineProperty({ ...cut }, 'anchorId', { get: getAnchor })
    expect(() => parseNativeActivationCut(getter)).toThrow('unavailable')
    expect(getAnchor).not.toHaveBeenCalled()
  })

  it('rejects mismatched database and original confirmation identities before persisting a cut', async () => {
    const f = await fixture(), signCut = vi.fn(f.signer)
    for (const change of [
      { profileId: randomUUID() },
      { installationId: randomUUID() },
      { publicKey: Buffer.alloc(32, 42).toString('base64url') },
    ]) {
      expect(() => new ProjectOperationMemoryNativeCuts({ ...f.base, ...change, database: f.database }))
        .toThrow('unavailable')
    }
    const d = f.input.directive
    const readReceipt = {
      ...f.input,
      command: {
        operation: 'receipt' as const,
        requestId: d.requestId,
        bindingId: d.bindingId,
        bindingGeneration: d.bindingGeneration,
        scopeDigest: d.scopeDigest,
        payloadDigest: d.payloadDigest,
      },
    }
    expect(() => f.source.captureActivation(
      readReceipt, f.intent.confirmation, f.anchor, f.frontier(), signCut, () => {},
    )).toThrow('unavailable')
    expect(() => f.source.captureActivation(
      f.input, { ...f.intent.confirmation, payloadDigest: 'a'.repeat(64) }, f.anchor, f.frontier(), signCut, () => {},
    )).toThrow('unavailable')
    expect(() => f.source.captureActivation(
      { ...f.input, directive: { ...d, peer: { ...d.peer, installationId: randomUUID() } } },
      f.intent.confirmation, f.anchor, f.frontier(), signCut, () => {},
    )).toThrow('unavailable')
    expect(signCut).not.toHaveBeenCalled()
    expect(f.database.get('cut', f.cutRecordKey)).toBeNull()
  })

  it('signs activation coordinates only for a canonical captured source ownership list', async () => {
    const f = await fixture(), before = f.database.usage(), signCut = vi.fn(f.signer)
    const { anchor } = f
    const frontier = f.frontier()
    const capture = (value: unknown) => f.source.captureActivation(
      f.input, f.intent.confirmation, value, frontier, signCut, () => {},
    )
    const sparseSessions = new Array<string>(2)
    sparseSessions[1] = 'owned-session'
    for (const sessionIds of [
      ['owned-session', ''],
      ['owned-session', 'owned-session'],
      ['second-owned-session', 'owned-session'],
      sparseSessions,
    ]) {
      expect(() => capture({ ...anchor, ownership: { ...anchor.ownership, sessionIds } }))
        .toThrow('unavailable')
    }
    expect(() => capture({ ...anchor, syncStartSequence: '1' })).toThrow('unavailable')
    expect(signCut).not.toHaveBeenCalled()
    expect(f.database.get('cut', f.cutRecordKey)).toBeNull()
    expect(f.database.usage()).toEqual(before)

    const accepted = capture({
      ...anchor, ownership: { ...anchor.ownership, sessionIds: ['owned-session', 'second-owned-session'] },
    })
    expect(signCut).toHaveBeenCalledTimes(1)
    expect(accepted).toMatchObject({
      anchorId: anchor.anchorId, sourceJournalEpoch: anchor.journalEpoch,
      activationSequence: anchor.activationSequence, effectHead: frontier.effectHead,
    })
    expect(f.database.get('cut', f.cutRecordKey)).toMatchObject({ botId: anchor.ownership.botId, cut: accepted })
  })

  it('discards an incorrectly signed cut or a cut whose current guard is withdrawn during signing', async () => {
    const f = await fixture(), before = f.database.usage()
    const key = generateKeyPairSync('ed25519').privateKey
    const wrongSigner = (bytes: Buffer) => sign(null, bytes, key).toString('base64url')
    expect(() => f.source.captureActivation(
      f.input, f.intent.confirmation, f.anchor, f.frontier(), wrongSigner, () => {},
    )).toThrow('unavailable')
    let withdrawn = false
    expect(() => f.source.captureActivation(
      f.input, f.intent.confirmation, f.anchor, f.frontier(), (bytes) => {
        withdrawn = true
        return f.signer(bytes)
      }, () => { if (withdrawn) throw new Error('fixture guard withdrawn') },
    )).toThrow('fixture guard withdrawn')
    expect(f.database.get('cut', f.cutRecordKey)).toBeNull()
    expect(f.database.usage()).toEqual(before)
    expect(f.capture()).toMatchObject({ effectHead: '0' })
  })

  it('refuses malformed or altered stored cuts without rewriting the original record key', async () => {
    const f = await fixture()
    f.capture()
    const original = f.acknowledge(), stored = f.database.get('cut', f.cutRecordKey)
    if (!stored || typeof stored !== 'object') throw new Error('fixture cut missing')
    for (const cut of [
      { ...stored, purpose: 'other' },
      { ...stored, signature: Buffer.alloc(64, 42).toString('base64url') },
    ]) {
      f.database.put('cut', f.cutRecordKey, cut, {
        rows: 1, bytes: projectMemoryRecordBytes('cut', f.cutRecordKey, cut), release: true,
      }, () => {})
      const usage = f.database.usage()
      expect(() => f.source.cutFor(f.d, original)).toThrow('unavailable')
      expect(f.database.get('cut', f.cutRecordKey)).toEqual(cut)
      expect(f.database.usage()).toEqual(usage)
    }
  })

  it('keeps the first coordinates on retry and refuses a different signed scope association', async () => {
    const f = await fixture(), cut = f.capture(), before = f.database.usage(), signCut = vi.fn(f.signer)
    const later = { ...f.frontier(), effectHead: '3' }
    expect(f.source.captureActivation(
      f.input, f.intent.confirmation, f.anchor, later, signCut, () => {},
    )).toEqual(cut)
    expect(() => f.source.captureActivation(
      f.input, f.intent.confirmation, { ...f.anchor, journalEpoch: randomUUID() }, later, signCut, () => {},
    )).toThrow('idempotency_conflict')
    expect(signCut).not.toHaveBeenCalled()
    const original = f.acknowledge()
    expect(() => f.source.cutFor(f.d, {
      ...original, anchor: { ...original.anchor, journalEpoch: randomUUID() },
    })).toThrow('idempotency_conflict')
    const scope = { ...f.d.scope, recipientRef: { ...f.d.scope.recipientRef, audienceRef: 'another-audience' } }
    expect(() => f.source.cutFor({ ...f.d, scope }, original)).toThrow('idempotency_conflict')
    const otherOwner = { ...f.d, ownerUserId: brandString<HostProjectMemoryDirective['ownerUserId']>('another-owner') }
    expect(f.source.cutFor(otherOwner, original)).toBeNull()
    expect(f.source.cutFor(f.d, original)).toEqual(cut)
    expect(f.database.usage()).toEqual(before)
  })

  it('captures the actual v2 frontier once before Ack, and retains the original cut on reopen', async () => {
    const f = await fixture(),
      cut = f.capture(),
      before = f.database.usage()
    expect(cut.effectHead).toBe('0')
    expect(cut.journalEpoch).toBe('1')
    expect(f.capture()).toEqual(cut)
    expect(f.database.usage()).toEqual(before)
    const original = f.acknowledge(),
      ackBytes = JSON.stringify(original.ack)
    expect(f.source.cutFor(f.d, original)).toEqual(cut)
    expect(JSON.stringify(original.ack)).toBe(ackBytes)
    const reopened = new ProjectOperationMemoryNativeSource({
      ...f.base,
      database: f.database,
      environments: [f.policy],
    })
    expect(reopened.cutFor(f.d, original)).toEqual(cut)
  })
  it('an original acknowledged confirmation without a native cut stays unsupported', async () => {
    const f = await fixture(),
      original = f.acknowledge(),
      before = f.database.usage()
    expect(f.source.cutFor(f.d, original)).toBeNull()
    expect(f.database.usage()).toEqual(before)
  })
  it('stages and finalizes only its real signed published metadata in the independent store, recovering original bytes', async () => {
    const f = await fixture()
    f.capture()
    const original = f.acknowledge(),
      selected = f.page()
    const ack = f.source.stage(f.d, selected.command, original, 2000, f.signer, () => {})
    expect(f.source.stage(f.d, selected.command, original, 2100, f.signer, () => {})).toEqual(ack)
    const receipt = f.receiptFor(ack)
    const command = {
      deliveryId: ack.deliveryId,
      batchId: ack.batchId,
      batchDigest: ack.batchDigest,
      cloudMaterialReceipt: receipt,
    }
    expect(f.source.finalize(f.d, command, 3000, () => {}, f.signer).status).toBe('activated')
    expect(f.source.finalize(f.d, command, 3500, () => {}, f.signer).status).toBe('already_activated')
    expect(f.source.read(f.d, command)).toMatchObject({
      status: 'found',
      hostApplyAck: ack,
      cloudMaterialReceipt: receipt,
    })
    expect(f.source.committedCheckpoint(f.d, f.checkpoint('0')).sequence).toBe('1')
  })

  it('reuses a signed publication and rejects stale pages, mismatched data, and references with material dependencies', async () => {
    const f = await fixture(), before = f.database.usage(), signer = vi.fn(f.signer)
    const { publication, result, proof } = f.preparePage([liveReference(f.d)])
    const publish = (data = publication, now = 2000) => {
      f.source.publishRead(data, result, [], now, signer, () => {})
    }
    expect(() => { publish({ ...publication, eventsDigest: '0'.repeat(64) }) }).toThrow('unavailable')
    expect(() => { publish({ ...publication, checkpoint: f.checkpoint('2') }) }).toThrow('unavailable')
    expect(() => { publish(publication, proof.issuedAt - 1) }).toThrow('unavailable')
    expect(() => { publish(publication, proof.expiresAt) }).toThrow('unavailable')
    const dependent = f.preparePage([liveReference(f.d, [{ rightId: randomUUID(), generation: '1', revision: '1' }])])
    expect(() => { f.source.publishRead(dependent.publication, dependent.result, [], 2000, signer, () => {}) })
      .toThrow('unavailable')
    expect(signer).not.toHaveBeenCalled()
    expect(f.database.usage()).toEqual(before)

    publish()
    const key = hostProjectMemorySourceProofDigest(proof)
    const first = f.database.get('published', key), retained = f.database.usage()
    expect(first).toMatchObject({
      requestId: publication.requestId,
      policies: [{ sourcePolicy: 'live_reference_v1', entryReceiptDigest: null, attributionDigest: null }],
    })
    expect(JSON.stringify(first)).not.toContain('sourceLocator')
    publish()
    expect(() => { publish({ ...publication, requestId: randomUUID() }) }).toThrow('idempotency_conflict')
    expect(f.database.get('published', key)).toEqual(first)
    expect(f.database.usage()).toEqual(retained)
  })

  it('does not stage without the original activation cut, matching publication, and current page', async () => {
    const f = await fixture(), initial = f.database.usage()
    const { command } = f.preparePage()
    const original = f.acknowledge()
    expect(() => f.source.stage(f.d, command, original, 2000, f.signer, () => {})).toThrow('unavailable')
    expect(f.database.usage()).toEqual(initial)

    const ready = await fixture()
    ready.capture()
    const acknowledged = ready.acknowledge(), pending = ready.preparePage([liveReference(ready.d)])
    const stage = (c = pending.command, now = 2000) => ready.source.stage(ready.d, c, acknowledged, now, ready.signer, () => {})
    expect(() => stage()).toThrow('unavailable')
    ready.source.publishRead(pending.publication, pending.result, [], 2000, ready.signer, () => {})
    const retained = ready.database.usage()
    expect(() => stage(pending.command, pending.proof.expiresAt)).toThrow('unavailable')
    expect(() => stage({ ...pending.command, expectedCheckpoint: ready.checkpoint('2') })).toThrow('unavailable')
    expect(() => stage({ ...pending.command, events: [liveReference(ready.d)] })).toThrow('unavailable')
    expect(ready.database.usage()).toEqual(retained)
    expect(stage().checkpoint).toEqual(ready.checkpoint('1'))
  })

  it('refuses corrupted publication metadata in SQLite before staging and retains the original on recovery', async () => {
    const f = await fixture()
    f.capture()
    const original = f.acknowledge(), { command, proof } = f.page([liveReference(f.d)])
    const key = command.sourceProofDigest, saved = f.database.get('published', key)
    if (!saved || typeof saved !== 'object' || !('policies' in saved) || !Array.isArray(saved.policies))
      throw new Error('fixture publication missing')
    const policy: unknown = saved.policies[0]
    if (!policy || typeof policy !== 'object') throw new Error('fixture policy missing')
    const retain = (value: object) => {
      f.database.put('published', key, value, {
        rows: 1, bytes: projectMemoryRecordBytes('published', key, value), expiresAt: proof.expiresAt, release: true,
      }, () => {})
    }
    const stage = () => f.source.stage(f.d, command, original, 2000, f.signer, () => {})
    for (const value of [
      { ...saved, eof: 'true' },
      { ...saved, policies: [{ ...policy, sourceRevision: '0' }] },
      { ...saved, policies: [{ ...policy, sourcePolicy: 'unknown' }] },
      { ...saved, policies: [{ ...policy, entryReceiptDigest: 'a'.repeat(64) }] },
      { ...saved, policies: [{ ...policy, sourcePolicy: 'owner_native_operation_fact_v1' }] },
      { ...saved, policies: [policy, policy] },
      { ...saved, signature: Buffer.alloc(64, 42).toString('base64url') },
    ]) {
      retain(value)
      const before = f.database.usage()
      expect(stage).toThrow('unavailable')
      expect(f.database.get('published', key)).toEqual(value)
      expect(f.database.usage()).toEqual(before)
    }
    retain(saved)
    expect(stage().checkpoint).toEqual(f.checkpoint('1'))
    expect(f.database.get('published', key)).toBeNull()
  })

  it.each(['delivery_committed', 'reconciliation_only'] as const)(
    'accepts only the matching reference disposition for %s and advances only a committed delta',
    async (stage) => {
      const f = await fixture()
      f.capture()
      const original = f.acknowledge(), reference = liveReference(f.d)
      const { command } = f.page([reference])
      const ack = f.source.stage(f.d, command, original, 2000, f.signer, () => {})
      const disposition = {
        sourceEventId: reference.sourceEventId, sourceRevision: reference.sourceRevision,
        rightId: null, rightGeneration: null, reason: null,
      }
      const finalize = (cloudMaterialReceipt: HostProjectMemoryReceipt) =>
        f.source.finalize(f.d, { ...command, cloudMaterialReceipt }, 3000, () => {}, f.signer)
      const prior = f.database.usage()
      const invalid = stage === 'delivery_committed'
        ? { ...disposition, state: 'retained', rightId: randomUUID(), rightGeneration: '1' }
        : { ...disposition, state: 'reference_only' }
      expect(() => finalize(f.receiptFor(ack, [invalid], stage))).toThrow('unavailable')
      expect(() => finalize(f.receiptFor(ack, [{ ...disposition, state: 'rejected', sourceEventId: randomUUID() }], stage)))
        .toThrow('unavailable')
      const state = stage === 'delivery_committed' ? 'reference_only' : 'rejected'
      const accepted = { ...disposition, state }
      for (const incomplete of [[], [accepted, accepted]]) {
        const receipt = f.receiptFor(ack, incomplete, stage)
        expect(() => finalize(receipt)).toThrow('unavailable')
      }
      expect(f.database.usage()).toEqual(prior)
      expect(f.source.committedCheckpoint(f.d, f.checkpoint('0')).sequence).toBe('0')
      const receipt = f.receiptFor(ack, [accepted], stage)
      expect(finalize(receipt).status).toBe(stage === 'delivery_committed' ? 'activated' : 'reconciliation_only')
      expect(finalize(receipt).status).toBe(stage === 'delivery_committed' ? 'already_activated' : 'reconciliation_only')
      expect(f.source.read(f.d, command)).toMatchObject({ status: 'found', cloudMaterialReceipt: receipt })
      expect(f.source.committedCheckpoint(f.d, f.checkpoint('0')).sequence).toBe(stage === 'delivery_committed' ? '1' : '0')
    },
  )

  it('refuses a staged delivery whose separately signed manifest no longer matches its stored digest', async () => {
    const f = await fixture()
    f.capture()
    const original = f.acknowledge(), { command } = f.page([liveReference(f.d)])
    f.source.stage(f.d, command, original, 2000, f.signer, () => {})
    const key = createHash('sha256').update('dsh.project-operation-memory-native-delivery/v1\0' + JSON.stringify([
      f.d.authorityEnvironmentId, f.d.ownerUserId, command.deliveryId,
    ])).digest('hex')
    const delivery = f.database.get('delivery', key)
    if (!delivery || typeof delivery !== 'object') throw new Error('fixture delivery missing')
    const altered = { ...delivery, eventsDigest: '0'.repeat(64) }
    f.database.put('delivery', key, altered, {
      rows: 1, bytes: projectMemoryRecordBytes('delivery', key, altered), release: true,
    }, () => {})
    const before = f.database.usage()
    expect(() => f.source.read(f.d, command)).toThrow('unavailable')
    expect(f.database.get('delivery', key)).toEqual(altered)
    expect(f.database.usage()).toEqual(before)
  })

  it('rejects a caller-selected native Event before publication without the actual qualification pin', async () => {
    const f = await fixture()
    f.capture()
    f.acknowledge()
    const before = f.database.usage()
    const event = nativeEvent(f.d, randomUUID(), 'original-invocation')
    expect(() => f.page([event])).toThrow()
    expect(f.database.usage()).toEqual(before)
    expect(f.source.committedCheckpoint(f.d, f.checkpoint('0')).sequence).toBe('0')
  })

  it('publishes only the exact qualified entry and accepts its signed retained disposition', async () => {
    const f = await fixture(), cut = f.capture(), original = f.acknowledge()
    const codec = (JSON.parse(readFileSync(new URL(
      '../../control-protocol/tests/fixtures/project-operation-runtime-entry-v1.json', import.meta.url,
    ), 'utf8')) as {
      values: {
        binding: Record<string, unknown>
        receipt: Omit<Parameters<typeof f.runtime.commitOriginalInvocationEntry>[0], 'binding' | 'manifestInputs'>
        sourceEventMapping: Record<string, unknown>
        observation: Record<string, unknown>
        attribution: Record<string, unknown>
      }
    }).values
    const d = parseHostProjectMemoryDirective({ ...f.d, operation: 'delta_page' })
    const binding = parseRuntimeEntryBinding({
      ...codec.binding, authorityEnvironmentId: d.authorityEnvironmentId, ownerUserId: d.ownerUserId,
      hostProfileId: d.scope.sourceRef.hostProfileId, botId: d.scope.sourceRef.botRootId,
      grantIssuedAt: 900, grantExpiresAt: 4000,
    })
    const digest = 'a'.repeat(64)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    let written: RuntimeEntryWitness
    try {
      written = f.runtime.commitOriginalInvocationEntry({
        ...codec.receipt, binding,
        manifestInputs: {
          originalAuthorityDigest: digest, accountAuthorityDigest: digest,
          sessionAuthorityDigest: digest, compositionAuthorityDigest: digest, registryGeneration: '1',
        },
      }, () => true)
    } finally {
      clock.mockRestore()
    }
    const { receipt, readbackDigest } = written
    const event = nativeEvent(d, receipt.entryId, binding.invocationId)
    const sourceEventMapping = {
      ...codec.sourceEventMapping, journalId: 'dsh-project-operation:' + f.anchor.journalEpoch,
      journalEpoch: f.anchor.journalEpoch, providerId: d.scope.sourceRef.providerId,
      providerVersion: d.scope.sourceRef.providerVersion, sourceEventId: event.sourceEventId,
      sourceSequence: event.sourceSequence, payloadDigest: event.payloadDigest, entryId: receipt.entryId,
      entryReceiptDigest: runtimeEntryReceiptDigest(receipt), manifestDigest: receipt.manifestDigest,
    }
    const account = {
      authorityEnvironmentId: d.authorityEnvironmentId, accountIssuer: d.accountIssuer,
      accountSubject: d.accountSubject, accountBindingId: d.accountBindingId,
      accountBindingVersion: d.accountBindingVersion, hostProfileId: binding.hostProfileId, botId: binding.botId,
    }
    const signObservation = (value: ReturnType<typeof parseRuntimeEntryObservation>) => ({
      ...value, signature: f.signer(Buffer.from(encodeRuntimeEntryObservation(value))),
    })
    const originalObservation = signObservation(parseRuntimeEntryObservation({
      ...codec.observation, ...account, issuer: d.accountIssuer, keyId: f.base.installationId,
      peer: d.peer, issuedAt: 1100, expiresAt: 1500, receipt, sourceEventMapping,
      readbackDigest,
    }))
    const observation = signObservation(parseRuntimeEntryObservation({
      ...originalObservation, requestId: randomUUID(), issuedAt: 1700, expiresAt: 4000,
    }))
    const originalClaim = parseRuntimeEntryAttribution({
      ...codec.attribution, ...account, issuer: d.issuer, keyId: 'dsh-assertion-memory-test',
      installationId: f.base.installationId, publicKey: f.base.publicKey, requestId: originalObservation.requestId,
      issuedAt: 1200, expiresAt: 4000, observationDigest: runtimeEntryObservationDigest(originalObservation),
      binding, projectId: d.scope.projectId, entryId: receipt.entryId,
      entryReceiptDigest: sourceEventMapping.entryReceiptDigest, manifestDigest: receipt.manifestDigest,
      sourceEventId: event.sourceEventId, sourceRevision: event.sourceRevision, payloadDigest: event.payloadDigest,
    })
    const signature = sign(null, Buffer.from(encodeRuntimeEntryAttribution(originalClaim)), f.cloud.privateKey)
    const witness = {
      observation,
      originalPair: {
        observation: originalObservation,
        attribution: { ...originalClaim, signature: signature.toString('base64url') },
      },
      assertCurrent: () => {},
    }

    const beforeQualification = f.database.usage()
    const unmappedWitness = {
      ...witness,
      observation: signObservation(parseRuntimeEntryObservation({ ...observation, sourceEventMapping: null })),
    }
    expect(() => f.source.qualifyRuntimeEntry(unmappedWitness, event, d, cut, [f.policy], 2000))
      .toThrow('unavailable')
    expect(() => f.source.qualifyRuntimeEntry(witness, event, d, cut, [f.policy], observation.expiresAt))
      .toThrow('unavailable')

    const unavailableSigningKey = parseHostProjectMemoryEnvironment({
      ...f.policy,
      keyring: {
        ...f.policy.keyring,
        keys: f.policy.keyring.keys.map(key => ({ ...key, validFrom: originalClaim.issuedAt + 1 })),
      },
    })
    expect(() => f.source.qualifyRuntimeEntry(witness, event, d, cut, [unavailableSigningKey], 2000))
      .toThrow('unavailable')
    const differentEpoch = parseNativeActivationCut({
      ...cut, journalEpoch: String(BigInt(cut.journalEpoch) + 1n),
    })
    expect(() => f.source.qualifyRuntimeEntry(witness, event, d, differentEpoch, [f.policy], 2000))
      .toThrow('unavailable')

    const historicalRead = parseHostProjectMemoryDirective({ ...d, operation: 'history_page' })
    expect(event.occurredAt).toBeGreaterThan(historicalRead.scope.historyTo)
    expect(() => f.source.qualifyRuntimeEntry(witness, event, historicalRead, cut, [f.policy], 2000))
      .toThrow('unavailable')
    const cutAtOriginalEntry = { ...cut, effectHead: receipt.entryEffectSeq }
    expect(() => f.source.qualifyRuntimeEntry(witness, event, d, cutAtOriginalEntry, [f.policy], 2000))
      .toThrow('unavailable')
    expect(f.database.usage()).toEqual(beforeQualification)

    const pin = f.source.qualifyRuntimeEntry(witness, event, d, cut, [f.policy], 2000)
    const { command, publication, result } = f.preparePage([event], hostProjectMemoryDirectiveDigest(d))
    const publish = (pins: readonly (typeof pin)[]) => {
      f.source.publishRead(publication, result, pins, 2000, f.signer, () => {})
    }
    const before = f.database.usage()
    expect(() => {
      publish([{ ...pin, sourceEventId: 'dsh-runtime-entry:' + randomUUID() }, { ...pin, sourceRevision: '2' }])
    }).toThrow('unavailable')
    expect(() => { publish([{ ...pin }]) }).toThrow('unavailable')
    expect(() => { publish([pin, pin]) }).toThrow('unavailable')
    expect(f.database.usage()).toEqual(before)
    publish([pin])
    const ack = f.source.stage(d, command, original, 2000, f.signer, () => {})
    const disposition = {
      sourceEventId: event.sourceEventId, sourceRevision: event.sourceRevision,
      state: 'retained', rightId: randomUUID(), rightGeneration: '1', reason: null,
    }
    const finalize = (cloudMaterialReceipt: HostProjectMemoryReceipt) =>
      f.source.finalize(d, { ...command, cloudMaterialReceipt }, 3000, () => {}, f.signer)
    expect(() => finalize(f.receiptFor(ack, [{ ...disposition, state: 'reference_only', rightId: null, rightGeneration: null }])))
      .toThrow('unavailable')
    expect(finalize(f.receiptFor(ack, [disposition])).status).toBe('activated')
    expect(f.source.committedCheckpoint(d, f.checkpoint('0')).sequence).toBe('1')
  })
})
