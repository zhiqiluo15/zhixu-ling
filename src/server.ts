import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { dirname, extname, isAbsolute, join } from 'node:path'
import { WebSocketServer, WebSocket } from 'ws'
import { collectDeepSeekKeys, fetchBalances, type BalancesResult } from './billing.ts'
import { PermissionAuditLog } from './audit.ts'
import { ROOT, patchConfigFile, rotateToken, savePermissionMode, type GatewayConfig, type PermissionMode } from './config.ts'
import { clearApiKey, clearProviderKey, getCredentialStatus, saveApiKey, saveProviderKey } from './credentials.ts'
import { restrictDataDirAcl } from './data-acl.ts'
import { ShellError } from './errors.ts'
import { openExternalNative, openVaultDocumentNative, revealPathInExplorer, validateExternalUrl } from './external-open.ts'
import type { LingFeature } from './features.ts'
import { checkInstallIntegrity } from './install-integrity.ts'
import {
  KnowledgeIndex,
  KnowledgeFileError,
  answerKnowledge,
  assessGrounding,
  documentRelPath,
  hasStrongSemanticGrounding,
  knowledgeBoundaryGuidance,
  type KnowledgeHit,
} from './knowledge.ts'
import { OllamaEmbeddingProvider, type EmbeddingProvider } from './embeddings.ts'
import { DistillService, DISTILL_DIR } from './distill.ts'
import { pickDirectoryNative } from './directory-picker.ts'
import {
  GATEWAY_RESTART_EXIT_CODE,
  GATEWAY_RESTART_RELOAD_DELAY_MS,
  type ClientMessage,
  type ServerMessage,
  type StoredEvent,
} from './protocol.ts'
import { SessionManager } from './session-manager.ts'
import { SessionStore } from './store.ts'
import { checkForUpdates } from './update-check.ts'
import { removeLegacyOverlays } from './identity.ts'
import { UsageLedger } from './usage-ledger.ts'
import {
  createWorkspaceEntry,
  deleteWorkspaceEntry,
  listWorkspaceDirectory,
  mediaPreviewKind,
  readWorkspaceFile,
  renameWorkspaceEntry,
  resolveWorkspaceFile,
  writeWorkspaceFile,
  WorkspaceFilesError,
} from './workspace-files.ts'
import { MediaTokenVault, serveLocalMedia } from './media-stream.ts'
import { MODEL_ID_ALIASES } from './model-options.ts'
import { resolveAppVersion } from './version.ts'
import {
  runKnowledgeHealth,
  type KnowledgeHealthOptions,
  type KnowledgeHealthReport,
} from './knowledge-health.ts'
import { buildCapabilitiesStatus, scanSkillCatalog, BUILTIN_CAPABILITIES, MCP_SERVER_CATALOG, type McpProbeState } from './capabilities.ts'
import { probeMcpServer, callMcpReadOnlyTool, toProductGuideText } from './mcp-probe.ts'
import { SpeechService, maxSpeechSecondsForPayload } from './speech.ts'
import { TtsService, TTS_VOICES, isSupportedTtsVoice } from './tts.ts'

export interface GatewayDeps {
  pickDirectory?: (initialPath?: string) => Promise<string | null>
  fetchBalances?: (dotenvPath: string, credentialsPath?: string) => Promise<BalancesResult>
  /** Test seam for update.json requests. */
  fetchUpdate?: typeof fetch
  /** Test seam for opening allow-listed external URLs in the default browser. */
  openExternal?: (url: string) => Promise<void>
  /** Test seam for the knowledge RAG chat-completions call (never hits the network in tests). */
  knowledgeFetch?: typeof fetch
  /** Test seam for distillation cloud calls; falls back to knowledgeFetch then global fetch. */
  distillFetch?: typeof fetch
  /**
   * 知识库向量提供方注入：显式 null = 关闭语义层（测试默认）；undefined = 按 config
   * 创建本机 Ollama provider；传入 fake = 单测确定性向量。
   */
  knowledgeEmbeddings?: EmbeddingProvider | null
  /**
   * Test seam for opening a validated vault note. Defaults to the Obsidian-aware
   * vault opener (obsidian:// deep link → system association → Explorer reveal).
   */
  openDocument?: (absPath: string, relPath: string) => Promise<void> | void
  /** Test seam for knowledge health scan/apply; defaults to spawning `scripts/knowledge-health.mjs`. */
  knowledgeHealth?: (options: KnowledgeHealthOptions) => Promise<KnowledgeHealthReport>
  /** Test seam for local Ollama model tags shown as datalist suggestions. */
  listLocalModels?: () => Promise<string[]>
  /** Production seam for graceful gateway self-restart under the Rust supervisor. */
  requestGatewayRestart?: (info: { exitCode: number; reason: string }) => void | Promise<void>
  /** 已加载的特性扩展（必传，由入口 `await loadFeatures()` 提供；无特性时传空数组；测试可注入）。 */
  features: readonly LingFeature[]
  /** D62 本地语音转写服务；测试可注入带假识别器的实例（不触本机模型/原生模块）。 */
  speech?: SpeechService
  /** D63 对话朗读合成服务；测试可注入假合成器（不触 Edge 网络）。 */
  tts?: TtsService
  /** 透传给特性扩展的依赖袋（如 fetchAmap / detectLocation 测试探针）。 */
  [key: string]: unknown
}

/** Single source is package.json (`resolveAppVersion`); desktop/NSIS keep their own copies. */
export const GATEWAY_VERSION = resolveAppVersion()
const AUTH_TIMEOUT_MS = 5_000
/** Cloud model used for grounded "ask history" answers; override only for tests. */
const KNOWLEDGE_ANSWER_MODEL = process.env.ZHIXU_LING_KNOWLEDGE_MODEL || 'deepseek-flash'
/** Local Ollama generation is slower than cloud flash on laptop GPUs; widen timeouts. */
const LOCAL_DISTILL_TIMEOUT_MS = 300_000
const LOCAL_ASK_TIMEOUT_MS = 180_000

export interface Gateway {
  port: number
  url: string
  token: string
  config: GatewayConfig
  manager: SessionManager
  server: Server
  close(): Promise<void>
}

interface ClientState {
  id: number
  ws: WebSocket
  authed: boolean
  authTimer: NodeJS.Timeout | null
}

/** Point out clear-text debug logs left behind after rawLog was turned off. */
function warnLegacyRawLogs(config: GatewayConfig): void {
  if (config.rawLog !== 'off') return
  const sessionsRoot = join(config.dataDir, 'sessions')
  if (!existsSync(sessionsRoot)) return
  let leftovers = 0
  try {
    for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      for (const name of readdirSync(join(sessionsRoot, entry.name))) {
        if (name === 'raw.jsonl' || name.startsWith('raw.jsonl.')) leftovers++
      }
    }
  } catch {
    return
  }
  if (leftovers > 0) {
    console.log(
      `[zhixu-ling] rawLog is off but ${leftovers} legacy raw.jsonl file(s) remain under ${sessionsRoot}; remove them manually when debugging is done`,
    )
  }
}

function tokenMatches(expected: string, provided: string): boolean {
  const a = createHash('sha256').update(expected).digest()
  const b = createHash('sha256').update(provided).digest()
  return timingSafeEqual(a, b)
}

/** Wire shape for knowledge.search: snippets + metadata only; full text stays server-side for ask. */
function publicKnowledgeHit(hit: KnowledgeHit) {
  return {
    id: hit.id,
    sessionId: hit.sessionId,
    title: hit.title,
    ts: hit.ts,
    kind: hit.kind,
    chunkIndex: hit.chunkIndex,
    score: hit.score,
    snippet: hit.snippet,
    /** Vault-relative path for document hits; empty for conversation hits. */
    path: hit.kind === 'document' ? documentRelPath(hit.sessionId) : '',
    /** True for app-generated distillation notes (UI shows a 沉淀 badge). */
    distilled: hit.origin === 'distilled',
  }
}

