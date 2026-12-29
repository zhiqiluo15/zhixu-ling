import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { validateProject, PROJECT_SCHEMA } from '../src/project.mjs'
import { planProject, estimateSpeechSeconds, parseRate, speechUnits, voiceSpeedFactor, formatPlan } from '../src/plan.mjs'
import { ttsCacheKey } from '../src/tts.mjs'
import { JobStore } from '../src/jobs.mjs'

const validProject = () => ({
  title: '测试片',
  slug: 't',
  scenes: [
    { id: 's1', kind: 'title', title: '智觉', narration: '智觉，是视觉创作层。' },
    {
      id: 's2', kind: 'bullets', title: '能力', narration: '它能生成图表动画，还能自动配音和加字幕。',
      items: [{ head: '代码作画', desc: 'SVG 与 HTML' }, { head: '自动配音', desc: '中文神经语音' }],
    },
    {
      id: 's3', kind: 'chart', title: '数据', narration: '这是渲染耗时。',
      chart: { labels: ['样片一', '样片二'], values: [37, 146], unit: 's' },
    },
    { id: 's4', kind: 'outro', title: '完成', narration: '链路已经跑通。' },
  ],
})

test('validateProject: 合法项目通过并补 schema/format 默认值', () => {
  const { ok, errors, project } = validateProject(validProject())
  assert.deepEqual(errors, [])
  assert.equal(ok, true)
  assert.equal(project.schema, PROJECT_SCHEMA)
  assert.deepEqual(project.format, { width: 1920, height: 1080, fps: 30 })
})

test('validateProject: 根非对象、空 scenes、未知 kind、缺 narration 拒绝', () => {
  assert.equal(validateProject(null).ok, false)
  assert.equal(validateProject({}).ok, false)
  const bad = validProject()
  bad.scenes[0].kind = 'video'
  bad.scenes[1].narration = '   '
  const r = validateProject(bad)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('不受支持')))
  assert.ok(r.errors.some((e) => e.includes('缺少非空 narration')))
})

test('validateProject: 缺 id 自动生成并警告；重复 id 报错', () => {
  const p = validProject()
  delete p.scenes[0].id
  const r = validateProject(p)
  assert.equal(r.ok, true)
  assert.equal(r.project.scenes[0].id, 's1')
  assert.ok(r.warnings.some((w) => w.includes('缺少 id')))

  const dup = validProject()
  dup.scenes[1].id = 's1'
  assert.ok(validateProject(dup).errors.some((e) => e.includes('id 重复')))
})

test('validateProject: title/outro 必须有 title；bullets 1-4 项且 head 必填', () => {
  const p1 = validProject(); delete p1.scenes[0].title
  assert.ok(validateProject(p1).errors.some((e) => e.includes('title 场景')))

  const p2 = validProject(); p2.scenes[1].items = [{ desc: 'no head' }]
  assert.ok(validateProject(p2).errors.some((e) => e.includes('items[0] 缺少 head')))

  const p3 = validProject(); p3.scenes[1].items = Array.from({ length: 5 }, (_, i) => ({ head: `h${i}` }))
  assert.ok(validateProject(p3).errors.some((e) => e.includes('最多 4 张卡')))

  const p4 = validProject(); delete p4.scenes[3].title
  assert.ok(validateProject(p4).errors.some((e) => e.includes('outro')))
})

test('EF-06 validateProject: steps.startIndex 必须是 ≥1 的整数或缺省', () => {
  const withStart = validProject()
  withStart.scenes.push({
    id: 's5', kind: 'steps', title: '流程', startIndex: 4, narration: '后三步。',
    steps: [{ head: 'a' }, { head: 'b' }, { head: 'c' }],
  })
  assert.equal(validateProject(withStart).ok, true)

  for (const bad of [0, -1, 1.5, '4']) {
    const p = validProject()
    p.scenes.push({
      id: 's5', kind: 'steps', title: '流程', startIndex: bad, narration: 'x。',
      steps: [{ head: 'a' }, { head: 'b' }],
    })
    const r = validateProject(p)
    assert.equal(r.ok, false, `startIndex=${JSON.stringify(bad)} 应被拒绝`)
    assert.ok(r.errors.some((e) => e.includes('startIndex')))
  }
})

