import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { maskKey } from './billing.ts'
import { loadCredentialLayers, type GatewayConfig } from './config.ts'

export type CredentialSource = 'credentials' | 'env' | 'legacy' | null

export type ModelProviderId = 'deepseek' | 'minimax' | 'glm' | 'kimi' | 'tencent'

export interface ModelProviderCredentialStatus {
  id: ModelProviderId
  name: string
  keyEnv: string
  configured: boolean
  maskedKey: string | null
  source: CredentialSource
  envKeyDetected: boolean
}

/** 智心五家厂商的凭据环境变量名；上游智序按这些名字读取（DEEPSEEK 走直连，其余走 pi-ai）。 */
export const MODEL_CREDENTIAL_PROVIDERS: readonly { id: ModelProviderId; name: string; keyEnv: string }[] = [
  { id: 'deepseek', name: 'DeepSeek', keyEnv: 'DEEPSEEK_API_KEY' },
  { id: 'minimax', name: 'MiniMax', keyEnv: 'MINIMAX_API_KEY' },
  { id: 'glm', name: 'GLM', keyEnv: 'GLM_API_KEY' },
  { id: 'kimi', name: 'Kimi', keyEnv: 'KIMI_API_KEY' },
  { id: 'tencent', name: '腾讯', keyEnv: 'TENCENT_API_KEY' },
]

/** 五家厂商里当前配置了 Key（credentials.env / 环境变量 / 旧 .env 任一来源）的厂商集合。 */
export function configuredModelProviders(config: GatewayConfig): Set<ModelProviderId> {
  const { legacy, credentials } = loadCredentialLayers(config)
  const configured = new Set<ModelProviderId>()
  for (const spec of MODEL_CREDENTIAL_PROVIDERS) {
    const key = credentials[spec.keyEnv]?.trim() || process.env[spec.keyEnv]?.trim() || legacy[spec.keyEnv]?.trim()
    if (key) configured.add(spec.id)
  }
  return configured
}

export interface CredentialStatus {
  configured: boolean
  maskedKey: string | null
  baseUrl: string
  source: CredentialSource
  /** 是否存在系统环境变量 DEEPSEEK_API_KEY（用于 UI 提示是否忽略/可回退）。 */
  envKeyDetected: boolean
  credentialsPath: string
  /** 五家厂商 Key 的独立状态（DeepSeek 字段与上面兼容）。 */
  providers: ModelProviderCredentialStatus[]
}

function pickString(...values: Array<string | undefined>): string {
  for (const value of values) {
    const trimmed = value?.trim()
    if (trimmed) return trimmed
  }
  return ''
}

function providerSpec(provider: string): { id: ModelProviderId; name: string; keyEnv: string } {
  const spec = MODEL_CREDENTIAL_PROVIDERS.find(item => item.id === provider)
  if (!spec) throw new Error(`未知的模型厂商：${provider}`)
  return spec
}

function providerStatus(
  spec: { id: ModelProviderId; name: string; keyEnv: string },
  layers: { legacy: Record<string, string>; credentials: Record<string, string> },
): ModelProviderCredentialStatus {
  const envKey = process.env[spec.keyEnv]?.trim() || ''
  const fileKey = layers.credentials[spec.keyEnv]?.trim() || ''
  const legacyKey = layers.legacy[spec.keyEnv]?.trim() || ''
  const key = fileKey || envKey || legacyKey
  const source: CredentialSource = fileKey ? 'credentials' : envKey ? 'env' : legacyKey ? 'legacy' : null
  return {
    id: spec.id,
    name: spec.name,
    keyEnv: spec.keyEnv,
    configured: key.length > 0,
    maskedKey: key ? maskKey(key) : null,
    source,
    envKeyDetected: envKey.length > 0,
  }
}

/**
 * Resolve effective DeepSeek credentials with precedence: app-saved user file > process env > legacy dev .env.
 * 显式在应用内保存的 Key 优先于环境变量，保证“换 Key”在界面里能立即生效；清除本机 Key 后回退到环境变量。
 */
export function getCredentialStatus(config: GatewayConfig): CredentialStatus {
  const layers = loadCredentialLayers(config)
  const { legacy, credentials } = layers
  const envKey = process.env.DEEPSEEK_API_KEY?.trim() || ''
  const fileKey = credentials.DEEPSEEK_API_KEY?.trim() || ''
  const legacyKey = legacy.DEEPSEEK_API_KEY?.trim() || ''
  const key = fileKey || envKey || legacyKey
  const source: CredentialSource = fileKey
    ? 'credentials'
    : envKey
      ? 'env'
      : legacyKey
        ? 'legacy'
        : null
  // DSH 的 DeepSeek adapter 需要 Messages 兼容端点（它会在 baseURL 后拼 /v1/messages）；
  // 留空时 DSH 使用默认 https://api.deepseek.com/anthropic。余额查询仍走 https://api.deepseek.com/user/balance。
  const baseUrl =
    (source === 'credentials'
      ? pickString(credentials.DEEPSEEK_BASE_URL, process.env.DEEPSEEK_BASE_URL, legacy.DEEPSEEK_BASE_URL)
      : source === 'env'
        ? pickString(process.env.DEEPSEEK_BASE_URL, legacy.DEEPSEEK_BASE_URL)
        : pickString(legacy.DEEPSEEK_BASE_URL)) || 'https://api.deepseek.com/anthropic'
  return {
    configured: key.length > 0,
    maskedKey: key ? maskKey(key) : null,
    baseUrl,
    source,
    envKeyDetected: envKey.length > 0,
    credentialsPath: config.credentialsPath,
    providers: MODEL_CREDENTIAL_PROVIDERS.map(spec => providerStatus(spec, layers)),
  }
}

