import type { ConfigOption, NormalizedEvent } from './protocol.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Map one upstream `session/update` payload into shell events; never throws on unknown shapes. */
export function normalizeUpdate(update: unknown): NormalizedEvent[] {
  if (!isRecord(update)) {
    return [{ type: 'unknown_update', sessionUpdate: 'invalid', update }]
  }
  const kind = asString(update.sessionUpdate)

  if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
    const content = update.content
    const messageId = asString(update.messageId)
    if (isRecord(content) && content.type === 'text' && typeof content.text === 'string') {
      if (content.text.length === 0) return []
      const type = kind === 'agent_message_chunk' ? 'text' : 'thought'
      return [{ type, messageId, delta: true, text: content.text }]
    }
    return [{ type: 'unknown_update', sessionUpdate: kind, update }]
  }

  if (kind === 'tool_call') {
    return [{
      type: 'tool_call',
      toolCallId: asString(update.toolCallId),
      name: asString(update.title),
      kind: asString(update.kind, 'other'),
      status: asString(update.status, 'in_progress'),
      input: update.rawInput ?? null,
    }]
  }

  if (kind === 'tool_call_update') {
    return [{
      type: 'tool_call_update',
      toolCallId: asString(update.toolCallId),
      status: asString(update.status, 'unknown'),
      content: Array.isArray(update.content) ? update.content : [],
    }]
  }

  if (kind === 'usage_update') {
    const used = finiteNumber(update.used)
    const size = finiteNumber(update.size)
    if (used !== null && size !== null) return [{ type: 'usage', used, size }]
    return [{ type: 'unknown_update', sessionUpdate: kind, update }]
  }

  if (kind === 'config_option_update') {
    if (Array.isArray(update.configOptions)) {
      return [{ type: 'config', configOptions: update.configOptions as ConfigOption[] }]
    }
    return [{ type: 'unknown_update', sessionUpdate: kind, update }]
  }

  return [{ type: 'unknown_update', sessionUpdate: kind || 'unknown', update }]
}
