import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceUnknownSessionError } from '@deepseek-ai/dsh-workspace'
import { describe, expect, it, vi } from 'vitest'
import { SessionCommandController } from '../src/commands.ts'
import { createSessionTestRemote } from './test-remote.ts'

const sid = (value: string) => SessionId(value)

function controller(
  archiveSession: (sessionId: ReturnType<typeof sid>) => Promise<void>,
  agent?: Agent,
): SessionCommandController {
  const ctx = new Context()
  ctx.provide('workspaceRegistry', { archiveSession } as never)
  ctx.provide('agents', { get: () => agent } as never)
  return new SessionCommandController(ctx, {} as never, '/tmp')
}

describe('session.delete', () => {
  it('forwards the public Remote method to the deletion controller', async () => {
    const ctx = new Context()
    const archiveSession = vi.fn(() => Promise.resolve())
    ctx.provide('workspaceRegistry', { archiveSession } as never)
    ctx.provide('agents', { get: () => undefined } as never)
    const remote = await createSessionTestRemote(ctx, {
      cwd: '/tmp',
      defaultModelSelection: () => ({ provider: 'deepseek', model: 'chat' }),
    })

    await expect(remote.delete({ sessionId: sid('session-remote') })).resolves.toEqual({
      ok: true,
      value: { deleted: true },
    })
    expect(archiveSession).toHaveBeenCalledExactlyOnceWith(sid('session-remote'), { sourceDeleted:true })
    await ctx.fiber.dispose()
  })

  it('awaits the source-deletion listener after archive and before the exposed method acknowledges', async () => {
    const ctx = new Context(), sequence: string[] = []
    const sessionId = sid('session-deleted')
    ctx.provide('workspaceRegistry', { archiveSession: async () => { sequence.push('archived') } } as never)
    ctx.provide('agents', { get: () => undefined } as never)
    ctx.on('api-session/source-deleted', async (id) => {
      expect(id).toBe(sessionId)
      await Promise.resolve()
      sequence.push('source-controls committed')
    })
    try {
      const commands = new SessionCommandController(ctx, {} as never, '/tmp')
      await expect(commands.delete({ sessionId })).resolves.toEqual({ deleted:true })
      expect(sequence).toEqual(['archived','source-controls committed'])
    } finally { await ctx.fiber.dispose() }
  })

  it('archives an idle Session without removing its immutable log', async () => {
    const archiveSession = vi.fn(() => Promise.resolve())
    const commands = controller(archiveSession)

    await expect(commands.delete({ sessionId: sid('session-idle') })).resolves.toEqual({ deleted: true })
    expect(archiveSession).toHaveBeenCalledExactlyOnceWith(sid('session-idle'), { sourceDeleted:true })
  })

  it('cancels queued and active work before reporting a live Session deleted', async () => {
    const archiveSession = vi.fn(() => Promise.resolve())
    const cancel = vi.fn()
    const whenIdle = vi.fn(() => Promise.resolve())
    const commands = controller(archiveSession, { cancel, whenIdle } as unknown as Agent)

    await expect(commands.delete({ sessionId: sid('session-running') })).resolves.toEqual({ deleted: true })
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ kind: 'user' })
    expect(whenIdle).toHaveBeenCalledOnce()
    expect(archiveSession).toHaveBeenCalledExactlyOnceWith(sid('session-running'), { sourceDeleted:true })
  })

  it('maps only a definite archive miss to session/not-found', async () => {
    const sessionId = sid('session-missing')
    const commands = controller(() => Promise.reject(new WorkspaceUnknownSessionError(sessionId, 'archive')))

    await expect(commands.delete({ sessionId })).rejects.toMatchObject({
      code: 'session/not-found',
      details: { sessionId },
    })
  })

  it('does not disguise storage failures as a missing Session', async () => {
    const commands = controller(() => Promise.reject(new Error('storage unavailable')))

    await expect(commands.delete({ sessionId: sid('session-storage-failure') }))
      .rejects.toThrow('storage unavailable')
  })
})
