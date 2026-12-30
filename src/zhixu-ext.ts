import type { NormalizedEvent } from './protocol.ts'

/**
 * 智序（zhixu-harness）显式扩展接口——智灵唯一的上游接入方式。
 *
 * - `initialize` 结果通过 `_meta.zhixu` 宣告协议版本与能力；没有它就不是智序，网关拒绝启动会话；
 * - 上游按 ACP 扩展通知 `_zhixu/session_event` 主动上报用量/压缩事件；
 * - 权限档位由上游在恢复会话时按 `DSH_PERMISSION_MODE` 用自有 API 同步，智灵不读也不改会话日志。
 */

/** True when initialize advertises the 智序 extension protocol 1. */
export function supportsZhixuExt(initializeResult: unknown): boolean {
  if (typeof initializeResult !== 'object' || initializeResult === null) return false
  const meta = (initializeResult as { _meta?: unknown })._meta
  if (typeof meta !== 'object' || meta === null) return false
  const zhixu = (meta as { zhixu?: unknown }).zhixu
  if (typeof zhixu !== 'object' || zhixu === null) return false
  return (zhixu as { protocol?: unknown }).protocol === 1
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function positiveOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function applyUsageEvent(event: Record<string, unknown>): NormalizedEvent | null {
  const inputTokens = numberOrZero(event.inputTokens)
  const outputTokens = numberOrZero(event.outputTokens)
  const cacheReadTokens = numberOrZero(event.cacheReadTokens)
  const cacheWriteTokens = numberOrZero(event.cacheWriteTokens)
  if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens <= 0) return null
  const contextInputTokens = inputTokens + cacheReadTokens + cacheWriteTokens
  const cacheWrite5mTokens = positiveOrUndefined(event.cacheWrite5mTokens)
  const cacheWrite1hTokens = positiveOrUndefined(event.cacheWrite1hTokens)
  const reasoningTokens = positiveOrUndefined(event.reasoningTokens)
  return {
    type: 'telemetry',
    ...(typeof event.turn === 'number' ? { turn: event.turn } : {}),
    ...(typeof event.step === 'number' ? { step: event.step } : {}),
    ...(typeof event.provider === 'string' ? { provider: event.provider } : {}),
    ...(typeof event.model === 'string' ? { model: event.model } : {}),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(cacheWrite5mTokens === undefined ? {} : { cacheWrite5mTokens }),
    ...(cacheWrite1hTokens === undefined ? {} : { cacheWrite1hTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    stepDurationMs: finiteOrNull(event.stepDurationMs),
    tokensPerSecond: finiteOrNull(event.tokensPerSecond),
    contextInputTokens,
    cacheHitRate: contextInputTokens > 0 ? cacheReadTokens / contextInputTokens : null,
  }
}

function applyCompactionEvent(event: Record<string, unknown>): NormalizedEvent | null {
  const shadowedTokenCount = numberOrZero(event.shadowedTokenCount)
  const tokens = shadowedTokenCount >= 1000
    ? `${(shadowedTokenCount / 1000).toFixed(1)}k`
    : String(shadowedTokenCount)
  const data: Record<string, unknown> = { shadowedTokenCount }
  if (typeof event.provider === 'string') data.provider = event.provider
  if (typeof event.model === 'string') data.model = event.model
  return {
    type: 'note',
    kind: 'context_compacted',
    text: `上下文已自动压缩：较早约 ${tokens} tokens 的历史已替换为摘要，近期对话保留（原始记录仍在会话日志中）`,
    data,
  }
}

/**
 * Convert one `_zhixu/session_event` notification params into a gateway normalized event.
 * Returns null for ignored/unknown/malformed events.
 */
export function normalizeZhixuSessionEvent(params: unknown): NormalizedEvent | null {
  if (!isRecord(params)) return null
  const event = params.event
  if (!isRecord(event)) return null
  switch (event.type) {
    case 'usage':
      return applyUsageEvent(event)
    case 'compaction':
      return applyCompactionEvent(event)
    case 'compaction_error': {
      const message = typeof event.message === 'string' ? event.message.trim() : ''
      if (!message) return null
      return {
        type: 'note',
        kind: 'context_compaction_failed',
        text: `上下文压缩失败：${message.slice(0, 200)}（后续请求会重试）`,
      }
    }
    case 'guard_blocked':
      return {
        type: 'note',
        kind: 'guard_blocked',
        text: '本轮被运行护栏结束（步数 / 时长 / 工具预算上限），模型未能在收尾宽限内给出最终回复',
      }
    default:
      return null
  }
}
