import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const SYSTEM_SID = 'S-1-5-18'
const ADMINISTRATORS_SID = 'S-1-5-32-544'

let cachedSid: string | null | undefined

function currentUserSid(): string | null {
  if (cachedSid !== undefined) return cachedSid
  try {
    const who = spawnSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true })
    cachedSid = who.stdout?.match(/S-\d-\d+-[\d-]+/)?.[0] ?? null
  } catch {
    cachedSid = null
  }
  return cachedSid
}

function icacls(args: string[]): boolean {
  try {
    const result = spawnSync('icacls', args, { encoding: 'utf8', windowsHide: true, stdio: 'ignore' })
    return result.status === 0
  } catch {
    return false
  }
}

/** `restricted` = root and every existing child re-inherited the restricted ACL; `partial` = some child resets failed. */
export type DataAclStatus = 'restricted' | 'partial' | 'failed'

/**
 * Restrict the gateway data directory (transcripts, upstream session logs, usage ledger, token,
 * WebView profile) to the current user, SYSTEM and Administrators. On Windows this disables
 * inheritance on dataDir and re-inherits every existing child from it, removing the world-readable
 * BUILTIN\Users / Authenticated Users ACEs inherited from the workspace. DSH sandbox re-adds its
 * capability ACE to workspace/TEMP on demand. Best effort; callers surface `partial`/`failed`.
 */
export function restrictDataDirAcl(dataDir: string): DataAclStatus {
  if (!existsSync(dataDir)) return 'failed'
  if (process.platform !== 'win32') {
    try {
      chmodSync(dataDir, 0o700)
      return 'restricted'
    } catch {
      return 'failed'
    }
  }
  const sid = currentUserSid()
  if (!sid) return 'failed'
  const ok = icacls([
    dataDir,
    '/inheritance:r',
    '/grant:r',
    `*${sid}:(OI)(CI)(F)`,
    '/grant:r',
    `*${SYSTEM_SID}:(OI)(CI)(F)`,
    '/grant:r',
    `*${ADMINISTRATORS_SID}:(OI)(CI)(F)`,
  ])
  if (!ok) return 'failed'
  let failedChildren = 0
  for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
    const child = join(dataDir, entry.name)
    const resetOk = entry.isDirectory()
      ? icacls([child, '/reset', '/T', '/C', '/Q'])
      : icacls([child, '/reset', '/C', '/Q'])
    if (!resetOk) failedChildren++
  }
  return failedChildren === 0 ? 'restricted' : 'partial'
}
