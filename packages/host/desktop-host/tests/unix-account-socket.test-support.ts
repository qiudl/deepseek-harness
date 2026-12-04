import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'
import { acquireSingleHostLock } from '../src/single-instance.ts'
import { UnixHostClient, UnixHostServer, type HostControlAuthorityOptions } from '../src/unix-transport.ts'

/** Open a real owner-only test socket with controlled local attestation.
 * @param options - The actual Host, installation identity, and services under test.
 * @returns The authenticated client. Account enrollment still goes over the socket.
 */
export async function openUnixAccountSocket(options: HostControlAuthorityOptions): Promise<UnixHostClient> {
  const uid = process.getuid?.()
  if (uid === undefined) throw Error('expected a POSIX test host')
  const root = await mkdtemp(join(tmpdir(), 'dsh-uds-'))
  const { installationId, installationPublicKey, executableSignatureDigest, processNonce } = options.identity
  const socketPath = join(root, 'host.sock')
  const attestPeer = async () => ({ uid, executableSignatureDigest })
  const resources: {
    ownership?: Awaited<ReturnType<typeof acquireSingleHostLock>>
    server?: UnixHostServer
    client?: UnixHostClient
  } = {}
  onTestFinished(async () => {
    resources.client?.close()
    try { await resources.server?.close() } finally {
      try { await resources.ownership?.release() } finally { await rm(root, { recursive: true, force: true }) }
    }
  })
  resources.ownership = await acquireSingleHostLock({ root, pid: process.pid, uid, processNonce })
  resources.server = new UnixHostServer({ ...options, socketPath, ownership: resources.ownership, expectedUid: uid, attestPeer,
    allowedDesktopExecutableDigests: new Set([executableSignatureDigest]) })
  await resources.server.start()
  resources.client = await UnixHostClient.connect({ socketPath, expectedUid: uid, attestPeer,
    trustedInstallationId: installationId, trustedInstallationPublicKey: installationPublicKey,
    trustedExecutableSignatureDigest: executableSignatureDigest, ...(options.now ? { now: options.now } : {}) })
  return resources.client
}