test('validateProject: metrics 1-4 项且 value/label 必填', () => {
  const p = validProject()
  p.scenes = [{ id: 'm', kind: 'metrics', title: '指标', narration: '四个指标。', metrics: [{ value: '1', label: 'a' }] }]
  assert.equal(validateProject(p).ok, true)
  p.scenes[0].metrics = [{ value: '1' }]
  assert.ok(validateProject(p).errors.some((e) => e.includes('缺少 label')))
  p.scenes[0].metrics = Array.from({ length: 5 }, () => ({ value: '1', label: 'a' }))
  assert.ok(validateProject(p).errors.some((e) => e.includes('最多 4 个指标')))
})

test('validateProject: chart labels/values 长度、数值与范围', () => {
  assert.equal(validateProject(validProject()).ok, true)
  const badLen = validProject(); badLen.scenes[2].chart.values = [1]
  assert.ok(validateProject(badLen).errors.some((e) => e.includes('≥2 项')))
  const mismatch = validProject(); mismatch.scenes[2].chart.labels = ['a', 'b', 'c']
  assert.ok(validateProject(mismatch).errors.some((e) => e.includes('长度必须一致')))
  const notNum = validProject(); notNum.scenes[2].chart.values[0] = 'x'
  assert.ok(validateProject(notNum).errors.some((e) => e.includes('有限数字')))
  const tooMany = validProject()
  tooMany.scenes[2].chart.labels = Array.from({ length: 13 }, (_, i) => `l${i}`)
  tooMany.scenes[2].chart.values = Array.from({ length: 13 }, (_, i) => i)
  assert.ok(validateProject(tooMany).errors.some((e) => e.includes('2–12 项')))
})

test('validateProject: steps 2–5 步且 head 必填', () => {
  const p = validProject()
  p.scenes = [{ id: 'st', kind: 'steps', title: '流程', narration: '分三步。', steps: [{ head: '一' }, { head: '二' }, { head: '三' }] }]
  assert.equal(validateProject(p).ok, true)
  const tooFew = validProject(); tooFew.scenes[0] = { id: 'st', kind: 'steps', narration: 'x。', steps: [{ head: '一' }] }
  assert.ok(validateProject(tooFew).errors.some((e) => e.includes('2–5 步')))
  const noHead = validProject(); noHead.scenes[0] = { id: 'st', kind: 'steps', narration: 'x。', steps: [{ desc: '缺标题' }, { head: '二' }] }
  assert.ok(validateProject(noHead).errors.some((e) => e.includes('steps[0] 缺少 head')))
  const tooMany = validProject()
  tooMany.scenes[0] = { id: 'st', kind: 'steps', narration: 'x。', steps: Array.from({ length: 6 }, (_, i) => ({ head: `h${i}` })) }
  assert.ok(validateProject(tooMany).errors.some((e) => e.includes('2–5 步')))
})

test('plan: 语速解析与时长估计随速率单调', () => {
  assert.equal(parseRate('+8%'), 1.08)
  assert.equal(parseRate('-10%'), 0.9)
  assert.equal(parseRate('0%'), 1)
  assert.ok(speechUnits('智觉 zhijue') >= 2 + 1.8)
  const slow = estimateSpeechSeconds('一二三四五六七八九十', '+0%')
  const fast = estimateSpeechSeconds('一二三四五六七八九十', '+50%')
  assert.ok(fast < slow)
  assert.ok(Math.abs(slow - 10 / 4) < 1e-9)
})

test('EF-04 speechUnits 计入拉丁字母/数字/标点的发音负担', () => {
  // 纯中文基准不变
  assert.equal(speechUnits('一二三四五六七八九十'), 10)
  // 标点增加停顿单位
  assert.ok(speechUnits('你好，世界。') > speechUnits('你好世界'))
  // 长英文 id 逐字母朗读，负担显著高于旧模型的「每词固定 1.8」
  const longId = speechUnits('zhijue_validate')
  assert.ok(longId > 1.8 * 2, `长 id 单位 ${longId} 应 > 两个旧词单位 3.6`)
  // 阿拉伯数字逐位
  assert.ok(speechUnits('编号289') > speechUnits('编号'))
})

