// @zhixu/local-model 无密钥单测：
// 1) client 纯函数（请求体构造/响应解析/baseUrl 解析）；
// 2) node:http 临时端口假 Ollama（/api/tags、/api/chat 默认值与覆盖、404、连接拒绝、超时）；
// 3) cordis 插件注册与两个工具的 execute（含参数校验与错误收口）。
// 全程 127.0.0.1 临时端口，不依赖外网、真实 Ollama、cwd 与 OLLAMA_BASE_URL。
// 运行：node --test zhixu/local-model/test/local-model.test.mjs
import { register } from 'tsx/esm/api'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import net from 'node:net'
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'

register({ tsconfig: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)) })

const client = await import('../src/client.ts')
const pluginModule = await import('../src/index.ts')

// 显式隔离本机环境变量；全部用例都通过 config.baseUrl 指向假服务器/已关闭端口。
const savedOllamaBaseUrl = process.env.OLLAMA_BASE_URL
delete process.env.OLLAMA_BASE_URL
after(() => {
  if (savedOllamaBaseUrl === undefined) delete process.env.OLLAMA_BASE_URL
  else process.env.OLLAMA_BASE_URL = savedOllamaBaseUrl
})

/** 监听 127.0.0.1 随机端口的假 HTTP 服务；返回 baseUrl 与 cleanup。 */
async function startFakeServer(handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      try {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: String(error?.message ?? error) }))
        } else if (!res.destroyed) {
          res.destroy()
        }
      } catch {
        // 响应已不可写时忽略。
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fake server 未取到 TCP 端口')
  const baseUrl = `http://127.0.0.1:${address.port}`
  const close = async () => {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
  return { server, baseUrl, close }
}

async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw.length > 0 ? JSON.parse(raw) : undefined
}

function sendJson(res, status, payload) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

/** 构造假 Ollama 路由与请求记录；delayMs 用于超时用例。 */
function createFakeOllama(options = {}) {
  const state = { tagHits: 0, chats: [] }
  const handler = async (req, res) => {
    if (req.method === 'GET' && req.url === '/api/tags') {
      state.tagHits += 1
      sendJson(res, 200, {
        models: [
          { name: 'qwen3.5:4b', size: 3_300_000_000, digest: 'd1', modified_at: '2026-12-20T10:00:00.000Z' },
          { name: 'qwen3.5:9b', size: 6_600_000_000, digest: 'd2', modified_at: '2026-12-21T10:00:00.000Z' },
          { name: 'qwen2.5:7b', size: 4_700_000_000, digest: 'd3', modified_at: '2026-12-21T11:00:00.000Z' },
        ],
      })
      return
    }
    if (req.method === 'POST' && req.url === '/api/chat') {
      const body = await readJsonBody(req)
      state.chats.push(body)
      if (body?.model === 'missing-model') {
        sendJson(res, 404, { error: "model 'missing-model' not found" })
        return
      }
      if (options.delayMs !== undefined) {
        await new Promise(resolve => setTimeout(resolve, options.delayMs))
      }
      if (res.destroyed || res.writableEnded) return
      sendJson(res, 200, {
        model: body?.model ?? 'qwen3.5:4b',
        created_at: '2026-12-24T00:00:00.000Z',
        message: { role: 'assistant', content: options.content ?? '分类：科技' },
        done: true,
        prompt_eval_count: 12,
        eval_count: 7,
        load_duration: 2_000_000_000,
        total_duration: 3_500_000_000,
      })
      return
    }
    sendJson(res, 404, { error: `unexpected route ${req.method} ${req.url ?? ''}` })
  }
  return { handler, state }
}

/** 取一个刚关闭的随机端口，用于稳定触发 ECONNREFUSED。 */
async function closedBaseUrl() {
  const probe = net.createServer()
  await new Promise((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', resolve)
  })
  const address = probe.address()
  if (address === null || typeof address === 'string') throw new Error('probe 未取到端口')
  const port = address.port
  await new Promise((resolve) => probe.close(resolve))
  return `http://127.0.0.1:${port}`
}

