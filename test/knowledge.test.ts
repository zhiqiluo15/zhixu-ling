import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  KnowledgeIndex,
  KnowledgeFileError,
  answerKnowledge,
  assessGrounding,
  documentSourceId,
  extractGroundingTerms,
  extractQueryFeatures,
  hasStrongSemanticGrounding,
  knowledgeBoundaryGuidance,
  parseMarkdownNote,
  semanticFusionPolicy,
  type KnowledgeHit,
} from '../src/knowledge.ts'
import type { EmbeddingProvider } from '../src/embeddings.ts'
import { buildObsidianOpenUri, obsidianAvailableForVault } from '../src/external-open.ts'
import type { StoredEvent } from '../src/protocol.ts'
import { TestClient, startGateway } from './helpers.ts'

function writeSession(root: string, id: string, title: string, events: StoredEvent[]): string {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ id, title, updatedAt: Date.now() }))
  writeFileSync(join(dir, 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n'))
  return dir
}

function userEvent(seq: number, text: string, ts = Date.now()): StoredEvent {
  return { seq, ts, event: { type: 'user', messageId: `user-msg-${seq}`, text } }
}

function textEvent(seq: number, messageId: string, text: string, ts = Date.now()): StoredEvent {
  return { seq, ts, event: { type: 'text', messageId, delta: true, text } }
}

function toolEvent(seq: number, toolCallId: string, name: string, input: unknown, status = 'completed'): StoredEvent {
  return { seq, ts: Date.now(), event: { type: 'tool_call', toolCallId, name, kind: 'execute', status, input } }
}

function toolOutputEvent(seq: number, toolCallId: string, output: string): StoredEvent {
  return { seq, ts: Date.now(), event: { type: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'text', text: output }] } }
}

function fixtureSessions(root: string): void {
  writeSession(root, 'sess-export', '导出按钮修复', [
    userEvent(1, '导出按钮点了没反应，下载的 Markdown 去哪了？'),
    textEvent(2, 'm-e1', '这个桌面壳的 WebView2 会静默丢弃 blob 和 attachment 下载。修复方案是新增 session.exportSave，网关直接把 Markdown 写到 <安装根>\\user\\exports 目录，再用 explorer /select 弹出资源管理器定位文件。实测 442KB 的大会话也能落盘。'),
  ])
  writeSession(root, 'sess-backup', '每周备份地基', [
    userEvent(1, '备份多久跑一次？压缩包放在哪个盘？'),
    textEvent(2, 'm-b1', '计划任务 ZhixuLing-UserBackup-Weekly 每周日 12:30 运行 backup-user-data.ps1，把用户数据打包到 E 盘 ai产物 目录，保留最新 8 份 zip，并做 SHA256 校验。'),
    toolEvent(3, 'tc-b1', 'RunCommand', { command: 'powershell -NoProfile -File <仓库根>\\scripts\\backup-user-data.ps1 -UserRoot <安装根>\\user -BackupDir <交付目录>\\zhixu-ling-backups' }),
    toolOutputEvent(4, 'tc-b1', 'BACKUP_OK entries=218 zipMB=8.19 skipped=0'),
  ])
  writeSession(root, 'sess-cost', '费用账本解读', [
    userEvent(1, '缓存命中到底能省多少钱？'),
    textEvent(2, 'm-c1', '今日账本 657 个步骤、4447 万 tokens、花费 5.01 元，缓存命中率 95.4%，全部走 deepseek-flash 档，Pro 零调用，高峰时段费用仅占 7%。'),
  ])
}

test('extractQueryFeatures splits Chinese terms into trigrams for FTS and bigrams for LIKE', () => {
  const two = extractQueryFeatures('备份')
  assert.ok(two.likeTerms.includes('备份'), '2-char CJK goes to LIKE')
  assert.equal(two.ftsTerms.length, 0)

  const long = extractQueryFeatures('导出的 Markdown 跑哪去了')
  assert.ok(long.ftsTerms.some(t => t.length === 3 && '导出的'.includes(t[0])), 'long CJK yields trigrams')
  assert.ok(long.likeTerms.includes('导出'), 'long CJK yields bigram LIKE terms')
  assert.ok(long.ftsTerms.includes('Markdown'), 'long latin word is an FTS phrase')

  const shortLatin = extractQueryFeatures('4b')
  assert.ok(shortLatin.likeTerms.includes('4b'))

  assert.deepEqual(extractQueryFeatures('   ').ftsTerms, [])
  assert.deepEqual(extractQueryFeatures('   ').likeTerms, [])
})