test('EF-04 云健音色语速因子 0.82，预估时长比默认长约 22%', () => {
  assert.equal(voiceSpeedFactor('zh-CN-YunjianNeural'), 0.82)
  assert.equal(voiceSpeedFactor('zh-CN-YunxiNeural'), 1)
  assert.equal(voiceSpeedFactor(undefined), 1)
  const base = estimateSpeechSeconds('一二三四五六七八九十', '+0%')
  const yunjian = estimateSpeechSeconds('一二三四五六七八九十', '+0%', { voice: 'zh-CN-YunjianNeural' })
  assert.ok(Math.abs(base - 2.5) < 1e-9)
  assert.ok(Math.abs(yunjian - 2.5 / 0.82) < 1e-9)
  assert.ok(yunjian > base * 1.18 && yunjian < base * 1.26)
})

test('EF-04 planProject 对无 voice 的新工程按默认云健标定（不再用旧 4.0 乐观值）', () => {
  const p = validProject() // fixture 无 voice 字段 → 当前默认 Yunjian +0%
  const plan = planProject(p)
  const s1 = plan.scenes[0]
  // s1 narration「智觉，是视觉创作层。」8 个 CJK + 2 标点*0.35 = 8.7 单位；云健 cps=4*0.82=3.28 → 2.65s
  assert.ok(s1.estSpeech > 2.4 && s1.estSpeech < 2.9, `s1.estSpeech=${s1.estSpeech}`)
})

test('planProject: 总时长为各场景旁白预估加停顿，且产出结构化警告', () => {
  const { project } = validateProject(validProject())
  const plan = planProject(project)
  assert.equal(plan.scenes.length, 4)
  assert.ok(plan.totalEst > 0)
  const expected = plan.scenes.reduce((a, s) => a + s.estDuration, 0)
  assert.ok(Math.abs(plan.totalEst - Number(expected.toFixed(2))) < 1e-6)
  assert.equal(plan.scenes[0].kind, 'title')
  // 故意制造超长标题与超长卡片描述，应被 lint 捕获
  const warned = validProject()
  warned.scenes[0].title = '这是一个超级长的主标题绝对超过十二个汉字'
  warned.scenes[1].items[0].desc = '描'.repeat(45)
  const wplan = planProject(validateProject(warned).project)
  assert.ok(wplan.warnings.some((w) => w.message.includes('主标题')))
  assert.ok(wplan.warnings.some((w) => w.message.includes('描述')))
  assert.match(formatPlan(wplan), /智觉预估/)
})

test('ttsCacheKey: 同文本/音色/速率稳定，改任一项即变', () => {
  const a = ttsCacheKey({ text: '你好', voice: 'v', rate: '+8%' })
  const b = ttsCacheKey({ text: '你好', voice: 'v', rate: '+8%' })
  const c = ttsCacheKey({ text: '你好呀', voice: 'v', rate: '+8%' })
  const d = ttsCacheKey({ text: '你好', voice: 'v2', rate: '+8%' })
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.notEqual(a, d)
})

test('JobStore: 写入/更新/完成/失败并可从文件读回', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhijue-job-'))
  try {
    const job = new JobStore(dir, 'slug-x')
    assert.ok(existsSync(job.path))
    job.update({ phase: 'render', percent: 50 })
    job.complete({ files: { final: 'x.mp4' }, qc: { ok: true } })
    const read = JobStore.read(job.path)
    assert.equal(read.status, 'done')
    assert.equal(read.percent, 100)
    assert.equal(read.result.files.final, 'x.mp4')

    const job2 = new JobStore(dir, 'slug-y')
    job2.fail(new Error('boom'))
    const failed = JobStore.read(job2.path)
    assert.equal(failed.status, 'error')
    assert.match(failed.error, /boom/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