describe('local-model client 纯函数', () => {
  it('buildChatRequest 发送默认值：stream/think=false、无 format、options 为空、system 缺省不注入', () => {
    const body = client.buildChatRequest({
      model: 'qwen3.5:4b',
      messages: [{ role: 'user', content: '你好' }],
    })
    assert.equal(body.model, 'qwen3.5:4b')
    assert.equal(body.stream, false)
    assert.equal(body.think, false)
    assert.equal(Object.hasOwn(body, 'format'), false)
    assert.deepEqual(body.options, {})
    assert.ok(Array.isArray(body.messages))
    assert.equal(body.messages.length, 1)
    assert.deepEqual(body.messages[0], { role: 'user', content: '你好' })
  })

  it('buildChatRequest 覆盖：system 前置、think/format/temperature/numCtx 与多消息', () => {
    const body = client.buildChatRequest({
      model: 'qwen2.5:7b',
      messages: [{ role: 'user', content: '抽取' }],
      system: '只输出 JSON',
      think: true,
      format: 'json',
      temperature: 0.2,
      numCtx: 8192,
    })
    assert.equal(body.model, 'qwen2.5:7b')
    assert.equal(body.think, true)
    assert.equal(body.format, 'json')
    assert.deepEqual(body.options, { temperature: 0.2, num_ctx: 8192 })
    assert.equal(body.messages.length, 2)
    assert.deepEqual(body.messages[0], { role: 'system', content: '只输出 JSON' })
    assert.deepEqual(body.messages[1], { role: 'user', content: '抽取' })
  })

  it('buildChatRequest 的 schema 原样作为顶层 format 下发，且优先于 format:json', () => {
    const schema = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false }
    const withSchema = client.buildChatRequest({
      model: 'qwen3.5:4b',
      messages: [{ role: 'user', content: '抽取' }],
      format: 'json',
      schema,
    })
    assert.deepEqual(withSchema.format, schema)
    const jsonOnly = client.buildChatRequest({
      model: 'qwen3.5:4b',
      messages: [{ role: 'user', content: '抽取' }],
      format: 'json',
    })
    assert.equal(jsonOnly.format, 'json')
  })

  it('parseChatResponse 提取 content 并把纳秒时长/计数字段归一化', () => {
    const parsed = client.parseChatResponse({
      model: 'qwen3:4b',
      message: { role: 'assistant', content: '答案' },
      prompt_eval_count: 11,
      eval_count: 5,
      load_duration: 1_500_000_000,
      total_duration: 2_250_000_000,
    })
    assert.equal(parsed.content, '答案')
    assert.equal(parsed.model, 'qwen3:4b')
    assert.deepEqual(parsed.stats, {
      promptTokens: 11,
      completionTokens: 5,
      loadDurationMs: 1500,
      totalDurationMs: 2250,
    })
  })

  it('parseChatResponse 对缺失计数返回 null 而不是抛错', () => {
    const parsed = client.parseChatResponse({ message: { content: 'x' } })
    assert.equal(parsed.content, 'x')
    assert.equal(parsed.stats.promptTokens, null)
    assert.equal(parsed.stats.completionTokens, null)
    assert.equal(parsed.stats.loadDurationMs, null)
    assert.equal(parsed.stats.totalDurationMs, null)
  })

  it('resolveBaseUrl 优先级 config > env > 默认，并去掉尾部斜杠', () => {
    assert.equal(client.resolveBaseUrl('http://cfg:1/', { OLLAMA_BASE_URL: 'http://env:2' }), 'http://cfg:1')
    assert.equal(client.resolveBaseUrl(undefined, { OLLAMA_BASE_URL: 'http://env:2///' }), 'http://env:2')
    assert.equal(client.resolveBaseUrl('  ', { OLLAMA_BASE_URL: '  ' }), client.DEFAULT_OLLAMA_BASE_URL)
    assert.equal(client.resolveBaseUrl(undefined, {}), 'http://127.0.0.1:11434')
  })
})

