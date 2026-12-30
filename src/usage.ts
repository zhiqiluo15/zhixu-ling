/**
 * 计费规则：价格表与峰谷时段来自外部 `pricing.json`（按调用时间选择生效条目）。
 * 当前价格来源：官方模型 & 价格页，核验日期 2026-12-18。
 */
import { existsSync, readFileSync } from 'node:fs'
import { canonicalModelId } from './model-options.ts'

export interface PriceBand {
  /** 输入（缓存命中） */
  cacheHit: number
  /** 输入（缓存未命中） */
  cacheMiss: number
  output: number
  /** 缓存写入 5 分钟档（元/百万 tokens）；缺省按 cacheMiss 计（Kimi 5m 与未命中同价）。 */
  cacheWrite5m?: number
  /** 缓存写入 1 小时档（元/百万 tokens）；缺省时遇到 1h 写入将返回不计价（不猜价）。 */
  cacheWrite1h?: number
  /** 缓存存储（元/百万 tokens/小时）；GLM 当前限时免费且不随请求返回，仅预留。 */
  cacheStorage?: number
}

export interface ModelPricing {
  offPeak: PriceBand
  peak: PriceBand
}

export interface PricingEntry extends ModelPricing {
  /** 生效日期（北京时间 YYYY-MM-DD，含当日）。 */
  effectiveFrom: string
}

export interface PeakWindow {
  startMinute: number
  endMinute: number
}

export interface PricingTable {
  note: string
  /** 工作日星期集合（Intl en-US 短名：Sun/Mon/Tue/Wed/Thu/Fri/Sat）。 */
  weekdays: Set<string>
  windows: PeakWindow[]
  /** 法定节假日（YYYY-MM-DD），按空闲价计。 */
  holidays: Set<string>
  /** 调休上班日（YYYY-MM-DD），即使落在周末也按工作日高峰规则计。 */
  extraWorkdays: Set<string>
  models: Record<string, PricingEntry[]>
}

/** 账本调用来源：会话主链路、对话沉淀、知识库问答。 */
export type UsageSource = 'session' | 'distill' | 'ask'

export interface UsageSample {
  model?: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** 缓存写入 5 分钟档；缺省时按 cacheWriteTokens - cacheWrite1hTokens 计（兼容旧记录）。 */
  cacheWrite5mTokens?: number
  /** 缓存写入 1 小时档。 */
  cacheWrite1hTokens?: number
  /** 缓存存储 token 量（按小时计费的厂商维度；当前无逐请求字段，仅预留）。 */
  cacheStorageTokens?: number
  reasoningTokens?: number
  source?: UsageSource
}

const WEEKDAYS = new Set(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'])
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const WINDOW_RE = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalid(source: string, message: string): never {
  throw new Error(`价格配置无效（${source}）：${message}`)
}

function parseDate(value: unknown, what: string, source: string): string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) invalid(source, `${what} 需为 YYYY-MM-DD`)
  const date = new Date(`${value}T00:00:00Z`)
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    invalid(source, `${what} 不是有效日期：${value}`)
  }
  return value
}

function parseDateList(value: unknown, what: string, source: string): Set<string> {
  if (value === undefined) return new Set()
  if (!Array.isArray(value)) invalid(source, `${what} 需为日期数组`)
  const dates = new Set<string>()
  for (const item of value) dates.add(parseDate(item, what, source))
  return dates
}

function parseOptionalRate(value: unknown, what: string, source: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) invalid(source, `${what} 需为非负数字`)
  return value
}

