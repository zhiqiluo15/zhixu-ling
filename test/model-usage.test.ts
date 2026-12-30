import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ROOT } from '../src/config.ts'
import { UsageLedger, vendorOfModel } from '../src/usage-ledger.ts'
import { beijingDate, costOf, loadPricingConfig } from '../src/usage.ts'

const pricing = loadPricingConfig(join(ROOT, 'pricing.json'))

function ledgerLine(key: string, ts: number, model: string, tokens: [number, number, number, number]): string {
  const [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens] = tokens
  return JSON.stringify({ key, ts, model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens })
}

test('modelTokenUsage merges model aliases, groups vendors, dedupes keys and filters by days', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-model-usage-'))
  try {
    const usageDir = join(dir, 'usage')
    mkdirSync(usageDir, { recursive: true })
    const now = Date.now()
    const today = beijingDate(now)
    const yesterday = beijingDate(now - 86_400_000)

    // Today: legacy alias + canonical id for the SAME model, a GLM call, and a duplicated key.
    writeFileSync(join(usageDir, `${today}.jsonl`), `${[
      ledgerLine('s1:seq1', now - 3000, 'deepseek-v4-flash', [1000, 200, 9000, 0]),
      ledgerLine('s1:seq2', now - 2000, 'deepseek-flash', [500, 100, 4000, 0]),
      ledgerLine('s1:seq2', now - 2000, 'deepseek-flash', [500, 100, 4000, 0]),
      ledgerLine('s2:seq1', now - 1000, 'glm-5.4', [100, 50, 0, 0]),
    ].join('\n')}\n`)
    writeFileSync(join(usageDir, `${yesterday}.jsonl`), `${[
      ledgerLine('s3:seq1', now - 90_000, 'deepseek-v4-flash', [2000, 400, 20_000, 0]),
    ].join('\n')}\n`)

    const ledger = new UsageLedger(dir, pricing)

    const all = ledger.modelTokenUsage(0)
    const deepseek = all.rows.find(row => row.model === 'deepseek-flash')
    assert.ok(deepseek, 'legacy alias deepseek-v4-flash must merge into canonical deepseek-flash')
    assert.equal(all.rows.some(row => row.model === 'deepseek-v4-flash'), false)
    assert.equal(deepseek?.vendor, 'DeepSeek')
    // 2 unique calls today (duplicate key counted once) + 1 yesterday.
    assert.equal(deepseek?.calls, 3)
    assert.equal(deepseek?.inputTokens, 1000 + 500 + 2000)
    assert.equal(deepseek?.cacheReadTokens, 9000 + 4000 + 20_000)
    assert.equal(deepseek?.outputTokens, 200 + 100 + 400)
    assert.equal(
      deepseek?.totalTokens,
      deepseek.inputTokens + deepseek.cacheReadTokens + deepseek.cacheWriteTokens + deepseek.outputTokens,
    )
    const glm = all.rows.find(row => row.model === 'glm-5.4')
    assert.equal(glm?.vendor, 'GLM')
    assert.equal(glm?.calls, 1)
    // 3 DeepSeek + 1 GLM; the duplicated s1:seq2 line is excluded.
    assert.equal(all.totals.calls, 4)
    assert.deepEqual([...all.dates].sort(), [today, yesterday].sort())
    // Rows ordered by total tokens desc.
    assert.equal(all.rows[0]?.model, 'deepseek-flash')

    const oneDay = ledger.modelTokenUsage(1)
    assert.deepEqual(oneDay.dates, [today])
    const deepseekToday = oneDay.rows.find(row => row.model === 'deepseek-flash')
    assert.equal(deepseekToday?.calls, 2) // yesterday's call excluded
    assert.equal(oneDay.rows.some(row => row.model === 'glm-5.4'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('modelTokenUsage on a missing usage directory returns an empty structure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-model-empty-'))
  try {
    const ledger = new UsageLedger(dir, pricing)
    const result = ledger.modelTokenUsage(7)
    assert.deepEqual(result.rows, [])
    assert.deepEqual(result.dates, [])
    assert.equal(result.totals.calls, 0)
    assert.equal(result.totals.totalTokens, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('tencent Hy4 vendor grouping and pricing brackets (limited-time 50% discount then catalog price)', () => {
  assert.equal(vendorOfModel('hy4-flash'), '腾讯')
  assert.equal(vendorOfModel('hy4'), '腾讯')
  assert.equal(vendorOfModel('hunyuan-turbos'), '腾讯')
  const sample = { model: 'hy4-flash', inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const at = (iso: string) => new Date(`${iso}T04:00:00Z`).getTime() // 北京时间 12:00（高峰段）
  assert.equal(costOf(sample, at('2026-12-24'), pricing), 2.5)
  const hy4Sample = { ...sample, model: 'hy4' }
  assert.equal(costOf(hy4Sample, at('2026-12-24'), pricing), 12) // 50% 折扣期：3 + 9
  assert.equal(costOf(hy4Sample, at('2027-01-05'), pricing), 24) // 恢复目录价：6 + 18
})

test('cacheDiagnostics flags high-miss calls with cost and cause, dedupes keys, filters days', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-cache-diag-'))
  try {
    const usageDir = join(dir, 'usage')
    mkdirSync(usageDir, { recursive: true })
    const now = Date.now()
    const today = beijingDate(now)
    const yesterday = beijingDate(now - 86_400_000)
    // 多数小未命中（~500）+ 一个整段尖峰（20000, cacheRead=0）+ 一个部分尖峰（15000, cacheRead=1000）+ 重复 key。
    const lines = [
      ledgerLine('s1:seq1', now - 5000, 'deepseek-flash', [500, 50, 4000, 0]),
      ledgerLine('s1:seq2', now - 4000, 'deepseek-flash', [500, 50, 4000, 0]),
      ledgerLine('s1:seq3', now - 3000, 'deepseek-flash', [500, 50, 4000, 0]),
      ledgerLine('s1:seq4', now - 2000, 'deepseek-flash', [500, 50, 4000, 0]),
      ledgerLine('s1:seq5', now - 1500, 'deepseek-flash', [500, 50, 4000, 0]),
      ledgerLine('s1:seq6', now - 1200, 'deepseek-flash', [500, 50, 4000, 0]),
      ledgerLine('s1:seq7', now - 1000, 'deepseek-flash', [20000, 200, 0, 0]),
      ledgerLine('s1:seq8', now - 900, 'deepseek-flash', [15000, 200, 1000, 0]),
      ledgerLine('s1:seq8', now - 900, 'deepseek-flash', [15000, 200, 1000, 0]),
    ]
    writeFileSync(join(usageDir, `${today}.jsonl`), `${lines.join('\n')}\n`)
    writeFileSync(join(usageDir, `${yesterday}.jsonl`), `${[
      ledgerLine('s9:seq1', now - 90_000, 'deepseek-flash', [600, 50, 4000, 0]),
    ].join('\n')}\n`)

    const ledger = new UsageLedger(dir, pricing)
    // 单日：today sorted miss [500×6,15000,20000]，floor(8/2)=4 → 中位数 500；threshold=max(1500,8000)=8000。
    const todayDiag = ledger.cacheDiagnostics(1)
    assert.equal(todayDiag.medianInputTokens, 500)
    assert.equal(todayDiag.spikeCount, 2)
    assert.equal(todayDiag.spikes.length, 2)
    // 按估算费用降序：20000 未命中 > 15000 未命中。
    assert.equal(todayDiag.spikes[0]?.inputTokens, 20000)
    assert.equal(todayDiag.spikes[0]?.cacheReadTokens, 0)
    assert.match(todayDiag.spikes[0]?.cause ?? '', /整段缓存未命中/)
    assert.equal(todayDiag.spikes[1]?.inputTokens, 15000)
    assert.match(todayDiag.spikes[1]?.cause ?? '', /部分未命中/)
    // 未命中折算费用为正（deepseek-flash 有计价）。
    assert.ok((todayDiag.spikes[0]?.cost ?? 0) > 0)

    // 含昨日后：median 仍被小未命中主导（7×500+600），昨日那条 600 不构成尖峰，今日尖峰仍在。
    const all = ledger.cacheDiagnostics(0)
    assert.equal(all.spikeCount, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cacheDiagnostics on a missing usage directory returns empty spikes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-cache-diag-empty-'))
  try {
    const ledger = new UsageLedger(dir, pricing)
    const result = ledger.cacheDiagnostics(7)
    assert.deepEqual(result.spikes, [])
    assert.equal(result.spikeCount, 0)
    assert.equal(result.medianInputTokens, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
