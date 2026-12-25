import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 权限审计日志在达到该字节数后轮转为 `<file>.1`（保留一份历史）。 */
export const DEFAULT_PERMISSION_AUDIT_MAX_BYTES = 5 * 1024 * 1024

export type PermissionAuditKind =
  | 'approval_request'
  | 'approval_resolved'
  | 'permission_mode'
  | 'permission_state'
  | 'guard_blocked'

/** 一条权限审计事件；只记结构化元数据，不落工具入参、提示词或凭据。 */
export interface PermissionAuditEntry {
  kind: PermissionAuditKind
  sessionId?: string
  upstreamSessionId?: string
  workspace?: string
  requestId?: string
  toolCallId?: string
  toolName?: string
  decision?: string
  previousMode?: string
  mode?: string
  preset?: string
  sandbox?: string
  approval?: string
  turn?: number
}

interface PermissionAuditRecord extends PermissionAuditEntry {
  ts: string
}

export interface PermissionAuditOptions {
  maxBytes?: number
  now?: () => number
  onError?: (message: string) => void
}

const MAX_FIELD_CHARS = 500

/** 去掉控制字符并限长，避免日志注入与超长路径撑爆单行。 */
function cleanText(value: unknown, max = MAX_FIELD_CHARS): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  if (!text) return undefined
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function sanitize(entry: PermissionAuditEntry): PermissionAuditEntry {
  const out: PermissionAuditEntry = { kind: entry.kind }
  for (const [key, value] of Object.entries(entry)) {
    if (key === 'kind') continue
    if (key === 'turn') {
      if (typeof value === 'number' && Number.isFinite(value)) out.turn = Math.trunc(value)
      continue
    }
    const cleaned = cleanText(value)
    if (cleaned === undefined) continue
    switch (key) {
      case 'sessionId': out.sessionId = cleaned; break
      case 'upstreamSessionId': out.upstreamSessionId = cleaned; break
      case 'workspace': out.workspace = cleaned; break
      case 'requestId': out.requestId = cleaned; break
      case 'toolCallId': out.toolCallId = cleaned; break
      case 'toolName': out.toolName = cleaned; break
      case 'decision': out.decision = cleaned; break
      case 'previousMode': out.previousMode = cleaned; break
      case 'mode': out.mode = cleaned; break
      case 'preset': out.preset = cleaned; break
      case 'sandbox': out.sandbox = cleaned; break
      case 'approval': out.approval = cleaned; break
      default: break
    }
  }
  return out
}

/** 权限审计日志文件路径：`<dataDir>/audit/permissions.jsonl`。 */
export function permissionAuditPath(dataDir: string): string {
  return join(dataDir, 'audit', 'permissions.jsonl')
}

/**
 * 追加写入的权限审计日志（JSONL）：审批请求/结果、权限档位切换、上游权限状态、guard 拦截。
 * 写入失败不影响正在进行的会话；超过大小上限时轮转为 `<file>.1`。
 */
export class PermissionAuditLog {
  readonly file: string
  private readonly maxBytes: number
  private readonly now: () => number
  private readonly onError?: (message: string) => void

  constructor(dataDir: string, options: PermissionAuditOptions = {}) {
    this.file = permissionAuditPath(dataDir)
    this.maxBytes = options.maxBytes ?? DEFAULT_PERMISSION_AUDIT_MAX_BYTES
    this.now = options.now ?? (() => Date.now())
    this.onError = options.onError
  }

  append(entry: PermissionAuditEntry): void {
    const record: PermissionAuditRecord = {
      ts: new Date(this.now()).toISOString(),
      ...sanitize(entry),
    }
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      this.rotateIfNeeded()
      appendFileSync(this.file, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 })
    } catch (error) {
      this.onError?.(`permission audit write failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private rotateIfNeeded(): void {
    if (this.maxBytes <= 0 || !existsSync(this.file)) return
    let size = 0
    try {
      size = statSync(this.file).size
    } catch {
      return
    }
    if (size < this.maxBytes) return
    const rotated = `${this.file}.1`
    try {
      rmSync(rotated, { force: true })
      renameSync(this.file, rotated)
    } catch (error) {
      this.onError?.(`permission audit rotation failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
