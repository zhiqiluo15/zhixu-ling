import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildDistillMarkdown,
  sanitizeDistillBody,
  safeNoteStem,
  DISTILL_DIR,
} from '../src/distill.ts'
import { parseNoteFrontmatter } from '../src/knowledge.ts'
import type { StoredEvent } from '../src/protocol.ts'
import { TestClient, startGateway, type TestEnv } from './helpers.ts'

function userEvent(seq: number, text: string): StoredEvent {
  return { seq, ts: Date.now(), event: { type: 'user', messageId: `u-${seq}`, text } }
}

function textEvent(seq: number, messageId: string, text: string): StoredEvent {
  return { seq, ts: Date.now(), event: { type: 'text', messageId, delta: true, text } }
}

function writeSession(root: string, id: string, title: string, events: StoredEvent[]): void {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'meta.json'),
    JSON.stringify({ id, title, createdAt: Date.now() - 1000, updatedAt: Date.now() }),
  )
  writeFileSync(join(dir, 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n'))
}

function writeCreds(env: TestEnv): void {
  writeFileSync(join(env.dataDir, 'credentials.env'), 'DEEPSEEK_API_KEY=test-distill-key\n')
}

interface CloudCall {
  kind: 'distill' | 'ask'
  body: any
}

/** Fake cloud that distinguishes distillation vs RAG calls by the system prompt. */
function makeKnowledgeFetch(calls: CloudCall[], marker = '紫袋鼠42') {
  return (async (_url: string, init: { body?: string }) => {
    const body = JSON.parse(init.body || '{}')
    const system = String(body.messages?.[0]?.content || '')
    const kind: CloudCall['kind'] = system.includes('对话沉淀助手') ? 'distill' : 'ask'
    calls.push({ kind, body })
    const content =
      kind === 'distill'
        ? `# 蒸馏笔记标题\n\n## 关键结论与决定\n- 备份脚本每周日运行，保留 8 份。\n\n## 重要事实与数据\n- 独特蒸馏标记 ${marker} 只出现在自动沉淀正文。\n`
        : '云接地答案 [1]'
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: 'deepseek-flash',
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 800 },
      }),
    }
  }) as unknown as typeof fetch
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function waitJobDone(client: TestClient): Promise<any> {
  let job: any = null
  for (let i = 0; i < 60; i += 1) {
    const res = await client.request('knowledge.distillStatus', {})
    job = res.data
    if (!job.running) return job
    await sleep(150)
  }
  throw new Error('distillAll job did not finish in time')
}

