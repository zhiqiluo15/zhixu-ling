import assert from 'node:assert/strict'
import test from 'node:test'
import { renderHtml, chartScale, stepFocusTimes } from '../src/template.mjs'
import { buildTimeline } from '../src/timeline.mjs'

function render(scenes) {
  const script = { title: '模板测试', format: { width: 1920, height: 1080, fps: 30 }, scenes }
  const audio = scenes.map(() => ({ duration: 2, words: [] }))
  const tl = buildTimeline(script, audio)
  return renderHtml(script, tl)
}

test('bullets 3 项使用 cols-3 竖卡布局（修 2×2 右下留空）', () => {
  const html = render([
    { id: 'b3', kind: 'bullets', title: '三卡', narration: '三段旁白。', items: [
      { head: '甲', desc: '一' }, { head: '乙', desc: '二' }, { head: '丙', desc: '三' },
    ] },
  ])
  assert.match(html, /bullets cols-3/)
  assert.match(html, /b-item v/)
  assert.equal((html.match(/b-item v/g) ?? []).length, 3)
})

test('bullets 2/4 项使用 cols-2，1 项使用 cols-1', () => {
  const h2 = render([{ id: 'b2', kind: 'bullets', narration: 'x。', items: [{ head: 'a' }, { head: 'b' }] }])
  assert.match(h2, /bullets cols-2/)
  const h4 = render([{ id: 'b4', kind: 'bullets', narration: 'x。', items: [{ head: 'a' }, { head: 'b' }, { head: 'c' }, { head: 'd' }] }])
  assert.match(h4, /bullets cols-2/)
  const h1 = render([{ id: 'b1', kind: 'bullets', narration: 'x。', items: [{ head: 'a' }] }])
  assert.match(h1, /bullets cols-1/)
})

test('steps 场景渲染编号圆点、连接线与每步卡片', () => {
  const html = render([
    { id: 'st', kind: 'steps', title: '四步流水线', narration: '分四步完成。', steps: [
      { head: '提需求', desc: '给出题目' },
      { head: '写脚本', desc: '分镜与旁白' },
      { head: '渲染', desc: '逐帧合成' },
      { head: '自检', desc: '抽帧与 QC' },
    ] },
  ])
  assert.match(html, /class="steps"/)
  assert.match(html, /steps-fill/)
  assert.equal((html.match(/class="step"/g) ?? []).length, 4)
  for (const n of ['01', '02', '03', '04']) assert.ok(html.includes(`>${n}<`), `缺少编号 ${n}`)
  assert.match(html, /提需求/)
  assert.match(html, /抽帧与 QC/)
  // 回归：step-dot 必须自带 pop 动画（曾误挂不存在的通用 .pop 类导致圆点永久 opacity:0）
  assert.match(html, /\.step-dot\{[^}]*animation:pop/)
  // 轨道端点对齐圆点中心
  assert.match(html, /\.steps-rail\{[^}]*left:156px[^}]*right:156px/)
})

test('EF-06 steps startIndex 支持跨场景连续编号（拆成两个 steps 场景时第二段从 04 起）', () => {
  const html = render([
    { id: 'st2', kind: 'steps', title: '下半程', startIndex: 4, narration: '后三步。', steps: [
      { head: '同步', desc: '同步安装版' },
      { head: '验证', desc: '真机 WS' },
      { head: '发布', desc: '归档产物' },
    ] },
  ])
  const dots = html.match(/<div class="step-dot[^"]*"[^>]*>([^<]+)<\/div>/g) ?? []
  const nums = dots.map((d) => d.replace(/<[^>]+>/g, ''))
  assert.deepEqual(nums, ['04', '05', '06'])
  assert.equal(dots.length, 3)
})

test('EF-05 chartScale 生成整齐刻度（修 0/13/25/38/50 怪刻度）', () => {
  const s1 = chartScale([50, 50, 30, 30])
  assert.equal(s1.top, 50)
  assert.deepEqual(s1.ticks, [0, 10, 20, 30, 40, 50])
  assert.equal(s1.crossMagnitude, false)
  const s2 = chartScale([27])
  assert.equal(s2.top, 30)
  assert.deepEqual(s2.ticks, [0, 5, 10, 15, 20, 25, 30])
  const s3 = chartScale([0.02, 50])
  assert.equal(s3.crossMagnitude, true)
  assert.equal(chartScale([12, 27]).crossMagnitude, false)
})

