import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_KNOWLEDGE_LOCAL_MODEL, loadConfig } from '../../src/config.ts'
import { loadFeatures } from '../../src/features.ts'
import * as sageGuard from '../../src/features/sage/sage-guard.ts'
import { sanitizeFinalPrompt } from '../../src/features/sage/sage-guard.ts'
import {
  parseSageCompileResponse,
  requestSageChat,
  requestSageCompile,
  SAGE_COMPILE_SCHEMA,
  SAGE_COMPILE_SYSTEM_PROMPT,
  SAGE_SYSTEM_PROMPT,
  stripLegacyFinalPromptBlocks,
} from '../../src/features/sage/sage-model.ts'
import {
  createSageConversation,
  listSageConversations,
  loadSageConversation,
  saveSageConversation,
  SAGE_OPENING_TEXT,
} from '../../src/features/sage/sage-store.ts'
import { startGateway, TestClient } from '../helpers.ts'

function tempDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `zhixu-${label}-`))
}

/** Ollama 原生 /api/chat 非流式响应：聊天是纯文本 content；整理是 JSON 字符串 content。 */
function chatResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      message: { role: 'assistant', content },
      done: true,
      done_reason: 'stop',
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

test('sage guard only keeps sanitizeFinalPrompt and rejects placeholder/clarify/greeting prompts', () => {
  // dev.33：分类闸门已删除，守卫只负责整理输出的占位/反问式校验。
  assert.equal('classifySageInput' in sageGuard, false)
  assert.equal('SAGE_GREETING_REPLY' in sageGuard, false)
  assert.equal('SAGE_SIMPLE_REPLY' in sageGuard, false)

  assert.equal(sanitizeFinalPrompt('今天星期几？'), '今天星期几？')
  assert.equal(sanitizeFinalPrompt('目标：写一份周报\n约束：三段'), '目标：写一份周报\n约束：三段')
  assert.equal(sanitizeFinalPrompt('请描述一个具体任务，我将帮你梳理关键细节并生成最终提示词。'), null)
  assert.equal(sanitizeFinalPrompt('请提供具体的统计标准（如联合国成员数、含地区等）和所需用途，我将帮你梳理关键细节并生成最终提示词。'), null)
  assert.equal(sanitizeFinalPrompt('请提供更多信息？'), null)
  assert.equal(sanitizeFinalPrompt('你好'), null)
  assert.equal(sanitizeFinalPrompt('您好！'), null)
  assert.equal(sanitizeFinalPrompt('（此处不应存在，因属于纯寒暄）'), null)
  assert.equal(sanitizeFinalPrompt('   '), null)
  assert.equal(sanitizeFinalPrompt(null), null)
})

test('stripLegacyFinalPromptBlocks strips old tags from assistant history and prompts are split by role', () => {
  assert.equal(stripLegacyFinalPromptBlocks('先确认两点。\n<final_prompt>\n目标：写周报\n</final_prompt>\n祝顺利'), '先确认两点。\n\n祝顺利')
  assert.equal(stripLegacyFinalPromptBlocks('普通回复'), '普通回复')
  assert.equal(stripLegacyFinalPromptBlocks('<final_prompt>旧卡</final_prompt>'), '')
  assert.equal(
    stripLegacyFinalPromptBlocks('<final_prompt>甲</final_prompt>中间<final_prompt>乙</final_prompt>'),
    '中间',
  )
  // 聊天提示是纯聊天澄清；整理提示是单独的 JSON 协议。
  assert.ok(SAGE_SYSTEM_PROMPT.includes('整理成最终提示词'))
  assert.ok(SAGE_SYSTEM_PROMPT.includes('不能执行任务'))
  assert.equal(SAGE_SYSTEM_PROMPT.includes('final_prompt'), false)
  assert.equal(SAGE_SYSTEM_PROMPT.includes('JSON 对象'), false)
  assert.ok(SAGE_COMPILE_SYSTEM_PROMPT.includes('final_prompt'))
  assert.ok(SAGE_COMPILE_SYSTEM_PROMPT.includes('不要编造'))
})

