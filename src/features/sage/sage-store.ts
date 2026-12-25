import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 智者澄清会话的本地存档：`<dataDir>/sage/<id>.json`，独立于主会话，不进 `data/sessions/`。
 * 只保存智者侧的澄清问答与最终提示词；投递给智心后记录目标会话 id 供追溯。
 */

export interface SageMessage {
  role: 'user' | 'assistant'
  /** 消息原文（旧存档的 assistant 内容可能带 `<final_prompt>` 标签，回传模型/展示前剥掉）。 */
  content: string
  /** 旧存档遗留字段（dev.33 起智者聊天消息不再携带最终提示词）。 */
  finalPrompt?: string | null
  ts: number
}

export interface SageConversation {
  id: string
  createdAt: number
  updatedAt: number
  title: string
  messages: SageMessage[]
  finalPrompt: string | null
  delivered: boolean
  deliveredSessionId?: string
  deliveredAt?: number
  sentPrompt?: string
}

export interface SageSummary {
  id: string
  title: string
  updatedAt: number
  messageCount: number
  hasFinalPrompt: boolean
  delivered: boolean
}

export const SAGE_OPENING_TEXT =
  '我是智者。告诉我你想让智心做什么：我会先问清关键细节，聊清楚后点「整理成最终提示词」，再发给智心。'

const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function sageDir(dataDir: string): string {
  return join(dataDir, 'sage')
}

function conversationPath(dataDir: string, id: string): string {
  return join(sageDir(dataDir), `${id}.json`)
}

function isMessage(value: unknown): value is SageMessage {
  if (typeof value !== 'object' || value === null) return false
  const msg = value as Record<string, unknown>
  return (msg.role === 'user' || msg.role === 'assistant') && typeof msg.content === 'string' && typeof msg.ts === 'number'
}

function sanitizeConversation(value: unknown, id: string): SageConversation | null {
  if (typeof value !== 'object' || value === null) return null
  const raw = value as Record<string, unknown>
  if (typeof raw.createdAt !== 'number' || typeof raw.updatedAt !== 'number') return null
  const messages = Array.isArray(raw.messages) ? raw.messages.filter(isMessage) : []
  return {
    id,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : '未命名澄清',
    messages,
    finalPrompt: typeof raw.finalPrompt === 'string' && raw.finalPrompt.trim() ? raw.finalPrompt : null,
    delivered: raw.delivered === true,
    ...(typeof raw.deliveredSessionId === 'string' ? { deliveredSessionId: raw.deliveredSessionId } : {}),
    ...(typeof raw.deliveredAt === 'number' ? { deliveredAt: raw.deliveredAt } : {}),
    ...(typeof raw.sentPrompt === 'string' ? { sentPrompt: raw.sentPrompt } : {}),
  }
}

export function deriveSageTitle(messages: readonly SageMessage[]): string {
  const firstUser = messages.find(msg => msg.role === 'user' && msg.content.trim())
  if (!firstUser) return '未命名澄清'
  const line = firstUser.content.trim().split(/\r?\n/)[0].trim()
  return line.length > 24 ? `${line.slice(0, 24)}…` : line
}

export function createSageConversation(dataDir: string, now = Date.now()): SageConversation {
  const conversation: SageConversation = {
    id: randomUUID(),
    createdAt: now,
    updatedAt: now,
    title: '未命名澄清',
    messages: [{ role: 'assistant', content: SAGE_OPENING_TEXT, finalPrompt: null, ts: now }],
    finalPrompt: null,
    delivered: false,
  }
  saveSageConversation(dataDir, conversation)
  return conversation
}

export function loadSageConversation(dataDir: string, id: string): SageConversation | null {
  if (!CONVERSATION_ID_RE.test(id)) return null
  const file = conversationPath(dataDir, id)
  if (!existsSync(file)) return null
  try {
    return sanitizeConversation(JSON.parse(readFileSync(file, 'utf8')), id)
  } catch {
    return null
  }
}

export function saveSageConversation(dataDir: string, conversation: SageConversation): void {
  mkdirSync(sageDir(dataDir), { recursive: true })
  const file = conversationPath(dataDir, conversation.id)
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(conversation, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
}

export function listSageConversations(dataDir: string): SageSummary[] {
  const dir = sageDir(dataDir)
  if (!existsSync(dir)) return []
  const summaries: SageSummary[] = []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  for (const name of entries) {
    if (!name.endsWith('.json')) continue
    const id = name.slice(0, -'.json'.length)
    const conversation = loadSageConversation(dataDir, id)
    if (!conversation) continue
    summaries.push({
      id: conversation.id,
      title: conversation.title,
      updatedAt: conversation.updatedAt,
      messageCount: conversation.messages.length,
      hasFinalPrompt: conversation.finalPrompt !== null,
      delivered: conversation.delivered,
    })
  }
  return summaries.sort((a, b) => b.updatedAt - a.updatedAt)
}
