/**
 * 计费规则：价格表与峰谷时段来自外部 `pricing.json`（按调用时间选择生效条目）。
 * 当前价格来源：官方模型 & 价格页，核验日期 2026-12-18。
 */
import { existsSync, readFileSync } from 'node:fs'
import { canonicalModelId } from './model-options.ts'

export interface PriceBand {
  /** 输入（缓存命中） */
  cacheHit: number
  /** 输入（缓存未命中），缓存写入按未命中计价 */
  cacheMiss: number
  output: number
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

export interface UsageSample {
  model?: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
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
  return numbers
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

/**
 * 单次调用费用（元）。DSH 的 usage 计数互不重叠：`inputTokens` 只含未缓存输入，
 * 缓存命中/写入单独报告，所以未命中价要覆盖 `inputTokens + cacheWriteTokens`。
 * 未知模型 / 尚无生效价格返回 null，不猜价格。
 */
export function costOf(sample: UsageSample, at: number, table: PricingTable): number | null {
  const pricing = pricingFor(sample.model, at, table)
  if (!pricing) return null
  const band = isPeak(at, table) ? pricing.peak : pricing.offPeak
  const hit = sample.cacheReadTokens
  const miss = sample.inputTokens + sample.cacheWriteTokens
  return (hit * band.cacheHit + miss * band.cacheMiss + sample.outputTokens * band.output) / 1_000_000
}
