import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalModelId } from './model-options.ts'
import {
  beijingDate,
  cacheSavingsOf,
  costBreakdownOf,
  type PricingTable,
  type UsageCostBreakdown,
  type UsageSample,
  type UsageSource,
} from './usage.ts'

function optionalPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined
}

/** Map a gateway telemetry event into a usage sample (new TTL/reasoning fields are optional). */
function telemetrySample(event: Record<string, unknown>): UsageSample {
  const cacheWrite5mTokens = optionalPositiveInt(event.cacheWrite5mTokens)
  const cacheWrite1hTokens = optionalPositiveInt(event.cacheWrite1hTokens)
  const reasoningTokens = optionalPositiveInt(event.reasoningTokens)
  return {
    model: typeof event.model === 'string' ? event.model : undefined,
    inputTokens: Number(event.inputTokens) || 0,
    outputTokens: Number(event.outputTokens) || 0,
    cacheReadTokens: Number(event.cacheReadTokens) || 0,
    cacheWriteTokens: Number(event.cacheWriteTokens) || 0,
    ...(cacheWrite5mTokens === undefined ? {} : { cacheWrite5mTokens }),
    ...(cacheWrite1hTokens === undefined ? {} : { cacheWrite1hTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  }
}

/** Coarse vendor grouping for the sidebar token panel (model-id prefix based). */
export function vendorOfModel(model: string): string {
  const m = model.toLowerCase()
  if (m.startsWith('deepseek')) return 'DeepSeek'
  if (m.startsWith('minimax')) return 'MiniMax'
  if (m.startsWith('glm')) return 'GLM'
  if (m.startsWith('kimi')) return 'Kimi'
  if (m.startsWith('hy4') || m.startsWith('hunyuan')) return '腾讯'
  return '其他'
}

/** Cache health metrics attached to a range or a model row. */
export interface UsageCacheMetrics {
  /** cacheReadTokens / inputSideTokens (0 when there is no input-side token). */
  hitRate: number
  /** Estimated CNY saved versus pricing all input-side tokens at the miss rate (0 for unpriced calls). */
  estimatedSavings: number
  /** Estimated CNY cost split; component sum equals the priced cost. */
  costSplit: UsageCostBreakdown
}

function emptyCostSplit(): UsageCostBreakdown {
  return { inputMiss: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
}

function addCostSplit(target: UsageCostBreakdown, part: UsageCostBreakdown): void {
  target.inputMiss += part.inputMiss
  target.cacheRead += part.cacheRead
  target.cacheWrite += part.cacheWrite
  target.output += part.output
}

export interface ModelTokenRow extends UsageCacheMetrics {
  /** Canonical model id (legacy aliases merged, e.g. deepseek-v4-flash -> deepseek-flash). */
  model: string
  vendor: string
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Cache write tokens split by TTL (5m/1h); 5m is derived when a legacy row has no split. */
  cacheWrite5mTokens: number
  cacheWrite1hTokens: number
  reasoningTokens: number
  /** Input-side total under the gateway convention: input + cache read + cache write. */
  inputSideTokens: number
  /** inputSideTokens + outputTokens. */
  totalTokens: number
  /** Estimated CNY cost under the bundled/custom pricing; 0 when the model is not priced. */
  cost: number
}

export interface ModelTokenUsage {
  /** 0 = every ledger file on disk; N>0 = the most recent N Beijing days including today. */
  days: number
  dates: string[]
  totals: {
    calls: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    cacheWrite5mTokens: number
    cacheWrite1hTokens: number
    reasoningTokens: number
    inputSideTokens: number
    totalTokens: number
    cost: number
  } & UsageCacheMetrics
  rows: ModelTokenRow[]
}

interface LedgerEntry extends UsageSample {
  key: string
  ts: number
}

export interface UsageModelSummary {
  model: string
  calls: number
  cost: number
  outputTokens: number
}

export interface UsageSourceSummary {
  source: UsageSource
  calls: number
  cost: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
}

export interface UsageSummary extends UsageCacheMetrics {
  date: string
  currency: 'CNY'
  cost: number
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWrite5mTokens: number
  cacheWrite1hTokens: number
  reasoningTokens: number
  byModel: UsageModelSummary[]
  bySource: UsageSourceSummary[]
  unknownModels: string[]
  pricingNote: string
}

export interface SessionUsageSummary extends UsageCacheMetrics {
  sessionId: string
  currency: 'CNY'
  cost: number
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWrite5mTokens: number
  cacheWrite1hTokens: number
  reasoningTokens: number
  byModel: UsageModelSummary[]
  bySource: UsageSourceSummary[]
  unknownModels: string[]
  pricingNote: string
}

type UsageTotals = Pick<
  UsageSummary,
  | 'cost' | 'calls' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'
  | 'cacheWrite5mTokens' | 'cacheWrite1hTokens' | 'reasoningTokens' | 'byModel' | 'bySource' | 'unknownModels'
  | 'hitRate' | 'estimatedSavings' | 'costSplit'
>

function summarizeSamples(samples: Array<UsageSample & { ts: number }>, pricing: PricingTable): UsageTotals {
  const totals: UsageTotals = {
    cost: 0,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    reasoningTokens: 0,
    hitRate: 0,
    estimatedSavings: 0,
    costSplit: emptyCostSplit(),
    byModel: [],
    bySource: [],
    unknownModels: [],
  }
  const byModel = new Map<string, UsageModelSummary>()
  const bySource = new Map<UsageSource, UsageSourceSummary>()
  for (const sample of samples) {
    totals.calls++
    totals.inputTokens += sample.inputTokens || 0
    totals.outputTokens += sample.outputTokens || 0
    totals.cacheReadTokens += sample.cacheReadTokens || 0
    totals.cacheWriteTokens += sample.cacheWriteTokens || 0
    totals.cacheWrite1hTokens += sample.cacheWrite1hTokens || 0
    totals.cacheWrite5mTokens += sample.cacheWrite5mTokens ?? Math.max(0, (sample.cacheWriteTokens || 0) - (sample.cacheWrite1hTokens || 0))
    totals.reasoningTokens += sample.reasoningTokens || 0
    const source: UsageSource = sample.source ?? 'session'
    const sourceBucket = bySource.get(source) ?? {
      source,
      calls: 0,
      cost: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
    }
    sourceBucket.calls++
    sourceBucket.inputTokens += sample.inputTokens || 0
    sourceBucket.cacheReadTokens += sample.cacheReadTokens || 0
    sourceBucket.outputTokens += sample.outputTokens || 0
    bySource.set(source, sourceBucket)

    const breakdown = costBreakdownOf(sample, sample.ts, pricing)
    if (breakdown === null) {
      const model = sample.model || '（未知模型）'
      if (!totals.unknownModels.includes(model)) totals.unknownModels.push(model)
      continue
    }
    const cost = breakdown.inputMiss + breakdown.cacheRead + breakdown.cacheWrite + breakdown.output
    totals.cost += cost
    addCostSplit(totals.costSplit, breakdown)
    const savings = cacheSavingsOf(sample, sample.ts, pricing)
    if (savings !== null) totals.estimatedSavings += savings
    sourceBucket.cost += cost
    const model = sample.model as string
    const bucket = byModel.get(model) ?? { model, calls: 0, cost: 0, outputTokens: 0 }
    bucket.calls++
    bucket.cost += cost
    bucket.outputTokens += sample.outputTokens || 0
    byModel.set(model, bucket)
  }
  const inputSide = totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
  totals.hitRate = inputSide > 0 ? totals.cacheReadTokens / inputSide : 0
  totals.byModel = [...byModel.values()].sort((a, b) => b.cost - a.cost)
  totals.bySource = [...bySource.values()].sort((a, b) => b.cost - a.cost || b.calls - a.calls)
  return totals
}

/**
 * Per-day token ledger (`data/usage/<YYYY-MM-DD>.jsonl`) with idempotent keys, so a replayed
 * telemetry sample is never counted twice and the total survives a gateway restart.
 */
export class UsageLedger {
  private readonly dir: string
  private readonly pricing: PricingTable
  private seen: { date: string; keys: Set<string> } | null = null
  private backfilled = false

  constructor(dataDir: string, pricing: PricingTable) {
    this.dir = join(dataDir, 'usage')
    this.pricing = pricing
  }

  private pathFor(date: string): string {
    return join(this.dir, `${date}.jsonl`)
  }

  private keysFor(date: string): Set<string> {
    if (this.seen?.date === date) return this.seen.keys
    const keys = new Set<string>()
    const path = this.pathFor(date)
    if (existsSync(path)) {
      for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        try {
          const entry = JSON.parse(line) as LedgerEntry
          if (typeof entry.key === 'string') keys.add(entry.key)
        } catch {
          // A torn trailing line from a crash is skipped.
        }
      }
    }
    this.seen = { date, keys }
    return keys
  }

  record(key: string, sample: UsageSample, at: number): void {
    const date = beijingDate(at)
    const keys = this.keysFor(date)
    if (keys.has(key)) return
    try {
      mkdirSync(this.dir, { recursive: true })
      appendFileSync(this.pathFor(date), JSON.stringify({ key, ts: at, ...sample }) + '\n')
      keys.add(key)
    } catch {
      // Ledger writes must never break a live turn; the next sample retries.
    }
  }

  /**
   * One-time seed from the persisted transcripts, so a restart or an upgrade still shows the
   * model calls made earlier today. Only today's entries are taken; history is left alone.
   */
  backfill(sessionsRoot: string, now: number = Date.now()): void {
    if (this.backfilled) return
    this.backfilled = true
    const today = beijingDate(now)
    let ids: string[] = []
    try {
      ids = readdirSync(sessionsRoot, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
    } catch {
      return
    }
    for (const id of ids) {
      const path = join(sessionsRoot, id, 'events.jsonl')
      if (!existsSync(path)) continue
      let text: string
      try {
        text = readFileSync(path, 'utf8')
      } catch {
        continue
      }
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue
        let entry: { seq?: number; ts?: number; event?: Record<string, unknown> }
        try {
          entry = JSON.parse(line) as { seq?: number; ts?: number; event?: Record<string, unknown> }
        } catch {
          continue
        }
        const event = entry.event
        if (!event || event.type !== 'telemetry' || typeof entry.ts !== 'number') continue
        if (beijingDate(entry.ts) !== today) continue
        const key = `${id}:seq${entry.seq}`
        this.record(key, telemetrySample(event), entry.ts)
      }
    }
  }

  today(now: number = Date.now()): UsageSummary {
    const date = beijingDate(now)
    const entries: Array<UsageSample & { ts: number }> = []
    const path = this.pathFor(date)
    if (existsSync(path)) {
      const seen = new Set<string>()
      for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        let entry: LedgerEntry
        try {
          entry = JSON.parse(line) as LedgerEntry
        } catch {
          continue
        }
        if (typeof entry.key !== 'string' || seen.has(entry.key)) continue
        seen.add(entry.key)
        entries.push(entry)
      }
    }
    return {
      date,
      currency: 'CNY',
      ...summarizeSamples(entries, this.pricing),
      pricingNote: this.pricing.note,
    }
  }

  /**
   * Total spend of one conversation, read from the session transcript itself so it covers all
   * days of a long-running session and does not depend on today's ledger backfill.
   */
  session(sessionId: string, sessionsRoot: string): SessionUsageSummary {
    const path = join(sessionsRoot, sessionId, 'events.jsonl')
    const samples: Array<UsageSample & { ts: number }> = []
    if (existsSync(path)) {
      let text = ''
      try {
        text = readFileSync(path, 'utf8')
      } catch {
        text = ''
      }
      const seen = new Set<number>()
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue
        let entry: { seq?: number; ts?: number; event?: Record<string, unknown> }
        try {
          entry = JSON.parse(line) as { seq?: number; ts?: number; event?: Record<string, unknown> }
        } catch {
          continue
        }
        const event = entry.event
        if (!event || event.type !== 'telemetry' || typeof entry.ts !== 'number' || typeof entry.seq !== 'number') continue
        if (seen.has(entry.seq)) continue
        seen.add(entry.seq)
        samples.push({ ...telemetrySample(event), ts: entry.ts })
      }
    }
    return {
      sessionId,
      currency: 'CNY',
      ...summarizeSamples(samples, this.pricing),
      pricingNote: this.pricing.note,
    }
  }

  /**
   * Cross-day per-model token aggregation for the sidebar panel. Reads the
   * append-only daily ledger files directly (the in-memory `seen` cache is
   * per-day for `record`, so a global key set is used here to stay idempotent
   * across replays). Legacy model aliases are merged via canonicalModelId.
   */
  modelTokenUsage(days = 0, now: number = Date.now()): ModelTokenUsage {
    const allFiles = existsSync(this.dir)
      ? readdirSync(this.dir).filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort()
      : []
    let files = allFiles
    if (days > 0) {
      const earliest = beijingDate(now - (days - 1) * 86_400_000)
      files = allFiles.filter(name => name.slice(0, 10) >= earliest)
    }

    const rows = new Map<string, ModelTokenRow>()
    const seenKeys = new Set<string>()
    const dates: string[] = []
    const totals = {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      reasoningTokens: 0,
      inputSideTokens: 0,
      totalTokens: 0,
      cost: 0,
      hitRate: 0,
      estimatedSavings: 0,
      costSplit: emptyCostSplit(),
    }
    const round2 = (value: number): number => Math.round(value * 100) / 100

    for (const file of files) {
      dates.push(file.slice(0, 10))
      let text = ''
      try {
        text = readFileSync(join(this.dir, file), 'utf8')
      } catch {
        continue
      }
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue
        let entry: LedgerEntry
        try {
          entry = JSON.parse(line) as LedgerEntry
        } catch {
          continue // torn trailing line
        }
        if (typeof entry.key === 'string') {
          if (seenKeys.has(entry.key)) continue
          seenKeys.add(entry.key)
        }
        const model = canonicalModelId(typeof entry.model === 'string' && entry.model.trim() ? entry.model : 'unknown')
        const input = entry.inputTokens || 0
        const output = entry.outputTokens || 0
        const cacheRead = entry.cacheReadTokens || 0
        const cacheWrite = entry.cacheWriteTokens || 0
        const write1h = entry.cacheWrite1hTokens || 0
        const write5m = entry.cacheWrite5mTokens ?? Math.max(0, cacheWrite - write1h)
        const reasoning = entry.reasoningTokens || 0
        const inputSide = input + cacheRead + cacheWrite
        const total = inputSide + output

        let row = rows.get(model)
        if (!row) {
          row = {
            model,
            vendor: vendorOfModel(model),
            calls: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            cacheWrite5mTokens: 0,
            cacheWrite1hTokens: 0,
            reasoningTokens: 0,
            inputSideTokens: 0,
            totalTokens: 0,
            cost: 0,
            hitRate: 0,
            estimatedSavings: 0,
            costSplit: emptyCostSplit(),
          }
          rows.set(model, row)
        }
        row.calls += 1
        row.inputTokens += input
        row.outputTokens += output
        row.cacheReadTokens += cacheRead
        row.cacheWriteTokens += cacheWrite
        row.cacheWrite5mTokens += write5m
        row.cacheWrite1hTokens += write1h
        row.reasoningTokens += reasoning
        row.inputSideTokens += inputSide
        row.totalTokens += total

        const breakdown = costBreakdownOf(entry, entry.ts, this.pricing)
        if (breakdown !== null) {
          const cost = breakdown.inputMiss + breakdown.cacheRead + breakdown.cacheWrite + breakdown.output
          row.cost += cost
          totals.cost += cost
          addCostSplit(row.costSplit, breakdown)
          addCostSplit(totals.costSplit, breakdown)
          const savings = cacheSavingsOf(entry, entry.ts, this.pricing)
          if (savings !== null) {
            row.estimatedSavings += savings
            totals.estimatedSavings += savings
          }
        }

        totals.calls += 1
        totals.inputTokens += input
        totals.outputTokens += output
        totals.cacheReadTokens += cacheRead
        totals.cacheWriteTokens += cacheWrite
        totals.cacheWrite5mTokens += write5m
        totals.cacheWrite1hTokens += write1h
        totals.reasoningTokens += reasoning
        totals.inputSideTokens += inputSide
        totals.totalTokens += total
      }
    }

    const roundSplit = (split: UsageCostBreakdown): UsageCostBreakdown => ({
      inputMiss: round2(split.inputMiss),
      cacheRead: round2(split.cacheRead),
      cacheWrite: round2(split.cacheWrite),
      output: round2(split.output),
    })
    for (const row of rows.values()) {
      row.hitRate = row.inputSideTokens > 0 ? row.cacheReadTokens / row.inputSideTokens : 0
    }
    totals.hitRate = totals.inputSideTokens > 0 ? totals.cacheReadTokens / totals.inputSideTokens : 0
    const rowList = [...rows.values()]
      .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls || a.model.localeCompare(b.model))
      .map(row => ({
        ...row,
        cost: round2(row.cost),
        estimatedSavings: round2(row.estimatedSavings),
        costSplit: roundSplit(row.costSplit),
      }))

    return {
      days,
      dates,
      totals: {
        ...totals,
        cost: round2(totals.cost),
        estimatedSavings: round2(totals.estimatedSavings),
        costSplit: roundSplit(totals.costSplit),
      },
      rows: rowList,
    }
  }
}
