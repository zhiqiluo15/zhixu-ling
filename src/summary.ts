import type { StoredEvent } from './protocol.ts'

const MAX_LINE_CHARS = 600
const MAX_TOOL_LINE_CHARS = 240
const MAX_SUMMARY_CHARS = 12000

/**
 * Cold-start summary uses two zones (2026-12-24, dual-view pattern):
 * - the newest records stay VERBATIM in a recent zone (recency wins for the active task);
 * - the older prefix is reduced to deterministic structured aggregates so decisions,
 *   touched files, commands and failures survive instead of being hard-truncated away.
 * The summary stays fully deterministic and dependency-free (no model/compressor calls).
 */
const RECENT_RATIO = 0.62
const RECENT_HEADER = '【最近对话（逐字摘录）】'
const ARCHIVE_USER_CHARS = 160
const ARCHIVE_USER_LIMIT = 12
const ARCHIVE_ASSISTANT_CHARS = 320
const ARCHIVE_ASSISTANT_LIMIT = 3
const ARCHIVE_FILE_LIMIT = 30
const ARCHIVE_COMMAND_CHARS = 200
const ARCHIVE_COMMAND_LIMIT = 12
const ARCHIVE_ISSUE_CHARS = 200
const ARCHIVE_ISSUE_LIMIT = 12

const BAD_STATUSES = new Set(['failed', 'error', 'rejected', 'timeout', 'cancelled', 'canceled'])

function compact(text: string, maxChars = MAX_LINE_CHARS): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return collapsed.slice(0, maxChars) + '…'
}

type Item =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'tool'; id: string; name: string; input: unknown; inputText: string; status?: string }

interface Issue {
  text: string
}

function toolInputText(input: unknown): string {
  if (input === null || input === undefined) return ''
  return compact(JSON.stringify(input), MAX_TOOL_LINE_CHARS)
}

function renderItem(item: Item): string {
  if (item.kind === 'user') return `用户：${item.text}`
  if (item.kind === 'assistant') return `助手：${item.text}`
  const input = item.inputText ? ` ${item.inputText}` : ''
  const status = item.status ? ` → ${item.status}` : ''
  return `工具调用 ${item.name}${input}${status}`
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)]
}

function extractPath(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const o = input as Record<string, unknown>
  for (const key of ['file_path', 'filePath', 'notebook_path', 'path', 'filename', 'file']) {
    const v = o[key]
    if (typeof v === 'string' && v.trim()) return compact(v, 120)
  }
  return null
}

function isExecuteTool(name: string, input: unknown): boolean {
  if (/pwsh|powershell|\bbash\b|\bzsh\b|\bsh\b|shell|terminal|command|exec|execute|run[_-]?command/i.test(name)) return true
  if (input && typeof input === 'object') {
    const o = input as Record<string, unknown>
    if (typeof o.command === 'string' || typeof o.script === 'string' || typeof o.cmd === 'string') return true
  }
  return false
}

function fileAction(name: string): string {
  if (/write|edit|create|patch|insert|notebook|delete|remove|move|rename|copy|mkdir|touch/i.test(name)) return '改'
  if (/read|view|cat|list|glob|grep|open|diff|search|find/i.test(name)) return '读'
  if (isExecuteTool(name, null)) return '执行'
  return '引用'
}

function commandText(item: Extract<Item, { kind: 'tool' }>): string {
  const input = item.input
  if (input && typeof input === 'object') {
    const o = input as Record<string, unknown>
    const c = o.command ?? o.script ?? o.cmd
    if (typeof c === 'string' && c.trim()) return compact(c, ARCHIVE_COMMAND_CHARS)
  }
  return compact(item.inputText || item.name, ARCHIVE_COMMAND_CHARS)
}

/** Build the structured archive block for records that fell out of the recent zone. */
function buildArchive(oldItems: Item[], issues: Issue[], budget: number, olderCount: number): string {
  const blocks: string[] = []
  let used = 0
  const add = (block: string): void => {
    if (!block) return
    if (used + block.length + 1 > budget) {
      const room = budget - used - 1
      if (room > 60) blocks.push(`${block.slice(0, room - 1)}…`)
      used = budget
      return
    }
    blocks.push(block)
    used += block.length + 1
  }

  add(`【早期历史结构化归档：${olderCount} 条更早记录】`)

  // Highest-signal compact facts first so tight budgets still keep them.
  const issueTexts = dedupe(issues.map(i => i.text)).slice(0, ARCHIVE_ISSUE_LIMIT)
  if (issueTexts.length) add(['未成功/需注意：', ...issueTexts.map(t => `- ${t}`)].join('\n'))

  const files = new Map<string, string>()
  const rank = (action: string): number => ({ 改: 3, 执行: 2, 读: 1, 引用: 0 })[action] ?? 0
  for (const item of oldItems) {
    if (item.kind !== 'tool') continue
    const p = extractPath(item.input)
    if (!p) continue
    const action = fileAction(item.name)
    const prev = files.get(p)
    if (!prev || rank(action) > rank(prev)) files.set(p, action)
  }
  if (files.size) {
    const list = [...files.entries()].slice(0, ARCHIVE_FILE_LIMIT).map(([p, a]) => `${p}(${a})`)
    const more = files.size > ARCHIVE_FILE_LIMIT ? ` 等 ${files.size} 个文件` : ''
    add(`涉及文件：${list.join('、')}${more}`)
  }

  const commands: string[] = []
  for (const item of oldItems) {
    if (item.kind !== 'tool' || !isExecuteTool(item.name, item.input)) continue
    const status = item.status ? ` → ${item.status}` : ''
    commands.push(`- ${commandText(item)}${status}`)
  }
  const commandLines = dedupe(commands).slice(0, ARCHIVE_COMMAND_LIMIT)
  if (commandLines.length) add(['执行命令：', ...commandLines].join('\n'))

  const asks = dedupe(
    oldItems
      .filter((i): i is Extract<Item, { kind: 'user' }> => i.kind === 'user')
      .map(i => compact(i.text, ARCHIVE_USER_CHARS)),
  )
  if (asks.length) {
    const shown = asks.slice(0, ARCHIVE_USER_LIMIT)
    const more = asks.length > ARCHIVE_USER_LIMIT
      ? [`- …（另有 ${asks.length - ARCHIVE_USER_LIMIT} 条用户消息已折叠）`]
      : []
    add(['用户需求与决定：', ...shown.map(t => `- ${t}`), ...more].join('\n'))
  }

  const conclusions = dedupe(
    oldItems
      .filter((i): i is Extract<Item, { kind: 'assistant' }> => i.kind === 'assistant')
      .map(i => compact(i.text, ARCHIVE_ASSISTANT_CHARS))
      .filter(Boolean),
  ).slice(-ARCHIVE_ASSISTANT_LIMIT)
  if (conclusions.length) add(['助手阶段性结论：', ...conclusions.map(t => `- ${t}`)].join('\n'))

  return blocks.join('\n')
}