test('requestSageChat calls native /api/chat as plain non-stream chat without JSON schema', async () => {
  let seenUrl = ''
  let seenBody: Record<string, unknown> = {}
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seenUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    return chatResponse('先问一句：你想让谁看这份周报？')
  }) as typeof fetch
  const result = await requestSageChat({
    model: 'm:1b',
    baseUrl: 'http://127.0.0.1:11434/v1',
    messages: [{ role: 'user', content: '帮我写周报' }],
    fetchImpl: mockFetch,
  })
  assert.equal(result, '先问一句：你想让谁看这份周报？')
  assert.ok(seenUrl.endsWith('/api/chat'), `unexpected url: ${seenUrl}`)
  assert.equal(seenUrl.includes('/v1/'), false)
  assert.equal(seenBody.model, 'm:1b')
  assert.equal(seenBody.stream, false)
  assert.equal(seenBody.think, false)
  assert.equal('format' in seenBody, false, 'chat must not constrain output with a JSON schema')

  // 思考吃满输出 / 空正文：明确报错。
  const thinkingOnly = (async () =>
    new Response(JSON.stringify({ message: { role: 'assistant', content: '', thinking: '思考过程' }, done: true, done_reason: 'length' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch
  await assert.rejects(
    () => requestSageChat({ model: 'm', baseUrl: 'http://127.0.0.1:11434', messages: [], fetchImpl: thinkingOnly }),
    /没有输出正文/,
  )
  const blank = (async () => chatResponse('   ')) as typeof fetch
  await assert.rejects(
    () => requestSageChat({ model: 'm', baseUrl: 'http://127.0.0.1:11434', messages: [], fetchImpl: blank }),
    /没有返回内容/,
  )
})

test('requestSageCompile calls native /api/chat with SAGE_COMPILE_SCHEMA and parses final_prompt', async () => {
  let seenBody: Record<string, unknown> = {}
  const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    return chatResponse(JSON.stringify({ final_prompt: '目标：写一份周报\n受众：老板' }))
  }) as typeof fetch
  const compiled = await requestSageCompile({
    model: 'm:1b',
    baseUrl: 'http://127.0.0.1:11434',
    messages: [{ role: 'user', content: '对话记录' }],
    fetchImpl: mockFetch,
  })
  assert.equal(compiled, '目标：写一份周报\n受众：老板')
  assert.deepEqual(seenBody.format, SAGE_COMPILE_SCHEMA)
  assert.equal(seenBody.stream, false)
  assert.equal(seenBody.think, false)

  // 容忍代码围栏与 finalPrompt 键名；非 JSON/空值报错。
  assert.equal(parseSageCompileResponse('```json\n{"final_prompt":"做一件事"}\n```'), '做一件事')
  assert.equal(parseSageCompileResponse('{"finalPrompt":"做另一件事"}'), '做另一件事')
  assert.throws(() => parseSageCompileResponse('不是 JSON'), /没有返回有效的最终提示词/)
  assert.throws(() => parseSageCompileResponse('{"final_prompt":"   "}'), /没有返回有效的最终提示词/)
  assert.throws(() => parseSageCompileResponse('{"final_prompt":123}'), /没有返回有效的最终提示词/)

  // 非 2xx 明确报错。
  const failed = (async () => new Response('model not found', { status: 404 })) as typeof fetch
  await assert.rejects(
    () => requestSageCompile({ model: 'm', baseUrl: 'http://127.0.0.1:11434', messages: [], fetchImpl: failed }),
    /HTTP 404/,
  )
})

