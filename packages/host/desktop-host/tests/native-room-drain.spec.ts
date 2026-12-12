import { createServer, type RequestListener } from 'node:http'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { expect, it, onTestFinished, vi } from 'vitest'
import { NativeRoomDrain } from '../src/native-room-drain.ts'
import { HostAuthorityError } from '../src/types.ts'
import { DesktopHost } from '../src/desktop-host.ts'
import { ProfileRegistry } from '../src/profile-registry.ts'
import { UnixHostServer, UnixHostClient } from '../src/unix-transport.ts'
import { acquireSingleHostLock } from '../src/single-instance.ts'
import { registryFileFixture } from './registry-file-fixture.ts'
import { parseHostBoundBotRoomsRead, parseHostBoundBotRoomsTarget } from '@deepseek-ai/dsh-host-control-protocol'
import { handleDesktopBoundBotRoomsRequest } from '../../../bundle/web-app/src/desktop-bound-bot-rooms.ts'
import { handleDesktopNativeRoomRequest } from '../../../bundle/web-app/src/desktop-native-room.ts'
import { handleDesktopNativeRoomRetirementRequest } from '../../../bundle/web-app/src/desktop-native-room-retirement.ts'
import { handleDesktopNativeRoomOperationRequest } from '../../../bundle/web-app/src/desktop-native-room-operations.ts'

const token = 'A'.repeat(43)
const join = { operation: 'join', room_id: 'room', group_id: '10000000-0000-4000-8000-000000000001',
  member_id: '20000000-0000-4000-8000-000000000002', cycle: 1, project_id: 'project', agent_id: 'agent', name: 'Twin' }
const commands = [
  { route: '/inventory', target: { bot_id: 'operator', limit: 1, cursor: null } },
  { route: '/prepare', target: { room_id: 'room' } },
  { route: '/retire', target: join },
  { route: '/project', target: join },
]

async function readJson(response: Response): Promise<unknown> {
  const value: unknown = await response.json()
  return value
}

