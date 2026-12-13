import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { DshWebProfileWorkerFactory, ProfileWorkerProcessFactory } from '../src/index.ts'
import type { ChildProcess } from 'node:child_process'
import type { ProfileWorkerHandle } from '../src/types.ts'

function fixture(source: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'dsh-worker-')), 'worker.mjs')
  writeFileSync(path, source, { mode: 0o700 })
  chmodSync(path, 0o700)
  return path
}

const spec = (root: string) => ({
  profileId: 'profile-1',
  profileRoot: root,
  credentialHandle: 'keychain:profile-1',
  pluginRoots: [join(root, 'plugins')],
  env: {},
})

class ControlledChild extends EventEmitter {
  readonly stderr = new PassThrough()
  readonly kill = () => true
  readonly send = (_message: unknown, callback: (error: Error | null) => void) => { callback(null); return true }
}

function controlledWebChild(): EventEmitter & {
  stdout: PassThrough
  stderr: PassThrough
  kill(signal?: string | number): boolean
} {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough
    stderr: PassThrough
    kill(signal?: string | number): boolean
  }
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = () => true
  return child
}

async function readyHandle(child: ControlledChild): Promise<ProfileWorkerHandle> {
  const factory = new ProfileWorkerProcessFactory({ executablePath: process.execPath, arguments: () => [] })
  const pending = (factory as unknown as { readyHandle(child: ChildProcess): Promise<ProfileWorkerHandle> })
    .readyHandle(child as unknown as ChildProcess)
  child.emit('message', { type: 'ready' })
  return await pending
}

