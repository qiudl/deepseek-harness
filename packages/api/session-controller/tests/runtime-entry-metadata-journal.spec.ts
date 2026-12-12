/** Main-directed signed-proof persistence only; controlled vectors are not a current Source permission. */
import { mkdtempSync, chmodSync, copyFileSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { runtimeEntryReceiptDigest, parseRuntimeEntryBinding, parseRuntimeEntryObservation, parseRuntimeEntryAttribution, runtimeEntryObservationDigest, parseRuntimeEntryMetadataAuthorization, type RuntimeEntryObservation, type RuntimeEntryAttribution } from '@deepseek-ai/dsh-host-control-protocol'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { RuntimeEntryJournal, readRuntimeEntryMetadataAuthorization, readRuntimeEntryWitness, readRuntimeEntryWitnessByAttempt, readRuntimeEntryFrontier, readRuntimeEntryEffect, readRuntimeEntryPublicationPair, type RuntimeEntryDriverWrite } from '../src/runtime-entry-journal.ts'
const fixture = { value: parseRuntimeEntryMetadataAuthorization((JSON.parse(readFileSync(new URL(
  '../../../host/control-protocol/tests/fixtures/runtime-entry-metadata-authorization-v1.json', import.meta.url), 'utf8')) as {
  value: unknown }).value) }

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'req0006-native-proof-')); chmodSync(root, 0o700)
  const path = join(root, 'runtime-entry.sqlite'), journal = new RuntimeEntryJournal(path)
  onTestFinished(() => { journal.close(); rmSync(root, { recursive: true, force: true }) })
  return { root, path, journal }
}
function snapshot(root: string) {
  return Object.fromEntries(readdirSync(root).sort().map(name => [name, createHash('sha256').update(readFileSync(join(root, name))).digest('hex')]))
}
function driverWrite(binding: RuntimeEntryDriverWrite['binding']): RuntimeEntryDriverWrite {
  const sha = '1'.repeat(64)
  return { binding, implementationDigest: sha, compositionDigest: sha,
    queueOccurrenceId: randomUUID(), queueGeneration: '1', driverReservationId: randomUUID(), workerLifetimeId: randomUUID(),
    sessionInstanceGeneration: '1', sessionBirthReceiptDigest: sha,
    manifestInputs: { originalAuthorityDigest: sha, accountAuthorityDigest: sha, sessionAuthorityDigest: sha,
      compositionAuthorityDigest: sha, registryGeneration: '1' } }
}
it('persists exact original signed bytes once and reads them independently after close/restart without renewing grant time', () => {
  const h = harness(), original = h.journal.retainMetadataAuthorization(fixture.value, () => true)
  expect(readRuntimeEntryMetadataAuthorization(h.path, original.metadata.binding.consumerCommandId)).toEqual(original)
  expect(h.journal.retainMetadataAuthorization(fixture.value, () => true)).toEqual(original)
  expect(h.journal.count()).toBe(0)
  h.journal.close()
  const reopened = new RuntimeEntryJournal(h.path)
  try {
    expect(reopened.retainMetadataAuthorization(fixture.value, () => true)).toEqual(original)
    expect(readRuntimeEntryMetadataAuthorization(h.path, randomUUID())).toBeUndefined()
    expect(() => reopened.retainMetadataAuthorization({ ...original, requestId: randomUUID() }, () => true)).toThrow('metadata_conflict')
    expect(readRuntimeEntryMetadataAuthorization(h.path, original.metadata.binding.consumerCommandId)).toEqual(original)
  } finally { reopened.close() }
})
it.each([1, 2])('rolls back all proof/counter writes when the actual owned fence is lost at check %s', (at) => {
  const h = harness(); let checks = 0
  expect(() => h.journal.retainMetadataAuthorization(fixture.value, () => ++checks !== at)).toThrow('fence_lost')
  const db = new DatabaseSync(h.path, { readOnly: true })
  try {
    expect(db.prepare('SELECT * FROM runtime_entry_metadata_budget').get()).toMatchObject({ rows: 0, bytes: 0 })
    expect(db.prepare('SELECT count(*) AS count FROM runtime_entry_metadata_authorizations').get()?.count).toBe(0)
  } finally { db.close() }
})
it.each(['digest', 'command'] as const)('rejects a persisted proof with a mismatched %s on independent readback', (field) => {
  const h = harness()
  h.journal.close()
  const proof = fixture.value, json = JSON.stringify(proof)
  const id = field === 'command' ? randomUUID() : proof.metadata.binding.consumerCommandId
  const digest = field === 'digest' ? '0'.repeat(64) : createHash('sha256').update(json).digest('hex')
  const db = new DatabaseSync(h.path)
  try { db.prepare('INSERT INTO runtime_entry_metadata_authorizations VALUES (?,?,?)').run(id, json, digest) }
  finally { db.close() }
  const before = snapshot(h.root)
  expect(() => readRuntimeEntryMetadataAuthorization(h.path, id)).toThrow('runtime_entry_corrupt')
  expect(snapshot(h.root)).toEqual(before)
})
it('retains old original-ID recovery before bounded new admission and rejects SQL replacement/deletion', () => {
  const h = harness(), original = h.journal.retainMetadataAuthorization(fixture.value, () => true), db = new DatabaseSync(h.path)
  try {
    expect(() => db.prepare('UPDATE runtime_entry_metadata_authorizations SET authorization_json=?').run('{}')).toThrow('immutable')
    expect(() =>{  db.exec('DELETE FROM runtime_entry_metadata_authorizations') }).toThrow('immutable')
    expect(() =>{  db.exec('DELETE FROM runtime_entry_metadata_budget') }).toThrow('immutable')
    db.exec('UPDATE runtime_entry_metadata_budget SET rows=262144,bytes=2147483648 WHERE singleton=1')
    expect(h.journal.canRetainMetadataAuthorization(original.metadata.binding.consumerCommandId)).toBe(true)
    expect(h.journal.canRetainMetadataAuthorization(randomUUID())).toBe(false)
    expect(h.journal.retainMetadataAuthorization(fixture.value, () => true)).toEqual(original)
  } finally { db.close() }
})
it('rejects a new proof at the byte limit without changing the existing reservation budget', () => {
  const h = harness(), db = new DatabaseSync(h.path)
  try { db.exec('UPDATE runtime_entry_metadata_budget SET bytes=2147483648 WHERE singleton=1') }
  finally { db.close() }
  const before = snapshot(h.root)
  expect(h.journal.canRetainMetadataAuthorization(fixture.value.metadata.binding.consumerCommandId)).toBe(false)
  expect(() => h.journal.retainMetadataAuthorization(fixture.value, () => true)).toThrow('metadata_capacity')
  expect(h.journal.metadataAuthorization(fixture.value.metadata.binding.consumerCommandId)).toBeUndefined()
  expect(snapshot(h.root)).toEqual(before)
})
it('keeps a known legacy v1 file and complete directory unchanged while denying a new writer/proof qualification', () => {
  const h = harness(); h.journal.close()
  const db = new DatabaseSync(h.path)
  try {
    db.exec('DROP TRIGGER runtime_entry_publication_pairs_no_update; DROP TRIGGER runtime_entry_publication_pairs_no_delete; DROP TABLE runtime_entry_publication_pairs; DROP TRIGGER runtime_entry_metadata_no_update; DROP TRIGGER runtime_entry_metadata_no_delete; DROP TRIGGER runtime_entry_metadata_budget_no_delete; DROP TABLE runtime_entry_metadata_authorizations; DROP TABLE runtime_entry_metadata_budget; PRAGMA user_version=1')
  } finally { db.close() }
  const before = snapshot(h.root)
  expect(readRuntimeEntryMetadataAuthorization(h.path, randomUUID())).toBeUndefined()
  expect(readRuntimeEntryWitness(h.path, randomUUID())).toBeUndefined()
  expect(() => new RuntimeEntryJournal(h.path)).toThrow('wrong_purpose')
  expect(snapshot(h.root)).toEqual(before)
})
it('refuses unknown schema/version before any sidecar or file mutation', () => {
  const h = harness(); h.journal.close()
  const db = new DatabaseSync(h.path)
  try { db.exec('PRAGMA user_version=99') } finally { db.close() }
  const before = snapshot(h.root)
  expect(() => new RuntimeEntryJournal(h.path)).toThrow('wrong_purpose')
  expect(() => readRuntimeEntryMetadataAuthorization(h.path, randomUUID())).toThrow('wrong_purpose')
  expect(snapshot(h.root)).toEqual(before)
})