it.each(['caller cancellation', 'worker stop'])('clears preparation after %s without submitting it', async (reason) => {
  const preparation = Promise.withResolvers<string>()
  const acknowledge = Promise.withResolvers<boolean>()
  const cleared = Promise.withResolvers<string>()
  let submitted = false
  const server = createServer((req, res) => {
    const prepare = req.headers['x-dsh-native-prepare']
    const settle = req.headers['x-dsh-native-settlement']
    if (typeof prepare === 'string') {
      preparation.resolve(prepare)
      void acknowledge.promise.then(() => res.writeHead(204, { 'x-dsh-native-prepared': prepare }).end())
    } else if (typeof settle === 'string') {
      cleared.resolve(settle)
      res.writeHead(204, { 'x-dsh-native-settled': settle }).end()
    } else {
      submitted = true
      res.writeHead(500).end()
    }
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('missing owned listener')
  const exited = new AbortController()
  const caller = new AbortController()
  let stopped = false
  onTestFinished(async () => {
    acknowledge.resolve(true)
    exited.abort()
    server.closeAllConnections()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  })
  const drain = new NativeRoomDrain()
  const result = drain.run({ origin: `http://127.0.0.1:${address.port}`, token,
    signal: caller.signal, exited: exited.signal, stopped: () => stopped, cancelUnsettledRequest: true },
  post => post('/operations', {}))
  const nonce = await preparation.promise
  const rejection = reason === 'caller cancellation'
    ? expect(result).rejects.toMatchObject({ name: 'AbortError' })
    : expect(result).rejects.toMatchObject({ code: 'unavailable' })
  if (reason === 'caller cancellation') {
    caller.abort()
    await rejection
  } else stopped = true
  acknowledge.resolve(true)
  expect(await cleared.promise).toBe(nonce)
  await rejection
  expect(submitted).toBe(false)
})

it('retains unacknowledged preparation slots until the Worker deadline expires', async () => {
  const prepared = Promise.withResolvers<undefined>()
  const deadlines = new Map<string, bigint>()
  let requests: Promise<void>[] = []
  let submitted = 0, preparationBodyBytes = 0
  const server = createServer((req, res) => {
    if (req.url === '/active-peer') {
      res.setHeader('x-dsh-native-settled', String(req.headers['x-dsh-native-drain']))
      res.end('{"state":"verified"}')
      return
    }
    const deadline = req.headers['x-dsh-native-prepare-until']
    const route = req.url
    if (route && typeof deadline === 'string' && typeof req.headers['x-dsh-native-prepare'] === 'string') {
      req.on('data', (chunk: Buffer) => { preparationBodyBytes += chunk.length })
      req.once('end', () => {
        deadlines.set(route, BigInt(deadline))
        res.writeHead(429).end()
        if (deadlines.size === 8) prepared.resolve(undefined)
      })
      return
    }
    submitted++
    res.writeHead(500).end()
  })
  const exited = new AbortController()
  onTestFinished(async () => {
    prepared.resolve(undefined)
    exited.abort()
    server.closeAllConnections()
    await Promise.allSettled(requests)
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('missing owned listener')
  const worker = { origin: `http://127.0.0.1:${address.port}`, token, exited: exited.signal,
    stopped: () => false, signal: new AbortController().signal }
  const drain = new NativeRoomDrain()
  requests = Array.from({ length: 8 }, async (_, index) => {
    const route = `/unacknowledged-prepare/${index}`
    await expect(drain.run({ ...worker, cancelUnsettledRequest: true }, post => post(route, {})))
      .rejects.toMatchObject({ code: 'busy' })
    const deadline = deadlines.get(route)
    if (deadline === undefined) throw Error('missing Worker preparation deadline')
    expect(process.hrtime.bigint()).toBeGreaterThanOrEqual(deadline)
  })
  const results = Promise.allSettled(requests)
  await Promise.race([prepared.promise, results])
  expect(deadlines.size).toBe(8)
  const peer = () => drain.run(worker, async post => readJson(await post('/active-peer', {})))
  const firstDeadline = [...deadlines.values()].reduce((first, deadline) => deadline < first ? deadline : first)
  let capacityChecks = 0
  while (process.hrtime.bigint() < firstDeadline - 50_000_000n) {
    await expect(peer()).rejects.toMatchObject({ code: 'busy' })
    capacityChecks++
    await wait(100)
  }
  expect(capacityChecks).toBeGreaterThan(1)
  expect(await results).toEqual(Array.from({ length: 8 }, () => ({ status: 'fulfilled', value: undefined })))
  expect(exited.signal.aborted).toBe(false)
  expect(submitted).toBe(0)
  expect(preparationBodyBytes).toBe(0)
  await expect(peer()).resolves.toEqual({ state: 'verified' })
}, 20_000)

it('reuses capacity after the original worker reports settlement while its listener is gone', async () => {
  const subscriptions = new Map<string, () => void>()
  const server = createServer((req, res) => {
    const prepared = req.headers['x-dsh-native-prepare']
    if (typeof prepared === 'string') {
      res.writeHead(204, { 'x-dsh-native-prepared': prepared }).end()
    } else if (req.url === '/active-peer') {
      res.setHeader('x-dsh-native-settled', String(req.headers['x-dsh-native-drain']))
      res.end('{"state":"verified"}')
    } else res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('missing owned listener')
  const exited = new AbortController()
  onTestFinished(async () => {
    exited.abort()
    server.closeAllConnections()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  })
  const worker = { origin: `http://127.0.0.1:${address.port}`, token, exited: exited.signal,
    stopped: () => false, signal: new AbortController().signal }
  const drain = new NativeRoomDrain()
  for (let index = 0; index < 8; index += 1) {
    await expect(drain.run({ ...worker, cancelUnsettledRequest: true,
      subscribeSettlement: (nonce, callback) => {
        subscriptions.set(nonce, callback)
        return () => { subscriptions.delete(nonce) }
      },
    }, post => post('/closed-profile', {}))).rejects.toMatchObject({ code: 'upgrade_required' })
  }
  expect(subscriptions.size).toBe(8)
  const peer = () => drain.run(worker, async post => readJson(await post('/active-peer', {})))
  await expect(peer()).rejects.toMatchObject({ code: 'busy' })
  for (const settle of subscriptions.values()) settle()
  expect(subscriptions.size).toBe(0)
  await expect(peer()).resolves.toEqual({ state: 'verified' })
})

it('keeps an early Worker settlement when the original HTTP reply has no receipt', async () => {
  const subscriptions = new Map<string, () => void>()
  let completed = 0, settlementPolls = 0
  const origin = await listener((req, res) => {
    const prepared = req.headers['x-dsh-native-prepare']
    if (typeof prepared === 'string') {
      res.writeHead(204, { 'x-dsh-native-prepared': prepared }).end()
      return
    }
    if (req.headers['x-dsh-native-settlement']) {
      settlementPolls++
      res.writeHead(409).end()
      return
    }
    const nonce = req.headers['x-dsh-native-drain']
    const settle = typeof nonce === 'string' ? subscriptions.get(nonce) : undefined
    if (!settle) { res.writeHead(409).end(); return }
    settle()
    completed++
    res.writeHead(200).end('{"state":"verified"}')
  })
  const exited = new AbortController(), drain = new NativeRoomDrain()
  onTestFinished(() => { exited.abort() })
  const worker = { origin, token, exited: exited.signal, stopped: () => false,
    signal: new AbortController().signal, cancelUnsettledRequest: true,
    subscribeSettlement: (nonce: string, callback: () => void) => {
      subscriptions.set(nonce, callback)
      return () => { subscriptions.delete(nonce) }
    },
  }
  for (let index = 0; index < 9; index++) {
    await expect(drain.run(worker, post => post('/operations', {}))).rejects.toMatchObject({ code: 'upgrade_required' })
    expect(subscriptions.size).toBe(0)
  }
  expect(completed).toBe(9)
  expect(settlementPolls).toBe(0)
})

async function fixture() {
  const releases: (() => void)[] = [], starts: (() => void)[] = []
  const tasks: Promise<void>[] = [], operations: Promise<unknown>[] = []
  let active = 0, completed = 0, maxActive = 0
  const inspect = async (result: unknown) => {
    active++; maxActive = Math.max(maxActive, active)
    const gate = Promise.withResolvers<boolean>()
    releases.push(() =>{  gate.resolve(true) })
    starts.shift()?.()
    await gate.promise
    active--; completed++
    return result
  }
  const server = createServer((req, res) => {
    const task = req.url === '/inventory'
      ? handleDesktopBoundBotRoomsRequest(req, res, token, () => inspect({ state: 'bot_unavailable' }))
      : req.url === '/prepare'
        ? handleDesktopNativeRoomRequest(req, res, token, () => inspect(null))
        : req.url === '/retire'
          ? handleDesktopNativeRoomRetirementRequest(req, res, token, () => inspect({ state: 'left', left_room_seq: 0 }))
          : handleDesktopNativeRoomOperationRequest(req, res, token, () => inspect({ state: 'joined', joined_room_seq: 1 }))
    tasks.push(task)
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw Error('missing owned listener')
  const origin = `http://127.0.0.1:${address.port}`
  onTestFinished(async () => {
    for (const release of releases) release()
    await Promise.all(operations)
    await Promise.all(tasks)
    server.closeAllConnections()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  })
  return { origin, releases, operations, stats: () => ({ active, completed, maxActive }),
    nextStart: () => new Promise<void>(resolve => starts.push(resolve)) }
}

it('shares eight actual native operations across mixed routes and retains them after caller cancellation', async () => {
  const f = await fixture(), drain = new NativeRoomDrain(), exited = new AbortController()
  onTestFinished(() => { exited.abort() })
  const start = (index: number, controller: AbortController) => {
    const command = commands[index % commands.length]!
    const task = drain.run({ origin: f.origin, token, signal: controller.signal,
      exited: exited.signal, stopped: () => false }, async (post) => {
      const response = await post(command.route, command.target)
      const result: unknown = await response.json()
      controller.signal.throwIfAborted()
      return result
    }).catch((error: unknown) => error)
    f.operations.push(task)
    return task
  }
  for (let index = 0; index < 8; index++) {
    const controller = new AbortController(), started = f.nextStart()
    void start(index, controller)
    await started
    controller.abort()
  }
  expect(f.stats()).toEqual({ active: 8, completed: 0, maxActive: 8 })
  expect(await start(8, new AbortController())).toMatchObject({ code: 'busy' })
  f.releases[0]!()
  expect(await f.operations[0]).toMatchObject({ name: 'AbortError' })
  const started = f.nextStart()
  let replacement: Promise<unknown> = Promise.resolve(true)
  await vi.waitFor(async () => {
    replacement = start(9, new AbortController())
    expect(await Promise.race([started.then(() => 'admitted'), replacement])).toBe('admitted')
  })
  expect(f.stats()).toEqual({ active: 8, completed: 1, maxActive: 8 })
  for (const release of f.releases) release()
  await replacement
  await Promise.all(f.operations)
  expect(f.stats()).toEqual({ active: 0, completed: 9, maxActive: 8 })
})

it('ends caller waiting immediately while an admitted service ignores cancellation', async () => {
  const f = await fixture(), drain = new NativeRoomDrain(), exited = new AbortController()
  onTestFinished(() => { exited.abort() })
  for (let index = 0; index < 8; index++) {
    const controller = new AbortController(), started = f.nextStart()
    const pending = drain.run({ origin: f.origin, token, signal: controller.signal, exited: exited.signal,
      stopped: () => false }, async post => readJson(await post('/prepare', commands[1]!.target)))
    const observed = pending.catch((error: unknown) => error)
    f.operations.push(observed)
    await started
    controller.abort()
    expect(await observed).toMatchObject({ name: 'AbortError' })
  }
  expect(f.stats()).toEqual({ active: 8, completed: 0, maxActive: 8 })
  await expect(drain.run({ origin: f.origin, token, signal: new AbortController().signal,
    exited: exited.signal, stopped: () => false }, post => post('/forbidden', {})))
    .rejects.toMatchObject({ code: 'busy' })
})

async function listener(handler: RequestListener) {
  const server = createServer(handler)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw Error('missing owned listener')
  return `http://127.0.0.1:${address.port}`
}

it.each([{ status: 429, error: 'busy' }, { status: 204, error: 'upgrade_required' }])(
  'never submits without an acknowledged original reservation ($status)', async ({ status, error }) => {
    let now = 1_000_000_000n, preparations = 0
    const clock = vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => now)
    onTestFinished(() => { clock.mockRestore() })
    const origin = await listener((req, res) => {
      const until = req.headers['x-dsh-native-prepare-until']
      if (typeof until !== 'string') { res.writeHead(500).end(); return }
      preparations++
      now = BigInt(until)
      const headers = status === 204 ? { 'x-dsh-native-prepared': 'unrelated-reservation' } : {}
      res.writeHead(status, headers).end()
    })
    const drain = new NativeRoomDrain(), exited = new AbortController()
    onTestFinished(() => { exited.abort() })
    const worker = { origin, token, exited: exited.signal, signal: new AbortController().signal,
      stopped: () => false, cancelUnsettledRequest: true }
    for (let index = 0; index < 9; index++) {
      await expect(drain.run(worker, post => post('/reserve', {}))).rejects.toMatchObject({ code: error })
    }
    expect(preparations).toBe(9)
  },
)

it('joins an abandoned preparation when its original Worker exits before the deadline', async () => {
  const requests: Array<{ prepare: unknown; submit: unknown }> = []
  const origin = await listener((req, res) => {
    requests.push({ prepare: req.headers['x-dsh-native-prepare'], submit: req.headers['x-dsh-native-drain'] })
    res.writeHead(429).end()
  })
  const exited = new AbortController()
  const subscriptions = new Set<string>()
  const drain = new NativeRoomDrain()
  const attempt = drain.run({
    origin, token, exited: exited.signal, signal: new AbortController().signal, stopped: () => false,
    cancelUnsettledRequest: true, subscribeSettlement: (nonce) => {
      subscriptions.add(nonce)
      return () => { subscriptions.delete(nonce) }
    },
  }, post => post('/reserve', {})).catch((error: unknown) => error)
  try {
    // The slot release and the deadline timer both observe the original Worker's exit.
    await vi.waitFor(() => { expect(getEventListeners(exited.signal, 'abort')).toHaveLength(2) })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.prepare).toBeTypeOf('string')
    expect(requests[0]?.submit).toBeUndefined()
    expect(subscriptions.size).toBe(1)
    exited.abort()
    expect(await attempt).toMatchObject({ code: 'busy' })
    expect(subscriptions.size).toBe(0)
    expect(getEventListeners(exited.signal, 'abort')).toEqual([])
  } finally {
    exited.abort()
    await attempt
  }
})

it('recovers capacity only after the captured worker returns the original settlement nonce', async () => {
  let settled = false
  const submitted = new Set<string>(), witnessed = new Set<string>()
  const origin = await listener((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return }
    const prepare = req.headers['x-dsh-native-prepare']
    const settlement = req.headers['x-dsh-native-settlement']
    if (typeof prepare === 'string') {
      res.writeHead(204, { 'x-dsh-native-prepared': prepare }).end()
    } else if (typeof settlement === 'string') {
      if (settled && submitted.has(settlement)) witnessed.add(settlement)
      res.writeHead(204, { 'x-dsh-native-settled': settled ? settlement : 'unrelated-reservation' }).end()
    } else if (req.url === '/accepted') {
      res.setHeader('x-dsh-native-settled', String(req.headers['x-dsh-native-drain']))
      res.end('{}')
    } else {
      submitted.add(String(req.headers['x-dsh-native-drain']))
      res.destroy()
    }
  })
  const drain = new NativeRoomDrain(), exited = new AbortController()
  onTestFinished(() => { exited.abort() })
  const worker = { origin, token, exited: exited.signal, signal: new AbortController().signal, stopped: () => false }
  for (let index = 0; index < 8; index++) {
    await expect(drain.run({ ...worker, cancelUnsettledRequest: true }, post => post('/lost', {})))
      .rejects.toMatchObject({ code: 'unavailable' })
  }
  expect(submitted.size).toBe(8)
  const peer = () => drain.run(worker, async post => readJson(await post('/accepted', {})))
  await expect(peer()).rejects.toMatchObject({ code: 'busy' })
  settled = true
  await vi.waitFor(() => { expect(witnessed).toEqual(submitted) }, { timeout: 5_000 })
  await vi.waitFor(async () => { await expect(peer()).resolves.toEqual({}) }, { timeout: 5_000 })
})

it('ends slow settlement polling when the original Worker reports its receipt', async () => {
  const subscriptions = new Map<string, () => void>()
  const polls: string[] = []
  const exited = new AbortController()
  let elapsed = 0
  const origin = await listener((req, res) => {
    const prepare = req.headers['x-dsh-native-prepare']
    const receipt = req.headers['x-dsh-native-settlement']
    if (typeof prepare === 'string') {
      res.writeHead(204, { 'x-dsh-native-prepared': prepare }).end()
    } else if (typeof receipt === 'string') {
      polls.push(receipt)
      elapsed = 36_000
      res.writeHead(409).end()
    } else {
      res.destroy()
    }
  })
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
  const requests = vi.spyOn(globalThis, 'fetch')
  const drain = new NativeRoomDrain()
  const attempt = drain.run({
    origin, token, exited: exited.signal, signal: new AbortController().signal, stopped: () => false,
    cancelUnsettledRequest: true, subscribeSettlement: (nonce, settled) => {
      subscriptions.set(nonce, settled)
      return () => { subscriptions.delete(nonce) }
    },
  }, post => post('/lost', {})).catch((error: unknown) => error)
  onTestFinished(async () => {
    exited.abort()
    requests.mockRestore()
    clock.mockRestore()
    await attempt
  })
  expect(await attempt).toMatchObject({ code: 'unavailable' })
  await vi.waitFor(() => {
    expect(polls).toHaveLength(1)
    expect(getEventListeners(exited.signal, 'abort')).toHaveLength(2)
  })
  const receipt = subscriptions.get(polls[0]!)
  expect(receipt).toBeTypeOf('function')
  receipt!()
  expect(subscriptions.size).toBe(0)
  await vi.waitFor(() => { expect(getEventListeners(exited.signal, 'abort')).toEqual([]) }, { timeout: 3_000 })
  expect(requests.mock.calls.filter(([, init]) => new Headers(init?.headers).has('x-dsh-native-settlement'))).toHaveLength(1)
  expect(polls).toHaveLength(1)
  expect(exited.signal.aborted).toBe(false)
})

it('retains missing, wrong and disconnected receipts until the original worker exits', async () => {
  let mode: 'missing' | 'wrong' | 'disconnect' | 'valid' = 'missing'
  let calls = 0
  const origin = await listener((req, res) => {
    calls++
    if (mode === 'disconnect') { res.destroy(); return }
    if (mode !== 'missing') res.setHeader('x-dsh-native-settled', mode === 'valid'
      ? String(req.headers['x-dsh-native-drain']) : 'wrong-operation')
    res.end('{}')
  })
  const drain = new NativeRoomDrain(), originalExit = new AbortController(), otherExit = new AbortController()
  const run = (exited = originalExit.signal) => drain.run({ origin, token,
    signal: new AbortController().signal, exited, stopped: () => false }, async (post) => {
    const response = await post('/native', {})
    return readJson(response)
  })
  for (let index = 0; index < 8; index++) {
    mode = index % 3 === 0 ? 'missing' : index % 3 === 1 ? 'wrong' : 'disconnect'
    await expect(run()).rejects.toMatchObject({ code: mode === 'disconnect' ? 'unavailable' : 'upgrade_required' })
  }
  expect(calls).toBe(8)
  otherExit.abort()
  await expect(run()).rejects.toMatchObject({ code: 'busy' })
  expect(calls).toBe(8)
  originalExit.abort()
  mode = 'valid'
  for (let index = 0; index < 12; index++) expect(await run(new AbortController().signal)).toEqual({})
  expect(calls).toBe(20)
})

it('releases valid terminal failures and malformed bodies without confusing them with unknown execution', async () => {
  let invalidBody = false
  const origin = await listener((req, res) => {
    res.setHeader('x-dsh-native-settled', String(req.headers['x-dsh-native-drain']))
    res.writeHead(invalidBody ? 200 : 422).end(invalidBody ? 'invalid JSON' : '{}')
  })
  const drain = new NativeRoomDrain(), exited = new AbortController()
  for (let index = 0; index < 12; index++) {
    invalidBody = index % 2 === 0
    await expect(drain.run({ origin, token, exited: exited.signal, signal: new AbortController().signal,
      stopped: () => false }, async (post) => {
      const response = await post('/native', {})
      if (!response.ok) throw new HostAuthorityError('unavailable')
      return readJson(response)
    })).rejects.toMatchObject({ code: 'unavailable' })
  }
})

it('checks cancellation and the captured worker before a later phase can send another request', async () => {
  let calls = 0
  const origin = await listener((req, res) => {
    calls++
    res.setHeader('x-dsh-native-settled', String(req.headers['x-dsh-native-drain']))
    res.end('{}')
  })
  const drain = new NativeRoomDrain(), exited = new AbortController()
  for (const reason of ['cancel', 'stop', 'exit'] as const) {
    const controller = new AbortController(), lifetime = new AbortController()
    let stopped = false
    await expect(drain.run({ origin, token, exited: lifetime.signal, signal: controller.signal,
      stopped: () => stopped }, async (post) => {
      await (await post('/first', {})).json()
      if (reason === 'cancel') controller.abort()
      else if (reason === 'exit') lifetime.abort()
      else stopped = true
      return post('/forbidden-second', {})
    })).rejects.toMatchObject(reason === 'cancel' ? { name: 'AbortError' } : { code: 'unavailable' })
  }
  expect(calls).toBe(3)
  for (const state of ['cancel', 'stop', 'exit'] as const) {
    const controller = new AbortController(), lifetime = new AbortController()
    if (state === 'cancel') controller.abort()
    if (state === 'exit') lifetime.abort()
    await expect(drain.run({ origin, token, signal: controller.signal, exited: lifetime.signal,
      stopped: () => state === 'stop' }, post => post('/forbidden-first', {})))
      .rejects.toMatchObject(state === 'cancel' ? { name: 'AbortError' } : { code: 'unavailable' })
  }
  expect(calls).toBe(3)
  expect(await drain.run({ origin, token, signal: new AbortController().signal, exited: exited.signal,
    stopped: () => false }, async post => readJson(await post('/after', {})))).toEqual({})
})

it('refuses a concurrent second service while preserving the original phase settlement', async () => {
  const started = Promise.withResolvers<boolean>(), release = Promise.withResolvers<boolean>()
  let calls = 0
  const origin = await listener((req, res) => {
    calls++; started.resolve(true)
    void release.promise.then(() => {
      res.setHeader('x-dsh-native-settled', String(req.headers['x-dsh-native-drain']))
      res.end('{}')
    })
  })
  onTestFinished(() => { release.resolve(true) })
  const drain = new NativeRoomDrain(), exited = new AbortController()
  expect(await drain.run({ origin, token, signal: new AbortController().signal, exited: exited.signal,
    stopped: () => false }, async (post) => {
    const original = post('/original', {})
    await started.promise
    await expect(post('/overlapping', {})).rejects.toMatchObject({ code: 'busy' })
    release.resolve(true)
    return readJson(await original)
  })).toEqual({})
  expect(calls).toBe(1)
})

it.each([undefined, 'cancelled'])('observes cancellation during operation admission: %s', async (reason) => {
  const controller = new AbortController(), exited = new AbortController(), drain = new NativeRoomDrain()
  await expect(drain.run({ origin: 'http://127.0.0.1:1', token, signal: controller.signal,
    exited: exited.signal, stopped: () => false }, async (post) => {
    controller.abort(reason)
    return post('/forbidden', {})
  })).rejects.toMatchObject(reason === undefined ? { name: 'AbortError' } : { code: 'unavailable' })
})

it.skipIf(process.platform === 'win32')('retains native capacity across real Unix socket cancellation and reconnection', async () => {
  const f = await fixture(), drain = new NativeRoomDrain(), exited = new AbortController()
  const root = mkdtempSync(joinPath(tmpdir(), 'dsh-native-drain-uds-')), clock = { now: () => 1000 }
  const registry = new ProfileRegistry({ root, deviceIndexKey: Buffer.alloc(32, 7), clock, ...registryFileFixture() })
  const account = { authorityEnvironmentId: randomUUID(), accountBindingHandle: 'owned-fixture', authorityBindingVersion: 1,
    issuer: 'https://accounts.example.test', subject: randomUUID(), keyHandle: 'fixture', unlockMaterial: Buffer.alloc(32, 9).toString('base64url') }
  const profile = await registry.registerAccount(account)
  const host = new DesktopHost({ registry, clock, runtimeGeneration: 5, ensureProfileWorker: async () => undefined,
    verifyAccountAccessToken: (value) => {
      if (value !== 'owned-fixture') throw Error('invalid fixture account token')
      return { issuer: account.issuer, subject: account.subject }
    } })
  const keys = generateKeyPairSync('ed25519'), uid = process.getuid!()
  const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url')
  const identity = { hostInstanceId: randomUUID(), installationId: randomUUID(), installationPublicKey: publicKey,
    installationPrivateKey: keys.privateKey, processNonce: 'A'.repeat(43), executableSignatureDigest: '1'.repeat(64), runtimeGeneration: 5, schemaGeneration: 1 }
  const ownership = await acquireSingleHostLock({ root, pid: process.pid, uid, processNonce: identity.processNonce })
  const socketPath = joinPath(root, 'host.sock'), clients: UnixHostClient[] = []
  const server = new UnixHostServer({ socketPath, ownership, expectedUid: uid, host, identity, now: clock.now,
    allowedDesktopExecutableDigests: new Set([identity.executableSignatureDigest]),
    attestPeer: async () => ({ uid, executableSignatureDigest: identity.executableSignatureDigest }),
    profilePersistenceGeneration: () => 1, listBoundBotRooms: (profileId, query, signal) => {
      expect(profileId).toBe(profile.profileId)
      return drain.run({ origin: f.origin, token, signal, exited: exited.signal, stopped: () => false },
        async post => parseHostBoundBotRoomsRead(await (await post('/inventory', query)).json()))
    } })
  onTestFinished(async () => {
    exited.abort()
    for (const client of clients) client.close()
    await server.close(); await ownership.release()
    rmSync(root, { recursive: true, force: true })
  })
  await server.start()
  const connect = async () => {
    const client = await UnixHostClient.connect({ socketPath, expectedUid: uid, trustedInstallationId: identity.installationId,
      trustedInstallationPublicKey: publicKey, trustedExecutableSignatureDigest: identity.executableSignatureDigest,
      attestPeer: async () => ({ uid, executableSignatureDigest: identity.executableSignatureDigest }), now: clock.now })
    clients.push(client)
    await client.ensureAccountProfile({ ...account, accountAccessToken: 'owned-fixture' })
    return client
  }
  const target = parseHostBoundBotRoomsTarget({ challenge_nonce: 'A'.repeat(43), expires_at: 2000,
    binding_id: randomUUID(), binding_generation: '1', bot_id: 'operator', limit: 1, cursor: null })
  for (let index = 0; index < 8; index++) {
    const client = await connect(), controller = new AbortController(), started = f.nextStart()
    const pending = client.listBoundBotRooms({ ...account, target, signal: controller.signal }).catch((error: unknown) => error)
    await started
    controller.abort()
    expect(await pending).toMatchObject({ name: 'AbortError' })
    expect(client.isConnected()).toBe(false)
  }
  const client = await connect()
  await expect(client.listBoundBotRooms({ ...account, target })).rejects.toMatchObject({ code: 'busy' })
  expect(f.stats()).toEqual({ active: 8, completed: 0, maxActive: 8 })
  f.releases[0]!()
  const started = f.nextStart()
  let replacement: Promise<unknown> = Promise.resolve(true)
  await vi.waitFor(async () => {
    replacement = client.listBoundBotRooms({ ...account, target }).catch((error: unknown) => error)
    expect(await Promise.race([started.then(() => 'admitted'), replacement])).toBe('admitted')
  })
  expect(f.stats()).toEqual({ active: 8, completed: 1, maxActive: 8 })
  for (const release of f.releases) release()
  expect(await replacement).toEqual({ state: 'bot_unavailable' })
})
