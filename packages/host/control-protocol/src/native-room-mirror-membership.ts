/** Signed roster read under the current Host's Account worker. */
import { createHash } from 'node:crypto'
import { parseHostNativeRoomAuthority, type HostNativeRoomAssertion } from './native-room.ts'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const key = /^[A-Za-z0-9_-]{1,256}$/u
const revision = /^[1-9][0-9]{0,18}$/u
const hash = /^[0-9a-f]{64}$/u
const bad = (): never => { throw Error('mirror_membership_invalid') }
function exact(value: unknown, keys: string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).sort().join(',') !== keys.sort().join(',')) return bad()
  return value as Record<string, unknown>
}
const match = (value: unknown, pattern: RegExp): string =>
  typeof value === 'string' && pattern.test(value) ? value : bad()

type GroupBacklogItem = Readonly<{ seq: number; event_id: string } & (
  { kind: 'local_skip' | 'requires_review' } |
  { kind: 'same_binding_echo'; origin_channel_seq: number }
)>
const isSeq = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function parseBacklog(value: unknown): readonly GroupBacklogItem[] {
  if (!Array.isArray(value) || value.length > 32) return bad()
  return Array.from(value as unknown[], (item) => {
    const echo = item !== null && typeof item === 'object' && Reflect.get(item, 'kind') === 'same_binding_echo'
    const row = exact(item, ['seq', 'event_id', 'kind', ...(echo ? ['origin_channel_seq'] : [])])
    const { seq, kind, origin_channel_seq: origin } = row
    if (!isSeq(seq) || seq < 1) return bad()
    const base = { seq, event_id: match(row.event_id, uuid) }
    if (kind === 'same_binding_echo' && isSeq(origin) && origin > 0)
      return { ...base, kind, origin_channel_seq: origin }
    if (kind === 'local_skip' || kind === 'requires_review') return { ...base, kind }
    return bad()
  })
}

/** Short-lived challenge for the selected room and binding revision. */
export type HostMirrorMembershipCommand = Readonly<{
  operation: 'mirror-membership'
  room_id: string
  binding_id: string
  review_revision: string
  challenge_id: string
  slark_audience: string
  expires_at: number
  include_group_tail?: true
  group_after_seq?: number
}>
/** Current room roster with a digest and optional bounded group tail. */
export type HostMirrorMembershipRoster = Readonly<{
  state: 'mirror_membership'
  room_id: string
  binding_id: string
  workspace_id: string
  members: readonly string[]
  members_digest: string
  group_tail_seq?: number
  group_backlog?: readonly GroupBacklogItem[]
}>
/** Installation-signed roster scoped to the verified Account and challenge. */
export type HostMirrorMembershipAssertion =
  Omit<HostNativeRoomAssertion, 'binding'> & Readonly<{
    purpose: 'channel_mirror_membership'
    target: HostMirrorMembershipCommand
    roster: HostMirrorMembershipRoster
  }>

/** Validate the exact read challenge and its optional group cursor.
 * @param value - Untrusted mirror membership request.
 * @returns The normalized review challenge.
 */
export function parseHostMirrorMembershipCommand(value: unknown): HostMirrorMembershipCommand {
  const keys = ['operation', 'room_id', 'binding_id', 'review_revision', 'challenge_id', 'slark_audience', 'expires_at']
  const wantsTail = value !== null && typeof value === 'object' && Object.hasOwn(value, 'include_group_tail')
  const wantsBacklog = value !== null && typeof value === 'object' && Object.hasOwn(value, 'group_after_seq')
  const r = exact(value, [...keys, ...(wantsTail ? ['include_group_tail'] : []),
    ...(wantsBacklog ? ['group_after_seq'] : [])])
  if (wantsTail && r.include_group_tail !== true) return bad()
  const after = r.group_after_seq
  if (wantsBacklog && (!wantsTail || !isSeq(after))) return bad()
  if (r.operation !== 'mirror-membership' || !Number.isSafeInteger(r.expires_at) || Number(r.expires_at) < 1) return bad()
  const ver = match(r.review_revision, revision)
  const audience = match(r.slark_audience, /^https:\/\/[^\s/]{1,2040}$/u)
  try { if (new URL(audience).origin !== audience) return bad() }
  catch { return bad() }
  if (BigInt(ver) > 9223372036854775807n) return bad()
  return { operation: r.operation, room_id: match(r.room_id, key), binding_id: match(r.binding_id, uuid),
    review_revision: ver, challenge_id: match(r.challenge_id, uuid), slark_audience: audience, expires_at: r.expires_at as number,
    ...(r.include_group_tail === true ? { include_group_tail: true as const } : {}),
    ...(isSeq(after) ? { group_after_seq: after } : {}) }
}

