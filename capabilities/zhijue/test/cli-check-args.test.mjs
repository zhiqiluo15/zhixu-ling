import test from 'node:test'
import assert from 'node:assert/strict'
import { parseCheckArgs } from '../src/cli-args.mjs'

test('parseCheckArgs: 解析 video 与可选 sheet 位置参数', () => {
  assert.deepEqual(parseCheckArgs(['a.mp4']), { video: 'a.mp4', sheet: undefined, maxFreeze: undefined })
  assert.deepEqual(parseCheckArgs(['a.mp4', 'sheet.png']), { video: 'a.mp4', sheet: 'sheet.png', maxFreeze: undefined })
})

test('parseCheckArgs: --max-freeze 空格形式消费数值且不污染 sheet', () => {
  const r = parseCheckArgs(['a.mp4', 'sheet.png', '--max-freeze', '4'])
  assert.equal(r.video, 'a.mp4')
  assert.equal(r.sheet, 'sheet.png')
  assert.equal(r.maxFreeze, 4)
})

test('parseCheckArgs: --max-freeze 放在 video 之后、sheet 之前也正确', () => {
  const r = parseCheckArgs(['a.mp4', '--max-freeze', '3.5', 'sheet.png'])
  assert.deepEqual(r, { video: 'a.mp4', sheet: 'sheet.png', maxFreeze: 3.5 })
})

test('parseCheckArgs: --max-freeze=4 等号形式', () => {
  const r = parseCheckArgs(['a.mp4', '--max-freeze=4'])
  assert.equal(r.maxFreeze, 4)
  assert.equal(r.sheet, undefined)
})

test('parseCheckArgs: 缺省 maxFreeze 为 undefined（沿用 html2mp4 默认口径）', () => {
  assert.equal(parseCheckArgs(['a.mp4']).maxFreeze, undefined)
})

test('parseCheckArgs: 非法/缺失/非正数 max-freeze 抛错', () => {
  assert.throws(() => parseCheckArgs(['a.mp4', '--max-freeze', 'abc']), /max-freeze/)
  assert.throws(() => parseCheckArgs(['a.mp4', '--max-freeze', '0']), /正数/)
  assert.throws(() => parseCheckArgs(['a.mp4', '--max-freeze=-2']), /正数/)
  assert.throws(() => parseCheckArgs(['a.mp4', '--max-freeze']), /数值/)
})

test('parseCheckArgs: 缺少 video 抛错', () => {
  assert.throws(() => parseCheckArgs([]), /video/)
  assert.throws(() => parseCheckArgs(['--max-freeze', '4']), /video/)
})
