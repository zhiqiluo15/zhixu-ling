// 智觉 plan —— 不调 TTS 的快速时长预估与工艺 lint。
// 作用：导演模型在花渲染时间之前，几秒内拿到「旁白大概多长 + 画面密度/排版风险」反馈。

import { stripSpeak } from './timeline.mjs'
import { DEFAULT_RATE, DEFAULT_VOICE } from './tts.mjs'

// 无速率加成基准约 4.0 个等效中文发音单位/秒（纯中文口径）。
const BASE_CPS = 4.0

export function parseRate(rate = '+0%') {
  const m = /([+-]?\d+(?:\.\d+)?)\s*%/.exec(String(rate))
  return m ? 1 + Number(m[1]) / 100 : 1
}

// 发音负担折算为「等效中文发音单位」。系数由 eval/calibrate-speed.mjs 对 86 个真实场景
// （16 个 timeline，2026-12-30）拟合：Yunxi+8% 样本上 median(pred/actual) 0.90→0.97、MAPE 12%→9%。
// - 每个中文字 1；
// - 拉丁字母 0.45（长 id 常被逐字母/音节朗读，旧「每词固定 1.8」对 zhijue_validate 这类低估）；
// - 阿拉伯数字 1.2（逐位朗读）；
// - 句读标点 0.35（TTS 句中停顿）。
const W_LATIN = 0.45
const W_DIGIT = 1.2
const W_PUNCT = 0.35
const PUNCT_RE = /[，。！？；：、,.!?;:]/g

export function speechUnits(text) {
  const t = String(text ?? '')
  const cjk = (t.match(/[一-鿿]/g) ?? []).length
  const latin = (t.match(/[A-Za-z]/g) ?? []).length
  const digits = (t.match(/[0-9]/g) ?? []).length
  const punct = (t.match(PUNCT_RE) ?? []).length
  return cjk + latin * W_LATIN + digits * W_DIGIT + punct * W_PUNCT
}

// 音色固有语速因子（乘在 BASE_CPS*rate 上）。
// Yunjian（云健浑厚解说嗓，v0.3.1 起默认）4 个完整场景实测比旧基准慢 1.17~1.27×、中位 1.215 → 0.82；
// 其余音色（Yunxi/Xiaoxiao/未知）维持 1.0，速率百分比仍由 parseRate(rate) 单独处理。
export function voiceSpeedFactor(voice) {
  return typeof voice === 'string' && /Yunjian/i.test(voice) ? 0.82 : 1
}

export function estimateSpeechSeconds(text, rate = DEFAULT_RATE, opts = {}) {
  const cps = BASE_CPS * parseRate(rate) * voiceSpeedFactor(opts.voice)
  return speechUnits(text) / cps
}

const charsLen = (s) => [...String(s ?? '')].length

/**
 * @param {object} project 已通过 validateProject 的项目
 * @param {{gap?:number, tail?:number}} [opts]
 */
export function planProject(project, opts = {}) {
  const gap = opts.gap ?? project.gap ?? 0.42
  const tail = opts.tail ?? project.tail ?? 1.1
  const rate = project.voice?.rate ?? DEFAULT_RATE
  const voice = project.voice?.voice ?? DEFAULT_VOICE

  const scenes = project.scenes.map((s, i) => {
    const estSpeech = estimateSpeechSeconds(s.narration, rate, { voice })
    const pause = i === project.scenes.length - 1 ? tail : gap
    const warnings = []
    const narrationLen = stripSpeak(s.narration).length

    if (s.kind === 'title') {
      const longest = Math.max(0, ...String(s.title ?? '').split('\n').map((line) => charsLen(line)))
      if (longest > 12) warnings.push(`主标题最长一行 ${longest} 字，124px 字号建议 ≤12 字或用 \\n 分行`)
      if (narrationLen > 48) warnings.push('title 场景旁白 >48 发音字，大标题停留可能过久，建议把细节挪到下一场')
    }

    if (s.kind === 'bullets') {
      const items = s.items ?? []
      const n = items.length
      for (const it of items) {
        if (charsLen(it.head) > 14) warnings.push(`卡片标题「${it.head}」${charsLen(it.head)} 字，建议 ≤14 字`)
        if (charsLen(it.desc) > 42) warnings.push(`卡片「${it.head}」描述 ${charsLen(it.desc)} 字，建议 ≤42 字`)
      }
      if (n >= 4 && estSpeech < n * 2.2) warnings.push('4 张卡片但旁白偏短（<约 9s），观众可能读不完')
      if (estSpeech > n * 9 + 8) warnings.push('旁白明显长于卡片信息量，建议拆成两个 bullets 场景或精简旁白')
    }

    if (s.kind === 'metrics') {
      for (const m of s.metrics ?? []) {
        if (charsLen(m.value) > 10) warnings.push(`指标值「${m.value}」建议 ≤10 字符（64px Bahnschrift）`)
        if (charsLen(m.label) > 22) warnings.push(`指标标签「${m.label}」${charsLen(m.label)} 字，建议 ≤22 字`)
      }
    }

    if (s.kind === 'chart') {
      for (const label of s.chart?.labels ?? []) {
        if (charsLen(label) > 6) warnings.push(`图表 X 轴标签「${label}」${charsLen(label)} 字，建议 ≤6 字`)
      }
    }

    if (s.kind === 'steps') {
      const n = s.steps?.length ?? 0
      for (const st of s.steps ?? []) {
        if (charsLen(st.head) > 12) warnings.push(`步骤标题「${st.head}」${charsLen(st.head)} 字，建议 ≤12 字`)
        if (charsLen(st.desc) > 26) warnings.push(`步骤「${st.head}」描述 ${charsLen(st.desc)} 字，三/四/五步横排建议 ≤26 字`)
      }
      if (n >= 4 && estSpeech < n * 2.4) warnings.push(`${n} 个步骤但旁白偏短（<约 ${(n * 2.4).toFixed(0)}s），观众可能跟不上`)
    }

    if (s.kind === 'outro' && narrationLen > 42) {
      warnings.push('outro 收尾旁白 >42 字，建议更短更有力')
    }

    return {
      id: s.id,
      kind: s.kind,
      units: Math.round(speechUnits(s.narration)),
      estSpeech: Number(estSpeech.toFixed(2)),
      estDuration: Number((estSpeech + pause).toFixed(2)),
      warnings,
    }
  })

  return {
    schema: project.schema,
    slug: project.slug ?? null,
    rate,
    gap,
    tail,
    totalEst: Number(scenes.reduce((a, s) => a + s.estDuration, 0).toFixed(2)),
    scenes,
    warnings: scenes.flatMap((s) => s.warnings.map((message) => ({ scene: s.id, message }))),
  }
}

export function formatPlan(plan) {
  const lines = []
  lines.push(`智觉预估：总时长 ≈ ${plan.totalEst.toFixed(1)}s（语速 ${plan.rate}，段停顿 ${plan.gap}s / 片尾 ${plan.tail}s）`)
  for (const s of plan.scenes) {
    lines.push(`  ${s.id.padEnd(4)} ${s.kind.padEnd(8)} 旁白 ${String(s.units).padStart(3)} 字 ≈ ${s.estSpeech.toFixed(1)}s，场景占位 ≈ ${s.estDuration.toFixed(1)}s`)
    for (const w of s.warnings) lines.push(`        ⚠ ${w}`)
  }
  if (!plan.warnings.length) lines.push('工艺 lint：无警告')
  else lines.push(`工艺 lint：${plan.warnings.length} 条警告（不阻断渲染，建议先修）`)
  return lines.join('\n')
}
