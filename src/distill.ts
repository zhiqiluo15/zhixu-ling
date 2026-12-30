/**
 * Conversation distillation into vault Markdown notes (phase 2, dev.9;
 * local-generator option added in dev.10).
 *
 * Each substantive session is condensed by the configured generator (cloud
 * deepseek-flash by default, or a local Ollama model such as qwen3:4b) into a
 * structured Chinese note and atomically written to
 * `<vaultRoot>/对话沉淀/YYYY-MM-DD-<title>-<sid8>.md`. Notes carry deterministic
 * YAML frontmatter:
 *   - zhixu-session-id maps the note back to exactly one session;
 *   - zhixu-source-hash skips unchanged sessions with zero cloud calls;
 *   - zhixu-body-hash detects user edits so a manually edited note is never
 *     overwritten (a new sibling file is created instead — additive-first).
 *
 * The knowledge index marks these notes sources.origin='distilled'; the server
 * keeps them out of the ask cloud context by default (echo/redundancy guard:
 * the app must not re-feed its own summaries as if they were raw evidence).
 *
 * Cloud call and credentials are injected by the server; this module has no
 * global fetch/key access of its own beyond the passed `fetchImpl`.
 */
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { ShellError } from './errors.ts'
import { aggregateTranscript, readSessionEventsFile } from './search.ts'
import { buildColdStartSummary } from './summary.ts'
import { usageFromOpenAiResponse, type UsageSample } from './usage.ts'
import {
  DISTILL_NOTE_KIND,
  parseNoteFrontmatter,
  splitMarkdownFrontmatter,
  type KnowledgeIndex,
} from './knowledge.ts'

/** Vault-relative folder that owns app-generated distillation notes. */
export const DISTILL_DIR = '对话沉淀'
/** Deterministic transcript budget fed to the cloud model (chars). */
const INPUT_BUDGET_CHARS = 48_000
/** Hard cap on the model-produced note body. */
const BODY_MAX_CHARS = 12_000
/** Sessions with less user+assistant text than this are considered empty chit-chat. */
const MIN_SUBSTANTIVE_CHARS = 30
/** Debounce between automatic (turn-end) distillations of the same session. */
const AUTO_MIN_INTERVAL_MS = 30_000
const CLOUD_TIMEOUT_MS = 90_000
/** Generous cap: flash spends hidden reasoning tokens before the structured body. */
const DISTILL_MAX_TOKENS = 6000
/** Extra attempts after the first call for empty/transient upstream failures (real-machine ~20% empty once). */
const GENERATE_MAX_RETRIES = 2
const RETRY_BASE_DELAY_MS = 700

export type DistillStatus = 'created' | 'updated' | 'unchanged' | 'skipped_trivial'

export interface DistillOutcome {
  status: DistillStatus
  sessionId: string
  title: string
  relPath: string | null
  fileName: string | null
  bytes: number
  model: string | null
  /** Set when an edited owned note was preserved and a new file was created. */
  reason?: 'user_edited'
  /** Number of cloud calls made for this outcome (0 for skips/cache hits). */
  cloudCalls: number
}

export type DistillJobOutcome =
  | DistillOutcome
  | { status: 'failed'; sessionId: string; title: string; error: string }

export interface DistillJobState {
  running: boolean
  total: number
  done: number
  created: number
  updated: number
  skipped: number
  failed: number
  currentSessionId: string | null
  currentTitle: string
  startedAt: number | null
  finishedAt: number | null
  error: string | null
  outcomes: DistillJobOutcome[]
}

export interface DistillCredential {
  key: string
  baseUrl: string
}

/**
 * Resolved generation endpoint for one distillation run. Cloud targets carry a
 * DeepSeek key; local Ollama targets use a placeholder bearer and a longer
 * timeout (4B-class models on a laptop GPU need more time for long transcripts).
 */
export interface DistillTarget {
  model: string
  key: string
  baseUrl: string
  local: boolean
  timeoutMs: number
}

export interface DistillServiceDeps {
  sessionsRoot: string
  vaultRoot: string
  index: KnowledgeIndex
  /** Cloud model id used when the legacy getCredential path builds the target. */
  model: string
  fetchImpl?: typeof fetch
  /** Legacy cloud credential resolver (kept for direct constructions/tests). */
  getCredential?: () => DistillCredential | null
  /** Preferred: dynamic target resolver; lets configure hot-switch cloud ↔ local. */
  resolveTarget?: () => DistillTarget
  /** Report cloud generation usage so side-task spend is visible to the ledger. */
  onUsage?: (sample: UsageSample) => void
  now?: () => number
}