test('loadConfig resolves sageModel: default empty, explicit tag accepted, invalid rejected', async () => {
  const features = await loadFeatures()
  const dir = tempDir('sage-config')
  try {
    const defaults = loadConfig({ dataDir: dir }, join(dir, 'config.json'), features)
    assert.equal(defaults.featureValues.sageModel, '')
    const custom = loadConfig({ dataDir: dir, sageModel: 'qwen3.5:9b' }, join(dir, 'config.json'), features)
    assert.equal(custom.featureValues.sageModel, 'qwen3.5:9b')
    assert.throws(
      () => loadConfig({ dataDir: dir, sageModel: 'bad model!!' }, join(dir, 'config.json'), features),
      /invalid sageModel/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sage store persists conversations under data/sage and lists summaries', () => {
  const dir = tempDir('sage-store')
  try {
    const conv = createSageConversation(dir, 1000)
    assert.equal(conv.messages.length, 1)
    assert.equal(conv.messages[0].content, SAGE_OPENING_TEXT)
    assert.ok(SAGE_OPENING_TEXT.includes('整理成最终提示词'))
    assert.equal(conv.delivered, false)
    const file = join(dir, 'sage', `${conv.id}.json`)
    assert.ok(existsSync(file))

    conv.messages.push({ role: 'user', content: '帮我把这个需求写清楚', ts: 2000 })
    conv.title = '帮我把这个需求写清楚'
    conv.updatedAt = 2000
    saveSageConversation(dir, conv)

    const loaded = loadSageConversation(dir, conv.id)
    assert.equal(loaded?.title, '帮我把这个需求写清楚')
    assert.equal(loaded?.messages.length, 2)
    assert.equal(loadSageConversation(dir, '../escape'), null)

    const list = listSageConversations(dir)
    assert.equal(list.length, 1)
    assert.equal(list[0].id, conv.id)
    assert.equal(list[0].messageCount, 2)
    assert.equal(list[0].hasFinalPrompt, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sage.status reports local model availability and history', async () => {
  const env = await startGateway(
    { sageModel: 'sage-test:1b' },
    { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }), listLocalModels: async () => ['sage-test:1b', 'qwen3.5:4b'] },
  )
  const client = await TestClient.authed(env)
  try {
    const status = await client.request('sage.status')
    assert.equal(status.ok, true)
    assert.equal(status.data.model, 'sage-test:1b')
    assert.deepEqual(status.data.models, ['sage-test:1b', 'qwen3.5:4b'])
    assert.equal(status.data.available, true)
    assert.deepEqual(status.data.history, [])

    const hello = client.messages.find(msg => msg.type === 'hello')
    assert.equal((hello as unknown as { sageEnabled?: boolean }).sageEnabled, true)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('sage.status falls back to knowledgeLocalModel and marks unavailable when model is missing', async () => {
  const env = await startGateway(
    { knowledgeLocalModel: DEFAULT_KNOWLEDGE_LOCAL_MODEL },
    { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }), listLocalModels: async () => ['other:1b'] },
  )
  const client = await TestClient.authed(env)
  try {
    const status = await client.request('sage.status')
    assert.equal(status.ok, true)
    assert.equal(status.data.model, DEFAULT_KNOWLEDGE_LOCAL_MODEL)
    assert.equal(status.data.available, false)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('sage.send is chat-only: plain reply persisted, never touches finalPrompt, strips legacy tag blocks from history', async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = []
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    requests.push({ url, body })
    return chatResponse(requests.length === 1 ? '先确认两点：受众是谁？' : '明白。')
  }) as typeof fetch

  const env = await startGateway(
    { sageModel: 'sage-test:1b' },
    {
      fetchBalances: async () => ({ balances: [], fetchedAt: 1 }),
      listLocalModels: async () => ['sage-test:1b'],
      sageFetch: mockFetch,
    },
  )
  const client = await TestClient.authed(env)
  try {
    const started = await client.request('sage.start')
    const id = started.data.conversation.id as string
    assert.equal(started.data.conversation.messages[0].content, SAGE_OPENING_TEXT)

    const sent = await client.request('sage.send', { id, message: '帮我写周报' })
    assert.equal(sent.ok, true, `sage.send failed: ${JSON.stringify(sent.error)}`)
    assert.equal(sent.data.reply, '先确认两点：受众是谁？')
    assert.equal(sent.data.message.content, '先确认两点：受众是谁？')
    assert.equal('finalPrompt' in sent.data, false, 'sage.send must not return or update a final prompt')

    // 请求形状：Ollama 原生 /api/chat 纯聊天，非流式、关闭思维链、无 JSON schema。
    assert.equal(requests.length, 1)
    assert.ok(requests[0].url.endsWith('/api/chat'), `unexpected url: ${requests[0].url}`)
    assert.equal(requests[0].body.model, 'sage-test:1b')
    assert.equal(requests[0].body.stream, false)
    assert.equal(requests[0].body.think, false)
    assert.equal('format' in requests[0].body, false)
    const sentMessages = requests[0].body.messages as Array<{ role: string; content: string }>
    assert.equal(sentMessages[0].role, 'system')
    assert.equal(sentMessages[0].content, SAGE_SYSTEM_PROMPT)
    // D52：第二条 system 是动态能力清单（独立成段，保持静态契约 prompt 精确不变）。
    assert.equal(sentMessages[1].role, 'system')
    assert.match(sentMessages[1].content, /联网查阅（web）/)
    assert.match(sentMessages[1].content, /本机小模型（local-model）/)
    assert.equal(sentMessages[sentMessages.length - 1].content, '帮我写周报')

    // 存档：可见聊天原文只有文本；聊天不改 finalPrompt。
    let stored = loadSageConversation(env.dataDir, id)
    assert.ok(stored)
    assert.equal(stored.finalPrompt, null)
    assert.equal(stored.messages.length, 3)
    assert.equal(stored.messages[2].role, 'assistant')
    assert.equal(stored.messages[2].content, '先确认两点：受众是谁？')
    assert.equal(stored.title, '帮我写周报')
    assert.equal(readFileSync(join(env.dataDir, 'sage', `${id}.json`), 'utf8').includes('finalPrompt": null'), true)

    // 旧存档遗留的 <final_prompt> 标签块：回传模型前剥掉。
    stored.messages.push({ role: 'assistant', content: '旧说明\n<final_prompt>旧卡片</final_prompt>', ts: Date.now() })
    stored.updatedAt = Date.now()
    saveSageConversation(env.dataDir, stored)
    const follow = await client.request('sage.send', { id, message: '给老板看' })
    assert.equal(follow.ok, true)
    const secondMessages = requests[1].body.messages as Array<{ role: string; content: string }>
    assert.equal(secondMessages.some(msg => msg.content.includes('<final_prompt>')), false)
    assert.equal(secondMessages.some(msg => msg.content.includes('旧卡片')), false)
    assert.equal(secondMessages.some(msg => msg.content.includes('旧说明')), true)
    assert.equal(follow.data.reply, '明白。')

    stored = loadSageConversation(env.dataDir, id)
    assert.equal(stored?.finalPrompt, null)
    const status = await client.request('sage.status')
    assert.equal(status.data.history.length, 1)
    assert.equal(status.data.history[0].hasFinalPrompt, false)
    const fetched = await client.request('sage.get', { id })
    assert.equal(fetched.ok, true)
    assert.equal(fetched.data.conversation.messages.length, 6)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('sage.send surfaces upstream failures as sage_failed and does not persist the failed turn', async () => {
  const mockFetch = (async () => new Response('model not found', { status: 404 })) as typeof fetch
  const env = await startGateway(
    { sageModel: 'missing-model:1b' },
    { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }), listLocalModels: async () => [], sageFetch: mockFetch },
  )
  const client = await TestClient.authed(env)
  try {
    const started = await client.request('sage.start')
    const id = started.data.conversation.id as string
    const sent = await client.request('sage.send', { id, message: '帮我写一份周报' })
    assert.equal(sent.ok, false)
    assert.equal(sent.error?.code, 'sage_failed')
    assert.match(sent.error?.message ?? '', /missing-model:1b/)
    const stored = loadSageConversation(env.dataDir, id)
    assert.equal(stored?.messages.length, 1)
    assert.equal(stored?.messages[0].role, 'assistant')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('sage.compile with a single user message returns that text verbatim without calling the model', async () => {
  let sageCalls = 0
  const mockFetch = (async () => {
    sageCalls++
    return chatResponse('整理后交给智心回答。')
  }) as typeof fetch
  const env = await startGateway(
    { sageModel: 'sage-test:1b' },
    { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }), listLocalModels: async () => ['sage-test:1b'], sageFetch: mockFetch },
  )
  const client = await TestClient.authed(env)
  try {
    const started = await client.request('sage.start')
    const id = started.data.conversation.id as string
    assert.equal(sageCalls, 0)

    // 还没有用户消息：不能整理。
    const empty = await client.request('sage.compile', { id })
    assert.equal(empty.ok, false)
    assert.equal(empty.error?.code, 'bad_request')

    const sent = await client.request('sage.send', { id, message: '今天星期几？' })
    assert.equal(sent.ok, true)
    assert.equal(sageCalls, 1)

    // 只聊了一轮：直接用户原话，不再调模型。
    const compiled = await client.request('sage.compile', { id })
    assert.equal(compiled.ok, true, `sage.compile failed: ${JSON.stringify(compiled.error)}`)
    assert.equal(compiled.data.id, id)
    assert.equal(compiled.data.finalPrompt, '今天星期几？')
    assert.equal(sageCalls, 1, 'single-message compile must not call the local model')

    const stored = loadSageConversation(env.dataDir, id)
    assert.equal(stored?.finalPrompt, '今天星期几？')
    const fetched = await client.request('sage.get', { id })
    assert.equal(fetched.data.conversation.finalPrompt, '今天星期几？')
    const status = await client.request('sage.status')
    assert.equal(status.data.history[0].hasFinalPrompt, true)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('sage.compile with multiple user messages uses the compile model, sanitizes, strips legacy tags, and persists', async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = []
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    requests.push({ url, body })
    if (body.format !== undefined) {
      return chatResponse(JSON.stringify({ final_prompt: '目标：写一份周报\n受众：老板\n约束：三段' }))
    }
    return chatResponse(requests.length === 1 ? '先确认：给谁看？' : '好的。')
  }) as typeof fetch

  const env = await startGateway(
    { sageModel: 'sage-test:1b' },
    { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }), listLocalModels: async () => ['sage-test:1b'], sageFetch: mockFetch },
  )
  const client = await TestClient.authed(env)
  try {
    const started = await client.request('sage.start')
    const id = started.data.conversation.id as string
    const first = await client.request('sage.send', { id, message: '帮我写周报' })
    assert.equal(first.ok, true)
    const second = await client.request('sage.send', { id, message: '给老板看' })
    assert.equal(second.ok, true)
    assert.equal(requests.length, 2)

    // 混入旧存档遗留的带标签 assistant 消息：整理时同样剥掉。
    const stored = loadSageConversation(env.dataDir, id)
    assert.ok(stored)
    stored.messages.push({ role: 'assistant', content: '旧说明\n<final_prompt>旧卡片</final_prompt>', ts: Date.now() })
    saveSageConversation(env.dataDir, stored)

    const compiled = await client.request('sage.compile', { id })
    assert.equal(compiled.ok, true, `sage.compile failed: ${JSON.stringify(compiled.error)}`)
    assert.equal(compiled.data.finalPrompt, '目标：写一份周报\n受众：老板\n约束：三段')
    assert.equal(requests.length, 3)

    // 整理请求：原生 /api/chat + 独立整理提示 + JSON schema；转录含多轮对话且无旧标签。
    const compileReq = requests[2]
    assert.ok(compileReq.url.endsWith('/api/chat'))
    assert.equal(compileReq.body.model, 'sage-test:1b')
    assert.equal(compileReq.body.stream, false)
    assert.equal(compileReq.body.think, false)
    assert.deepEqual(compileReq.body.format, SAGE_COMPILE_SCHEMA)
    const msgs = compileReq.body.messages as Array<{ role: string; content: string }>
    assert.equal(msgs[0].role, 'system')
    assert.equal(msgs[0].content, SAGE_COMPILE_SYSTEM_PROMPT)
    // D52：整理成稿时同样注入能力清单，让最终提示词能点名合适的能力/工具。
    assert.equal(msgs[1].role, 'system')
    assert.match(msgs[1].content, /浏览器操作（browser）/)
    assert.equal(msgs.some(msg => msg.content.includes('<final_prompt>')), false)
    assert.equal(msgs.some(msg => msg.content.includes('旧卡片')), false)
    assert.equal(msgs.some(msg => msg.content.includes('旧说明')), true)
    assert.equal(msgs.some(msg => msg.role === 'user' && msg.content === '帮我写周报'), true)
    assert.equal(msgs.some(msg => msg.role === 'user' && msg.content === '给老板看'), true)

    const persisted = loadSageConversation(env.dataDir, id)
    assert.equal(persisted?.finalPrompt, '目标：写一份周报\n受众：老板\n约束：三段')
    assert.equal(persisted?.messages.length, 6)
    const status = await client.request('sage.status')
    assert.equal(status.data.history.length, 1)
    assert.equal(status.data.history[0].hasFinalPrompt, true)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('sage.compile surfaces placeholder/invalid/upstream failures as sage_compile_failed and keeps the old final prompt', async () => {
  let compileResponder: () => Response = () =>
    chatResponse(JSON.stringify({ final_prompt: '请提供更多信息？' }))
  const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    if (body.format !== undefined) return compileResponder()
    return chatResponse('好的。')
  }) as typeof fetch

  const env = await startGateway(
    { sageModel: 'sage-test:1b' },
    { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }), listLocalModels: async () => ['sage-test:1b'], sageFetch: mockFetch },
  )
  const client = await TestClient.authed(env)
  try {
    const started = await client.request('sage.start')
    const id = started.data.conversation.id as string
    await client.request('sage.send', { id, message: '帮我写周报' })
    await client.request('sage.send', { id, message: '给老板看' })

    // 预置旧卡，确保失败不覆盖。
    const seeded = loadSageConversation(env.dataDir, id)
    assert.ok(seeded)
    seeded.finalPrompt = '旧提示词'
    saveSageConversation(env.dataDir, seeded)

    // 占位/反问式整理结果 → 丢弃。
    const placeholder = await client.request('sage.compile', { id })
    assert.equal(placeholder.ok, false)
    assert.equal(placeholder.error?.code, 'sage_compile_failed')
    assert.match(placeholder.error?.message ?? '', /无效/)

    // 模型没按 schema 返回 JSON。
    compileResponder = () => chatResponse('这不是 JSON')
    const notJson = await client.request('sage.compile', { id })
    assert.equal(notJson.ok, false)
    assert.equal(notJson.error?.code, 'sage_compile_failed')
    assert.match(notJson.error?.message ?? '', /没有返回有效的最终提示词/)

    // 上游不可用。
    compileResponder = () => new Response('model not found', { status: 404 })
    const upstream = await client.request('sage.compile', { id })
    assert.equal(upstream.ok, false)
    assert.equal(upstream.error?.code, 'sage_compile_failed')
    assert.match(upstream.error?.message ?? '', /HTTP 404/)
    assert.match(upstream.error?.message ?? '', /sage-test:1b/)

    const stored = loadSageConversation(env.dataDir, id)
    assert.equal(stored?.finalPrompt, '旧提示词')

    // 恢复后重新整理成功，覆盖旧卡。
    compileResponder = () => chatResponse(JSON.stringify({ final_prompt: '目标：写一份周报' }))
    const ok = await client.request('sage.compile', { id })
    assert.equal(ok.ok, true)
    assert.equal(ok.data.finalPrompt, '目标：写一份周报')
    assert.equal(loadSageConversation(env.dataDir, id)?.finalPrompt, '目标：写一份周报')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('sage.compile rejects unknown and delivered conversations with sage_not_found/sage_delivered', async () => {
  const env = await startGateway(
    { sageModel: 'sage-test:1b' },
    { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }), listLocalModels: async () => ['sage-test:1b'] },
  )
  const client = await TestClient.authed(env)
  try {
    const unknown = await client.request('sage.compile', { id: '00000000-0000-4000-8000-000000000000' })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.error?.code, 'sage_not_found')

    const started = await client.request('sage.start')
    const id = started.data.conversation.id as string
    const delivered = await client.request('sage.sendToZhixin', { id, prompt: '做一件事', workspace: env.workspace })
    assert.equal(delivered.ok, true, `sendToZhixin failed: ${JSON.stringify(delivered.error)}`)
    const sessionId = delivered.data.sessionId as string
    await client.waitForEvent(sessionId, 0, event => event.type === 'turn_end', 15000)

    const compiled = await client.request('sage.compile', { id })
    assert.equal(compiled.ok, false)
    assert.equal(compiled.error?.code, 'sage_delivered')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('sage.sendToZhixin creates a new session, starts the prompt, and marks the conversation delivered', async () => {
  const env = await startGateway(
    { sageModel: 'sage-test:1b' },
    { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }), listLocalModels: async () => ['sage-test:1b'] },
  )
  const client = await TestClient.authed(env)
  try {
    const started = await client.request('sage.start')
    const id = started.data.conversation.id as string
    const prompt = '目标：写一份周报\n约束：三段\n验收：包含风险项'

    const missingWorkspace = await client.request('sage.sendToZhixin', { id, prompt })
    assert.equal(missingWorkspace.ok, false)
    assert.equal(missingWorkspace.error?.code, 'bad_workspace')

    const emptyPrompt = await client.request('sage.sendToZhixin', { id, prompt: '   ', workspace: env.workspace })
    assert.equal(emptyPrompt.ok, false)
    assert.equal(emptyPrompt.error?.code, 'bad_request')

    const delivered = await client.request('sage.sendToZhixin', { id, prompt, workspace: env.workspace })
    assert.equal(delivered.ok, true, `sendToZhixin failed: ${JSON.stringify(delivered.error)}`)
    const sessionId = delivered.data.sessionId as string
    assert.ok(sessionId)

    // 新会话继承工作区，第一条 user 消息就是最终提示词，智心侧自动开始执行。
    const userEvent = await client.waitForEvent(sessionId, 0, event => event.type === 'user', 8000)
    assert.equal(userEvent.event.type === 'user' && userEvent.event.text, prompt)
    await client.waitForEvent(sessionId, userEvent.seq, event => event.type === 'turn_end', 15000)

    const sessions = await client.request('session.list')
    const created = (sessions.data.sessions as Array<{ id: string; workspace: string; title: string }>).find(item => item.id === sessionId)
    assert.ok(created)
    assert.equal(created.workspace, env.workspace)
    assert.ok(created.title.length > 0)

    // 智者会话被标记为已投递，不能重复发送；智者侧重试/重发返回明确错误码。
    const stored = loadSageConversation(env.dataDir, id)
    assert.equal(stored?.delivered, true)
    assert.equal(stored?.deliveredSessionId, sessionId)
    assert.equal(stored?.sentPrompt, prompt)
    const again = await client.request('sage.sendToZhixin', { id, prompt, workspace: env.workspace })
    assert.equal(again.ok, false)
    assert.equal(again.error?.code, 'sage_delivered')
    const afterDeliver = await client.request('sage.send', { id, message: '再改一下' })
    assert.equal(afterDeliver.ok, false)
    assert.equal(afterDeliver.error?.code, 'sage_delivered')

    const unknown = await client.request('sage.get', { id: '00000000-0000-4000-8000-000000000000' })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.error?.code, 'sage_not_found')
  } finally {
    client.close()
    await env.cleanup()
  }
})
