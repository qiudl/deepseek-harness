import {
  assertWindowsHostPrivatePathEvidence,
  windowsHostPrivateSecurityDescriptor,
  type WindowsHostPrivatePathEvidence,
  type WindowsHostRegistrationFileBindings,
} from './windows-host-registration.ts'
import { assertWindowsWorkerMutableFileEvidence } from './windows-isolated-profile.ts'
import { HostAuthorityError } from './types.ts'

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * Native ACL channel standing in for POSIX uid/mode evidence on the Windows plugin channel.
 * The caller holds the Host lease and resolves only authorized Profile roots.
 */
export interface WindowsExtensionFiles {
  readonly userSid: string
  readonly bindings: WindowsHostRegistrationFileBindings
}

/**
 * Verify one Host-prepared private directory (Profile root or control root).
 * @param channel Native bindings and expected owner.
 * @param path Exact directory path selected by the Host.
 */
export function assertWindowsExtensionDirectory(channel: WindowsExtensionFiles, path: string): void {
  if (!channel.bindings.inspectExistingDirectory) throw Error('upgrade_required')
  const evidence = channel.bindings.inspectExistingDirectory(path)
  try {
    assertWindowsHostPrivatePathEvidence(evidence, 'directory', channel.userSid)
    return
  } catch { /* 受保护父目录的子目录会继承 ACE，再按继承私有形状判断 */ }
  // REQ-20261214-0016: pnpm 在受保护的 Profile 根目录下新建的目录（.bundled-plugins、
  // node_modules/ds-bot 等）继承了父目录的三条 FULL_CONTROL ACE，但自身 DACL 不受保护、
  // owner 变成 Administrators。原来的严格断言只认根目录形状，于是任何升级都在
  // upgradePlan 的目录校验上抛 unavailable。这里在保持同一组授权主体与掩码的前提下
  // 容忍继承形状（继承与否不影响三个特权主体之外无人可写这一事实）。
  const reject = (why: string): never => {
    // REQ-20261214-0016: 形状不符时留下紧凑证据（不含路径），否则只能看到 unavailable。
    throw new HostAuthorityError('unavailable',
      `directory_evidence:${why}:kind=${evidence.kind}:reparse=${String(evidence.reparsePoint)}`
      + `:links=${evidence.linkCount}:owner=${evidence.ownerSid}:protected=${String(evidence.daclProtected)}`
      + `:n=${evidence.access.length}:aces=${evidence.access.map(e => `${e.sid}:${e.type}:0x${e.mask.toString(16)}`
        + `:${e.objectInherit ? 1 : 0}${e.containerInherit ? 1 : 0}`).join(',')}`)
  }
  if (evidence.kind !== 'directory' || evidence.reparsePoint || evidence.linkCount !== 1) return reject('shape')
  if (evidence.ownerSid !== channel.userSid && evidence.ownerSid !== BUILTIN_ADMINISTRATORS_SID) return reject('owner')
  if (evidence.access.length !== 3) return reject('count')
  const expected = new Set([channel.userSid, LOCAL_SYSTEM_SID, BUILTIN_ADMINISTRATORS_SID])
  for (const entry of evidence.access) {
    if (entry.type !== 'allow' || entry.mask !== FULL_CONTROL || !entry.objectInherit
      || !entry.containerInherit || !expected.delete(entry.sid)) return reject('ace')
  }
  if (expected.size !== 0) return reject('missing')
}

const FULL_CONTROL = 0x1F01FF
const LOCAL_SYSTEM_SID = 'S-1-5-18'
const BUILTIN_ADMINISTRATORS_SID = 'S-1-5-32-544'
const TRUSTED_INSTALLER_SID = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
/**
 * Inheritance placeholders that grant rights only to objects created inside the container. Program
 * Files carries a CREATOR OWNER GENERIC_ALL ACE for every direct child, and the native evidence
 * does not expose the inherit-only flag, so these SIDs must be tolerated with any mask.
 */
const INHERIT_ONLY_SIDS = new Set(['S-1-3-0', 'S-1-3-4'])
/** FILE_WRITE_DATA | APPEND | WRITE_EA | WRITE_ATTRIBUTES | DELETE | WRITE_DAC | WRITE_OWNER | GENERIC_WRITE | ALL. */
const WINDOWS_WRITE_MASK = 0x2 | 0x4 | 0x10 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x40000000 | 0x10000000

/**
 * REQ-20261214-0016: Verify the read-only bundled plugin directory (installed with the app).
 * The strict private-directory evidence cannot hold for an app resource under Program Files, whose
 * DACL is owned by TrustedInstaller with inherited system principals, so that assertion always
 * failed and silently disabled the Bot upgrade policy on Windows. Accept either the strict private
 * shape or a system-owned directory where only user/SYSTEM/Administrators/TrustedInstaller hold
 * write access (Users keep read+execute only).
 * @param channel Native bindings and expected owner.
 * @param path Exact bundled catalog directory shipped with the app.
 */
export function assertWindowsBundledExtensionDirectory(channel: WindowsExtensionFiles, path: string): void {
  if (!channel.bindings.inspectExistingDirectory) throw Error('upgrade_required')
  const evidence = channel.bindings.inspectExistingDirectory(path)
  try {
    assertWindowsHostPrivatePathEvidence(evidence, 'directory', channel.userSid)
    return
  } catch { /* fall through to the read-only system location shape */ }
  assertWindowsReadOnlySystemEvidence(evidence, 'directory', channel.userSid)
}

