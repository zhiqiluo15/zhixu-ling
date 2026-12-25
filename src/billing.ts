import { loadDotEnv } from './config.ts'

export type BalanceProvider = 'deepseek' | 'minimax' | 'glm' | 'kimi' | 'tencent'

export interface BalanceEntry {
  name: string
  providerName?: string
  maskedKey: string
  provider: BalanceProvider
  ok: boolean
  isAvailable?: boolean
  currency?: string
  totalBalance?: string
  grantedBalance?: string
  toppedUpBalance?: string
  error?: string
}

export interface BalancesResult {
  balances: BalanceEntry[]
  fetchedAt: number
}

interface KeyCandidate {
  name: string
  key: string
  baseUrl: string
}

const DEEPSEEK_KEY_PATTERN = /^DEEPSEEK_API_KEY(?:_[A-Za-z0-9]+)?$/

export function maskKey(key: string): string {
  if (key.length <= 8) return '****'
  return `${key.slice(0, 3)}****${key.slice(-4)}`
}

/** Collect DeepSeek-key env vars; precedence per key: app-saved credentials > process env > legacy .env. */
export function collectDeepSeekKeys(dotenvPath: string, credentialsPath?: string): KeyCandidate[] {
  const legacyEnv = loadDotEnv(dotenvPath)
  const credentialEnv = credentialsPath ? loadDotEnv(credentialsPath) : {}
  const fileEnv = { ...legacyEnv, ...credentialEnv }
  const names = new Set<string>()
  for (const name of Object.keys(fileEnv)) {
    if (DEEPSEEK_KEY_PATTERN.test(name) && fileEnv[name]?.trim()) names.add(name)
  }
  for (const name of Object.keys(process.env)) {
    if (DEEPSEEK_KEY_PATTERN.test(name) && process.env[name]?.trim()) names.add(name)
  }
  const ordered = [...names].sort((a, b) => {
    if (a === 'DEEPSEEK_API_KEY') return -1
    if (b === 'DEEPSEEK_API_KEY') return 1
    return a.localeCompare(b)
  })
  return ordered.map(name => {
    const suffix = name === 'DEEPSEEK_API_KEY' ? '' : name.slice('DEEPSEEK_API_KEY'.length)
    const baseVar = `DEEPSEEK_BASE_URL${suffix}`
    const baseUrl =
      credentialEnv[baseVar] ??
      process.env[baseVar] ??
      legacyEnv[baseVar] ??
      (suffix === ''
        ? process.env.DEEPSEEK_BASE_URL ?? legacyEnv.DEEPSEEK_BASE_URL
        : undefined) ??
      'https://api.deepseek.com'
    return {
      name,
      key: (credentialEnv[name] ?? process.env[name] ?? legacyEnv[name] ?? '').trim(),
      baseUrl,
    }
  })
}

interface DeepSeekBalanceInfo {
  currency?: string
  total_balance?: string
  granted_balance?: string
  topped_up_balance?: string
}