export const DISTILL_SYSTEM_PROMPT = [
  '你是对话沉淀助手，把用户与助手的一段历史对话提炼成可长期回顾的中文 Markdown 笔记。只输出笔记正文：不要输出 YAML frontmatter，不要用代码围栏包裹整篇。',
  '结构要求：第一个一级标题（# ）是精炼后的笔记标题；随后用 2-4 句概述对话目标与结果；之后按内容选用「## 关键结论与决定」「## 重要事实与数据」「## 待办与未决」「## 过程要点」等小节，没有内容的小节直接省略。',
  '必须保留可复用的具体信息：名称、路径、版本、命令、配置键、数字及其结论原因；删除寒暄、重复试错、冗长工具输出和过程噪声。',
  '只能使用对话中出现的事实，不得编造路径、数字、版本或结论；总长度控制在 600-2000 字，特别长的对话最多 2500 字。',
].join('\n')

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function sha256Buffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

/** Make a safe, stable file stem from a session title (no filesystem-invalid chars). */
export function safeNoteStem(title: unknown, fallback = '会话沉淀'): string {
  const cleaned = String(title ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^[-.\s]+|[-.\s]+$/g, '')
    .slice(0, 36)
  return cleaned || fallback
}

/** Beijing calendar day (YYYY-MM-DD) for stable, user-readable file names. */
export function beijingDay(ts: number): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(ts))
  } catch {
    return new Date(ts).toISOString().slice(0, 10)
  }
}

