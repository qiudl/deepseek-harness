/** Worker-token-only native room member and message operations. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { matchesHostNativeRoomReply, parseHostNativeRoomCommand,
  parseHostNativeRoomReply, type HostNativeRoomCommand } from '@deepseek-ai/dsh-host-control-protocol'
import { handleDesktopPrivateRequest, isDesktopPrivatePost } from './desktop-private-read.ts'

const cancelled = new Map<string, number>()
const running = new Map<string, AbortController>()
const nonceValid = (value: unknown): value is string => typeof value === 'string' &&
  /^[A-Za-z0-9_-]{43}$/u.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value

/** Keep plugin commands behind the current Profile worker's private token.
 * @param req Incoming private HTTP request.
 * @param res HTTP response.
 * @param token Current worker token.
 * @param run Profile service operation.
 */
export async function handleDesktopNativeRoomOperationRequest(
  req: IncomingMessage, res: ServerResponse, token: string,
  run: (command: HostNativeRoomCommand, signal: AbortSignal) => Promise<unknown>,
): Promise<void> {
  const cancel = req.headers['x-dsh-native-cancel']
  if (cancel !== undefined) {
    if (!isDesktopPrivatePost(req, token)) { res.writeHead(403).end(); return }
    if (!nonceValid(cancel) || req.headers['x-dsh-native-drain'] !== undefined) { res.writeHead(400).end(); return }
    const key = `${token}:${cancel}`
    const owned = running.get(key)
    if (owned) owned.abort()
    else {
      const now = Date.now()
      for (const [id, expires] of cancelled) if (expires <= now) cancelled.delete(id)
      if (cancelled.size >= 64 && !cancelled.has(key)) { res.writeHead(429).end(); return }
      cancelled.set(key, now + 60_000)
    }
    res.writeHead(204, { 'cache-control': 'no-store' }).end()
    return
  }
  return handleDesktopPrivateRequest(req, res, token, async (command, signal) => {
    if (command.operation !== 'mirror-membership-submit') return run(command, signal)
    const nonce = req.headers['x-dsh-native-drain']
    if (!nonceValid(nonce)) throw Error('native_room_cancellation_unavailable')
    const key = `${token}:${nonce}`
    if (running.has(key) || (cancelled.get(key) ?? 0) > Date.now()) throw Error('native_room_cancelled')
    cancelled.delete(key)
    const owned = new AbortController()
    running.set(key, owned)
    try {
      const current = AbortSignal.any([signal, owned.signal])
      current.throwIfAborted()
      const result = await run(command, current)
      current.throwIfAborted()
      return result
    } finally { running.delete(key) }
  },
  parseHostNativeRoomCommand, parseHostNativeRoomReply,
  matchesHostNativeRoomReply, 32768, 30_000, true)
}
