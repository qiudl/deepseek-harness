/** Worker-token-only native room member and message operations. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { matchesHostNativeRoomReply, parseHostNativeRoomCommand,
  parseHostNativeRoomReply, type HostNativeRoomCommand } from '@deepseek-ai/dsh-host-control-protocol'
import { handleDesktopPrivateRequest } from './desktop-private-read.ts'

type NativeRoomOperation = (command: HostNativeRoomCommand, signal: AbortSignal) => Promise<unknown>

/** Own the private worker route and stop admitted work before unregistering it.
 * @returns The route handler and a disposer that waits for original request settlement.
 */
export function createDesktopNativeRoomOperations() {
  const lifetime = new AbortController()
  const active = new Set<Promise<void>>()
  return {
    handle: async (req: IncomingMessage, res: ServerResponse, token: string, run: NativeRoomOperation) => {
      if (lifetime.signal.aborted) { res.writeHead(503).end(); return }
      const result = handleDesktopNativeRoomOperationRequest(req, res, token, run, lifetime.signal)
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