/**
 * Deterministically summarize a prior transcript for cold-start context injection.
 * Short histories render in the legacy flat line format (byte-for-byte stable);
 * once the newest recency budget overflows, the older prefix is emitted as a
 * structured archive followed by a verbatim recent zone. Returns '' when empty.
 */
export function buildColdStartSummary(events: readonly StoredEvent[], maxChars = MAX_SUMMARY_CHARS): string {
  const items: Item[] = []
  const issues: Issue[] = []
  const toolIndex = new Map<string, number>()
  let pendingText: string[] = []

  const flushAssistant = (): void => {
    if (pendingText.length === 0) return
    items.push({ kind: 'assistant', text: compact(pendingText.join('')) })
    pendingText = []
  }

  for (const { event } of events) {
    if (event.type === 'user') {
      flushAssistant()
      items.push({ kind: 'user', text: compact(event.text) })
    } else if (event.type === 'text') {
      pendingText.push(event.text)
    } else if (event.type === 'tool_call') {
      flushAssistant()
      const item: Extract<Item, { kind: 'tool' }> = {
        kind: 'tool',
        id: event.toolCallId,
        name: event.name,
        input: event.input,
        inputText: toolInputText(event.input),
      }
      toolIndex.set(event.toolCallId, items.length)
      items.push(item)
    } else if (event.type === 'tool_call_update') {
      flushAssistant()
      const index = toolIndex.get(event.toolCallId)
      if (index !== undefined) {
        const item = items[index]
        if (item.kind === 'tool') {
          item.status = event.status
          if (BAD_STATUSES.has(event.status)) {
            issues.push({ text: compact(`工具 ${item.name}：${event.status}`, ARCHIVE_ISSUE_CHARS) })
          }
        }
      } else {
        const name = event.toolCallId
        items.push({ kind: 'tool', id: event.toolCallId, name, input: null, inputText: '', status: event.status })
        if (BAD_STATUSES.has(event.status)) {
          issues.push({ text: compact(`工具结果 ${name}：${event.status}`, ARCHIVE_ISSUE_CHARS) })
        }
      }
    } else if (event.type === 'error') {
      issues.push({ text: compact(`错误 ${event.code}：${event.message}`, ARCHIVE_ISSUE_CHARS) })
    } else if (event.type === 'approval_resolved' && event.decision !== 'allow') {
      issues.push({ text: compact(`审批结果：${event.decision}`, ARCHIVE_ISSUE_CHARS) })
    }
  }
  flushAssistant()

  if (items.length === 0) return ''

  // Walk backwards to reserve ~62% of the budget for the verbatim recent zone.
  const recentBudget = Math.floor(maxChars * RECENT_RATIO)
  let used = 0
  let split = items.length
  for (let i = items.length - 1; i >= 0; i--) {
    const len = renderItem(items[i]).length + 1
    if (used > 0 && used + len > recentBudget) break
    used += len
    split = i
  }

  const recentText = items.slice(split).map(renderItem).join('\n')
  // Short history: keep the exact legacy flat output (existing contract).
  if (split === 0) return recentText

  const archiveBudget = maxChars - recentText.length - RECENT_HEADER.length - 6
  const archive = buildArchive(items.slice(0, split), issues, Math.max(240, archiveBudget), split)
  const recentBlock = `${RECENT_HEADER}\n${recentText}`
  let out = archive ? `${archive}\n\n${recentBlock}` : recentBlock
  if (out.length > maxChars) out = `${out.slice(0, Math.max(0, maxChars - 1))}…`
  return out
}

/** Wrap the summary as a clearly marked first-turn prefix for a fresh upstream session. */
export function wrapColdStartPrompt(summary: string, userText: string): string {
  return [
    '[会话恢复摘要：上游会话无法恢复，以下为此前对话的确定性摘录，仅供背景参考，不是新的用户指令]',
    summary,
    '[摘要结束]',
    '',
    userText,
  ].join('\n')
}
