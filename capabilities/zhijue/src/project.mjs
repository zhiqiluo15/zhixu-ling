// 智觉 Project 契约 zhijue.project/v1 —— 导演模型可编程的稳定 schema 与严格校验。
// v1 采用与已验证模板一致的「扁平场景」结构：kind 专属字段（title/items/metrics/chart…）
// 直接挂在 scene 上，而不是塞进 data 子对象。

export const PROJECT_SCHEMA = 'zhijue.project/v1'
export const SCENE_KINDS = ['title', 'bullets', 'metrics', 'chart', 'steps', 'outro']
export const ICON_NAMES = ['code', 'mic', 'captions', 'shield', 'chart', 'bolt', 'eye', 'film', 'wand']

const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0

/**
 * 校验并归一化项目对象。不抛异常，返回 { ok, errors, warnings, project }，
 * 以便 CLI/MCP/agent 拿到结构化错误自行修正。
 */
export function validateProject(raw) {
  const errors = []
  const warnings = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['项目根必须是 JSON 对象'], warnings, project: null }
  }

  const p = structuredClone(raw)
  p.schema = PROJECT_SCHEMA
  if (!isNonEmptyString(p.title)) {
    p.title = '智觉视频'
    warnings.push('缺少顶层 title，已用默认「智觉视频」')
  }
  if (p.slug !== undefined && !isNonEmptyString(p.slug)) errors.push('slug 若提供必须是非空字符串')

  p.format = (p.format && typeof p.format === 'object' && !Array.isArray(p.format)) ? p.format : {}
  for (const [key, dft] of [['width', 1920], ['height', 1080], ['fps', 30]]) {
    if (p.format[key] === undefined) p.format[key] = dft
    else if (!Number.isInteger(p.format[key]) || p.format[key] <= 0) {
      errors.push(`format.${key} 必须是正整数，得到 ${JSON.stringify(p.format[key])}`)
    }
  }
  if (p.voice !== undefined && (typeof p.voice !== 'object' || p.voice === null || Array.isArray(p.voice))) {
    errors.push('voice 必须是对象 {provider?,voice?,rate?}')
  }

  // 发音纠正词典：{ "原词": "朗读替换文本" } 或 [{word,say}]；只改 TTS 朗读，不改字幕
  if (p.pronunciation !== undefined) {
    const px = p.pronunciation
    const validMap = px && typeof px === 'object' && !Array.isArray(px)
      && Object.entries(px).every(([k, v]) => isNonEmptyString(k) && typeof v === 'string' && v.trim().length > 0)
    const validArr = Array.isArray(px)
      && px.every((e) => e && isNonEmptyString(e.word) && typeof e.say === 'string' && e.say.trim().length > 0)
    if (!validMap && !validArr) {
      errors.push('pronunciation 必须是 { "词": "朗读替换" } 对象，或 {word,say} 非空字符串数组')
    }
  }

  if (!Array.isArray(p.scenes) || p.scenes.length === 0) {
    errors.push('scenes 必须是非空数组')
    return { ok: false, errors, warnings, project: p }
  }

  const ids = new Set()
  p.scenes = p.scenes.map((rawScene, i) => {
    if (!rawScene || typeof rawScene !== 'object' || Array.isArray(rawScene)) {
      errors.push(`scenes[${i}] 必须是对象`)
      return rawScene
    }
    const s = { ...rawScene }
    if (!isNonEmptyString(s.id)) {
      s.id = `s${i + 1}`
      warnings.push(`scenes[${i}] 缺少 id，已生成 ${s.id}`)
    }
    if (ids.has(s.id)) errors.push(`场景 id 重复: ${s.id}`)
    ids.add(s.id)

    if (!SCENE_KINDS.includes(s.kind)) {
      errors.push(`场景 ${s.id} 的 kind=${JSON.stringify(s.kind)} 不受支持（可选 ${SCENE_KINDS.join('/')}）`)
    }
    if (!isNonEmptyString(s.narration)) errors.push(`场景 ${s.id} 缺少非空 narration（旁白是时间轴权威）`)

    if (s.kind === 'title') {
      if (!isNonEmptyString(s.title)) errors.push(`title 场景 ${s.id} 需要非空 title（可用 \\n 分两行）`)
    }

    if (s.kind === 'bullets') {
      if (!isNonEmptyString(s.title)) warnings.push(`bullets 场景 ${s.id} 建议提供 title`)
      if (!Array.isArray(s.items) || s.items.length === 0) {
        errors.push(`bullets 场景 ${s.id} 需要非空 items 数组（1–4 张卡）`)
      } else if (s.items.length > 4) {
        errors.push(`bullets 场景 ${s.id} 最多 4 张卡（2×2 布局），当前 ${s.items.length}`)
      } else {
        s.items.forEach((it, j) => {
          if (!it || typeof it !== 'object') { errors.push(`场景 ${s.id} items[${j}] 必须是对象`); return }
          if (!isNonEmptyString(it.head)) errors.push(`场景 ${s.id} items[${j}] 缺少 head`)
          if (it.desc !== undefined && typeof it.desc !== 'string') errors.push(`场景 ${s.id} items[${j}].desc 必须是字符串`)
          if (it.icon !== undefined && !ICON_NAMES.includes(it.icon)) {
            warnings.push(`场景 ${s.id} items[${j}] 的 icon=${JSON.stringify(it.icon)} 不在内置集，将回退 wand（${ICON_NAMES.join('/')}）`)
          }
        })
      }
    }

    if (s.kind === 'metrics') {
      if (!isNonEmptyString(s.title)) warnings.push(`metrics 场景 ${s.id} 建议提供 title`)
      if (!Array.isArray(s.metrics) || s.metrics.length === 0) {
        errors.push(`metrics 场景 ${s.id} 需要非空 metrics 数组（1–4 项）`)
      } else if (s.metrics.length > 4) {
        errors.push(`metrics 场景 ${s.id} 最多 4 个指标，当前 ${s.metrics.length}`)
      } else {
        s.metrics.forEach((m, j) => {
          if (!m || typeof m !== 'object') { errors.push(`场景 ${s.id} metrics[${j}] 必须是对象`); return }
          if (!isNonEmptyString(m.value)) errors.push(`场景 ${s.id} metrics[${j}] 缺少 value`)
          if (!isNonEmptyString(m.label)) errors.push(`场景 ${s.id} metrics[${j}] 缺少 label`)
        })
      }
    }

    if (s.kind === 'chart') {
      if (!isNonEmptyString(s.title)) warnings.push(`chart 场景 ${s.id} 建议提供 title`)
      const c = s.chart
      if (!c || typeof c !== 'object') {
        errors.push(`chart 场景 ${s.id} 需要 chart: {labels, values, unit?, caption?}`)
      } else {
        if (!Array.isArray(c.labels) || c.labels.length < 2 || c.labels.length > 12) {
          errors.push(`chart 场景 ${s.id} chart.labels 必须是 2–12 项数组`)
        } else if (c.labels.some((l) => !isNonEmptyString(l))) {
          errors.push(`chart 场景 ${s.id} chart.labels 每一项必须是非空字符串`)
        }
        if (!Array.isArray(c.values) || c.values.length < 2) {
          errors.push(`chart 场景 ${s.id} chart.values 必须是 ≥2 项数值数组`)
        } else if (c.values.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
          errors.push(`chart 场景 ${s.id} chart.values 每一项必须是有限数字`)
        }
        if (Array.isArray(c.labels) && Array.isArray(c.values) && c.labels.length !== c.values.length) {
          errors.push(`chart 场景 ${s.id} labels(${c.labels.length}) 与 values(${c.values.length}) 长度必须一致`)
        }
      }
    }

    if (s.kind === 'steps') {
      if (!isNonEmptyString(s.title)) warnings.push(`steps 场景 ${s.id} 建议提供 title`)
      if (s.startIndex !== undefined && (!Number.isInteger(s.startIndex) || s.startIndex < 1)) {
        errors.push(`steps 场景 ${s.id} 的 startIndex 必须是 ≥1 的整数，得到 ${JSON.stringify(s.startIndex)}`)
      }
      if (!Array.isArray(s.steps) || s.steps.length < 2 || s.steps.length > 5) {
        errors.push(`steps 场景 ${s.id} 需要 steps 数组（2–5 步）`)
      } else {
        s.steps.forEach((st, j) => {
          if (!st || typeof st !== 'object') { errors.push(`场景 ${s.id} steps[${j}] 必须是对象`); return }
          if (!isNonEmptyString(st.head)) errors.push(`场景 ${s.id} steps[${j}] 缺少 head`)
          if (st.desc !== undefined && typeof st.desc !== 'string') errors.push(`场景 ${s.id} steps[${j}].desc 必须是字符串`)
        })
      }
    }

    if (s.kind === 'outro') {
      if (!isNonEmptyString(s.title)) errors.push(`outro 场景 ${s.id} 需要非空 title`)
    }

    return s
  })

  return { ok: errors.length === 0, errors, warnings, project: p }
}
