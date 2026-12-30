import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { UsageLedger } from '../src/usage-ledger.ts'
import {
  beijingDate,
  cacheSavingsOf,
  costBreakdownOf,
  costOf,
  isPeak,
  loadPricingConfig,
  parsePricingConfig,
  pricingFor,
  usageFromOpenAiResponse,
  type PricingTable,
} from '../src/usage.ts'

const PRICING: PricingTable = loadPricingConfig(join(dirname(fileURLToPath(import.meta.url)), '..', 'pricing.json'))

/** Timestamp for a Beijing wall clock (UTC+8). */
function beijingMs(year: number, month: number, day: number, hour: number, minute = 0): number {
  return Date.UTC(year, month - 1, day, hour - 8, minute)
}

test('pricing: peak and off-peak bands from pricing.json, legacy ids billed as flash', () => {
  const at = beijingMs(2026, 12, 18, 20)
  assert.equal(pricingFor('deepseek-flash', at, PRICING)?.offPeak.output, 4)
  assert.equal(pricingFor('deepseek-v4-pro', at, PRICING)?.peak.cacheMiss, 9)
  assert.deepEqual(pricingFor('deepseek-v4-flash', at, PRICING), pricingFor('deepseek-flash', at, PRICING))
  assert.equal(pricingFor('some-other-model', at, PRICING), null)
  assert.equal(pricingFor('deepseek-flash', beijingMs(2026, 12, 17, 20), PRICING), null, 'before effectiveFrom has no price')
  assert.ok(PRICING.note.includes('2026-12-18'))
})

test('pricing covers all provider catalog models including the 2026-12-29 additions', () => {
  const at = beijingMs(2026, 12, 29, 20)
  for (const model of [
    'deepseek-flash',
    'deepseek-v4-pro',
    'MiniMax-M2.7',
    'MiniMax-M2.7-highspeed',
    'MiniMax-M3',
    'MiniMax-M3.1-Flash',
    'MiniMax-M4',
    'MiniMax-M4-Highspeed',
    'glm-5.3',
    'glm-5.3-flash',
    'glm-5.4',
    'kimi-k2.6',
    'kimi-k2.7-code',
    'kimi-k2.7-code-highspeed',
    'kimi-k3',
    'kimi-k3.1-pro',
    'kimi-k3.1-pro-highspeed',
    'kimi-k3.2-flash',
  ]) {
    assert.ok(pricingFor(model, at, PRICING), `missing price for ${model}`)
  }
  assert.equal(pricingFor('MiniMax-M4', at, PRICING)?.offPeak.output, 20)
  assert.equal(pricingFor('MiniMax-M3.1-Flash', at, PRICING)?.offPeak.cacheHit, 0.1)
})