it('reads actual v2 zero and committed effect frontiers without deriving a source sequence or renewing authority', () => {
  const h = harness(), empty = readRuntimeEntryFrontier(h.path)
  expect(empty.journalEpoch).toBe('1'); expect(empty.effectHead).toBe('0')
  expect(empty.journalId).toMatch(/^[0-9a-f-]{36}$/u)
  const binding = parseRuntimeEntryBinding({ ...fixture.value.metadata.binding,
    grantIssuedAt: Date.now() - 1000, grantExpiresAt: Date.now() + 60000 })
  const original = h.journal.commitOriginalInvocationEntry(driverWrite(binding), () => true)
  const before = snapshot(h.root), frontier = readRuntimeEntryFrontier(h.path)
  expect(frontier).toEqual({ ...empty, effectHead: '1' })
  expect(readRuntimeEntryWitnessByAttempt(h.path, binding.consumerAttemptId, binding.consumerCommandId)).toEqual(original)
  expect(() => readRuntimeEntryWitnessByAttempt(h.path, binding.consumerAttemptId, randomUUID()))
    .toThrow('runtime_entry_original_mismatch')
  const expected = { entryId: original.receipt.entryId, entryReceiptDigest: runtimeEntryReceiptDigest(original.receipt),
    manifestDigest: original.receipt.manifestDigest }
  expect(readRuntimeEntryEffect(h.path, expected)).toEqual({ ...expected, journalId: empty.journalId,
    journalEpoch: '1', entryEffectSeq: '1' })
  expect(() => readRuntimeEntryEffect(h.path, { ...expected, entryReceiptDigest: '2'.repeat(64) })).toThrow('effect_mismatch')
  expect(readRuntimeEntryEffect(h.path, { ...expected, entryId: randomUUID() })).toBeUndefined()
  expect(snapshot(h.root)).toEqual(before)
})
it.each([
  { damage: 'invalid epoch', sql: "UPDATE runtime_entry_head SET journal_epoch='broken'", witnessStillReadable: false },
  { damage: 'head ahead of entries', sql: "UPDATE runtime_entry_head SET sequence='2'", witnessStillReadable: true },
  { damage: 'zero head with a committed entry', sql: "UPDATE runtime_entry_head SET sequence='0'", witnessStillReadable: false },
  { damage: 'receipt and row disagree', sql: 'UPDATE runtime_entries SET consumer_attempt_id=entry_id',
    trigger: 'runtime_entries_no_update', witnessStillReadable: false },
])('rejects inconsistent durable effect state ($damage) without repairing it',
  ({ sql, trigger = 'runtime_entry_head_identity', witnessStillReadable }) => {
    const h = harness(), now = Date.now()
    const binding = parseRuntimeEntryBinding({ ...fixture.value.metadata.binding, grantIssuedAt: now - 1000, grantExpiresAt: now + 60000 })
    const { receipt } = h.journal.commitOriginalInvocationEntry(driverWrite(binding), () => true)
    h.journal.close()
    const db = new DatabaseSync(h.path)
    try {
      const definition = db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(trigger)?.sql
      if (typeof definition !== 'string') throw Error('missing journal fixture trigger')
      db.exec(`BEGIN; DROP TRIGGER ${trigger}; ${sql}; ${definition}; COMMIT`)
    } finally { db.close() }
    const before = snapshot(h.root)
    expect(() => readRuntimeEntryFrontier(h.path)).toThrow('runtime_entry_corrupt')
    if (witnessStillReadable)
      expect(readRuntimeEntryWitness(h.path, receipt.entryId)?.receipt).toEqual(receipt)
    else
      expect(() => readRuntimeEntryWitness(h.path, receipt.entryId)).toThrow('runtime_entry_corrupt')
    expect(snapshot(h.root)).toEqual(before)
  },
)
it.each([
  { table: 'runtime_entries', column: 'receipt_json' },
  { table: 'runtime_entries', column: 'inputs_json' },
  { table: 'runtime_entry_manifests', column: 'manifest_json' },
  { table: 'runtime_entries', column: 'entry_id' },
] as const)('rejects a stored BLOB in $column of $table and preserves both entries', ({ table, column }) => {
  const h = harness()
  const now = Date.now()
  const binding = parseRuntimeEntryBinding({ ...fixture.value.metadata.binding,
    grantIssuedAt: now - 1000, grantExpiresAt: now + 60000 })
  const original = h.journal.commitOriginalInvocationEntry(driverWrite(binding), () => true)
  const secondBinding = parseRuntimeEntryBinding({ ...binding, consumerAttemptId: randomUUID() })
  const damaged = h.journal.commitOriginalInvocationEntry(driverWrite(secondBinding), () => true)
  expect(readRuntimeEntryFrontier(h.path).effectHead).toBe('2')
  h.journal.close()

  // The fixture temporarily changes its catalog, which newer SQLite bindings protect by default.
  const fixtureOptions = { enableForeignKeyConstraints: false, defensive: false }
  const db = new DatabaseSync(h.path, fixtureOptions)
  try {
    const readCatalog = () => db.prepare("SELECT name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()
    const catalog = readCatalog()
    const trigger = table + '_no_update'
    const definition = catalog.find(row => row.name === table)?.sql
    const immutability = catalog.find(row => row.name === trigger)?.sql
    if (typeof definition !== 'string' || !definition.endsWith(' STRICT') || typeof immutability !== 'string')
      throw Error('missing STRICT fixture table or trigger')
    const entryId = damaged.receipt.entryId
    const row = db.prepare(`SELECT rowid FROM ${table} WHERE entry_id=?`).get(entryId)
    if (typeof row?.rowid !== 'number') throw Error('missing second fixture row')

    // Create an invalid storage class in the isolated fixture, then restore its complete catalog.
    db.exec('PRAGMA writable_schema=ON')
    db.prepare('UPDATE sqlite_master SET sql=? WHERE name=?').run(definition.replace(/ STRICT$/, ''), table)
    db.exec(`PRAGMA writable_schema=RESET; BEGIN; DROP TRIGGER ${trigger}`)
    expect(db.prepare(`UPDATE ${table} SET ${column}=CAST(${column} AS BLOB) WHERE rowid=?`).run(row.rowid).changes).toBe(1)
    db.exec(immutability)
    db.exec('COMMIT; PRAGMA writable_schema=ON')
    db.prepare('UPDATE sqlite_master SET sql=? WHERE name=?').run(definition, table)
    db.exec('PRAGMA writable_schema=RESET')

    expect(readCatalog()).toEqual(catalog)
    expect(db.prepare(`SELECT typeof(${column}) AS storage_class FROM ${table} WHERE rowid=?`).get(row.rowid)?.storage_class)
      .toBe('blob')
  } finally { db.close() }

  const before = snapshot(h.root)
  if (column !== 'entry_id')
    expect(() => readRuntimeEntryWitness(h.path, damaged.receipt.entryId)).toThrow('runtime_entry_corrupt')
  expect(() => readRuntimeEntryWitnessByAttempt(h.path, secondBinding.consumerAttemptId, secondBinding.consumerCommandId))
    .toThrow('runtime_entry_corrupt')
  expect(() => readRuntimeEntryFrontier(h.path)).toThrow('runtime_entry_corrupt')
  expect(readRuntimeEntryWitness(h.path, original.receipt.entryId)).toEqual(original)
  const reopened = new RuntimeEntryJournal(h.path)
  try {
    expect(() => reopened.byAttempt(secondBinding.consumerAttemptId)).toThrow('runtime_entry_corrupt')
    expect(reopened.byAttempt(binding.consumerAttemptId)).toEqual(original)
    expect(reopened.count()).toBe(2)
  } finally { reopened.close() }
  expect(snapshot(h.root)).toEqual(before)
})

it('does not initialize a preexisting truncated private journal or invent a missing frontier', () => {
  const h = harness(); h.journal.close(); writeFileSync(h.path, '', { mode: 0o600 })
  const before = snapshot(h.root)
  expect(() => new RuntimeEntryJournal(h.path)).toThrow('wrong_purpose')
  expect(() => readRuntimeEntryFrontier(h.path)).toThrow('wrong_purpose')
  expect(() => readRuntimeEntryFrontier(join(h.root, 'missing.sqlite'))).toThrow('missing')
  expect(snapshot(h.root)).toEqual(before)
})

it('recognizes an incomplete earlier draft v2 without silently altering tables or creating files', () => {
  const h = harness(); h.journal.close()
  const db = new DatabaseSync(h.path)
  try { db.exec('DROP TRIGGER runtime_entry_publication_pairs_no_update; DROP TRIGGER runtime_entry_publication_pairs_no_delete; DROP TABLE runtime_entry_publication_pairs') }
  finally { db.close() }
  const before = snapshot(h.root)
  expect(() => new RuntimeEntryJournal(h.path)).toThrow('catalog_changed')
  expect(() => readRuntimeEntryFrontier(h.path)).toThrow('catalog_changed')
  expect(snapshot(h.root)).toEqual(before)
})

function publicationFixture({ reserveBeforeEntry = false } = {}) {
  const h = harness(), now = Date.now()
  const g = { ...fixture.value.metadata.consumerGrantMetadata, grantIssuedAt: now - 1000, grantExpiresAt: now + 60000 }
  const keys = ['namespaceId', 'consumerCommandId', 'commandDigest', 'consumerAttemptId', 'consumerStepGrantId',
    'rootTaskId', 'rootTraceId', 'executionCommandId', 'terminalDeliveryId', 'terminalResultDigest', 'messageId', 'sessionId',
    'expectedEventCount', 'expectedLogDigest', 'hostEpoch', 'grantIssuedAt', 'grantExpiresAt'] as const
  g.consumerGrantDigest = createHash('sha256').update('slark.project-operation-runtime-entry-consumer-grant/v1\0' + JSON.stringify(keys.map(k => g[k]))).digest('hex')
  const binding = parseRuntimeEntryBinding({ ...fixture.value.metadata.binding, grantIssuedAt: g.grantIssuedAt,
    grantExpiresAt: g.grantExpiresAt, consumerGrantDigest: g.consumerGrantDigest })
  const proof = { ...fixture.value, issuedAt: now, expiresAt: now + 60000,
    metadata: { ...fixture.value.metadata, binding, consumerGrantMetadata: g } }
  if (reserveBeforeEntry) h.journal.retainMetadataAuthorization(proof, () => true)
  const original = h.journal.commitOriginalInvocationEntry(driverWrite(binding), () => true)
  const vector = JSON.parse(readFileSync(new URL('../../../host/control-protocol/tests/fixtures/project-operation-runtime-entry-v1.json', import.meta.url), 'utf8')) as { values: { observation: RuntimeEntryObservation; attribution: RuntimeEntryAttribution } }
  const observedAt = Date.now(), observation = parseRuntimeEntryObservation({ ...vector.values.observation,
    receipt: original.receipt, readbackDigest: original.readbackDigest, issuedAt: observedAt, expiresAt: observedAt + 15000,
    sourceEventMapping: { ...vector.values.observation.sourceEventMapping, entryId: original.receipt.entryId,
      sourceEventId: 'dsh-runtime-entry:' + original.receipt.entryId,
      entryReceiptDigest: runtimeEntryReceiptDigest(original.receipt), manifestDigest: original.receipt.manifestDigest } })
  const mapping = observation.sourceEventMapping
  if (!mapping) throw Error('missing fixture mapping')
  const attribution = parseRuntimeEntryAttribution({ ...vector.values.attribution, binding, entryId: original.receipt.entryId,
    entryReceiptDigest: runtimeEntryReceiptDigest(original.receipt), manifestDigest: original.receipt.manifestDigest,
    issuedAt: observedAt, expiresAt: observedAt + 120000, observationDigest: runtimeEntryObservationDigest(observation),
    sourceEventId: mapping.sourceEventId, sourceRevision: mapping.sourceRevision,
    payloadDigest: mapping.payloadDigest })
  return { ...h, proof, original, pair: { observation, attribution } }
}

it('commits and publishes an original entry after reserving its metadata budget', () => {
  const { journal, path, proof, original, pair } = publicationFixture({ reserveBeforeEntry: true })
  const { entryId, binding } = original.receipt
  expect(readRuntimeEntryMetadataAuthorization(path, binding.consumerCommandId)).toEqual(proof)
  expect(journal.retainPublicationPair(entryId, pair, () => true)).toEqual(pair)
  journal.close()
  expect(readRuntimeEntryWitness(path, entryId)).toEqual(original)
  expect(readRuntimeEntryPublicationPair(path, entryId)).toEqual(pair)
})

it('requires a budget reservation for the original pair and keeps it immutable through quota saturation and restart', () => {
  const h = publicationFixture()
  const { proof, original, pair } = h
  const { observation, attribution } = pair
  const sql = new DatabaseSync(h.path)
  try {
    const unreserved = snapshot(h.root)
    expect(() => h.journal.retainPublicationPair(randomUUID(), pair, () => true)).toThrow('runtime_entry_missing')
    expect(() => h.journal.retainPublicationPair(original.receipt.entryId, pair, () => true)).toThrow('runtime_entry_metadata_missing')
    expect(readRuntimeEntryPublicationPair(h.path, original.receipt.entryId)).toBeUndefined()
    expect(snapshot(h.root)).toEqual(unreserved)
    h.journal.retainMetadataAuthorization(proof, () => true)

    expect(() => h.journal.retainPublicationPair(original.receipt.entryId, { observation }, () => true))
      .toThrow('publication_mismatch')
    expect(() => h.journal.retainPublicationPair(original.receipt.entryId, {
      observation: { ...observation, readbackDigest: '2'.repeat(64) }, attribution,
    }, () => true)).toThrow('publication_mismatch')
    expect(() => h.journal.retainPublicationPair(original.receipt.entryId, pair, () => false)).toThrow('fence_lost')
    const before = snapshot(h.root)
    let checks = 0
    expect(() => h.journal.retainPublicationPair(original.receipt.entryId, pair, () => ++checks === 1)).toThrow('fence_lost')
    expect(checks).toBe(2)
    expect(readRuntimeEntryPublicationPair(h.path, original.receipt.entryId)).toBeUndefined()
    expect(snapshot(h.root)).toEqual(before)
    sql.exec('UPDATE runtime_entry_metadata_budget SET bytes=0 WHERE singleton=1')
    const missingReserve = snapshot(h.root)
    expect(() => h.journal.retainPublicationPair(original.receipt.entryId, pair, () => true)).toThrow('runtime_entry_corrupt')
    expect(readRuntimeEntryPublicationPair(h.path, original.receipt.entryId)).toBeUndefined()
    expect(snapshot(h.root)).toEqual(missingReserve)
    sql.exec('UPDATE runtime_entry_metadata_budget SET rows=262144,bytes=2147483648 WHERE singleton=1')
    expect(h.journal.retainPublicationPair(original.receipt.entryId, pair, () => true)).toEqual(pair)
    expect(sql.prepare('SELECT bytes FROM runtime_entry_metadata_budget').get()?.bytes).toBeLessThan(2147483648)
    const retained = readRuntimeEntryPublicationPair(h.path, original.receipt.entryId)
    expect(retained).toEqual(pair)
    expect(h.journal.retainPublicationPair(original.receipt.entryId, pair, () => true)).toEqual(retained)
    expect(() => h.journal.retainPublicationPair(original.receipt.entryId, { ...pair, attribution: { ...attribution,
      requestId: randomUUID() } }, () => true)).toThrow('publication_conflict')
    expect(() =>{  sql.exec('DELETE FROM runtime_entry_publication_pairs') }).toThrow('immutable')
    expect(() =>{  sql.exec("UPDATE runtime_entry_publication_pairs SET pair_json='{}'" ) }).toThrow('immutable')
    expect(h.journal.read(original.receipt.entryId)).toEqual(original)
  } finally { sql.close() }
  h.journal.close()
  expect(readRuntimeEntryPublicationPair(h.path, original.receipt.entryId)).toEqual(pair)
  const reopened = new RuntimeEntryJournal(h.path)
  try { expect(reopened.retainPublicationPair(original.receipt.entryId, pair, () => true)).toEqual(pair) } finally { reopened.close() }
})

it.each([
  { damage: 'digest', change: "pair_digest='incorrect'" },
  { damage: 'command', change: "consumer_command_id='different-command'" },
])('refuses a persisted publication pair with an inconsistent $damage', ({ change }) => {
  const h = publicationFixture()
  const { entryId } = h.original.receipt
  h.journal.retainMetadataAuthorization(h.proof, () => true)
  h.journal.retainPublicationPair(entryId, h.pair, () => true)
  h.journal.close()
  expect(readRuntimeEntryPublicationPair(h.path, entryId)).toEqual(h.pair)

  const db = new DatabaseSync(h.path, { enableForeignKeyConstraints: false })
  try {
    const trigger = 'runtime_entry_publication_pairs_no_update'
    const definition = db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(trigger)?.sql
    if (typeof definition !== 'string') throw Error('missing publication pair trigger')
    db.exec(`BEGIN; DROP TRIGGER ${trigger}; UPDATE runtime_entry_publication_pairs SET ${change}; ${definition}; COMMIT`)
  } finally { db.close() }

  const before = snapshot(h.root)
  expect(() => readRuntimeEntryPublicationPair(h.path, entryId)).toThrow('runtime_entry_corrupt')
  expect(readRuntimeEntryWitness(h.path, entryId)).toEqual(h.original)
  expect(snapshot(h.root)).toEqual(before)
})

it('rolls back the publication pair and budget when SQLite cannot commit, then publishes once after restart', () => {
  const h = publicationFixture()
  const { entryId } = h.original.receipt
  h.journal.retainMetadataAuthorization(h.proof, () => true)
  const before = snapshot(h.root)
  const reader = new DatabaseSync(h.path, { readOnly: true })
  try {
    reader.exec('BEGIN; SELECT sequence FROM runtime_entry_head;')
    expect(() => h.journal.retainPublicationPair(entryId, h.pair, () => true)).toThrow(/database is locked/)
    expect(snapshot(h.root)).toEqual(before)
    expect(readRuntimeEntryPublicationPair(h.path, entryId)).toBeUndefined()
  } finally { reader.close() }

  h.journal.close()
  expect(() => h.journal.count()).toThrow('runtime_entry_closed')
  const reopened = new RuntimeEntryJournal(h.path)
  try {
    expect(reopened.retainPublicationPair(entryId, h.pair, () => true)).toEqual(h.pair)
    const published = snapshot(h.root)
    expect(reopened.retainPublicationPair(entryId, h.pair, () => true)).toEqual(h.pair)
    expect(snapshot(h.root)).toEqual(published)
    expect(readRuntimeEntryWitness(h.path, entryId)).toEqual(h.original)
  } finally { reopened.close() }
})

it('rolls back a second original entry, its manifest and its sequence when SQLite cannot commit', () => {
  const h = publicationFixture()
  const originalBinding = h.original.receipt.binding
  const next = driverWrite(parseRuntimeEntryBinding({ ...originalBinding, consumerAttemptId: randomUUID() }))
  const before = snapshot(h.root)
  const reader = new DatabaseSync(h.path, { readOnly: true })
  try {
    reader.exec('BEGIN; SELECT sequence FROM runtime_entry_head;')
    expect(() => h.journal.commitOriginalInvocationEntry(next, () => true)).toThrow(/database is locked/)
    expect(snapshot(h.root)).toEqual(before)
    expect(readRuntimeEntryFrontier(h.path).effectHead).toBe('1')
    expect(h.journal.byAttempt(next.binding.consumerAttemptId)).toBeUndefined()
  } finally { reader.close() }

  const committed = h.journal.commitOriginalInvocationEntry(next, () => true)
  expect(committed.receipt.journalCommitSequence).toBe('2')
  expect(h.journal.byAttempt(next.binding.consumerAttemptId)).toEqual(committed)
  expect(h.journal.byAttempt(originalBinding.consumerAttemptId)).toEqual(h.original)
})

it.each([
  { sequence: '01', error: 'runtime_entry_corrupt' },
  { sequence: '9223372036854775807', error: 'runtime_entry_sequence_exhausted' },
])('rejects a write at $sequence without mutating the journal', ({ sequence, error }) => {
  const h = publicationFixture()
  const binding = parseRuntimeEntryBinding({ ...h.original.receipt.binding, consumerAttemptId: randomUUID() })
  const input = driverWrite(binding)
  const db = new DatabaseSync(h.path)
  try {
    const trigger = 'runtime_entry_head_identity'
    const definition = db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(trigger)?.sql
    if (typeof definition !== 'string') throw Error('missing journal head trigger')
    db.exec(`BEGIN; DROP TRIGGER ${trigger}; UPDATE runtime_entry_head SET sequence='${sequence}'; ${definition}; COMMIT`)
  } finally { db.close() }

  const before = snapshot(h.root)
  expect(() => h.journal.commitOriginalInvocationEntry(input, () => true)).toThrow(error)
  expect(h.journal.count()).toBe(1)
  expect(h.journal.byAttempt(input.binding.consumerAttemptId)).toBeUndefined()
  expect(snapshot(h.root)).toEqual(before)
})

function expectMissingReadback(query: string, write: () => unknown): void {
  const get = Reflect.get(StatementSync.prototype, 'get')
  let missed = false
  const spy = vi.spyOn(StatementSync.prototype, 'get').mockImplementation(function (this: StatementSync, ...args) {
    const row = get.apply(this, args)
    if (!missed && this.sourceSQL.includes(query)) {
      expect(row).toBeDefined()
      missed = true
      return undefined
    }
    return row
  })
  try {
    expect(write).toThrow('runtime_entry_readback_missing')
    expect(missed).toBe(true)
  } finally { spy.mockRestore() }
}

it('recovers the first durable authorization when its post-commit read returns no row', () => {
  const h = harness()
  const proof = fixture.value
  const commandId = proof.metadata.binding.consumerCommandId
  expectMissingReadback('SELECT authorization_json,authorization_digest', () =>
    h.journal.retainMetadataAuthorization(proof, () => true))
  expect(readRuntimeEntryMetadataAuthorization(h.path, commandId)).toEqual(proof)
  const committed = snapshot(h.root)
  h.journal.close()

  const reopened = new RuntimeEntryJournal(h.path)
  try {
    expect(reopened.retainMetadataAuthorization(proof, () => true)).toEqual(proof)
    expect(snapshot(h.root)).toEqual(committed)
    expect(readRuntimeEntryFrontier(h.path).effectHead).toBe('0')
  } finally { reopened.close() }
})

it('recovers the first durable publication pair when its post-commit read returns no row', () => {
  const h = publicationFixture()
  const { entryId } = h.original.receipt
  h.journal.retainMetadataAuthorization(h.proof, () => true)
  expectMissingReadback('SELECT pair_json,pair_digest,consumer_command_id', () =>
    h.journal.retainPublicationPair(entryId, h.pair, () => true))
  expect(readRuntimeEntryPublicationPair(h.path, entryId)).toEqual(h.pair)
  const committed = snapshot(h.root)
  h.journal.close()

  const reopened = new RuntimeEntryJournal(h.path)
  try {
    expect(reopened.retainPublicationPair(entryId, h.pair, () => true)).toEqual(h.pair)
    expect(snapshot(h.root)).toEqual(committed)
    expect(readRuntimeEntryWitness(h.path, entryId)).toEqual(h.original)
  } finally { reopened.close() }
})

it('recovers a committed original entry by attempt when the post-commit read returns no row', () => {
  const h = harness()
  const now = Date.now()
  const binding = parseRuntimeEntryBinding({ ...fixture.value.metadata.binding,
    grantIssuedAt: now - 1000, grantExpiresAt: now + 60000 })
  const input = driverWrite(binding)
  expectMissingReadback('FROM runtime_entries e JOIN', () => h.journal.commitOriginalInvocationEntry(input, () => true))
  h.journal.close()

  const reopened = new RuntimeEntryJournal(h.path)
  try {
    const original = readRuntimeEntryWitnessByAttempt(h.path, binding.consumerAttemptId, binding.consumerCommandId)
    expect(original?.receipt.binding).toEqual(binding)
    expect(original?.receipt.journalCommitSequence).toBe('1')
    const committed = snapshot(h.root)
    expect(() => reopened.commitOriginalInvocationEntry(input, () => true))
      .toThrow(/UNIQUE constraint failed: runtime_entries.consumer_attempt_id/)
    expect(reopened.count()).toBe(1)
    expect(readRuntimeEntryFrontier(h.path).effectHead).toBe('1')
    expect(reopened.byAttempt(binding.consumerAttemptId)).toEqual(original)
    expect(snapshot(h.root)).toEqual(committed)
  } finally { reopened.close() }
})

it.skipIf(process.platform === 'win32').each([
  ['witness', 'FROM runtime_entries e JOIN'],
  ['attempt', 'FROM runtime_entries e JOIN'],
  ['frontier', 'FROM runtime_entries e JOIN'],
  ['metadata', 'SELECT authorization_json,authorization_digest'],
  ['publication', 'FROM runtime_entries e JOIN'],
] as const)('rejects byte-identical journal replacement during independent %s readback', (reader, query) => {
  const h = publicationFixture()
  const { entryId, binding } = h.original.receipt
  h.journal.retainMetadataAuthorization(h.proof, () => true)
  h.journal.retainPublicationPair(entryId, h.pair, () => true)
  h.journal.close()
  const read = {
    witness: () => readRuntimeEntryWitness(h.path, entryId),
    attempt: () => readRuntimeEntryWitnessByAttempt(h.path, binding.consumerAttemptId, binding.consumerCommandId),
    frontier: () => readRuntimeEntryFrontier(h.path),
    metadata: () => readRuntimeEntryMetadataAuthorization(h.path, binding.consumerCommandId),
    publication: () => readRuntimeEntryPublicationPair(h.path, entryId),
  }[reader]
  expect(read()).toBeDefined()
  const original = readFileSync(h.path)
  const spare = join(h.root, 'replacement.sqlite')
  copyFileSync(h.path, spare)

  const get = Reflect.get(StatementSync.prototype, 'get')
  let replaced = false
  const spy = vi.spyOn(StatementSync.prototype, 'get').mockImplementation(function (this: StatementSync, ...args) {
    const row = get.apply(this, args)
    if (!replaced && this.sourceSQL.includes(query)) {
      renameSync(spare, h.path)
      replaced = true
    }
    return row
  })
  try {
    expect(read).toThrow('runtime_entry_file_replaced')
    expect(replaced).toBe(true)
  } finally { spy.mockRestore() }
  expect(readFileSync(h.path)).toEqual(original)
  expect(read()).toBeDefined()
})