export async function createGateway(
  config: GatewayConfig,
  manager: SessionManager | undefined,
  deps: GatewayDeps,
): Promise<Gateway> {
  const features = deps.features
  const pickDirectory = deps.pickDirectory ?? pickDirectoryNative
  const openExternal = deps.openExternal ?? ((url: string) => openExternalNative(url, [], features))
  const speech = deps.speech ?? new SpeechService({
    modelDir: config.speechModelDir,
    maxAudioSeconds: maxSpeechSecondsForPayload(config.maxWsPayloadBytes),
  })
  const tts = deps.tts ?? new TtsService({ cacheDir: join(config.dataDir, 'tts-cache') })

  const getBalances =
    deps.fetchBalances ??
    ((dotenvPath: string, credentialsPath?: string) => fetchBalances(dotenvPath, fetch, credentialsPath))
  const store = new SessionStore(config.dataDir)
  const usage = new UsageLedger(config.dataDir, config.pricing)
  const dataAcl = restrictDataDirAcl(config.dataDir)
  if (dataAcl === 'failed') {
    console.error('[zhixu-ling] failed to restrict data directory ACL:', config.dataDir)
  } else if (dataAcl === 'partial') {
    console.error('[zhixu-ling] data directory ACL partially restricted (some children failed to reset):', config.dataDir)
  }
  // Derived session-knowledge index (rebuildable from data/sessions) plus the
  // read-only app vault. A failure to open node:sqlite/FTS5 degrades only the
  // knowledge tab; chat/export keep working.
  let knowledge: KnowledgeIndex | null = null
  // Phase 2 distillation writer/job; created together with the index, null when unavailable.
  let distill: DistillService | null = null

  /**
   * Resolve the active generator (distillation + grounded ask) on every call so
   * the configure hot-switch takes effect immediately: local Ollama reuses the
   * embedding base URL (OpenAI-compatible /v1, placeholder bearer); otherwise
   * the DeepSeek credential file supplies key/baseUrl for the cloud model.
   */
  const resolveKnowledgeGenerator = (): {
    local: boolean
    model: string
    apiKey: string
    baseUrl: string
    timeoutMs: number
  } => {
    if (config.knowledgeLocalGeneration) {
      const ollamaRoot = config.knowledgeEmbeddings.baseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '')
      return {
        local: true,
        model: config.knowledgeLocalModel,
        apiKey: 'ollama-local',
        baseUrl: `${ollamaRoot}/v1`,
        timeoutMs: LOCAL_DISTILL_TIMEOUT_MS,
      }
    }
    const credential = collectDeepSeekKeys(config.dotenvPath, config.credentialsPath)[0]
    return {
      local: false,
      model: KNOWLEDGE_ANSWER_MODEL,
      apiKey: credential?.key ?? '',
      baseUrl: credential?.baseUrl ?? '',
      timeoutMs: 90_000,
    }
  }

  let localModelsCache: { at: number; models: string[] } = { at: 0, models: [] }
  /** Best-effort Ollama tag discovery for the local-model datalist (60s cache, short timeout). */
  const getLocalModels = async (): Promise<string[]> => {
    if (deps.listLocalModels) return await deps.listLocalModels()
    if (deps.knowledgeEmbeddings === null || !config.knowledgeEmbeddings.enabled) return []
    const now = Date.now()
    if (now - localModelsCache.at < 60_000) return localModelsCache.models
    const root = config.knowledgeEmbeddings.baseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '')
    try {
      const response = await fetch(`${root}/api/tags`, { signal: AbortSignal.timeout(1200) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const payload = await response.json() as { models?: Array<{ name?: string }> }
      const models = Array.isArray(payload.models)
        ? [...new Set(payload.models.map(model => (typeof model?.name === 'string' ? model.name : '')).filter(Boolean))].sort()
        : []
      localModelsCache = { at: now, models }
      return models
    } catch {
      localModelsCache = { at: now, models: [] }
      return []
    }
  }

  /** Shared status payload: index stats + distill settings surfaced to the UI. */
  const knowledgeStatusData = (): Record<string, unknown> => {
    const generator = resolveKnowledgeGenerator()
    return {
      ...(knowledge as KnowledgeIndex).stats(),
      model: generator.model,
      generator: generator.local ? 'local' : 'cloud',
      localGeneration: config.knowledgeLocalGeneration,
      localModel: config.knowledgeLocalModel,
      autoDistill: config.knowledgeAutoDistill,
      askIncludeDistilled: config.knowledgeAskIncludeDistilled,
      distillDir: DISTILL_DIR,
    }
  }

  /**
   * 按需增量刷新索引：knowledge.status/search/ask 与启动后台共用。
   * reindexAll 按 mtime+size 跳过未变源，在个人库规模下只是轻量元数据扫描；
   * 新增 chunks 的向量回填异步 best-effort。扫描整体失败时退回当前 stats，
   * 不让知识库刷新阻断检索本身。
   */
  const refreshKnowledgeIndex = (): void => {
    if (!knowledge) return
    try {
      knowledge.reindexAll()
      void knowledge.backfillEmbeddings().catch(() => {
        // Ollama/向量层异常时 semantic 状态自行降级，关键词检索仍可用。
      })
    } catch (error) {
      console.error('[zhixu-ling] knowledge incremental refresh failed:', error instanceof Error ? error.message : error)
    }
  }

  try {
    // 测试可显式注入 null/fake；未注入时按配置创建本机 Ollama provider（构造不联网，
    // 只在回填/查询时调用，Ollama 缺失会 best-effort 降级回关键词检索）。
    const embeddingProvider: EmbeddingProvider | null =
      deps.knowledgeEmbeddings === undefined
        ? config.knowledgeEmbeddings.enabled
          ? new OllamaEmbeddingProvider({
              baseUrl: config.knowledgeEmbeddings.baseUrl,
              model: config.knowledgeEmbeddings.model,
            })
          : null
        : deps.knowledgeEmbeddings
    knowledge = new KnowledgeIndex(join(config.dataDir, 'knowledge', 'knowledge.db'), join(config.dataDir, 'sessions'), {
      vaultRoot: config.knowledgeVaultDir,
      embeddings: embeddingProvider,
    })
    // 启动后先增量扫描（网关关机期间可能新增会话/笔记），再后台补齐向量；
    // 放在 setImmediate 不阻塞监听，单源损坏已在 reindexAll 内部隔离。
    const knowledgeOnStartup = knowledge
    setImmediate(() => {
      try {
        knowledgeOnStartup.reindexAll()
        void knowledgeOnStartup.backfillEmbeddings().catch(() => {
          // 语义层 best-effort：失败降级为纯关键词检索，不影响网关。
        })
      } catch (error) {
        console.error('[zhixu-ling] knowledge startup refresh failed:', error instanceof Error ? error.message : error)
      }
    })
    // Phase 2: conversation → Markdown distillation into <vault>/对话沉淀.
    distill = new DistillService({
      sessionsRoot: join(config.dataDir, 'sessions'),
      vaultRoot: config.knowledgeVaultDir,
      index: knowledge,
      model: KNOWLEDGE_ANSWER_MODEL,
      fetchImpl: deps.distillFetch ?? deps.knowledgeFetch ?? fetch,
      onUsage: sample => {
        usage.record(`distill:${randomUUID()}`, { ...sample, source: 'distill' }, Date.now())
      },
      resolveTarget: () => {
        const generator = resolveKnowledgeGenerator()
        return {
          model: generator.model,
          key: generator.apiKey,
          baseUrl: generator.baseUrl,
          local: generator.local,
          timeoutMs: generator.timeoutMs,
        }
      },
    })
  } catch (error) {
    console.error('[zhixu-ling] knowledge index unavailable:', error instanceof Error ? error.message : error)
  }

  warnLegacyRawLogs(config)
  for (const name of removeLegacyOverlays(config.dataDir)) {
    console.log(`[zhixu-ling] removed legacy DSH-era overlay data/${name} (智灵只接智序，内置身份改走 host-prompt.json)`)
  }  const installIntegrity = checkInstallIntegrity(ROOT)
  if (installIntegrity.status === 'modified') {
    const changed = [
      ...installIntegrity.modified,
      ...installIntegrity.missing.map(file => `${file}(missing)`),
      ...installIntegrity.extra.map(file => `${file}(added)`),
    ]
    console.error(
      `[zhixu-ling] local program files differ from install-manifest (DIY/custom build): ${changed.slice(0, 12).join(', ')}` +
        (changed.length > 12 ? ` …(+${changed.length - 12})` : ''),
    )
  } else if (installIntegrity.status === 'invalid') {
    console.error(`[zhixu-ling] install-manifest invalid: ${installIntegrity.detail ?? 'unknown'}`)
  }
  let port = config.port
  let clients = new Map<number, ClientState>()
  let clientSeq = 0
  /** Last UI theme reported by the page; the desktop shell reads it from /health to tint the native title bar. */
  let uiTheme: 'warm' | 'cool' | null = null

  const recordUsage = (sessionId: string, entry: StoredEvent): void => {
    if (entry.event.type !== 'telemetry') return
    const event = entry.event
    // The shell event seq is unique per session even after an upstream cold start resets turn/step.
    const key = `${sessionId}:seq${entry.seq}`
    usage.record(key, {
      model: event.model,
      inputTokens: event.inputTokens,
      outputTokens: event.outputTokens,
      cacheReadTokens: event.cacheReadTokens,
      cacheWriteTokens: event.cacheWriteTokens,
      ...(event.cacheWrite5mTokens === undefined ? {} : { cacheWrite5mTokens: event.cacheWrite5mTokens }),
      ...(event.cacheWrite1hTokens === undefined ? {} : { cacheWrite1hTokens: event.cacheWrite1hTokens }),
      ...(event.reasoningTokens === undefined ? {} : { reasoningTokens: event.reasoningTokens }),
      source: 'session',
    }, entry.ts)
  }

  const audit = new PermissionAuditLog(config.dataDir, {
    onError: message => console.error(`[zhixu-ling] ${message}`),
  })
  const sessions = manager ?? new SessionManager({
    config,
    store,
    emit: (sessionId, entry) => {
      recordUsage(sessionId, entry)
      broadcastEvent(sessionId, entry)
    },
    features,
    audit,
  })

  function authenticatedCount(): number {
    let count = 0
    for (const client of clients.values()) if (client.authed) count++
    return count
  }

  function sendTo(client: ClientState, message: ServerMessage): void {
    if (client.ws.readyState !== WebSocket.OPEN) return
    try {
      client.ws.send(JSON.stringify(message))
    } catch {
      // Socket closed between the readiness check and send.
    }
  }

  function broadcast(message: ServerMessage): void {
    for (const client of clients.values()) {
      if (client.authed) sendTo(client, message)
    }
  }

  function broadcastEvent(sessionId: string, entry: StoredEvent): void {
    broadcast({ type: 'event', sessionId, seq: entry.seq, ts: entry.ts, event: entry.event })
  }

  function allowedOrigins(): Set<string> {
    if (config.allowedOrigins && config.allowedOrigins.length > 0) return new Set(config.allowedOrigins)
    return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`])
  }

  function allowedHosts(): Set<string> {
    const hosts = new Set<string>()
    for (const name of ['127.0.0.1', 'localhost', '[::1]']) {
      hosts.add(name)
      hosts.add(`${name}:${port}`)
    }
    return hosts
  }

  function requestAllowed(req: IncomingMessage): boolean {
    const host = (req.headers.host ?? '').toLowerCase()
    return allowedHosts().has(host)
  }

  function upgradeAllowed(req: IncomingMessage): boolean {
    if (!requestAllowed(req)) return false
    const origin = req.headers.origin
    if (typeof origin !== 'string' || origin.length === 0) return false
    return allowedOrigins().has(origin)
  }

  function sendJson(res: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    res.end(payload)
  }

  /**
   * The page carries the gateway token, so only serve it to a top-level document navigation.
   * Fetch-metadata headers are absent for non-browser clients (curl, scripts); those are allowed
   * because a local process can read `data/token` anyway — this only blocks cross-site embedding.
   */
  function navigationAllowed(req: IncomingMessage): boolean {
    const dest = req.headers['sec-fetch-dest']
    const mode = req.headers['sec-fetch-mode']
    const site = req.headers['sec-fetch-site']
    if (typeof dest === 'string' && dest !== 'document') return false
    if (typeof mode === 'string' && mode !== 'navigate') return false
    if (typeof site === 'string' && site !== 'none' && site !== 'same-origin') return false
    return true
  }

  function featureAssetNames(): Set<string> {
    const names = new Set<string>()
    for (const feature of features) {
      for (const name of feature.gateway?.webAssets ?? []) {
        if (/^[A-Za-z0-9._-]+$/.test(name)) names.add(name)
      }
    }
    return names
  }

  function featureAssetTags(): string {
    const tags: string[] = []
    for (const name of featureAssetNames()) {
      if (name.endsWith('.css')) tags.push(`<link rel="stylesheet" href="/assets/features/${name}">`)
      else if (name.endsWith('.js')) tags.push(`<script src="/assets/features/${name}"></script>`)
    }
    return tags.join('\n')
  }

  function serveIndex(res: ServerResponse): void {
    const indexPath = join(ROOT, 'web', 'index.html')
    if (!existsSync(indexPath)) {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('web UI not built yet')
      return
    }
    const nonce = randomBytes(16).toString('base64')
    // Escape `<`, `>` and `&` so a custom token can never close the inline script element.
    const tokenJson = JSON.stringify(config.token)
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026')
    const html = readFileSync(indexPath, 'utf8')
      .replaceAll('__CSP_NONCE__', nonce)
      .replace('__TOKEN_JSON__', () => tokenJson)
      .replace('<!-- __FEATURE_ASSETS__ -->', () => featureAssetTags())
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy':
        `default-src 'self'; base-uri 'none'; object-src 'none'; form-action 'none'; ` +
        `connect-src 'self' ws://127.0.0.1:* ws://localhost:*; img-src 'self' data:; ` +
        `media-src 'self' blob:; ` +
        `style-src 'self' 'nonce-${nonce}'; script-src 'self' 'nonce-${nonce}'; frame-ancestors 'none'`,
    })
    res.end(html)
  }

  // D60：音视频签名流式播放令牌库（WS media.sign 签发，/local-media 校验）。
  const mediaTokens = new MediaTokenVault()

  const server = createServer((req, res) => {
    if (!requestAllowed(req)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('forbidden host')
      return
    }
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`)
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET' })
      res.end()
      return
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (!navigationAllowed(req)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('forbidden navigation')
        return
      }
      serveIndex(res)
      return
    }
    if (url.pathname.startsWith('/assets/features/')) {
      const name = url.pathname.slice('/assets/features/'.length)
      const assetPath = join(ROOT, 'web', 'features', name)
      if (!featureAssetNames().has(name) || !existsSync(assetPath)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
        return
      }
      const contentType = name.endsWith('.css')
        ? 'text/css; charset=utf-8'
        : name.endsWith('.js')
          ? 'text/javascript; charset=utf-8'
          : 'application/octet-stream'
      res.writeHead(200, {
        'content-type': contentType,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      res.end(readFileSync(assetPath))
      return
    }
    const featureRoute = features
      .flatMap(feature => feature.gateway?.http ?? [])
      .find(route => route.path === url.pathname)
    if (featureRoute) {
      void Promise.resolve(
        featureRoute.handle({ config, url, req, res, deps }),
      ).catch(error => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
          res.end(error instanceof Error ? error.message : String(error))
        }
      })
      return
    }
    if (url.pathname === '/api/export') {
      // Authenticated one-click Markdown download. The embedded WebView2 silently drops
      // in-page blob:-anchor downloads without a host DownloadStarting handler, so the
      // reliable path is a same-origin GET with Content-Disposition: attachment.
      const providedToken = url.searchParams.get('token') ?? ''
      if (!providedToken || !tokenMatches(config.token, providedToken)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('forbidden')
        return
      }
      const sessionId = url.searchParams.get('session') ?? ''
      const includeTools = url.searchParams.get('tools') === '1'
      try {
        const file = sessions.exportSession(sessionId, includeTools)
        const asciiName = file.fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
        res.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(file.markdown)
      } catch (error) {
        const code = (error as { code?: string }).code
        const status = code === 'session_not_found' ? 404 : code === 'bad_title' || code === 'bad_query' ? 400 : 500
        sendJson(res, status, { ok: false, error: { code: code ?? 'export_failed', message: error instanceof Error ? error.message : String(error) } })
      }
      return
    }
    if (url.pathname === '/local-media') {
      serveLocalMedia(req, res, url, mediaTokens)
      return
    }
    if (url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        sessions: sessions.listSessions().length,
        theme: uiTheme,
        dataAcl,
        installIntegrity: installIntegrity.status,
      })
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
  })

  const wss = new WebSocketServer({ noServer: true, maxPayload: config.maxWsPayloadBytes })

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!upgradeAllowed(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, ws => {
      wss.emit('connection', ws, req)
    })
  })

  // 能力中心的 MCP 探测缓存：按 server 名保存最近一次握手结果；inflight 去重并发探测。
  const mcpProbeCache = new Map<string, McpProbeState>()
  const mcpProbeInflight = new Map<string, Promise<McpProbeState>>()

  async function refreshMcpProbes(): Promise<void> {
    await Promise.all(config.mcpServers.map(server => {
      const running = mcpProbeInflight.get(server.name)
      if (running) return running
      mcpProbeCache.set(server.name, { status: 'probing' })
      const job = probeMcpServer(server)
        .then(state => {
          mcpProbeCache.set(server.name, state)
          return state
        })
        .finally(() => { mcpProbeInflight.delete(server.name) })
      mcpProbeInflight.set(server.name, job)
      return job
    }))
  }

  async function handleMessage(client: ClientState, msg: ClientMessage): Promise<void> {
    const reqId = typeof msg.reqId === 'string' ? msg.reqId : null
    try {
      switch (msg.type) {
        case 'ping':
          sendTo(client, { type: 'pong' })
          return
        case 'session.create': {
          const data = await sessions.createSession(msg.workspace)
          sendTo(client, { type: 'result', reqId, ok: true, data })
          return
        }
        case 'session.list': {
          sendTo(client, { type: 'result', reqId, ok: true, data: { sessions: sessions.listSessions() } })
          return
        }
        case 'session.search': {
          sendTo(client, { type: 'result', reqId, ok: true, data: sessions.searchSessions(msg.query) })
          return
        }
        case 'session.export': {
          sendTo(client, { type: 'result', reqId, ok: true, data: sessions.exportSession(msg.sessionId, msg.includeTools) })
          return
        }
        case 'session.exportSave': {
          sendTo(client, {
            type: 'result',
            reqId,
            ok: true,
            data: sessions.exportSessionToDisk(msg.sessionId, { includeTools: msg.includeTools, reveal: msg.reveal }),
          })
          return
        }
        case 'exportDir.get': {
          sendTo(client, { type: 'result', reqId, ok: true, data: sessions.resolveExportDir() })
          return
        }
        case 'exportDir.set': {
          sendTo(client, { type: 'result', reqId, ok: true, data: sessions.setExportDir(msg.path) })
          return
        }
        case 'exportDir.open': {
          sendTo(client, { type: 'result', reqId, ok: true, data: sessions.openExportDir() })
          return
        }
        case 'speech.status': {
          sendTo(client, { type: 'result', reqId, ok: true, data: speech.status() })
          return
        }
        case 'speech.transcribe': {
          if (typeof msg.audioBase64 !== 'string' || !msg.audioBase64) {
            throw new ShellError('bad_request', '缺少音频数据')
          }
          sendTo(client, { type: 'result', reqId, ok: true, data: await speech.transcribeWavBase64(msg.audioBase64) })
          return
        }
        case 'speech.synthesize': {
          if (typeof msg.text !== 'string' || !msg.text.trim()) {
            throw new ShellError('bad_request', '缺少朗读文本')
          }
          let voice = config.ttsVoice
          if (msg.voice !== undefined) {
            if (typeof msg.voice !== 'string' || !isSupportedTtsVoice(msg.voice)) {
              throw new ShellError('bad_request', `不支持的朗读音色：${String(msg.voice)}`)
            }
            voice = msg.voice
          }
          sendTo(client, { type: 'result', reqId, ok: true, data: await tts.synthesize(msg.text, voice) })
          return
        }
        case 'tts.status': {
          sendTo(client, {
            type: 'result',
            reqId,
            ok: true,
            data: { autoRead: config.ttsAutoRead, voice: config.ttsVoice, voices: TTS_VOICES },
          })
          return
        }
        case 'tts.configure': {
          if (msg.autoRead === undefined && msg.voice === undefined) {
            throw new ShellError('bad_request', '缺少要修改的语音朗读配置')
          }
          if (msg.autoRead !== undefined && typeof msg.autoRead !== 'boolean') {
            throw new ShellError('bad_config', 'autoRead 必须是布尔值')
          }
          let voice: string | undefined
          if (msg.voice !== undefined) {
            if (typeof msg.voice !== 'string' || !isSupportedTtsVoice(msg.voice)) {
              throw new ShellError('bad_config', '不支持的朗读音色')
            }
            voice = msg.voice
          }
          const patch: Record<string, boolean | string> = {}
          if (typeof msg.autoRead === 'boolean') {
            config.ttsAutoRead = msg.autoRead
            patch.ttsAutoRead = msg.autoRead
          }
          if (voice) {
            config.ttsVoice = voice
            patch.ttsVoice = voice
          }
          patchConfigFile(config.configPath, patch)
          sendTo(client, {
            type: 'result',
            reqId,
            ok: true,
            data: { autoRead: config.ttsAutoRead, voice: config.ttsVoice, voices: TTS_VOICES },
          })
          return
        }
        case 'knowledge.status': {
          if (!knowledge || !distill) throw new ShellError('knowledge_unavailable', '本地知识库索引不可用（node:sqlite/FTS5 初始化失败）')
          // 打开知识库/刷新状态时按需增量扫描，避免网关长期运行后索引停在旧快照。
          refreshKnowledgeIndex()
          const localModels = await getLocalModels()
          sendTo(client, { type: 'result', reqId, ok: true, data: { ...knowledgeStatusData(), localModels } })
          return
        }
        case 'knowledge.reindex': {
          if (!knowledge || !distill) throw new ShellError('knowledge_unavailable', '本地知识库索引不可用（node:sqlite/FTS5 初始化失败）')
          knowledge.reindexAll({ force: msg.force === true })
          // 重建会清空旧向量，后台异步重新嵌入；不等它完成，WS 立即返回关键词索引状态。
          void knowledge.backfillEmbeddings()
          sendTo(client, { type: 'result', reqId, ok: true, data: knowledgeStatusData() })
          return
        }
        case 'knowledge.search': {
          if (!knowledge) throw new ShellError('knowledge_unavailable', '本地知识库索引不可用（node:sqlite/FTS5 初始化失败）')
          const query = typeof msg.query === 'string' ? msg.query.trim() : ''
          if (!query) throw new ShellError('bad_query', '请输入要检索的问题或关键词')
          if (query.length > 500) throw new ShellError('bad_query', '检索内容过长（最多 500 字）')
          refreshKnowledgeIndex()
          const limit = typeof msg.limit === 'number' && Number.isFinite(msg.limit) ? Math.trunc(msg.limit) : 10
          const hits = await knowledge.hybridSearch(query, limit)
          sendTo(client, { type: 'result', reqId, ok: true, data: { query, total: hits.length, hits: hits.map(publicKnowledgeHit) } })
          return
        }
        case 'knowledge.ask': {
          if (!knowledge) throw new ShellError('knowledge_unavailable', '本地知识库索引不可用（node:sqlite/FTS5 初始化失败）')
          const query = typeof msg.query === 'string' ? msg.query.trim() : ''
          if (query.length < 2) throw new ShellError('bad_query', '问题至少需要 2 个字符')
          if (query.length > 500) throw new ShellError('bad_query', '问题过长（最多 500 字）')
          refreshKnowledgeIndex()
          const includeDistilled = config.knowledgeAskIncludeDistilled
          // Exclude auto-distilled snapshots at recall time (not after ranking) so
          // they cannot crowd out raw sessions or curated cards; explicit search
          // still lists them as cards.
          const hits = await knowledge.hybridSearch(query, 10, { excludeDistilled: !includeDistilled })
          if (hits.length === 0) {
            if (!includeDistilled) {
              const probe = await knowledge.hybridSearch(query, 5)
              if (probe.some(hit => hit.origin === 'distilled')) {
                sendTo(client, {
                  type: 'result',
                  reqId,
                  ok: true,
                  data: {
                    answer: '相关内容目前只在应用自动整理的「对话沉淀」笔记里。为避免转述失真，自动沉淀默认不参与回答生成；可以直接在「知识库」搜索并打开原笔记查看。',
                    model: null,
                    sources: [],
                    tookMs: 0,
                    grounded: false,
                    reason: 'distilled_only',
                  },
                })
                return
              }
            }
            sendTo(client, {
              type: 'result',
              reqId,
              ok: true,
              data: { answer: '在历史会话和本地笔记中没有检索到相关片段。可以换个说法或关键词，或点「重建索引」刷新后再问。', model: null, sources: [], tookMs: 0, grounded: false, reason: 'no_hits' },
            })
            return
          }
          // Grounding gate: pure scaffolding questions or weak keyword coverage
          // get an honest scope boundary instead of a cloud-generated wandering answer.
          const grounding = assessGrounding(query, hits)
          // Semantic rescue (dev.8 real-machine fix): a zero-keyword-overlap
          // paraphrase question can fail keyword coverage yet have a confident
          // embedding hit. Only low_relevance is rescued; no_content_terms
          // greetings stay blocked so small talk never spends a cloud call.
          const semanticGrounded = !grounding.grounded
            && grounding.reason === 'low_relevance'
            && hasStrongSemanticGrounding(hits)
          if (!grounding.grounded && !semanticGrounded) {
            sendTo(client, {
              type: 'result',
              reqId,
              ok: true,
              data: {
                answer: knowledgeBoundaryGuidance(query, grounding.reason),
                model: null,
                sources: [],
                tookMs: 0,
                grounded: false,
                reason: grounding.reason,
                matchedTerms: grounding.matchedTerms.length,
                terms: grounding.terms.length,
              },
            })
            return
          }
          const generator = resolveKnowledgeGenerator()
          if (!generator.local && !generator.apiKey) {
            throw new ShellError('knowledge_no_key', '未找到 DeepSeek API Key，请先在「设置」中配置后再提问（纯检索仍可直接使用）；也可在「知识库」下方改用本机模型')
          }
          const started = Date.now()
          const answer = await answerKnowledge({
            query,
            hits,
            apiKey: generator.apiKey,
            baseUrl: generator.baseUrl,
            model: generator.model,
            fetchImpl: deps.knowledgeFetch ?? fetch,
            local: generator.local,
            timeoutMs: generator.local ? LOCAL_ASK_TIMEOUT_MS : 60_000,
          })
          if (answer.usage !== undefined && !generator.local) {
            usage.record(`ask:${randomUUID()}`, { ...answer.usage, source: 'ask' }, Date.now())
          }
          sendTo(client, { type: 'result', reqId, ok: true, data: { ...answer, tookMs: Date.now() - started, grounded: true } })
          return
        }
        case 'knowledge.openDocument': {
          if (!knowledge) throw new ShellError('knowledge_unavailable', '本地知识库索引不可用（node:sqlite/FTS5 初始化失败）')
          const relPath = typeof msg.path === 'string' ? msg.path : ''
          let absPath: string
          try {
            // 安全闸门：解析结果必须是 vault 内真实存在的普通 .md 文件，拒绝 ../、绝对路径与软链。
            absPath = knowledge.resolveDocumentPath(relPath)
          } catch (error) {
            if (error instanceof KnowledgeFileError) throw new ShellError(error.code, error.message)
            throw error
          }
          try {
            const opener = deps.openDocument ?? ((target: string) => openVaultDocumentNative(target, config.knowledgeVaultDir))
            await opener(absPath, relPath)
          } catch (error) {
            throw new ShellError('open_document_failed', error instanceof Error ? error.message : String(error))
          }
          sendTo(client, { type: 'result', reqId, ok: true, data: { ok: true, path: relPath.trim() } })
          return
        }
        case 'knowledge.distill': {
          if (!knowledge || !distill) throw new ShellError('knowledge_unavailable', '本地知识库索引不可用（node:sqlite/FTS5 初始化失败）')
          const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : ''
          // DistillService resolves/validates the id and throws bad_session_id/session_not_found.
          const outcome = await distill.distillSession(sessionId, { force: msg.force === true, auto: msg.auto === true })
          sendTo(client, { type: 'result', reqId, ok: true, data: outcome })
          return
        }
        case 'knowledge.distillAll': {
          if (!knowledge || !distill) throw new ShellError('knowledge_unavailable', '本地知识库索引不可用（node:sqlite/FTS5 初始化失败）')
          const generator = resolveKnowledgeGenerator()
          if (!generator.local && !generator.apiKey) {
            throw new ShellError('knowledge_no_key', '未找到 DeepSeek API Key，请先在「设置」中配置后再批量沉淀；也可在「知识库」下方改用本机模型')
          }
          const { started, job } = distill.startDistillAll({ force: msg.force === true })
          sendTo(client, { type: 'result', reqId, ok: true, data: { started, ...job } })
          return
        }
        case 'knowledge.distillStatus': {
          if (!distill) throw new ShellError('knowledge_unavailable', '本地知识库索引不可用（node:sqlite/FTS5 初始化失败）')
          sendTo(client, {
            type: 'result',
            reqId,
            ok: true,
            data: {
              ...distill.getJob(),
              autoDistill: config.knowledgeAutoDistill,
              askIncludeDistilled: config.knowledgeAskIncludeDistilled,
              localGeneration: config.knowledgeLocalGeneration,
              localModel: config.knowledgeLocalModel,
              generator: config.knowledgeLocalGeneration ? 'local' : 'cloud',
            },
          })
          return
        }
        case 'knowledge.health': {
          if (!knowledge) throw new ShellError('knowledge_unavailable', '本地知识库索引不可用（node:sqlite/FTS5 初始化失败）')
          if (msg.apply !== undefined && typeof msg.apply !== 'boolean') {
            throw new ShellError('bad_config', 'apply 必须是布尔值')
          }
          const runHealth = deps.knowledgeHealth ?? runKnowledgeHealth
          let report: KnowledgeHealthReport
          try {
            report = await runHealth({
              vaultDir: config.knowledgeVaultDir,
              userRoot: dirname(config.configPath),
              appRoot: ROOT,
              ollamaBaseUrl: config.knowledgeEmbeddings.baseUrl,
              model: config.knowledgeLocalModel,
              apply: msg.apply === true,
            })
          } catch (error) {
            throw new ShellError('knowledge_health_failed', error instanceof Error ? error.message : String(error))
          }
          // 写回后增量刷新索引（历史沉淀横幅/活卡片修改都会被重新切片索引）。
          if (msg.apply === true) {
            knowledge.reindexAll()
            void knowledge.backfillEmbeddings()
          }
          sendTo(client, { type: 'result', reqId, ok: true, data: report })
          return
        }
        case 'capabilities.status': {
          const skills = scanSkillCatalog({
            workspace: typeof msg.workspace === 'string' ? msg.workspace : undefined,
            dshHome: config.dshHome,
          })
          sendTo(client, {
            type: 'result',
            reqId,
            ok: true,
            data: buildCapabilitiesStatus(config.mcpServers, mcpProbeCache, skills),
          })
          return
        }
        case 'capabilities.probe': {
          await refreshMcpProbes()
          const skills = scanSkillCatalog({
            workspace: typeof msg.workspace === 'string' ? msg.workspace : undefined,
            dshHome: config.dshHome,
          })
          sendTo(client, {
            type: 'result',
            reqId,
            ok: true,
            data: buildCapabilitiesStatus(config.mcpServers, mcpProbeCache, skills),
          })
          return
        }
        case 'capabilities.toolContract': {
          const toolName = typeof msg.tool === 'string' ? msg.tool.trim() : ''
          if (!toolName) throw new ShellError('bad_request', '缺少工具名')
          const serverName = typeof msg.server === 'string' ? msg.server.trim() : ''
          const decl = serverName ? config.mcpServers.find(item => item.name === serverName) : undefined
          if (decl) {
            let state = mcpProbeCache.get(decl.name)
            if (!state || state.status !== 'ok') {
              state = await probeMcpServer(decl)
              mcpProbeCache.set(decl.name, state)
            }
            if (state.status !== 'ok') {
              throw new ShellError('mcp_unavailable', `插件 ${decl.name} 当前无法探测：${state.status === 'error' ? state.error : state.status}`)
            }
            const tool = state.tools.find(item => item.name === toolName)
            if (!tool) throw new ShellError('bad_request', `插件 ${decl.name} 未提供工具 ${toolName}`)
            sendTo(client, { type: 'result', reqId, ok: true, data: { source: 'mcp', server: decl.name, ...tool } })
            return
          }
          // 未指定 MCP server：在 7 个内置能力包的 provides 契约里查找（静态元信息，无 JSON schema）。
          const pack = BUILTIN_CAPABILITIES.find(candidate => candidate.tools.includes(toolName))
          if (!pack) throw new ShellError('bad_request', `未找到工具契约：${toolName}`)
          sendTo(client, {
            type: 'result',
            reqId,
            ok: true,
            data: {
              source: 'builtin',
              name: toolName,
              packId: pack.id,
              packName: pack.name,
              risk: pack.risk,
              description: pack.tagline,
              inputSchema: null,
            },
          })
          return
        }
        case 'capabilities.toolGuide': {
          const serverName = typeof msg.server === 'string' ? msg.server.trim() : ''
          const decl = config.mcpServers.find(item => item.name === serverName)
          if (!decl) throw new ShellError('bad_request', `未找到 MCP 插件：${serverName || '(空)'}`)
          const catalog = MCP_SERVER_CATALOG[decl.name]
          if (catalog?.guideText) {
            sendTo(client, {
              type: 'result',
              reqId,
              ok: true,
              data: { server: decl.name, tool: catalog.guideTool ?? null, text: catalog.guideText },
            })
            return
          }
          const guideTool = catalog?.guideTool
          if (!guideTool) throw new ShellError('bad_request', `插件 ${decl.name} 未登记只读说明书工具`)
          const rawText = await callMcpReadOnlyTool(decl, guideTool, {})
          const text = toProductGuideText(rawText)
          sendTo(client, { type: 'result', reqId, ok: true, data: { server: decl.name, tool: guideTool, text } })
          return
        }
        case 'knowledge.configure': {
          if (msg.autoDistill !== undefined && typeof msg.autoDistill !== 'boolean') {
            throw new ShellError('bad_config', 'autoDistill 必须是布尔值')
          }
          if (msg.askIncludeDistilled !== undefined && typeof msg.askIncludeDistilled !== 'boolean') {
            throw new ShellError('bad_config', 'askIncludeDistilled 必须是布尔值')
          }
          if (msg.localGeneration !== undefined && typeof msg.localGeneration !== 'boolean') {
            throw new ShellError('bad_config', 'localGeneration 必须是布尔值')
          }
          let localModel: string | undefined
          if (msg.localModel !== undefined) {
            if (
              typeof msg.localModel !== 'string'
              || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(msg.localModel.trim())
            ) {
              throw new ShellError('bad_config', '本机模型名称格式不正确（示例如 qwen3.5:4b）')
            }
            localModel = msg.localModel.trim()
          }
          const patch: Record<string, boolean | string> = {}
          if (typeof msg.autoDistill === 'boolean') {
            config.knowledgeAutoDistill = msg.autoDistill
            patch.knowledgeAutoDistill = msg.autoDistill
          }
          if (typeof msg.askIncludeDistilled === 'boolean') {
            config.knowledgeAskIncludeDistilled = msg.askIncludeDistilled
            patch.knowledgeAskIncludeDistilled = msg.askIncludeDistilled
          }
          if (typeof msg.localGeneration === 'boolean') {
            config.knowledgeLocalGeneration = msg.localGeneration
            patch.knowledgeLocalGeneration = msg.localGeneration
          }
          if (localModel !== undefined) {
            config.knowledgeLocalModel = localModel
            patch.knowledgeLocalModel = localModel
          }
          if (Object.keys(patch).length > 0) patchConfigFile(config.configPath, patch)
          sendTo(client, {
            type: 'result',
            reqId,
            ok: true,
            data: {
              autoDistill: config.knowledgeAutoDistill,
              askIncludeDistilled: config.knowledgeAskIncludeDistilled,
              localGeneration: config.knowledgeLocalGeneration,
              localModel: config.knowledgeLocalModel,
              generator: config.knowledgeLocalGeneration ? 'local' : 'cloud',
            },
          })
          return
        }
        case 'billing.balances': {
          const data = await getBalances(config.dotenvPath, config.credentialsPath)
          sendTo(client, { type: 'result', reqId, ok: true, data })
          return
        }
        case 'update.check': {
          try {
            const data = await checkForUpdates(config.updates, GATEWAY_VERSION, { fetchImpl: deps.fetchUpdate })
            sendTo(client, { type: 'result', reqId, ok: true, data })
          } catch (error) {
            throw new ShellError(
              'update_check_failed',
              error instanceof Error ? error.message : String(error),
            )
          }
          return
        }
        case 'update.preflight': {
          const runningSessions = sessions.runningSessions()
          sendTo(client, {
            type: 'result',
            reqId,
            ok: true,
            data: {
              safeToRestart: runningSessions.length === 0,
              busy: runningSessions.length > 0,
              runningCount: runningSessions.length,
              runningSessions,
              gatewayVersion: GATEWAY_VERSION,
              authenticatedClients: authenticatedCount(),
            },
          })
          return
        }
        case 'credentials.status': {
          sendTo(client, { type: 'result', reqId, ok: true, data: getCredentialStatus(config) })
          return
        }
        case 'credentials.save': {
          if (sessions.hasRunningSession()) {
            throw new ShellError('session_busy', '会话正在运行，请等待本轮结束或取消后再更换 API Key')
          }
          const provider = typeof msg.provider === 'string' && msg.provider.trim() ? msg.provider.trim() : 'deepseek'
          let saved
          try {
            saved = provider === 'deepseek'
              ? saveApiKey(config, msg.apiKey, msg.baseUrl)
              : saveProviderKey(config, provider, msg.apiKey)
          } catch (error) {
            throw new ShellError('bad_credentials', error instanceof Error ? error.message : String(error))
          }
          await sessions.recycleUpstreamsForCredentialChange()
          sendTo(client, { type: 'result', reqId, ok: true, data: saved })
          return
        }
        case 'credentials.clear': {
          if (sessions.hasRunningSession()) {
            throw new ShellError('session_busy', '会话正在运行，请等待本轮结束或取消后再清除 API Key')
          }
          const provider = typeof msg.provider === 'string' && msg.provider.trim() ? msg.provider.trim() : 'deepseek'
          let status
          try {
            status = provider === 'deepseek' ? clearApiKey(config) : clearProviderKey(config, provider)
          } catch (error) {
            throw new ShellError('bad_credentials', error instanceof Error ? error.message : String(error))
          }
          await sessions.recycleUpstreamsForCredentialChange()
          sendTo(client, { type: 'result', reqId, ok: true, data: status })
          return
        }
        case 'permission.get': {
          sendTo(client, { type: 'result', reqId, ok: true, data: { mode: config.permissionMode } })
          return
        }
        case 'permission.set': {
          const mode = msg.mode as PermissionMode
          if (mode !== 'read-only' && mode !== 'workspace-write' && mode !== 'danger-full-access') {
            throw new ShellError('bad_message', `invalid permission mode: ${String(mode)}`)
          }
          if (sessions.hasRunningSession()) {
            throw new ShellError('session_busy', '会话正在运行，请等待本轮结束或取消后再切换审批级别')
          }
          const previousMode = config.permissionMode
          savePermissionMode(config.configPath, mode)
          config.permissionMode = mode
          audit.append({ kind: 'permission_mode', previousMode, mode })
          await sessions.recycleUpstreamsForPermissionModeChange()
          sendTo(client, { type: 'result', reqId, ok: true, data: { mode: config.permissionMode } })
          return
        }
        case 'token.rotate': {
          if (sessions.hasRunningSession()) {
            throw new ShellError('session_busy', '会话正在运行，请等待本轮结束或取消后再轮换访问令牌')
          }
          // Rewrite the token on disk first, then drop every authenticated socket so the old
          // token stops working immediately; the page reloads to pick up the new one.
          config.token = rotateToken(config.dataDir)
          sendTo(client, { type: 'result', reqId, ok: true, data: { rotated: true } })
          for (const other of clients.values()) {
            if (other.authed) other.ws.close(4004, 'token rotated')
          }
          return
        }
        case 'usage.today': {
          usage.backfill(join(config.dataDir, 'sessions'))
          sendTo(client, { type: 'result', reqId, ok: true, data: usage.today() })
          return
        }
        case 'usage.models': {
          const days = typeof msg.days === 'number' && Number.isFinite(msg.days)
            ? Math.max(0, Math.min(3650, Math.trunc(msg.days)))
            : 0
          sendTo(client, { type: 'result', reqId, ok: true, data: usage.modelTokenUsage(days) })
          return
        }
        case 'usage.cacheDiagnostics': {
          const days = typeof msg.days === 'number' && Number.isFinite(msg.days)
            ? Math.max(0, Math.min(3650, Math.trunc(msg.days)))
            : 0
          sendTo(client, { type: 'result', reqId, ok: true, data: usage.cacheDiagnostics(days) })
          return
        }
        case 'usage.session': {
          if (typeof msg.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(msg.sessionId)) {
            throw new ShellError('bad_request', 'invalid session id')
          }
          sendTo(client, {
            type: 'result',
            reqId,
            ok: true,
            data: usage.session(msg.sessionId, join(config.dataDir, 'sessions')),
          })
          return
        }
        case 'ui.openExternal': {
          try {
            // 仅把本机配置中明确写出的发布页作为精确例外；远端 update.json 返回的 releasePage
            // 不在此列，仍须通过通用白名单，避免被更新源用作任意 URL 启动器。
            const url = validateExternalUrl(msg.url, config.updates.releasePage ? [config.updates.releasePage] : [], features)
            await openExternal(url)
            sendTo(client, { type: 'result', reqId, ok: true, data: { opened: true, url } })
          } catch (error) {
            throw new ShellError('open_external_failed', error instanceof Error ? error.message : String(error))
          }
          return
        }
        case 'ui.reload': {
          if (sessions.hasRunningSession()) {
            throw new ShellError('session_busy', '会话正在运行，请等待本轮结束后再热刷新界面')
          }
          // 先广播给所有已认证窗口（包括发起脚本/窗口），再回 RPC 结果，确保一次性 CLI 退出前帧已入发送队列。
          broadcast({ type: 'ui.reload' })
          sendTo(client, { type: 'result', reqId, ok: true, data: { reload: true, clients: authenticatedCount() } })
          return
        }
        case 'gateway.restart': {
          if (sessions.hasRunningSession()) {
            throw new ShellError('session_busy', '会话正在运行，请等待本轮结束后再重启网关')
          }
          const rawDelay =
            typeof msg.delayMs === 'number' && Number.isFinite(msg.delayMs)
              ? msg.delayMs
              : GATEWAY_RESTART_RELOAD_DELAY_MS
          const delayMs = Math.min(5000, Math.max(0, Math.round(rawDelay)))
          const clients = authenticatedCount()
          // 让仍由旧网关服务的页面先拿到 ui.reload 并重载新 web 资源；随后旧进程以约定码退出，Rust 看护重启。
          broadcast({ type: 'ui.reload' })
          sendTo(client, {
            type: 'result',
            reqId,
            ok: true,
            data: {
              restarting: true,
              exitCode: GATEWAY_RESTART_EXIT_CODE,
              delayMs,
              pid: process.pid,
              clients,
            },
          })
          if (deps.requestGatewayRestart) {
            const requestRestart = deps.requestGatewayRestart
            const timer = setTimeout(() => {
              void requestRestart({ exitCode: GATEWAY_RESTART_EXIT_CODE, reason: 'gateway.restart' })
            }, delayMs)
            timer.unref?.()
          }
          return
        }
        case 'workspace.tree':
        case 'workspace.read':
        case 'workspace.write':
        case 'workspace.create':
        case 'workspace.rename':
        case 'workspace.delete':
        case 'workspace.reveal':
        case 'media.sign': {
          const sessionId = msg.sessionId
          if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
            throw new ShellError('bad_request', 'invalid session id')
          }
          const meta = store.readMeta(sessionId)
          if (!meta) throw new ShellError('session_not_found', `unknown session: ${sessionId}`)
          try {
            let data: unknown
            if (msg.type === 'workspace.tree') {
              data = listWorkspaceDirectory(meta.workspace, typeof msg.path === 'string' ? msg.path : '')
            } else if (msg.type === 'workspace.read') {
              if (typeof msg.path !== 'string') throw new ShellError('bad_request', 'invalid path')
              data = readWorkspaceFile(meta.workspace, msg.path, { full: msg.full === true })
            } else if (msg.type === 'workspace.write') {
              if (typeof msg.path !== 'string' || typeof msg.content !== 'string') {
                throw new ShellError('bad_request', 'invalid file write payload')
              }
              data = writeWorkspaceFile(meta.workspace, msg.path, msg.content, {
                expectedMtimeMs: typeof msg.expectedMtimeMs === 'number' ? msg.expectedMtimeMs : undefined,
              })
            } else if (msg.type === 'workspace.create') {
              if (typeof msg.path !== 'string' || (msg.kind !== 'file' && msg.kind !== 'directory')) {
                throw new ShellError('bad_request', 'invalid file create payload')
              }
              data = createWorkspaceEntry(meta.workspace, msg.path, msg.kind)
            } else if (msg.type === 'workspace.rename') {
              if (typeof msg.path !== 'string' || typeof msg.newPath !== 'string') {
                throw new ShellError('bad_request', 'invalid rename payload')
              }
              data = renameWorkspaceEntry(meta.workspace, msg.path, msg.newPath)
            } else if (msg.type === 'workspace.reveal') {
              if (typeof msg.path !== 'string') throw new ShellError('bad_request', 'invalid reveal payload')
              const absPath = resolveWorkspaceFile(meta.workspace, msg.path)
              const revealed = revealPathInExplorer(absPath)
              data = { revealed, path: msg.path.replaceAll('\\', '/') }
            } else if (msg.type === 'media.sign') {
              // D60：为工作区内音视频签发短期 loopback 流式 URL（边界/存在性由 resolveWorkspaceFile 保证）。
              if (typeof msg.path !== 'string') throw new ShellError('bad_request', 'invalid media sign payload')
              const absPath = resolveWorkspaceFile(meta.workspace, msg.path)
              const kind = mediaPreviewKind(absPath)
              if (!kind) throw new ShellError('bad_request', '仅支持音频/视频媒体文件')
              const mtoken = mediaTokens.issue(absPath)
              data = { url: `/local-media?mtoken=${mtoken}`, kind, path: msg.path.replaceAll('\\', '/') }
            } else {
              if (typeof msg.path !== 'string') throw new ShellError('bad_request', 'invalid delete payload')
              data = deleteWorkspaceEntry(meta.workspace, msg.path, { recursive: msg.recursive === true })
            }
            sendTo(client, { type: 'result', reqId, ok: true, data })
          } catch (error) {
            if (error instanceof WorkspaceFilesError) throw new ShellError(error.code, error.message)
            throw error
          }
          return
        }
        case 'localFile.revealImage': {
          // Page-driven chip for an out-of-workspace image path: validate strictly, then only reveal in Explorer.
          const rawPath = typeof msg.path === 'string' ? msg.path.trim() : ''
          if (!/^[A-Za-z]:[\\/]/.test(rawPath)) throw new ShellError('bad_request', '仅支持本机绝对路径图片')
          const imageExts = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
          if (!imageExts.has(extname(rawPath).toLowerCase())) {
            throw new ShellError('bad_request', '仅支持 png/jpg/jpeg/gif/webp 图片')
          }
          let imageStat
          try {
            imageStat = statSync(rawPath)
          } catch {
            throw new ShellError('not_found', '图片不存在')
          }
          if (!imageStat.isFile()) throw new ShellError('bad_request', '目标不是文件')
          if (imageStat.size > 10 * 1024 * 1024) throw new ShellError('file_too_large', '图片超过 10 MB')
          const revealed = revealPathInExplorer(rawPath)
          sendTo(client, { type: 'result', reqId, ok: true, data: { revealed, path: rawPath } })
          return
        }
        case 'localFile.revealMedia': {
          // D60：工作区外的音视频/图片路径芯片：严格白名单校验后只在资源管理器定位，不读内容、不执行关联。
          const rawPath = typeof msg.path === 'string' ? msg.path.trim() : ''
          if (!/^[A-Za-z]:[\\/]/.test(rawPath)) throw new ShellError('bad_request', '仅支持本机绝对路径媒体')
          const kind = mediaPreviewKind(rawPath) ?? (['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(extname(rawPath).toLowerCase()) ? 'image' : null)
          if (!kind) throw new ShellError('bad_request', '仅支持图片/音频/视频媒体文件')
          let mediaStat
          try {
            mediaStat = statSync(rawPath)
          } catch {
            throw new ShellError('not_found', '媒体文件不存在')
          }
          if (!mediaStat.isFile()) throw new ShellError('bad_request', '目标不是文件')
          const revealed = revealPathInExplorer(rawPath)
          sendTo(client, { type: 'result', reqId, ok: true, data: { revealed, path: rawPath, kind } })
          return
        }
        case 'fs.pickDirectory': {
          const initialPath = typeof msg.initialPath === 'string' ? msg.initialPath : undefined
          let picked: string | null
          try {
            picked = await pickDirectory(initialPath)
          } catch (error) {
            const code = (error as { code?: string }).code === 'dialog_busy' ? 'dialog_busy' : 'dialog_failed'
            throw new ShellError(code, error instanceof Error ? error.message : String(error))
          }
          if (picked !== null && picked !== undefined) {
            if (typeof picked !== 'string' || !isAbsolute(picked)) {
              throw new ShellError('bad_directory', `invalid directory: ${String(picked)}`)
            }
            let isDir = false
            try {
              isDir = statSync(picked).isDirectory()
            } catch {
              isDir = false
            }
            if (!isDir) throw new ShellError('bad_directory', `not a directory: ${picked}`)
          }
          sendTo(client, { type: 'result', reqId, ok: true, data: { path: picked ?? null } })
          return
        }
        case 'session.load': {
          const data = sessions.loadSession(msg.sessionId, {
            beforeSeq: typeof msg.beforeSeq === 'number' ? msg.beforeSeq : undefined,
            limit: typeof msg.limit === 'number' ? msg.limit : undefined,
          })
          sendTo(client, { type: 'result', reqId, ok: true, data })
          return
        }
        case 'session.prompt': {
          const data = await sessions.prompt(msg.sessionId, msg.text, msg.images)
          sendTo(client, { type: 'result', reqId, ok: true, data })
          return
        }
        case 'session.cancel': {
          sessions.cancel(msg.sessionId)
          sendTo(client, { type: 'result', reqId, ok: true, data: {} })
          return
        }
        case 'session.close': {
          await sessions.closeSession(msg.sessionId)
          sendTo(client, { type: 'result', reqId, ok: true, data: {} })
          return
        }
        case 'session.delete': {
          await sessions.deleteSession(msg.sessionId)
          sendTo(client, { type: 'result', reqId, ok: true, data: {} })
          return
        }
        case 'session.rename': {
          const session = await sessions.renameSession(msg.sessionId, msg.title)
          sendTo(client, { type: 'result', reqId, ok: true, data: { session } })
          return
        }
        case 'session.setConfig': {
          const data = await sessions.setConfig(msg.sessionId, msg.configId, msg.value)
          sendTo(client, { type: 'result', reqId, ok: true, data })
          return
        }
        case 'approval.respond': {
          if (msg.decision !== 'allow' && msg.decision !== 'reject') {
            throw new ShellError('bad_message', 'approval decision must be allow or reject')
          }
          sessions.respondApproval(msg.requestId, msg.decision)
          sendTo(client, { type: 'result', reqId, ok: true, data: {} })
          return
        }
        case 'ui.theme': {
          if (msg.theme !== 'warm' && msg.theme !== 'cool') {
            throw new ShellError('bad_message', 'theme must be warm or cool')
          }
          uiTheme = msg.theme
          sendTo(client, { type: 'result', reqId, ok: true, data: { theme: uiTheme } })
          return
        }
        default: {
          const msgType = String((msg as { type?: unknown }).type)
          for (const feature of features) {
            const handler = feature.gateway?.wsHandlers?.[msgType]
            if (!handler) continue
            const data = await handler(msg as unknown as Record<string, unknown>, {
              config,
              sessions,
              deps: deps as Readonly<Record<string, unknown>>,
            })
            sendTo(client, { type: 'result', reqId, ok: true, data })
            return
          }
          throw new ShellError('bad_message', `unknown message type: ${msgType}`)
        }
      }
    } catch (error) {
      const code = error instanceof ShellError ? error.code : 'internal_error'
      const message = error instanceof Error ? error.message : String(error)
      sendTo(client, { type: 'result', reqId, ok: false, error: { code, message } })
    }
  }

  wss.on('connection', (ws: WebSocket) => {
    const client: ClientState = {
      id: ++clientSeq,
      ws,
      authed: false,
      authTimer: null,
    }
    clients.set(client.id, client)
    client.authTimer = setTimeout(() => {
      if (!client.authed) ws.close(4008, 'auth timeout')
    }, AUTH_TIMEOUT_MS)
    client.authTimer.unref?.()

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        ws.close(1003, 'text frames only')
        return
      }
      const text = data.toString()
      let msg: unknown
      try {
        msg = JSON.parse(text)
      } catch {
        sendTo(client, { type: 'error', code: 'bad_json', message: 'message is not valid JSON' })
        return
      }
      if (typeof msg !== 'object' || msg === null || typeof (msg as { type?: unknown }).type !== 'string') {
        sendTo(client, { type: 'error', code: 'bad_message', message: 'message must be an object with a type' })
        return
      }
      const typed = msg as ClientMessage
      if (!client.authed) {
        if (typed.type !== 'auth' || typeof typed.token !== 'string') {
          sendTo(client, { type: 'error', code: 'auth_required', message: 'authenticate in the first frame' })
          ws.close(4003, 'auth required')
          return
        }
        if (!tokenMatches(config.token, typed.token)) {
          sendTo(client, { type: 'error', code: 'auth_failed', message: 'invalid token' })
          ws.close(4003, 'auth failed')
          return
        }
        client.authed = true
        if (client.authTimer) clearTimeout(client.authTimer)
        client.authTimer = null
        const helloExtras: Record<string, unknown> = {}
        for (const feature of features) Object.assign(helloExtras, feature.gateway?.hello?.(config) ?? {})
        sendTo(client, {
          type: 'hello',
          protocol: 'zhixu-ling/1',
          gatewayVersion: GATEWAY_VERSION,
          upstreamVersion: config.dsh.version ?? null,
          modelAliases: MODEL_ID_ALIASES,
          sessions: sessions.listSessions(),
          ...helloExtras,
        })
        sessions.onClientCountChange(authenticatedCount())
        return
      }
      if (typed.type === 'auth') {
        sendTo(client, { type: 'error', code: 'already_authed', message: 'already authenticated' })
        return
      }
      void handleMessage(client, typed)
    })

    ws.on('close', () => {
      if (client.authTimer) clearTimeout(client.authTimer)
      clients.delete(client.id)
      sessions.onClientCountChange(authenticatedCount())
    })

    ws.on('error', () => {
      // ws surfaces oversized frames and resets here; the close handler cleans up.
    })
  })

  const listenPort = await new Promise<number>((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, () => {
      server.removeListener('error', reject)
      const address = server.address()
      resolvePromise(typeof address === 'object' && address ? address.port : config.port)
    })
  })
  port = listenPort

  // Expose the bound port for allowedOrigin checks on the first request after listen.
  const gateway: Gateway = {
    port,
    url: `http://127.0.0.1:${port}`,
    token: config.token,
    config,
    manager: sessions,
    server,
    async close() {
      for (const client of clients.values()) {
        try {
          client.ws.terminate()
        } catch {
          // already closed
        }
      }
      clients = new Map()
      await sessions.shutdown()
      try {
        distill?.dispose()
        knowledge?.close()
      } catch {
        // index already closed
      }
      await new Promise<void>(resolvePromise => wss.close(() => resolvePromise()))
      await new Promise<void>(resolvePromise => {
        server.close(() => resolvePromise())
        // 浏览器/WebView2 的 keep-alive 连接会让 server.close 一直等待，直接关闭全部连接避免网关重启卡住。
        server.closeAllConnections?.()
      })
    },
  }
  return gateway
}