test('session spend bills each model step at its own provider price across model switches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-ling-usage-multi-'))
  try {
    const at = beijingMs(2026, 12, 21, 20)
    const sessionDir = join(dir, 'sessions', 's1')
    mkdirSync(sessionDir, { recursive: true })
    const telemetry = (seq: number, model: string, inputTokens: number, outputTokens: number): string =>
      JSON.stringify({
        seq,
        ts: at,
        event: { type: 'telemetry', turn: 1, step: seq, model, inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 },
      })
    writeFileSync(
      join(sessionDir, 'events.jsonl'),
      [
        telemetry(1, 'deepseek-flash', 1_000_000, 0),
        telemetry(2, 'glm-5.4', 1_000_000, 0),
        telemetry(3, 'kimi-k3', 0, 1_000_000),
        telemetry(4, 'MiniMax-M4', 0, 1_000_000),
        '',
      ].join('\n'),
    )
    const ledger = new UsageLedger(dir, PRICING)
    const summary = ledger.session('s1', join(dir, 'sessions'))
    assert.equal(summary.calls, 4)
    assert.equal(summary.cost, 1 + 8 + 100 + 20)
    assert.equal(summary.byModel.length, 4)
    assert.deepEqual(summary.byModel.map(item => item.model).sort(), ['MiniMax-M4', 'deepseek-flash', 'glm-5.4', 'kimi-k3'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pricing entries select by effectiveFrom and peak rules honor holidays/extraWorkdays', () => {
  const table = parsePricingConfig({
    note: 'test',
    peak: {
      weekdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
      windows: ['09:00-12:00', '14:00-18:00'],
      holidays: ['2026-10-01'],
      extraWorkdays: ['2026-10-10'],
    },
    models: {
      m: [
        {
          effectiveFrom: '2026-06-01',
          offPeak: { cacheHit: 1, cacheMiss: 2, output: 3 },
          peak: { cacheHit: 4, cacheMiss: 5, output: 6 },
        },
        {
          effectiveFrom: '2026-01-01',
          offPeak: { cacheHit: 0.1, cacheMiss: 0.2, output: 0.3 },
          peak: { cacheHit: 0.4, cacheMiss: 0.5, output: 0.6 },
        },
      ],
    },
  })
  assert.equal(pricingFor('m', beijingMs(2026, 1, 15, 10), table)?.peak.output, 0.6)
  assert.equal(pricingFor('m', beijingMs(2026, 5, 31, 23), table)?.offPeak.output, 0.3)
  assert.equal(pricingFor('m', beijingMs(2026, 6, 1, 0), table)?.offPeak.output, 3)
  assert.equal(pricingFor('m', beijingMs(2025, 12, 31, 23), table), null)

  assert.equal(isPeak(beijingMs(2026, 10, 1, 10), table), false, 'holiday is off-peak even on a Thursday')
  assert.equal(isPeak(beijingMs(2026, 10, 10, 10), table), true, 'extra workday is peak on a Saturday')
  assert.equal(isPeak(beijingMs(2026, 10, 2, 10), table), true, 'ordinary Friday stays peak')

  assert.throws(
    () => parsePricingConfig({ note: 'x', peak: { weekdays: ['Mon'], windows: ['09:00-12:00'] }, models: {} }),
    /models 不能为空/,
  )
  assert.throws(
    () =>
      parsePricingConfig({
        note: 'bad',
        peak: { weekdays: ['Mon'], windows: ['12:00-09:00'] },
        models: { m: [] },
      }),
    /结束时间必须晚于开始时间/,
  )
})

test('isPeak follows the Beijing weekday windows', () => {
  assert.equal(beijingDate(beijingMs(2026, 12, 18, 20)), '2026-12-18')
  assert.equal(isPeak(beijingMs(2026, 12, 18, 10), PRICING), true) // Friday 10:00
  assert.equal(isPeak(beijingMs(2026, 12, 18, 13), PRICING), false) // lunch break
  assert.equal(isPeak(beijingMs(2026, 12, 18, 15), PRICING), true)
  assert.equal(isPeak(beijingMs(2026, 12, 18, 19), PRICING), false)
  assert.equal(isPeak(beijingMs(2026, 12, 19, 10), PRICING), false) // Saturday
})

test('costOf bills cache reads at hit price and uncached plus cache writes at miss price', () => {
  const at = beijingMs(2026, 12, 18, 20) // off-peak
  const cost = costOf(
    { model: 'deepseek-flash', inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0 },
    at,
    PRICING,
  )
  assert.equal(cost, 0.02 + 1 + 4)
  assert.equal(
    costOf({ model: 'unknown-model', inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }, at, PRICING),
    null,
  )
})

test('cache write TTL pricing: Kimi 1h charges 2x miss, MiniMax active cache write charges 1.25x', () => {
  const at = beijingMs(2026, 12, 30, 20) // off-peak
  const write5m = costOf({
    model: 'kimi-k3.2-flash', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1_000_000,
    cacheWrite5mTokens: 1_000_000,
  }, at, PRICING)
  const write1h = costOf({
    model: 'kimi-k3.2-flash', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1_000_000,
    cacheWrite1hTokens: 1_000_000,
  }, at, PRICING)
  assert.equal(write5m, 2)
  assert.equal(write1h, 4)
  const mixed = costOf({
    model: 'kimi-k3.2-flash', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1_000_000,
    cacheWrite5mTokens: 500_000, cacheWrite1hTokens: 500_000,
  }, at, PRICING)
  assert.equal(mixed, 2 + 1 + 2)
  assert.equal(costOf({
    model: 'MiniMax-M2.7', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1_000_000,
    cacheWrite5mTokens: 1_000_000,
  }, at, PRICING), 2.625)
  // Missing 1h rate must not silently price 1h writes at the miss rate.
  const noOneHour = parsePricingConfig({
    note: 't',
    peak: { weekdays: ['Mon'], windows: ['09:00-12:00'] },
    models: { m: [{ effectiveFrom: '2026-01-01', offPeak: { cacheHit: 1, cacheMiss: 2, output: 3 }, peak: { cacheHit: 1, cacheMiss: 2, output: 3 } }] },
  })
  assert.equal(costOf({
    model: 'm', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 10,
    cacheWrite1hTokens: 10,
  }, at, noOneHour), null)
})

test('costBreakdownOf and cacheSavingsOf stay consistent with costOf', () => {
  const at = beijingMs(2026, 12, 30, 20)
  const sample = {
    model: 'kimi-k3.2-flash', inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 300,
    cacheWrite5mTokens: 100, cacheWrite1hTokens: 200,
  }
  const breakdown = costBreakdownOf(sample, at, PRICING)
  assert.ok(breakdown)
  assert.equal(costOf(sample, at, PRICING), breakdown.inputMiss + breakdown.cacheRead + breakdown.cacheWrite + breakdown.output)
  const savings = cacheSavingsOf(sample, at, PRICING)
  assert.ok(savings !== null && savings > 0)
  // 5m write equals miss price and 1h write costs 2×; 1h writes reduce the saving relative to all-miss baseline.
  const only5m = cacheSavingsOf({ ...sample, cacheWrite5mTokens: 300, cacheWrite1hTokens: 0 }, at, PRICING)
  assert.ok(only5m !== null && only5m !== savings)
  assert.equal(costBreakdownOf({ ...sample, model: 'nope' }, at, PRICING), null)
})

test('usageFromOpenAiResponse maps DeepSeek/OpenAI cache fields into disjoint ledger counts', () => {
  assert.deepEqual(
    usageFromOpenAiResponse({
      model: 'deepseek-flash',
      prompt_tokens: 1000,
      completion_tokens: 100,
      prompt_cache_hit_tokens: 800,
      completion_tokens_details: { reasoning_tokens: 40 },
    }),
    { model: 'deepseek-flash', inputTokens: 200, outputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 0, reasoningTokens: 40 },
  )
  assert.deepEqual(
    usageFromOpenAiResponse({
      prompt_tokens: 1000,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 },
    }, 'kimi-k3.2-flash'),
    { model: 'kimi-k3.2-flash', inputTokens: 300, outputTokens: 20, cacheReadTokens: 600, cacheWriteTokens: 100 },
  )
  assert.deepEqual(
    usageFromOpenAiResponse({ prompt_cache_hit_tokens: 50, prompt_cache_miss_tokens: 30, completion_tokens: 5 }),
    { inputTokens: 30, outputTokens: 5, cacheReadTokens: 50, cacheWriteTokens: 0 },
  )
  assert.equal(usageFromOpenAiResponse({}), null)
  assert.equal(usageFromOpenAiResponse(null), null)
})

