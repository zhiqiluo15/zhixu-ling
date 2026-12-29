#!/usr/bin/env node
// 智觉基线评测归档器：把 10 题成片四件套、导演留痕、盲评结果、题库与 scorecard
// 冻结复制到 E:\ai产物\智觉\智觉-v<version>基线评测-REV-<rev>\
// 用法: node eval/archive-baseline.mjs [--version 0.3.0] [--rev A] [--dry-run]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const get = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d }
const version = get('--version', '0.3.0')
const rev = get('--rev', 'A')
const dryRun = args.includes('--dry-run')

const RUNS_DIR = 'T:/zhijue-studio/eval-runs'
const CASES_DIR = path.join(ROOT, 'eval', 'cases')
const RESULTS_DIR = path.join(ROOT, 'eval', 'results')
const DEST = `E:/ai产物/智觉/智觉-v${version}基线评测-REV-${rev}`

const copy = (src, destDir, rename) => {
  if (!fs.existsSync(src)) return false
  fs.mkdirSync(destDir, { recursive: true })
  const dst = path.join(destDir, rename ?? path.basename(src))
  if (!dryRun) fs.copyFileSync(src, dst)
  return dst
}

const cases = fs.readdirSync(CASES_DIR).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''))
const plan = []
const missing = []

for (const id of cases) {
  const outDir = path.join(RUNS_DIR, id, 'out')
  const filmDir = path.join(DEST, '成片', id)
  // 成片目录：主 mp4（排除 .silent.mp4）、srt、html、官方 *-sheet.png
  if (fs.existsSync(outDir)) {
    for (const f of fs.readdirSync(outDir)) {
      const src = path.join(outDir, f)
      let take = false
      if (f.endsWith('.mp4') && !f.endsWith('.silent.mp4')) take = true
      else if (f.endsWith('.srt')) take = true
      else if (f.endsWith('.html')) take = true
      else if (f.endsWith('-sheet.png')) take = true
      if (take) { const d = copy(src, filmDir); plan.push(d ?? `[dry] ${src} -> ${filmDir}`) }
    }
  } else missing.push(`${id}: out/ 不存在`)
  // 导演留痕
  const notes = path.join(RUNS_DIR, id, 'producer-notes.json')
  const d1 = copy(notes, path.join(DEST, '导演留痕'), `${id}.producer-notes.json`)
  if (d1) plan.push(d1); else missing.push(`${id}: producer-notes.json`)
  // 盲评
  const review = path.join(RESULTS_DIR, `${id}.review.json`)
  const d2 = copy(review, path.join(DEST, '盲评'), `${id}.review.json`)
  if (d2) plan.push(d2); else missing.push(`${id}: review.json（可能尚未评审）`)
  // 题库
  const d3 = copy(path.join(CASES_DIR, `${id}.json`), path.join(DEST, '题库'))
  if (d3) plan.push(d3)
}

// 汇总与协议
for (const f of [`scorecard-${version}.json`, `scorecard-${version}.md`]) {
  const d = copy(path.join(RESULTS_DIR, f), path.join(DEST, '汇总'))
  if (d) plan.push(d); else missing.push(`汇总/${f}（先跑 aggregate-scorecard.mjs --md）`)
}
const dp = copy(path.join(ROOT, 'eval', 'REVIEW-PROTOCOL.md'), path.join(DEST, '汇总'))
if (dp) plan.push(dp)
const ddp = copy(path.join(RUNS_DIR, '_PROTOCOL-director.md'), path.join(DEST, '汇总'))
if (ddp) plan.push(ddp)

console.log(dryRun ? '=== DRY RUN ===' : '=== ARCHIVED ===')
console.log('目标:', DEST)
console.log(`计划/已复制 ${plan.length} 个文件`)
if (missing.length) {
  console.log(`\n缺失 ${missing.length} 项（不阻断，待齐后重跑本脚本幂等覆盖）：`)
  for (const m of missing) console.log('  -', m)
}
const byExt = {}
for (const p of plan) { const e = path.extname(p).toLowerCase() || '(none)'; byExt[e] = (byExt[e] ?? 0) + 1 }
console.log('\n按类型:', JSON.stringify(byExt))
