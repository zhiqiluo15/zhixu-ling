#!/usr/bin/env node
/**
 * 只读模型目录探测（P1 模型与依赖守护）：对比五家厂商线上 `GET /models` 与冻结快照内的
 * 运行时模型目录（DeepSeek `DEFAULT_MODELS`、pi-ai `resolveRouteModels` 应用智序 patch 覆盖后的结果）。
 * - 只发 GET /models，不发任何生成请求，零 token 费用；
 * - Key 只从进程环境或 `.env`（默认仓库上级目录 `.env`，可用 `ZHIXU_ENV_FILE`/`--env-file` 覆盖）运行时读取，绝不打印或写入报告；
 * - 线上未明确返回的模态/上下文字段标为未报告，绝不把缺失当不一致（不猜数据）。
 *
 * 用法：
 *   node zhixu/scripts/probe-models.mjs [--env-file <路径>] [--out <报告.json>] [--strict]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { register } from 'tsx/esm/api'

export const ROOT = fileURLToPath(new URL('../..', import.meta.url))
register({ tsconfig: join(ROOT, 'tsconfig.json') })

const llmCatalogMod = await import('../../packages/llm/llm-pi-ai/src/catalog.ts')
const llmConfigMod = await import('../../packages/llm/llm-pi-ai/src/config.ts')
const { DEFAULT_MODELS: DEEPSEEK_DEFAULT_MODELS } = await import('../../packages/llm/llm-deepseek/src/models.ts')

export const PROVIDER_ENV_KEYS = {
  'deepseek-official': 'DEEPSEEK_API_KEY',
  'minimax-cn': 'MINIMAX_API_KEY',
  'zai-coding-cn': 'GLM_API_KEY',
  'moonshotai-cn': 'KIMI_API_KEY',
  'tencent-tokenhub': 'TENCENT_API_KEY',
}

/** 模型列表接口与推理协议端点分离时的显式地址（2026-12-23 实测核验）。 */
const LISTING_URL_OVERRIDES = {
  'minimax-cn': 'https://api.minimaxi.com/v1/models',
}

export function resolveListingUrl(routeKey, profileBaseURL) {
  if (Object.hasOwn(LISTING_URL_OVERRIDES, routeKey)) return LISTING_URL_OVERRIDES[routeKey]
  return `${String(profileBaseURL ?? '').replace(/\/+$/, '')}/models`
}