/** Validate the room roster, its digest and any group backlog.
 * @param value - Untrusted worker roster response.
 * @returns The validated roster in signing order.
 */
export function parseHostMirrorMembershipRoster(value: unknown): HostMirrorMembershipRoster {
  const keys = ['state', 'room_id', 'binding_id', 'workspace_id', 'members', 'members_digest']
  const hasTail = value !== null && typeof value === 'object' && Object.hasOwn(value, 'group_tail_seq')
  const hasBacklog = value !== null && typeof value === 'object' && Object.hasOwn(value, 'group_backlog')
  const r = exact(value, [...keys, ...(hasTail ? ['group_tail_seq'] : []), ...(hasBacklog ? ['group_backlog'] : [])])
  const backlog = hasBacklog ? parseBacklog(r.group_backlog) : undefined
  const tail = r.group_tail_seq
  if (hasTail && (typeof tail !== 'number' || !Number.isSafeInteger(tail) || tail < 0)) return bad()
  if (r.state !== 'mirror_membership' || !Array.isArray(r.members) ||
    r.members.length < 1 || r.members.length > 1000) return bad()
  const workspace = match(r.workspace_id, uuid)
  const members = Array.from(r.members as unknown[], id =>
    id === 'user:' + workspace ? id : match(id, /^bot:[A-Za-z0-9_-]{1,256}$/u))
  const encoded = JSON.stringify(members)
  if (!members.includes('user:' + workspace) ||
    members.some((member, index) => {
      const previous = members[index - 1]
      return previous !== undefined && previous >= member
    }) ||
    Buffer.byteLength(encoded) > 24_000) return bad()
  const digest = match(r.members_digest, hash)
  if (createHash('sha256').update(encoded).digest('hex') !== digest) return bad()
  return { state: r.state, room_id: match(r.room_id, key), binding_id: match(r.binding_id, uuid),
    workspace_id: workspace, members, members_digest: digest,
    ...(typeof tail === 'number' ? { group_tail_seq: tail } : {}),
    ...(backlog ? { group_backlog: backlog } : {}) }
}

/** Validate the roster, matching challenge and Account authority fields.
 * @param value - Untrusted signed roster envelope.
 * @returns The parsed envelope for separate signature verification.
 */
export function parseHostMirrorMembershipAssertion(value: unknown): HostMirrorMembershipAssertion {
  const r = exact(value, ['schema_version', 'purpose', 'target', 'roster',
    'authority_environment_id', 'account_binding_handle', 'authority_binding_version',
    'account_issuer', 'account_subject', 'installation_id', 'installation_public_key', 'host_instance_id',
    'process_nonce', 'issued_at', 'signature'])
  const { purpose, target: rawTarget, roster: rawRoster, ...fields } = r
  if (purpose !== 'channel_mirror_membership') return bad()
  const target = parseHostMirrorMembershipCommand(rawTarget)
  const roster = parseHostMirrorMembershipRoster(rawRoster)
  if (target.room_id !== roster.room_id || target.binding_id !== roster.binding_id ||
    (target.include_group_tail === true) !== (roster.group_tail_seq !== undefined)) return bad()
  const after = target.group_after_seq
  const page = roster.group_backlog
  if (after === undefined ? page !== undefined :
    !page || roster.group_tail_seq === undefined || roster.group_tail_seq - after !== page.length ||
    page.some((event, index) => event.seq !== after + index + 1)) return bad()
  const authority = parseHostNativeRoomAuthority(fields)
  if (authority.issued_at >= target.expires_at || target.expires_at - authority.issued_at > 60_000) return bad()
  return { ...authority, purpose, target, roster }
}

/** Encode the mirror membership proof in its own signing domain.
 * @param value - The mirror assertion to normalize and encode.
 * @returns The signing bytes, excluding the signature itself.
 */
export function encodeHostMirrorMembershipAssertion(value: HostMirrorMembershipAssertion): Buffer {
  const { signature: _signature, ...proof } = parseHostMirrorMembershipAssertion(value)
  return Buffer.from(`dsh-channel-mirror-membership/v1\0${JSON.stringify(proof)}`, 'utf8')
}