describe('local-model client 对假 Ollama 的 HTTP 行为', () => {
  it('listModels GET /api/tags 归一化 name/size/modifiedAt', async (t) => {
    const fake = createFakeOllama()
    const server = await startFakeServer(fake.handler)
    t.after(server.close)
    const models = await client.listModels({ baseUrl: server.baseUrl })
    assert.equal(fake.state.tagHits, 1)
    assert.deepEqual(models, [
      { name: 'qwen3.5:4b', size: 3_300_000_000, modifiedAt: '2026-12-20T10:00:00.000Z' },
      { name: 'qwen3.5:9b', size: 6_600_000_000, modifiedAt: '2026-12-21T10:00:00.000Z' },
      { name: 'qwen2.5:7b', size: 4_700_000_000, modifiedAt: '2026-12-21T11:00:00.000Z' },
    ])
  })

  it('chat 发送默认请求体并解析 content 与统计', async (t) => {
    const fake = createFakeOllama()
    const server = await startFakeServer(fake.handler)
    t.after(server.close)
    const result = await client.chat({
      baseUrl: server.baseUrl,
      model: 'qwen3.5:4b',
      messages: [{ role: 'user', content: '你好' }],
      timeoutMs: 10_000,
    })
    assert.equal(result.content, '分类：科技')
    assert.equal(result.model, 'qwen3.5:4b')
    assert.equal(result.stats.promptTokens, 12)
    assert.equal(result.stats.completionTokens, 7)
    assert.equal(result.stats.totalDurationMs, 3500)

    const body = fake.state.chats[0]
    assert.ok(body, '假服务器应收到一次 /api/chat')
    assert.equal(body.model, 'qwen3.5:4b')
    assert.equal(body.stream, false)
    assert.equal(body.think, false)
    assert.equal(Object.hasOwn(body, 'format'), false)
    assert.deepEqual(body.options, { num_ctx: client.DEFAULT_OLLAMA_NUM_CTX })
    assert.equal(client.DEFAULT_OLLAMA_NUM_CTX, 32_768)
    assert.deepEqual(body.messages, [{ role: 'user', content: '你好' }])
  })

  it('chat 校验 numCtx 为正整数，非法值在发请求前抛中文错误', async () => {
    await assert.rejects(
      () => client.chat({
        baseUrl: 'http://127.0.0.1:1',
        model: 'qwen3.5:4b',
        messages: [{ role: 'user', content: 'x' }],
        numCtx: 0,
      }),
      /numCtx 必须是正整数/,
    )
    await assert.rejects(
      () => client.chat({
        baseUrl: 'http://127.0.0.1:1',
        model: 'qwen3.5:4b',
        messages: [{ role: 'user', content: 'x' }],
        numCtx: 4096.5,
      }),
      /numCtx 必须是正整数/,
    )
  })

  it('chat 透传 think:true / json / temperature / system / model 覆盖', async (t) => {
    const fake = createFakeOllama({ content: '{"label":"科技"}' })
    const server = await startFakeServer(fake.handler)
    t.after(server.close)
    const result = await client.chat({
      baseUrl: server.baseUrl,
      model: 'qwen2.5:7b',
      messages: [{ role: 'user', content: '分类这条新闻' }],
      system: '只输出 JSON',
      think: true,
      format: 'json',
      temperature: 0.2,
      numCtx: 8192,
      timeoutMs: 10_000,
    })
    assert.equal(result.content, '{"label":"科技"}')
    const body = fake.state.chats[0]
    assert.equal(body.model, 'qwen2.5:7b')
    assert.equal(body.think, true)
    assert.equal(body.format, 'json')
    assert.deepEqual(body.options, { temperature: 0.2, num_ctx: 8192 })
    assert.deepEqual(body.messages, [
      { role: 'system', content: '只输出 JSON' },
      { role: 'user', content: '分类这条新闻' },
    ])
  })

  it('非 2xx 错误包含 HTTP 状态码与服务端 error 字段', async (t) => {
    const fake = createFakeOllama()
    const server = await startFakeServer(fake.handler)
    t.after(server.close)
    await assert.rejects(
      () => client.chat({
        baseUrl: server.baseUrl,
        model: 'missing-model',
        messages: [{ role: 'user', content: 'x' }],
        timeoutMs: 10_000,
      }),
      (error) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /HTTP 404/)
        assert.match(error.message, /model 'missing-model' not found/)
        return true
      },
    )
  })

  it('连接拒绝时给出含 baseUrl 的友好中文错误', async () => {
    const baseUrl = await closedBaseUrl()
    await assert.rejects(
      () => client.listModels({ baseUrl }),
      (error) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /无法连接本机 Ollama/)
        assert.ok(error.message.includes(baseUrl), `错误应包含 baseUrl：${error.message}`)
        assert.match(error.message, /Ollama 已启动/)
        return true
      },
    )
    await assert.rejects(
      () => client.chat({ baseUrl, model: 'qwen3:4b', messages: [{ role: 'user', content: 'x' }], timeoutMs: 5000 }),
      /无法连接本机 Ollama/,
    )
  })

  it('延迟响应配合极小 timeoutMs 抛出明确超时错误', async (t) => {
    const fake = createFakeOllama({ delayMs: 500 })
    const server = await startFakeServer(fake.handler)
    t.after(server.close)
    await assert.rejects(
      () => client.chat({
        baseUrl: server.baseUrl,
        model: 'qwen3:4b',
        messages: [{ role: 'user', content: '慢' }],
        timeoutMs: 80,
      }),
      (error) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /Ollama 请求超时（80ms）/)
        return true
      },
    )
  })
})

