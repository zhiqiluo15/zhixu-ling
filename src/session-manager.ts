import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { AcpError, AcpProcess } from './acp-client.ts'
import type { PermissionAuditLog } from './audit.ts'
import { buildUpstreamEnv, patchConfigFile, resolveAppVersion, type GatewayConfig, type PermissionMode } from './config.ts'
import { ShellError } from './errors.ts'
import type { LingFeature, UpstreamObserveContext } from './features.ts'
import { existingUserPatch } from './identity.ts'
import { ensureHostPrompt, existingPromptFile, ORG_POLICY_FILE, USER_PROMPT_FILE } from './host-prompt.ts'
import { normalizeZhixuSessionEvent, supportsZhixuExt } from './zhixu-ext.ts'
import { configuredModelProviders } from './credentials.ts'
import {
  filterConfigOptionsByProviders,
  normalizeConfigOptions,
  providerForModelValue,
  replacementModelValue,
} from './model-options.ts'
import { normalizeUpdate } from './normalize.ts'
import { normalizePromptImages, translateImageRejection } from './prompt-images.ts'
import { compactTitle, decideAutoTitle } from './titles.ts'
import { exportFileName, exportMarkdown, searchSessionsOnDisk, type SessionSearchResult } from './search.ts'

export { compactTitle }

import type {
  ApprovalRequestEvent,
  ApprovalResolvedEvent,
  ConfigOption,
  NormalizedEvent,
  SessionStatus,
  SessionSummary,
  StoredEvent,
} from './protocol.ts'
import type { SessionMeta, SessionStore } from './store.ts'
import { buildColdStartSummary, wrapColdStartPrompt } from './summary.ts'

export { ShellError }

/** 上游不是智序（initialize 缺少 `_meta.zhixu`）；不可用去掉用户 patch 重试来规避。 */
class UpstreamNotZhixuError extends Error {}

type ApprovalDecision = 'allow' | 'reject' | 'timeout' | 'cancelled'

function catalogHasValue(groups: readonly unknown[], currentValue: unknown): boolean {
  if (currentValue === undefined) return false
  const target = String(currentValue)
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue
    const record = group as { value?: unknown; options?: unknown }
    if (Array.isArray(record.options)) {
      for (const choice of record.options) {
        if (!choice || typeof choice !== 'object') continue
        const value = (choice as { value?: unknown }).value
        if (value !== undefined && String(value) === target) return true
      }
    } else if (record.value !== undefined && String(record.value) === target) {
      return true
    }
  }
  return false
}

interface PendingApproval {
  record: SessionRecord
  event: ApprovalRequestEvent
  options: Array<{ optionId?: unknown; kind?: unknown; name?: unknown }>
  resolve: (decision: ApprovalDecision) => void
}

interface SessionRecord {
  meta: SessionMeta
  events: StoredEvent[]
  /** True once older events were dropped from memory; the full transcript stays on disk. */
  trimmed: boolean
  nextSeq: number
  upstream: AcpProcess | null
  starting: Promise<void> | null
  recycling: Promise<void> | null
  upstreamSessionId: string | null
  configOptions: ConfigOption[]
  toolCalls: Map<string, { name: string; input: unknown; status: string }>
  pendingApprovals: Map<string, PendingApproval>
  running: boolean
  closed: boolean
  status: SessionStatus
  idleTimer: NodeJS.Timeout | null
}

export interface SessionManagerDeps {
  config: GatewayConfig
  store: SessionStore
  emit: (sessionId: string, entry: StoredEvent) => void
  now?: () => number
  /** 特性扩展（必传；没有特性目录时传空数组）。 */
  features: readonly LingFeature[]
  /** 权限与护栏事件审计日志；测试未注入时不落盘。 */
  audit?: PermissionAuditLog
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** In `errors` mode keep process diagnostics, unparsed lines and JSON-RPC error responses only. */
function isRawErrorEntry(dir: 'c2s' | 's2c' | 'proc', msg: unknown): boolean {
  if (dir === 'proc') return true
  if (!isRecord(msg)) return false
  return 'error' in msg || 'unparsed' in msg
}

export class SessionManager {
  private readonly config: GatewayConfig
  private readonly store: SessionStore
  private readonly emit: (sessionId: string, entry: StoredEvent) => void
  private readonly now: () => number
  private readonly records = new Map<string, SessionRecord>()
  private readonly pendingByRequestId = new Map<string, PendingApproval>()
  private readonly settledApprovals = new Map<string, { decision: ApprovalDecision; at: number }>()
  private readonly features: readonly LingFeature[]
  private readonly audit?: PermissionAuditLog
  /** 最近一次上游返回的 model 选项目录（五家厂商模型），供未重启上游的旧会话也能选到当前全部模型。 */
  private modelCatalog: unknown[] | null = null
  private readonly modelCatalogPath: string
  /** 上次在右侧模型选择器里选中的模型路由值；新建会话默认沿用它。 */
  private lastModelValue: string | null = null
  private readonly lastModelPath: string

  constructor(deps: SessionManagerDeps) {
    this.config = deps.config
    this.store = deps.store
    this.emit = deps.emit
    this.now = deps.now ?? (() => Date.now())
    this.features = deps.features
    this.audit = deps.audit
    this.modelCatalogPath = join(this.config.dataDir, 'model-catalog.json')
    this.modelCatalog = this.normalizeCatalog(this.loadModelCatalog() ?? this.seedModelCatalogFromMetas())
    this.lastModelPath = join(this.config.dataDir, 'last-model.json')
    this.lastModelValue = this.loadLastModel() ?? this.seedLastModelFromMetas()
  }

  /** 统一旧缓存里的分组显示名（如 GLM（智谱）→ GLM）。 */
  private normalizeCatalog(groups: unknown[] | null): unknown[] | null {
    if (!groups || groups.length === 0) return null
    const normalized = normalizeConfigOptions([{ id: 'model', options: groups }])[0]
    return Array.isArray(normalized.options) ? normalized.options : groups
  }

  private loadLastModel(): string | null {
    try {
      if (!existsSync(this.lastModelPath)) return null
      const parsed = JSON.parse(readFileSync(this.lastModelPath, 'utf8')) as { schemaVersion?: unknown; value?: unknown }
      if (parsed.schemaVersion !== 1 || typeof parsed.value !== 'string' || !parsed.value.trim()) return null
      return parsed.value
    } catch {
      return null
    }
  }

  private persistLastModel(value: string): void {
    try {
      mkdirSync(dirname(this.lastModelPath), { recursive: true })
      writeFileSync(this.lastModelPath, JSON.stringify({ schemaVersion: 1, value }) + '\n', 'utf8')
    } catch {
      // 记住上次模型是界面偏好；写入失败不影响会话。
    }
  }

