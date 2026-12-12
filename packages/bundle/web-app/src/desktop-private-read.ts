/** Bounded, worker-token-only requests shared by the Desktop Source and model-selection routes. */
import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HOST_CONTROL_MAX_FRAME_BYTES } from '@deepseek-ai/dsh-host-control-protocol'

/** Authenticate a worker-only POST before reading its payload or changing request state.
 * @param req - Incoming private request.
 * @param token - Current worker's secret capability.
 * @returns Whether the request carries the exact bearer.
 */
export function isDesktopPrivatePost(req: IncomingMessage, token: string): boolean {
  const authorization = req.headers.authorization
  const actual = Buffer.from(authorization?.startsWith('Bearer ') ? authorization.slice(7) : '')
  const expected = Buffer.from(token)
  return req.method === 'POST' && /^[A-Za-z0-9_-]{43}$/u.test(token) &&
    actual.length === expected.length && timingSafeEqual(actual, expected)
}

/**
 * Own one authenticated operation while each route retains its target and result validators.
 * @param req - Parent Host POST request whose target JSON uses the route's explicit byte limit.
 * @param res - Noncacheable response; no reader error details escape.
 * @param token - Worker-only capability; cookies confer no authority.
 * @param inspect - Route-owned operation after private-token and target validation.
 * @param parseTarget - Route-specific strict target parser.
 * @param parseResult - Route-specific strict result parser.
 * @param matches - Require the result to belong to the original target.
 * @param requestBytes - Protocol-specific request limit supplied by the owning route.
 * @param timeoutMs - Cancellation deadline; an admitted drain request can settle later.
 * @param nativeDrain - Permit correlated native receipts after actual operation settlement.
 * @param lifetime - Route registration lifetime for admitted work and unread request bodies.
 */
export async function handleDesktopPrivateRequest<Target, Result>(
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  inspect: (target: Target, signal: AbortSignal) => Promise<unknown>,
  parseTarget: (value: unknown) => Target,
  parseResult: (value: unknown) => Result,
  matches: (result: Result, target: Target) => boolean,
  requestBytes: 2048 | 32768 | 49152 | typeof HOST_CONTROL_MAX_FRAME_BYTES | 131072,
  timeoutMs: 10_000 | 30_000 | 60_000 = 10_000,
  nativeDrain = false,
  lifetime?: AbortSignal,
): Promise<void> {
  if (!isDesktopPrivatePost(req, token)) {
    res.writeHead(403).end()
    return
  }
  const nonce = nativeDrain ? req.headers['x-dsh-native-drain'] : undefined
  if (nonce !== undefined && (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(nonce) ||
    Buffer.from(nonce, 'base64url').toString('base64url') !== nonce)) {
    res.writeHead(400).end()
    return
  }
  const controller = new AbortController()
  let admitted = false
  const close = () => { controller.abort() }
  const dispose = () => {
    controller.abort()
    if (!admitted) req.destroy()
  }
  lifetime?.addEventListener('abort', dispose, { once: true })
  if (lifetime?.aborted) dispose()
  const timer = setTimeout(() => {
    controller.abort()
    if (nonce === undefined || !admitted) req.destroy()
  }, timeoutMs)
  res.once('close', close)
  const send = (status: number, value: unknown) => {
    if (!res.destroyed && !res.writableEnded) {
      if (nonce !== undefined) res.setHeader('x-dsh-native-settled', nonce)
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        .end(JSON.stringify(value))
    }
  }
  try {
    let target: Target
    try {
      let bytes = 0
      const chunks: Buffer[] = []
      for await (const chunk of req as AsyncIterable<unknown>) {
        controller.signal.throwIfAborted()
        if (!(chunk instanceof Uint8Array) || (bytes += chunk.byteLength) > requestBytes) throw Error('invalid_input')
        chunks.push(Buffer.from(chunk))
      }
      target = parseTarget(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    } catch {
      send(400, { error: 'invalid_input' })
      return
    }
    try {
      controller.signal.throwIfAborted()
      admitted = true
      const result = parseResult(await inspect(target, controller.signal))
      controller.signal.throwIfAborted()
      if (!matches(result, target)) throw Error('mismatch')
      send(200, result)
    } catch {
      send(422, { error: 'unavailable' })
    }
  } finally {
    clearTimeout(timer)
    res.removeListener('close', close)
    lifetime?.removeEventListener('abort', dispose)
  }
}