interface DeepSeekBalanceResponse {
  is_available?: boolean
  balance_infos?: DeepSeekBalanceInfo[]
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function optionalString(value: unknown): string | undefined {
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  return undefined
}

async function fetchDeepSeekBalance(candidate: KeyCandidate, fetchImpl: typeof fetch): Promise<BalanceEntry> {
  const base = candidate.baseUrl.replace(/\/+$/, '')
  try {
    const response = await fetchImpl(`${base}/user/balance`, {
      headers: {
        Authorization: `Bearer ${candidate.key}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 120)
      return {
        name: candidate.name,
        providerName: 'DeepSeek',
        maskedKey: maskKey(candidate.key),
        provider: 'deepseek',
        ok: false,
        error: `HTTP ${response.status}${detail ? ` ${detail}` : ''}`,
      }
    }
    const data = (await response.json()) as DeepSeekBalanceResponse
    const info = Array.isArray(data.balance_infos) ? data.balance_infos[0] : undefined
    return {
      name: candidate.name,
      providerName: 'DeepSeek',
      maskedKey: maskKey(candidate.key),
      provider: 'deepseek',
      ok: true,
      isAvailable: data.is_available === true,
      currency: info?.currency,
      totalBalance: info?.total_balance,
      grantedBalance: info?.granted_balance,
      toppedUpBalance: info?.topped_up_balance,
    }
  } catch (error) {
    return {
      name: candidate.name,
      providerName: 'DeepSeek',
      maskedKey: maskKey(candidate.key),
      provider: 'deepseek',
      ok: false,
      error: errorText(error),
    }
  }
}

/** MiniMax 按量计费余额：GET https://api.minimaxi.com/account/query_balance（人民币元）。 */
async function fetchMiniMaxBalance(key: string, fetchImpl: typeof fetch): Promise<BalanceEntry> {
  const entryBase: BalanceEntry = {
    name: 'MINIMAX_API_KEY',
    providerName: 'MiniMax',
    maskedKey: maskKey(key),
    provider: 'minimax',
    ok: false,
  }
  try {
    const response = await fetchImpl('https://api.minimaxi.com/account/query_balance', {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 120)
      return { ...entryBase, error: `HTTP ${response.status}${detail ? ` ${detail}` : ''}` }
    }
    const data = (await response.json()) as {
      available_amount?: unknown
      cash_balance?: unknown
      voucher_balance?: unknown
      base_resp?: { status_code?: unknown; status_msg?: unknown }
    }
    const statusCode = typeof data.base_resp?.status_code === 'number' ? data.base_resp.status_code : 0
    if (statusCode !== 0) {
      const message = optionalString(data.base_resp?.status_msg) || '未知错误'
      return { ...entryBase, error: `接口错误 ${statusCode}: ${message}` }
    }
    if (data.available_amount === undefined || data.available_amount === null) {
      return { ...entryBase, error: '响应缺少 available_amount' }
    }
    return {
      ...entryBase,
      ok: true,
      currency: 'CNY',
      totalBalance: String(data.available_amount),
      grantedBalance: optionalString(data.voucher_balance),
      toppedUpBalance: optionalString(data.cash_balance),
    }
  } catch (error) {
    return { ...entryBase, error: errorText(error) }
  }
}

/** Kimi 余额：GET https://api.moonshot.cn/v1/users/me/balance（人民币元）。 */
async function fetchKimiBalance(key: string, fetchImpl: typeof fetch): Promise<BalanceEntry> {
  const entryBase: BalanceEntry = {
    name: 'KIMI_API_KEY',
    providerName: 'Kimi',
    maskedKey: maskKey(key),
    provider: 'kimi',
    ok: false,
  }
  try {
    const response = await fetchImpl('https://api.moonshot.cn/v1/users/me/balance', {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 120)
      return { ...entryBase, error: `HTTP ${response.status}${detail ? ` ${detail}` : ''}` }
    }
    const payload = (await response.json()) as {
      code?: unknown
      status?: unknown
      data?: { available_balance?: unknown; voucher_balance?: unknown; cash_balance?: unknown }
      error?: { message?: unknown }
    }
    if (payload.code !== 0 || payload.status === false || !payload.data) {
      const message = optionalString(payload.error?.message) || optionalString(payload.code) || '未知错误'
      return { ...entryBase, error: `接口错误: ${message}` }
    }
    if (payload.data.available_balance === undefined || payload.data.available_balance === null) {
      return { ...entryBase, error: '响应缺少 available_balance' }
    }
    return {
      ...entryBase,
      ok: true,
      currency: 'CNY',
      totalBalance: String(payload.data.available_balance),
      grantedBalance: optionalString(payload.data.voucher_balance),
      toppedUpBalance: optionalString(payload.data.cash_balance),
    }
  } catch (error) {
    return { ...entryBase, error: errorText(error) }
  }
}

/** GLM 余额：GET https://open.bigmodel.cn/api/biz/account/query-customer-account-report（人民币元；API Key 可直接鉴权）。 */
async function fetchGlmBalance(key: string, fetchImpl: typeof fetch): Promise<BalanceEntry> {
  const entryBase: BalanceEntry = {
    name: 'GLM_API_KEY',
    providerName: 'GLM',
    maskedKey: maskKey(key),
    provider: 'glm',
    ok: false,
  }
  try {
    const response = await fetchImpl('https://open.bigmodel.cn/api/biz/account/query-customer-account-report', {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 120)
      return { ...entryBase, error: `HTTP ${response.status}${detail ? ` ${detail}` : ''}` }
    }
    const payload = (await response.json()) as {
      code?: unknown
      msg?: unknown
      success?: unknown
      data?: {
        availableBalance?: unknown
        balance?: unknown
        rechargeAmount?: unknown
        giveAmount?: unknown
      }
    }
    if (payload.success === false || (typeof payload.code === 'number' && payload.code !== 200) || !payload.data) {
      const message = optionalString(payload.msg) || optionalString(payload.code) || '未知错误'
      return { ...entryBase, error: `接口错误: ${message}` }
    }
    const total = payload.data.availableBalance ?? payload.data.balance
    if (total === undefined || total === null) {
      return { ...entryBase, error: '响应缺少 availableBalance' }
    }
    return {
      ...entryBase,
      ok: true,
      currency: 'CNY',
      totalBalance: String(total),
      grantedBalance: optionalString(payload.data.giveAmount),
      toppedUpBalance: optionalString(payload.data.rechargeAmount),
    }
  } catch (error) {
    return { ...entryBase, error: errorText(error) }
  }
}

/** 腾讯 TokenHub：API Key 无公开余额查询接口（账户与套餐用量需腾讯云 TC3 签名 API 或控制台查看），只给明确提示、不发请求。 */
function tencentBalanceEntry(key: string): BalanceEntry {
  return {
    name: 'TENCENT_API_KEY',
    providerName: '腾讯',
    maskedKey: maskKey(key),
    provider: 'tencent',
    ok: false,
    error: '暂不支持通过 API Key 查询余额，请在腾讯云控制台查看',
  }
}

function resolveProviderKey(
  keyEnv: string,
  layers: { legacy: Record<string, string>; credentials: Record<string, string> },
): string {
  return (
    layers.credentials[keyEnv]?.trim() ||
    process.env[keyEnv]?.trim() ||
    layers.legacy[keyEnv]?.trim() ||
    ''
  )
}

/**
 * Query balances for every configured 智心 provider key: DeepSeek（可多 Key）、MiniMax、GLM、Kimi 走各自厂商接口，
 * 腾讯 TokenHub 无公开余额接口只给明确不支持提示。
 * Key 只发往各自厂商端点，匿名化后才返回给 UI。
 */
export async function fetchBalances(
  dotenvPath: string,
  fetchImpl: typeof fetch = fetch,
  credentialsPath?: string,
): Promise<BalancesResult> {
  const legacy = loadDotEnv(dotenvPath)
  const credentials = credentialsPath ? loadDotEnv(credentialsPath) : {}
  const layers = { legacy, credentials }
  const deepKeys = collectDeepSeekKeys(dotenvPath, credentialsPath)
  const minimaxKey = resolveProviderKey('MINIMAX_API_KEY', layers)
  const glmKey = resolveProviderKey('GLM_API_KEY', layers)
  const kimiKey = resolveProviderKey('KIMI_API_KEY', layers)
  const tencentKey = resolveProviderKey('TENCENT_API_KEY', layers)
  const [deepEntries, minimaxEntry, glmEntry, kimiEntry] = await Promise.all([
    Promise.all(deepKeys.map(candidate => fetchDeepSeekBalance(candidate, fetchImpl))),
    minimaxKey ? fetchMiniMaxBalance(minimaxKey, fetchImpl) : Promise.resolve(null),
    glmKey ? fetchGlmBalance(glmKey, fetchImpl) : Promise.resolve(null),
    kimiKey ? fetchKimiBalance(kimiKey, fetchImpl) : Promise.resolve(null),
  ])
  const balances: BalanceEntry[] = [...deepEntries]
  if (minimaxEntry) balances.push(minimaxEntry)
  if (glmEntry) balances.push(glmEntry)
  if (kimiEntry) balances.push(kimiEntry)
  if (tencentKey) balances.push(tencentBalanceEntry(tencentKey))
  return { balances, fetchedAt: Date.now() }
}
