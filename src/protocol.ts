/** Stable shell-side protocol between gateway and UI. */

/** Rust supervisor recognizes this graceful exit code and spawns a fresh gateway child. */
export const GATEWAY_RESTART_EXIT_CODE = 42
/** Leave the old HTTP/WS process alive long enough for windows to reload the latest web assets. */
export const GATEWAY_RESTART_RELOAD_DELAY_MS = 1500

export interface ConfigOption {
  id: string
  name?: string
  category?: string
  type?: string
  currentValue?: unknown
  options?: unknown[]
  [key: string]: unknown
}

export type SessionStatus = 'idle' | 'running' | 'parked' | 'closed' | 'error'

export type PermissionMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export interface SessionSummary {
  id: string
  workspace: string
  title: string
  /** 'user' titles are manual renames and must not be overwritten by auto title policy. */
  titleSource?: 'auto' | 'user'
  createdAt: number
  updatedAt: number
  status: SessionStatus
}

export interface StoredEvent {
  seq: number
  ts: number
  event: NormalizedEvent
}

/** 握手帧：核心字段之外，可选特性可经 hello 钩子追加字段。 */
export interface HelloMessage {
  type: 'hello'
  protocol: 'zhixu-ling/1'
  gatewayVersion: string
  upstreamVersion: string | null
  /** Legacy model id → canonical catalog id (`src/model-options.ts` single source). */
  modelAliases: Record<string, string>
  sessions: SessionSummary[]
  [key: string]: unknown
}

/** Envelopes sent over the WebSocket. */
export type ServerMessage =
  | HelloMessage
  | { type: 'event'; sessionId: string; seq: number; ts: number; event: NormalizedEvent }
  | { type: 'result'; reqId: string | null; ok: true; data: unknown }
  | { type: 'result'; reqId: string | null; ok: false; error: { code: string; message: string } }
  | { type: 'session.loaded'; reqId: string | null; session: SessionSummary; status: SessionStatus; events: StoredEvent[]; pendingApprovals: ApprovalRequestEvent[] }
  | { type: 'ui.reload' }
  | { type: 'error'; code: string; message: string }
  | { type: 'pong' }

