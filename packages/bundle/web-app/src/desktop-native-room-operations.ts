/** Worker-token-only native room member and message operations. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { matchesHostNativeRoomReply, parseHostNativeRoomCommand,
  parseHostNativeRoomReply, type HostNativeRoomCommand } from '@deepseek-ai/dsh-host-control-protocol'
import { handleDesktopPrivateRequest, isDesktopPrivatePost } from './desktop-private-read.ts'

type NativeRoomOperation = (command: HostNativeRoomCommand, signal: AbortSignal) => Promise<unknown>
const validNonce = (value: unknown): value is string => typeof value === 'string' &&
  /^[A-Za-z0-9_-]{43}$/u.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value

/** Own the private worker route and stop admitted work before unregistering it.
 * @returns The route handler and a disposer that waits for original request settlement.
 */
export function createDesktopNativeRoomOperations() {
  const lifetime = new AbortController()
  const active = new Set<Promise<void>>()
  // Infinity marks a provider still running. Finite deadlines cover completed
  // requests and polls which arrived before the original POST could start.
  const receipts = new Map<string, number>()
  const allowReceipt = (nonce: string): boolean => {
    const now = Date.now()
    for (const [id, expiresAt] of receipts) if (expiresAt <= now) receipts.delete(id)
    return receipts.has(nonce) || receipts.size < 64
  }
  return {
    handle: async (req: IncomingMessage, res: ServerResponse, token: string, run: NativeRoomOperation) => {
      const settlement = req.headers['x-dsh-native-settlement']
      if (settlement !== undefined) {
        if (!isDesktopPrivatePost(req, token)) { res.writeHead(403).end(); return }
        if (!validNonce(settlement) || req.headers['x-dsh-native-drain'] !== undefined) { res.writeHead(400).end(); return }
        if (!allowReceipt(settlement)) { res.writeHead(429).end(); return }
        if (receipts.get(settlement) === Infinity) { res.writeHead(202).end(); return }
        if (!receipts.has(settlement)) receipts.set(settlement, Date.now() + 60_000)
        res.writeHead(204, { 'x-dsh-native-settled': settlement, 'cache-control': 'no-store' }).end()
        return
      }
      if (lifetime.signal.aborted) { res.writeHead(503).end(); return }
      const result = handleDesktopNativeRoomOperationRequest(req, res, token, async (command, signal) => {
        if (command.operation !== 'mirror-membership-submit') return run(command, signal)
        const nonce = req.headers['x-dsh-native-drain']
        if (!validNonce(nonce) || !allowReceipt(nonce) || receipts.has(nonce))
          throw Error('native_room_submission_cancelled')
        receipts.set(nonce, Infinity)
        try { return await run(command, signal) }
        finally { receipts.set(nonce, Date.now() + 60_000) }
      }, lifetime.signal)
      active.add(result)
      try { await result } finally { active.delete(result) }
    },
    dispose: async () => {
      lifetime.abort()
      await Promise.allSettled(active)
    },
  }
}

/** Keep plugin commands behind the current Profile worker's private token.
 * @param req Incoming private HTTP request.
 * @param res HTTP response.
 * @param token Current worker token.
 * @param run Profile service operation.
 * @param lifetime Original route registration lifetime.
 */
export async function handleDesktopNativeRoomOperationRequest(
  req: IncomingMessage, res: ServerResponse, token: string, run: NativeRoomOperation, lifetime?: AbortSignal,
): Promise<void> {
  return handleDesktopPrivateRequest(req, res, token, run,
    parseHostNativeRoomCommand, parseHostNativeRoomReply,
    matchesHostNativeRoomReply, 32768, 30_000, true, lifetime)
}
