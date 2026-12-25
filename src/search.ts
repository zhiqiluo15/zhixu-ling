/**
 * Session content search + Markdown export (A2-b, 2026-12-24).
 * Pure-ish module: `aggregateTranscript` folds the append-only event stream into
 * readable items (streaming `text` deltas joined by messageId, tool call status
 * folded from updates); the disk helper scans <dataDir>/sessions read-only.
 * No network, no writes except the caller-triggered browser download.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { StoredEvent } from './protocol.ts'

export type TranscriptItem =
  | { kind: 'user'; seq: number; ts: number; text: string }
  | { kind: 'assistant'; seq: number; ts: number; messageId: string; text: string }
  | {
      kind: 'tool'
      seq: number
      ts: number
      toolCallId: string
      name: string
      input: unknown
      status: string
      outputText: string
    }

const TOOL_OUTPUT_LIMIT = 4_000
const SNIPPET_RADIUS = 56
const SNIPPET_MAX = SNIPPET_RADIUS * 2 + 24

/** Recursively collect textual payloads from ACP tool/update content blocks. */
function extractToolText(content: unknown, depth = 0): string {
  if (depth > 6 || content === null || content === undefined) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(item => extractToolText(item, depth + 1)).filter(Boolean).join('\n')
  if (typeof content === 'object') {
    const record = content as Record<string, unknown>
    if (typeof record.text === 'string') return record.text
    return Object.values(record).map(value => extractToolText(value, depth + 1)).filter(Boolean).join('\n')
  }
  return ''
}

/** Fold raw stored events into user / assistant / tool items in first-seen order. */
export function aggregateTranscript(events: readonly StoredEvent[]): TranscriptItem[] {
  const items: TranscriptItem[] = []
  const assistantIndex = new Map<string, number>()
  const toolIndex = new Map<string, number>()

  for (const entry of events) {
    const e = entry.event
    if (e.type === 'user') {
      items.push({ kind: 'user', seq: entry.seq, ts: entry.ts, text: e.text })
    } else if (e.type === 'text') {
      const existingAt = assistantIndex.get(e.messageId)
      if (existingAt !== undefined) {
        const item = items[existingAt]
        if (item.kind === 'assistant') {
          item.text += e.text
          item.seq = entry.seq
          item.ts = entry.ts
        }
      } else {
        assistantIndex.set(e.messageId, items.length)
        items.push({ kind: 'assistant', seq: entry.seq, ts: entry.ts, messageId: e.messageId, text: e.text })
      }
    } else if (e.type === 'tool_call') {
      toolIndex.set(e.toolCallId, items.length)
      items.push({
        kind: 'tool',
        seq: entry.seq,
        ts: entry.ts,
        toolCallId: e.toolCallId,
        name: e.name,
        input: e.input,
        status: e.status || 'in_progress',
        outputText: '',
      })
    } else if (e.type === 'tool_call_update') {
      const at = toolIndex.get(e.toolCallId)
      if (at !== undefined) {
        const item = items[at]
        if (item.kind === 'tool') {
          item.status = e.status || item.status
          const text = extractToolText(e.content).trim()
          if (text) item.outputText = text.length > TOOL_OUTPUT_LIMIT ? text.slice(0, TOOL_OUTPUT_LIMIT) + '…' : text
        }
      }
    }
  }
  return items
}

export interface SearchMatch {
  seq: number
  ts: number
  kind: 'user' | 'assistant' | 'tool'
  snippet: string
}

export interface SearchGroup {
  sessionId: string
  title: string
  updatedAt: number
  matches: SearchMatch[]
}

export interface SessionSearchResult {
  query: string
  total: number
  groups: SearchGroup[]
}

function clipAround(text: string, query: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  const idx = collapsed.toLowerCase().indexOf(query.toLowerCase())
  if (idx < 0) return collapsed.slice(0, SNIPPET_MAX)
  const start = Math.max(0, idx - SNIPPET_RADIUS)
  const end = Math.min(collapsed.length, idx + query.length + SNIPPET_RADIUS)
  return (start > 0 ? '…' : '') + collapsed.slice(start, end) + (end < collapsed.length ? '…' : '')
}

function toolHaystack(item: Extract<TranscriptItem, { kind: 'tool' }>): string {
  const parts = [item.name]
  if (item.input !== null && item.input !== undefined) {
    if (typeof item.input === 'object') {
      const o = item.input as Record<string, unknown>
      for (const key of ['command', 'file_path', 'filePath', 'path', 'pattern', 'query', 'url']) {
        const v = o[key]
        if (typeof v === 'string') parts.push(v)
      }
      try { parts.push(JSON.stringify(item.input)) } catch { /* cyclic input */ }
    } else {
      parts.push(String(item.input))
    }
  }
  return parts.join('\n')
}

function toolSnippet(item: Extract<TranscriptItem, { kind: 'tool' }>, query: string): string {
  const q = query.toLowerCase()
  if (item.input && typeof item.input === 'object') {
    const o = item.input as Record<string, unknown>
    for (const key of ['command', 'file_path', 'filePath', 'path', 'url']) {
      const v = o[key]
      if (typeof v === 'string' && v.toLowerCase().includes(q)) {
        const label = key === 'command' ? '命令' : key.includes('path') || key === 'file_path' ? '路径' : key
        return `工具 ${item.name} · ${label}：${clipAround(v, query)} → ${item.status}`
      }
    }
  }
  if (item.name.toLowerCase().includes(q)) return `工具：${item.name} → ${item.status}`
  return `工具 ${item.name}：${clipAround(toolHaystack(item), query)} → ${item.status}`
}