test('distill pure helpers: safe stem, frontmatter round-trip, body sanitize', () => {
  const stem = safeNoteStem('a/b:c*?"<>|  标题')
  assert.ok(!/[\\/:*?"<>|]/.test(stem), 'illegal filename chars removed')
  assert.ok(stem.includes('标题'))
  assert.equal(safeNoteStem('   '), '会话沉淀')
  assert.ok(safeNoteStem('x'.repeat(100)).length <= 36)

  const md = buildDistillMarkdown({
    title: '标题 "带引号"',
    sessionId: 'sess-12345678',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    model: 'deepseek-flash',
    sourceHash: 'sourcehash',
    body: '# 标题\n\n正文内容',
    now: 1_700_000_200_000,
  })
  const fm = parseNoteFrontmatter(md)
  assert.equal(fm['zhixu-kind'], 'conversation-distill')
  assert.equal(fm['zhixu-session-id'], 'sess-12345678')
  assert.equal(fm['zhixu-source-hash'], 'sourcehash')
  assert.ok(fm['title'].includes('带引号'), 'JSON-quoted YAML scalar round-trips quotes')
  assert.match(md, /zhixu-body-hash: "[0-9a-f]{64}"/)

  const fenced = sanitizeDistillBody('```markdown\n# 笔记\n\n正文\n```')
  assert.equal(fenced.startsWith('```'), false)
  assert.match(fenced, /# 笔记/)
  const strayEdges = sanitizeDistillBody('# 笔记\n\n正文\n```')
  assert.equal(strayEdges.endsWith('```'), false, 'stray trailing fence line stripped')
  assert.equal(strayEdges, '# 笔记\n\n正文')
  const strayLeading = sanitizeDistillBody('```\n# 笔记\n\n正文')
  assert.equal(strayLeading.startsWith('```'), false, 'stray leading fence line stripped')
  const withFm = sanitizeDistillBody('---\ntitle: x\n---\n\n# 真标题\n正文')
  assert.equal(withFm.startsWith('---'), false)
  assert.ok(withFm.includes('真标题'))
})

test('knowledge.distill writes a frontmatter note, indexes it as distilled and serves a badge hit', async () => {
  const calls: CloudCall[] = []
  const env = await startGateway({}, { knowledgeFetch: makeKnowledgeFetch(calls) })
  writeCreds(env)
  writeSession(join(env.dataDir, 'sessions'), 'distill-1', '备份方案讨论', [
    userEvent(1, '备份计划是什么？放在哪个盘？'),
    textEvent(2, 'm1', '每周日中午自动运行备份脚本，压缩包放到 E 盘产物目录，保留最新 8 份，并生成 SHA256 校验。'),
  ])
  const client = await TestClient.authed(env)
  try {
    const result = await client.request('knowledge.distill', { sessionId: 'distill-1' })
    assert.equal(result.ok, true, JSON.stringify(result.error))
    assert.equal(result.data.status, 'created')
    assert.match(result.data.relPath, new RegExp(`^${DISTILL_DIR}/`))
    assert.equal(calls.filter(c => c.kind === 'distill').length, 1)

    const abs = join(env.dir, 'vault', result.data.relPath)
    assert.ok(existsSync(abs), 'note written under <configDir>/vault')
    const raw = readFileSync(abs, 'utf8')
    assert.match(raw, /zhixu-session-id: "distill-1"/)
    assert.match(raw, /紫袋鼠42/)
    assert.match(raw, /tags:\s*\n\s*- "对话沉淀"/)

    const status = await client.request('knowledge.status')
    assert.equal(status.data.distilled, 1)
    assert.ok(status.data.documents >= 1)
    assert.equal(status.data.autoDistill, false)
    assert.equal(status.data.askIncludeDistilled, false)

    const search = await client.request('knowledge.search', { query: '紫袋鼠42', limit: 5 })
    assert.equal(search.ok, true)
    const hit = search.data.hits.find((h: any) => h.distilled === true)
    assert.ok(hit, 'distilled note appears in local retrieval with the badge flag')
    assert.ok(hit.path?.startsWith(`${DISTILL_DIR}/`), 'wire hit carries vault-relative path')

    const today = await client.request('usage.today')
    const distillSource = today.data.bySource.find((item: any) => item.source === 'distill')
    assert.equal(distillSource?.calls, 1, 'distillation cloud call is recorded in the ledger')
    assert.equal(today.data.cacheReadTokens, 800, 'provider cache hit tokens are retained')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('re-distilling an unchanged session is a zero-cloud no-op; edited notes spawn a new file', async () => {
  const calls: CloudCall[] = []
  const env = await startGateway({}, { knowledgeFetch: makeKnowledgeFetch(calls) })
  writeCreds(env)
  writeSession(join(env.dataDir, 'sessions'), 'distill-edit', '备份与校验', [
    userEvent(1, '备份怎么校验完整性？'),
    textEvent(2, 'm2', '每个 zip 配一个 SHA256 sidecar，还原演练时逐文件比对哈希，还原步骤写在运维文档里。'),
  ])
  const client = await TestClient.authed(env)
  try {
    const first = await client.request('knowledge.distill', { sessionId: 'distill-edit' })
    assert.equal(first.data.status, 'created')
    const rel1 = first.data.relPath
    const abs1 = join(env.dir, 'vault', rel1)
    const distillCallsAfterFirst = calls.filter(c => c.kind === 'distill').length

    const second = await client.request('knowledge.distill', { sessionId: 'distill-edit' })
    assert.equal(second.data.status, 'unchanged')
    assert.equal(second.data.relPath, rel1)
    assert.equal(calls.filter(c => c.kind === 'distill').length, distillCallsAfterFirst, 'no cloud call on hash match')

    // User edits the body: the owned file must not be overwritten.
    appendFileSync(abs1, '\n用户手动补充：还原演练在 12 月 24 日通过。\n', 'utf8')
    const forced = await client.request('knowledge.distill', { sessionId: 'distill-edit', force: true })
    assert.equal(forced.data.status, 'created')
    assert.equal(forced.data.reason, 'user_edited')
    assert.notEqual(forced.data.relPath, rel1)
    assert.ok(existsSync(join(env.dir, 'vault', forced.data.relPath)))
    assert.ok(readFileSync(abs1, 'utf8').includes('用户手动补充'), 'user edit preserved in original file')
    const noteCount = readdirSync(join(env.dir, 'vault', DISTILL_DIR)).filter(n => n.endsWith('.md')).length
    assert.equal(noteCount, 2, 'edited original + new version coexist')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('force re-distill of an untouched note updates the same file and keeps created time', async () => {
  const calls: CloudCall[] = []
  const env = await startGateway({}, { knowledgeFetch: makeKnowledgeFetch(calls) })
  writeCreds(env)
  writeSession(join(env.dataDir, 'sessions'), 'distill-force', '缓存命中率', [
    userEvent(1, '缓存命中能省多少？'),
    textEvent(2, 'm3', '近 7 天缓存读占输入侧约 94%，费用按峰谷和缓存折扣估算，缓存命中价远低于未命中输入价。'),
  ])
  const client = await TestClient.authed(env)
  try {
    const first = await client.request('knowledge.distill', { sessionId: 'distill-force' })
    assert.equal(first.data.status, 'created')
    const rel = first.data.relPath
    const created1 = parseNoteFrontmatter(readFileSync(join(env.dir, 'vault', rel), 'utf8'))['zhixu-created']

    const second = await client.request('knowledge.distill', { sessionId: 'distill-force', force: true })
    assert.equal(second.data.status, 'updated')
    assert.equal(second.data.relPath, rel)
    const created2 = parseNoteFrontmatter(readFileSync(join(env.dir, 'vault', rel), 'utf8'))['zhixu-created']
    assert.equal(created2, created1, 'zhixu-created preserved across updates')
    const noteCount = readdirSync(join(env.dir, 'vault', DISTILL_DIR)).filter(n => n.endsWith('.md')).length
    assert.equal(noteCount, 1)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('trivial chit-chat is skipped without cloud; bad or missing session ids error', async () => {
  const calls: CloudCall[] = []
  const env = await startGateway({}, { knowledgeFetch: makeKnowledgeFetch(calls) })
  writeCreds(env)
  writeSession(join(env.dataDir, 'sessions'), 'distill-tiny', '你好', [
    userEvent(1, '你好'),
    textEvent(2, 'm4', '你好呀，有什么可以帮你？'),
  ])
  const client = await TestClient.authed(env)
  try {
    const tiny = await client.request('knowledge.distill', { sessionId: 'distill-tiny' })
    assert.equal(tiny.data.status, 'skipped_trivial')
    assert.equal(tiny.data.relPath, null)
    assert.equal(calls.length, 0, 'trivial session never reaches the cloud')
    assert.ok(!existsSync(join(env.dir, 'vault', DISTILL_DIR)), 'no distill folder/file created')

    const traversal = await client.request('knowledge.distill', { sessionId: '../escape' })
    assert.equal(traversal.ok, false)
    assert.equal(traversal.error?.code, 'bad_session_id')

    const missing = await client.request('knowledge.distill', { sessionId: 'no-such-session' })
    assert.equal(missing.ok, false)
    assert.equal(missing.error?.code, 'session_not_found')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('ask excludes distilled notes from cloud context by default and includes them after toggle', async () => {
  const calls: CloudCall[] = []
  const env = await startGateway({}, { knowledgeFetch: makeKnowledgeFetch(calls) })
  writeCreds(env)
  writeSession(join(env.dataDir, 'sessions'), 'distill-ask', '备份计划', [
    userEvent(1, '备份计划是什么？'),
    textEvent(2, 'm5', '每周日 12:30 自动备份用户数据到 E 盘，保留 8 份并做 SHA256 校验，还原步骤有文档。'),
  ])
  const client = await TestClient.authed(env)
  try {
    const distill = await client.request('knowledge.distill', { sessionId: 'distill-ask' })
    assert.equal(distill.ok, true)
    calls.length = 0 // isolate ask calls

    const ask1 = await client.request('knowledge.ask', { query: '备份计划是什么？' })
    assert.equal(ask1.ok, true, JSON.stringify(ask1.error))
    assert.equal(ask1.data.grounded, true)
    const askCtx1 = calls.filter(c => c.kind === 'ask').at(-1)?.body.messages[1].content as string
    assert.ok(askCtx1, 'cloud ask call recorded')
    assert.ok(!askCtx1.includes('紫袋鼠42'), 'distilled body absent from cloud context by default')
    assert.ok(
      !(ask1.data.sources as any[]).some(s => String(s.sessionId).startsWith('vault:')),
      'answer sources do not cite distilled notes',
    )

    const configured = await client.request('knowledge.configure', { askIncludeDistilled: true })
    assert.equal(configured.data.askIncludeDistilled, true)
    const onDisk = JSON.parse(readFileSync(join(env.dir, 'absent-config.json'), 'utf8'))
    assert.equal(onDisk.knowledgeAskIncludeDistilled, true, 'toggle persisted to config.json')

    const ask2 = await client.request('knowledge.ask', { query: '备份计划是什么？' })
    assert.equal(ask2.ok, true, JSON.stringify(ask2.error))
    const askCtx2 = calls.filter(c => c.kind === 'ask').at(-1)?.body.messages[1].content as string
    assert.ok(askCtx2.includes('紫袋鼠42'), 'distilled body included after enabling the toggle')

    const autoCfg = await client.request('knowledge.configure', { autoDistill: true })
    assert.equal(autoCfg.data.autoDistill, true)
    const status = await client.request('knowledge.status')
    assert.equal(status.data.autoDistill, true)
    assert.deepEqual(status.data.localModels, [], 'test helper injects empty local model suggestions')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('knowledge.ask excludes distilled notes at recall and reports distilled_only when only distills match', async () => {
  let cloudCalls = 0
  const env = await startGateway({}, {
    knowledgeFetch: (async () => {
      cloudCalls++
      throw new Error('cloud must not be called for distilled-only matches')
    }) as unknown as typeof fetch,
  })
  const distillDir = join(env.dir, 'vault', '对话沉淀')
  mkdirSync(distillDir, { recursive: true })
  writeFileSync(
    join(distillDir, 'only-distill.md'),
    '---\ntitle: "旧快照"\nzhixu-kind: "conversation-distill"\n---\n\n海豚雾灯编号是 7788，仅存在于自动沉淀快照。\n',
  )
  const client = await TestClient.authed(env)
  try {
    const ask = await client.request('knowledge.ask', { query: '海豚雾灯编号是多少？' })
    assert.equal(ask.ok, true, JSON.stringify(ask.error))
    assert.equal(ask.data.grounded, false)
    assert.equal(ask.data.reason, 'distilled_only')
    assert.equal(cloudCalls, 0, 'distilled-only matches never spend a cloud call')

    // Explicit search still lists the distill card so the user can open the note.
    const search = await client.request('knowledge.search', { query: '海豚雾灯编号' })
    assert.equal(search.ok, true)
    assert.ok(search.data.hits.some((hit: { distilled?: boolean }) => hit.distilled === true))
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('knowledge.distillAll batch processes substantive sessions and re-runs skip with zero new cloud calls', async () => {
  const calls: CloudCall[] = []
  const env = await startGateway({}, { knowledgeFetch: makeKnowledgeFetch(calls) })
  writeCreds(env)
  const sessions = join(env.dataDir, 'sessions')
  writeSession(sessions, 'batch-a', '备份', [
    userEvent(1, '备份保留几份？'),
    textEvent(2, 'ba', '保留最新 8 份时间戳 zip，附带 SHA256 sidecar 与 manifest。'),
  ])
  writeSession(sessions, 'batch-b', '缓存', [
    userEvent(1, '缓存命中率多少？'),
    textEvent(2, 'bb', '近 7 天缓存读约占输入侧 94%，显著降低费用。'),
  ])
  writeSession(sessions, 'batch-tiny', '招呼', [userEvent(1, '嗨'), textEvent(2, 'bt', '你好')])
  const client = await TestClient.authed(env)
  try {
    const started = await client.request('knowledge.distillAll', {})
    assert.equal(started.ok, true)
    assert.equal(started.data.started, true)
    assert.equal(started.data.total, 3)

    const job = await waitJobDone(client)
    assert.equal(job.running, false)
    assert.equal(job.created, 2)
    assert.ok(job.skipped >= 1, 'trivial session counted as skipped')
    assert.equal(job.failed, 0, JSON.stringify(job.outcomes.filter((o: any) => o.status === 'failed')))
    const files = readdirSync(join(env.dir, 'vault', DISTILL_DIR)).filter(n => n.endsWith('.md'))
    assert.equal(files.length, 2)
    const cloudAfterFirst = calls.filter(c => c.kind === 'distill').length
    assert.equal(cloudAfterFirst, 2)

    // Re-run: unchanged notes and trivial session all skip — no new cloud calls.
    const again = await client.request('knowledge.distillAll', {})
    assert.equal(again.data.started, true)
    const job2 = await waitJobDone(client)
    assert.equal(job2.created, 0)
    assert.equal(job2.updated, 0)
    assert.equal(job2.failed, 0)
    assert.equal(calls.filter(c => c.kind === 'distill').length, cloudAfterFirst)

    // Concurrent start while idle just starts a fresh (fully skipping) job.
    const status = await client.request('knowledge.distillStatus', {})
    assert.equal(status.data.running, false)
    assert.equal(status.data.autoDistill, false)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('distill retries an occasional empty completion and then succeeds', async () => {
  let requests = 0
  const fetchImpl = (async () => {
    requests += 1
    if (requests === 1) {
      // Real-machine flake: HTTP 200 with empty content (reasoning-only completion).
      return {
        ok: true,
        status: 200,
        json: async () => ({ model: 'deepseek-flash', choices: [{ message: { content: '' } }] }),
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: 'deepseek-flash',
        choices: [{ message: { content: '# 重试成功的沉淀\n\n## 关键结论\n- 第二次请求返回了足够长的实质正文。' } }],
      }),
    }
  }) as unknown as typeof fetch
  const env = await startGateway({}, { knowledgeFetch: fetchImpl })
  writeCreds(env)
  writeSession(join(env.dataDir, 'sessions'), 'distill-retry-ok', '偶发空响应', [
    userEvent(1, '批量沉淀时云端偶尔返回空内容怎么办？'),
    textEvent(2, 'm-r1', '网关对空 content 与 429/5xx 做有限次退避重试，相同请求还能命中前缀缓存。'),
  ])
  const client = await TestClient.authed(env)
  try {
    const result = await client.request('knowledge.distill', { sessionId: 'distill-retry-ok' })
    assert.equal(result.ok, true, JSON.stringify(result.error))
    assert.equal(result.data.status, 'created')
    assert.equal(requests, 2, 'exactly one retry after the empty first response')
    assert.ok(existsSync(join(env.dir, 'vault', result.data.relPath)))
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('distill returns distill_failed after retries stay empty', async () => {
  let requests = 0
  const fetchImpl = (async () => {
    requests += 1
    return {
      ok: true,
      status: 200,
      json: async () => ({ model: 'deepseek-flash', choices: [{ message: { content: '   ' } }] }),
    }
  }) as unknown as typeof fetch
  const env = await startGateway({}, { knowledgeFetch: fetchImpl })
  writeCreds(env)
  writeSession(join(env.dataDir, 'sessions'), 'distill-retry-fail', '持续空响应', [
    userEvent(1, '如果云端连续返回空？'),
    textEvent(2, 'm-r2', '重试耗尽后返回 distill_failed，批量任务把该会话计入 failed 且不写空文件。'),
  ])
  const client = await TestClient.authed(env)
  try {
    const result = await client.request('knowledge.distill', { sessionId: 'distill-retry-fail' })
    assert.equal(result.ok, false)
    assert.equal(result.error?.code, 'distill_failed')
    assert.equal(requests, 3, 'initial + two retries')
    assert.ok(!existsSync(join(env.dir, 'vault', DISTILL_DIR)), 'no note folder created on total failure')
  } finally {
    client.close()
    await env.cleanup()
  }
})

/** Temporarily remove every DeepSeek key variable so local mode can prove it needs none. */
function stripDeepSeekEnv(): Map<string, string | undefined> {
  const saved = new Map<string, string | undefined>()
  for (const name of Object.keys(process.env)) {
    if (name === 'DEEPSEEK_API_KEY' || name.startsWith('DEEPSEEK_API_KEY_')) {
      saved.set(name, process.env[name])
      delete process.env[name]
    }
  }
  return saved
}

function restoreEnv(saved: Map<string, string | undefined>): void {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

test('local Ollama generator serves distill + ask without a cloud key and persists settings', async () => {
  const savedEnv = stripDeepSeekEnv()
  const calls: Array<{ url: string; auth: string; body: any }> = []
  const fetchImpl = (async (url: string, init: { body?: string; headers?: Record<string, string> }) => {
    const body = JSON.parse(init.body || '{}')
    calls.push({ url: String(url), auth: String(init.headers?.authorization || ''), body })
    const system = String(body.messages?.[0]?.content || '')
    const content = system.includes('对话沉淀助手')
      ? '# 本机模型笔记\n\n## 关键结论与决定\n- 本机生成标记蓝考拉77，全程不碰云端。\n'
      : '本机接地答案 [1]'
    return {
      ok: true,
      status: 200,
      json: async () => ({ model: body.model, choices: [{ message: { content } }] }),
    }
  }) as unknown as typeof fetch

  const env = await startGateway({}, { knowledgeFetch: fetchImpl })
  // Deliberately no credentials.env and no ambient key: local mode must still work.
  const client = await TestClient.authed(env)
  try {
    const cfg = await client.request('knowledge.configure', { localGeneration: true, localModel: 'qwen3:4b' })
    assert.equal(cfg.ok, true, JSON.stringify(cfg.error))
    assert.equal(cfg.data.generator, 'local')
    assert.equal(cfg.data.localGeneration, true)
    assert.equal(cfg.data.localModel, 'qwen3:4b')
    const onDisk = JSON.parse(readFileSync(join(env.dir, 'absent-config.json'), 'utf8'))
    assert.equal(onDisk.knowledgeLocalGeneration, true, 'local toggle persisted')
    assert.equal(onDisk.knowledgeLocalModel, 'qwen3:4b', 'local model persisted')

    writeSession(join(env.dataDir, 'sessions'), 'local-gen', '本地模型试点', [
      userEvent(1, '备份多久跑一次？'),
      textEvent(2, 'm1', '每周日 12:30 运行周备份，保留最新 8 份压缩包。'),
    ])
    const distill = await client.request('knowledge.distill', { sessionId: 'local-gen' })
    assert.equal(distill.ok, true, JSON.stringify(distill.error))
    assert.equal(distill.data.model, 'qwen3:4b', 'note records the local model tag')

    const distillCall = calls.find(c => String(c.body.messages?.[0]?.content || '').includes('对话沉淀助手'))
    assert.ok(distillCall, 'local distill HTTP call recorded')
    assert.match(distillCall.url, /\/v1\/chat\/completions$/)
    assert.equal(distillCall.auth, 'Bearer ollama-local')
    assert.equal(distillCall.body.model, 'qwen3:4b')
    assert.equal(distillCall.body.think, false, 'Qwen3 thinking disabled for local distill')

    const status = await client.request('knowledge.status')
    assert.equal(status.data.generator, 'local')
    assert.equal(status.data.model, 'qwen3:4b')
    const jobStatus = await client.request('knowledge.distillStatus', {})
    assert.equal(jobStatus.data.generator, 'local')
    assert.equal(jobStatus.data.localModel, 'qwen3:4b')

    const ask = await client.request('knowledge.ask', { query: '备份多久跑一次？' })
    assert.equal(ask.ok, true, JSON.stringify(ask.error))
    assert.equal(ask.data.grounded, true)
    assert.equal(ask.data.model, 'qwen3:4b')
    const askCall = calls.find(c => !String(c.body.messages?.[0]?.content || '').includes('对话沉淀助手'))
    assert.ok(askCall, 'local ask HTTP call recorded')
    assert.match(askCall.url, /\/v1\/chat\/completions$/)
    assert.equal(askCall.body.think, false, 'Qwen3 thinking disabled for local ask')

    const badModel = await client.request('knowledge.configure', { localModel: 'bad model!!' })
    assert.equal(badModel.ok, false)
    assert.equal(badModel.error?.code, 'bad_config')

    const turnOff = await client.request('knowledge.configure', { localGeneration: false })
    assert.equal(turnOff.ok, true)
    assert.equal(turnOff.data.generator, 'cloud')
  } finally {
    client.close()
    await env.cleanup()
    restoreEnv(savedEnv)
  }
})

test('knowledge.distillAll refuses without a DeepSeek key', async () => {
  // The ambient shell may carry a real DEEPSEEK_API_KEY; strip all key vars for
  // this process during the request and restore them afterwards.
  const saved = new Map<string, string | undefined>()
  for (const name of Object.keys(process.env)) {
    if (name === 'DEEPSEEK_API_KEY' || name.startsWith('DEEPSEEK_API_KEY_')) {
      saved.set(name, process.env[name])
      delete process.env[name]
    }
  }
  const env = await startGateway({}, { knowledgeFetch: makeKnowledgeFetch([]) })
  // No credentials.env seeded for this temp data dir.
  const client = await TestClient.authed(env)
  try {
    const res = await client.request('knowledge.distillAll', {})
    assert.equal(res.ok, false)
    assert.equal(res.error?.code, 'knowledge_no_key')
  } finally {
    client.close()
    await env.cleanup()
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})
