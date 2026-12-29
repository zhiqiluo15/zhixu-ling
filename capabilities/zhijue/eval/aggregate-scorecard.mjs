#!/usr/bin/env node
// 智觉基线评测 scorecard 聚合器
// 用法: node eval/aggregate-scorecard.mjs [--version 0.3.0] [--md]
// 读 eval/cases/*.json + eval/results/*.review.json，产出：
//   eval/results/scorecard-<ver>.json
//   eval/results/scorecard-<ver>.md（带 --md）
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CASES_DIR = path.join(ROOT, 'eval', 'cases')
const RESULTS_DIR = path.join(ROOT, 'eval', 'results')

const args = process.argv.slice(2)
const verIdx = args.indexOf('--version')
const version = verIdx >= 0 ? args[verIdx + 1] : '0.3.0'
const wantMd = args.includes('--md')

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'))
const exists = (p) => fs.existsSync(p)

const cases = new Map()
for (const f of fs.readdirSync(CASES_DIR).filter((f) => f.endsWith('.json'))) {
  const c = readJson(path.join(CASES_DIR, f))
  cases.set(c.id, c)
}

const reviews = new Map()
if (exists(RESULTS_DIR)) {
  for (const f of fs.readdirSync(RESULTS_DIR).filter((f) => f.endsWith('.review.json'))) {
    const r = readJson(path.join(RESULTS_DIR, f))
    reviews.set(r.caseId, r)
  }
}

const rows = []
for (const [id, c] of [...cases.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  const r = reviews.get(id)
  const row = {
    id,
    track: c.track,
    title: c.title,
    reviewed: Boolean(r),
    strictPass: r?.strictPass ?? null,
    l2PassRatio: r?.l2PassRatio ?? null,
    quizRatio: r?.quizRatio ?? null,
    weightedAvg: r?.l3?.weightedAvg ?? null,
    accuracy: r?.l3?.scores?.accuracy ?? null,
    durationSec: r?.metrics?.durationSec ?? null,
    wallClockSec: r?.metrics?.wallClockSec ?? null,
    wallClockCrossCheckedSec: r?.metrics?.wallClockCrossCheckedSec ?? null,
    renderCount: r?.metrics?.renderCount ?? null,
    previewRounds: r?.metrics?.previewRounds ?? null,
    qc4sPass: r?.metrics?.qc4sPass ?? null,
    qc2sPass: r?.metrics?.qc2sPass ?? null,
    redLineViolated: (r?.redLines ?? []).some((x) => x.violated),
    failReasons: r?.failReasons ?? [],
    escapedDefectCount: r?.selfInspection?.escapedDefects?.length ?? null,
    engineFindings: [...new Set((r?.engineFindings ?? []).map((x) => x.id).filter((x) => x && x !== 'EF-01'))],
    reviewFile: r ? `eval/results/${id}.review.json` : null,
  }
  rows.push(row)
}

const mean = (xs) => {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x))
  return v.length ? Number((v.reduce((a, b) => a + b, 0) / v.length).toFixed(3)) : null
}
const pct = (xs) => (xs.length ? Number((xs.filter(Boolean).length / xs.length).toFixed(3)) : null)

const reviewedRows = rows.filter((r) => r.reviewed)
const byTrack = {}
for (const track of ['real', 'heldout', 'adversarial']) {
  const g = reviewedRows.filter((r) => r.track === track)
  byTrack[track] = {
    total: rows.filter((r) => r.track === track).length,
    reviewed: g.length,
    strictPassRate: pct(g.map((r) => r.strictPass)),
    meanL2: mean(g.map((r) => r.l2PassRatio)),
    meanQuiz: mean(g.map((r) => r.quizRatio)),
    meanWeighted: mean(g.map((r) => r.weightedAvg)),
    meanAccuracy: mean(g.map((r) => r.accuracy)),
    meanWallClockSec: mean(g.map((r) => r.wallClockSec)),
    within10minRate: pct(g.map((r) => (r.wallClockSec == null ? null : r.wallClockSec <= 600))),
  }
}

// 引擎发现汇总（从全部 review 的 engineFindings 收集，EF-01 为已知项单独列）
const findingsMap = new Map()
for (const r of reviews.values()) {
  for (const f of r.engineFindings ?? []) {
    if (!f?.id) continue
    if (!findingsMap.has(f.id)) findingsMap.set(f.id, { id: f.id, title: f.title, evidence: [], isNew: f.isNew ?? true, cases: [] })
    const agg = findingsMap.get(f.id)
    if (f.evidence) agg.evidence.push(`[${r.caseId}] ${f.evidence}`)
    agg.cases.push(r.caseId)
    if (f.title && !agg.title) agg.title = f.title
  }
}

