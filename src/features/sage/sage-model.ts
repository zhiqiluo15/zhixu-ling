/**
 * 智者（本机小模型）的模型调用：
 * - 聊天/追问（`sage.send`）：纯文本非流式对话，不约束输出格式、不产出最终提示词；
 * - 显式整理（`sage.compile`）：单独一次模型调用，用原生 `format`（JSON Schema）约束只输出 `{ final_prompt }`。
 * 两者都走 Ollama 原生 `/api/chat`（`think:false`；OpenAI 兼容 `/v1` 实测忽略 `think`，思考型模型会把 token 全花在 thinking 上）。
 */

export const SAGE_SYSTEM_PROMPT = [
  '你是「智者」，本机的小模型助手。在用户把需求交给智心（云端主模型）前，你只负责和用户聊天、问清关键细节。',
  '铁律：你只是澄清助手，不能执行任务、不能调用工具，也不要自己回答任何任务问题（日期、星期、时间、天气、算术、常识等一律不给答案，不要猜日期）；遇到这类问题，只说点「整理成最终提示词」交给智心回答。',
  '用简短自然的中文回复；需要时问 1~3 个最关键的问题（可给默认选项）。',
  '聊清楚后，提示用户点击下方的「整理成最终提示词」按钮，由系统把对话整理成给智心的提示词。不要自己输出提示词模板、标签或 JSON。',
].join('\n')

export const SAGE_COMPILE_SYSTEM_PROMPT = [
  '你是「智者」。下面是你和用户为交给智心（云端主模型）而进行的澄清对话。请把用户的需求整理成一条自包含、可直接执行的中文提示词。',
  '规则：',
  '1. 只写用户确定的需求、已确认的事实、硬约束、验收标准与不要做的事；对话里没有的信息直接省略，不要编造、不要硬凑章节，也不要写「待补充」「未知」之类的占位。',
  '2. 不要写反问或追问，不要保留对智者说的话、寒暄或澄清过程的元描述。',
  '3. 简单请求（问日期、星期、时间、算术、常识等）直接保留用户原话，不要套模板。',
  '4. 只输出一个 JSON 对象：{"final_prompt": "最终提示词"}，不要输出其他文字。',
].join('\n')

export const SAGE_COMPILE_SCHEMA = {
  type: 'object',
  properties: {
    final_prompt: { type: 'string' },
  },
  required: ['final_prompt'],
} as const

export const SAGE_CHAT_TIMEOUT_MS = 180_000
const OLLAMA_TAGS_TIMEOUT_MS = 1200
const LEGACY_FINAL_BLOCK_RE = /<final_prompt>[\s\S]*?<\/final_prompt>/g

export interface SageChatInput {
  model: string
  /** Ollama 根地址（形如 http://127.0.0.1:11434；带 `/v1` 后缀会自动剥掉）。 */
  baseUrl: string
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export type SageCompileInput = SageChatInput

export function ollamaRootFromBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '')
}

/** 旧存档的 assistant 内容可能带 `<final_prompt>` 标签块（dev.27~dev.32），回传模型前剥掉。 */
export function stripLegacyFinalPromptBlocks(content: string): string {
  return content.replace(LEGACY_FINAL_BLOCK_RE, '').trim()
}

async function readSageError(response: Response): Promise<string> {
  const detail = await response.text().catch(() => '')
  const compact = detail.replace(/\s+/g, ' ').trim().slice(0, 160)
  return `HTTP ${response.status}${compact ? `（${compact}）` : ''}`
}

interface OllamaChatOptions {
  model: string
  baseUrl: string
  messages: SageChatInput['messages']
  format?: unknown
  temperature: number
  numPredict: number
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/** 非流式调用 Ollama 原生 `/api/chat`（`think:false`），返回 assistant 正文原文。 */
async function callOllamaChat(input: OllamaChatOptions): Promise<string> {
  const endpoint = `${ollamaRootFromBase(input.baseUrl)}/api/chat`
  const fetchImpl = input.fetchImpl ?? fetch
  const body: Record<string, unknown> = {
    model: input.model,
    messages: input.messages,
    stream: false,
    // 仅原生接口认 think:false：关闭 Qwen3 系思维链，把输出预算留给正文。
    think: false,
    options: { temperature: input.temperature, num_predict: input.numPredict },
  }
  if (input.format !== undefined) body.format = input.format
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(input.timeoutMs ?? SAGE_CHAT_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(await readSageError(response))

  const raw = (await response.text()).trim()
  let outer: unknown
  try {
    outer = JSON.parse(raw)
  } catch {
    outer = undefined
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        outer = JSON.parse(trimmed)
      } catch {
        // 跳过非 JSON 行。
      }
    }
  }
  const record = outer as { error?: unknown; message?: { content?: unknown; thinking?: unknown }; done_reason?: unknown }
  if (record && typeof record.error === 'string' && record.error) throw new Error(record.error)
  const content = typeof record?.message?.content === 'string' ? record.message.content : ''
  if (!content.trim()) {
    const thinking = typeof record?.message?.thinking === 'string' ? record.message.thinking.length : 0
    if (thinking > 0 || record?.done_reason === 'length') throw new Error('模型没有输出正文（思考过程被计入输出长度）')
    throw new Error('本机模型没有返回内容')
  }
  return content.trim()
}

/** 纯聊天：不约束格式，返回模型正文（智者只聊天，最终提示词由 `sage.compile` 单独整理）。 */
export async function requestSageChat(input: SageChatInput): Promise<string> {
  return callOllamaChat({
    ...input,
    temperature: 0.5,
    numPredict: 700,
  })
}

/** 解析整理结果（`{ final_prompt }`，容忍代码围栏）；无效或空值抛错。 */
export function parseSageCompileResponse(content: string): string {
  let text = content.trim()
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)
  if (fence) text = fence[1].trim()
  try {
    const parsed = JSON.parse(text) as { final_prompt?: unknown; finalPrompt?: unknown }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const raw =
        typeof parsed.final_prompt === 'string'
          ? parsed.final_prompt
          : typeof parsed.finalPrompt === 'string'
            ? parsed.finalPrompt
            : ''
      const value = raw.trim()
      if (value) return value
    }
  } catch {
    // 非 JSON：按无效整理结果处理。
  }
  throw new Error('本机模型没有返回有效的最终提示词')
}

/** 显式整理：`format: SAGE_COMPILE_SCHEMA` 约束模型只输出 `{ final_prompt }`。 */
export async function requestSageCompile(input: SageCompileInput): Promise<string> {
  const content = await callOllamaChat({
    ...input,
    format: SAGE_COMPILE_SCHEMA,
    temperature: 0.2,
    numPredict: 1600,
  })
  return parseSageCompileResponse(content)
}

/** 尽力读取本机 Ollama 已拉取的模型列表（短超时；失败返回空数组）。 */
export async function listOllamaModels(baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  try {
    const response = await fetchImpl(`${ollamaRootFromBase(baseUrl)}/api/tags`, {
      signal: AbortSignal.timeout(OLLAMA_TAGS_TIMEOUT_MS),
    })
    if (!response.ok) return []
    const payload = (await response.json()) as { models?: Array<{ name?: string }> }
    if (!Array.isArray(payload.models)) return []
    return [...new Set(payload.models.map(model => (typeof model?.name === 'string' ? model.name : '')).filter(Boolean))].sort()
  } catch {
    return []
  }
}
