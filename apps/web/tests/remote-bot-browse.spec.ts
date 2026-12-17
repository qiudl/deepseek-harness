import { afterEach, describe, expect, it, vi } from 'vitest'
import { installRemoteBotBrowse } from '../src/remote-bot-browse.ts'

const methods = ['bot/roster', 'bot/chat', 'bot/rooms', 'bot/room-history']
const name = '__DSH_BOT_BROWSE__'
interface RemoteBotBrowseBridge {
  available: boolean
  main?: (signal: AbortSignal) => Promise<unknown>
  history?: (roomId: string, afterSeq: number, signal: AbortSignal) => Promise<unknown>
  send?: unknown
}
interface RpcBody {
  method: string
  rpcId: string
  payload: { args: unknown }
}
function browser(): EventTarget {
  const scope = new EventTarget()
  vi.stubGlobal('window', scope)
  return scope
}
function readBridge(scope: EventTarget): RemoteBotBrowseBridge {
  return Reflect.get(scope, name) as RemoteBotBrowseBridge
}
afterEach(() => vi.unstubAllGlobals())

describe('verified remote Bot browse capability', () => {
  it('offers fixed read operations and correlates their replies', async () => {
    const scope = browser()
    const requests: unknown[] = []
    await installRemoteBotBrowse(async (path, init) => {
      if (path === '/__bot_browse__') return Response.json({ schema: 'dsh-bot-browse/v1', methods })
      const rawBody = typeof init?.body === 'string' ? init.body : ''
      const data = JSON.parse(rawBody) as RpcBody
      requests.push([path, data.method, data.payload.args])
      return Response.json({ type: 'server-response', rpcId: data.rpcId, result: { ok: true, value: { messages: [] } } })
    })
    const bridge = readBridge(scope)
    expect(bridge.available).toBe(true)
    expect(bridge.history).toBeTypeOf('function')
    await expect(bridge.history!('room-1', 9, new AbortController().signal)).resolves.toEqual({ messages: [] })
    expect(requests).toEqual([['/api/bot/room-history', 'bot/room-history', { roomId: 'room-1', afterSeq: 9, limit: 20 }]])
    expect(bridge.send).toBeUndefined()
  })

  it('leaves an explicit unavailable state for old or incompatible parents', async () => {
    const scope = browser()
    await installRemoteBotBrowse(async () => Response.json({ schema: 'dsh-bot-browse/v1', methods: [...methods, 'bot/send'] }))
    expect(readBridge(scope)).toEqual({ available: false })
  })

  it('aborts an in-flight Host read when the frame closes', async () => {
    const scope = browser()
    let requested: (() => void) | undefined
    const started = new Promise<void>((resolve) => { requested = resolve })
    await installRemoteBotBrowse(async (path) => {
      if (path === '/__bot_browse__') return Response.json({ schema: 'dsh-bot-browse/v1', methods })
      requested?.()
      return await new Promise<Response>(() => {})
    })
    const bridge = readBridge(scope)
    const pending = bridge.main!(new AbortController().signal)
    await started
    scope.dispatchEvent(new Event('pagehide'))
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(Reflect.has(scope, name)).toBe(false)
  })
})