/**
 * REQ-20261214-0016: Accept a read-only app resource owned by the system instead of the user.
 * Only the user, SYSTEM, Administrators and TrustedInstaller may hold write access; every other
 * principal must stay read+execute. This is the shape of an app resource under Program Files.
 * @param evidence Handle-derived security facts for the inspected path.
 * @param kind Expected path kind.
 * @param userSid Current Windows user SID.
 */
function assertWindowsReadOnlySystemEvidence(
  evidence: WindowsHostPrivatePathEvidence, kind: 'directory' | 'file', userSid: string,
): void {
  if (evidence.kind !== kind || evidence.reparsePoint || evidence.linkCount !== 1) throw Error('unavailable')
  const privileged = new Set([userSid, LOCAL_SYSTEM_SID, BUILTIN_ADMINISTRATORS_SID, TRUSTED_INSTALLER_SID])
  let systemWriter = false
  for (const entry of evidence.access) {
    if (entry.type !== 'allow') throw Error('unavailable')
    if ((entry.mask & WINDOWS_WRITE_MASK) === 0) continue
    if (!privileged.has(entry.sid) && !INHERIT_ONLY_SIDS.has(entry.sid)) throw Error('unavailable')
    if (privileged.has(entry.sid)) systemWriter = true
  }
  if (!systemWriter) throw Error('unavailable')
}

/**
 * REQ-20261214-0016: Read a UTF-8 state file from the read-only bundled plugin directory.
 * The bundled resource under Program Files never carries the mutable-file evidence of a Profile
 * file, so the strict assertion is tried first and the read-only system shape is accepted next.
 * @param channel Native bindings and expected owner.
 * @param path Exact bundled resource path.
 * @param maxBytes Maximum accepted size.
 * @param errorCode Code raised for oversized input.
 * @returns UTF-8 state, or null only when the file is absent.
 */
export function readWindowsBundledStateFile(
  channel: WindowsExtensionFiles, path: string, maxBytes: number, errorCode: string,
): string | null {
  const file = channel.bindings.readPrivateFile(path, maxBytes)
  if (file === undefined) return null
  try {
    assertWindowsWorkerMutableFileEvidence(file.evidence, channel.userSid)
  } catch {
    assertWindowsReadOnlySystemEvidence(file.evidence, 'file', channel.userSid)
  }
  if (file.contents.length > maxBytes) throw Error(errorCode)
  return UTF8.decode(file.contents)
}

/**
 * Read a Profile plugin state file. pnpm rewrites these documents, so replacements inherit the
 * DACL of the just-verified private parent directories; ownership and the exact principal set
 * still must hold.
 * @returns UTF-8 state, or null only when the file is absent.
 */
export function readWindowsExtensionStateFile(
  channel: WindowsExtensionFiles, path: string, maxBytes: number, errorCode: string,
): string | null {
  const file = channel.bindings.readPrivateFile(path, maxBytes)
  if (file === undefined) return null
  assertWindowsWorkerMutableFileEvidence(file.evidence, channel.userSid, { allowHardlinks: true })
  if (file.contents.length > maxBytes) throw Error(errorCode)
  return UTF8.decode(file.contents)
}

/**
 * Read bounded binary extension bytes (plugin archives) with the mutable-file evidence the Windows
 * channel can prove in place of POSIX owner bits.
 * @param channel Native bindings and expected owner.
 * @param path Exact file path under an already verified directory.
 * @param maxBytes Maximum accepted size.
 * @returns Raw bytes, or null only when the file is absent.
 */
export function readWindowsExtensionPrivateBytes(
  channel: WindowsExtensionFiles, path: string, maxBytes: number,
): Buffer | null {
  const file = channel.bindings.readPrivateFile(path, maxBytes)
  if (file === undefined) return null
  assertWindowsWorkerMutableFileEvidence(file.evidence, channel.userSid, { allowHardlinks: true })
  if (file.contents.length > maxBytes) throw Error('unsafe_plugin_archive')
  return file.contents
}

/**
 * Read a Host-written extension backup, including its one-byte presence marker.
 * Backups carry the explicit private descriptor, so the strict assertion applies.
 */
export function readWindowsExtensionBackupFile(channel: WindowsExtensionFiles, path: string): string {
  const file = channel.bindings.readPrivateFile(path, 1_048_577)
  if (file === undefined || file.contents.length < 1 || file.contents.length > 1_048_577) {
    throw Error('unsafe_backup')
  }
  assertWindowsHostPrivatePathEvidence(file.evidence, 'file', channel.userSid)
  return UTF8.decode(file.contents)
}

/**
 * Atomically replace one extension state file with an explicit private descriptor.
 * @param channel Native bindings and expected owner.
 * @param path Exact file path under an already verified directory.
 * @param contents Exact new UTF-8 contents.
 */
export function writeWindowsExtensionStateFile(
  channel: WindowsExtensionFiles, path: string, contents: string,
): void {
  assertWindowsHostPrivatePathEvidence(
    channel.bindings.replacePrivateFile(
      path, Buffer.from(contents), windowsHostPrivateSecurityDescriptor(channel.userSid),
    ),
    'file',
    channel.userSid,
  )
}
