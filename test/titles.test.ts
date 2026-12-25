import assert from 'node:assert/strict'
import test from 'node:test'
import {
  compactTitle,
  decideAutoTitle,
  firstSubstantivePrompt,
  isPlaceholderTitle,
  retitleHistory,
} from '../src/titles.ts'

test('compactTitle collapses whitespace and truncates to 18 chars with ellipsis', () => {
  assert.equal(compactTitle('  多个   空格\n换行  '), '多个 空格 换行')
  const long = compactTitle('请帮我看看这个很长的对话标题会不会把导航栏里的设置按钮挤掉呢？')
  assert.equal(long.length, 19)
  assert.ok(long.endsWith('…'))
})

test('isPlaceholderTitle recognizes bare greetings and acknowledgements', () => {
  for (const text of ['你好', '你好！', '您好～', 'hi', 'Hello', 'hey.', '在吗？', '早上好', 'ok', '好的', '嗯', '收到', '谢谢', 'test', '测试']) {
    assert.equal(isPlaceholderTitle(text), true, `should be placeholder: ${text}`)
  }
  for (const text of ['我想在 Trae 添加 MiniMax 的 API', '你好，帮我看看这个报错', '继续重构会话搜索', 'https://example.com/docs']) {
    assert.equal(isPlaceholderTitle(text), false, `should be substantive: ${text}`)
  }
})

test('firstSubstantivePrompt uses first non-empty line and rejects greeting-only turns', () => {
  assert.equal(firstSubstantivePrompt('你好'), null)
  assert.equal(firstSubstantivePrompt('  \n  '), null)
  // A greeting line followed by a real task: skip the greeting and use the task line.
  assert.equal(firstSubstantivePrompt('你好\n我想加一个搜索功能'), '我想加一个搜索功能')
  // First line itself is the task in normal usage.
  assert.equal(firstSubstantivePrompt('我想在 Trae 添加 MiniMax M4 的 API，怎么搞？'), '我想在 Trae 添加 MiniMax M4 的 API，怎么搞？')
})

test('decideAutoTitle seeds greeting titles then upgrades to the first substantive prompt', () => {
  // Brand-new session whose first prompt is a greeting: keep a visible placeholder title.
  assert.equal(decideAutoTitle('', undefined, '你好'), '你好')
  // The next prompt carries the real task: upgrade the auto placeholder.
  const upgraded = decideAutoTitle('你好', 'auto', '我想在 Trae 添加 MiniMax M4 的 API，怎么搞？')
  assert.equal(upgraded, compactTitle('我想在 Trae 添加 MiniMax M4 的 API，怎么搞？'))
  // Once an auto substantive title exists, later turns must not churn it.
  assert.equal(decideAutoTitle(upgraded!, 'auto', '那继续看下一个问题：搜索怎么做'), null)
  // Greeting-only follow-ups never replace a real title.
  assert.equal(decideAutoTitle('会话搜索方案', 'auto', '你好'), null)
})

test('decideAutoTitle never overrides a user-renamed title', () => {
  assert.equal(decideAutoTitle('我的 API 调研', 'user', '我想在 Trae 添加 MiniMax M4 的 API'), null)
  assert.equal(decideAutoTitle('', 'user', '任意内容'), null)
})

test('retitleHistory backfills greeting titles from the first substantive historical user message', () => {
  const userTexts = ['你好', '你好', '我想在trae添加minimax-m4的api，怎么搞？']
  assert.equal(retitleHistory({ title: '你好', titleSource: 'auto' }, userTexts), compactTitle(userTexts[2]))
  // Explicit user titles are sacred.
  assert.equal(retitleHistory({ title: '自定义', titleSource: 'user' }, userTexts), null)
  // Already-substantive auto titles are not rewritten.
  assert.equal(retitleHistory({ title: '会话搜索方案', titleSource: 'auto' }, ['别的任务']), null)
  // Truly empty sessions stay untouched.
  assert.equal(retitleHistory({ title: '', titleSource: undefined }, []), null)
  // Empty meta but with history gets seeded from the first user text.
  assert.equal(retitleHistory({ title: '', titleSource: undefined }, ['你好']), '你好')
})