function parseBand(value: unknown, what: string, source: string): PriceBand {
  if (!isRecord(value)) invalid(source, `${what} 需为对象`)
  const numbers: Record<'cacheHit' | 'cacheMiss' | 'output', number> = { cacheHit: 0, cacheMiss: 0, output: 0 }
  for (const key of ['cacheHit', 'cacheMiss', 'output'] as const) {
    const raw = value[key]
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      invalid(source, `${what}.${key} 需为非负数字`)
    }
    numbers[key] = raw
  }
  const cacheWrite5m = parseOptionalRate(value.cacheWrite5m, `${what}.cacheWrite5m`, source)
  const cacheWrite1h = parseOptionalRate(value.cacheWrite1h, `${what}.cacheWrite1h`, source)
  const cacheStorage = parseOptionalRate(value.cacheStorage, `${what}.cacheStorage`, source)
  return {
    ...numbers,
    ...(cacheWrite5m === undefined ? {} : { cacheWrite5m }),
    ...(cacheWrite1h === undefined ? {} : { cacheWrite1h }),
    ...(cacheStorage === undefined ? {} : { cacheStorage }),
  }
}

export function parsePricingConfig(raw: unknown, source = 'pricing.json'): PricingTable {
  if (!isRecord(raw)) invalid(source, '根需为 JSON 对象')
  if (typeof raw.note !== 'string' || !raw.note.trim()) invalid(source, 'note 需为非空字符串')
  if (!isRecord(raw.peak)) invalid(source, 'peak 需为对象')
  const weekdaysRaw = raw.peak.weekdays
  if (!Array.isArray(weekdaysRaw) || weekdaysRaw.length === 0) invalid(source, 'peak.weekdays 需为非空数组')
  const weekdays = new Set<string>()
  for (const day of weekdaysRaw) {
    if (typeof day !== 'string' || !WEEKDAYS.has(day)) invalid(source, `peak.weekdays 含无效星期：${JSON.stringify(day)}`)
    weekdays.add(day)
  }
  const windowsRaw = raw.peak.windows
  if (!Array.isArray(windowsRaw) || windowsRaw.length === 0) invalid(source, 'peak.windows 需为非空数组')
  const windows: PeakWindow[] = []
  for (const item of windowsRaw) {
    const match = typeof item === 'string' ? WINDOW_RE.exec(item) : null
    if (!match) invalid(source, `peak.windows 时段格式应为 HH:MM-HH:MM：${JSON.stringify(item)}`)
    const startMinute = Number(match[1]) * 60 + Number(match[2])
    const endMinute = Number(match[3]) * 60 + Number(match[4])
    if (endMinute <= startMinute) invalid(source, `peak.windows 结束时间必须晚于开始时间：${item}`)
    windows.push({ startMinute, endMinute })
  }
  const holidays = parseDateList(raw.peak.holidays, 'peak.holidays', source)
  const extraWorkdays = parseDateList(raw.peak.extraWorkdays, 'peak.extraWorkdays', source)

  if (!isRecord(raw.models)) invalid(source, 'models 需为对象')
  const modelNames = Object.keys(raw.models)
  if (modelNames.length === 0) invalid(source, 'models 不能为空')
  const models: Record<string, PricingEntry[]> = {}
  for (const model of modelNames) {
    const list = raw.models[model]
    if (!Array.isArray(list) || list.length === 0) invalid(source, `models.${model} 需为非空数组`)
    const entries: PricingEntry[] = []
    const seenDates = new Set<string>()
    for (let index = 0; index < list.length; index++) {
      const entry = list[index]
      const where = `models.${model}[${index}]`
      if (!isRecord(entry)) invalid(source, `${where} 需为对象`)
      const effectiveFrom = parseDate(entry.effectiveFrom, `${where}.effectiveFrom`, source)
      if (seenDates.has(effectiveFrom)) invalid(source, `${where}.effectiveFrom 重复：${effectiveFrom}`)
      seenDates.add(effectiveFrom)
      entries.push({
        effectiveFrom,
        offPeak: parseBand(entry.offPeak, `${where}.offPeak`, source),
        peak: parseBand(entry.peak, `${where}.peak`, source),
      })
    }
    entries.sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))
    models[model] = entries
  }
  return { note: raw.note, weekdays, windows, holidays, extraWorkdays, models }
}

