/** Web runtime URL publication, exposure warnings, and Loader/browser handoff readiness. */

import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import { Peer, type PeerOptions } from '@deepseek-ai/dsh-client-connection'
import { bindUrlHost, WebServer, type WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import AgentDefaultModel from '@deepseek-ai/dsh-agent-default-model'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import { apply, Config, internals } from '../src/index.ts'

let dist: string | undefined
const originalResolve = internals.resolveDistIndex

afterEach(() => {
  vi.restoreAllMocks()
  internals.resolveDistIndex = originalResolve
  if (dist !== undefined) {
    if (!isAbsolute(dist) || dirname(dist) !== resolve(tmpdir()) || !basename(dist).startsWith('dsh-web-app-')) {
      throw new Error(`refusing unexpected fixture cleanup path: ${dist}`)
    }
    rmSync(dist, { recursive: true, force: true })
  }
  dist = undefined
})

/** Supply a distribution owned by this test without invoking a frontend build. */
function stageDist(): void {
  dist = mkdtempSync(join(tmpdir(), 'dsh-web-app-'))
  mkdirSync(join(dist, 'dist'))
  const index = join(dist, 'dist', 'index.html')
  writeFileSync(index, '<head></head><body>shell</body>')
  internals.resolveDistIndex = () => index
}

/** A fake webServer capturing the fallback seat and index taps. */
function fakeHttpServer(host = '127.0.0.1', protocol: 'http:' | 'https:' = 'http:'): { server: WebServer; seat: () => unknown; routes: Map<string, WebRoute> } {
  let fallback: unknown
  const routes = new Map<string, WebRoute>()
  const serviceCtx = new Context()
  onTestFinished(() => serviceCtx.fiber.dispose())
  const server = new WebServer(serviceCtx, { host, port: 4567 })
  Object.defineProperty(server, 'port', { configurable: true, value: 4567 })
  vi.spyOn(server, 'protocol', 'get').mockReturnValue(protocol)
  vi.spyOn(server, 'getOrigin').mockImplementation(() => `${protocol}//${bindUrlHost(host) ?? ''}:4567`)
  vi.spyOn(server, 'registerFallback').mockImplementation((handler) => {
    fallback = handler
    return () => { fallback = undefined }
  })
  vi.spyOn(server, 'renderIndex').mockImplementation(html => html)
  vi.spyOn(server, 'collectIndexInjections').mockReturnValue([{ kind: 'script', placement: 'head', text: 'fixtureBoot()' }])
  vi.spyOn(server, 'register').mockImplementation((route) => {
    if ('handler' in route) routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  })
  return { server, seat: () => fallback, routes }
}

/** Deterministic Host Connection face for URL publication and frontend injection. */
function provideConnection(ctx: Context): void {
  ctx.provide('connection', {
    // Adds the process token to the given canonical root, preserving any
    // public mount prefix the caller passed.
    authenticatedUrl(baseUrl: string) {
      const url = new URL(baseUrl)
      url.searchParams.set('token', 'test-token')
      return url.href
    },
    authorizeIndex: () => true,
    createPeer: (options: PeerOptions) => new Peer(ctx, options),
    requestRejection: () => undefined,
    createSharedFetchHandler: () => ({ fetch: async (_request: Request) => new Response('{"ok":true}', {
      headers: { 'content-type': 'application/json' },
    }) }),
    rpc: {},
  } as never)
}

/** A fake Loader whose settlement the test controls (the URL line waits on it). */
function provideLoader(ctx: Context, settle: () => Promise<void> = async () => {}): void {
  ctx.provide('loader', { await: settle, entries: () => [] } as never)
}

interface BashContribution {
  name: string
  variables: Record<string, { description: string }>
  resolve: () => Record<string, string>
}

function context(host = '127.0.0.1', protocol: 'http:' | 'https:' = 'http:'): Context {
  stageDist()
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('webServer', fakeHttpServer(host, protocol).server)
  return ctx
}

function shellContributions(ctx: Context): BashContribution[] {
  const contributions: BashContribution[] = []
  ctx.provide('shellEnv', {
    register(contribution: BashContribution) {
      contributions.push(contribution)
      return () => { contributions.splice(contributions.indexOf(contribution), 1) }
    },
  } as never)
  return contributions
}

describe('web-app runtime glue', () => {
  it.each(['session', 'ui'] as const)('registers only the enabled private Desktop %s routes', async (enabled) => {
    vi.stubEnv('DSH_PROFILE_MODEL_TOKEN', '')
    vi.stubEnv('DSH_PROFILE_REMOTE_SESSION_TOKEN', enabled === 'session' ? 'A'.repeat(43) : '')
    vi.stubEnv('DSH_PROFILE_REMOTE_UI_TOKEN', enabled === 'ui' ? 'A'.repeat(43) : '')
    stageDist()
    const ctx = new Context(), gatewayCtx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose(); await gatewayCtx.fiber.dispose() })
    const { server, routes } = fakeHttpServer()
    ctx.provide('webServer', server)
    provideConnection(ctx)
    ctx.provide('typertGateway', new TypertGatewayService(gatewayCtx, {}))
    apply(ctx, new Config({ openBrowser: false, printUrl: false, surfaceContext: false }))
    await ctx.fiber.await()
    expect([...routes.keys()].sort()).toEqual(enabled === 'session'
      ? ['/internal/desktop-remote-session']
      : ['/internal/desktop-remote-ui', '/internal/desktop-remote-ui-stream'])
  })
  it('binds private group capture and Source output reads to the current Session controller', async () => {
    vi.stubEnv('DSH_PROFILE_ANALYSIS_TOKEN', 'B'.repeat(43))
    stageDist()
    const ctx = new Context(), { server, routes } = fakeHttpServer()
    onTestFinished(() => ctx.fiber.dispose())
    const readSource = vi.fn(async () => { throw Error('membership') })
    const captureGroupRoot = vi.fn(async () => { throw Error('group_session_inactive') })
    ctx.provide('webServer', server)
    ctx.provide('sessionController', {
      readCollaborationSourceSnapshot: readSource,
      captureCollaborationGroupRoot: captureGroupRoot,
    } as never)
    ctx.provide('tools', {} as never)
    ctx.provide('sessions', {} as never)
    apply(ctx, new Config({ openBrowser: false, printUrl: false, surfaceContext: false }))
    await ctx.fiber.await()
    expect(routes.has('/internal/desktop-collaboration-analysis')).toBe(true)
    const http = createServer((req, res) => {
      void routes.get('/internal/desktop-collaboration-analysis')!.handler(req, res)
    })
    onTestFinished(async () => {
      http.closeAllConnections()
      await new Promise<void>((resolve) => { http.close(() => { resolve() }) })
    })
    await new Promise<void>((resolve) => { http.listen(0, '127.0.0.1', resolve) })
    const address = http.address()
    if (!address || typeof address === 'string') throw Error('missing fixture port')
    const post = (body: unknown) => fetch(`http://127.0.0.1:${address.port}/internal/desktop-collaboration-analysis`, {
      method: 'POST', headers: { authorization: `Bearer ${'B'.repeat(43)}` }, body: JSON.stringify(body),
    })
    const source = { workspace_id: '33333333-3333-4333-8333-333333333333', session_id: 'source-session',
      source_message_id: 'message-1', source_revision: '1', original_message: '@Guide please investigate',
      active_mentions: [{ mention_id: 'mention-1', source_span: { source_message_id: 'message-1',
        source_revision: '1', start: 0, end: 6 }, display_snapshot: { agent_name: 'Guide', project_name: 'Project A' },
      binding: { kind: 'resolved', target: { project_id: '212', agent_id: 'guide' },
        capability_snapshot: 'a'.repeat(64) } }] }
    const { original_message: _message, active_mentions: _mentions, ...target } = source
    const output = await post({ action: 'read_source_output', binding_key: 'b'.repeat(64), target })
    expect(output.status).toBe(422)
    expect(readSource).toHaveBeenCalledOnce()
    const group = await post({ action: 'capture_group_root', binding_key: 'b'.repeat(64),
      input: { source, namespace_id: `n2_${'a'.repeat(64)}`, continuation_policy: 'follow_authorized_plan' } })
    expect(group.status).toBe(422)
    expect(captureGroupRoot).toHaveBeenCalledOnce()
  })
  it.each(['', 'invalid', 'A'.repeat(43)])('registers private Desktop routes only for valid tokens (%s)', async (token) => {
    for (const name of ['DSH_PROFILE_MODEL_TOKEN', 'DSH_PROFILE_REMOTE_SESSION_TOKEN', 'DSH_PROFILE_REMOTE_UI_TOKEN']) {
      vi.stubEnv(name, token)
    }
    stageDist()
    const ctx = new Context()
    const gatewayCtx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose(); await gatewayCtx.fiber.dispose() })
    const { server, routes } = fakeHttpServer()
    ctx.provide('webServer', server)
    provideConnection(ctx)
    const gateway = new TypertGatewayService(gatewayCtx, {})
    let browserAdmission: Parameters<typeof gateway.registerBrowserAdmission>[0] | undefined
    const registerBrowserAdmission = gateway.registerBrowserAdmission.bind(gateway)
    vi.spyOn(gateway, 'registerBrowserAdmission').mockImplementation((policy) => {
      browserAdmission = policy
      return registerBrowserAdmission(policy)
    })
    const invoke = vi.spyOn(gateway, 'invoke').mockResolvedValue({ items: [] })
    const gatewayStream = vi.spyOn(gateway, 'stream').mockResolvedValue((async function* () {
      yield { type: 'baseline', value: { items: [] } }
    })() as never)
    ctx.provide('typertGateway', gateway)
    const llm = new LlmRuntime(ctx)
    const stream = vi.spyOn(llm, 'stream').mockImplementation(async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'fixture answer' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'fixture answer' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    await liveConfig(ctx, AgentDefaultModel, { provider: 'fixture', model: 'fixture-model' })
    const selection = vi.spyOn(ctx.agentDefaultModel, 'currentSelection').mockReturnValue({ provider: 'fixture', model: 'fixture-model' })
    apply(ctx, new Config({ openBrowser: false, printUrl: false, surfaceContext: false }))
    await ctx.fiber.await()
    if (token.length !== 43) {
      expect(routes.size).toBe(0)
      return
    }
    expect([...routes.keys()].sort()).toEqual([
      '/internal/desktop-model-text', '/internal/desktop-remote-session', '/internal/desktop-remote-ui',
      '/internal/desktop-remote-ui-stream',
    ])
    if (!browserAdmission) throw new Error('missing Desktop browser admission')
    expect(browserAdmission.localControlStatus?.('session-1')).toMatchObject({ outcome: 'uncontrolled' })
    const finishInvoke = browserAdmission.invoke('session/prompt', { request: { sessionId: 'session-1' } })
    const finishApproval = browserAdmission.eventResult('session-1')
    expect(browserAdmission.localControlStatus?.('session-1')).toMatchObject({ outcome: 'controlled' })
    expect(browserAdmission.localControlTakeover?.('session-1', 1)).toMatchObject({ outcome: 'controlled' })
    finishApproval?.()
    finishInvoke?.()
    const http = createServer((req, res) => { void routes.get(req.url!)!.handler(req, res) })
    onTestFinished(async () => {
      http.closeAllConnections()
      await new Promise<void>((resolve) => { http.close(() => { resolve() }) })
    })
    await new Promise<void>((resolve) => { http.listen(0, '127.0.0.1', resolve) })
    const address = http.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture port')
    for (const [path, body, expected] of [
      ['/internal/desktop-model-text', { text: 'question' }, { provider: 'fixture', model: 'fixture-model', text: 'fixture answer' }],
      ['/internal/desktop-remote-session', { operation: 'session.list' }, { value: { items: [] } }],
      ['/internal/desktop-remote-ui', { endpoint: 'boot/injections', payload: { args: {} } },
        { value: { injections: [{ kind: 'script', placement: 'head', text: 'fixtureBoot()' }] } }],
    ] as const) {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
        method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
      })
      expect(response.status, `${path}: ${await response.clone().text()} stream calls: ${stream.mock.calls.length}`).toBe(200)
      expect(await response.json()).toEqual(expected)
    }
    const remoteStream = await fetch(`http://127.0.0.1:${address.port}/internal/desktop-remote-ui-stream`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ endpoint: 'workspace/follow', payload: { args: {} } }),
    })
    expect(remoteStream.status).toBe(200)
    expect(await remoteStream.text()).toBe(`${JSON.stringify({ type: 'item', value: {
      type: 'baseline', value: { items: [] },
    } })}\n${JSON.stringify({ type: 'end' })}\n`)
    const fileRead = await fetch(`http://127.0.0.1:${address.port}/internal/desktop-remote-ui-stream`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ endpoint: 'workbench/read', payload: { args: {
        endpoint: 'workspaceFiles/stat', rpcId: 'native-test', args: { workspaceFileScopeId: 'scope-1', path: 'a.txt' },
      } } }),
    })
    expect(fileRead.status).toBe(200)
    expect(await fileRead.text()).toContain(Buffer.from('{"ok":true}').toString('base64url'))
    const privatePeer = invoke.mock.calls[0]?.[0].peer
    expect(privatePeer?.principal).toEqual({ kind: 'owner' })
    expect(gatewayStream.mock.calls[0]?.[0].peer).toBe(privatePeer)
    await ctx.fiber.dispose()
    expect(privatePeer?.signal.aborted).toBe(true)
    expect(routes.size).toBe(0)
    expect(selection).toHaveBeenCalledOnce()
  })
  it.each([
    { mode: 'omitted', enabled: true },
    { mode: 'disabled', enabled: false },
  ])('publishes and opens entries with $mode startup flags', async ({ enabled }) => {
    const ctx = context()
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }]))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const open = vi.spyOn(internals, 'openBrowser').mockResolvedValue(undefined)
    ctx.on('webserver/entry-url', (baseUrl, entries) => {
      entries.push({ label: 'dsh web', url: `${baseUrl}/?token=fixture`, open: true })
    })
    const config = enabled ? new Config() : new Config({ surfaceContext: false, printUrl: false, openBrowser: false })
    expect(config).toMatchObject({ printUrl: enabled, openBrowser: enabled })
    apply(ctx, config)
    expect(log).toHaveBeenCalledTimes(enabled ? 2 : 0)
    expect(open).toHaveBeenCalledTimes(enabled ? 1 : 0)
    if (enabled) {
      expect(log).toHaveBeenCalledWith('dsh web: http://127.0.0.1:4567/?token=fixture')
      expect(open).toHaveBeenCalledWith('http://127.0.0.1:4567/?token=fixture', expect.any(AbortSignal))
      await open.mock.results[0]!.value
    }
  })

  it.each([
    { bind: '127.0.0.1', advertised: '127.0.0.1' },
    { bind: '::1', advertised: '[::1]' },
    { bind: '::ffff:127.0.0.1', advertised: '127.0.0.1' },
    { bind: '::ffff:7f00:1', advertised: '127.0.0.1' },
    { bind: '0:0:0:0:0:ffff:7f08:a', advertised: '127.8.0.10' },
    { bind: '::ffff:127.0.0.1%lo', advertised: '127.0.0.1' },
    { bind: '::0.0.0.1', advertised: '[::1]' },
    { bind: '::0.0.0.1%lo', advertised: '[::1]' },
    { bind: '::1%lo', advertised: '[::1]' },
  ])('advertises $bind and publishes the same clean address to shell context', async ({ bind, advertised }) => {
    const ctx = context(bind)
    const contributions = shellContributions(ctx)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: true }))
    const url = `http://${advertised}:4567`
    expect(ctx.webApp.getAdvertisedUrl()).toBe(url)
    await vi.waitFor(() => {
      expect(contributions.find(item => item.name === 'web-runtime')?.resolve()).toEqual({ DSH_WEB_URL: url })
    })
    expect(warn).not.toHaveBeenCalled()
  })

  it('advertises the configured public root behind a prefix-stripping proxy', async () => {
    const ctx = context()
    const contributions = shellContributions(ctx)
    apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: true, publicUrl: 'https://proxy.example:8443/web' }))
    expect(ctx.webApp.getAdvertisedUrl()).toBe('https://proxy.example:8443/web/')
    await vi.waitFor(() => {
      expect(contributions.find(item => item.name === 'web-runtime')?.resolve()).toEqual({
        DSH_WEB_URL: 'https://proxy.example:8443/web/',
      })
    })
  })

  it('skips shell context registration when surface context is disabled', async () => {
    const ctx = context()
    const contributions = shellContributions(ctx)
    apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: false }))
    const available = Promise.withResolvers<undefined>()
    ctx.inject(['shellEnv'], () => { available.resolve(undefined) })
    await available.promise
    expect(contributions).toEqual([])
    expect(ctx.webApp.getAdvertisedUrl()).toBe('http://127.0.0.1:4567')
  })

  it.each([
    { bind: '10.1.2.3', advertised: '10.1.2.3' },
    { bind: '::127.0.0.1', advertised: '[::127.0.0.1]' },
  ])('warns about plaintext exposure and advertises the $bind bind address', ({ bind, advertised }) => {
    const ctx = context(bind)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: false }))
    expect(ctx.webApp.getAdvertisedUrl()).toBe(`http://${advertised}:4567`)
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      `dsh web: listening on ${bind} over plain HTTP; restrict this port to a trusted proxy or network`,
    )
  })

  it('keeps the plaintext warning when an HTTPS public URL fronts an HTTP listener', () => {
    const ctx = context('10.1.2.3')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: false, publicUrl: 'https://proxy.example/ui/' }))
    expect(warn).toHaveBeenCalledOnce()
    expect(ctx.webApp.getAdvertisedUrl()).toBe('https://proxy.example/ui/')
  })

  it('advertises listener TLS without a plaintext warning', () => {
    const ctx = context('10.1.2.3', 'https:')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: false }))
    expect(ctx.webApp.getAdvertisedUrl()).toBe('https://10.1.2.3:4567')
    expect(warn).not.toHaveBeenCalled()
  })

  it.each(['fe80::1%lo', '::127.0.0.1%lo'])('requires publicUrl when %s cannot form an advertised URL', (bind) => {
    const ctx = context(bind)
    expect(() => { apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: false })) })
      .toThrow(/carries an interface zone id, which no URL can express; pass --public-url/u)
    const declared = new Context()
    onTestFinished(() => declared.fiber.dispose())
    declared.provide('webServer', fakeHttpServer(bind).server)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    apply(declared, new Config({ printUrl: false, openBrowser: false, surfaceContext: false, publicUrl: 'https://app.example/ui/' }))
    expect(declared.webApp.getAdvertisedUrl()).toBe('https://app.example/ui/')
  })

  it('uses the bind address when publicUrl is explicitly null', () => {
    const ctx = context()
    apply(ctx, new Config({ printUrl: false, openBrowser: false, surfaceContext: false, publicUrl: null as never }))
    expect(ctx.webApp.getAdvertisedUrl()).toBe('http://127.0.0.1:4567')
  })

  it('anchors the dist index on the frontend package manifest without requiring a built dist', () => {
    expect(originalResolve()).toMatch(/dist[/\\]index\.html$/)
  })
})