test('ledger keeps TTL write split, reasoning and side-task source through summaries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-ling-usage-ttl-'))
  try {
    const at = beijingMs(2026, 12, 30, 20)
    const ledger = new UsageLedger(dir, PRICING)
    ledger.record('kimi:seq1', {
      model: 'kimi-k3.2-flash',
      inputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 900,
      cacheWriteTokens: 500,
      cacheWrite5mTokens: 200,
      cacheWrite1hTokens: 300,
      reasoningTokens: 4,
      source: 'session',
    }, at)
    ledger.record('ask:1', {
      model: 'deepseek-flash',
      inputTokens: 200,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      source: 'ask',
    }, at)
    const summary = ledger.today(at)
    assert.equal(summary.cacheWrite5mTokens, 200)
    assert.equal(summary.cacheWrite1hTokens, 300)
    assert.equal(summary.reasoningTokens, 4)
    const expectedCost = (100 * 2 + 900 * 0.04 + 200 * 2 + 300 * 4 + 10 * 8 + 200 * 1 + 20 * 4) / 1e6
    assert.ok(Math.abs(summary.cost - expectedCost) < 1e-12, `expected ${expectedCost}, got ${summary.cost}`)
    assert.ok(Math.abs(summary.hitRate - 900 / 1700) < 1e-12)
    assert.ok(Math.abs(summary.costSplit.inputMiss - (100 * 2 + 200 * 1) / 1e6) < 1e-12)
    assert.ok(Math.abs(summary.costSplit.cacheRead - 900 * 0.04 / 1e6) < 1e-12)
    assert.ok(Math.abs(summary.costSplit.cacheWrite - (200 * 2 + 300 * 4) / 1e6) < 1e-12)
    assert.ok(Math.abs(summary.costSplit.output - (10 * 8 + 20 * 4) / 1e6) < 1e-12)
    // Baseline prices all input-side tokens at the miss rate: 1500*2 (Kimi) + 200*1 (DeepSeek) minus actual input-side cost.
    const expectedSavings = (1500 * 2 + 200 * 1 - (100 * 2 + 900 * 0.04 + 200 * 2 + 300 * 4 + 200 * 1)) / 1e6
    assert.ok(Math.abs(summary.estimatedSavings - expectedSavings) < 1e-12)
    assert.deepEqual(summary.bySource.map(item => [item.source, item.calls]), [['session', 1], ['ask', 1]])

    const models = ledger.modelTokenUsage(0, at)
    const kimi = models.rows.find(row => row.model === 'kimi-k3.2-flash')
    assert.equal(kimi?.cacheWrite5mTokens, 200)
    assert.equal(kimi?.cacheWrite1hTokens, 300)
    assert.equal(kimi?.reasoningTokens, 4)
    assert.ok(kimi && Math.abs(kimi.hitRate - 900 / 1500) < 1e-12, 'row carries cache hit rate')
    assert.equal(typeof kimi?.estimatedSavings, 'number', 'row carries estimated savings')
    assert.equal(typeof kimi?.costSplit.cacheWrite, 'number', 'row carries cost split')
    assert.equal(models.totals.cacheWrite5mTokens, 200)
    assert.equal(models.totals.cacheWrite1hTokens, 300)
    assert.ok(Math.abs(models.totals.hitRate - 900 / 1700) < 1e-12)
    assert.equal(typeof models.totals.estimatedSavings, 'number')
    assert.equal(typeof models.totals.costSplit.cacheRead, 'number')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ledger backfills today from persisted transcripts without touching older days', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-ling-usage-backfill-'))
  try {
    const now = beijingMs(2026, 12, 18, 20)
    const sessionDir = join(dir, 'sessions', 's1')
    mkdirSync(sessionDir, { recursive: true })
    const line = (seq: number, ts: number, model: string): string =>
      JSON.stringify({
        seq,
        ts,
        event: {
          type: 'telemetry',
          turn: 1,
          step: seq,
          model,
          inputTokens: 100,
          outputTokens: 10,
          cacheReadTokens: 900,
          cacheWriteTokens: 0,
        },
      })
    writeFileSync(
      join(sessionDir, 'events.jsonl'),
      [
        line(1, beijingMs(2026, 12, 17, 20), 'deepseek-flash'),
        line(2, now, 'deepseek-flash'),
        line(3, now, 'deepseek-v4-pro'),
        '',
      ].join('\n'),
    )

    const ledger = new UsageLedger(dir, PRICING)
    ledger.backfill(join(dir, 'sessions'), now)
    const summary = ledger.today(now)
    assert.equal(summary.calls, 2, 'only today is backfilled')
    assert.equal(summary.byModel.length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ledger backfills same turn/step from a cold-started upstream without collision', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-ling-usage-coldstart-'))
  try {
    const now = beijingMs(2026, 12, 18, 20)
    const sessionDir = join(dir, 'sessions', 's1')
    mkdirSync(sessionDir, { recursive: true })
    const line = (seq: number): string =>
      JSON.stringify({
        seq,
        ts: now,
        event: {
          type: 'telemetry',
          turn: 1,
          step: 1,
          model: 'deepseek-flash',
          inputTokens: 100,
          outputTokens: 10,
          cacheReadTokens: 900,
          cacheWriteTokens: 0,
        },
      })
    writeFileSync(join(sessionDir, 'events.jsonl'), [line(10), line(20), ''].join('\n'))

    const ledger = new UsageLedger(dir, PRICING)
    ledger.backfill(join(dir, 'sessions'), now)
    assert.equal(ledger.today(now).calls, 2, 'same turn/step with different event seq must both count')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ledger session summary aggregates all days of one conversation from its transcript', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-ling-usage-session-'))
  try {
    const sessionDir = join(dir, 'sessions', 's1')
    mkdirSync(sessionDir, { recursive: true })
    const day1 = beijingMs(2026, 12, 18, 20) // Friday off-peak
    const day2 = beijingMs(2026, 12, 21, 10) // Monday peak
    const telemetry = (seq: number, ts: number, model: string, inputTokens: number, outputTokens: number): string =>
      JSON.stringify({
        seq,
        ts,
        event: { type: 'telemetry', turn: 1, step: 1, model, inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 },
      })
    writeFileSync(
      join(sessionDir, 'events.jsonl'),
      [
        JSON.stringify({ seq: 1, ts: day1, event: { type: 'user', text: 'hi' } }),
        telemetry(2, day1, 'deepseek-flash', 1_000_000, 0),
        telemetry(3, day2, 'deepseek-v4-pro', 0, 1_000_000),
        telemetry(3, day2, 'deepseek-v4-pro', 0, 1_000_000), // duplicate seq must not double count
        telemetry(4, day2, 'mystery', 0, 1),
        '',
      ].join('\n'),
    )
    const ledger = new UsageLedger(dir, PRICING)
    const summary = ledger.session('s1', join(dir, 'sessions'))
    assert.equal(summary.sessionId, 's1')
    assert.equal(summary.currency, 'CNY')
    assert.equal(summary.calls, 3)
    assert.deepEqual(summary.unknownModels, ['mystery'])
    assert.equal(summary.byModel.length, 2)
    assert.equal(summary.cost, 1 + 27, 'day1 off-peak flash input ¥1 + day2 peak pro output ¥27')
    assert.ok(summary.pricingNote.length > 0)

    const missing = ledger.session('missing', join(dir, 'sessions'))
    assert.equal(missing.calls, 0)
    assert.equal(missing.cost, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ledger dedupes replays and survives a new instance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-ling-usage-'))
  try {
    const at = beijingMs(2026, 12, 18, 20)
    const sample = {
      model: 'deepseek-flash',
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadTokens: 9000,
      cacheWriteTokens: 0,
    }
    const ledger = new UsageLedger(dir, PRICING)
    ledger.record('s1:1:1', sample, at)
    ledger.record('s1:1:1', sample, at)

    const again = new UsageLedger(dir, PRICING)
    again.record('s1:1:1', sample, at)
    again.record('s1:1:2', { ...sample, model: 'deepseek-v4-pro' }, at)
    again.record('s1:1:3', { ...sample, model: 'mystery' }, at)

    const summary = again.today(at)
    assert.equal(summary.date, '2026-12-18')
    assert.equal(summary.calls, 3, 'replayed keys must not be counted twice')
    assert.deepEqual(summary.unknownModels, ['mystery'])
    assert.equal(summary.byModel.length, 2)
    assert.equal(summary.byModel.find(item => item.model === 'deepseek-flash')?.calls, 1)
    assert.ok(summary.cost > 0)
    assert.equal(summary.currency, 'CNY')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('loadPricingConfig fails clearly when the file is missing or malformed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-ling-pricing-'))
  try {
    assert.throws(() => loadPricingConfig(join(dir, 'missing.json')), /无法读取价格配置/)
    const badJson = join(dir, 'bad.json')
    writeFileSync(badJson, '{bad')
    assert.throws(() => loadPricingConfig(badJson), /不是合法 JSON/)
    const badSchema = join(dir, 'schema.json')
    writeFileSync(badSchema, JSON.stringify({ note: 'x', peak: { weekdays: ['Funday'], windows: ['09:00-12:00'] }, models: { m: [] } }))
    assert.throws(() => loadPricingConfig(badSchema), /peak\.weekdays 含无效星期/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
