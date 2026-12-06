/** Slark REQ-20261204-0001: browser-only Bot reads over the verified parent port. */
import type { TunnelFetch } from '@deepseek-ai/dsh-experimental-webworker-runtime/client'
import { exchange, readJson } from './remote-response.ts'

const METHODS = ['bot/roster', 'bot/chat', 'bot/rooms', 'bot/room-history'] as const
const BRIDGE = '__DSH_BOT_BROWSE__'

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export async function installRemoteBotBrowse(fetch: TunnelFetch): Promise<void> {
  if (Object.hasOwn(window, BRIDGE)) return
  const lifetime = new AbortController()
  const unavailable = Object.freeze({ available: false })
  let installed: object = unavailable
  const remove = (): void => {
    lifetime.abort()
    if (Reflect.get(window, BRIDGE) === installed) Reflect.deleteProperty(window, BRIDGE)
  }
  Reflect.set(window, BRIDGE, installed)
  window.addEventListener('pagehide', remove, { once: true })
  const temporaryFailure = (): void => {
    if (!lifetime.signal.aborted) {
      installed = Object.freeze({ available: false, reason: 'unavailable' })
      Reflect.set(window, BRIDGE, installed)
    }
  }
  let description: unknown
  try {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])
    const response = await exchange(fetch, '/__bot_browse__', { method: 'GET' }, signal)
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      if (response.status !== 403 && response.status !== 404) temporaryFailure()
      return
    }
    description = await readJson(response, signal, 2048)
  } catch { temporaryFailure(); return }
  if (!record(description) || Object.keys(description).length !== 2 || description.schema !== 'dsh-bot-browse/v1' ||
      !Array.isArray(description.methods) || description.methods.length !== METHODS.length ||
      !METHODS.every(method => (description.methods as unknown[]).includes(method)) || lifetime.signal.aborted) return

  let sequence = 0
  async function read(method: typeof METHODS[number], args: object, caller: AbortSignal): Promise<unknown> {
    const signal = AbortSignal.any([lifetime.signal, caller, AbortSignal.timeout(15000)])
    signal.throwIfAborted()
    const rpcId = 'bot-browse-' + String(++sequence)
    const response = await exchange(fetch, '/api/' + method, { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }) }, signal)
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      throw Error('remote_bot_browse_unavailable')
    }
    const result = await readJson(response, signal)
    if (!record(result) || result.type !== 'server-response' || result.rpcId !== rpcId ||
        !record(result.result) || result.result.ok !== true || !Object.hasOwn(result.result, 'value'))
      throw Error('remote_bot_browse_unavailable')
    return result.result.value
  }

  installed = Object.freeze({
    available: true,
    roster: (afterBotId: string, signal: AbortSignal) => read('bot/roster', { afterBotId, limit: 50 }, signal),
    main: (signal: AbortSignal) => read('bot/chat', { botId: null }, signal),
    rooms: (afterRoomId: string, signal: AbortSignal) => read('bot/rooms', { afterRoomId, limit: 50 }, signal),
    history: (roomId: string, afterSeq: number, signal: AbortSignal) =>
      read('bot/room-history', { roomId, afterSeq, limit: 20 }, signal),
  })
  Reflect.set(window, BRIDGE, installed)
}
