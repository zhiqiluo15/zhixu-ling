// EF-04 语速标定与回算：扫描 T:\zhijue-studio 下所有真实出片工程的 out/timeline.json，
// 关联 manifest/project 的 voice+rate，对比「旧模型(cjk+词*1.8, BASE_CPS4*rate)」与
// 「v0.3.2 标定模型(src/plan.mjs speechUnits + voiceSpeedFactor)」对实测 speechDuration 的偏差。
// 只读分析，不修改任何工程。运行：node eval/calibrate-speed.mjs
import fs from 'node:fs'
import path from 'node:path'
import { speechUnits, voiceSpeedFactor, parseRate } from '../src/plan.mjs'

const ROOTS = ['T:/zhijue-studio/eval-runs', 'T:/zhijue-studio/projects', 'T:/zhijue-studio/voice-lab']

function walk(dir, pred, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    const st = fs.statSync(p)
    if (st.isDirectory()) walk(p, pred, out)
    else if (pred(p, name)) out.push(p)
  }
  return out
}

const cjkCount = (t) => ([...String(t)].filter((c) => /[一-鿿]/.test(c)).length)
const oldUnits = (t) => {
  const cjk = cjkCount(t)
  const words = (String(t).replace(/[一-鿿]/g, ' ').match(/[A-Za-z0-9]+/g) ?? []).length
  return cjk + words * 1.8
}

const timelineFiles = ROOTS.flatMap((r) => walk(r, (p, n) => n === 'timeline.json' && p.includes(`${path.sep}out${path.sep}`)))

const rows = []
for (const tlPath of timelineFiles) {
  const outDir = path.dirname(tlPath)
  const projDir = path.dirname(outDir)
  let tl
  try { tl = JSON.parse(fs.readFileSync(tlPath, 'utf8')) } catch { continue }
  let voice = null; let rate = null
  const manifest = fs.readdirSync(outDir).find((n) => n.endsWith('.manifest.json'))
  if (manifest) {
    try { const m = JSON.parse(fs.readFileSync(path.join(outDir, manifest), 'utf8')); voice = m.voice ?? null; rate = m.rate ?? null } catch { /* ignore */ }
  }
  if (!voice) {
    try {
      const pj = JSON.parse(fs.readFileSync(path.join(projDir, 'project.json'), 'utf8'))
      voice = pj.voice?.voice ?? null
      rate = pj.voice?.rate ?? null
      // prepareHtml 工程无 manifest 且 project 未写 voice：voice-lab 下的新工程按 v0.3.1+ 默认云健
      if (!voice && projDir.replace(/\\/g, '/').includes('/voice-lab/')) voice = 'zh-CN-YunjianNeural'
    } catch { /* ignore */ }
  }
  for (const s of tl.scenes ?? []) {
    const actual = Number(s.speechDuration)
    const text = String(s.narration ?? '')
    if (!Number.isFinite(actual) || actual <= 0.4 || !text.trim()) continue
    const r = rate ?? '+0%'
    rows.push({
      group: `${voice ?? 'unknown'}|${r}`, voice, rate: r, id: s.id, actual,
      oldPred: oldUnits(text) / (4.0 * parseRate(r)),
      newPred: speechUnits(text) / (4.0 * parseRate(r) * voiceSpeedFactor(voice)),
    })
  }
}

function stats(subset, key) {
  const ratios = subset.map((r) => r[key] / r.actual).sort((a, b) => a - b)
  const med = ratios[Math.floor(ratios.length / 2)]
  const under = ratios.filter((x) => x < 0.9).length / ratios.length
  const over = ratios.filter((x) => x > 1.1).length / ratios.length
  const mape = ratios.reduce((a, x) => a + Math.abs(x - 1), 0) / ratios.length
  return { n: subset.length, med: med.toFixed(2), under: `${(under * 100).toFixed(0)}%`, over: `${(over * 100).toFixed(0)}%`, mape: `${(mape * 100).toFixed(0)}%` }
}

console.log(`样本场景数：${rows.length}（来自 ${timelineFiles.length} 个 timeline）\n`)
for (const group of [...new Set(rows.map((r) => r.group))].sort()) {
  const sub = rows.filter((r) => r.group === group)
  console.log(group)
  console.log('  旧模型', stats(sub, 'oldPred'))
  console.log('  新模型', stats(sub, 'newPred'))
}
console.log('\n全样本')
console.log('  旧模型', stats(rows, 'oldPred'))
console.log('  新模型', stats(rows, 'newPred'))

console.log('\n新模型仍偏差最大的 Yunjian 场景（pred/actual）：')
for (const r of rows.filter((x) => x.group.includes('Yunjian')).sort((a, b) => Math.abs(b.newPred / b.actual - 1) - Math.abs(a.newPred / a.actual - 1)).slice(0, 6)) {
  console.log(`  ${r.id.padEnd(12)} actual=${r.actual.toFixed(2)} newPred=${r.newPred.toFixed(2)} x${(r.newPred / r.actual).toFixed(2)}`)
}