function validateKey(apiKey: string): string {
  const trimmed = apiKey.trim()
  if (!trimmed) throw new Error('API Key 不能为空')
  if (trimmed.length > 500 || /\s/.test(trimmed)) {
    throw new Error('API Key 格式不正确（不能包含空白字符）')
  }
  return trimmed
}

function validateBaseUrl(baseUrl: string | undefined): string | undefined {
  if (baseUrl === undefined) return undefined
  const trimmed = baseUrl.trim()
  if (!trimmed) return ''
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Base URL 不是有效的网址')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Base URL 必须以 http:// 或 https:// 开头')
  }
  if (/\s/.test(trimmed)) throw new Error('Base URL 不能包含空白字符')
  if (parsed.username || parsed.password) throw new Error('Base URL 不能包含用户名或密码')
  if (parsed.search || parsed.hash) throw new Error('Base URL 不能携带查询参数或片段')
  const normalized = trimmed.replace(/\/+$/, '')
  // DSH 的 DeepSeek adapter 走 Anthropic Messages 端点；用户填官方根地址时自动补 /anthropic。
  return normalized === 'https://api.deepseek.com' ? 'https://api.deepseek.com/anthropic' : normalized
}

function updateEnvText(existing: string, updates: Record<string, string | undefined>): string {
  const keys = new Set(Object.keys(updates))
  const seen = new Set<string>()
  const output: string[] = []
  for (const line of existing.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/)
    if (!match || !keys.has(match[1])) {
      if (line.trim()) output.push(line)
      continue
    }
    const key = match[1]
    if (seen.has(key)) continue
    seen.add(key)
    const value = updates[key]
    if (value !== undefined) output.push(`${key}=${value}`)
  }
  for (const [key, value] of Object.entries(updates)) {
    if (!seen.has(key) && value !== undefined) output.push(`${key}=${value}`)
  }
  return output.join('\n') + (output.length ? '\n' : '')
}

/** Best-effort: restrict a credential file to the current user, SYSTEM, and Administrators. */
function restrictCredentialFile(path: string): void {
  if (process.platform !== 'win32') {
    try {
      chmodSync(path, 0o600)
    } catch {
      // Best effort on non-Windows filesystems.
    }
    return
  }
  try {
    const who = spawnSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true })
    const sid = who.stdout?.match(/S-\d-\d+-[\d-]+/)?.[0]
    if (!sid) return
    spawnSync(
      'icacls',
      [path, '/inheritance:r', '/grant:r', `*${sid}:(F)`, '/grant:r', '*S-1-5-18:(F)', '/grant:r', '*S-1-5-32-544:(F)'],
      { encoding: 'utf8', windowsHide: true, stdio: 'ignore' },
    )
  } catch {
    // ACL tightening is defense-in-depth; the write itself already succeeded.
  }
}

/** Persist a new DeepSeek API key (and optional base URL) into the per-user credential file. */
export function saveApiKey(config: GatewayConfig, apiKey: unknown, baseUrl?: unknown): CredentialStatus {
  if (typeof apiKey !== 'string') throw new Error('API Key 必须是字符串')
  if (baseUrl !== undefined && typeof baseUrl !== 'string') throw new Error('Base URL 必须是字符串')
  const key = validateKey(apiKey)
  const normalizedBase = validateBaseUrl(baseUrl)
  const path = config.credentialsPath
  mkdirSync(dirname(path), { recursive: true })
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const content = updateEnvText(existing, {
    DEEPSEEK_API_KEY: key,
    ...(normalizedBase !== undefined ? { DEEPSEEK_BASE_URL: normalizedBase || undefined } : {}),
  })
  writeFileSync(path, content, { mode: 0o600 })
  restrictCredentialFile(path)
  return getCredentialStatus(config)
}

/** Remove the app-saved DeepSeek API key (and its base URL) so resolution falls back to env / legacy .env. */
export function clearApiKey(config: GatewayConfig): CredentialStatus {
  const path = config.credentialsPath
  if (existsSync(path)) {
    const existing = readFileSync(path, 'utf8')
    const content = updateEnvText(existing, {
      DEEPSEEK_API_KEY: undefined,
      DEEPSEEK_BASE_URL: undefined,
    })
    if (content.trim()) {
      writeFileSync(path, content, { mode: 0o600 })
      restrictCredentialFile(path)
    } else {
      rmSync(path, { force: true })
    }
  }
  return getCredentialStatus(config)
}

/** Persist one non-DeepSeek provider key into the per-user credential file. */
export function saveProviderKey(config: GatewayConfig, provider: string, apiKey: unknown): CredentialStatus {
  if (typeof apiKey !== 'string') throw new Error('API Key 必须是字符串')
  const spec = providerSpec(provider)
  if (spec.id === 'deepseek') return saveApiKey(config, apiKey)
  const key = validateKey(apiKey)
  const path = config.credentialsPath
  mkdirSync(dirname(path), { recursive: true })
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const content = updateEnvText(existing, { [spec.keyEnv]: key })
  writeFileSync(path, content, { mode: 0o600 })
  restrictCredentialFile(path)
  return getCredentialStatus(config)
}

/** Remove one app-saved provider key so resolution falls back to env / legacy .env. */
export function clearProviderKey(config: GatewayConfig, provider: string): CredentialStatus {
  const spec = providerSpec(provider)
  if (spec.id === 'deepseek') return clearApiKey(config)
  const path = config.credentialsPath
  if (existsSync(path)) {
    const existing = readFileSync(path, 'utf8')
    const content = updateEnvText(existing, { [spec.keyEnv]: undefined })
    if (content.trim()) {
      writeFileSync(path, content, { mode: 0o600 })
      restrictCredentialFile(path)
    } else {
      rmSync(path, { force: true })
    }
  }
  return getCredentialStatus(config)
}