describe('profile worker child process', () => {
  it('issues a private capability only to the managed Profile worker', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-private-twin-profile-'))
    const entry = join(root, 'worker.mjs')
    const responseClosed = join(root, 'main-bot-response-closed')
    const ticket = Buffer.alloc(32, 72).toString('base64url')
    const cookie = `dsh-auth-${'a'.repeat(43)}=v1.${'b'.repeat(8)}.${'c'.repeat(43)}; Max-Age=60; Path=/; Expires=Wed, 01 Jan 2031 00:00:00 GMT; HttpOnly; SameSite=Strict`
    writeFileSync(entry, `
      import { createServer } from 'node:http'
      import { writeFileSync } from 'node:fs'
      let mainBotRequests = 0
      const server = createServer(async (req, res) => {
        if (req.url === '/?token=fixture') return res.writeHead(303, { location: '/', 'set-cookie': ${JSON.stringify(cookie)} }).end()
        if (req.url !== '/internal/slark-private-twin') return res.writeHead(req.headers.cookie ? 200 : 401).end()
        const token = process.env.DSH_PROFILE_PRIVATE_TWIN_TOKEN
        if (!token || req.headers.authorization !== 'Bearer ' + token) return res.writeHead(403).end()
        const bytes = []
        for await (const chunk of req) bytes.push(chunk)
        const value = JSON.parse(Buffer.concat(bytes).toString())
        if (value.operation === 'claim' && Object.keys(value).length !== 1) return res.writeHead(400).end()
        if (value.operation === 'claim' && req.headers['x-dsh-slark-read'] === '1')
          return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ request: {
            operation: 'slark-read', ticket: ${JSON.stringify(ticket)}, botId: 'bot', sessionId: 'part',
            sourceMessageId: 'user', callId: 'call', rootCallId: 'call', name: 'channels.list', arguments: { project_id: 'project' } } }))
        if (value.operation === 'claim' && req.headers['x-dsh-receipt-recovery'] === '1')
          return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ request: {
            operation: 'read', ticket: ${JSON.stringify(ticket)}, receipt: ${JSON.stringify(ticket)}, botId: 'bot',
            sessionId: 'part', sourceMessageId: 'user', callId: 'call', rootCallId: 'call', receiptRecovery: true } }))
        if (value.operation === 'main-bot') {
          if (++mainBotRequests === 1) return res.writeHead(409).end()
          res.once('close', () => writeFileSync(${JSON.stringify(responseClosed)}, 'closed', { mode: 0o600 }))
          res.writeHead(501).write('legacy Worker does not implement main-bot')
          return
        }
        if (value.operation === 'finish' && value.result.state === 'unavailable')
          return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            completed: value.result.code === 'parent_rejected' && value.result.reason === 'main_bot_attestation_unavailable' }))
        if (value.operation === 'execution-session-prepare')
          return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            sessionId: value.receipt, presetId: 'private-workbench-turn' }))
        if (value.operation === 'execution-session-prompt')
          return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            accepted: value.content === 'private workbench' }))
        if (value.operation === 'execution-session-snapshot')
          return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ snapshot: {
            type: 'snapshot', header: { id: value.receipt, isSeeded: false, agentPreset: 'private-workbench-turn' },
            hasMore: false, records: [{ type: 'event', event: { type: 'assistant/message', seq: 4,
              data: { turn: 1, message: { content: [{ type: 'text', text: 'c'.repeat(90000) }] } } } }] } }))
        let execution
        if (value.operation === 'execution-bind')
          execution = { bound: true, tools: ['slark_personal_knowledge_read', 'slark_private_twin_workspace_create'] }
        if (value.operation === 'execution-claim')
          execution = { request: { ticket: ${JSON.stringify(ticket)}, name: 'slark_private_twin_workspace_create',
            arguments: { name: 'sample.txt', content: 'w'.repeat(12_000) } } }
        if (value.operation === 'execution-finish') execution = { completed: value.result.outcome === 'created' }
        if (value.operation === 'execution-release') execution = { released: true }
        const result = execution ?? (value.operation === 'claim' ? { request: { operation: 'read', ticket: ${JSON.stringify(ticket)},
          botId: 'bot', sessionId: 'part', sourceMessageId: 'user', callId: 'call', rootCallId: 'call', receipt: ${JSON.stringify(ticket)} } }
          : value.operation === 'check' || value.operation === 'execution-check' ? { current: value.ticket === ${JSON.stringify(ticket)} }
          : { completed: value.result.answer.length === 131072 })
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
      })
      server.listen(0, '127.0.0.1', () => {
        process.stdout.write('Profile worker initialized\\n' +
          'dsh web: http://127.0.0.1:' + server.address().port + '/?token=fixture\\n')
      })
    `, { mode: 0o600 })
    const options = { nodeExecutablePath: process.execPath, dshEntrypointPath: entry,
      ...(process.platform === 'darwin' ? {} : { attestListener: (pid: number, origin: string) => {
        process.kill(pid, 0)
        expect(new URL(origin).hostname).toBe('127.0.0.1')
        return Promise.resolve()
      } }),
    }
    const enabled = new DshWebProfileWorkerFactory({ ...options, enablePrivateTwin: true })
    const disabled = new DshWebProfileWorkerFactory(options)
    const workers: ProfileWorkerHandle[] = []
    onTestFinished(async () => {
      for (const worker of workers) { worker.abort(); await worker.done }
      rmSync(root, { recursive: true, force: true })
    })
    await expect(enabled.create({ ...spec(root), env: { DSH_PROFILE_PRIVATE_TWIN_TOKEN: ticket } }))
      .rejects.toMatchObject({ code: 'invalid_input' })
    const account = { ...spec(root), allowPrivateTwin: true as const }
    const ordinary = await disabled.create(account); workers.push(ordinary)
    expect(ordinary.operatePrivateTwin).toBeUndefined()
    const anonymous = await enabled.create(spec(root)); workers.push(anonymous)
    expect(anonymous.operatePrivateTwin).toBeUndefined()
    const worker = await enabled.create(account); workers.push(worker)
    const call = worker.operatePrivateTwin!
    const signal = new AbortController().signal
    const origin = worker.viewOrigin
    if (!origin) throw new Error('managed worker did not open an attested listener')
    await expect(fetch(new URL('/internal/slark-private-twin', origin), {
      method: 'POST', body: '{"operation":"claim"}',
    })).resolves.toMatchObject({ status: 403 })
    await expect(call({ operation: 'claim' }, signal)).resolves.toMatchObject({ request: { ticket, receipt: ticket } })
    await expect(call({ operation: 'claim', slarkRead: true }, signal)).resolves.toMatchObject({
      request: { operation: 'slark-read', ticket, name: 'channels.list', arguments: { project_id: 'project' } },
    })
    await expect(call({ operation: 'claim', receiptRecovery: true }, signal)).resolves.toMatchObject({
      request: { operation: 'read', ticket, receipt: ticket, receiptRecovery: true },
    })
    await expect(call({ operation: 'main-bot' }, signal)).resolves.toEqual({ unavailable: true })
    await expect(call({ operation: 'main-bot' }, signal)).resolves.toEqual({ unavailable: true })
    await vi.waitFor(() => { expect(readFileSync(responseClosed, 'utf8')).toBe('closed') })
    await expect(call({ operation: 'check', ticket }, signal)).resolves.toEqual({ current: true })
    await expect(call({ operation: 'finish', ticket, result: { state: 'replied', answer: '"'.repeat(131072) } }, signal))
      .resolves.toEqual({ completed: true })
    await expect(call({ operation: 'finish', ticket, result: { state: 'replied', answer: 'x'.repeat(131073) } }, signal)).rejects.toThrow()
    await expect(call({ operation: 'finish', ticket, result: { state: 'unavailable',
      code: 'parent_rejected', reason: 'main_bot_attestation_unavailable' } }, signal)).resolves.toEqual({ completed: true })
    const receipt = '875b290c-dcea-4dc0-8009-d38d8c3eec3d'
    await expect(call({ operation: 'execution-session-prepare', receipt }, signal))
      .resolves.toEqual({ sessionId: receipt, presetId: 'private-workbench-turn' })
    await expect(call({ operation: 'execution-session-prompt', receipt, content: 'private workbench' }, signal))
      .resolves.toEqual({ accepted: true })
    await expect(call({ operation: 'execution-session-snapshot', receipt }, signal))
      .resolves.toMatchObject({ snapshot: { type: 'snapshot', header: { id: receipt } } })
    await expect(call({ operation: 'execution-bind', receipt, presetId: 'private-workbench-turn', allowFile: true }, signal))
      .resolves.toMatchObject({ bound: true })
    await expect(call({ operation: 'execution-claim', receipt }, signal)).resolves.toEqual({
      request: { ticket, name: 'slark_private_twin_workspace_create', arguments: { name: 'sample.txt', content: 'w'.repeat(12_000) } },
    })
    await expect(call({ operation: 'execution-check', receipt, ticket }, signal)).resolves.toEqual({ current: true })
    await expect(call({ operation: 'execution-finish', receipt, ticket, result: { outcome: 'created' } }, signal))
      .resolves.toEqual({ completed: true })
    await expect(call({ operation: 'execution-release', receipt }, signal)).resolves.toEqual({ released: true })
    worker.abort()
    await expect(call({ operation: 'claim' }, signal)).rejects.toMatchObject({ code: 'stale' })
    await worker.done
    await expect(call({ operation: 'claim' }, signal)).rejects.toThrow()
  })

  it('discards a legacy Main Bot response if the worker stops before the reply is processed', async () => {
    const factory = new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath, dshEntrypointPath: process.execPath,
    })
    const privateTwinOperation = Reflect.get(factory, 'privateTwinOperation') as (
      origin: string, token: string, command: { operation: 'main-bot' },
      signal: AbortSignal, stopped: () => boolean, exited: AbortSignal,
    ) => Promise<unknown>
    const cancel = vi.fn(() => Promise.reject(new Error('already closed')))
    let stopped = false
    const response = new Response(new ReadableStream({ cancel }), { status: 501 })
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => {
      stopped = true
      return Promise.resolve(response)
    })
    onTestFinished(() => { fetch.mockRestore() })

    await expect(privateTwinOperation.call(factory, 'http://127.0.0.1:1', 'fixture', { operation: 'main-bot' },
      new AbortController().signal, () => stopped, new AbortController().signal)).rejects.toMatchObject({ code: 'stale' })
    expect(fetch).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('projects document-relative plugin references to Host-root URLs for remote boot', async () => {
    const relative = `plugins/??${'a'.repeat(2700)}&rev=1`
    const absolute = `/${relative}`
    const boot = { injections: [
      { kind: 'script-src', placement: 'head', src: relative },
      { kind: 'global', name: '__DSH_BOOT__', value: {
        rev: 'r1', entries: [{ id: 'a', url: relative, rev: 'r1' }],
        batches: [{ phase: 'application', url: relative, rev: 'r1', entries: ['a'] }],
      } },
    ] }
    let servedBoot: unknown = boot
    const server = createServer((request, response) => {
      if (request.url === '/internal/desktop-remote-ui') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ value: servedBoot }))
      } else if (request.url === absolute) {
        response.writeHead(200, { 'content-type': 'text/javascript' }).end('registered();')
      } else response.writeHead(404).end()
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    onTestFinished(async () => { await new Promise<void>((resolve) => { server.close(() => { resolve() }) }) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected a loopback listener')
    const origin = `http://127.0.0.1:${address.port}`
    const factory = new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath, dshEntrypointPath: process.execPath,
    })
    const remoteUiRead = Reflect.get(factory, 'remoteUiRead') as (
      origin: string, token: string, endpoint: string, payload: object,
      signal: AbortSignal, stopped: () => boolean) => Promise<unknown>
    const remoteUiAssetRead = Reflect.get(factory, 'remoteUiAssetRead') as (
      origin: string, cookie: { name: string; value: string }, token: string,
      endpoint: 'asset/read' | 'asset/describe', payload: unknown, signal: AbortSignal, stopped: () => boolean,
      cache: { current?: { url: string; bytes: Buffer } }) => Promise<unknown>
    const signal = new AbortController().signal
    const projected = await remoteUiRead.call(factory, origin, 'token', 'boot/injections', { args: {} }, signal, () => false)
    expect(projected).toEqual({ injections: [
      { kind: 'script-src', placement: 'head', src: absolute },
      { kind: 'global', name: '__DSH_BOOT__', value: {
        rev: 'r1', entries: [{ id: 'a', url: absolute, rev: 'r1' }],
        batches: [{ phase: 'application', url: absolute, rev: 'r1', entries: ['a'] }],
      } },
    ] })
    await expect(remoteUiAssetRead.call(factory, origin, { name: 'cookie', value: 'private' }, 'token',
      'asset/describe', { args: { url: absolute } }, signal, () => false, {}))
      .resolves.toEqual({ sha256: createHash('sha256').update('registered();').digest('hex'), total: 13 })
    // Preserve invalid metadata for the downstream validator instead of inventing valid references.
    for (const malformed of [null, [], {}, { injections: null }, { injections: [
      null, {}, { kind: 'script-src', src: 42 },
      { kind: 'script-preload', src: '/plugins/already-rooted.js' },
      { kind: 'script-src', src: 'https://other.example/plugin.js' },
      { kind: 'global', name: 'other', value: {} },
      { kind: 'global', name: '__DSH_BOOT__', value: null },
      { kind: 'global', name: '__DSH_BOOT__', value: { entries: null, batches: null } },
      { kind: 'global', name: '__DSH_BOOT__', value: { entries: [null], batches: [null] } },
    ] }]) {
      servedBoot = malformed
      await expect(remoteUiRead.call(factory, origin, 'token', 'boot/injections', { args: {} }, signal, () => false))
        .resolves.toEqual(malformed)
    }
  })

  it('rejects malformed remote responses and stopped reads at the private Host boundary', async () => {
    let status = 200
    let value = JSON.stringify({ value: { items: [] } })
    const server = createServer((_request, response) => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(value)
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    onTestFinished(async () => { await new Promise<void>((resolve) => { server.close(() => { resolve() }) }) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected a loopback listener')
    const origin = `http://127.0.0.1:${address.port}`
    const factory = new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath, dshEntrypointPath: process.execPath,
    }) as unknown as {
      remoteSession(origin: string, token: string, command: object, signal: AbortSignal,
        stopped: () => boolean): Promise<unknown>
      remoteUiRead(origin: string, token: string, endpoint: string, payload: object,
        signal: AbortSignal, stopped: () => boolean): Promise<unknown>
    }
    const signal = new AbortController().signal
    const readers = [
      (stopped: () => boolean) => factory.remoteSession(origin, 'token', { operation: 'session.list' }, signal, stopped),
      (stopped: () => boolean) => factory.remoteUiRead(origin, 'token', 'session/list', { args: {} }, signal, stopped),
    ]
    for (const read of readers) {
      await expect(read(() => true)).rejects.toMatchObject({ code: 'unavailable' })
      status = 503
      await expect(read(() => false)).rejects.toMatchObject({ code: 'unavailable' })
      status = 200
      value = 'x'.repeat(512 * 1024 + 1)
      await expect(read(() => false)).rejects.toMatchObject({ code: 'unavailable' })
      value = 'not-json'
      await expect(read(() => false)).rejects.toMatchObject({ code: 'unavailable' })
      for (const malformed of ['null', '[]', '{}', '{"value":null,"extra":true}']) {
        value = malformed
        await expect(read(() => false)).rejects.toMatchObject({ code: 'unavailable' })
      }
      value = JSON.stringify({ value: { items: [] } })
      await expect(read(() => false)).resolves.toEqual({ items: [] })
    }
  })

  it('fences plugin asset reads to boot-injected scripts and a live Host lease', async () => {
    const asset = '/plugins/??a/client.js&rev=1'
    let bootValue: unknown = { injections: [{ kind: 'script-src', src: asset }] }
    const server = createServer((request, response) => {
      if (request.url === '/internal/desktop-remote-ui') {
        response.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ value: bootValue }))
      } else {
        response.writeHead(200, { 'content-type': 'text/javascript' }).end('registered();')
      }
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    onTestFinished(async () => { await new Promise<void>((resolve) => { server.close(() => { resolve() }) }) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected a loopback listener')
    const origin = `http://127.0.0.1:${address.port}`
    const factory = new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath, dshEntrypointPath: process.execPath,
    }) as unknown as {
      remoteUiAssetRead(origin: string, cookie: { name: string; value: string }, token: string,
        endpoint: 'asset/read' | 'asset/describe', payload: unknown, signal: AbortSignal, stopped: () => boolean,
        cache: { current?: { url: string; bytes: Buffer } }): Promise<unknown>
    }
    const signal = new AbortController().signal
    const read = (payload: unknown, stopped: () => boolean = () => false,
      cache: { current?: { url: string; bytes: Buffer } } = {}, selectedSignal = signal) =>
      factory.remoteUiAssetRead(origin, { name: 'cookie', value: 'private' }, 'token',
        'asset/read', payload, selectedSignal, stopped, cache)
    for (const payload of [null, {}, { args: null }, { args: { url: 'http://[', offset: 0 } }]) {
      await expect(read(payload)).rejects.toMatchObject({ code: 'invalid_input' })
    }
    bootValue = null
    await expect(read({ args: { url: asset, offset: 0 } })).rejects.toMatchObject({ code: 'unavailable' })
    bootValue = { injections: [] }
    await expect(read({ args: { url: asset, offset: 0 } })).rejects.toMatchObject({ code: 'invalid_input' })
    bootValue = { injections: [{ kind: 'script-src', src: asset }] }
    let calls = 0
    await expect(read({ args: { url: asset, offset: 0 } }, () => ++calls === 2))
      .rejects.toMatchObject({ code: 'unavailable' })
    calls = 0
    await expect(read({ args: { url: asset, offset: 0 } }, () => ++calls === 3))
      .rejects.toMatchObject({ code: 'unavailable' })
    const cache = { current: { url: asset, bytes: Buffer.from('registered();') } }
    calls = 0
    await expect(read({ args: { url: asset, offset: 0 } }, () => ++calls === 3, cache))
      .rejects.toMatchObject({ code: 'unavailable' })
    const aborted = new AbortController()
    calls = 0
    await expect(read({ args: { url: asset, offset: 0 } }, () => {
      if (++calls === 3) aborted.abort()
      return false
    }, cache, aborted.signal)).rejects.toMatchObject({ code: 'unavailable' })
    const originalFetch = globalThis.fetch
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const requestUrl = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
      if (requestUrl !== `${origin}${asset}`) return originalFetch(input, init)
      return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.error(new Error('asset stream failed')) },
        cancel() { throw new Error('cancel failed') },
      }), { status: 200, headers: { 'content-type': 'text/javascript' } }))
    })
    onTestFinished(() => { fetchSpy.mockRestore() })
    await expect(read({ args: { url: asset, offset: 0 } })).rejects.toThrow('asset stream failed')
  })

  it('rejects every malformed executable and Profile-owned launch field', async () => {
    expect(() => { new ProfileWorkerProcessFactory({ executablePath: 'node', arguments: () => [] }) }).toThrow()
    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const factory = new ProfileWorkerProcessFactory({ executablePath: process.execPath, arguments: () => ['--version'] })
    for (const invalid of [
      { ...spec(root), profileId: '' },
      { ...spec(root), profileId: 'p'.repeat(129) },
      { ...spec(root), profileRoot: 'relative' },
      { ...spec(root), credentialHandle: '' },
      { ...spec(root), credentialHandle: 'c'.repeat(513) },
      { ...spec(root), pluginRoots: ['relative'] },
    ]) {
      await expect(factory.create(invalid)).rejects.toMatchObject({ code: 'invalid_input' })
    }
  })

  it('rejects a child that exits, errors, or stays silent before exact readiness', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const silent = fixture('setInterval(() => {}, 1000)')
    const timed = new ProfileWorkerProcessFactory({
      executablePath: process.execPath, arguments: () => [silent], readyTimeoutMs: 25,
    })
    await expect(timed.create(spec(root))).rejects.toMatchObject({ code: 'unavailable' })

    const cleanExit = fixture('process.exit(0)')
    const exited = new ProfileWorkerProcessFactory({
      executablePath: process.execPath, arguments: () => [cleanExit], readyTimeoutMs: 25,
    })
    await expect(exited.create(spec(root))).rejects.toMatchObject({ code: 'unavailable' })

    const missing = new ProfileWorkerProcessFactory({
      executablePath: join(root, 'missing-node'), arguments: () => [], readyTimeoutMs: 100,
    })
    await expect(missing.create(spec(root))).rejects.toThrow()
  })

  it('ignores malformed IPC messages and force-kills a ready child that refuses shutdown', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const script = fixture(`
      process.send(null)
      process.send([])
      process.send({ type: 'ready', extra: true })
      process.send({ type: 'ready' })
      process.on('message', () => {})
      process.on('SIGTERM', () => {})
      setInterval(() => {}, 1000)
    `)
    const factory = new ProfileWorkerProcessFactory({
      executablePath: process.execPath, arguments: () => [script], abortTimeoutMs: 25,
    })
    const worker = await factory.create(spec(root))
    worker.abort()
    worker.abort()
    await expect(worker.done).resolves.toBeUndefined()
    worker.abort()
  })

  it('falls back to SIGTERM when a ready child closes its IPC channel', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const script = fixture(`
      process.send({ type: 'ready' }, () => {
        process.disconnect()
        setInterval(() => {}, 1000)
      })
    `)
    const factory = new ProfileWorkerProcessFactory({ executablePath: process.execPath, arguments: () => [script] })
    const worker = await factory.create(spec(root))
    await new Promise(resolve => setTimeout(resolve, 25))
    worker.abort()
    await expect(worker.done).resolves.toBeUndefined()
  })

  it('settles done once when child error and exit events arrive out of order', async () => {
    const exited = new ControlledChild()
    const clean = await readyHandle(exited)
    exited.emit('exit', 0, null)
    exited.emit('error', new Error('late error'))
    await expect(clean.done).resolves.toBeUndefined()

    const errored = new ControlledChild()
    const failed = await readyHandle(errored)
    const rejection = expect(failed.done).rejects.toThrow('first error')
    errored.emit('error', new Error('first error'))
    errored.emit('exit', 1, null)
    await rejection
  })

  it('starts with a scrubbed explicit environment and reaches quiescence on abort', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-'))
    const script = fixture(`
      if (process.env.DSH_TEST_SECRET) process.exit(91)
      if (process.cwd() !== process.env.DSH_PROFILE_ROOT) process.exit(92)
      process.send({ type: 'ready' })
      process.on('message', message => { if (message?.type === 'shutdown') process.exit(0) })
    `)
    process.env.DSH_TEST_SECRET = 'must-not-leak'
    try {
      const factory = new ProfileWorkerProcessFactory({ executablePath: process.execPath, arguments: () => [script] })
      const worker = await factory.create(spec(root))
      worker.closeNotifications()
      worker.abort()
      await expect(worker.done).resolves.toBeUndefined()
    } finally {
      delete process.env.DSH_TEST_SECRET
    }
  })

  it('reports an unexpected child crash instead of treating it as a clean shutdown', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-'))
    const script = fixture(`
      process.send({ type: 'ready' })
      setTimeout(() => process.exit(73), 20)
    `)
    const factory = new ProfileWorkerProcessFactory({ executablePath: process.execPath, arguments: () => [script] })
    const worker = await factory.create(spec(root))
    await expect(worker.done).rejects.toThrow('73')
  })

  it('rejects attempts to override reserved Profile isolation variables', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-'))
    const factory = new ProfileWorkerProcessFactory({ executablePath: process.execPath, arguments: () => ['--version'] })
    await expect(factory.create({ ...spec(root), env: { DSH_PROFILE_ROOT: '/tmp/attacker' } }))
      .rejects.toMatchObject({ code: 'invalid_input' })
  })
})

