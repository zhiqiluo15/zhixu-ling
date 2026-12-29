import test from 'node:test'
import assert from 'node:assert/strict'
import { applyPronunciation, normalizeLexicon } from '../src/pronounce.mjs'
import { validateProject } from '../src/project.mjs'
import { alignCueTimes } from '../src/timeline.mjs'

test('applyPronunciation: 对象词典短语替换，重复出现全部命中', () => {
  const lex = { 小圈: '小圆圈' }
  assert.equal(applyPronunciation('分两三次小圈注到二百二十五克', lex), '分两三次小圆圈注到二百二十五克')
  assert.equal(applyPronunciation('小圈小圈', lex), '小圆圈小圆圈')
})

test('applyPronunciation: 支持 [{word,say}] 数组形态', () => {
  assert.equal(
    applyPronunciation('小圈', [{ word: '小圈', say: '小圆圈' }]),
    '小圆圈',
  )
})

test('applyPronunciation: 最长匹配优先且不二次扫描替换产物', () => {
  // 同时存在长词「小圈」与短词「圈」：长词命中后，替换文本里的「圈」不得再被短词条目改写
  const lex = { 圈: 'QUAN', 小圈: '小圆圈' }
  assert.equal(applyPronunciation('小圈', lex), '小圆圈')
  assert.equal(applyPronunciation('羊圈', lex), '羊QUAN')
})

test('applyPronunciation: 正则元字符按字面匹配；无词典/空文本安全', () => {
  assert.equal(applyPronunciation('a.b 与 aXb', { 'a.b': 'X' }), 'X 与 aXb')
  assert.equal(applyPronunciation('原文', undefined), '原文')
  assert.equal(applyPronunciation('', { a: 'b' }), '')
  assert.deepEqual(normalizeLexicon(undefined), [])
  assert.deepEqual(normalizeLexicon({ '  ': 'x' }), [])
})

function minimalProject(extra = {}) {
  return {
    schema: 'zhijue.project/v1',
    title: '发音词典测试',
    scenes: [{ id: 's1', kind: 'title', title: '标题', narration: '一句旁白' }],
    ...extra,
  }
}

test('validateProject: pronunciation 对象/数组合法，非法值报错', () => {
  assert.equal(validateProject(minimalProject({ pronunciation: { 小圈: '小圆圈' } })).ok, true)
  assert.equal(
    validateProject(minimalProject({ pronunciation: [{ word: '小圈', say: '小圆圈' }] })).ok,
    true,
  )
  const badMap = validateProject(minimalProject({ pronunciation: { 小圈: 123 } }))
  assert.equal(badMap.ok, false)
  assert.ok(badMap.errors.some((e) => e.includes('pronunciation')))
  const badArr = validateProject(minimalProject({ pronunciation: [{ word: '小圈' }] }))
  assert.equal(badArr.ok, false)
  assert.ok(badArr.errors.some((e) => e.includes('pronunciation')))
})

test('对齐：TTS 文本因发音纠正插入字后，字幕仍走精确匹配而非比例兜底', () => {
  // 纠正后的朗读文本比字幕多一个「圆」；每个汉字一个 WordBoundary，0.1s/字
  const spoken = '分两三次小圆圈注到'
  const words = [...spoken].map((ch, i) => ({ text: ch, start: i * 0.1, end: (i + 1) * 0.1 }))
  const cues = [{ text: '分两三次小圈注到' }]
  const [cue] = alignCueTimes(cues, words, 0, 2)
  // 精确匹配吃到最后一个字「到」(idx8) 的 t1=0.9；若走比例兜底 end 会落到约 2.0
  assert.equal(cue.start, 0)
  assert.ok(Math.abs(cue.end - 0.9) < 1e-9, `期望精确对齐 end≈0.9，实际 ${cue.end}`)
})
