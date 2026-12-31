import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { LingFeature } from './features.ts'

/** 只允许打开白名单内的外部站点，避免本机页面/令牌被滥用为任意 URL 启动器。 */
// GitHub 只允许主域发布页，不开放 github.io 等任意子域；其它主机由特性扩展的 externalHosts 声明。
const GITHUB_HOST = 'github.com'

export function validateExternalUrl(
  raw: unknown,
  allowedExact: readonly string[] = [],
  features: readonly LingFeature[] = [],
): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('无效链接')
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new Error('无效链接')
  }
  if (url.protocol !== 'https:') throw new Error('只允许 https 链接')
  const normalized = url.toString()
  if (allowedExact.some(allowed => {
    try { return new URL(allowed).toString() === normalized } catch { return false }
  })) return normalized
  const host = url.hostname.toLowerCase()
  const extraHosts = features.flatMap(feature => feature.externalHosts ?? [])
  const allowedHost =
    host === GITHUB_HOST || extraHosts.some(allowed => host === allowed || host.endsWith('.' + allowed))
  if (!allowedHost) throw new Error(`不允许打开该站点：${host}`)
  return normalized
}

/** Open an allow-listed URL in the system default browser. */
export async function openExternalNative(
  raw: string,
  allowedExact: readonly string[] = [],
  features: readonly LingFeature[] = [],
): Promise<void> {
  const url = validateExternalUrl(raw, allowedExact, features)
  await spawnDetachedOpen(url, '无法调用系统浏览器')
}

/**
 * Open an already-validated local file with its default associated application.
 * The path trust decision belongs to `KnowledgeIndex.resolveDocumentPath`
 * (it must stay inside the read-only vault); this helper only performs the launch.
 */
export async function openLocalPathNative(absPath: string): Promise<void> {
  await spawnDetachedOpen(absPath, '无法打开笔记文件')
}

/**
 * Build an `obsidian://open?path=...` deep link using the note's absolute path.
 * Obsidian resolves the containing vault itself, so the note always opens in the
 * isolated vault's own window (never the user's other vault). Forward slashes are
 * used because the URI component is parsed as a URL path.
 */
export function buildObsidianOpenUri(absPath: string): string {
  return `obsidian://open?path=${encodeURIComponent(absPath.replace(/\\/g, '/'))}`
}

/**
 * Whether a vault note should be launched through Obsidian: the vault directory
 * itself carries `.obsidian/` config (so we know it is an Obsidian library, not an
 * arbitrary folder), and on Windows the `obsidian://` protocol is registered.
 * macOS/Linux skip the synchronous probe and let the URI launch attempt fail later.
 */
export function obsidianAvailableForVault(vaultRoot: string): boolean {
  if (!existsSync(join(vaultRoot, '.obsidian'))) return false
  if (process.platform === 'win32') {
    const probe = spawnSync('reg.exe', ['query', 'HKCR\\obsidian\\shell\\open\\command'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    return probe.status === 0
  }
  return true
}

/**
 * Open a vault Markdown note with the best available local handler:
 * 1. Obsidian deep link when the vault is an Obsidian library with the protocol
 *    registered (avoids the Windows "How do you want to open this file?" dialog
 *    on machines without a system-wide `.md` association, and guarantees the
 *    isolated vault window rather than whatever app claims `.md`);
 * 2. the system default association;
 * 3. on Windows, if association launch fails/times out, reveal-and-select the file
 *    in Explorer so the click still leads somewhere visible.
 * Path containment/type validation is the caller's responsibility.
 */
export async function openVaultDocumentNative(absPath: string, vaultRoot: string): Promise<void> {
  if (obsidianAvailableForVault(vaultRoot)) {
    try {
      await spawnDetachedOpen(buildObsidianOpenUri(absPath), '无法通过 Obsidian 打开笔记')
      return
    } catch {
      // Protocol launch failed (Obsidian uninstalled/unregistered mid-session):
      // fall through to the default association.
    }
  }
  try {
    await openLocalPathNative(absPath)
  } catch (error) {
    if (process.platform === 'win32') {
      revealPathInExplorer(absPath)
      return
    }
    throw error
  }
}

/**
 * Reveal a file in Explorer with its name selected. `explorer.exe` commonly exits
 * with code 1 even on success, so this is intentionally fire-and-forget.
 * Returns false when the shell launch is suppressed (tests/non-Windows).
 */
export function revealPathInExplorer(
  absPath: string,
  run: typeof spawn = spawn,
): boolean {
  if (process.env.ZHIXU_LING_NO_SHELL === '1' || process.platform !== 'win32') return false
  try {
    // /select,"<path>" must be a single verbatim argument with embedded quotes.
    // Do not pass windowsHide: libuv would start Explorer with SW_HIDE and the new
    // window stays invisible even though the toast reports success.
    const child = run('explorer.exe', [`/select,"${absPath}"`], {
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true,
    })
    child.once('error', () => {
      /* no further fallback: the WS caller already treats the association failure as reported */
    })
    child.unref()
    return true
  } catch {
    /* best-effort final fallback */
    return false
  }
}

/** Windows: Start-Process via PowerShell (shell association); other platforms: open/xdg-open. */
async function spawnDetachedOpen(target: string, failurePrefix: string): Promise<void> {
  if (process.platform === 'win32') {
    const escaped = target.replace(/'/g, "''")
    await new Promise<void>((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-Command', `Start-Process -FilePath '${escaped}'`], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let detail = ''
      const timer = setTimeout(() => {
        child.kill()
        reject(new Error(`${failurePrefix}超时`))
      }, 10_000)
      child.stdout?.on('data', chunk => { detail = (detail + String(chunk)).slice(-400) })
      child.stderr?.on('data', chunk => { detail = (detail + String(chunk)).slice(-400) })
      child.once('error', error => {
        clearTimeout(timer)
        reject(error)
      })
      child.once('exit', code => {
        clearTimeout(timer)
        if (code === 0) resolve()
        else reject(new Error(`${failurePrefix}（退出码 ${code}）${detail.trim() ? '：' + detail.trim() : ''}`))
      })
    })
    return
  }
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open'
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, [target], { detached: true, stdio: 'ignore' })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}
