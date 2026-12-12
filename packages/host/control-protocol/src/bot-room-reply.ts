/** Owner reply candidates and request receipts for the selected group Session. */
import { roomIdValid, type HostBotRoomId } from './bot-room-list.ts'
import { botRecord as record, botExactKeys as exact } from './bot-value-shape.ts'

/** Read candidate quoted messages in this room. */
export interface HostBotRoomReplyTargetsRequest {
  readonly roomId: HostBotRoomId
}

/** Read the outcome of an original request scoped to its room. */
export interface HostBotRoomReplyReceiptRequest extends HostBotRoomReplyTargetsRequest {
  readonly requestId: string
}

/** Send bounded reply text referencing an original room message. */
export interface HostBotRoomReplyRequest extends HostBotRoomReplyReceiptRequest {
  readonly replyToMessageId: string
  readonly text: string
}

/** Replyable messages with bounded display excerpts. */
export interface HostBotRoomReplyTargets extends HostBotRoomReplyTargetsRequest {
  readonly targets: readonly { readonly messageId: string; readonly who: string; readonly text: string }[]
}

/** Outcome of the exact room request, with a message ID after durable recording. */
export type HostBotRoomReplyReceipt = HostBotRoomReplyReceiptRequest & (
  | { readonly state: 'recorded'; readonly messageId: string }
  | { readonly state: 'pending' | 'unobserved' | 'stale' | 'conflict' | 'full' }
)

function requestIdValid(value: unknown): value is string {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
}

function messageIdValid(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && Buffer.byteLength(value, 'utf8') <= 256 &&
    !/[\x00-\x1f\x7f]/u.test(value)
}

/** Decode a target list request bound to a room.
 * @param value - Untrusted request from the Host connection.
 * @returns The validated room selector.
 */
export function parseHostBotRoomReplyTargetsRequest(value: unknown): HostBotRoomReplyTargetsRequest {
  if (!record(value) || !exact(value, ['roomId']) || !roomIdValid(value.roomId))
    throw Error('invalid_bot_room_reply')
  return { roomId: value.roomId as HostBotRoomId }
}

/** Decode a read-only request for the previous result.
 * @param value - Untrusted receipt request.
 * @returns The validated room and original request identifier.
 */
export function parseHostBotRoomReplyReceiptRequest(value: unknown): HostBotRoomReplyReceiptRequest {
  if (!record(value) || !exact(value, ['roomId', 'requestId']) ||
      !roomIdValid(value.roomId) || !requestIdValid(value.requestId)) throw Error('invalid_bot_room_reply')
  return { roomId: value.roomId as HostBotRoomId, requestId: value.requestId }
}

/** Check the exact target and text before admission to the room worker.
 * @param value - Untrusted send request with quoted message and text.
 * @returns The validated request with normalized reply text.
 */
export function parseHostBotRoomReplyRequest(value: unknown): HostBotRoomReplyRequest {
  if (!record(value) || !exact(value, ['roomId', 'requestId', 'replyToMessageId', 'text']) ||
      !roomIdValid(value.roomId) || !requestIdValid(value.requestId) || !messageIdValid(value.replyToMessageId) ||
      typeof value.text !== 'string' || Buffer.byteLength(value.text, 'utf8') > 16_384 || !value.text.trim())
    throw Error('invalid_bot_room_reply')
  return { roomId: value.roomId as HostBotRoomId, requestId: value.requestId,
    replyToMessageId: value.replyToMessageId, text: value.text.trim() }
}

/** Check that a bounded list belongs to the requested room before returning it.
 * @param value - Worker result before validation.
 * @param request - Original room selector.
 * @returns The room's validated targets, or null if unavailable.
 */
export function parseHostBotRoomReplyTargets(value: unknown, request: HostBotRoomReplyTargetsRequest): HostBotRoomReplyTargets | null {
  if (value === null) return null
  if (!record(value) || !exact(value, ['roomId', 'targets']) || value.roomId !== request.roomId ||
      !Array.isArray(value.targets) || value.targets.length > 40)
    throw Error('invalid_bot_room_reply_targets')
  const seen = new Set<string>()
  const targets = value.targets.map((entry: unknown) => {
    if (!record(entry) || !exact(entry, ['messageId', 'who', 'text']) || !messageIdValid(entry.messageId) ||
        seen.has(entry.messageId) || typeof entry.who !== 'string' || entry.who.length > 160 ||
        typeof entry.text !== 'string' || entry.text.length > 160)
      throw Error('invalid_bot_room_reply_targets')
    seen.add(entry.messageId)
    return { messageId: entry.messageId, who: entry.who, text: entry.text }
  })
  const result = { roomId: request.roomId, targets }
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > 32_768) throw Error('invalid_bot_room_reply_targets')
  return result
}

/** A recorded reply alone may carry a message ID. Pending requests must only be queried.
 * @param value - Worker result before validation.
 * @param request - The original room and request identifier.
 * @returns The validated receipt for that request, or null if unavailable.
 */
export function parseHostBotRoomReplyReceipt(value: unknown, request: HostBotRoomReplyReceiptRequest): HostBotRoomReplyReceipt | null {
  if (value === null) return null
  if (!record(value) || value.roomId !== request.roomId || value.requestId !== request.requestId)
    throw Error('invalid_bot_room_reply_receipt')
  const identity = { roomId: request.roomId, requestId: request.requestId }
  if (value.state === 'recorded' && exact(value, ['roomId', 'requestId', 'state', 'messageId']) &&
      messageIdValid(value.messageId)) return { ...identity, state: value.state, messageId: value.messageId }
  if (exact(value, ['roomId', 'requestId', 'state']) &&
      (value.state === 'pending' || value.state === 'unobserved' || value.state === 'stale' ||
        value.state === 'conflict' || value.state === 'full')) return { ...identity, state: value.state }
  throw Error('invalid_bot_room_reply_receipt')
}
