/** Worker-token-only native room member and message operations. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { HOST_CONTROL_MAX_FRAME_BYTES, matchesHostNativeRoomReply, parseHostNativeRoomCommand,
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
 * @param notifySettled - Report original settlement over the owning worker connection.
 * @returns The route handler and a disposer that waits for original request settlement.
 */
export function createDesktopNativeRoomOperations(notifySettled?: (nonce: string) => void): DesktopNativeRoomOperations {
  const lifetime = new AbortController()
  const active = new Set<Promise<void>>()
  // Only an explicitly prepared, unexpired nonce can admit a submission.
  // A running provider retains its entry until it actually settles.
  const submissions = new Map<string, bigint | null>()
  const settle = (nonce: string): void => {
    if (submissions.delete(nonce)) notifySettled?.(nonce)
  }
  const pruneExpired = (now: bigint): void => {
    for (const [id, expiresAt] of submissions) if (expiresAt !== null && expiresAt <= now) settle(id)
  }
  return {
    handle: async (req: IncomingMessage, res: ServerResponse, token: string, run: NativeRoomOperation) => {
      const settlement = req.headers['x-dsh-native-settlement']
      const preparation = req.headers['x-dsh-native-prepare']
      const deadline = req.headers['x-dsh-native-prepare-until']
      if (settlement !== undefined || preparation !== undefined || deadline !== undefined) {
        if (!isDesktopPrivatePost(req, token)) { res.writeHead(403).end(); return }
        if (req.headers['x-dsh-native-drain'] !== undefined ||
          (settlement !== undefined && (preparation !== undefined || deadline !== undefined))) {
          res.writeHead(400).end(); return
        }
        if (preparation !== undefined) {
          if (lifetime.signal.aborted) { res.writeHead(503).end(); return }
          if (!validNonce(preparation) || typeof deadline !== 'string' || !/^\d{1,20}$/u.test(deadline)) {
            res.writeHead(400).end(); return
          }
          const now = process.hrtime.bigint(), expiresAt = BigInt(deadline)
          if (expiresAt > now + 10_000_000_000n) { res.writeHead(400).end(); return }
          if (expiresAt <= now) { res.writeHead(410).end(); return }
          pruneExpired(now)
          if (submissions.has(preparation)) { res.writeHead(409).end(); return }
          if (submissions.size >= 64) { res.writeHead(429).end(); return }
          submissions.set(preparation, expiresAt)
          res.writeHead(204, { 'x-dsh-native-prepared': preparation, 'cache-control': 'no-store' }).end()
          return
        }
        if (!validNonce(settlement)) { res.writeHead(400).end(); return }
        if (submissions.get(settlement) === null) { res.writeHead(202).end(); return }
        settle(settlement)
        res.writeHead(204, { 'x-dsh-native-settled': settlement, 'cache-control': 'no-store' }).end()
        return
      }
      if (lifetime.signal.aborted) {
        const nonce = req.headers['x-dsh-native-drain']
        if (isDesktopPrivatePost(req, token) && validNonce(nonce) && submissions.get(nonce) !== null) {
          settle(nonce)
          res.setHeader('x-dsh-native-settled', nonce)
        }
        res.writeHead(503).end()
        return
      }
      const nonce = req.headers['x-dsh-native-drain']
      const reservedUntil = validNonce(nonce) ? submissions.get(nonce) : undefined
      const prepared = typeof reservedUntil === 'bigint' && reservedUntil > process.hrtime.bigint()
      const result = handleDesktopNativeRoomOperationRequest(req, res, token, async (command, signal) => {
        if (command.operation !== 'mirror-membership-submit') {
          if (prepared) throw Error('native_room_submission_cancelled')
          return run(command, signal)
        }
        if (!validNonce(nonce)) throw Error('native_room_submission_cancelled')
        const expiresAt = submissions.get(nonce)
        if (expiresAt === undefined || expiresAt === null || expiresAt <= process.hrtime.bigint())
          throw Error('native_room_submission_cancelled')
        submissions.set(nonce, null)
        try { return await run(command, signal) }
        finally { settle(nonce) }
      }, lifetime.signal, prepared ? HOST_CONTROL_MAX_FRAME_BYTES : undefined)
      active.add(result)
      try { await result } finally { active.delete(result) }
    },
    dispose: async () => {
      lifetime.abort()
      for (const [nonce, expiresAt] of submissions) if (expiresAt !== null) settle(nonce)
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
 * @param maxBodyBytes Request budget for an already prepared mirror submission.
 */
export async function handleDesktopNativeRoomOperationRequest(
  req: IncomingMessage, res: ServerResponse, token: string, run: NativeRoomOperation, lifetime?: AbortSignal,
  maxBodyBytes: 32_768 | typeof HOST_CONTROL_MAX_FRAME_BYTES = 32_768,
): Promise<void> {
  return handleDesktopPrivateRequest(req, res, token, run,
    parseHostNativeRoomCommand, parseHostNativeRoomReply,
    matchesHostNativeRoomReply, maxBodyBytes, 30_000, true, lifetime)
}