export function loadPricingConfig(filePath: string): PricingTable {
  if (!existsSync(filePath)) throw new Error(`无法读取价格配置 ${filePath}：文件不存在`)
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch (error) {
    throw new Error(`无法读取价格配置 ${filePath}：${error instanceof Error ? error.message : String(error)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`价格配置不是合法 JSON（${filePath}）：${error instanceof Error ? error.message : String(error)}`)
  }
  return parsePricingConfig(parsed, filePath)
}

function beijingParts(at: number): { weekday: string; year: string; month: string; day: string; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(at))
  const map: Record<string, string> = {}
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value
  }
  const rawHour = Number(map.hour ?? '0')
  return {
    weekday: map.weekday ?? '',
    year: map.year ?? '1970',
    month: map.month ?? '01',
    day: map.day ?? '01',
    hour: Number.isFinite(rawHour) ? rawHour % 24 : 0,
    minute: Number(map.minute ?? '0') || 0,
  }
}

/** `YYYY-MM-DD` in Beijing time, so the day boundary matches the pricing bands. */
export function beijingDate(at: number): string {
  const parts = beijingParts(at)
  return `${parts.year}-${parts.month}-${parts.day}`
}

/** 选择调用时间 `at` 适用的价格（`effectiveFrom` <= 调用当日北京时间的最新条目）。 */
export function pricingFor(model: string | undefined, at: number, table: PricingTable): ModelPricing | null {
  if (!model) return null
  const canonical = canonicalModelId(model)
  const entries = table.models[canonical] ?? table.models[model]
  if (!entries || entries.length === 0) return null
  const date = beijingDate(at)
  let chosen: PricingEntry | null = null
  for (const entry of entries) {
    if (entry.effectiveFrom <= date) chosen = entry
  }
  return chosen ? { offPeak: chosen.offPeak, peak: chosen.peak } : null
}

/** 峰谷：按配置的北京时间工作日/节假日与时段；默认周一至周五 9:00–12:00、14:00–18:00 为高峰。 */
export function isPeak(at: number, table: PricingTable): boolean {
  const parts = beijingParts(at)
  const date = `${parts.year}-${parts.month}-${parts.day}`
  if (table.holidays.has(date)) return false
  const workday = table.extraWorkdays.has(date) || table.weekdays.has(parts.weekday)
  if (!workday) return false
  const minutes = parts.hour * 60 + parts.minute
  return table.windows.some(window => minutes >= window.startMinute && minutes < window.endMinute)
}

/** 单次调用估算费用拆分（元）；分项之和等于 `costOf`。 */
export interface UsageCostBreakdown {
  /** 未缓存输入（缓存未命中）费用。 */
  inputMiss: number
  /** 缓存读取费用。 */
  cacheRead: number
  /** 缓存写入费用（5m/1h 合计）。 */
  cacheWrite: number
  /** 输出费用（含推理 token）。 */
  output: number
}

/**
 * 单次调用费用拆分（元）。与 `costOf` 同口径、同校验；未知模型或 1h 写入缺价目返回 null。
 */
export function costBreakdownOf(sample: UsageSample, at: number, table: PricingTable): UsageCostBreakdown | null {
  const pricing = pricingFor(sample.model, at, table)
  if (!pricing) return null
  const band = isPeak(at, table) ? pricing.peak : pricing.offPeak
  const write1h = Math.max(0, sample.cacheWrite1hTokens ?? 0)
  if (write1h > 0 && band.cacheWrite1h === undefined) return null
  const write5m = sample.cacheWrite5mTokens !== undefined
    ? Math.max(0, sample.cacheWrite5mTokens)
    : Math.max(0, sample.cacheWriteTokens - write1h)
  const write5Rate = band.cacheWrite5m ?? band.cacheMiss
  const write1Rate = band.cacheWrite1h ?? band.cacheMiss
  return {
    inputMiss: sample.inputTokens * band.cacheMiss / 1_000_000,
    cacheRead: sample.cacheReadTokens * band.cacheHit / 1_000_000,
    cacheWrite: (write5m * write5Rate + write1h * write1Rate) / 1_000_000,
    output: sample.outputTokens * band.output / 1_000_000,
  }
}

/**
 * 单次调用费用（元）。DSH 的 usage 计数互不重叠：`inputTokens` 只含未缓存输入，
 * 缓存命中/写入单独报告；缓存写入按 TTL 档位分别计价（5m 缺省按未命中价，
 * 1h 必须有显式价目，否则返回 null 不猜价）。未知模型 / 尚无生效价格返回 null。
 * `cacheStorageTokens` 目前无逐请求时长来源，不参与单次计价（GLM 存储当前限时免费）。
 */
export function costOf(sample: UsageSample, at: number, table: PricingTable): number | null {
  const breakdown = costBreakdownOf(sample, at, table)
  return breakdown === null
    ? null
    : breakdown.inputMiss + breakdown.cacheRead + breakdown.cacheWrite + breakdown.output
}

/**
 * 缓存预估节省（元）：把全部输入侧 token（未命中 + 缓存读 + 缓存写）都按未命中输入价计费
 * 的基线，减去实际输入侧费用。输出费用两侧相同，不计入。未知模型/缺价目返回 null。
 */
export function cacheSavingsOf(sample: UsageSample, at: number, table: PricingTable): number | null {
  const pricing = pricingFor(sample.model, at, table)
  if (!pricing) return null
  const breakdown = costBreakdownOf(sample, at, table)
  if (breakdown === null) return null
  const band = isPeak(at, table) ? pricing.peak : pricing.offPeak
  const inputSide = sample.inputTokens + sample.cacheReadTokens + sample.cacheWriteTokens
  const baselineInput = inputSide * band.cacheMiss / 1_000_000
  return baselineInput - (breakdown.inputMiss + breakdown.cacheRead + breakdown.cacheWrite)
}

/**
 * 单次调用未命中 token 在本档价目下的费用（元）。未知模型 / 1h 写入缺价目返回 null。
 * 诊断尖峰时用：把未命中 token 折算成钱，避免用户对着 token 数猜成本。
 */
export function inputMissCostOf(sample: UsageSample, at: number, table: PricingTable): number | null {
  const breakdown = costBreakdownOf(sample, at, table)
  return breakdown === null ? null : breakdown.inputMiss
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

/**
 * Parse an OpenAI-compatible response `usage` into the ledger's disjoint
 * convention: `inputTokens` is uncached input only, cached reads/writes are
 * reported separately. Supports DeepSeek `prompt_cache_hit_tokens` and
 * `prompt_tokens_details.cached_tokens/cache_write_tokens`.
 * @returns null when the payload carries no usage.
 */
export function usageFromOpenAiResponse(raw: unknown, fallbackModel?: string): UsageSample | null {
  if (!isRecord(raw)) return null
  const prompt = nonNegativeInt(raw.prompt_tokens)
  const completion = nonNegativeInt(raw.completion_tokens)
  const promptDetails = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {}
  const completionDetails = isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details : {}
  const hit = nonNegativeInt(promptDetails.cached_tokens) || nonNegativeInt(raw.prompt_cache_hit_tokens) || nonNegativeInt(raw.cached_tokens)
  const write = nonNegativeInt(promptDetails.cache_write_tokens) || nonNegativeInt(raw.prompt_cache_write_tokens)
  const miss = nonNegativeInt(raw.prompt_cache_miss_tokens)
  const input = raw.prompt_tokens === undefined && miss > 0 ? miss : Math.max(0, prompt - hit - write)
  if (input + completion + hit + write === 0) return null
  const reasoning = nonNegativeInt(completionDetails.reasoning_tokens) || nonNegativeInt(raw.reasoning_tokens)
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : fallbackModel
  return {
    ...(model ? { model } : {}),
    inputTokens: input,
    outputTokens: completion,
    cacheReadTokens: hit,
    cacheWriteTokens: write,
    ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  }
}