export function parseEnvFile(text) {
  const out = {}
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const idx = line.indexOf('=')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    let value = line.slice(idx + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

export function readProfileProvidersFromPatch(patchPath) {
  const require = createRequire(join(ROOT, 'package.json'))
  const yaml = require('js-yaml')
  // 只读静态字段：把 !!js 表达式行值替换为 null，绝不执行配置文件里的代码。
  const text = readFileSync(patchPath, 'utf8').replace(/:\s*!!js\s+.*$/gm, ': null')
  const doc = yaml.load(text)
  const rows = (Array.isArray(doc) ? doc : []).flatMap(op => (Array.isArray(op?.insert) ? op.insert : op?.id ? [op] : []))
  const piRow = rows.find(r => r.id === 'llm-pi-ai')
  const acpRow = rows.find(r => r.id === 'acp')
  return {
    providers: piRow?.config?.providers ?? {},
    acpDefaultModel: acpRow?.config?.model ?? null,
  }
}

export function normalizeLiveModalities(row) {
  const raw = row?.input_modalities ?? row?.modalities ?? row?.input
  if (Array.isArray(raw) && raw.every(v => typeof v === 'string' && v.length > 0)) {
    return [...new Set(raw.map(v => v.toLowerCase()))].sort()
  }
  if (typeof raw === 'string' && raw.trim()) {
    return [...new Set(raw.split(/[+,]/).map(v => v.trim().toLowerCase()).filter(Boolean))].sort()
  }
  return null
}

export function extractLiveContextWindow(row) {
  for (const key of ['context_window', 'contextWindow', 'max_context_tokens']) {
    const v = row?.[key]
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
  }
  return null
}

/**
 * 纯比对函数：只在 live 明确给出某字段时比较该字段；返回可直接 JSON 序列化的差异摘要。
 * effectiveModels 统一形状 `{ id, input: string[], contextWindow?: number }`。
 */
export function compareModelCatalog({ routeKey, builtinIds, effectiveModels, liveRows }) {
  const rows = Array.isArray(liveRows) ? liveRows : []
  const skippedRows = rows.filter(r => !r || typeof r.id !== 'string' || r.id.length === 0).length
  const liveIds = [...new Set(rows.filter(r => r && typeof r.id === 'string' && r.id.length > 0).map(r => r.id))].sort()
  const liveSet = new Set(liveIds)
  const builtinSet = new Set(builtinIds)
  const effMap = new Map(effectiveModels.map(m => [m.id, m]))
  const effIds = [...effMap.keys()].sort()

  const modalityDiffs = []
  const contextWindowDiffs = []
  for (const row of rows) {
    if (!row || typeof row.id !== 'string') continue
    const eff = effMap.get(row.id)
    if (!eff) continue
    const liveModalities = normalizeLiveModalities(row)
    if (liveModalities !== null) {
      const cat = [...eff.input].map(m => String(m).toLowerCase()).sort()
      if (JSON.stringify(cat) !== JSON.stringify(liveModalities)) {
        modalityDiffs.push({ id: row.id, catalogInput: cat, liveInput: liveModalities })
      }
    }
    const liveCw = extractLiveContextWindow(row)
    if (liveCw !== null && typeof eff.contextWindow === 'number' && liveCw !== eff.contextWindow) {
      contextWindowDiffs.push({ id: row.id, catalogContextWindow: eff.contextWindow, liveContextWindow: liveCw })
    }
  }

  return {
    routeKey,
    liveCount: liveIds.length,
    builtinCount: builtinSet.size,
    effectiveCount: effMap.size,
    skippedRows,
    liveNotInBuiltin: liveIds.filter(id => !builtinSet.has(id)),
    liveNotInEffective: liveIds.filter(id => !effMap.has(id)),
    effectiveNotInLive: effIds.filter(id => !liveSet.has(id)),
    modalityDiffs,
    contextWindowDiffs,
  }
}

function sanitize(text, secret) {
  let s = String(text ?? '')
  if (secret) s = s.split(secret).join('[redacted]')
  return s.replace(/[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{10,}/g, '[token]').slice(0, 200)
}

async function probeOne({ routeKey, listingUrl, apiKey, envMap, fetchImpl, timeoutMs }) {
  const key = apiKey || envMap[apiKeyEnvFor(routeKey)]
  if (!key) return { routeKey, ok: false, skipped: true, reason: `缺少 ${apiKeyEnvFor(routeKey)}，未探测` }
  try {
    const res = await fetchImpl(listingUrl, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    })
    const text = await res.text()
    if (!res.ok) {
      return { routeKey, ok: false, status: res.status, error: `HTTP ${res.status}: ${sanitize(text, key)}` }
    }
    let body
    try { body = JSON.parse(text) } catch { return { routeKey, ok: false, error: `响应非合法 JSON（HTTP ${res.status}）` } }
    const rows = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : null
    if (!rows) return { routeKey, ok: false, error: `响应缺少模型数组 data（HTTP ${res.status}）` }
    return { routeKey, ok: true, rows }
  } catch (error) {
    return { routeKey, ok: false, error: `请求异常: ${sanitize(error?.message ?? error, key)}` }
  }
}

function apiKeyEnvFor(routeKey) {
  return PROVIDER_ENV_KEYS[routeKey]
}

export async function runModelProbe(options = {}) {
  const envFile = options.envFile ?? process.env.ZHIXU_ENV_FILE ?? join(ROOT, '..', '.env')
  const fileEnv = options.envMap ? {} : (existsSync(envFile) ? parseEnvFile(readFileSync(envFile, 'utf8')) : {})
  const envMap = { ...fileEnv, ...(options.envMap ?? process.env) }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 15000
  const patchPath = options.patchPath ?? join(ROOT, 'zhixu/harness-acp/cordis.patch.yml')
  const { providers: piProviders, acpDefaultModel } = readProfileProvidersFromPatch(patchPath)

  const tasks = []

  // DeepSeek：使用 llm-deepseek DEFAULT_MODELS（部署默认目录）。
  const dsBuiltinIds = DEEPSEEK_DEFAULT_MODELS.map(m => m.id)
  const dsEffective = DEEPSEEK_DEFAULT_MODELS.map(m => ({ id: m.id, input: m.inputModalities ?? ['text'], contextWindow: m.contextWindow }))
  tasks.push((async () => {
    const p = await probeOne({ routeKey: 'deepseek-official', listingUrl: 'https://api.deepseek.com/models', apiKey: envMap.DEEPSEEK_API_KEY, envMap, fetchImpl, timeoutMs })
    const entry = { provider: 'deepseek-official', envKey: 'DEEPSEEK_API_KEY', keyPresent: Boolean(envMap.DEEPSEEK_API_KEY), listingUrl: 'https://api.deepseek.com/models' }
    if (!p.ok) return { ...entry, ...p }
    return { ...entry, ok: true, ...compareModelCatalog({ routeKey: 'deepseek-official', builtinIds: dsBuiltinIds, effectiveModels: dsEffective, liveRows: p.rows }), profileModel: dsEffective.find(m => m.id === acpDefaultModel) ?? null, acpDefaultModel }
  })())

  for (const routeKey of ['minimax-cn', 'zai-coding-cn', 'moonshotai-cn', 'tencent-tokenhub']) {
    const profile = piProviders[routeKey] ?? {}
    const builtinMap = llmCatalogMod.catalogModels(routeKey)
    const builtinIds = [...builtinMap.keys()]
    const catalogReq = {
      provider: routeKey,
      ...(profile.api === undefined ? {} : { api: profile.api }),
      ...(profile.baseURL === undefined ? {} : { baseURL: profile.baseURL }),
      ...(profile.models === undefined ? {} : { models: profile.models }),
      ...(profile.modelOverrides === undefined ? {} : { modelOverrides: profile.modelOverrides }),
      defaultContextWindow: profile.defaultContextWindow ?? llmConfigMod.DEFAULT_CONTEXT_WINDOW,
      defaultMaxTokens: profile.defaultMaxTokens ?? llmConfigMod.DEFAULT_MAX_TOKENS,
      defaultInput: profile.defaultInput ?? llmConfigMod.DEFAULT_INPUT,
    }
    const resolved = llmCatalogMod.resolveRouteModels(catalogReq, 'strict').models
    const effectiveModels = resolved.map(m => ({ id: m.id, input: [...m.input], contextWindow: m.contextWindow }))
    const baseUrl = profile.baseURL ?? llmCatalogMod.catalogProvider(routeKey)?.baseUrl
    const listingUrl = resolveListingUrl(routeKey, baseUrl)
    tasks.push((async () => {
      const p = await probeOne({ routeKey, listingUrl, apiKey: envMap[PROVIDER_ENV_KEYS[routeKey]], envMap, fetchImpl, timeoutMs })
      const entry = { provider: routeKey, envKey: PROVIDER_ENV_KEYS[routeKey], keyPresent: Boolean(envMap[PROVIDER_ENV_KEYS[routeKey]]), effectiveBaseURL: baseUrl ?? null, listingUrl, overrideFields: { baseURL: Boolean(profile.baseURL), modelOverrides: Object.keys(profile.modelOverrides ?? {}).length } }
      if (!p.ok) return { ...entry, ...p }
      return { ...entry, ok: true, ...compareModelCatalog({ routeKey, builtinIds, effectiveModels, liveRows: p.rows }) }
    })())
  }

  const results = await Promise.all(tasks)
  const strictFailures = []
  for (const r of results) {
    if (r.skipped) continue
    if (!r.ok) strictFailures.push(`${r.provider}: 探测失败 ${r.error ?? ''}`)
    if (r.modalityDiffs?.length) strictFailures.push(`${r.provider}: ${r.modalityDiffs.length} 处模态不一致`)
    if (r.provider === 'deepseek-official' && r.profileModel && !r.profileModel.input.includes('image')) {
      strictFailures.push(`${r.provider}: profile 默认模型 ${r.acpDefaultModel} 未声明 image 输入`)
    }
  }
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    baselineTag: 'dsh-v0.3.0-rc.3',
    patchPath,
    providers: results,
    strictFailures,
  }
}

async function main() {
  const argv = process.argv.slice(2)
  let envFile, outPath
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--env-file') envFile = resolve(argv[++i])
    else if (argv[i] === '--out') outPath = resolve(argv[++i])
    else if (argv[i] === '--help') {
      process.stdout.write('用法：node zhixu/scripts/probe-models.mjs [--env-file <.env>] [--out <报告.json>] [--strict]\n')
      process.exit(0)
    }
  }
  const report = await runModelProbe({ ...(envFile ? { envFile } : {}) })
  for (const r of report.providers) {
    if (r.skipped) { process.stdout.write(`[skip] ${r.provider}: ${r.reason}\n`); continue }
    if (!r.ok) { process.stdout.write(`[FAIL] ${r.provider}: ${r.error}（${r.listingUrl}）\n`); continue }
    process.stdout.write(
      `[OK] ${r.provider}: 线上 ${r.liveCount} / pi-ai目录 ${r.builtinCount} / 生效 ${r.effectiveCount}` +
      ` | 线上新增未入目录 ${r.liveNotInBuiltin.length} 个${r.liveNotInBuiltin.length ? ` (${r.liveNotInBuiltin.slice(0, 8).join(', ')}${r.liveNotInBuiltin.length > 8 ? ' …' : ''})` : ''}` +
      ` | 模态不一致 ${r.modalityDiffs.length} 处 | 上下文窗不一致 ${r.contextWindowDiffs.length} 处\n`,
    )
    if (r.profileModel) process.stdout.write(`     profile 默认模型 ${r.acpDefaultModel}: input=${JSON.stringify(r.profileModel.input)} ctx=${r.profileModel.contextWindow}\n`)
  }
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
    process.stdout.write(`报告已写入：${outPath}\n`)
  }
  if (process.argv.includes('--strict') && report.strictFailures.length > 0) {
    process.stderr.write(`[models:probe] --strict 失败项：\n${report.strictFailures.map(s => '  - ' + s).join('\n')}\n`)
    process.exitCode = 1
  }
}

if (import.meta.main || (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]))) {
  await main()
}