describe('dsh web Profile worker', () => {
  it('passes only the configured pnpm entrypoint to the Slark worker', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-web-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const executable = fixture(`
      import { writeFileSync } from 'node:fs'
      writeFileSync('worker-env.json', JSON.stringify({ pnpm: process.env.DSH_PROFILE_PNPM_ENTRYPOINT,
        embedded: process.env.DSH_SLARK_EMBEDDED, path: process.env.PATH }))
    `)
    const factory = new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath, dshEntrypointPath: executable,
      pnpmEntrypointPath: join(root, 'pnpm.mjs'),
    })
    await expect(factory.create(spec(root))).rejects.toMatchObject({ code: 'unavailable' })
    expect(JSON.parse(readFileSync(join(root, 'worker-env.json'), 'utf8'))).toEqual({
      pnpm: join(root, 'pnpm.mjs'), embedded: '1',
    })
  })

  it('refuses caller overrides of the private collaboration delivery token before launching a worker', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-web-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const factory = new DshWebProfileWorkerFactory({ nodeExecutablePath: process.execPath, dshEntrypointPath: process.execPath })
    await expect(factory.create({ ...spec(root), env: { DSH_PROFILE_DELIVERY_TOKEN: 'C'.repeat(43) } }))
      .rejects.toMatchObject({ code: 'invalid_input' })
  })
  it('rejects relative launch paths and non-ready or oversized child output', async () => {
    expect(() => new DshWebProfileWorkerFactory({
      nodeExecutablePath: 'node', dshEntrypointPath: process.execPath,
    })).toThrow(expect.objectContaining({ code: 'invalid_input' }))
    expect(() => new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath, dshEntrypointPath: 'worker.mjs',
    })).toThrow(expect.objectContaining({ code: 'invalid_input' }))
    expect(() => new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath, dshEntrypointPath: process.execPath,
      pnpmEntrypointPath: 'pnpm.mjs',
    })).toThrow(expect.objectContaining({ code: 'invalid_input' }))

    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-web-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const malformed = new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath,
      dshEntrypointPath: fixture("console.log('dsh web: http://localhost:4123'); setInterval(() => {}, 1000)"),
      attestListener: async () => undefined,
      readyTimeoutMs: 250,
    })
    await expect(malformed.create(spec(root))).rejects.toMatchObject({ code: 'unavailable' })

    const oversized = new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath,
      dshEntrypointPath: fixture("process.stdout.write('x'.repeat(70 * 1024)); setInterval(() => {}, 1000)"),
      attestListener: async () => undefined,
      readyTimeoutMs: 1_000,
    })
    await expect(oversized.create(spec(root))).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('kills a child without a usable PID or stdout before accepting readiness', async () => {
    const signals: (string | number | undefined)[] = []
    const child = {
      pid: undefined,
      stdout: null,
      kill: (signal?: string | number) => { signals.push(signal); return true },
    } as unknown as ChildProcess
    const factory = new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath, dshEntrypointPath: process.execPath,
    })
    const waitForOrigin = (factory as unknown as {
      waitForOrigin(child: ChildProcess): Promise<unknown>
    }).waitForOrigin.bind(factory)
    await expect(waitForOrigin(child)).rejects.toMatchObject({ code: 'unavailable' })
    expect(signals).toEqual(['SIGKILL'])
  })

  it('settles Web worker handles once across error, exit, and forced abort paths', async () => {
    const factory = new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath, dshEntrypointPath: process.execPath, abortTimeoutMs: 10,
    })
    const handle = (factory as unknown as {
      handle(
        child: ChildProcess,
        origin: string,
        cookie: { readonly name: string; readonly value: string },
        generation: number,
      ): ProfileWorkerHandle
    }).handle.bind(factory)
    const cookie = { name: 'dsh-auth-fixture', value: 'v1.fixture.fixture' }
    const errored = controlledWebChild()
    const failed = handle(errored as unknown as ChildProcess, 'http://127.0.0.1:1', cookie, 1)
    const failure = expect(failed.done).rejects.toThrow('worker error')
    errored.emit('error', new Error('worker error'))
    errored.emit('exit', 1, null)
    await failure

    const crashed = controlledWebChild()
    const unexpected = handle(crashed as unknown as ChildProcess, 'http://127.0.0.1:2', cookie, 2)
    crashed.emit('exit', 73, 'SIGABRT')
    await expect(unexpected.done).rejects.toThrow('73')

    const clean = controlledWebChild()
    const completed = handle(clean as unknown as ChildProcess, 'http://127.0.0.1:3', cookie, 3)
    clean.emit('exit', 0, null)
    clean.emit('error', new Error('late error'))
    await expect(completed.done).resolves.toBeUndefined()
    completed.abort()

    const signals: (string | number | undefined)[] = []
    const stubborn = controlledWebChild()
    stubborn.kill = (signal) => { signals.push(signal); return true }
    const stopped = handle(stubborn as unknown as ChildProcess, 'http://127.0.0.1:4', cookie, 4)
    stopped.abort()
    stopped.abort()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    stubborn.emit('exit', null, 'SIGKILL')
    await expect(stopped.done).resolves.toBeUndefined()

    let forceKill!: () => void
    const setTimer = vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce((callback) => {
      forceKill = callback
      return 1 as unknown as NodeJS.Timeout
    })
    const clearTimer = vi.spyOn(globalThis, 'clearTimeout').mockImplementationOnce(() => undefined)
    try {
      const raceSignals: (string | number | undefined)[] = []
      const raced = controlledWebChild()
      raced.kill = (signal) => { raceSignals.push(signal); return true }
      const racedStop = handle(raced as unknown as ChildProcess, 'http://127.0.0.1:5', cookie, 5)
      racedStop.abort()
      raced.emit('exit', 0, null)
      await expect(racedStop.done).resolves.toBeUndefined()
      forceKill()
      expect(raceSignals).toEqual(['SIGTERM'])
    } finally {
      setTimer.mockRestore()
      clearTimer.mockRestore()
    }
  })

  it('validates every model worker response before returning it to the Host', async () => {
    const factory = new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath, dshEntrypointPath: process.execPath,
    })
    const handle = (factory as unknown as {
      handle(
        child: ChildProcess,
        origin: string,
        cookie: { readonly name: string; readonly value: string },
        generation: number,
        modelToken: string,
      ): ProfileWorkerHandle
    }).handle.bind(factory)
    const cookie = { name: 'dsh-auth-fixture', value: 'v1.fixture.fixture' }
    const controlled = controlledWebChild()
    const worker = handle(controlled as unknown as ChildProcess, 'http://127.0.0.1:1', cookie, 1, 'A'.repeat(43))
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const generate = (text = 'question') => worker.generateText!(text, new AbortController().signal)
    try {
      fetchMock.mockResolvedValueOnce(new Response('x'.repeat(17_409), { status: 200 }))
      await expect(generate()).rejects.toMatchObject({ code: 'unavailable' })
      fetchMock.mockResolvedValueOnce(new Response('{', { status: 200 }))
      await expect(generate()).rejects.toMatchObject({ code: 'unavailable' })
      for (const value of [null, [], 'text']) {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(value), { status: 200 }))
        await expect(generate()).rejects.toMatchObject({ code: 'unavailable' })
      }
      for (const code of [
        'invalid_input', 'no_default_model', 'missing_credential', 'provider_failed', 'cancelled', 'timeout',
        'response_too_large',
      ] as const) {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: code }), { status: 422 }))
        await expect(generate()).rejects.toMatchObject({ code })
      }
      fetchMock.mockResolvedValueOnce(new Response('{"error":"private"}', { status: 422 }))
      await expect(generate()).rejects.toMatchObject({ code: 'unavailable' })
      for (const value of [
        { provider: 1, model: 'm', text: 'a' },
        { provider: ' ', model: 'm', text: 'a' },
        { provider: 'p'.repeat(257), model: 'm', text: 'a' },
        { provider: 'p', model: 1, text: 'a' },
        { provider: 'p', model: ' ', text: 'a' },
        { provider: 'p', model: 'm'.repeat(257), text: 'a' },
        { provider: 'p', model: 'm', text: 1 },
        { provider: 'p', model: 'm', text: ' ' },
        { provider: 'p', model: 'm', text: 'a'.repeat(16_385) },
        { provider: 'p', model: 'm', text: 'a', extra: true },
      ]) {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(value), { status: 200 }))
        await expect(generate()).rejects.toMatchObject({ code: 'unavailable' })
      }
      fetchMock.mockResolvedValueOnce(new Response('{"provider":"p","model":"m","text":"answer"}', { status: 200 }))
      await expect(generate()).resolves.toEqual({ provider: 'p', model: 'm', text: 'answer' })
      const lastCall = fetchMock.mock.lastCall
      expect(lastCall?.[0]).toBe('http://127.0.0.1:1/internal/desktop-model-text')
      expect(lastCall?.[1]?.method).toBe('POST')
      expect(lastCall?.[1]?.headers).toMatchObject({ authorization: `Bearer ${'A'.repeat(43)}` })
      expect(lastCall?.[1]?.body).toBe('{"text":"question"}')
      expect(lastCall?.[1]?.signal).toBeInstanceOf(AbortSignal)
    } finally {
      fetchMock.mockRestore()
      worker.abort()
      controlled.emit('exit', 0, null)
      await worker.done
    }

    const stoppedChild = controlledWebChild()
    const stopped = handle(stoppedChild as unknown as ChildProcess, 'http://127.0.0.1:2', cookie, 2, 'B'.repeat(43))
    stopped.abort()
    await expect(stopped.generateText?.('question', new AbortController().signal))
      .rejects.toMatchObject({ code: 'unavailable' })
    stoppedChild.emit('exit', 0, null)
    await stopped.done

    const settledChild = controlledWebChild()
    const settled = handle(settledChild as unknown as ChildProcess, 'http://127.0.0.1:3', cookie, 3, 'C'.repeat(43))
    settledChild.emit('exit', 0, null)
    await settled.done
    await expect(settled.generateText?.('question', new AbortController().signal))
      .rejects.toMatchObject({ code: 'unavailable' })
  })

  it.runIf(process.platform !== 'darwin')('fails closed when the default macOS listener attestor is unavailable', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-web-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const executable = fixture(`#!${process.execPath}
      import { createServer } from 'node:http'
      const server = createServer((_request, response) => response.end())
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address()
        console.log('dsh web: http://127.0.0.1:' + port + '/?token=fixture')
      })
      setInterval(() => {}, 1000)
    `)
    const factory = new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath, dshEntrypointPath: executable,
    })
    await expect(factory.create(spec(root))).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('rejects every invalid bootstrap exchange response', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-web-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const cookie = `dsh-auth-${'a'.repeat(43)}=v1.${'b'.repeat(8)}.${'c'.repeat(43)}; Max-Age=60; Path=/; Expires=Wed, 01 Jan 2031 00:00:00 GMT; HttpOnly; SameSite=Strict`
    const cases = [
      { bootstrapStatus: 200, location: '/', cookies: [cookie], anonymousStatus: 401, authorizedStatus: 200 },
      { bootstrapStatus: 303, location: '/wrong', cookies: [cookie], anonymousStatus: 401, authorizedStatus: 200 },
      { bootstrapStatus: 303, location: '/', cookies: [], anonymousStatus: 401, authorizedStatus: 200 },
      { bootstrapStatus: 303, location: '/', cookies: [cookie, cookie], anonymousStatus: 401, authorizedStatus: 200 },
      { bootstrapStatus: 303, location: '/', cookies: ['invalid'], anonymousStatus: 401, authorizedStatus: 200 },
      { bootstrapStatus: 303, location: '/', cookies: [cookie], anonymousStatus: 200, authorizedStatus: 200 },
      { bootstrapStatus: 303, location: '/', cookies: [cookie], anonymousStatus: 401, authorizedStatus: 401 },
    ]
    for (const responseCase of cases) {
      const executable = fixture(`#!${process.execPath}
        import { createServer } from 'node:http'
        const config = ${JSON.stringify(responseCase)}
        const server = createServer((request, response) => {
          const url = new URL(request.url, 'http://127.0.0.1')
          if (url.searchParams.has('token')) {
            const headers = { location: config.location }
            if (config.cookies.length > 0) headers['set-cookie'] = config.cookies
            response.writeHead(config.bootstrapStatus, headers)
          } else if (request.headers.cookie) response.writeHead(config.authorizedStatus)
          else response.writeHead(config.anonymousStatus)
          response.end()
        })
        server.listen(0, '127.0.0.1', () => {
          const { port } = server.address()
          console.log('dsh web: http://127.0.0.1:' + port + '/?token=fixture')
        })
        setInterval(() => {}, 1000)
      `)
      const factory = new DshWebProfileWorkerFactory({
        nodeExecutablePath: process.execPath, dshEntrypointPath: executable,
        attestListener: async () => undefined,
      })
      await expect(factory.create(spec(root))).rejects.toMatchObject({ code: 'unavailable' })
    }
  })

  it('returns only an attested origin from a real child and discards its access token', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-web-'))
    const executable = fixture(`#!${process.execPath}
      import { createServer } from 'node:http'
      const cookieName = 'dsh-auth-${'a'.repeat(43)}'
      const cookieValue = 'v1.${'b'.repeat(8)}.${'c'.repeat(43)}'
      let assetReads = 0
      const server = createServer(async (request, response) => {
        const url = new URL(request.url, 'http://127.0.0.1')
        if (url.pathname === '/flood' && request.headers.cookie === cookieName + '=' + cookieValue) {
          process.stdout.write('x'.repeat(1024 * 1024), () => {
            process.stderr.write('y'.repeat(1024 * 1024), () => response.end('drained'))
          })
          return
        }
        if (url.pathname === '/internal/desktop-workspace-model-selection') {
          if (request.headers.authorization !== 'Bearer ' + process.env.DSH_PROFILE_WORKSPACE_MODEL_TOKEN) {
            response.writeHead(403).end()
            return
          }
          const chunks = []
          for await (const chunk of request) chunks.push(chunk)
          const target = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          response.writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ ...target, provider: 'deepseek', model: 'chat',
              ...(target.session_id === 'bad' ? { api_key: 'private' } : {}) }))
          return
        }
        if (url.pathname === '/internal/desktop-model-text') {
          if (request.headers.authorization !== 'Bearer ' + process.env.DSH_PROFILE_MODEL_TOKEN) {
            response.writeHead(403).end()
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ provider: 'deepseek', model: 'chat', text: 'answer' }))
          return
        }
        if (url.pathname === '/internal/desktop-remote-session') {
          if (request.headers.authorization !== 'Bearer ' + process.env.DSH_PROFILE_REMOTE_SESSION_TOKEN) {
            response.writeHead(403).end()
            return
          }
          const body = await new Promise(resolve => {
            let body = ''
            request.on('data', chunk => { body += chunk })
            request.on('end', () => resolve(body))
          })
          if (body.includes('session.cancel')) {
            response.writeHead(409).end()
            return
          }
          if (body.includes('control.acquire')) {
            response.writeHead(429).end()
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ value: { items: [] } }))
          return
        }
        if (url.pathname === '/internal/desktop-collaboration-analysis') {
          if (request.headers.authorization !== 'Bearer ' + process.env.DSH_PROFILE_ANALYSIS_TOKEN) {
            response.writeHead(403).end()
            return
          }
          const chunks = []
          for await (const chunk of request) chunks.push(chunk)
          const command = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          const pins = JSON.parse(process.env.DSH_PROFILE_RUNTIME_ENTRY_ORIGINS)
          response.writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ value: { evidence: command.evidence, pins } }))
          return
        }
        if (url.pathname === '/internal/desktop-remote-ui') {
          if (request.headers.authorization !== 'Bearer ' + process.env.DSH_PROFILE_REMOTE_UI_TOKEN) {
            response.writeHead(403).end()
            return
          }
          const body = await new Promise(resolve => {
            let text = ''
            request.on('data', chunk => { text += chunk })
            request.on('end', () => resolve(JSON.parse(text)))
          })
          if (body.endpoint === 'boot/injections') {
            response.writeHead(200, { 'content-type': 'application/json' })
              .end(JSON.stringify({ value: { injections: [
                { kind: 'script-src', placement: 'head', src: '/plugins/??a/client.js&rev=1' },
                { kind: 'script-preload', src: '/plugins/??large/client.js&rev=1' },
                { kind: 'script-preload', src: '/plugins/??missing/client.js&rev=1' },
              ] } }))
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ value: { items: [] } }))
          return
        }
        if (url.pathname === '/internal/desktop-remote-ui-stream') {
          if (request.headers.authorization !== 'Bearer ' + process.env.DSH_PROFILE_REMOTE_UI_TOKEN) {
            response.writeHead(403).end()
            return
          }
          response.writeHead(200, { 'content-type': 'application/x-ndjson' })
            .end('{"type":"item","value":{"cursor":1}}\\n{"type":"end"}\\n')
          return
        }
        if (url.searchParams.get('token') === 'must-stay-owner-only') {
          response.writeHead(303, {
            location: '/',
            'set-cookie': cookieName + '=' + cookieValue + '; Max-Age=60; Path=/; Expires=Wed, 01 Jan 2031 00:00:00 GMT; HttpOnly; SameSite=Strict',
          })
          response.end()
          return
        }
        if (request.headers.cookie === cookieName + '=' + cookieValue) {
          if (url.pathname === '/plugins/' && url.search === '??a/client.js&rev=1') {
            assetReads++
            response.writeHead(200, { 'content-type': 'text/javascript' })
              .end(assetReads === 1 ? 'registered();' : 'changed();')
            return
          }
          if (url.pathname === '/plugins/' && url.search === '??large/client.js&rev=1') {
            response.writeHead(200, { 'content-type': 'text/javascript' }).end(Buffer.alloc(16 * 1024 * 1024 + 1))
            return
          }
          if (url.pathname === '/plugins/' && url.search === '??missing/client.js&rev=1') {
            response.writeHead(404).end()
            return
          }
          response.end(process.env.DSH_PROFILE_ID)
          return
        }
        response.writeHead(401)
        response.end('unauthorized')
      })
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address()
        console.log('dsh web: http://127.0.0.1:' + port + '/?token=must-stay-owner-only')
      })
      process.on('SIGTERM', () => server.close(() => process.exit(0)))
    `)
    const owned: { worker?: ProfileWorkerHandle } = {}
    onTestFinished(async () => {
      try {
        if (owned.worker) {
          owned.worker.closeNotifications()
          owned.worker.abort()
          await owned.worker.done
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
        rmSync(dirname(executable), { recursive: true, force: true })
      }
    })
    const runtimeEntryOrigins = {
      schemaVersion: 1 as const,
      implementationDigest: 'a'.repeat(64),
      compositionDigest: 'b'.repeat(64),
      artifactPins: ['project-operation-native-entry.js', 'project-operation-journal.js'].map((name) => {
        const path = join(root, name)
        const contents = `export const fixture = '${name}'\n`
        writeFileSync(path, contents)
        return { path, sha256: createHash('sha256').update(contents).digest('hex') }
      }),
    }
    const factory = new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath,
      dshEntrypointPath: executable,
      runtimeEntryOrigins,
      attestListener: async (pid, origin) => {
        expect(pid).toBeGreaterThan(0)
        await expect(fetch(origin).then(response => response.status)).resolves.toBe(401)
      },
    })
    const worker = await factory.create(spec(root))
    owned.worker = worker
    expect(worker.viewOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u)
    expect(worker.viewOrigin).not.toContain('access_key')
    expect(JSON.stringify(worker)).not.toContain('must-stay-owner-only')
    expect(worker.bootstrapCookie).toEqual({
      name: `dsh-auth-${'a'.repeat(43)}`, value: `v1.${'b'.repeat(8)}.${'c'.repeat(43)}`,
    })
    expect((await fetch(`${worker.viewOrigin}/internal/desktop-model-text`, { method: 'POST' })).status).toBe(403)
    expect((await fetch(`${worker.viewOrigin}/internal/desktop-remote-session`, { method: 'POST' })).status).toBe(403)
    expect((await fetch(`${worker.viewOrigin}/internal/desktop-remote-ui`, { method: 'POST' })).status).toBe(403)
    expect((await fetch(`${worker.viewOrigin}/internal/desktop-workspace-model-selection`, { method: 'POST' })).status).toBe(403)
    const target = { workspace_id: '123e4567-e89b-42d3-a456-426614174000' as never, session_id: 'session' as never }
    await expect(worker.inspectWorkspaceModelSelection?.(target, new AbortController().signal)).resolves.toEqual({
      ...target, provider: 'deepseek', model: 'chat',
    })
    await expect(worker.inspectWorkspaceModelSelection?.({ ...target, session_id: 'bad' as never }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'unavailable' })
    expect((await fetch(`${worker.viewOrigin}/internal/desktop-remote-ui-stream`, { method: 'POST' })).status).toBe(403)
    await expect(worker.generateText?.('question', new AbortController().signal)).resolves.toEqual({
      provider: 'deepseek', model: 'chat', text: 'answer',
    })
    await expect(worker.remoteSession?.({
      operation: 'session.list', command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
    }, new AbortController().signal)).resolves.toEqual({ items: [] })
    const signal = new AbortController().signal
    const evidence = Array.from({ length: 1024 }, (_, ordinal) => ordinal)
    await expect(worker.collaborationAnalysis?.({ action: 'project_operation_memory_anchor', evidence }, signal))
      .resolves.toEqual({ evidence, pins: runtimeEntryOrigins })
    await expect(worker.collaborationAnalysis?.({ action: 'root_feedback', evidence }, signal)).rejects.toThrow()
    expect((await fetch(`${worker.viewOrigin}/internal/desktop-collaboration-analysis`, { method: 'POST', signal })).status)
      .toBe(403)
    await expect(worker.remoteSession?.({
      operation: 'session.cancel', command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      session_id: 'session-1', control: { controller_id: '123e4567-e89b-42d3-a456-426614174001',
        generation: '123e4567-e89b-42d3-a456-426614174002', epoch: 1 },
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'conflict' })
    await expect(worker.remoteSession?.({
      operation: 'control.acquire', command_id: '123e4567-e89b-42d3-a456-426614174000' as never,
      session_id: 'session-1', controller_id: '123e4567-e89b-42d3-a456-426614174001', takeover: false,
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'busy' })
    await expect(worker.remoteUiRead?.('session/list', { args: { _request: {} } },
      new AbortController().signal)).resolves.toEqual({ items: [] })
    const events: unknown[] = []
    for await (const event of worker.remoteUiStream!('session/follow', { args: {} }, new AbortController().signal)) {
      events.push(event)
    }
    expect(events).toEqual([{ cursor: 1 }])
    await expect(worker.remoteUiRead?.('asset/read', { args: { url: '/plugins/??a/client.js&rev=1', offset: 0 } },
      new AbortController().signal)).resolves.toEqual({ bytes: Buffer.from('registered();').toString('base64url'), total: 13 })
    await expect(worker.remoteUiRead?.('asset/describe', { args: { url: '/plugins/??a/client.js&rev=1' } },
      new AbortController().signal)).resolves.toEqual({
      sha256: createHash('sha256').update('registered();').digest('hex'), total: 13,
    })
    await expect(worker.remoteUiRead?.('asset/describe', { args: { url: '/plugins/??a/client.js&rev=1', offset: 0 } },
      new AbortController().signal)).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(worker.remoteUiRead?.('asset/describe', { args: { url: 'https://evil.test/plugins/a.js' } },
      new AbortController().signal)).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(worker.remoteUiRead?.('asset/describe', { args: { url: '/plugins/??b/client.js&rev=1' } },
      new AbortController().signal)).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(worker.remoteUiRead?.('asset/read', { args: { url: '/plugins/??a/client.js&rev=1', offset: 1 } },
      new AbortController().signal)).resolves.toEqual({ bytes: Buffer.from('egistered();').toString('base64url'), total: 13 })
    await expect(worker.remoteUiRead?.('asset/read', { args: { url: '/plugins/??b/client.js&rev=1', offset: 0 } },
      new AbortController().signal)).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(worker.remoteUiRead?.('asset/read', { args: { url: 'https://evil.test/plugins/a.js', offset: 0 } },
      new AbortController().signal)).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(worker.remoteUiRead?.('asset/read', { args: { url: '/plugins/??a/client.js&rev=1', offset: -1 } },
      new AbortController().signal)).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(worker.remoteUiRead?.('asset/read', { args: { url: '/plugins/??a/client.js&rev=1', offset: 14 } },
      new AbortController().signal)).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(worker.remoteUiRead?.('asset/read', { args: { url: '/plugins/??missing/client.js&rev=1', offset: 0 } },
      new AbortController().signal)).rejects.toMatchObject({ code: 'unavailable' })
    await expect(worker.remoteUiRead?.('asset/read', { args: { url: '/plugins/??large/client.js&rev=1', offset: 0 } },
      new AbortController().signal)).rejects.toMatchObject({ code: 'unavailable' })
    const cookie = worker.bootstrapCookie
    if (cookie === undefined) throw new Error('Web worker bootstrap cookie is missing')
    const flood = await fetch(`${worker.viewOrigin}/flood`, {
      headers: { cookie: `${cookie.name}=${cookie.value}` },
      signal: AbortSignal.timeout(5_000),
    })
    await expect(flood.text()).resolves.toBe('drained')
  })

  it('rejects caller attempts to replace the selected DSH home', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-web-'))
    const factory = new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath, dshEntrypointPath: process.execPath,
    })
    await expect(factory.create({ ...spec(root), env: { DSH_HOME: '/tmp/attacker' } }))
      .rejects.toMatchObject({ code: 'invalid_input' })
    await expect(factory.create({ ...spec(root), env: { DSH_PROFILE_WORKSPACE_MODEL_TOKEN: 'attacker' } }))
      .rejects.toMatchObject({ code: 'invalid_input' })
    await expect(factory.create({ ...spec(root), env: { DSH_PROFILE_REMOTE_UI_TOKEN: 'attacker' } }))
      .rejects.toMatchObject({ code: 'invalid_input' })
    await expect(factory.create({ ...spec(root), env: { DSH_PROFILE_PNPM_ENTRYPOINT: '/tmp/attacker' } }))
      .rejects.toMatchObject({ code: 'invalid_input' })
  })

  it('aborts a child whose loopback bootstrap exchange never responds', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-web-'))
    const executable = fixture(`#!${process.execPath}
      import { createServer } from 'node:http'
      const server = createServer(() => {})
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address()
        console.log('dsh web: http://127.0.0.1:' + port + '/?token=never-completes')
      })
    `)
    const factory = new DshWebProfileWorkerFactory({
      nodeExecutablePath: process.execPath,
      dshEntrypointPath: executable,
      attestListener: async () => undefined,
      readyTimeoutMs: 75,
    })
    await expect(factory.create(spec(root))).rejects.toMatchObject({ code: 'unavailable' })
  })
})
