import { join } from 'node:path'
import { readFileSync } from 'node:fs'

/**
 * 轻量更新检查：只读取用户/发布者配置的 HTTPS JSON，不下载、不执行安装包。
 * 未配置 updateUrl 时返回 configured=false，绝不猜测公开仓库地址。
 */
export interface UpdateConfig {
  enabled: boolean
  /** 指向 update.json；为空表示尚未配置公开更新源。 */
  url: string
  /** 发布页（可选），用于 ui.openExternal。 */
  releasePage: string
}

export interface UpdateManifest {
  version: string
  releaseNotes?: string
  releasePage?: string
  minSupportedVersion?: string
}

export interface UpdateCheckResult {
  configured: boolean
  enabled: boolean
  currentVersion: string
  latestVersion: string | null
  updateAvailable: boolean
  releaseNotes: string
  releasePage: string
  checkedAt: string
}

export function currentAppVersion(root: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** Compare dotted numeric versions; prerelease identifiers follow SemVer precedence. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre = ''] = v.trim().replace(/^v/i, '').split('+')[0].split('-', 2)
    return { nums: core.split('.').map(n => Number.parseInt(n, 10) || 0), pre: pre ? pre.split('.') : [] }
  }
  const left = parse(a), right = parse(b)
  for (let i = 0; i < Math.max(left.nums.length, right.nums.length); i++) {
    const d = (left.nums[i] ?? 0) - (right.nums[i] ?? 0)
    if (d !== 0) return Math.sign(d)
  }
  if (left.pre.length === 0 && right.pre.length === 0) return 0
  if (left.pre.length === 0) return 1
  if (right.pre.length === 0) return -1
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i], y = right.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xNum = /^\d+$/.test(x), yNum = /^\d+$/.test(y)
    if (xNum && yNum) return Number(x) < Number(y) ? -1 : 1
    if (xNum !== yNum) return xNum ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

export async function checkForUpdates(
  config: UpdateConfig,
  currentVersion: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<UpdateCheckResult> {
  const result: UpdateCheckResult = {
    configured: Boolean(config.url),
    enabled: config.enabled,
    currentVersion,
    latestVersion: null,
    updateAvailable: false,
    releaseNotes: '',
    releasePage: config.releasePage,
    checkedAt: new Date().toISOString(),
  }
  if (!config.enabled || !config.url) return result
  const fetchImpl = options.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8_000)
  try {
    const response = await fetchImpl(config.url, {
      headers: { accept: 'application/json', 'user-agent': `zhixu-ling/${currentVersion}` },
      signal: controller.signal,
      redirect: 'error',
    })
    if (!response.ok) throw new Error(`更新源返回 HTTP ${response.status}`)
    let data: Partial<UpdateManifest>
    try {
      data = await response.json() as Partial<UpdateManifest>
    } catch {
      throw new Error('更新清单不是合法 JSON')
    }
    if (!data || typeof data.version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(data.version.trim())) {
      throw new Error('更新清单缺少有效的 version 字段')
    }
    result.latestVersion = data.version.trim()
    result.updateAvailable = compareVersions(result.latestVersion, currentVersion) > 0
    result.releaseNotes = typeof data.releaseNotes === 'string' ? data.releaseNotes.slice(0, 4000) : ''
    if (typeof data.releasePage === 'string' && data.releasePage.trim()) {
      result.releasePage = data.releasePage.trim()
    }
    return result
  } finally {
    clearTimeout(timer)
  }
}
