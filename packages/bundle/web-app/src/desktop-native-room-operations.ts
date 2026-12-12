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
interface PreparedSubmission {
  response: ServerResponse
  deadline: number
  timer: ReturnType<typeof setTimeout>
  running: boolean
}
const validNonce = (value: unknown): value is string => typeof value === 'string' &&
  /^[A-Za-z0-9_-]{43}$/u.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value

/** Own the private worker route and stop admitted work before unregistering it.
 * @returns The route handler and a disposer that waits for original request settlement.
 */
export function createDesktopNativeRoomOperations(): DesktopNativeRoomOperations {
  const lifetime = new AbortController()
  const active = new Set<Promise<void>>()
  // Only an explicitly prepared, unexpired nonce can admit a submission.
  // A running provider retains its entry until it actually settles.
  const submissions = new Map<string, PreparedSubmission>()
  const settle = (nonce: string): void => {
    const submission = submissions.get(nonce)
    if (!submission) return
    submissions.delete(nonce)
    clearTimeout(submission.timer)
    if (!submission.response.destroyed && !submission.response.writableEnded) submission.response.end(nonce)
  }
  return {
    handle: async (req: IncomingMessage, res: ServerResponse, token: string, run: NativeRoomOperation) => {
      const settlement = req.headers['x-dsh-native-settlement']
      const preparation = req.headers['x-dsh-native-prepare']
      if (settlement !== undefined || preparation !== undefined) {
        if (!isDesktopPrivatePost(req, token)) { res.writeHead(403).end(); return }
        if (req.headers['x-dsh-native-drain'] !== undefined ||
          (settlement !== undefined && preparation !== undefined)) { res.writeHead(400).end(); return }
        if (preparation !== undefined) {
          if (lifetime.signal.aborted) { res.writeHead(503).end(); return }
          if (!validNonce(preparation)) { res.writeHead(400).end(); return }
          if (submissions.has(preparation)) { res.writeHead(409).end(); return }
          if (submissions.size >= 64) { res.writeHead(429).end(); return }
          const timer = setTimeout(() => { if (!submissions.get(preparation)?.running) settle(preparation) }, 60_000)
          submissions.set(preparation, { response: res, deadline: performance.now() + 60_000, timer, running: false })
          res.writeHead(200, { 'x-dsh-native-prepared': preparation, 'cache-control': 'no-store',
            'content-type': 'text/plain', 'content-length': '43' })
          res.flushHeaders()
          return
        }
        if (!validNonce(settlement)) { res.writeHead(400).end(); return }
        if (submissions.get(settlement)?.running) { res.writeHead(202).end(); return }
        settle(settlement)
        res.writeHead(204, { 'x-dsh-native-settled': settlement, 'cache-control': 'no-store' }).end()
        return
      }
      if (lifetime.signal.aborted) {
        const nonce = req.headers['x-dsh-native-drain']
        if (isDesktopPrivatePost(req, token) && validNonce(nonce) && !submissions.get(nonce)?.running) {
          settle(nonce)
          res.setHeader('x-dsh-native-settled', nonce)
        }
        res.writeHead(503).end()
        return
      }
      const result = handleDesktopNativeRoomOperationRequest(req, res, token, async (command, signal) => {
        if (command.operation !== 'mirror-membership-submit') return run(command, signal)
        const nonce = req.headers['x-dsh-native-drain']
        if (!validNonce(nonce)) throw Error('native_room_submission_cancelled')
        const submission = submissions.get(nonce)
        if (!submission || submission.running || submission.deadline <= performance.now())
          throw Error('native_room_submission_cancelled')
        clearTimeout(submission.timer)
        submission.running = true
        try { return await run(command, signal) }
        finally { settle(nonce) }
      }, lifetime.signal)
      active.add(result)
      try { await result } finally { active.delete(result) }
    },
    dispose: async () => {
      lifetime.abort()
      for (const [nonce, submission] of submissions) if (!submission.running) settle(nonce)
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