const scorecard = {
  schema: 'zhijue-eval-scorecard/v1',
  engineVersion: version,
  generatedAt: new Date().toISOString(),
  protocolVersion: 'eval-v1.1-pilot-calibrated',
  coverage: { cases: cases.size, reviewed: reviewedRows.length, pending: rows.filter((r) => !r.reviewed).map((r) => r.id) },
  overall: {
    strictPassRate: pct(reviewedRows.map((r) => r.strictPass)),
    meanL2: mean(reviewedRows.map((r) => r.l2PassRatio)),
    meanQuiz: mean(reviewedRows.map((r) => r.quizRatio)),
    meanWeighted: mean(reviewedRows.map((r) => r.weightedAvg)),
    meanAccuracy: mean(reviewedRows.map((r) => r.accuracy)),
    redLineCount: reviewedRows.filter((r) => r.redLineViolated).length,
    qc4sPassRate: pct(reviewedRows.map((r) => r.qc4sPass)),
    qc2sPassRate: pct(reviewedRows.map((r) => r.qc2sPass)),
    within10minRate: pct(reviewedRows.map((r) => (r.wallClockSec == null ? null : r.wallClockSec <= 600))),
    meanWallClockSec: mean(reviewedRows.map((r) => r.wallClockSec)),
    totalRenderCount: reviewedRows.reduce((a, r) => a + (r.renderCount ?? 0), 0),
  },
  byTrack,
  rows,
  engineFindings: [...findingsMap.values()],
}

fs.writeFileSync(path.join(RESULTS_DIR, `scorecard-${version}.json`), JSON.stringify(scorecard, null, 2), 'utf8')

if (wantMd) {
  const md = []
  md.push(`# 智觉 v${version} 基线评测 Scorecard`)
  md.push('')
  md.push(`> 生成时间：${scorecard.generatedAt}　｜　协议：${scorecard.protocolVersion}　｜　覆盖：${scorecard.coverage.reviewed}/${scorecard.coverage.cases}`)
  md.push('')
  md.push('## 总览')
  md.push('')
  md.push(`- strict 通过率：**${scorecard.overall.strictPassRate ?? '—'}**（${reviewedRows.filter((r) => r.strictPass).length}/${reviewedRows.length}）`)
  md.push(`- 平均 L2 条目通过率：${scorecard.overall.meanL2}　平均 Quiz：${scorecard.overall.meanQuiz}　平均 L3 加权：${scorecard.overall.meanWeighted}（准确性 ${scorecard.overall.meanAccuracy}）`)
  md.push(`- 红线触发：${scorecard.overall.redLineCount}　QC 4s 口径通过率：${scorecard.overall.qc4sPassRate}　2s 默认口径：${scorecard.overall.qc2sPassRate}`)
  md.push(`- 墙钟 ≤10min 比例：${scorecard.overall.within10minRate}　平均墙钟：${scorecard.overall.meanWallClockSec}s　render 总次数：${scorecard.overall.totalRenderCount}`)
  md.push('')
  md.push('## 分组')
  md.push('')
  md.push('| 轨道 | 已评/总数 | strict 率 | 均 L2 | 均 Quiz | 均 L3 | 均准确 | 均墙钟(s) | ≤10min |')
  md.push('|---|---|---|---|---|---|---|---|---|')
  for (const t of ['real', 'heldout', 'adversarial']) {
    const g = byTrack[t]
    md.push(`| ${t} | ${g.reviewed}/${g.total} | ${g.strictPassRate ?? '—'} | ${g.meanL2 ?? '—'} | ${g.meanQuiz ?? '—'} | ${g.meanWeighted ?? '—'} | ${g.meanAccuracy ?? '—'} | ${g.meanWallClockSec ?? '—'} | ${g.within10minRate ?? '—'} |`)
  }
  md.push('')
  md.push('## 逐题')
  md.push('')
  md.push('| ID | 轨道 | strict | L2 | Quiz | L3 | 准确 | 时长s | 墙钟s | render | QC4s/2s | 漏检缺陷 |')
  md.push('|---|---|---|---|---|---|---|---|---|---|---|---|')
  for (const r of rows) {
    if (!r.reviewed) {
      md.push(`| ${r.id} | ${r.track} | PENDING | | | | | | | | | |`)
      continue
    }
    md.push(`| ${r.id} | ${r.track} | ${r.strictPass ? '✅' : '❌'} | ${r.l2PassRatio} | ${r.quizRatio} | ${r.weightedAvg} | ${r.accuracy} | ${r.durationSec ?? ''} | ${r.wallClockSec ?? ''} | ${r.renderCount ?? ''} | ${r.qc4sPass ? 'PASS' : 'FAIL'}/${r.qc2sPass ? 'PASS' : 'FAIL'} | ${r.escapedDefectCount ?? 0} |`)
  }
  md.push('')
  if (scorecard.engineFindings.length) {
    md.push('## 引擎/模板发现')
    md.push('')
    for (const f of scorecard.engineFindings) {
      md.push(`### ${f.id}${f.isNew ? '（新）' : '（已知）'} ${f.title ?? ''}`)
      for (const e of f.evidence.slice(0, 6)) md.push(`- ${e}`)
    }
    md.push('')
  }
  if (scorecard.coverage.pending.length) md.push(`> 待评：${scorecard.coverage.pending.join(', ')}`)
  fs.writeFileSync(path.join(RESULTS_DIR, `scorecard-${version}.md`), md.join('\n'), 'utf8')
}

console.log(JSON.stringify({
  wrote: [`eval/results/scorecard-${version}.json`, wantMd ? `eval/results/scorecard-${version}.md` : null].filter(Boolean),
  coverage: scorecard.coverage,
  overall: scorecard.overall,
}, null, 2))