/** Search one already-aggregated transcript. */
export function searchTranscript(
  meta: { id: string; title: string },
  items: readonly TranscriptItem[],
  query: string,
): SearchMatch[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const matches: SearchMatch[] = []
  for (const item of items) {
    if (item.kind === 'user' || item.kind === 'assistant') {
      if (item.text.toLowerCase().includes(q)) {
        matches.push({ seq: item.seq, ts: item.ts, kind: item.kind, snippet: clipAround(item.text, query.trim()) })
      }
    } else if (toolHaystack(item).toLowerCase().includes(q)) {
      matches.push({ seq: item.seq, ts: item.ts, kind: 'tool', snippet: toolSnippet(item, query.trim()) })
    }
  }
  return matches
}

interface DiskMeta {
  id?: string
  title?: string
  updatedAt?: number
}

/** Read-only scan of <dataDir>/sessions for query matches, grouped per session. */
export function searchSessionsOnDisk(sessionsRoot: string, query: string, opts: { groupLimit?: number; matchLimitPerGroup?: number } = {}): SessionSearchResult {
  const q = query.trim()
  const groupLimit = opts.groupLimit ?? 30
  const matchLimit = opts.matchLimitPerGroup ?? 20
  const groups: SearchGroup[] = []
  let total = 0
  if (q && existsSync(sessionsRoot)) {
    for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(sessionsRoot, entry.name)
      const metaPath = join(dir, 'meta.json')
      const eventsPath = join(dir, 'events.jsonl')
      if (!existsSync(metaPath) || !existsSync(eventsPath)) continue
      let meta: DiskMeta
      try { meta = JSON.parse(readFileSync(metaPath, 'utf8')) as DiskMeta } catch { continue }
      let events: StoredEvent[] = []
      try {
        events = readFileSync(eventsPath, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as StoredEvent)
      } catch { continue }
      const items = aggregateTranscript(events)
      const matches = searchTranscript({ id: meta.id ?? entry.name, title: meta.title ?? '' }, items, q)
      if (matches.length) {
        total += matches.length
        groups.push({
          sessionId: meta.id ?? entry.name,
          title: meta.title || '（无标题）',
          updatedAt: typeof meta.updatedAt === 'number' ? meta.updatedAt : 0,
          matches: matches.slice(-matchLimit).reverse(),
        })
      }
    }
  }
  groups.sort((a, b) => b.updatedAt - a.updatedAt)
  return { query: q, total, groups: groups.slice(0, groupLimit) }
}

function formatStamp(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** Render one session as portable Markdown. Tool process is an opt-in second tier. */
export function exportMarkdown(
  meta: { id: string; title: string; workspace?: string; createdAt?: number; updatedAt?: number },
  events: readonly StoredEvent[],
  opts: { includeTools?: boolean } = {},
): string {
  const items = aggregateTranscript(events)
  const title = meta.title?.trim() || '未命名会话'
  const lines: string[] = [`# ${title}`, '']
  lines.push(`- 会话 ID：\`${meta.id}\``)
  if (meta.workspace) lines.push(`- 工作区：\`${meta.workspace}\``)
  if (meta.createdAt) lines.push(`- 创建时间：${formatStamp(meta.createdAt)}`)
  if (meta.updatedAt) lines.push(`- 更新时间：${formatStamp(meta.updatedAt)}`)
  lines.push(`- 导出时间：${formatStamp(Date.now())}`)
  lines.push('', '## 对话', '')

  for (const item of items) {
    if (item.kind === 'user') {
      lines.push(`### 用户 · ${formatStamp(item.ts)}`, '', item.text.trim() || '（空消息）', '')
    } else if (item.kind === 'assistant') {
      const text = item.text.trim()
      if (text) lines.push(`### 助手 · ${formatStamp(item.ts)}`, '', text, '')
    }
  }

  if (opts.includeTools) {
    lines.push('## 工具过程', '')
    const tools = items.filter((i): i is Extract<TranscriptItem, { kind: 'tool' }> => i.kind === 'tool')
    if (!tools.length) {
      lines.push('（本次会话没有工具调用）', '')
    } else {
      for (const tool of tools) {
        const input = tool.input === undefined ? '' : typeof tool.input === 'string' ? tool.input : '```json\n' + JSON.stringify(tool.input, null, 2) + '\n```'
        lines.push(`### \`${tool.name}\` → ${tool.status} · ${formatStamp(tool.ts)}`, '')
        if (input) lines.push(input, '')
        if (tool.outputText) lines.push('<details><summary>工具输出（截断）</summary>', '', '```', tool.outputText, '```', '', '</details>', '')
      }
    }
  }
  return lines.join('\n')
}

/** Filesystem-safe Markdown file name with title, date and id fallback. */
export function exportFileName(meta: { id: string; title: string }, now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`
  const clean = (meta.title || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 60)
  const idShort = meta.id.replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'session'
  return `${clean || 'session-' + idShort}-${stamp}.md`
}

/** Convenience for callers that only have the on-disk session directory. */
export function readSessionEventsFile(sessionDir: string): StoredEvent[] {
  const path = join(sessionDir, 'events.jsonl')
  if (!existsSync(path) || !statSync(path).isFile()) return []
  return readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as StoredEvent)
}