describe('local-model cordis 插件注册与工具 execute', () => {
  let server
  let baseUrl
  const registered = {}
  const exec = { signal: new AbortController().signal, agent: undefined }

  before(async () => {
    const fake = createFakeOllama()
    const started = await startFakeServer(fake.handler)
    server = started.server
    baseUrl = started.baseUrl
    // 简报要求走插件 default export（与 browser 包一致的 { name, inject, apply } 对象插件）。
    const ctx = { tools: { register: (tool) => { registered[tool.name] = tool } } }
    pluginModule.default.apply(ctx, { baseUrl, defaultModel: 'qwen3.5:4b', defaultTimeoutMs: 10_000 })
  })

  after(async () => {
    if (server !== undefined) {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('default export 与命名导出形态正确，并注册且仅注册两个工具', () => {
    assert.equal(pluginModule.default.name, 'zhixu-local-model')
    assert.deepEqual(pluginModule.default.inject, ['tools'])
    assert.equal(typeof pluginModule.default.apply, 'function')
    assert.equal(typeof pluginModule.apply, 'function')
    assert.deepEqual(Object.keys(registered).sort(), ['local_model_complete', 'local_model_list'])
    assert.equal(registered.local_model_list.name, 'local_model_list')
    assert.equal(registered.local_model_complete.name, 'local_model_complete')
    assert.equal(registered.local_model_list.host, 'bound')
    assert.equal(registered.local_model_complete.host, 'bound')
    // defineTool 会把 isConcurrencySafe 包成“先校验参数”的函数，需传合法 args。
    assert.equal(registered.local_model_list.isConcurrencySafe({}), true)
    assert.equal(registered.local_model_complete.isConcurrencySafe({ prompt: 'x' }), true)
  })

  it('local_model_list.execute 返回结构化模型清单与文本渲染', async () => {
    const result = await registered.local_model_list.execute({}, exec)
    assert.equal(result.ok, true)
    assert.equal(result.baseUrl, baseUrl)
    assert.equal(result.defaultModel, 'qwen3.5:4b')
    assert.equal(result.numCtx, 32_768)
    assert.ok(Array.isArray(result.models))
    assert.equal(result.models.length, 3)
    assert.deepEqual(result.models[0], { name: 'qwen3.5:4b', sizeBytes: 3_300_000_000 })
    assert.match(result.message, /- qwen3.5:4b（约 3.3 GB）/)
    assert.match(result.message, /- qwen2.5:7b（约 4.7 GB）/)
    assert.match(result.message, /默认模型：qwen3.5:4b；上下文上限：32768 tokens/)
    assert.match(result.message, new RegExp(baseUrl.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')))

    const rendered = registered.local_model_list.output.render({}, result)
    assert.equal(rendered.length, 1)
    assert.equal(rendered[0].type, 'text')
    assert.match(rendered[0].text, /qwen2.5:7b/)
  })

  it('local_model_complete.execute 默认参数成功并返回 content/stats/渲染', async () => {
    const result = await registered.local_model_complete.execute({ prompt: '把这条新闻分类' }, exec)
    assert.equal(result.ok, true, result.message)
    assert.equal(result.model, 'qwen3.5:4b')
    assert.equal(result.content, '分类：科技')
    assert.ok(result.stats && typeof result.stats === 'object')
    assert.equal(result.stats.promptTokens, 12)
    assert.equal(result.stats.completionTokens, 7)
    assert.equal(result.stats.loadDurationMs, 2000)
    assert.equal(result.stats.totalDurationMs, 3500)
    assert.match(result.message, /分类：科技/)
    assert.match(result.message, /qwen3.5:4b · completion 7 tokens · 总耗时 3.5s/)

    const rendered = registered.local_model_complete.output.render({}, result)
    assert.equal(rendered[0].text, result.message)
  })

  it('参数校验：缺失/空白 prompt / 超长 prompt / 越界 temperature / 超长 system / 空 model / 非法 schema', async () => {
    // required 由 defineTool 的 JSON Schema 校验在 execute 前拦截（框架标准 ToolArgsError）。
    await assert.rejects(() => registered.local_model_complete.execute({}, exec), /missing required property "prompt"/)
    // 空白字符串能过 schema 的 required，但被插件内的非空校验拒绝（中文错误）。
    await assert.rejects(() => registered.local_model_complete.execute({ prompt: '   ' }, exec), /prompt 必须是非空字符串/)
    await assert.rejects(
      () => registered.local_model_complete.execute({ prompt: 'x'.repeat(20_001) }, exec),
      /prompt 长度不能超过 20000/,
    )
    await assert.rejects(
      () => registered.local_model_complete.execute({ prompt: 'ok', temperature: 3 }, exec),
      /temperature 必须是 0–2/,
    )
    await assert.rejects(
      () => registered.local_model_complete.execute({ prompt: 'ok', system: 's'.repeat(8_001) }, exec),
      /system 长度不能超过 8000/,
    )
    await assert.rejects(
      () => registered.local_model_complete.execute({ prompt: 'ok', model: '   ' }, exec),
      /model 必须是非空字符串/,
    )
    await assert.rejects(
      () => registered.local_model_complete.execute({ prompt: 'ok', schema: 'not-object' }, exec),
      /schema 必须是 JSON Schema 对象/,
    )
    await assert.rejects(
      () => registered.local_model_complete.execute({ prompt: 'ok', schema: [1, 2] }, exec),
      /schema 必须是 JSON Schema 对象/,
    )
    await assert.rejects(
      () => registered.local_model_complete.execute({ prompt: 'ok', schema: { properties: {} } }, exec),
      /schema 必须是带 type 字段的 JSON Schema 对象/,
    )
    await assert.rejects(
      () => registered.local_model_complete.execute({ prompt: 'ok', schema: { type: 'object', properties: { x: { type: 'string', description: 'x'.repeat(16_001) } } } }, exec),
      /schema 必须可序列化为 JSON 且长度不超过 16000/,
    )
  })

  it('插件 execute 遇到连接失败时返回 ok:false 收口错误（不抛出）', async () => {
    const deadBaseUrl = await closedBaseUrl()
    const registeredDead = {}
    const deadCtx = { tools: { register: (tool) => { registeredDead[tool.name] = tool } } }
    pluginModule.default.apply(deadCtx, { baseUrl: deadBaseUrl, defaultTimeoutMs: 5000 })
    const listResult = await registeredDead.local_model_list.execute({}, exec)
    assert.equal(listResult.ok, false)
    assert.match(listResult.message, /无法连接本机 Ollama/)
    const completeResult = await registeredDead.local_model_complete.execute({ prompt: 'hi' }, exec)
    assert.equal(completeResult.ok, false)
    assert.match(completeResult.message, /无法连接本机 Ollama/)
  })
})

describe('local-model 插件 execute 透传请求体（独立记录服务器）', () => {
  it('json/think/system/model/temperature 全部出现在 /api/chat 请求体中', async (t) => {
    const fake = createFakeOllama({ content: '{"companies":[]}' })
    const httpServer = await startFakeServer(fake.handler)
    t.after(httpServer.close)
    const registered = {}
    const ctx = { tools: { register: (tool) => { registered[tool.name] = tool } } }
    pluginModule.default.apply(ctx, { baseUrl: httpServer.baseUrl, defaultTimeoutMs: 10_000 })
    const exec = { signal: new AbortController().signal, agent: undefined }

    const result = await registered.local_model_complete.execute({
      prompt: '抽取公司名',
      model: 'qwen2.5:7b',
      system: '只输出 JSON',
      think: true,
      json: true,
      temperature: 0.5,
    }, exec)
    assert.equal(result.ok, true, result.message)
    assert.equal(result.content, '{"companies":[]}')
    const body = fake.state.chats[0]
    assert.ok(body)
    assert.equal(body.model, 'qwen2.5:7b')
    assert.equal(body.stream, false)
    assert.equal(body.think, true)
    assert.equal(body.format, 'json')
    assert.deepEqual(body.options, { temperature: 0.5, num_ctx: 32_768 })
    assert.deepEqual(body.messages, [
      { role: 'system', content: '只输出 JSON' },
      { role: 'user', content: '抽取公司名' },
    ])
  })

  it('schema 参数透传为请求体 format（约束解码），优先于 json:true', async (t) => {
    const fake = createFakeOllama({ content: '{"name":"青禾科技"}' })
    const httpServer = await startFakeServer(fake.handler)
    t.after(httpServer.close)
    const registered = {}
    const ctx = { tools: { register: (tool) => { registered[tool.name] = tool } } }
    pluginModule.default.apply(ctx, { baseUrl: httpServer.baseUrl, defaultTimeoutMs: 10_000 })
    const exec = { signal: new AbortController().signal, agent: undefined }
    const schema = {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
      additionalProperties: false,
    }

    const result = await registered.local_model_complete.execute({ prompt: '抽取公司名', json: true, schema }, exec)
    assert.equal(result.ok, true, result.message)
    assert.deepEqual(fake.state.chats[0].format, schema)
    const schemaOnly = await registered.local_model_complete.execute({ prompt: '再抽取一次', schema }, exec)
    assert.equal(schemaOnly.ok, true, schemaOnly.message)
    assert.deepEqual(fake.state.chats[1].format, schema)
  })

  it('插件 config.numCtx 覆盖默认上下文上限，非法值在装配时抛错', async (t) => {
    const fake = createFakeOllama()
    const httpServer = await startFakeServer(fake.handler)
    t.after(httpServer.close)
    const registered = {}
    const ctx = { tools: { register: (tool) => { registered[tool.name] = tool } } }
    pluginModule.default.apply(ctx, { baseUrl: httpServer.baseUrl, numCtx: 8192, defaultTimeoutMs: 10_000 })
    const exec = { signal: new AbortController().signal, agent: undefined }

    const listResult = await registered.local_model_list.execute({}, exec)
    assert.equal(listResult.numCtx, 8192)
    assert.match(listResult.message, /上下文上限：8192 tokens/)

    const result = await registered.local_model_complete.execute({ prompt: '你好' }, exec)
    assert.equal(result.ok, true, result.message)
    assert.equal(fake.state.chats[0].options.num_ctx, 8192)

    assert.throws(
      () => pluginModule.default.apply({ tools: { register: () => {} } }, { baseUrl: httpServer.baseUrl, numCtx: 0 }),
      /numCtx 必须是正整数/,
    )
  })

  it('默认模型常量与未传 defaultModel 时的工具默认行为对齐', async (t) => {
    assert.equal(client.DEFAULT_OLLAMA_MODEL, 'qwen3.5:4b')
    const fake = createFakeOllama()
    const httpServer = await startFakeServer(fake.handler)
    t.after(httpServer.close)
    const registered = {}
    const ctx = { tools: { register: (tool) => { registered[tool.name] = tool } } }
    pluginModule.default.apply(ctx, { baseUrl: httpServer.baseUrl, defaultTimeoutMs: 10_000 })
    const exec = { signal: new AbortController().signal, agent: undefined }

    const listResult = await registered.local_model_list.execute({}, exec)
    assert.equal(listResult.defaultModel, 'qwen3.5:4b')
    assert.match(listResult.message, /默认模型：qwen3\.5:4b/)

    const result = await registered.local_model_complete.execute({ prompt: '你好' }, exec)
    assert.equal(result.ok, true, result.message)
    assert.equal(fake.state.chats[0].model, 'qwen3.5:4b')
  })
})
