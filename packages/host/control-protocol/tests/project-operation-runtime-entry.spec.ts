/** REQ-20261031-0006 / Task26692: paired grammar/preimage vectors, never writer/Right authority. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto'
import { test } from 'vitest'
import * as c from '../src/project-operation-runtime-entry.js'
const fixture = JSON.parse(
  readFileSync(
    new URL('./fixtures/project-operation-runtime-entry-v1.json', import.meta.url),
    'utf8',
  ),
) as {
  values: {
    binding: c.RuntimeEntryBinding
    receipt: c.RuntimeEntryReceipt
    manifest: c.RuntimeEntryManifest
    observation: c.RuntimeEntryObservation
    attribution: c.RuntimeEntryAttribution
  }
  expected: Record<'binding' | 'receipt' | 'manifest' | 'observation' | 'attribution' | 'sourceEventMapping', string>
}
const parsers = {
  binding: c.parseRuntimeEntryBinding,
  receipt: c.parseRuntimeEntryReceipt,
  manifest: c.parseRuntimeEntryManifest,
  observation: c.parseRuntimeEntryObservation,
  attribution: c.parseRuntimeEntryAttribution,
}
const encoders = {
  binding: c.encodeRuntimeEntryBinding,
  receipt: c.encodeRuntimeEntryReceipt,
  manifest: c.encodeRuntimeEntryManifest,
  observation: c.encodeRuntimeEntryObservation,
  attribution: c.encodeRuntimeEntryAttribution,
}
for (const key of Object.keys(parsers) as (keyof typeof parsers)[])
  test('fixed canonical tuple/domain ' + key, () => {
    const value = fixture.values[key]
    assert.equal(encoders[key](value), fixture.expected[key])
    assert(Object.isFrozen(parsers[key](value)))
    const reordered = Object.fromEntries(Object.entries(value).reverse())
    assert.equal(encoders[key](reordered), fixture.expected[key])
    assert.throws(() => parsers[key]({ ...value, verified: true }))
    assert.throws(() => parsers[key]({ ...value, extra: undefined }))
    let reads = 0
    const getter = { ...value }
    const firstKey = Object.keys(value)[0]
    assert(firstKey !== undefined)
    Object.defineProperty(getter, firstKey, {
      enumerable: true,
      get() {
        reads++
        return 1
      },
    })
    assert.throws(() => parsers[key](getter))
    assert.equal(reads, 0)
  })
test('exact signature preimages bind purpose, original identities and receipt but exclude only their own signature', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  for (const [key, encoder] of [
    ['observation', c.encodeRuntimeEntryObservation],
    ['attribution', c.encodeRuntimeEntryAttribution],
  ] as const) {
    const original = fixture.values[key],
      signature = sign(null, Buffer.from(encoder(original)), privateKey).toString('base64url')
    assert.equal(encoder({ ...original, signature }), encoder(original))
    assert(
      verify(
        null,
        Buffer.from(encoder({ ...original, signature })),
        publicKey,
        Buffer.from(signature, 'base64url'),
      ),
    )
    assert(
      !verify(
        null,
        Buffer.from(
          encoder({ ...original, accountBindingVersion: original.accountBindingVersion + 1 }),
        ),
        publicKey,
        Buffer.from(signature, 'base64url'),
      ),
    )
  }
  assert.throws(() => c.parseRuntimeEntryObservation(fixture.values.attribution))
  assert.throws(() => c.parseRuntimeEntryAttribution(fixture.values.observation))
  assert.throws(() =>
    c.parseRuntimeEntryObservation({
      ...fixture.values.observation,
      purpose: 'project_operation_origin_observation',
    }),
  )
})
test('scope/time/version/key bounds cannot be widened or truncated', () => {
  const b = fixture.values.binding,
    o = fixture.values.observation,
    r = fixture.values.receipt
  for (const value of [
    { ...b, bindingGeneration: '01' },
    { ...b, bindingGeneration: '9223372036854775808' },
    { ...b, rootTraceId: '0'.repeat(32) },
    { ...b, namespaceId: 'other' },
    { ...b, sessionId: 'different' },
    { ...b, originalExecutorRef: { ...b.originalExecutorRef, invocationId: 'different' } },
  ])
    assert.throws(() => c.parseRuntimeEntryBinding(value))
  assert.throws(() => c.parseRuntimeEntryReceipt({ ...r, entryEffectAt: b.grantExpiresAt }))
  for (const value of [
    { ...o, expiresAt: o.issuedAt + 15001 },
    { ...o, issuedAt: r.entryEffectAt - 1, expiresAt: r.entryEffectAt + 100 },
    { ...o, peer: { ...o.peer, hostEpoch: '0' } },
    { ...o, peer: { ...o.peer, publicKey: 'A'.repeat(42) + 'B' } },
    { ...o, nonce: 'a'.repeat(64) },
  ])
    assert.throws(() => c.parseRuntimeEntryObservation(value))
  assert.throws(() =>
    c.parseRuntimeEntryAttribution({ ...fixture.values.attribution, sourceEventId: 'forged' }),
  )
})
test('wire scalars reject path identifiers, noncanonical base64url and coerced numbers or booleans', () => {
  const { binding, manifest, observation, receipt } = fixture.values
  for (const ownerUserId of ['.', '..', 'folder/item', 'folder\\item']) {
    assert.throws(() => c.parseRuntimeEntryBinding({ ...binding, ownerUserId }))
  }
  assert.throws(() => c.parseRuntimeEntryBinding({
    ...binding,
    originalExecutorRef: { ...binding.originalExecutorRef, workspace: 1 },
  }))
  for (const nonce of [0, observation.nonce + '=']) {
    assert.throws(() => c.parseRuntimeEntryObservation({ ...observation, nonce }))
  }
  for (const entryEffectAt of [-1, receipt.entryEffectAt + 0.5, String(receipt.entryEffectAt)]) {
    assert.throws(() => c.parseRuntimeEntryReceipt({ ...receipt, entryEffectAt }))
  }
  for (const accountBindingVersion of [0, 1.5, Number.MAX_SAFE_INTEGER + 1, '1']) {
    assert.throws(() => c.parseRuntimeEntryObservation({ ...observation, accountBindingVersion }))
  }
  for (const value of [1, 'true', null]) {
    const decisions = manifest.decisions.map((decision, i) => i === 0 ? { ...decision, value } : decision)
    assert.throws(() => c.parseRuntimeEntryManifest({ ...manifest, decisions }))
  }
})
test('manifest has complete field grammar, unique sources/decisions and no dangling or accessor edges', () => {
  const m = fixture.values.manifest
  for (const value of [
    { ...m, sources: [...m.sources, ...m.sources] },
    { ...m, decisions: [...m.decisions, m.decisions[0]] },
    { ...m, fieldDerivations: m.fieldDerivations.slice(1) },
    {
      ...m,
      fieldDerivations: m.fieldDerivations.map((f: Record<string, unknown>) => ({
        ...f,
        sourceIds: ['unknown'],
      })),
    },
    { ...m, sources: Array(65).fill(m.sources[0]) },
  ])
    assert.throws(() => c.parseRuntimeEntryManifest(value))
  const sources = [...m.sources]
  Object.defineProperty(sources, 'hidden', { value: true })
  assert.throws(() => c.parseRuntimeEntryManifest({ ...m, sources }))

  let reads = 0
  const accessorSources = [...m.sources]
  Object.defineProperty(accessorSources, '0', {
    get() {
      reads++
      return m.sources[0]
    },
  })
  assert.throws(() => c.parseRuntimeEntryManifest({ ...m, sources: accessorSources }))
  assert.equal(reads, 0)

  const missingSlot = new Array<c.RuntimeEntryManifest['sources'][number]>(1)
  Object.defineProperty(missingSlot, 'extra', { value: m.sources[0] })
  assert.throws(() => c.parseRuntimeEntryManifest({ ...m, sources: missingSlot }))
})
test('manifest accepts exactly 16 KiB of canonical JSON and rejects one byte more', () => {
  const m = fixture.values.manifest
  const source = m.sources[0]
  assert(source)
  const extras = Array.from({ length: 48 }, (_, index) => ({ ...source, id: `unused-${index}` }))
  const byteLength = (value: object) => Buffer.byteLength(JSON.stringify(value))
  const maxBytes = 16 * 1024
  const padding = maxBytes - byteLength({ ...m, sources: [...m.sources, ...extras] })
  const perSource = Math.floor(padding / extras.length)
  const remainder = padding % extras.length
  const atLimit = {
    ...m,
    sources: [...m.sources, ...extras.map((extra, index) => ({
      ...extra,
      id: extra.id + 'x'.repeat(perSource + (index < remainder ? 1 : 0)),
    }))],
  }
  assert.equal(byteLength(atLimit), maxBytes)
  assert.deepEqual(c.parseRuntimeEntryManifest(atLimit), atLimit)

  const overLimit = {
    ...atLimit,
    sources: atLimit.sources.map((item, index) => index === atLimit.sources.length - 1 ? { ...item, id: item.id + 'x' } : item),
  }
  assert.equal(byteLength(overLimit), maxBytes + 1)
  assert.throws(() => c.parseRuntimeEntryManifest(overLimit))
})
test('effect and independent readback digests are noncircular and bind actual receipt/manifest coordinates', () => {
  const r = fixture.values.receipt,
    m = fixture.values.manifest
  assert.equal(c.runtimeEntryEffectDigest(r), r.entryEffectDigest)
  assert.equal(c.runtimeEntryManifestDigest(m), r.manifestDigest)
  assert.equal(c.runtimeEntryReadbackDigest(r, m), fixture.values.observation.readbackDigest)
  assert.equal(
    c.runtimeEntryEffectDigest({ ...r, manifestDigest: '0'.repeat(64) }),
    r.entryEffectDigest,
  )
  assert.notEqual(c.runtimeEntryEffectDigest({ ...r, entryEffectSeq: '2' }), r.entryEffectDigest)
  assert.throws(() => c.runtimeEntryReadbackDigest(r, { ...m, registryGeneration: '2' }))
  assert.throws(() => c.runtimeEntryReadbackDigest({ ...r, journalEpoch: '2' }, m))
  assert.equal(
    createHash('sha256').update(c.encodeRuntimeEntryReceipt(r)).digest('hex'),
    c.runtimeEntryReceiptDigest(r),
  )
})

test('signed digests preserve the observation and attribution signatures from the wire vectors', () => {
  const { observation, attribution } = fixture.values
  const attributionBytes = 'slark.project-operation-runtime-entry-signed-attribution/v1\0' +
    JSON.stringify([fixture.expected.attribution, attribution.signature])
  const attributionDigest = createHash('sha256').update(attributionBytes).digest('hex')
  assert.equal(c.runtimeEntryObservationDigest(observation), attribution.observationDigest)
  assert.equal(c.runtimeEntryAttributionDigest(attribution), attributionDigest)

  const signature = Buffer.alloc(64, 42).toString('base64url')
  assert.notEqual(c.runtimeEntryObservationDigest({ ...observation, signature }), attribution.observationDigest)
  assert.notEqual(c.runtimeEntryAttributionDigest({ ...attribution, signature }), attributionDigest)
})

test('signed actual source mapping is distinct from private receipt sequence/epoch and cannot be transplanted', () => {
  const o = fixture.values.observation,
    m = o.sourceEventMapping
  assert(m !== null)
  assert.equal(c.encodeRuntimeEntrySourceEventMapping(m), fixture.expected.sourceEventMapping)
  assert.equal(
    c.runtimeEntrySourceEventMappingDigest(m),
    createHash('sha256').update(fixture.expected.sourceEventMapping).digest('hex'),
  )
  assert.equal(m.sourceSequence, '341')
  assert.equal(o.receipt.journalCommitSequence, '1')
  assert.equal(o.receipt.journalEpoch, '1')
  assert.equal(
    c.parseRuntimeEntryObservation({ ...o, sourceEventMapping: null }).sourceEventMapping,
    null,
    'receipt-only observation confers no attribution capability',
  )
  const mappingTuple = fixture.expected.sourceEventMapping.split('\0')[1]
  assert(mappingTuple)
  assert(fixture.expected.observation.includes(mappingTuple))
  assert.equal(
    c.encodeRuntimeEntryObservation({ ...o, sourceEventMapping: null }),
    fixture.expected.observation.replace(mappingTuple, 'null'),
  )
  for (const sourceEventMapping of [
    { ...m, entryId: fixture.values.binding.admissionId },
    { ...m, entryReceiptDigest: '0'.repeat(64) },
    { ...m, manifestDigest: '0'.repeat(64) },
    { ...m, journalEpoch: o.receipt.journalEpoch },
  ])
    assert.throws(() => c.parseRuntimeEntryObservation({ ...o, sourceEventMapping }))
  const key = generateKeyPairSync('ed25519'),
    signature = sign(null, Buffer.from(c.encodeRuntimeEntryObservation(o)), key.privateKey)
  assert(
    !verify(
      null,
      Buffer.from(
        c.encodeRuntimeEntryObservation({
          ...o,
          sourceEventMapping: { ...m, sourceSequence: '342' },
        }),
      ),
      key.publicKey,
      signature,
    ),
  )
  assert(
    !verify(
      null,
      Buffer.from(
        c.encodeRuntimeEntryObservation({
          ...o,
          sourceEventMapping: { ...m, journalEpoch: '10000000-0000-4000-8000-000000000021' },
        }),
      ),
      key.publicKey,
      signature,
    ),
  )
})

test('UTF8 validation rejects lone surrogates without depending on ESNext String APIs', () => {
  assert.throws(() =>
    c.parseRuntimeEntryObservation({ ...fixture.values.observation, issuer: 'bad\uD800' }),
  )
  assert.throws(() =>
    c.parseRuntimeEntryAttribution({ ...fixture.values.attribution, issuer: 'bad\uDC00' }),
  )
  assert.equal(
    c.parseRuntimeEntryObservation({ ...fixture.values.observation, issuer: '合法😀' }).issuer,
    '合法😀',
  )
})