  /** 首次没有 last-model.json 时，沿用最近更新会话的当前模型作为“上次选的模型”。 */
  private seedLastModelFromMetas(): string | null {
    try {
      for (const meta of this.store.listMetas()) {
        const model = normalizeConfigOptions(meta.configOptions ?? []).find(option => option.id === 'model')
        if (!model || typeof model.currentValue !== 'string' || !model.currentValue.trim()) continue
        this.persistLastModel(model.currentValue)
        return model.currentValue
      }
    } catch {
      return null
    }
    return null
  }

  private rememberLastModel(value: unknown): void {
    if (typeof value !== 'string' || !value.trim() || value === this.lastModelValue) return
    this.lastModelValue = value
    this.persistLastModel(value)
  }

  private loadModelCatalog(): unknown[] | null {
    try {
      if (!existsSync(this.modelCatalogPath)) return null
      const parsed = JSON.parse(readFileSync(this.modelCatalogPath, 'utf8')) as { schemaVersion?: unknown; options?: unknown }
      if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.options) || parsed.options.length === 0) return null
      return parsed.options
    } catch {
      return null
    }
  }

  private persistModelCatalog(options: unknown[]): void {
    try {
      mkdirSync(dirname(this.modelCatalogPath), { recursive: true })
      writeFileSync(this.modelCatalogPath, JSON.stringify({ schemaVersion: 1, options }) + '\n', 'utf8')
    } catch {
      // 目录缓存只是改善旧会话的模型列表；写入失败不影响会话本身。
    }
  }

  /** 首次启动还没有 catalog 文件时，从已有会话元数据里挑出最完整的 model 选项目录。 */
  private seedModelCatalogFromMetas(): unknown[] | null {
    let best: unknown[] | null = null
    let bestGroups = 0
    try {
      for (const meta of this.store.listMetas()) {
        const model = normalizeConfigOptions(meta.configOptions ?? []).find(option => option.id === 'model')
        if (!model || !Array.isArray(model.options)) continue
        if (model.options.length > bestGroups) {
          best = model.options
          bestGroups = model.options.length
        }
      }
    } catch {
      return null
    }
    if (best) this.persistModelCatalog(best)
    return best
  }

  /** Record the newest model catalog so older sessions show every currently available provider model. */
  private rememberModelCatalog(options: ConfigOption[]): void {
    const model = options.find(option => option.id === 'model')
    if (!model || !Array.isArray(model.options) || model.options.length === 0) return
    const next = JSON.stringify(model.options)
    if (this.modelCatalog && JSON.stringify(this.modelCatalog) === next) return
    try {
      const parsed = JSON.parse(next) as unknown[]
      this.persistModelCatalog(parsed)
      this.modelCatalog = parsed
    } catch {
      // 目录缓存只是改善旧会话的模型列表；写入失败不影响会话本身。
    }
  }

  private applyModelCatalog(options: ConfigOption[]): ConfigOption[] {
    if (!this.modelCatalog || this.modelCatalog.length === 0) return options
    const model = options.find(option => option.id === 'model')
    if (!model || !Array.isArray(model.options)) return options
    if (!catalogHasValue(this.modelCatalog, model.currentValue)) return options
    if (JSON.stringify(model.options) === JSON.stringify(this.modelCatalog)) return options
    return options.map(option => (option === model ? { ...option, options: this.modelCatalog as unknown[] } : option))
  }

  /**
   * 按当前已配置 Key 过滤模型目录：没有对应厂商 Key 的模型组不出现；新建会话优先沿用上次选的模型，
   * 否则用第一个已配置厂商的默认模型；已有会话在当前模型不可用时优先迁到同厂商当代默认
   * （如 Kimi K2 下架后迁 k3.2-flash，而不是跨厂商跳到 DeepSeek），原厂商不可用再按厂商顺序回退。
   * 返回的 modelToApply 用于同步上游选择。
   */
  private resolveModelConfig(
    full: ConfigOption[],
    preferRemembered: boolean,
  ): { options: ConfigOption[]; modelToApply: string | null } {
    const configured = configuredModelProviders(this.config)
    const filtered = filterConfigOptionsByProviders(full, configured)
    const model = filtered.find(option => option.id === 'model')
    if (!model || !Array.isArray(model.options) || model.options.length === 0) {
      return { options: filtered, modelToApply: null }
    }
    const current = model.currentValue
    let target: string | null = null
    if (preferRemembered) {
      if (this.lastModelValue && catalogHasValue(model.options, this.lastModelValue)) {
        target = this.lastModelValue
      } else {
        target = replacementModelValue(filtered, this.lastModelValue, configured)
      }
    } else if (!catalogHasValue(model.options, current)) {
      target = replacementModelValue(filtered, typeof current === 'string' ? current : null, configured)
    }
    if (target === null || String(target) === String(current)) {
      return { options: filtered, modelToApply: null }
    }
    const options = filtered.map(option => (option === model ? { ...option, currentValue: target } : option))
    return { options, modelToApply: target }
  }

  private updateRecordConfig(record: SessionRecord, options: ConfigOption[], emit: boolean): void {
    record.configOptions = options
    record.meta.configOptions = options
    this.store.saveMeta(record.meta)
    if (emit) this.emitEvent(record, { type: 'config', configOptions: options })
  }

  // ---------- records & summaries ----------

  private hydrate(meta: SessionMeta): SessionRecord {
    const all = this.store.readEvents(meta.id)
    const lastSeq = all.length > 0 ? all[all.length - 1].seq : 0
    // Rebuild tool-call state from the persisted transcript so an approval raised after a gateway
    // restart can still show the tool name and raw input instead of an empty dialog.
    const toolCalls = new Map<string, { name: string; input: unknown; status: string }>()
    for (const { event } of all) {
      if (event.type === 'tool_call') {
        toolCalls.set(event.toolCallId, { name: event.name, input: event.input, status: event.status })
      } else if (event.type === 'tool_call_update') {
        const existing = toolCalls.get(event.toolCallId)
        if (existing) existing.status = event.status
        else toolCalls.set(event.toolCallId, { name: '', input: null, status: event.status })
      }
    }
    // Keep only the newest window in memory; the full transcript stays in events.jsonl.
    const max = this.config.maxEventsInMemory
    const trimmed = all.length > max
    const events = trimmed ? all.slice(all.length - max) : all
    return {
      meta,
      events,
      trimmed,
      nextSeq: lastSeq + 1,
      upstream: null,
      starting: null,
      recycling: null,
      upstreamSessionId: meta.upstreamSessionId,
      configOptions: this.resolveModelConfig(
        this.applyModelCatalog(normalizeConfigOptions(meta.configOptions ?? [])),
        false,
      ).options,
      toolCalls,
      pendingApprovals: new Map(),
      running: false,
      closed: meta.closed,
      status: meta.closed ? 'closed' : 'parked',
      idleTimer: null,
    }
  }

  private getRecord(sessionId: string): SessionRecord {
    const existing = this.records.get(sessionId)
    if (existing) return existing
    const meta = this.store.readMeta(sessionId)
    if (!meta) throw new ShellError('session_not_found', `unknown session: ${sessionId}`)
    const record = this.hydrate(meta)
    this.records.set(sessionId, record)
    return record
  }

  private summaryOf(record: SessionRecord): SessionSummary {
    return {
      id: record.meta.id,
      workspace: record.meta.workspace,
      title: compactTitle(record.meta.title),
      titleSource: record.meta.titleSource ?? 'auto',
      createdAt: record.meta.createdAt,
      updatedAt: record.meta.updatedAt,
      status: record.closed ? 'closed' : record.status,
    }
  }

  listSessions(): SessionSummary[] {
    const metas = this.store.listMetas()
    const summaries: SessionSummary[] = []
    for (const meta of metas) {
      const record = this.records.get(meta.id)
      if (record) {
        summaries.push(this.summaryOf(record))
      } else {
        summaries.push({
          id: meta.id,
          workspace: meta.workspace,
          title: compactTitle(meta.title),
          titleSource: meta.titleSource ?? 'auto',
          createdAt: meta.createdAt,
          updatedAt: meta.updatedAt,
          status: meta.closed ? 'closed' : 'parked',
        })
      }
    }
    return summaries
  }

  private persistMeta(record: SessionRecord): void {
    record.meta.upstreamSessionId = record.upstreamSessionId
    record.meta.configOptions = record.configOptions
    record.meta.closed = record.closed
    record.meta.updatedAt = this.now()
    this.store.saveMeta(record.meta)
  }

  private emitEvent(record: SessionRecord, event: NormalizedEvent): StoredEvent {
    const entry: StoredEvent = {
      seq: record.nextSeq++,
      ts: this.now(),
      event,
    }
    record.events.push(entry)
    const max = this.config.maxEventsInMemory
    if (record.events.length > max) {
      record.events.splice(0, record.events.length - max)
      record.trimmed = true
    }
    this.store.appendEvent(record.meta.id, entry)
    this.emit(record.meta.id, entry)
    return entry
  }

  private emitStatus(record: SessionRecord, status: SessionStatus, detail?: string): void {
    record.status = status
    this.emitEvent(record, { type: 'status', status, detail })
  }

  private rawLog(record: SessionRecord, dir: 'c2s' | 's2c' | 'proc', msg: unknown): void {
    const mode = this.config.rawLog
    if (mode === 'off') return
    if (mode === 'errors' && !isRawErrorEntry(dir, msg)) return
    try {
      this.store.appendRaw(record.meta.id, dir, msg)
    } catch (error) {
      // Raw logging must never take down a live turn.
      console.error('[zhixu-ling] raw log failed:', String(error))
    }
  }

  // ---------- create / ensure upstream ----------

  async createSession(workspace: unknown): Promise<{ session: SessionSummary; configOptions: ConfigOption[] }> {
    if (typeof workspace !== 'string' || !isAbsolute(workspace)) {
      throw new ShellError('bad_workspace', 'workspace must be an absolute path')
    }
    let isDir = false
    try {
      isDir = statSync(workspace).isDirectory()
    } catch {
      isDir = false
    }
    if (!isDir) throw new ShellError('bad_workspace', `workspace is not a directory: ${workspace}`)

    const meta = this.store.create(workspace)
    const record = this.hydrate(meta)
    this.records.set(meta.id, record)
    try {
      await this.ensureUpstream(record)
      this.scheduleIdleRecycle(record)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.emitEvent(record, { type: 'error', code: 'upstream_start_failed', message, fatal: true })
      this.emitStatus(record, 'error', message)
      this.persistMeta(record)
    }
    return { session: this.summaryOf(record), configOptions: record.configOptions }
  }

  private async ensureUpstream(record: SessionRecord): Promise<void> {
    if (record.closed) throw new ShellError('session_closed', 'session is closed')
    // An idle recycle clears record.upstream before awaiting close/kill; wait for it to finish
    // so a prompt arriving in that window cannot start a second process on the same session log.
    if (record.recycling) await record.recycling
    if (record.closed) throw new ShellError('session_closed', 'session is closed')
    // A process becomes `alive` as soon as it spawns, before initialize/resume finishes. Concurrent
    // requests (rapid model switches, prompt during cold start) must wait for that startup first,
    // otherwise they talk to DSH before the session is active ("unknown session").
    if (record.starting) {
      await record.starting
      if (record.closed) throw new ShellError('session_closed', 'session is closed')
      return
    }
    if (record.upstream?.alive) return
    record.starting = this.startUpstream(record).finally(() => {
      record.starting = null
    })
    await record.starting
    if (record.closed) throw new ShellError('session_closed', 'session is closed')
  }

  private async startUpstream(record: SessionRecord): Promise<void> {
    const env: Record<string, string> = buildUpstreamEnv(this.config)
    const appVersion = resolveAppVersion()
    // 智灵只接智序：产品身份/位置走宿主槽位合同（稳定身份进固定前缀、易变位置走尾部）；
    // 用户 overlay（data/user.patch.yml）透传为 --patch，加载失败时去掉它重试一次。
    if (this.config.identity) {
      env.ZHIXU_HOST_PROMPT_FILE = ensureHostPrompt(this.config, this.features, appVersion)
    } else {
      delete env.ZHIXU_HOST_PROMPT_FILE
    }
    const userPromptFile = this.config.userPromptFile ?? existingPromptFile(this.config.dataDir, USER_PROMPT_FILE)
    if (userPromptFile) env.ZHIXU_USER_PROMPT_FILE = userPromptFile
    const orgPolicyFile = this.config.orgPolicyFile ?? existingPromptFile(this.config.dataDir, ORG_POLICY_FILE)
    if (orgPolicyFile) env.ZHIXU_ORG_POLICY_FILE = orgPolicyFile
    const userPatch = existingUserPatch(this.config.dataDir)
    const extraArgs: string[] = userPatch ? ['--patch', userPatch] : []
    // 只有用户 patch 允许失败后降级重试。
    const fallbackArgs: string[] | null = userPatch ? [] : null
    let proc: AcpProcess | null = null
    if (!this.config.dsh.bin) {
      throw new Error('config.json 未配置 dsh.bin：智灵只接智序，请把它指向智序入口（zhixu/cli/bin/zhixu.mjs）后重试。')
    }
    const makeProc = (args: string[]): AcpProcess => {
      const created = new AcpProcess({
        bin: this.config.dsh.bin,
        pinnedVersion: this.config.dsh.version,
        cwd: record.meta.workspace,
        env,
        extraArgs: args,
        requestTimeoutMs: this.config.requestTimeoutMs,
        onRaw: (dir, msg) => this.rawLog(record, dir, msg),
        onNotification: (method, params) => this.onNotification(record, method, params),
        onRequest: (_method, params) => this.onPermissionRequest(record, params),
        onExit: info => {
          if (proc === created) this.onUpstreamExit(record, created, info.stderrTail)
        },
      })
      return created
    }
    proc = makeProc(extraArgs)
    record.upstream = proc
    try {
      proc.start()
      await this.initializeZhixu(proc)
    } catch (error) {
      const firstProc = proc
      await firstProc.kill()
      if (record.upstream === firstProc) record.upstream = null
      if (!fallbackArgs || error instanceof UpstreamNotZhixuError) throw error
      const firstMessage = error instanceof Error ? error.message : String(error)
      console.error(`[zhixu-ling] user patch failed to load; retrying without data/user.patch.yml: ${firstMessage}`)
      const fallbackProc = makeProc(fallbackArgs)
      proc = fallbackProc
      record.upstream = fallbackProc
      try {
        fallbackProc.start()
        await this.initializeZhixu(fallbackProc)
        this.emitEvent(record, {
          type: 'note',
          kind: 'user_patch_failed',
          text: `自定义覆盖层 data/user.patch.yml 加载失败，已回退为不使用用户 patch 启动上游：${firstMessage.slice(0, 200)}`,
        })
      } catch (fallbackError) {
        await fallbackProc.kill()
        if (record.upstream === fallbackProc) record.upstream = null
        throw fallbackError
      }
    }

    const cwd = record.meta.workspace
    if (record.upstreamSessionId) {
      try {
        const resumed = await proc.resumeSession(record.upstreamSessionId, cwd, this.config.mcpServers)
        const full = normalizeConfigOptions(resumed.configOptions ?? record.configOptions)
        this.rememberModelCatalog(full)
        let resolved = this.resolveModelConfig(full, false)
        if (resolved.modelToApply) {
          try {
            const switched = await proc.setConfigOption(record.upstreamSessionId, 'model', resolved.modelToApply)
            const switchedFull = normalizeConfigOptions(switched.configOptions ?? full)
            this.rememberModelCatalog(switchedFull)
            resolved = this.resolveModelConfig(switchedFull, false)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            this.emitEvent(record, {
              type: 'note',
              kind: 'model_fallback_failed',
              text: `当前模型对应的厂商 Key 不可用，自动切换模型失败：${message}`,
            })
          }
        }
        record.configOptions = resolved.options
        this.emitEvent(record, { type: 'config', configOptions: record.configOptions })
        this.emitStatus(record, record.running ? 'running' : 'idle')
        this.persistMeta(record)
        return
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.emitEvent(record, { type: 'note', kind: 'resume_failed', text: `上游 resume 失败：${message}` })
        // Fall through to a fresh upstream session with a summary injection on next prompt.
      }
    }

    try {
      const created = await proc.newSession(cwd, this.config.mcpServers)
      record.upstreamSessionId = created.sessionId
      const full = normalizeConfigOptions(created.configOptions ?? [])
      this.rememberModelCatalog(full)
      let resolved = this.resolveModelConfig(full, true)
      if (resolved.modelToApply) {
        try {
          const switched = await proc.setConfigOption(created.sessionId, 'model', resolved.modelToApply)
          const switchedFull = normalizeConfigOptions(switched.configOptions ?? full)
          this.rememberModelCatalog(switchedFull)
          resolved = this.resolveModelConfig(switchedFull, false)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.emitEvent(record, {
            type: 'note',
            kind: 'default_model_failed',
            text: `初始模型切换失败：${message}`,
          })
          // 上游拒绝切换时保留已过滤的目录与原始当前值，避免界面显示不存在的模型。
          resolved = { options: filterConfigOptionsByProviders(full, configuredModelProviders(this.config)), modelToApply: null }
        }
      }
      record.configOptions = resolved.options
      const hasHistory = record.trimmed || record.events.some(entry => entry.event.type === 'user')
      if (hasHistory) {
        record.meta.needsSummary = true
        this.emitEvent(record, {
          type: 'note',
          kind: 'cold_start',
          text: '上游会话为新建会话（无法续接原上下文），下一次提问会附带此前对话摘要。',
        })
      }
      this.emitEvent(record, { type: 'config', configOptions: record.configOptions })
      this.emitStatus(record, record.running ? 'running' : 'idle')
      this.persistMeta(record)
    } catch (error) {
      await proc.kill()
      if (record.upstream === proc) record.upstream = null
      throw error
    }
  }

  /** 智灵只接智序：initialize 未声明智序扩展协议就明确失败，不再回退到别的上游。 */
  private async initializeZhixu(proc: AcpProcess): Promise<void> {
    const initResult = await proc.initialize()
    if (supportsZhixuExt(initResult)) return
    const agentName = isRecord(initResult) && isRecord(initResult.agentInfo) ? String(initResult.agentInfo.name ?? '') : ''
    throw new UpstreamNotZhixuError(
      `当前上游${agentName ? `（${agentName}）` : ''}没有声明智序扩展协议（initialize._meta.zhixu），智灵只支持智序运行底座，已不再回退 DSH。` +
        `请把 config.json 的 dsh.bin 指向智序（zhixu/cli/bin/zhixu.mjs）后重试。`,
    )
  }
  private onUpstreamExit(record: SessionRecord, proc: AcpProcess, stderrTail: string): void {
    if (record.upstream !== proc) return
    record.upstream = null
    if (proc.killedIntentionally) return
    this.rejectApprovals(record, 'cancelled')
    if (!record.running) {
      const detail = stderrTail.trim().slice(-500)
      this.emitEvent(record, {
        type: 'error',
        code: 'upstream_exit',
        message: `上游 ACP 进程意外退出${detail ? `：${detail}` : ''}`,
        fatal: true,
      })
      this.emitStatus(record, 'error', 'upstream exited')
      this.persistMeta(record)
    }
  }

  // ---------- upstream event normalization ----------

  private onNotification(record: SessionRecord, method: string, params: unknown): void {
    if (method === 'session/update') {
      if (!isRecord(params)) return
      const upstreamId = typeof params.sessionId === 'string' ? params.sessionId : undefined
      if (upstreamId && record.upstreamSessionId && upstreamId !== record.upstreamSessionId) {
        this.rawLog(record, 'proc', { event: 'ignored_update_for_other_session', sessionId: upstreamId })
        return
      }
      const events = normalizeUpdate(params.update)
      for (const event of events) {
        this.applyToolState(record, event)
        if (event.type === 'config') {
          const full = normalizeConfigOptions(event.configOptions)
          this.rememberModelCatalog(full)
          event.configOptions = this.resolveModelConfig(full, false).options
          record.configOptions = event.configOptions
        }
        this.emitEvent(record, event)
      }
      return
    }
    if (method === '_zhixu/session_event') {
      const upstreamId = isRecord(params) && typeof params.sessionId === 'string' ? params.sessionId : undefined
      if (upstreamId && record.upstreamSessionId && upstreamId !== record.upstreamSessionId) return
      const rawEvent = isRecord(params) ? params.event : undefined
      if (isRecord(rawEvent)) {
        if (rawEvent.type === 'permission_state') {
          this.audit?.append({
            kind: 'permission_state',
            sessionId: record.meta.id,
            workspace: record.meta.workspace,
            upstreamSessionId: upstreamId,
            preset: typeof rawEvent.preset === 'string' ? rawEvent.preset : undefined,
            sandbox: typeof rawEvent.sandbox === 'string' ? rawEvent.sandbox : undefined,
            approval: typeof rawEvent.approval === 'string' ? rawEvent.approval : undefined,
          })
        } else if (rawEvent.type === 'guard_blocked') {
          this.audit?.append({
            kind: 'guard_blocked',
            sessionId: record.meta.id,
            workspace: record.meta.workspace,
            upstreamSessionId: upstreamId,
            turn: typeof rawEvent.turn === 'number' ? rawEvent.turn : undefined,
          })
        }
      }
      const event = normalizeZhixuSessionEvent(params)
      if (event) this.emitEvent(record, event)
      return
    }    // Unknown notification kinds are preserved in raw.jsonl and degraded to a note.
    this.emitEvent(record, {
      type: 'note',
      kind: 'unknown_notification',
      text: `未处理的上游通知：${method}`,
      data: params,
    })
  }

  private observeContext(): UpstreamObserveContext {
    return { dataDir: this.config.dataDir, now: this.now }
  }

  private applyToolState(record: SessionRecord, event: NormalizedEvent): void {
    if (event.type === 'tool_call') {
      const isNew = !record.toolCalls.has(event.toolCallId)
      record.toolCalls.set(event.toolCallId, {
        name: event.name,
        input: event.input,
        status: event.status,
      })
      if (isNew) {
        const ctx = this.observeContext()
        for (const feature of this.features) {
          feature.upstream?.observeToolCall?.(
            ctx,
            record.meta.id,
            record.meta.workspace,
            event.toolCallId,
            event.name,
            event.input,
          )
        }
      }
    } else if (event.type === 'tool_call_update') {
      const existing = record.toolCalls.get(event.toolCallId)
      if (existing) {
        existing.status = event.status
      } else {
        record.toolCalls.set(event.toolCallId, { name: '', input: null, status: event.status })
      }
      const ctx = this.observeContext()
      for (const feature of this.features) {
        feature.upstream?.observeToolStatus?.(ctx, record.meta.id, event.toolCallId, event.status)
      }
    }
  }

  // ---------- approval ----------

  private onPermissionRequest(record: SessionRecord, params: unknown): Promise<unknown> {
    const paramRecord = isRecord(params) ? params : {}
    const toolCall = isRecord(paramRecord.toolCall) ? paramRecord.toolCall : {}
    const toolCallId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : ''
    const rawOptions = Array.isArray(paramRecord.options) ? paramRecord.options : []
    const options = rawOptions.filter(isRecord).map(option => ({
      optionId: option.optionId,
      kind: option.kind,
      name: option.name,
    }))

    // Correlate with the preceding tool_call update; the permission payload itself has no command/path.
    const known = record.toolCalls.get(toolCallId)
    const toolName = known ? known.name : null
    const toolInput = known ? known.input : null
    const justification =
      isRecord(toolInput) && typeof toolInput.justification === 'string' ? toolInput.justification : null

    const requestId = randomUUID()
    const deadlineAt = this.now() + this.config.approvalTimeoutMs
    const requestEvent: ApprovalRequestEvent = {
      type: 'approval_request',
      requestId,
      toolCallId,
      toolName,
      toolInput,
      justification,
      options: rawOptions,
      deadlineAt,
    }
    // 特性扩展只能附加只读补充字段，绝不参与 permissionOutcome()/respondApproval() 的决策。
    const observe = this.observeContext()
    for (const feature of this.features) {
      const decoration = feature.upstream?.approvalDecoration?.(observe, toolName, toolInput, record.meta.workspace)
      if (decoration) (requestEvent as unknown as Record<string, unknown>)[decoration.key] = decoration.value
    }

    return new Promise(resolve => {
      let settled = false
      const settle = (decision: ApprovalDecision): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        record.pendingApprovals.delete(requestId)
        this.pendingByRequestId.delete(requestId)
        this.rememberSettled(requestId, decision)
        const resolvedEvent: ApprovalResolvedEvent = {
          type: 'approval_resolved',
          requestId,
          decision,
        }
        this.emitEvent(record, resolvedEvent)
        this.audit?.append({
          kind: 'approval_resolved',
          sessionId: record.meta.id,
          workspace: record.meta.workspace,
          requestId,
          toolCallId: toolCallId || undefined,
          toolName: toolName ?? undefined,
          decision,
        })
        resolve(this.permissionOutcome(decision, options))
      }
      const timer = setTimeout(() => settle('timeout'), Math.max(0, this.config.approvalTimeoutMs))
      timer.unref?.()
      const pending: PendingApproval = { record, event: requestEvent, options, resolve: settle }
      record.pendingApprovals.set(requestId, pending)
      this.pendingByRequestId.set(requestId, pending)
      // Emit only after the pending entry exists so a reload sees it.
      this.emitEvent(record, requestEvent)
      this.audit?.append({
        kind: 'approval_request',
        sessionId: record.meta.id,
        workspace: record.meta.workspace,
        requestId,
        toolCallId: toolCallId || undefined,
        toolName: toolName ?? undefined,
      })
    })
  }

  private permissionOutcome(
    decision: ApprovalDecision,
    options: Array<{ optionId?: unknown; kind?: unknown }>,
  ): unknown {
    const find = (kind: string): string | null => {
      const option = options.find(item => item.kind === kind && typeof item.optionId === 'string')
      return option && typeof option.optionId === 'string' ? option.optionId : null
    }
    if (decision === 'cancelled') return { outcome: { outcome: 'cancelled' } }
    if (decision === 'allow') {
      const allow = find('allow_once') ?? options.find(o => typeof o.optionId === 'string')?.optionId ?? 'allow-once'
      return { outcome: { outcome: 'selected', optionId: allow } }
    }
    const reject =
      find('reject_once') ??
      find('reject_always') ??
      options.find(o => typeof o.optionId === 'string' && String(o.optionId).startsWith('reject'))?.optionId ??
      'reject-once'
    return { outcome: { outcome: 'selected', optionId: reject } }
  }

  /** Remember recent outcomes so a second window gets "already handled" instead of a bare error. */
  private rememberSettled(requestId: string, decision: ApprovalDecision): void {
    const at = this.now()
    this.settledApprovals.set(requestId, { decision, at })
    if (this.settledApprovals.size > 200) {
      for (const [id, entry] of this.settledApprovals) {
        if (at - entry.at > 600_000) this.settledApprovals.delete(id)
      }
    }
  }

  respondApproval(requestId: string, decision: 'allow' | 'reject'): void {
    const pending = this.pendingByRequestId.get(requestId)
    if (!pending) {
      const settled = this.settledApprovals.get(requestId)
      if (settled) {
        const outcome = settled.decision === 'allow' ? '已允许' : settled.decision === 'reject' ? '已拒绝' : '已结束'
        throw new ShellError('approval_already_resolved', `该审批已被另一个窗口处理（${outcome}）`)
      }
      throw new ShellError('unknown_approval', `no pending approval: ${requestId}`)
    }
    pending.resolve(decision)
  }

  private rejectApprovals(record: SessionRecord, decision: ApprovalDecision): void {
    for (const pending of [...record.pendingApprovals.values()]) {
      pending.resolve(decision)
    }
  }

  /** Fail closed: when the last UI client disconnects, every pending approval is withdrawn. */
  onClientCountChange(count: number): void {
    if (count > 0) return
    for (const pending of [...this.pendingByRequestId.values()]) {
      pending.resolve('cancelled')
    }
  }

  // ---------- prompt / cancel / config / close / load ----------

  async prompt(sessionId: string, text: unknown, images?: unknown): Promise<{ stopReason: string }> {
    const record = this.getRecord(sessionId)
    if (record.closed) throw new ShellError('session_closed', 'session is closed')
    const imageValidation = normalizePromptImages(images)
    if (!imageValidation.ok) throw new ShellError('bad_prompt', imageValidation.message)
    const promptImages = imageValidation.images
    const promptText = typeof text === 'string' ? text : ''
    if (promptText.trim().length === 0 && promptImages.length === 0) {
      throw new ShellError('bad_prompt', 'prompt text must be a non-empty string')
    }
    if (record.running) {
      throw new ShellError('prompt_in_flight', 'a prompt is already in flight for this session')
    }

    const priorEvents = record.events.slice()
    record.running = true
    if (record.idleTimer) {
      clearTimeout(record.idleTimer)
      record.idleTimer = null
    }
    this.emitStatus(record, 'running')
    this.emitEvent(record, { type: 'turn_start', turnId: randomUUID() })
    this.emitEvent(record, {
      type: 'user',
      messageId: randomUUID(),
      text: promptText,
      ...promptImages.length > 0 ? { imageCount: promptImages.length } : {},
    })
    // Auto title policy: seed placeholders (including greetings), upgrade them to the first
    // substantive prompt, never churn a derived topic title and never override manual renames.
    const titleDecision = decideAutoTitle(
      record.meta.title,
      record.meta.titleSource,
      promptText.trim().length > 0 ? promptText : '图片',
    )
    if (titleDecision !== null) {
      record.meta.title = titleDecision
      record.meta.titleSource = 'auto'
    }
    this.persistMeta(record)

    let failed: ShellError | null = null
    let stopReason = 'error'
    try {
      await this.ensureUpstream(record)
      if (record.closed) throw new ShellError('session_closed', 'session was closed during turn setup')
      const proc = record.upstream
      const upstreamId = record.upstreamSessionId
      if (!proc?.alive || !upstreamId) {
        throw new ShellError('upstream_unavailable', 'upstream ACP process is unavailable')
      }

      let payload = promptText
      if (record.meta.needsSummary) {
        const summary = buildColdStartSummary(priorEvents)
        record.meta.needsSummary = false
        if (summary) {
          payload = wrapColdStartPrompt(summary, promptText)
          this.emitEvent(record, {
            type: 'note',
            kind: 'cold_start_summary',
            text: '上游为新会话，已将此前对话摘要随本次提问注入。',
          })
        }
      }
      this.persistMeta(record)

      const result = await proc.prompt(upstreamId, payload, this.config.promptTimeoutMs, promptImages)
      stopReason = result.stopReason
      this.emitEvent(record, { type: 'turn_end', stopReason })
    } catch (error) {
      const code = error instanceof ShellError
        ? error.code
        : error instanceof AcpError
          ? String(error.code)
          : 'prompt_failed'
      const rawMessage = error instanceof Error ? error.message : String(error)
      const message = promptImages.length > 0 ? translateImageRejection(rawMessage) : rawMessage
      this.emitEvent(record, { type: 'error', code, message })
      this.emitEvent(record, { type: 'turn_end', stopReason: 'error' })
      failed = error instanceof ShellError ? error : new ShellError(code, message)
    } finally {
      record.running = false
      this.rejectApprovals(record, 'cancelled')
      const alive = record.upstream?.alive === true
      const nextStatus: SessionStatus = record.closed ? 'closed' : failed && !alive ? 'error' : 'idle'
      this.emitStatus(record, nextStatus)
      this.persistMeta(record)
      this.scheduleIdleRecycle(record)
    }
    if (failed) throw failed
    return { stopReason }
  }

  cancel(sessionId: string): void {
    const record = this.getRecord(sessionId)
    if (!record.running) return
    if (record.upstream?.alive && record.upstreamSessionId) {
      record.upstream.cancel(record.upstreamSessionId)
    }
    this.rejectApprovals(record, 'cancelled')
  }

  async setConfig(sessionId: string, configId: unknown, value: unknown): Promise<{ configOptions: ConfigOption[] }> {
    const record = this.getRecord(sessionId)
    if (record.closed) throw new ShellError('session_closed', 'session is closed')
    if (typeof configId !== 'string' || typeof value !== 'string') {
      throw new ShellError('bad_config', 'configId and value must be strings')
    }
    if (configId === 'model') {
      const providerId = providerForModelValue(value)
      if (providerId && !configuredModelProviders(this.config).has(providerId)) {
        throw new ShellError('missing_credential', `未配置 ${providerId} 厂商的 API Key，无法使用该厂商模型`)
      }
    }
    await this.ensureUpstream(record)
    const proc = record.upstream
    const upstreamId = record.upstreamSessionId
    if (!proc?.alive || !upstreamId) {
      throw new ShellError('upstream_unavailable', 'upstream ACP process is unavailable')
    }
    const result = await proc.setConfigOption(upstreamId, configId, value)
    const full = normalizeConfigOptions(result.configOptions ?? record.configOptions)
    this.rememberModelCatalog(full)
    record.configOptions = this.resolveModelConfig(full, false).options
    if (configId === 'model') {
      const selected = record.configOptions.find(option => option.id === 'model')?.currentValue
      this.rememberLastModel(selected)
    }
    this.emitEvent(record, { type: 'config', configOptions: record.configOptions })
    this.persistMeta(record)
    this.scheduleIdleRecycle(record)
    return { configOptions: record.configOptions }
  }

  async closeSession(sessionId: string): Promise<void> {
    const record = this.getRecord(sessionId)
    if (record.closed) return
    record.closed = true
    if (record.idleTimer) {
      clearTimeout(record.idleTimer)
      record.idleTimer = null
    }
    this.rejectApprovals(record, 'cancelled')
    if (record.recycling) await record.recycling
    const proc = record.upstream
    record.upstream = null
    if (proc?.alive) {
      if (record.upstreamSessionId) {
        try {
          await proc.closeSession(record.upstreamSessionId)
        } catch {
          // Best effort: the process is killed below anyway.
        }
      }
      await proc.kill()
    }
    this.persistMeta(record)
    this.emitStatus(record, 'closed')
  }

  /** Full-text search across all on-disk session transcripts (read-only). */
  searchSessions(queryInput: unknown): SessionSearchResult {
    const query = typeof queryInput === 'string' ? queryInput.trim() : ''
    if (!query) throw new ShellError('bad_query', '搜索词必须是非空字符串')
    if (query.length > 200) throw new ShellError('bad_query', '搜索词最长 200 字')
    return searchSessionsOnDisk(join(this.config.dataDir, 'sessions'), query)
  }

  /** Export one session's full on-disk transcript as Markdown (memory window may be trimmed). */
  exportSession(sessionId: string, includeToolsInput: unknown): { fileName: string; markdown: string } {
    const record = this.getRecord(sessionId)
    const events = this.store.readEvents(sessionId)
    const markdown = exportMarkdown(
      {
        id: record.meta.id,
        title: record.meta.title,
        workspace: record.meta.workspace,
        createdAt: record.meta.createdAt,
        updatedAt: record.meta.updatedAt,
      },
      events,
      { includeTools: includeToolsInput === true },
    )
    return { fileName: exportFileName(record.meta), markdown }
  }

  /** Active export folder: test env override > settings exportDir > <dataRoot>/exports. */
  resolveExportDir(): { path: string; defaultPath: string; configured: string | null } {
    const defaultPath = join(dirname(this.config.dataDir), 'exports')
    const envDir = process.env.ZHIXU_LING_EXPORT_DIR?.trim()
    const path = envDir && isAbsolute(envDir)
      ? envDir
      : this.config.exportDir && isAbsolute(this.config.exportDir)
        ? this.config.exportDir
        : defaultPath
    return { path, defaultPath, configured: this.config.exportDir ?? null }
  }

  /** Persist a user-chosen export folder; empty input resets to the default. */
  setExportDir(input: unknown): { path: string; configured: string | null } {
    if (input === null || input === undefined || (typeof input === 'string' && !input.trim())) {
      patchConfigFile(this.config.configPath, { exportDir: undefined })
      this.config.exportDir = undefined
      const resolved = this.resolveExportDir()
      return { path: resolved.path, configured: null }
    }
    if (typeof input !== 'string') throw new ShellError('bad_directory', '导出目录必须是字符串路径')
    const trimmed = input.trim()
    if (!isAbsolute(trimmed)) throw new ShellError('bad_directory', '导出目录必须是绝对路径')
    const target = join(trimmed)
    try {
      mkdirSync(target, { recursive: true })
    } catch (error) {
      throw new ShellError('bad_directory', `导出目录不可用：${error instanceof Error ? error.message : String(error)}`)
    }
    patchConfigFile(this.config.configPath, { exportDir: target })
    this.config.exportDir = target
    return { path: target, configured: target }
  }

  /** Open the export folder in Explorer (no-op reveal in test environments). */
  openExportDir(): { opened: boolean; path: string } {
    const { path } = this.resolveExportDir()
    mkdirSync(path, { recursive: true })
    if (process.env.ZHIXU_LING_NO_SHELL === '1' || process.platform !== 'win32') return { opened: false, path }
    try {
      const child = spawn('explorer.exe', [`"${path}"`], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true })
      child.unref()
      return { opened: true, path }
    } catch {
      return { opened: false, path }
    }
  }

  /**
   * Reliable desktop export path: write the Markdown into the resolved export
   * folder and, in the real desktop shell, reveal it in Explorer. The embedded
   * WebView2 drops both blob: and Content-Disposition anchor downloads
   * (verified 2026-12-24), so the local gateway performs the disk round-trip.
   */
  exportSessionToDisk(
    sessionId: string,
    options: { includeTools?: unknown; reveal?: unknown } = {},
  ): { fileName: string; path: string; bytes: number; revealed: boolean } {
    const file = this.exportSession(sessionId, options.includeTools)
    const exportsDir = this.resolveExportDir().path
    mkdirSync(exportsDir, { recursive: true })

    const ext = '.md'
    const stem = file.fileName.endsWith(ext) ? file.fileName.slice(0, -ext.length) : file.fileName
    let target = join(exportsDir, file.fileName)
    let counter = 2
    while (existsSync(target)) {
      target = join(exportsDir, `${stem}-${counter}${ext}`)
      counter += 1
    }
    writeFileSync(target, file.markdown, 'utf8')

    let revealed = false
    if (options.reveal === true && process.env.ZHIXU_LING_NO_SHELL !== '1' && process.platform === 'win32') {
      try {
        // /select,"<path>" must be a single verbatim argument with embedded quotes.
        const child = spawn('explorer.exe', [`/select,"${target}"`], {
          detached: true,
          stdio: 'ignore',
          windowsVerbatimArguments: true,
        })
        child.unref()
        // Explorer commonly exits non-zero even on success; do not inspect the code.
        revealed = true
      } catch {
        revealed = false
      }
    }
    return { fileName: file.fileName, path: target, bytes: Buffer.byteLength(file.markdown, 'utf8'), revealed }
  }

  /** Manual rename; the title is canonicalized to a single short line and marked user-owned. */
  async renameSession(sessionId: string, titleInput: unknown): Promise<SessionSummary> {
    const record = this.getRecord(sessionId)
    const title = typeof titleInput === 'string' ? compactTitle(titleInput) : ''
    if (!title) throw new ShellError('bad_title', '标题必须是非空文本')
    record.meta.title = title
    record.meta.titleSource = 'user'
    this.persistMeta(record)
    return this.summaryOf(record)
  }

  async deleteSession(sessionId: string): Promise<void> {
    const record = this.getRecord(sessionId)
    if (record.running) {
      throw new ShellError('session_busy', '会话正在运行，请先取消本轮再删除')
    }
    if (record.idleTimer) {
      clearTimeout(record.idleTimer)
      record.idleTimer = null
    }
    this.rejectApprovals(record, 'cancelled')
    if (record.recycling) await record.recycling
    const proc = record.upstream
    const upstreamId = record.upstreamSessionId
    record.upstream = null
    record.closed = true
    if (proc?.alive) {
      if (upstreamId) {
        try {
          await proc.closeSession(upstreamId)
        } catch {
          // Best effort: the process is killed below anyway.
        }
      }
      await proc.kill()
    }
    this.records.delete(sessionId)
    this.store.delete(sessionId)
    this.removeUpstreamSessionData(upstreamId)
  }

  private removeUpstreamSessionData(upstreamSessionId: string | null): void {
    if (!upstreamSessionId || !this.config.dshHome) return
    const sessionsRoot = join(this.config.dshHome, 'sessions')
    if (!existsSync(sessionsRoot)) return
    const targets = [`session-${upstreamSessionId}`, upstreamSessionId]
    try {
      for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        for (const target of targets) {
          const candidate = join(sessionsRoot, entry.name, target)
          if (existsSync(candidate)) rmSync(candidate, { recursive: true, force: true })
        }
      }
    } catch {
      // Deleting the shell transcript already succeeded; leftover upstream persistence is harmless.
    }
  }

  /**
   * Load one session for the UI. Without `beforeSeq` it returns the newest in-memory window;
   * with `beforeSeq` it pages older events from events.jsonl (newest page first) so long
   * conversations can load history without keeping everything in memory.
   */
  loadSession(sessionId: string, options: { beforeSeq?: number; limit?: number } = {}): {
    session: SessionSummary
    status: SessionStatus
    events: StoredEvent[]
    trimmed: boolean
    hasMore: boolean
    pendingApprovals: ApprovalRequestEvent[]
    configOptions: ConfigOption[]
  } {
    const record = this.getRecord(sessionId)
    const configOptions = this.resolveModelConfig(this.applyModelCatalog(record.configOptions), false).options
    if (JSON.stringify(record.meta.configOptions) !== JSON.stringify(configOptions)) {
      record.configOptions = configOptions
      record.meta.configOptions = configOptions
      this.store.saveMeta(record.meta)
    }
    let events = record.events
    let hasMore = record.trimmed
    const beforeSeq = options.beforeSeq
    if (typeof beforeSeq === 'number' && Number.isFinite(beforeSeq)) {
      const all = this.store.readEvents(record.meta.id)
      const older = all.filter(entry => entry.seq < beforeSeq)
      const requested = typeof options.limit === 'number' && Number.isFinite(options.limit) ? Math.floor(options.limit) : 200
      const limit = Math.max(1, Math.min(requested, 1000))
      events = older.slice(Math.max(0, older.length - limit))
      hasMore = older.length > events.length
    }
    return {
      session: this.summaryOf(record),
      status: record.closed ? 'closed' : record.status,
      events,
      trimmed: record.trimmed,
      hasMore,
      pendingApprovals: [...record.pendingApprovals.values()].map(pending => pending.event),
      configOptions,
    }
  }

  private scheduleIdleRecycle(record: SessionRecord): void {
    if (this.config.idleTimeoutMs <= 0) return
    if (record.idleTimer) clearTimeout(record.idleTimer)
    record.idleTimer = setTimeout(() => {
      record.idleTimer = null
      void this.recycle(record)
    }, this.config.idleTimeoutMs)
    record.idleTimer.unref?.()
  }

  private async recycle(record: SessionRecord): Promise<void> {
    if (record.running || record.closed || !record.upstream) return
    if (record.recycling) return record.recycling
    const task = this.doRecycle(record)
    record.recycling = task
    try {
      await task
    } finally {
      if (record.recycling === task) record.recycling = null
    }
  }

  private async doRecycle(record: SessionRecord): Promise<void> {
    const proc = record.upstream
    record.upstream = null
    if (!proc) return
    if (record.upstreamSessionId) {
      try {
        await proc.closeSession(record.upstreamSessionId)
      } catch {
        // The kill below still releases the process.
      }
    }
    await proc.kill()
    // A prompt may have queued on record.recycling while the old process was shutting down.
    if (!record.closed && !record.running) {
      this.emitStatus(record, 'parked')
      this.persistMeta(record)
    }
  }

  hasRunningSession(): boolean {
    for (const record of this.records.values()) if (record.running) return true
    return false
  }

  runningSessions(): SessionSummary[] {
    return [...this.records.values()].filter(record => record.running).map(record => this.summaryOf(record))
  }

  /** Recompute model groups for loaded sessions after a provider key is saved or cleared. */
  private refreshModelAvailability(): void {
    for (const record of this.records.values()) {
      const full = this.applyModelCatalog(record.configOptions)
      const { options } = this.resolveModelConfig(full, false)
      if (JSON.stringify(options) !== JSON.stringify(record.configOptions)) {
        this.updateRecordConfig(record, options, true)
      }
    }
  }

  /** Recycle idle per-session upstream processes so the next prompt picks up changed credentials. */
  async recycleUpstreamsForCredentialChange(): Promise<void> {
    await this.recycleIdleUpstreams('会话正在运行，请等待本轮结束或取消后再更换 API Key')
    this.refreshModelAvailability()
  }

  /** Recycle idle per-session upstream processes so the next prompt picks up a changed permission mode. */
  async recycleUpstreamsForPermissionModeChange(): Promise<void> {
    await this.recycleIdleUpstreams('会话正在运行，请等待本轮结束或取消后再切换审批级别')
  }

  /** Recycle idle per-session upstream processes so the next prompt picks up changed config (extensions use this). */
  async recycleIdleUpstreams(busyMessage: string): Promise<void> {
    if (this.hasRunningSession()) {
      throw new ShellError('session_busy', busyMessage)
    }
    await Promise.all([...this.records.values()].map(record => this.recycle(record)))
  }

  async shutdown(): Promise<void> {
    await Promise.all(
      [...this.records.values()].map(async record => {
        if (record.idleTimer) clearTimeout(record.idleTimer)
        this.rejectApprovals(record, 'cancelled')
        const proc = record.upstream
        record.upstream = null
        await proc?.kill()
      }),
    )
  }
}