/** Strip a model-added frontmatter/wrapping fence and cap the body length. */
export function sanitizeDistillBody(raw: string): string {
  let text = String(raw ?? '').replace(/^﻿/, '').trim()
  text = text.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '')
  const fence = text.match(/^```(?:markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/)
  if (fence) text = fence[1].trim()
  // Small local models (qwen3:4b class) sometimes emit a stray fence-only line
  // at one edge without wrapping the whole note. The prompt requires an H1
  // first, so a fence-only first/last line is noise; strip it (twice for both).
  for (let i = 0; i < 2; i += 1) {
    text = text.replace(/^(?:```|~~~)[A-Za-z0-9_-]*[ \t]*(?:\r?\n|$)/, '')
    text = text.replace(/(?:\r?\n|^)(?:```|~~~)[A-Za-z0-9_-]*[ \t]*$/, '')
    text = text.trim()
  }
  return text.slice(0, BODY_MAX_CHARS).trim()
}

export function buildDistillUserMessage(title: string, day: string, transcript: string): string {
  return [
    `会话标题：${title || '未命名会话'}`,
    `会话日期：${day}`,
    '',
    '以下是这段会话的对话记录（冗长工具输出与早期细节已做确定性折叠）：',
    '',
    transcript,
  ].join('\n')
}

export interface BuildMarkdownInput {
  title: string
  sessionId: string
  createdAt: number | null
  updatedAt: number
  model: string
  sourceHash: string
  body: string
  now: number
}

/** Assemble the final note: deterministic JSON-quoted YAML frontmatter + model body. */
export function buildDistillMarkdown(input: BuildMarkdownInput): string {
  const quote = (value: string): string => JSON.stringify(value)
  const body = input.body.trim()
  const frontmatter = [
    '---',
    `title: ${quote(input.title.slice(0, 120) || '未命名会话')}`,
    `zhixu-kind: ${quote(DISTILL_NOTE_KIND)}`,
    `zhixu-session-id: ${quote(input.sessionId)}`,
    `zhixu-created: ${quote(new Date(input.createdAt ?? input.updatedAt ?? input.now).toISOString())}`,
    `zhixu-updated: ${quote(new Date(input.now).toISOString())}`,
    `zhixu-session-day: ${quote(beijingDay(input.updatedAt || input.now))}`,
    `zhixu-model: ${quote(input.model)}`,
    `zhixu-source-hash: ${quote(input.sourceHash)}`,
    `zhixu-body-hash: ${quote(sha256Text(body))}`,
    'tags:',
    '  - "对话沉淀"',
    '---',
    '',
    body,
    '',
  ].join('\n')
  return frontmatter
}

/** Atomic file replace: same-directory temp file + rename, with short Windows lock retries. */
async function atomicWriteFile(target: string, content: string): Promise<void> {
  const dir = dirname(target)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.${basename(target)}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`)
  writeFileSync(tmp, content, 'utf8')
  let lastError: unknown = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      renameSync(tmp, target)
      return
    } catch (error) {
      lastError = error
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 120 * (attempt + 1)))
    }
  }
  try {
    unlinkSync(tmp)
  } catch {
    // temp may already be gone
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

function idleJob(): DistillJobState {
  return {
    running: false,
    total: 0,
    done: 0,
    created: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    currentSessionId: null,
    currentTitle: '',
    startedAt: null,
    finishedAt: null,
    error: null,
    outcomes: [],
  }
}

interface SessionBundle {
  canonicalId: string
  title: string
  dir: string
  eventsPath: string
  rawEvents: Buffer
  events: ReturnType<typeof readSessionEventsFile>
  createdAt: number | null
  updatedAt: number
}

interface OwnedNote {
  relPath: string
  absPath: string
  sessionId: string
  bodyHash: string
  body: string
}

/**
 * Owns distillation writes, the in-process batch job and the auto-trigger
 * throttle. One instance per gateway; no timers survive outside job awaits.
 */
export class DistillService {
  private readonly sessionsRoot: string
  private readonly vaultRoot: string
  private readonly index: KnowledgeIndex
  private readonly model: string
  private readonly fetchImpl: typeof fetch
  private readonly resolveTarget: () => DistillTarget
  private readonly onUsage?: (sample: UsageSample) => void
  private readonly now: () => number
  private readonly autoLastAt = new Map<string, number>()
  private job: DistillJobState = idleJob()
  private stopped = false

  constructor(deps: DistillServiceDeps) {
    this.sessionsRoot = deps.sessionsRoot
    this.vaultRoot = deps.vaultRoot
    this.index = deps.index
    this.model = deps.model
    this.fetchImpl = deps.fetchImpl ?? fetch
    this.onUsage = deps.onUsage
    this.now = deps.now ?? Date.now
    if (deps.resolveTarget) {
      this.resolveTarget = deps.resolveTarget
    } else if (deps.getCredential) {
      const getCredential = deps.getCredential
      this.resolveTarget = () => {
        const credential = getCredential()
        return {
          model: this.model,
          key: credential?.key ?? '',
          baseUrl: credential?.baseUrl ?? '',
          local: false,
          timeoutMs: CLOUD_TIMEOUT_MS,
        }
      }
    } else {
      throw new Error('DistillService requires resolveTarget or getCredential')
    }
  }

  dispose(): void {
    this.stopped = true
  }

  getJob(): DistillJobState {
    return { ...this.job, outcomes: [...this.job.outcomes] }
  }

  /**
   * Resolve a client-supplied session id to an on-disk session directory.
   * Accepts only a single safe path segment (or a meta.json id match) and
   * requires events.jsonl to exist — no traversal or arbitrary file access.
   */
  resolveSessionDir(sessionIdInput: unknown): string {
    const sessionId = typeof sessionIdInput === 'string' ? sessionIdInput.trim() : ''
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId)) {
      throw new ShellError('bad_session_id', '会话标识非法')
    }
    const direct = join(this.sessionsRoot, sessionId)
    if (existsSync(join(direct, 'events.jsonl'))) return direct
    if (existsSync(this.sessionsRoot)) {
      for (const entry of readdirSync(this.sessionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const dir = join(this.sessionsRoot, entry.name)
        const metaPath = join(dir, 'meta.json')
        if (!existsSync(metaPath)) continue
        try {
          const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { id?: unknown }
          if (meta.id === sessionId && existsSync(join(dir, 'events.jsonl'))) return dir
        } catch {
          // unreadable meta: keep scanning
        }
      }
    }
    throw new ShellError('session_not_found', '找不到该会话的本地记录')
  }

  private readBundle(sessionIdInput: string): SessionBundle {
    const dir = this.resolveSessionDir(sessionIdInput)
    const eventsPath = join(dir, 'events.jsonl')
    const rawEvents = readFileSync(eventsPath)
    const events = readSessionEventsFile(dir)
    let meta: { id?: unknown; title?: unknown; createdAt?: unknown; updatedAt?: unknown } = {}
    try {
      meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as typeof meta
    } catch {
      meta = {}
    }
    const canonicalId = typeof meta.id === 'string' && meta.id.trim() ? meta.id.trim() : basename(dir)
    const title = typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : canonicalId
    const stat = statSync(eventsPath)
    const updatedAt = typeof meta.updatedAt === 'number' && Number.isFinite(meta.updatedAt) ? meta.updatedAt : stat.mtimeMs
    const createdAt = typeof meta.createdAt === 'number' && Number.isFinite(meta.createdAt) ? meta.createdAt : null
    return { canonicalId, title, dir, eventsPath, rawEvents, events, createdAt, updatedAt }
  }

  /** Whether the transcript has enough real user/assistant content to distill. */
  private isSubstantive(events: SessionBundle['events']): boolean {
    let userTurns = 0
    let chars = 0
    for (const item of aggregateTranscript(events)) {
      if (item.kind === 'user') {
        userTurns += 1
        chars += item.text.length
      } else if (item.kind === 'assistant') {
        chars += item.text.length
      }
    }
    return userTurns > 0 && chars >= MIN_SUBSTANTIVE_CHARS
  }

  /** Scan the owned subfolder for notes carrying our session-id frontmatter. */
  private listOwnedNotes(): OwnedNote[] {
    const dir = join(this.vaultRoot, DISTILL_DIR)
    if (!existsSync(dir)) return []
    const out: OwnedNote[] = []
    for (const name of readdirSync(dir)) {
      if (!/\.(md|markdown)$/i.test(name)) continue
      const absPath = join(dir, name)
      let raw: string
      try {
        raw = readFileSync(absPath, 'utf8')
      } catch {
        continue
      }
      const { data, body } = splitMarkdownFrontmatter(raw)
      if (data['zhixu-kind'] !== DISTILL_NOTE_KIND || !data['zhixu-session-id']) continue
      out.push({
        relPath: `${DISTILL_DIR}/${name}`,
        absPath,
        sessionId: data['zhixu-session-id'],
        bodyHash: data['zhixu-body-hash'] || '',
        // Hash 口径与 buildDistillMarkdown 一致（trim 后的正文），避免首尾换行误判为用户编辑。
        body: body.trim(),
      })
    }
    return out
  }

  private async requestGenerateOnce(
    target: DistillTarget,
    title: string,
    day: string,
    transcript: string,
  ): Promise<{ ok: true; content: string; usage?: UsageSample } | { ok: false; retryable: boolean; error: string }> {
    const endpoint = `${target.baseUrl.replace(/\/+$/, '')}/chat/completions`
    let response: Response
    try {
      response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${target.key}` },
        body: JSON.stringify({
          model: target.model,
          messages: [
            { role: 'system', content: DISTILL_SYSTEM_PROMPT },
            { role: 'user', content: buildDistillUserMessage(title, day, transcript) },
          ],
          temperature: 0.2,
          max_tokens: DISTILL_MAX_TOKENS,
          stream: false,
          // Ollama 本机目标关闭 Qwen3 思维链，把 token 预算留给笔记正文；云端忽略该未知字段。
          ...(target.local ? { think: false } : {}),
        }),
        signal: AbortSignal.timeout(target.timeoutMs),
      })
    } catch (error) {
      return { ok: false, retryable: true, error: error instanceof Error ? error.message : String(error) }
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      // 4xx (bad key/request) is deterministic; 429/5xx and transport errors are worth a retry.
      const retryable = response.status === 429 || response.status >= 500
      return { ok: false, retryable, error: `HTTP ${response.status} ${detail.slice(0, 160)}`.trim() }
    }
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>
      model?: string
      usage?: unknown
    }
    const content = payload.choices?.[0]?.message?.content
    // Real-machine calibration (2026-12-24 dev.9 batch): flash occasionally returns
    // HTTP 200 with an empty content (reasoning-only completion); the identical retry succeeds.
    if (typeof content !== 'string' || !content.trim()) {
      return { ok: false, retryable: true, error: 'empty message content' }
    }
    const usage = usageFromOpenAiResponse(payload.usage, typeof payload.model === 'string' && payload.model.trim() ? payload.model : target.model)
    return { ok: true, content, ...(usage === null ? {} : { usage }) }
  }

  private async generateBody(
    title: string,
    day: string,
    transcript: string,
  ): Promise<{ content: string; target: DistillTarget; usage?: UsageSample }> {
    const target = this.resolveTarget()
    if (!target.local && !target.key) {
      throw new ShellError(
        'knowledge_no_key',
        '未找到 DeepSeek API Key：可先在「设置」中配置，或在「知识库」下方改用本机模型生成',
      )
    }
    if (!target.baseUrl) {
      throw new ShellError('distill_failed', '生成服务地址缺失，请检查知识库模型设置')
    }
    let lastError = '未知错误'
    for (let attempt = 0; attempt <= GENERATE_MAX_RETRIES; attempt += 1) {
      const result = await this.requestGenerateOnce(target, title, day, transcript)
      if (result.ok) return { content: result.content, target, ...(result.usage === undefined ? {} : { usage: result.usage }) }
      lastError = result.error
      if (!result.retryable || attempt === GENERATE_MAX_RETRIES) break
      await new Promise(resolve => setTimeout(resolve, RETRY_BASE_DELAY_MS * (attempt + 1)))
    }
    const where = target.local ? `本机模型 ${target.model}` : '云端生成服务'
    throw new ShellError(
      'distill_failed',
      `${where}暂时不可用（${lastError.slice(0, 120)}）；本机模式请确认模型服务已启动且已拉取该模型后重试`,
    )
  }

  /**
   * Distill one session. Safe to call repeatedly: unchanged sessions cost zero
   * cloud calls; user-edited notes are preserved (new sibling file); writes are
   * atomic and immediately re-indexed into the knowledge base.
   */
  async distillSession(
    sessionIdInput: string,
    options: { force?: boolean; auto?: boolean } = {},
  ): Promise<DistillOutcome> {
    if (options.auto === true) {
      const requestedId = typeof sessionIdInput === 'string' ? sessionIdInput.trim() : ''
      const last = this.autoLastAt.get(requestedId) ?? 0
      const nowMs = this.now()
      if (nowMs - last < AUTO_MIN_INTERVAL_MS) {
        // A duplicated turn-end event within the debounce window: no work, no cloud.
        const bundle = this.readBundle(requestedId)
        return {
          status: 'unchanged',
          sessionId: bundle.canonicalId,
          title: bundle.title,
          relPath: null,
          fileName: null,
          bytes: 0,
          model: this.model,
          cloudCalls: 0,
        }
      }
      this.autoLastAt.set(requestedId, nowMs)
    }

    const bundle = this.readBundle(sessionIdInput)
    const base: DistillOutcome = {
      status: 'skipped_trivial',
      sessionId: bundle.canonicalId,
      title: bundle.title,
      relPath: null,
      fileName: null,
      bytes: 0,
      model: this.model,
      cloudCalls: 0,
    }
    if (!this.isSubstantive(bundle.events)) return base

    const sourceHash = sha256Buffer(bundle.rawEvents)
    const owned = this.listOwnedNotes().find(note => note.sessionId === bundle.canonicalId) ?? null
    if (!options.force && owned) {
      const currentFm = parseNoteFrontmatter(readFileSync(owned.absPath, 'utf8'))
      if (currentFm['zhixu-source-hash'] === sourceHash) {
        return {
          ...base,
          status: 'unchanged',
          relPath: owned.relPath,
          fileName: basename(owned.absPath),
          bytes: statSync(owned.absPath).size,
        }
      }
    }

    const transcript = buildColdStartSummary(bundle.events, INPUT_BUDGET_CHARS)
    const day = beijingDay(bundle.updatedAt || this.now())
    const { content: rawBody, target: generatedTarget, usage } = await this.generateBody(bundle.title, day, transcript)
    if (usage !== undefined && !generatedTarget.local) this.onUsage?.(usage)
    const body = sanitizeDistillBody(rawBody)
    if (body.length < 20) throw new ShellError('distill_failed', '沉淀内容过短或格式异常，请重试')

    const nowMs = this.now()
    const markdown = buildDistillMarkdown({
      title: bundle.title,
      sessionId: bundle.canonicalId,
      createdAt: bundle.createdAt,
      updatedAt: bundle.updatedAt,
      model: generatedTarget.model,
      sourceHash,
      body,
      now: nowMs,
    })

    // User-edit protection: if the owned body no longer matches its recorded
    // hash, never overwrite it — write a new additive sibling file instead.
    const userEdited = !!owned && !!owned.bodyHash && owned.bodyHash !== sha256Text(owned.body)
    let absPath: string
    let relPath: string
    let status: DistillStatus
    let reason: 'user_edited' | undefined
    if (owned && !userEdited) {
      absPath = owned.absPath
      relPath = owned.relPath
      status = 'updated'
    } else {
      const dir = join(this.vaultRoot, DISTILL_DIR)
      mkdirSync(dir, { recursive: true })
      const stem = safeNoteStem(bundle.title)
      let fileName = `${day}-${stem}-${bundle.canonicalId.slice(0, 8)}.md`
      absPath = join(dir, fileName)
      if (existsSync(absPath)) {
        fileName = `${day}-${stem}-${bundle.canonicalId.slice(0, 8)}-${nowMs.toString(36).slice(-5)}.md`
        absPath = join(dir, fileName)
      }
      relPath = `${DISTILL_DIR}/${fileName}`
      status = 'created'
      if (userEdited) reason = 'user_edited'
    }

    await atomicWriteFile(absPath, markdown)
    const bytes = Buffer.byteLength(markdown, 'utf8')

    // The new/changed note joins the derived index immediately; embeddings
    // backfill asynchronously exactly like reindex-triggered documents.
    try {
      this.index.indexDocument(relPath)
      void this.index.backfillEmbeddings().catch(() => {
        // semantic layer degrades on its own; keyword index is already fresh
      })
    } catch (error) {
      // Indexing failure must not invalidate the durable Markdown artifact.
      console.error('[zhixu-ling] distill: note written but indexing failed:', error instanceof Error ? error.message : error)
    }

    return {
      status,
      sessionId: bundle.canonicalId,
      title: bundle.title,
      relPath,
      fileName: basename(absPath),
      bytes,
      model: generatedTarget.model,
      ...(reason ? { reason } : {}),
      cloudCalls: 1,
    }
  }

  /** Start the serial batch job; returns started=false when one is already running. */
  startDistillAll(options: { force?: boolean } = {}): { started: boolean; job: DistillJobState } {
    if (this.job.running) return { started: false, job: this.getJob() }
    this.job = idleJob()
    this.job.running = true
    this.job.startedAt = this.now()
    const force = options.force === true
    void this.runAll(force)
      .catch(error => {
        this.job.error = error instanceof Error ? error.message : String(error)
      })
      .finally(() => {
        this.job.running = false
        this.job.finishedAt = this.now()
      })
    return { started: true, job: this.getJob() }
  }

  private recordOutcome(outcome: DistillJobOutcome): void {
    this.job.outcomes.push(outcome)
    if (outcome.status === 'created') this.job.created += 1
    else if (outcome.status === 'updated') this.job.updated += 1
    else if (outcome.status === 'failed') this.job.failed += 1
    else this.job.skipped += 1
  }

  private peekTitle(sessionDirName: string): string {
    try {
      const meta = JSON.parse(readFileSync(join(this.sessionsRoot, sessionDirName, 'meta.json'), 'utf8')) as {
        title?: unknown
        id?: unknown
      }
      if (typeof meta.title === 'string' && meta.title.trim()) return meta.title.trim()
      if (typeof meta.id === 'string' && meta.id.trim()) return meta.id.trim()
    } catch {
      // fall through to directory name
    }
    return sessionDirName
  }

  private async runAll(force: boolean): Promise<void> {
    const ids: string[] = []
    if (existsSync(this.sessionsRoot)) {
      for (const entry of readdirSync(this.sessionsRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && existsSync(join(this.sessionsRoot, entry.name, 'events.jsonl'))) {
          ids.push(entry.name)
        }
      }
    }
    ids.sort()
    this.job.total = ids.length
    for (const id of ids) {
      if (this.stopped) break
      this.job.currentSessionId = id
      this.job.currentTitle = this.peekTitle(id)
      try {
        const outcome = await this.distillSession(id, { force })
        this.recordOutcome(outcome)
      } catch (error) {
        this.recordOutcome({
          status: 'failed',
          sessionId: id,
          title: this.job.currentTitle,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      this.job.done += 1
    }
    this.job.currentSessionId = null
    this.job.currentTitle = ''
  }
}