export type ClientMessage =
  | { type: 'auth'; token: string; reqId?: string }
  | { type: 'ping'; reqId?: string }
  | { type: 'fs.pickDirectory'; reqId?: string; initialPath?: string }
  | { type: 'billing.balances'; reqId?: string }
  | { type: 'update.check'; reqId?: string }
  | { type: 'update.preflight'; reqId?: string }
  | { type: 'gateway.restart'; reqId?: string; delayMs?: number }
  | { type: 'credentials.status'; reqId?: string }
  | { type: 'credentials.save'; reqId?: string; apiKey: string; baseUrl?: string; provider?: string }
  | { type: 'credentials.clear'; reqId?: string; provider?: string }
  | { type: 'permission.get'; reqId?: string }
  | { type: 'permission.set'; reqId?: string; mode: PermissionMode }
  | { type: 'token.rotate'; reqId?: string }
  | { type: 'usage.today'; reqId?: string }
  | { type: 'usage.session'; reqId?: string; sessionId: string }
  | { type: 'usage.models'; reqId?: string; days?: number }
  | { type: 'usage.cacheDiagnostics'; reqId?: string; days?: number }
  | { type: 'workspace.tree'; reqId?: string; sessionId: string; path?: string }
  | { type: 'workspace.read'; reqId?: string; sessionId: string; path: string; full?: boolean }
  | {
      type: 'workspace.write'
      reqId?: string
      sessionId: string
      path: string
      content: string
      expectedMtimeMs?: number
    }
  | { type: 'workspace.create'; reqId?: string; sessionId: string; path: string; kind: 'file' | 'directory' }
  | { type: 'workspace.rename'; reqId?: string; sessionId: string; path: string; newPath: string }
  | { type: 'workspace.delete'; reqId?: string; sessionId: string; path: string; recursive?: boolean }
  | { type: 'workspace.reveal'; reqId?: string; sessionId: string; path: string }
  | { type: 'media.sign'; reqId?: string; sessionId: string; path: string }
  | { type: 'localFile.revealImage'; reqId?: string; path: string }
  | { type: 'localFile.revealMedia'; reqId?: string; path: string }
  | { type: 'ui.openExternal'; reqId?: string; url: string }
  | { type: 'ui.reload'; reqId?: string }
  | { type: 'session.create'; reqId?: string; workspace: string }
  | { type: 'session.list'; reqId?: string }
  | { type: 'session.load'; reqId?: string; sessionId: string; beforeSeq?: number; limit?: number }
  | { type: 'session.prompt'; reqId?: string; sessionId: string; text: string; images?: unknown }
  | { type: 'session.cancel'; reqId?: string; sessionId: string }
  | { type: 'session.close'; reqId?: string; sessionId: string }
  | { type: 'session.delete'; reqId?: string; sessionId: string }
  | { type: 'session.rename'; reqId?: string; sessionId: string; title: string }
  | { type: 'session.search'; reqId?: string; query: string }
  | { type: 'session.export'; reqId?: string; sessionId: string; includeTools?: boolean }
  | { type: 'session.exportSave'; reqId?: string; sessionId: string; includeTools?: boolean; reveal?: boolean }
  | { type: 'exportDir.get'; reqId?: string }
  | { type: 'exportDir.set'; reqId?: string; path: string }
  | { type: 'exportDir.open'; reqId?: string }
  | { type: 'knowledge.status'; reqId?: string }
  | { type: 'knowledge.reindex'; reqId?: string; force?: boolean }
  | { type: 'knowledge.search'; reqId?: string; query: string; limit?: number }
  | { type: 'knowledge.ask'; reqId?: string; query: string }
  | { type: 'knowledge.openDocument'; reqId?: string; path: string }
  | { type: 'knowledge.distill'; reqId?: string; sessionId: string; force?: boolean; auto?: boolean }
  | { type: 'knowledge.distillAll'; reqId?: string; force?: boolean }
  | { type: 'knowledge.distillStatus'; reqId?: string }
  | { type: 'knowledge.health'; reqId?: string; apply?: boolean }
  | { type: 'capabilities.status'; reqId?: string; workspace?: string }
  | { type: 'capabilities.probe'; reqId?: string; workspace?: string }
  | { type: 'capabilities.toolContract'; reqId?: string; server?: string; tool: string }
  | { type: 'capabilities.toolGuide'; reqId?: string; server: string }
  | { type: 'speech.status'; reqId?: string }
  | { type: 'speech.transcribe'; reqId?: string; audioBase64: string }
  | { type: 'speech.synthesize'; reqId?: string; text: string; voice?: string }
  | { type: 'tts.status'; reqId?: string }
  | { type: 'tts.configure'; reqId?: string; autoRead?: boolean; voice?: string }
  | {
      type: 'knowledge.configure'
      reqId?: string
      autoDistill?: boolean
      askIncludeDistilled?: boolean
      localGeneration?: boolean
      localModel?: string
    }
  | { type: 'session.setConfig'; reqId?: string; sessionId: string; configId: string; value: string }
  | { type: 'approval.respond'; reqId?: string; requestId: string; decision: 'allow' | 'reject' }
  | { type: 'ui.theme'; reqId?: string; theme: 'warm' | 'cool' }

export type NormalizedEvent =
  | { type: 'turn_start'; turnId: string }
  | { type: 'user'; messageId: string; text: string; imageCount?: number }
  | { type: 'text'; messageId: string; delta: true; text: string }
  | { type: 'thought'; messageId: string; delta: true; text: string }
  | { type: 'tool_call'; toolCallId: string; name: string; kind: string; status: string; input: unknown }
  | { type: 'tool_call_update'; toolCallId: string; status: string; content: unknown[] }
  | { type: 'usage'; used: number; size: number }
  | TelemetryEvent
  | { type: 'config'; configOptions: ConfigOption[] }
  | { type: 'note'; kind: string; text: string; data?: unknown }
  | { type: 'unknown_update'; sessionUpdate: string; update: unknown }
  | { type: 'turn_end'; stopReason: string }
  | { type: 'error'; code: string; message: string; fatal?: boolean }
  | ApprovalRequestEvent
  | ApprovalResolvedEvent
  | { type: 'status'; status: SessionStatus; detail?: string }

/** 审批请求事件；可选特性可通过 declaration merging 追加只读补充字段。 */
export interface ApprovalRequestEvent {
  type: 'approval_request'
  requestId: string
  toolCallId: string
  toolName: string | null
  toolInput: unknown | null
  justification: string | null
  options: unknown[]
  deadlineAt: number
}

export interface TelemetryEvent {
  type: 'telemetry'
  turn?: number
  step?: number
  provider?: string
  model?: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** 缓存写入 TTL 子集（5m/1h），由上游按厂商标注；缺省表示无拆分。 */
  cacheWrite5mTokens?: number
  cacheWrite1hTokens?: number
  reasoningTokens?: number
  contextInputTokens: number
  cacheHitRate: number | null
  stepDurationMs?: number | null
  tokensPerSecond?: number | null
}

export interface ApprovalResolvedEvent {
  type: 'approval_resolved'
  requestId: string
  decision: 'allow' | 'reject' | 'timeout' | 'cancelled'
  auto?: boolean
}
