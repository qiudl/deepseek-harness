/** Worker-token-only native room member and message operations. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { matchesHostNativeRoomReply, parseHostNativeRoomCommand,
  parseHostNativeRoomReply, type HostNativeRoomCommand } from '@deepseek-ai/dsh-host-control-protocol'
import { handleDesktopPrivateRequest, isDesktopPrivatePost } from './desktop-private-read.ts'

type NativeRoomOperation = (command: HostNativeRoomCommand, signal: AbortSignal) => Promise<unknown>
interface DesktopNativeRoomOperations {
  handle(req: IncomingMessage, res: ServerResponse, token: string, run: NativeRoomOperation): Promise<void>
  dispose(): Promise<void>
}
const validNonce = (value: unknown): value is string => typeof value === 'string' &&
  /^[A-Za-z0-9_-]{43}$/u.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value

/** Own the private worker route and stop admitted work before unregistering it.
 * @returns The route handler and a disposer that waits for original request settlement.
 */
export function createDesktopNativeRoomOperations(): DesktopNativeRoomOperations {
  const lifetime = new AbortController()
  const active = new Set<Promise<void>>()
  const submissions = new Set<string>()
  // A cancellation proof can arrive before the original POST. Retain that
  // cancellation until the original request's admission deadline has passed.
  const cancelled = new Map<string, number>()
  const pruneCancellations = (): void => {
    const now = performance.now()
    for (const [id, expiresAt] of cancelled) if (expiresAt <= now) cancelled.delete(id)
  }
  return {
    handle: async (req: IncomingMessage, res: ServerResponse, token: string, run: NativeRoomOperation) => {
      const settlement = req.headers['x-dsh-native-settlement']
      if (settlement !== undefined) {
        if (!isDesktopPrivatePost(req, token)) { res.writeHead(403).end(); return }
        if (!validNonce(settlement) || req.headers['x-dsh-native-drain'] !== undefined) { res.writeHead(400).end(); return }
        if (submissions.has(settlement)) { res.writeHead(202).end(); return }
        pruneCancellations()
        if (!cancelled.has(settlement)) {
          if (cancelled.size >= 64) { res.writeHead(429).end(); return }
          cancelled.set(settlement, performance.now() + 60_000)
        }
        res.writeHead(204, { 'x-dsh-native-settled': settlement, 'cache-control': 'no-store' }).end()
        return
      }
      if (lifetime.signal.aborted) { res.writeHead(503).end(); return }
      const result = handleDesktopNativeRoomOperationRequest(req, res, token, async (command, signal) => {
        if (command.operation !== 'mirror-membership-submit') return run(command, signal)
        const nonce = req.headers['x-dsh-native-drain']
        pruneCancellations()
        if (!validNonce(nonce) || submissions.has(nonce) || cancelled.has(nonce))
          throw Error('native_room_submission_cancelled')
        submissions.add(nonce)
        try { return await run(command, signal) }
        finally { submissions.delete(nonce) }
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