test('EF-05 chart 渲染使用整齐 Y 轴标签，跨量级数据出提示', () => {
  const html = render([
    { id: 'c', kind: 'chart', title: '缓存倍数', narration: '倍数对比。', chart: { labels: ['Flash', 'Pro'], values: [50, 30] } },
  ])
  for (const t of [0, 10, 20, 30, 40, 50]) assert.match(html, new RegExp(`class="y-label"[^>]*>${t}<`), `缺刻度 ${t}`)
  assert.doesNotMatch(html, /class="y-label"[^>]*>13</)
  assert.doesNotMatch(html, /class="y-label"[^>]*>38</)

  const warn = render([
    { id: 'cw', kind: 'chart', title: '跨量级', narration: '差距大。', chart: { labels: ['极小', '极大'], values: [0.02, 50] } },
  ])
  assert.match(warn, /chart-scale-warn/)
})

test('EF-03 steps 圆点带分步脉冲光环变量与 keyframes；metrics note 对比度提升', () => {
  const html = render([
    { id: 'st', kind: 'steps', title: '五步', narration: '一。二。三。', steps: [
      { head: 'a' }, { head: 'b' }, { head: 'c' },
    ] },
    { id: 'm', kind: 'metrics', title: '指标', narration: '备注。', metrics: [{ value: '1', label: 'x' }], note: '关键脚注' },
  ])
  assert.match(html, /@keyframes stepPulse/)
  assert.match(html, /\.step-dot::after/)
  assert.match(html, /--fd:[\d.]+s/)
  assert.match(html, /rgba\(208,\s*226,\s*255,\s*\.95\)/) // 提亮后的 .m-note
  assert.match(html, /关键脚注/)
})

test('EF-03 stepPulse 的 --fd 使用全片虚拟时钟（含场景 s.start 偏移），避免在隐藏场景提前播', () => {
  // 第一场景 duration=2 + 非末场景 gap 0.42 → steps 场景 start=2.42；首个脉冲 --fd 必须 ≥ 2.42+1.6=4.02
  const html = render([
    { id: 'pre', kind: 'title', title: '开场', narration: '开场旁白。' },
    { id: 'st', kind: 'steps', title: '三步', narration: '一。二。三。', steps: [{ head: 'a' }, { head: 'b' }, { head: 'c' }] },
  ])
  const fds = [...html.matchAll(/--fd:([\d.]+)s/g)].map((m) => Number(m[1]))
  assert.equal(fds.length, 3)
  assert.ok(fds[0] >= 4.0 && fds[0] < 4.2, `首个 --fd=${fds[0]} 应≈4.02（s.start 2.42 + 1.6）`)
  assert.ok(fds[2] > fds[0], '后续圆点脉冲依次延后')
})

test('EF-03 stepFocusTimes 用 cue 开头序号锚点对齐口播（h2 真实形状）', () => {
  const s = {
    start: 18.82, speechDuration: 35.18, steps: [{}, {}, {}, {}, {}],
    cues: [
      { start: 18.92, text: '一，备料烧水。' },
      { start: 26.50, text: '二，投粉闷蒸。' },
      { start: 36.25, text: '三，分段注水。' },
      { start: 42.09, text: '四，萃取控制。' },
      { start: 47.95, text: '五，移杯享用。' },
    ],
  }
  assert.deepEqual(stepFocusTimes(s), [19.04, 26.62, 36.37, 42.21, 48.07])
})

test('EF-03 stepFocusTimes 支持 startIndex 续编号锚点，且防止「一次」误命中', () => {
  const cont = {
    startIndex: 4, start: 10, speechDuration: 9, steps: [{}, {}, {}],
    cues: [{ start: 11.1, text: '四，同步。' }, { start: 13.2, text: '五，验证。' }, { start: 15.4, text: '六，归档。' }],
  }
  assert.deepEqual(stepFocusTimes(cont), [11.22, 13.32, 15.52])

  // 首条 cue 以「一次性」开头：序号后不是标点，不得当作「一，」锚点 → 回退均匀值
  const tricky = { start: 0, speechDuration: 6, steps: [{}, {}], cues: [{ start: 0.2, text: '一次性投入全部材料。' }] }
  const t = stepFocusTimes(tricky)
  assert.equal(t[0], 1.6) // 回退：start 0 + 1.6
})

test('未知 kind 不产出场景内部但外壳仍在（防御）', () => {
  const html = render([{ id: 'u', kind: 'future-kind', narration: 'x。' }])
  assert.match(html, /scene-future-kind/)
})