test('KnowledgeIndex indexes Chinese sessions and hybrid search keeps 2-char terms working', () => {
  const root = mkdtempSync(join(tmpdir(), 'zhixu-kb-'))
  const sessionsRoot = join(root, 'sessions')
  mkdirSync(sessionsRoot, { recursive: true })
  const dbPath = join(root, 'knowledge', 'knowledge.db')
  try {
    fixtureSessions(sessionsRoot)
    const index = new KnowledgeIndex(dbPath, sessionsRoot)
    try {
      const stats = index.reindexAll()
      assert.equal(stats.sessions, 3)
      assert.ok(stats.chunks >= 6, `expected multiple chunks, got ${stats.chunks}`)
      assert.ok(existsSync(dbPath), 'sqlite db file created under knowledge/')

      // 2-char Chinese term: trigram MATCH cannot do it, LIKE fallback must.
      const backup = index.search('备份', 5)
      assert.ok(backup.length >= 1, '2-char query returns hits')
      assert.equal(backup[0].sessionId, 'sess-backup')

      // Natural-language long query ranks the export session first.
      const where = index.search('之前导出的 Markdown 文件跑哪去了', 5)
      assert.ok(where.length >= 1)
      assert.equal(where[0].sessionId, 'sess-export', `top hit should be export session: ${where[0].title}`)
      assert.ok(where[0].snippet.length > 0)

      // Tool chunk is searchable by script name / command path.
      const script = index.search('backup-user-data.ps1', 5)
      assert.ok(script.some(h => h.sessionId === 'sess-backup' && h.kind === 'tool'), 'tool chunk indexed')

      // Another 2-char term routes to the cost session.
      const cache = index.search('缓存', 5)
      assert.equal(cache[0]?.sessionId, 'sess-cost')

      // Empty / punctuation-only queries are rejected at search level.
      assert.deepEqual(index.search('', 5), [])
    } finally {
      index.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('KnowledgeIndex incremental reindex picks up changes, deletions and stays idempotent', () => {
  const root = mkdtempSync(join(tmpdir(), 'zhixu-kb-inc-'))
  const sessionsRoot = join(root, 'sessions')
  mkdirSync(sessionsRoot, { recursive: true })
  const dbPath = join(root, 'knowledge.db')
  try {
    fixtureSessions(sessionsRoot)
    const index = new KnowledgeIndex(dbPath, sessionsRoot)
    try {
      const first = index.reindexAll()
      assert.equal(first.sessions, 3)
      const chunksBefore = first.chunks

      // Append a unique marker turn to the export session and bump mtime into the future.
      const exportEvents = join(sessionsRoot, 'sess-export', 'events.jsonl')
      const events = [
        ...readEvents(exportEvents),
        userEvent(3, '蓝莓增量标记：导出目录改成了 Z 盘归档'),
      ]
      writeFileSync(exportEvents, events.map(e => JSON.stringify(e)).join('\n'))
      const future = new Date(Date.now() + 120_000)
      utimesSync(exportEvents, future, future)

      const second = index.reindexAll()
      assert.equal(second.sessions, 3, 'unchanged session count')
      const found = index.search('蓝莓增量标记', 5)
      assert.ok(found.some(h => h.sessionId === 'sess-export'), 'new content indexed incrementally')

      // Force rebuild must not duplicate FTS/chunk rows.
      const forced = index.reindexAll({ force: true })
      assert.equal(forced.chunks, chunksBefore + 1, 'one extra user chunk, no duplication')
      assert.equal(index.search('蓝莓增量标记', 5).filter(h => h.sessionId === 'sess-export').length, 1)

      // Delete the cost session directory; next incremental pass removes its rows.
      rmSync(join(sessionsRoot, 'sess-cost'), { recursive: true, force: true })
      const afterDelete = index.reindexAll()
      assert.equal(afterDelete.sessions, 2)
      assert.equal(index.search('缓存命中率', 8).some(h => h.sessionId === 'sess-cost'), false)
    } finally {
      index.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function readEvents(path: string): StoredEvent[] {
  return readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as StoredEvent)
}

test('precise short dialogue outranks keyword-stuffed verbose chunks (length/IDF ranking regression)', () => {
  const root = mkdtempSync(join(tmpdir(), 'zhixu-kb-rank-'))
  const sessionsRoot = join(root, 'sessions')
  mkdirSync(sessionsRoot, { recursive: true })
  const dbPath = join(root, 'knowledge.db')
  try {
    // A verbose code-review session whose long chunks mention every query term
    // scattered across filler text — naive additive scoring lets it dominate.
    const filler = '这是一段关于架构演进与工程实现细节的冗长分析，包含大量与问题无关的背景叙述。'.repeat(24)
    const noisyText = `关于备份方案，我们讨论过压缩策略、压缩包格式、归档目录规划，以及应该放在哪个磁盘、哪个目录、在哪个时间窗口执行的问题。${filler}备份 压缩 目录 哪个 备份`
    writeSession(sessionsRoot, 'noisy-review', '代码库冗长评审', [
      userEvent(1, '分析一下整个系统'),
      textEvent(2, 'm-n', noisyText),
    ])
    // The actually relevant, dense short answer.
    writeSession(sessionsRoot, 'precise-backup', '备份操作记录', [
      userEvent(1, '备份文件放在哪个目录'),
      textEvent(2, 'm-p', '备份压缩包在 E 盘的 ai产物/zhixu-ling-backups 目录，每周日 12:30 自动备份，保留 8 份。'),
    ])

    const index = new KnowledgeIndex(dbPath, sessionsRoot)
    try {
      index.reindexAll({ force: true })
      const hits = index.search('备份压缩包在哪个目录', 5)
      assert.ok(hits.length >= 1)
      assert.equal(hits[0].sessionId, 'precise-backup', `dense short chunk must win; got ${hits[0].sessionId} score=${hits[0].score}`)
      assert.ok(hits[0].snippet.includes('zhixu-ling-backups') || hits[0].text.includes('zhixu-ling-backups'))
    } finally {
      index.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('grounding gate rejects pure scaffolding / absent terms and accepts dense topical queries', () => {
  // Pure greeting / functional scaffolding yields no content terms.
  assert.deepEqual(extractGroundingTerms('你好，你是谁？'), [])
  const scaffolding = assessGrounding('我们今天都做了什么呀', [])
  assert.equal(scaffolding.grounded, false)
  assert.equal(scaffolding.reason, 'no_content_terms')

  // Dense topical question against chunks containing the answer terms -> grounded.
  const denseHits: KnowledgeHit[] = [{
    id: 1, sessionId: 's', title: '审批', ts: Date.now(), kind: 'assistant', chunkIndex: 0,
    text: '审批弹窗的先答者胜语义缺口：所有已认证客户端都会收到弹窗，谁先回答谁生效，需要广播已被另一端处理。',
    score: 10, snippet: '',
  }]
  const good = assessGrounding('审批弹窗先答者胜的语义缺口是什么', denseHits)
  assert.equal(good.grounded, true, JSON.stringify(good))

  // Out-of-scope question whose content terms are absent from the chunks -> low_relevance.
  const weakHits: KnowledgeHit[] = [{
    id: 2, sessionId: 's2', title: '闲聊', ts: Date.now(), kind: 'user', chunkIndex: 0,
    text: '今天天气不错，我们聊聊日常话题。', score: 1, snippet: '',
  }]
  const weak = assessGrounding('备份脚本和 Ollama 模型部署在哪里', weakHits)
  assert.equal(weak.grounded, false)
  assert.equal(weak.reason, 'low_relevance')
  assert.ok(knowledgeBoundaryGuidance('备份脚本', 'low_relevance').includes('历史会话'))
  assert.ok(knowledgeBoundaryGuidance('你好', 'no_content_terms').includes('历史对话'))
})

test('hasStrongSemanticGrounding accepts a confident cosine only within the uniform 6-card gate window', () => {
  const mkHit = (id: number, semanticScore?: number): KnowledgeHit => ({
    id, sessionId: `s${id}`, title: 't', ts: 1, kind: 'document', chunkIndex: 0, text: 'x', score: 0.03, snippet: '',
    ...(semanticScore === undefined ? {} : { semanticScore }),
  })
  assert.equal(hasStrongSemanticGrounding([mkHit(1, 0.495)]), true)
  assert.equal(hasStrongSemanticGrounding([mkHit(1, 0.35)]), true, 'the calibrated confidence line is inclusive')
  assert.equal(hasStrongSemanticGrounding([mkHit(1, 0.3406)]), false, 'generic background stays below the line')
  assert.equal(hasStrongSemanticGrounding([mkHit(1), mkHit(2, 0.5)]), true, 'any top-N card may carry semantic grounding')
  assert.equal(hasStrongSemanticGrounding([mkHit(1, 0.1), mkHit(2, 0.2), mkHit(3, 0.34)]), false)
  const strongFourth = [mkHit(1, 0.1), mkHit(2, 0.2), mkHit(3, 0.3), mkHit(4, 0.9)]
  assert.equal(hasStrongSemanticGrounding(strongFourth), true, 'the gate window matches keyword coverage (top 6)')
  const strongSeventh = [...Array.from({ length: 6 }, (_, i) => mkHit(i + 1, 0.1)), mkHit(7, 0.9)]
  assert.equal(hasStrongSemanticGrounding(strongSeventh), false, 'only the top 6 cards count')
  assert.equal(hasStrongSemanticGrounding(strongFourth, 0.95), false, 'custom threshold is honored')
  assert.equal(hasStrongSemanticGrounding([mkHit(1, Number.NaN)]), false)
  assert.equal(hasStrongSemanticGrounding([]), false)
})

test('answerKnowledge builds a grounded DeepSeek request and surfaces upstream errors', async () => {
  const hits: KnowledgeHit[] = [{
    id: 1,
    sessionId: 'sess-backup',
    title: '每周备份地基',
    ts: Date.now(),
    kind: 'assistant',
    chunkIndex: 0,
    text: '计划任务每周日 12:30 备份到 E 盘，保留 8 份。',
    score: 9,
    snippet: '每周日 12:30 备份到 E 盘',
  }]
  let capturedUrl = ''
  let capturedInit: any = null
  const fakeFetch = (async (url: string, init: any) => {
    capturedUrl = url
    capturedInit = init
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: 'deepseek-flash',
        choices: [{ message: { content: '每周日 12:30 [1]' } }],
        usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 800 },
      }),
    }
  }) as unknown as typeof fetch

  const answer = await answerKnowledge({
    query: '备份多久一次？',
    hits,
    apiKey: 'test-key',
    baseUrl: 'https://api.deepseek.com/',
    fetchImpl: fakeFetch,
  })
  assert.equal(answer.answer, '每周日 12:30 [1]')
  assert.equal(answer.model, 'deepseek-flash')
  assert.equal(answer.sources.length, 1)
  assert.deepEqual(answer.usage, {
    model: 'deepseek-flash',
    inputTokens: 200,
    outputTokens: 50,
    cacheReadTokens: 800,
    cacheWriteTokens: 0,
  })
  assert.ok(capturedUrl.endsWith('/chat/completions'))
  assert.equal(capturedInit.method, 'POST')
  assert.equal(capturedInit.headers.authorization, 'Bearer test-key')
  const body = JSON.parse(capturedInit.body)
  assert.equal(body.model, 'deepseek-flash')
  assert.equal(body.stream, false)
  assert.ok(body.messages[1].content.includes('备份多久一次？'))
  assert.ok(body.messages[1].content.includes('每周备份地基'))

  const badFetch = (async () => ({
    ok: false,
    status: 401,
    text: async () => 'Authentication Fails',
  })) as unknown as typeof fetch
  await assert.rejects(
    answerKnowledge({ query: 'q', hits, apiKey: 'bad', baseUrl: 'https://api.deepseek.com', fetchImpl: badFetch }),
    /HTTP 401/,
  )
})

test('knowledge WS methods reindex/search/ask end-to-end with an injected cloud fetch', async () => {
  const env = await startGateway({}, {
    knowledgeFetch: (async (url: string, init: any) => ({
      ok: true,
      status: 200,
      json: async () => ({
        model: 'deepseek-flash',
        choices: [{ message: { content: 'WS 接地答案 [1]' } }],
        usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 800 },
      }),
    })) as unknown as typeof fetch,
  })
  try {
    // The gateway reads credentials.env per ask; seed a fake key after startup.
    writeFileSync(join(env.dataDir, 'credentials.env'), 'DEEPSEEK_API_KEY=test-knowledge-key\n')
    writeSession(join(env.dataDir, 'sessions'), 'ws-sess-1', 'WS 备份会话', [
      userEvent(1, '备份计划是什么'),
      textEvent(2, 'm1', '每周日中午自动备份用户数据到 E 盘并保留 8 份。'),
    ])

    const client = await TestClient.authed(env)
    try {
      const status = await client.request('knowledge.status')
      assert.equal(status.ok, true)
      assert.equal(status.data.available, true)
      assert.equal(status.data.model, 'deepseek-flash')

      const reindex = await client.request('knowledge.reindex', { force: true })
      assert.equal(reindex.ok, true)
      assert.equal(reindex.data.sessions, 1)
      assert.ok(reindex.data.chunks >= 2)

      const search = await client.request('knowledge.search', { query: '备份', limit: 5 })
      assert.equal(search.ok, true)
      assert.equal(search.data.total >= 1, true)
      assert.equal(search.data.hits[0].sessionId, 'ws-sess-1')
      assert.equal(typeof search.data.hits[0].text, 'undefined', 'wire hit must not carry full chunk text')

      const ask = await client.request('knowledge.ask', { query: '备份计划是什么？' })
      assert.equal(ask.ok, true, JSON.stringify(ask.error))
      assert.equal(ask.data.answer, 'WS 接地答案 [1]')
      assert.equal(ask.data.grounded, true)
      assert.ok(ask.data.sources.length >= 1)
      const today = await client.request('usage.today')
      assert.equal(today.data.bySource.find((item: any) => item.source === 'ask')?.calls, 1, 'knowledge ask cloud call is recorded')

      const badAsk = await client.request('knowledge.ask', { query: 'a' })
      assert.equal(badAsk.ok, false)
      assert.equal(badAsk.error?.code, 'bad_query')

      const badSearch = await client.request('knowledge.search', { query: '' })
      assert.equal(badSearch.ok, false)
      assert.equal(badSearch.error?.code, 'bad_query')
    } finally {
      client.close()
    }
  } finally {
    await env.cleanup()
  }
})

test('knowledge status/search incrementally discover sessions and notes added after the initial index', async () => {
  const env = await startGateway({})
  try {
    const sessionsRoot = join(env.dataDir, 'sessions')
    const vaultDir = join(env.dir, 'vault')
    mkdirSync(join(vaultDir, '项目'), { recursive: true })

    // Establish an existing index first, exactly like a long-running installed gateway.
    writeSession(sessionsRoot, 'base-sess', '初始会话', [
      userEvent(1, '初始基座河马1001：备份窗口每周日运行。'),
    ])
    const client = await TestClient.authed(env)
    try {
      const baseline = await client.request('knowledge.reindex', { force: true })
      assert.equal(baseline.ok, true)
      assert.equal(baseline.data.sessions, 1)
      assert.equal(baseline.data.documents, 0)

      // New session + curated note arrive while the gateway keeps running; no manual reindex.
      writeSession(sessionsRoot, 'late-sess', '迟到会话', [
        userEvent(1, '雪貂星云独特编号7391：知识库应当在搜索时自动增量刷新。'),
      ])
      writeFileSync(
        join(vaultDir, '项目', '增量卡片.md'),
        '# 增量卡片\n\n铜铃铛独特暗号9527：打开知识库或直接搜索时就能发现新笔记。\n',
      )

      const status = await client.request('knowledge.status')
      assert.equal(status.ok, true, JSON.stringify(status.error))
      assert.equal(status.data.sessions, 2, 'status incrementally indexes a new session')
      assert.equal(status.data.documents, 1, 'status incrementally indexes a new vault note')

      const sessionSearch = await client.request('knowledge.search', { query: '雪貂星云独特编号7391', limit: 5 })
      assert.equal(sessionSearch.ok, true, JSON.stringify(sessionSearch.error))
      assert.ok(
        sessionSearch.data.hits.some((h: { sessionId: string }) => h.sessionId === 'late-sess'),
        'new session is searchable without a manual force reindex',
      )

      const noteSearch = await client.request('knowledge.search', { query: '铜铃铛独特暗号9527', limit: 5 })
      assert.equal(noteSearch.ok, true, JSON.stringify(noteSearch.error))
      assert.ok(
        noteSearch.data.hits.some(
          (h: { sessionId: string; path?: string }) =>
            h.sessionId === 'vault:项目/增量卡片.md' && h.path === '项目/增量卡片.md',
        ),
        'new vault note is searchable without a manual force reindex',
      )

      // A source created after the last status call must still be picked up by search itself.
      writeSession(sessionsRoot, 'late-sess-2', '更晚会话', [
        userEvent(1, '海象灯塔全新暗号2026：搜索路径也要做增量扫描。'),
      ])
      const directSearch = await client.request('knowledge.search', { query: '海象灯塔全新暗号2026', limit: 5 })
      assert.equal(directSearch.ok, true, JSON.stringify(directSearch.error))
      assert.ok(
        directSearch.data.hits.some((h: { sessionId: string }) => h.sessionId === 'late-sess-2'),
        'search refreshes the index before querying even without a preceding status call',
      )
    } finally {
      client.close()
    }
  } finally {
    await env.cleanup()
  }
})

test('knowledge.ask grounding gate never calls the cloud for scaffolding questions', async () => {
  const env = await startGateway({}, {
    // If the gate is wrong and reaches the cloud path, fail loudly instead of networking.
    knowledgeFetch: (async () => { throw new Error('cloud must not be called for an ungrounded query') }) as unknown as typeof fetch,
  })
  try {
    writeSession(join(env.dataDir, 'sessions'), 'gate-sess', '日常闲聊', [
      userEvent(1, '你好呀'),
      textEvent(2, 'm-gate', '今天随便聊了些日常内容。'),
    ])
    const client = await TestClient.authed(env)
    try {
      const reindex = await client.request('knowledge.reindex', { force: true })
      assert.equal(reindex.ok, true)
      assert.ok(reindex.data.chunks >= 1)

      const ask = await client.request('knowledge.ask', { query: '我们今天都做了什么呀' })
      assert.equal(ask.ok, true, JSON.stringify(ask.error))
      assert.equal(ask.data.grounded, false)
      assert.equal(ask.data.reason, 'no_content_terms')
      assert.equal(ask.data.sources.length, 0)
      assert.equal(ask.data.model, null)
      assert.ok(String(ask.data.answer).includes('历史对话'), 'boundary guidance stays in the product voice')
    } finally {
      client.close()
    }
  } finally {
    await env.cleanup()
  }
})

/**
 * 确定性向量提供方：用 4 个手写“语义概念维”把近义表达映射到同一维，
 * 使「关键词零重合但语义相近」的召回可被稳定验证。绝不访问网络。
 */
class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly model: string
  readonly dims = 8
  embedCalls = 0
  failAll = false

  constructor(model = 'fake-test-embed') {
    this.model = model
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    this.embedCalls += texts.length
    if (this.failAll) throw new Error('fake embedding service down')
    return texts.map(text => this.vectorFor(text))
  }

  private vectorFor(text: string): number[] {
    const v = new Array<number>(this.dims).fill(0)
    // 归档/备份/留存 同一“数据保全”概念；定期/每周/周日 同一“周期”概念。
    if (/归档|备份|留存|保留/.test(text)) v[0] = 1
    if (/定期|每周|周日|周期/.test(text)) v[1] = 1
    if (/审批|弹窗/.test(text)) v[2] = 1
    if (/价格|费用|账本/.test(text)) v[3] = 1
    return v
  }
}

test('parseMarkdownNote strips BOM/frontmatter and normalizes Obsidian wiki/embed syntax', () => {
  const raw = '\uFEFF---\ntitle: "我的 标题"\n---\n# 不应采用的 H1\n正文 [[页面A|显示别名]] 与 [[页面B]] 和 ![[图.png]] 以及 ![图片](a.png)。\n'
  const parsed = parseMarkdownNote(raw, '回退名')
  assert.equal(parsed.title, '我的 标题')
  assert.ok(parsed.text.includes('显示别名'), 'wiki alias kept')
  assert.ok(parsed.text.includes('页面B'), 'wiki target kept')
  assert.ok(parsed.text.includes('图.png'), 'embed target readable')
  assert.ok(parsed.text.includes('图片'), 'markdown image alt kept')
  assert.ok(!parsed.text.includes('[['), 'wiki brackets removed')
  assert.ok(!parsed.text.includes('!['), 'image/embed wrappers removed')

  assert.equal(parseMarkdownNote('# 首个标题\n内容', 'fb').title, '首个标题')
  assert.equal(parseMarkdownNote('---\ntags: [x]\n---\n正文无标题', '文件名').title, '文件名')
})

test('vault Markdown notes are indexed as document sources; dot dirs/files and non-md are skipped', () => {
  const root = mkdtempSync(join(tmpdir(), 'zhixu-kb-vault-'))
  const vault = join(root, 'vault')
  try {
    mkdirSync(join(vault, '对话沉淀'), { recursive: true })
    writeFileSync(join(vault, '对话沉淀', '备份策略.md'), '# 每周备份策略\n\n每周日备份用户数据到 E 盘。紫袋鼠标记词。\n')
    writeFileSync(join(vault, 'frontmatter-note.markdown'), '---\ntitle: 元数据自定义标题\n---\n\n正文里有蓝袋熊独特内容。\n')
    mkdirSync(join(vault, '.obsidian'), { recursive: true })
    writeFileSync(join(vault, '.obsidian', 'app.md'), '不应被索引的配置目录内容')
    writeFileSync(join(vault, '.secret.md'), '点文件应跳过')
    writeFileSync(join(vault, '附件.txt'), '非 markdown 附件应跳过')

    const index = new KnowledgeIndex(join(root, 'kb.db'), join(root, 'no-sessions'), { vaultRoot: vault })
    try {
      const stats = index.reindexAll({ force: true })
      assert.equal(stats.documents, 2)
      assert.equal(stats.sessions, 0)
      assert.equal(stats.vaultDir, vault)

      const byMarker = index.search('紫袋鼠标记词', 5)
      assert.equal(byMarker.length, 1)
      assert.equal(byMarker[0].kind, 'document')
      assert.equal(byMarker[0].sessionId, documentSourceId('对话沉淀/备份策略.md'))
      assert.equal(byMarker[0].title, '每周备份策略')

      const byFrontmatter = index.search('蓝袋熊独特内容', 5)
      assert.equal(byFrontmatter[0]?.title, '元数据自定义标题')
      assert.equal(byFrontmatter[0]?.kind, 'document')

      assert.deepEqual(index.search('不应被索引的配置目录', 5), [], 'dot directory excluded')
      assert.deepEqual(index.search('点文件应跳过', 5), [], 'dot file excluded')
    } finally {
      index.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('vault document incremental update and deletion cascade to chunks and embeddings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'zhixu-kb-vault-inc-'))
  const vault = join(root, 'vault')
  mkdirSync(vault, { recursive: true })
  const notePath = join(vault, '滚动笔记.md')
  writeFileSync(notePath, '# 滚动笔记\n\n初代内容：绿考拉旧标记。\n')
  const fake = new FakeEmbeddingProvider()
  const index = new KnowledgeIndex(join(root, 'kb.db'), join(root, 'sessions'), { vaultRoot: vault, embeddings: fake })
  try {
    index.reindexAll({ force: true })
    assert.equal(index.stats().documents, 1)
    await index.backfillEmbeddings()
    assert.equal(index.stats().semantic.embedded, index.stats().chunks)
    assert.ok(index.search('绿考拉旧标记', 5).length >= 1)

    // Edit content and bump mtime into the future so incremental scan picks it up.
    writeFileSync(notePath, '# 滚动笔记\n\n改版内容：橙袋鼠新标记，完全不同的句子。\n')
    const future = new Date(Date.now() + 120_000)
    utimesSync(notePath, future, future)
    index.reindexAll()
    assert.ok(index.search('橙袋鼠新标记', 5).some(h => h.sessionId === documentSourceId('滚动笔记.md')))
    // 旧独特三字词彻底消失；旧短语的 bigram「标记」与新内容共享，允许弱部分召回，
    // 但任何返回片段都不得再包含旧正文（旧 chunk 已删除）。
    assert.deepEqual(index.search('绿考拉', 5), [])
    assert.ok(!index.search('绿考拉旧标记', 5).some(h => h.text.includes('绿考拉')))

    // Delete the note: document rows AND its embeddings must be cascade-removed.
    rmSync(notePath, { force: true })
    index.reindexAll()
    const after = index.stats()
    assert.equal(after.documents, 0)
    assert.equal(after.chunks, 0)
    assert.equal(after.semantic.embedded, 0)
    assert.equal(after.semantic.pending, 0)
  } finally {
    index.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('resolveDocumentPath confines opens inside the vault with stable error codes', () => {
  const root = mkdtempSync(join(tmpdir(), 'zhixu-kb-path-'))
  const vault = join(root, 'vault')
  mkdirSync(join(vault, '子目录'), { recursive: true })
  writeFileSync(join(vault, 'ok.md'), 'ok')
  writeFileSync(join(vault, '子目录', 'note.md'), 'nested')
  const index = new KnowledgeIndex(join(root, 'kb.db'), join(root, 'sessions'), { vaultRoot: vault })
  try {
    assert.equal(index.resolveDocumentPath('ok.md'), join(vault, 'ok.md'))
    assert.equal(index.resolveDocumentPath('子目录/note.md'), join(vault, '子目录', 'note.md'))
    assert.equal(index.resolveDocumentPath('子目录\\note.md'), join(vault, '子目录', 'note.md'))

    const expectCode = (rel: string, code: string): void => {
      assert.throws(
        () => index.resolveDocumentPath(rel),
        (error: unknown) => error instanceof KnowledgeFileError && error.code === code,
        `expected code ${code} for ${rel}`,
      )
    }
    expectCode('../escape.md', 'path_outside_vault')
    expectCode(join(vault, 'ok.md'), 'path_outside_vault')
    expectCode('C:\\Windows\\system.md', 'path_outside_vault')
    expectCode('//server/share/x.md', 'path_outside_vault')
    expectCode('missing.md', 'not_found')
    expectCode('notes.txt', 'unsupported_type')
    expectCode('', 'bad_path')

    // Symlink escape is rejected when the platform permits creating the link.
    writeFileSync(join(root, 'outside.md'), 'outside')
    try {
      symlinkSync(join(root, 'outside.md'), join(vault, 'link.md'))
      expectCode('link.md', 'path_outside_vault')
    } catch {
      // Windows 无开发者模式/权限时建文件软链会失败：该分支在真机另行人工验证。
    }
  } finally {
    index.close()
    rmSync(root, { recursive: true, force: true })
  }

  // 未配置 vault 的实例：任何文档打开都报 vault_unavailable。
  const root2 = mkdtempSync(join(tmpdir(), 'zhixu-kb-novault-'))
  try {
    const noVault = new KnowledgeIndex(join(root2, 'kb.db'), join(root2, 'sessions'))
    try {
      assert.throws(() => noVault.resolveDocumentPath('a.md'), (error: unknown) =>
        error instanceof KnowledgeFileError && error.code === 'vault_unavailable')
    } finally {
      noVault.close()
    }
  } finally {
    rmSync(root2, { recursive: true, force: true })
  }
})

test('embedding backfill + RRF hybrid search recalls zero-keyword-overlap notes; failures degrade', async () => {
  const root = mkdtempSync(join(tmpdir(), 'zhixu-kb-sem-'))
  const vault = join(root, 'vault')
  mkdirSync(vault, { recursive: true })
  // 目标笔记与 query 没有任何共同 bigram/trigram，但概念维（保全+周期）一致。
  writeFileSync(join(vault, '归档备份.md'), '每周日把用户数据备份到外置磁盘，留存八份压缩包。\n')
  writeFileSync(join(vault, '界面样式.md'), '界面按钮采用圆角与暖色主题，点击时有轻微缩放动效。\n')
  const fake = new FakeEmbeddingProvider()
  const index = new KnowledgeIndex(join(root, 'kb.db'), join(root, 'sessions'), { vaultRoot: vault, embeddings: fake })
  try {
    index.reindexAll({ force: true })
    assert.equal(index.stats().chunks, 2)

    const embedded = await index.backfillEmbeddings()
    assert.equal(embedded, 2)
    const ready = index.stats().semantic
    assert.equal(ready.state, 'ready')
    assert.equal(ready.embedded, 2)
    assert.equal(ready.pending, 0)
    assert.equal(ready.dims, 8)

    // 再次回填没有 pending：不产生新的 embed 调用。
    assert.equal(await index.backfillEmbeddings(), 0)
    assert.equal(fake.embedCalls, 2)

    const semanticQuery = '历史资料的定期归档策略是什么'
    assert.deepEqual(index.search(semanticQuery, 5), [], 'keyword-only baseline has zero recall')
    const hybrid = await index.hybridSearch(semanticQuery, 5)
    assert.ok(hybrid.length >= 1, 'semantic layer supplies candidates')
    assert.equal(hybrid[0].sessionId, documentSourceId('归档备份.md'))
    assert.equal(hybrid[0].kind, 'document')

    // 语义维度也不匹配的越界问题：两路都空，返回空数组而不是硬凑。
    assert.deepEqual(await index.hybridSearch('审批弹窗的冲突如何裁决', 5), [])

    // 换模型标识：旧向量不匹配，全部 chunk 重新 pending，回填后恢复 ready。
    const fake2 = new FakeEmbeddingProvider('fake-model-v2')
    const index2 = new KnowledgeIndex(join(root, 'kb.db'), join(root, 'sessions'), { vaultRoot: vault, embeddings: fake2 })
    try {
      const switched = index2.stats().semantic
      assert.equal(switched.model, 'fake-model-v2')
      assert.equal(switched.embedded, 0)
      assert.equal(switched.pending, 2)
      await index2.backfillEmbeddings()
      assert.equal(index2.stats().semantic.embedded, 2)
    } finally {
      index2.close()
    }
  } finally {
    index.close()
    rmSync(root, { recursive: true, force: true })
  }

  // Provider 持续失败：回填与混合检索都不抛，检索退回纯关键词。
  const root3 = mkdtempSync(join(tmpdir(), 'zhixu-kb-sem-fail-'))
  const sessions3 = join(root3, 'sessions')
  mkdirSync(sessions3, { recursive: true })
  writeSession(sessions3, 'deg-sess', '降级会话', [
    userEvent(1, '蓝莓关键词备份怎么处理'),
    textEvent(2, 'd1', '这里记录蓝莓关键词备份的具体做法与校验步骤。'),
  ])
  const bad = new FakeEmbeddingProvider()
  bad.failAll = true
  const degraded = new KnowledgeIndex(join(root3, 'kb.db'), sessions3, { embeddings: bad })
  try {
    degraded.reindexAll({ force: true })
    assert.ok(degraded.stats().chunks >= 1)
    await assert.doesNotReject(degraded.backfillEmbeddings())
    assert.equal(degraded.stats().semantic.state, 'degraded')
    const fallback = await degraded.hybridSearch('蓝莓关键词备份', 5)
    assert.ok(fallback.some(h => h.sessionId === 'deg-sess'), 'keyword fallback still returns hits')
  } finally {
    degraded.close()
    rmSync(root3, { recursive: true, force: true })
  }
})

test('semanticFusionPolicy only tightens/boosts confident long paraphrase queries', () => {
  const long = '夜里值守的人靠什么家伙察觉海水涨落的节拍'
  assert.deepEqual(semanticFusionPolicy('备份', 0.99), { weight: 1, minScore: 0.05 }, 'short queries stay equal-weight')
  assert.deepEqual(semanticFusionPolicy(long, 0.2), { weight: 1, minScore: 0.05 }, 'weak semantic top stays equal-weight')
  assert.deepEqual(
    semanticFusionPolicy('backup-user-data.ps1 这个脚本怎么备份', 0.99),
    { weight: 1, minScore: 0.05 },
    'exact path/command tokens stay keyword-first',
  )
  assert.deepEqual(semanticFusionPolicy(long, Number.NaN), { weight: 1, minScore: 0.05 })
  const boosted = semanticFusionPolicy(long, 0.5)
  assert.equal(boosted.weight, 2, 'confident long paraphrase doubles semantic weight')
  assert.ok(Math.abs(boosted.minScore - 0.425) < 1e-9, 'semantic set tightens to top×0.85')
  const atFloor = semanticFusionPolicy(long, 0.35)
  assert.equal(atFloor.weight, 2)
  assert.ok(Math.abs(atFloor.minScore - 0.2975) < 1e-9)
})

test('hybridSearch keeps a confident semantic-only note first despite generic keyword noise (dev.8 real-machine regression)', async () => {
  // 真机 dev.8 暴露：长口语 query 与目标笔记零词面重合，原始 cosine 把笔记排 #1
  // （0.47+，背景 ≤0.34），但等权 RRF 融合后被关键词通用 bigram 噪声会话压下。
  const QUERY = '夜里值守的人靠什么家伙察觉海水涨落的节拍'
  const NOISE =
    '关于这个问题，要看是什么情况；不同的人有不同的选择，用什么家伙都可以，仔细察觉就能明白。'
  class ScriptedFusionProvider implements EmbeddingProvider {
    readonly model = 'scripted-fusion'
    readonly dims = 4
    async embed(texts: readonly string[]): Promise<number[][]> {
      return texts.map(text => {
        // query 向量与笔记概念强对齐（模拟语义模型的释义能力）；噪声 chunks 仅弱相似。
        if (text.includes(QUERY)) return [0.95, 0.05, 0, 0]
        if (/灯塔|口琴|潮汐|棱镜/.test(text)) return [1, 0, 0, 0]
        return [0.1, 0.9, 0, 0]
      })
    }
  }
  const root = mkdtempSync(join(tmpdir(), 'zhixu-kb-fusion-'))
  const vault = join(root, 'vault')
  mkdirSync(vault, { recursive: true })
  writeFileSync(join(vault, 'tide.md'), '灯塔管理员用口琴校准潮汐频率，蓝色海星擦拭棱镜上的盐霜。\n')
  const sessionsRoot = join(root, 'sessions')
  for (let i = 0; i < 6; i += 1) {
    const dir = join(sessionsRoot, `noise-${i}`)
    mkdirSync(dir, { recursive: true })
    const ts = Date.parse('2026-12-20T10:00:00.000Z') + i * 60_000
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ id: `noise-${i}`, title: `噪声会话 ${i}`, updatedAt: ts }))
    writeFileSync(
      join(dir, 'events.jsonl'),
      [userEvent(1, '请教个问题', ts), textEvent(2, 'a', NOISE, ts + 1000)].map(e => JSON.stringify(e)).join('\n'),
    )
  }
  const index = new KnowledgeIndex(join(root, 'kb.db'), sessionsRoot, {
    vaultRoot: vault,
    embeddings: new ScriptedFusionProvider(),
  })
  try {
    index.reindexAll({ force: true })
    await index.backfillEmbeddings()
    // 前置事实：纯关键词路对目标笔记零召回（噪声 chunks 占据关键词排名）。
    assert.deepEqual(index.search(QUERY, 5).filter(h => h.sessionId === documentSourceId('tide.md')), [])
    const hybrid = await index.hybridSearch(QUERY, 5)
    assert.equal(hybrid[0]?.kind, 'document', `expected note first, got ${hybrid[0]?.sessionId}`)
    assert.equal(hybrid[0]?.sessionId, documentSourceId('tide.md'))
  } finally {
    index.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Obsidian vault opener builds an absolute-path deep link and gates on .obsidian marker', () => {
  assert.equal(
    buildObsidianOpenUri('C:\\zhixu-ling\\user\\vault\\对话沉淀\\a b.md'),
    `obsidian://open?path=${encodeURIComponent('C:/zhixu-ling/user/vault/对话沉淀/a b.md')}`,
    'backslashes normalize to forward slashes and the absolute path is URI-encoded',
  )
  const root = mkdtempSync(join(tmpdir(), 'zhixu-open-'))
  try {
    assert.equal(obsidianAvailableForVault(root), false, 'plain folder without .obsidian never forces Obsidian')
    mkdirSync(join(root, '.obsidian'))
    // 有 .obsidian 标记后：非 Windows 直接 true；Windows 取决于本机是否注册 obsidian://（CI 可能没有）。
    assert.equal(typeof obsidianAvailableForVault(root), 'boolean')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('knowledge WS serves vault document hits with path and openDocument enforces the vault boundary', async () => {
  const opened: Array<{ abs: string; rel: string }> = []
  const env = await startGateway({}, {
    openDocument: async (abs: string, rel: string) => {
      opened.push({ abs, rel })
    },
  })
  try {
    const vaultDir = join(env.dir, 'vault')
    mkdirSync(vaultDir, { recursive: true })
    writeFileSync(join(vaultDir, 'ws-note.md'), '# WS 笔记标题\n\n紫貂独特标记内容，讲每周备份安排。\n')

    const client = await TestClient.authed(env)
    try {
      const status0 = await client.request('knowledge.status')
      assert.equal(status0.ok, true)
      assert.equal(status0.data.documents, 1, 'status incrementally indexes the note already present on disk')
      assert.equal(status0.data.vaultDir, vaultDir)
      assert.equal(status0.data.semantic.enabled, false)
      assert.equal(status0.data.semantic.state, 'disabled')

      const reindex = await client.request('knowledge.reindex', { force: true })
      assert.equal(reindex.ok, true, JSON.stringify(reindex.error))
      assert.equal(reindex.data.documents, 1)

      const search = await client.request('knowledge.search', { query: '紫貂独特标记', limit: 5 })
      assert.equal(search.ok, true, JSON.stringify(search.error))
      const hit = search.data.hits.find((h: { kind: string }) => h.kind === 'document')
      assert.ok(hit, 'document hit present')
      assert.equal(hit.path, 'ws-note.md')
      assert.equal(hit.sessionId, 'vault:ws-note.md')
      assert.equal(hit.title, 'WS 笔记标题')
      assert.equal(typeof hit.text, 'undefined', 'full text is not sent on the wire')

      const open = await client.request('knowledge.openDocument', { path: 'ws-note.md' })
      assert.equal(open.ok, true, JSON.stringify(open.error))
      assert.equal(open.data.path, 'ws-note.md')
      assert.equal(opened[0]?.rel, 'ws-note.md')
      assert.ok(opened[0]?.abs.endsWith('ws-note.md'))

      const traversal = await client.request('knowledge.openDocument', { path: '../escape.md' })
      assert.equal(traversal.ok, false)
      assert.equal(traversal.error?.code, 'path_outside_vault')

      const badType = await client.request('knowledge.openDocument', { path: 'a.txt' })
      assert.equal(badType.ok, false)
      assert.equal(badType.error?.code, 'unsupported_type')

      const missing = await client.request('knowledge.openDocument', { path: 'nope.md' })
      assert.equal(missing.ok, false)
      assert.equal(missing.error?.code, 'not_found')
    } finally {
      client.close()
    }
  } finally {
    await env.cleanup()
  }
})

test('knowledge WS hybrid search uses an injected embedding provider after background backfill', async () => {
  const fake = new FakeEmbeddingProvider()
  const env = await startGateway({}, { knowledgeEmbeddings: fake })
  try {
    // 语料与 query 无共同关键词，只有语义概念维对齐，证明 WS 确实走了注入 provider。
    writeSession(join(env.dataDir, 'sessions'), 'sem-ws', '语义会话', [
      userEvent(1, '你好呀'),
      textEvent(2, 's1', '每周日把用户备份到外置磁盘，留存八份压缩包。'),
    ])
    const client = await TestClient.authed(env)
    try {
      const reindex = await client.request('knowledge.reindex', { force: true })
      assert.equal(reindex.ok, true, JSON.stringify(reindex.error))

      let ready = false
      for (let i = 0; i < 60; i += 1) {
        const status = await client.request('knowledge.status')
        if (status.data.chunks > 0 && status.data.semantic.embedded >= status.data.chunks) {
          ready = true
          break
        }
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.ok(ready, 'fake embedding backfill reaches all chunks promptly')

      const search = await client.request('knowledge.search', { query: '历史资料的定期归档策略', limit: 5 })
      assert.equal(search.ok, true, JSON.stringify(search.error))
      assert.ok(
        search.data.hits.some((h: { sessionId: string }) => h.sessionId === 'sem-ws'),
        'semantic-only candidate is returned over WS',
      )
    } finally {
      client.close()
    }
  } finally {
    await env.cleanup()
  }
})

test('knowledge.ask rescues a zero-keyword-overlap paraphrase via a confident semantic hit (dev.8 real-machine gap)', async () => {
  // 真机缺口：口语释义 ask 被关键词接地闸门判 low_relevance 并在云回答前短路，
  // 即使 hybridSearch 已把零词重合笔记排第 1。语义接地通道应挽救 low_relevance，
  // 但纯问候（no_content_terms）即使有向量分也不放行。
  const QUERY = '夜里值守的人靠什么家伙察觉海水涨落的节拍'
  class AskSemanticProvider implements EmbeddingProvider {
    readonly model = 'scripted-ask'
    readonly dims = 4
    async embed(texts: readonly string[]): Promise<number[][]> {
      return texts.map(text => {
        // Query 侧会被 withQueryInstruction 包装，故用 includes 而非相等。
        if (text.includes(QUERY)) return [0.95, 0.05, 0, 0]
        if (/灯塔|口琴|潮汐|棱镜/.test(text)) return [1, 0, 0, 0]
        return [0.1, 0.9, 0, 0]
      })
    }
  }
  const cloudBodies: Array<{ messages?: unknown }> = []
  const env = await startGateway({}, {
    knowledgeEmbeddings: new AskSemanticProvider(),
    knowledgeFetch: (async (_url: string, init: { body?: string }) => {
      if (init?.body) cloudBodies.push(JSON.parse(init.body) as { messages?: unknown })
      return {
        ok: true,
        status: 200,
        json: async () => ({ model: 'deepseek-flash', choices: [{ message: { content: '口琴校准潮汐 [1]' } }] }),
      }
    }) as unknown as typeof fetch,
  })
  try {
    writeFileSync(join(env.dataDir, 'credentials.env'), 'DEEPSEEK_API_KEY=test-knowledge-key\n')
    const vaultDir = join(env.dir, 'vault')
    mkdirSync(vaultDir, { recursive: true })
    const noteText = '灯塔管理员用口琴校准潮汐频率，蓝色海星擦拭棱镜上的盐霜。'
    writeFileSync(join(vaultDir, 'tide.md'), `${noteText}\n`)

    // 用例有效性前置：query 必须真的与笔记零词面交集，否则测的是旧关键词通道。
    const terms = extractGroundingTerms(QUERY)
    assert.ok(terms.length >= 3, 'paraphrase emits content terms (it is not a greeting)')
    assert.equal(terms.some(term => noteText.includes(term)), false, 'query stays keyword-disjoint from the note')

    const client = await TestClient.authed(env)
    try {
      const reindex = await client.request('knowledge.reindex', { force: true })
      assert.equal(reindex.ok, true, JSON.stringify(reindex.error))
      let ready = false
      for (let i = 0; i < 60; i += 1) {
        const status = await client.request('knowledge.status')
        if (status.data.chunks > 0 && status.data.semantic.embedded >= status.data.chunks) {
          ready = true
          break
        }
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.ok(ready, 'scripted embeddings backfill all chunks promptly')

      // 纯问候不被语义通道挽救（no_content_terms 优先，且不应产生云调用）。
      const greeting = await client.request('knowledge.ask', { query: '你好呀' })
      assert.equal(greeting.ok, true, JSON.stringify(greeting.error))
      assert.equal(greeting.data.grounded, false)
      assert.equal(greeting.data.reason, 'no_content_terms')
      assert.equal(cloudBodies.length, 0, 'greeting never reaches the cloud')

      const ask = await client.request('knowledge.ask', { query: QUERY })
      assert.equal(ask.ok, true, JSON.stringify(ask.error))
      assert.equal(ask.data.grounded, true)
      assert.equal(ask.data.answer, '口琴校准潮汐 [1]')
      assert.equal(cloudBodies.length, 1, 'semantic grounding calls the cloud exactly once')
      assert.ok(
        ask.data.sources.some((s: { kind: string; sessionId: string }) =>
          s.kind === 'document' && s.sessionId === documentSourceId('tide.md')),
        'vault note is among the grounded sources',
      )
      assert.ok(
        JSON.stringify(cloudBodies[0]?.messages ?? []).includes('口琴校准潮汐'),
        'cloud request context carries the note chunk text',
      )
    } finally {
      client.close()
    }
  } finally {
    await env.cleanup()
  }
})
