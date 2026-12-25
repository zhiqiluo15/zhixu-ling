/**
 * 智序本地模型能力：Ollama 原生 HTTP 客户端（仅访问本机/回环地址）。
 *
 * 设计约束：
 * - 不使用 OpenAI 兼容层，直接调用 Ollama 的 GET /api/tags 与 POST /api/chat；
 * - 零第三方依赖，HTTP 使用 Node 24 全局 fetch，超时用 AbortSignal.timeout + AbortSignal.any 组合；
 * - 所有面向调用方的错误均为中文 Error，区分连接拒绝 / 非 2xx（含服务端 error 字段）/ 超时中止。
 */

/** 未显式配置时的默认 Ollama 监听地址。 */
export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434'

/** 默认委派模型（与本机已安装的 qwen3.5:4b tag 对齐）。 */
export const DEFAULT_OLLAMA_MODEL = 'qwen3.5:4b'

/**
 * 单次 /api/chat 默认上下文窗口（tokens）：覆盖 20000 字符 prompt + system 与输出，
 * 避免 Ollama 默认 4096 截断长文任务。8GB 显存上 qwen3.5:4b 实测 32K 仍 100% GPU（约 4.1GB）。
 */
export const DEFAULT_OLLAMA_NUM_CTX = 32_768

/** 单次 /api/chat 默认超时：300s，覆盖冷加载（可能 60s+）与长文本生成。 */
export const DEFAULT_CHAT_TIMEOUT_MS = 300_000

/** /api/tags 归一化后的模型条目。 */
export interface OllamaModel {
  /** Ollama 完整 model tag，例如 `qwen3.5:4b`。 */
  name: string
  /** 模型文件体积（字节）；服务端缺失时为 0。 */
  size: number
  /** 最后修改时间（ISO 字符串）；服务端缺失时为 null。 */
  modifiedAt: string | null
}

/** /api/chat 消息（仅需要 role/content 两个字段）。 */
export interface OllamaChatMessage {
  /** 消息角色：委派场景只发送 user，system 走独立参数。 */
  role: 'system' | 'user' | 'assistant' | (string & {})
  /** 消息纯文本内容。 */
  content: string
}

/** buildChatRequest 的纯输入。 */
export interface ChatRequestInput {
  /** 目标 model tag。 */
  model: string
  /** 对话消息（不含 system；system 由独立参数前置）。 */
  messages: OllamaChatMessage[]
  /** 可选 system 提示；提供时作为第一条 system 消息前置。 */
  system?: string
  /** qwen3 混合推理开关；缺省按 false 发送（简单抽取/分类/改写不需要思考链）。 */
  think?: boolean
  /** `'json'` 时在请求体顶层设置 format:'json'；undefined 时省略该字段。 */
  format?: 'json'
  /** 结构化输出 JSON Schema；提供时优先于 format:'json'，作为顶层 format 下发启用约束解码。 */
  schema?: Record<string, unknown>
  /** 采样温度（0–2）；undefined 时不下发 options.temperature，由 Ollama/模型默认值决定。 */
  temperature?: number
  /** 上下文窗口大小（tokens）；undefined 时不下发 options.num_ctx，由 Ollama 默认 4096 决定。 */
  numCtx?: number
}

/** chat() 的完整选项（含连接与取消控制）。 */
export interface ChatOptions extends ChatRequestInput {
  /** Ollama 服务地址；缺省时由 resolveBaseUrl 按 config > env > 默认值解析。 */
  baseUrl?: string
  /** 外部取消信号（工具执行信号）；与内部超时信号组合。 */
  signal?: AbortSignal
  /** 本次请求超时毫秒数；缺省 300000。 */
  timeoutMs?: number
}

/** 归一化的 token 计数与耗时（原始 duration 为纳秒，统一转毫秒）。 */
export interface OllamaChatStats {
  /** prompt token 数（prompt_eval_count）；服务端未返回时为 null。 */
  promptTokens: number | null
  /** 生成 token 数（eval_count）；服务端未返回时为 null。 */
  completionTokens: number | null
  /** 模型加载耗时毫秒（load_duration）。 */
  loadDurationMs: number | null
  /** 整次请求总耗时毫秒（total_duration）。 */
  totalDurationMs: number | null
}

/** chat() 的归一化返回。 */
export interface ChatResult {
  /** 实际响应使用的 model tag（响应体缺失时回退为请求 model）。 */
  model: string
  /** 模型生成的 message.content 文本。 */
  content: string
  /** token 与耗时统计。 */
  stats: OllamaChatStats
}

/** listModels() 的选项。 */
export interface ListModelsOptions {
  /** Ollama 服务地址；缺省走环境/默认解析。 */
  baseUrl?: string
  /** 外部取消信号。 */
  signal?: AbortSignal
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Ollama duration 字段为纳秒整数；转成毫秒并四舍五入。 */
function nanosToMsOrNull(value: unknown): number | null {
  const nanos = finiteNumberOrNull(value)
  return nanos === null ? null : Math.round(nanos / 1_000_000)
}

/**
 * 解析 Ollama baseUrl：插件 config > 环境变量 OLLAMA_BASE_URL > http://127.0.0.1:11434；
 * 去掉尾部斜杠，避免拼接出双斜杠路径。
 * @param configBaseUrl - 插件 config.baseUrl（最高优先级）。
 * @param env - 环境变量表（默认 process.env，测试可注入）。
 * @returns 不带尾部斜杠的 baseUrl。
 */
export function resolveBaseUrl(configBaseUrl?: string, env: Record<string, string | undefined> = process.env): string {
  const fromConfig = configBaseUrl?.trim()
  const fromEnv = env.OLLAMA_BASE_URL?.trim()
  const raw = fromConfig !== undefined && fromConfig.length > 0
    ? fromConfig
    : fromEnv !== undefined && fromEnv.length > 0
      ? fromEnv
      : DEFAULT_OLLAMA_BASE_URL
  return raw.replace(/\/+$/, '')
}

/**
 * 构造 POST /api/chat 请求体（纯函数，供单测直接断言默认值与覆盖语义）。
 * @param input - 模型、消息与可选开关。
 * @returns 可直接 JSON.stringify 的 Ollama 原生请求体。
 */
export function buildChatRequest(input: ChatRequestInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: input.model,
    messages: [
      ...(input.system !== undefined && input.system.length > 0
        ? [{ role: 'system', content: input.system }]
        : []),
      ...input.messages,
    ],
    stream: false,
    think: input.think ?? false,
    options: {
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      ...(input.numCtx !== undefined ? { num_ctx: input.numCtx } : {}),
    },
  }
  if (input.schema !== undefined) body.format = input.schema
  else if (input.format !== undefined) body.format = input.format
  return body
}

/**
 * 解析 POST /api/chat 非流式响应（纯函数）。
 * @param json - 已解析的响应 JSON。
 * @returns content 与归一化统计字段。
 */
export function parseChatResponse(json: unknown): ChatResult {
  if (!isRecord(json)) throw new Error('Ollama /api/chat 响应不是 JSON 对象')
  const message = isRecord(json.message) ? json.message : undefined
  const content = message !== undefined && typeof message.content === 'string' ? message.content : ''
  return {
    model: typeof json.model === 'string' && json.model.length > 0 ? json.model : '',
    content,
    stats: {
      promptTokens: finiteNumberOrNull(json.prompt_eval_count),
      completionTokens: finiteNumberOrNull(json.eval_count),
      loadDurationMs: nanosToMsOrNull(json.load_duration),
      totalDurationMs: nanosToMsOrNull(json.total_duration),
    },
  }
}

/** 从未知异常（含 undici `fetch failed` 的 cause 链/AggregateError）中提取系统错误码。 */
function extractErrorCode(error: unknown): string | undefined {
  if (isRecord(error) && typeof error.code === 'string') return error.code
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  const cause = isRecord(error) ? error.cause : undefined
  if (cause !== undefined && cause !== null) {
    const direct = extractErrorCode(cause)
    if (direct !== undefined) return direct
    if (isRecord(cause) && Array.isArray(cause.errors)) {
      for (const sub of cause.errors) {
        const nested = extractErrorCode(sub)
        if (nested !== undefined) return nested
      }
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return /ECONNREFUSED/u.test(message) ? 'ECONNREFUSED' : undefined
}

function rawErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 把传输层异常翻译为中文错误：连接拒绝给启动提示，其余保留原始消息。 */
function translateTransportError(error: unknown, baseUrl: string, timeoutMs: number, timedOut: boolean): Error {
  if (timedOut) {
    return new Error(`Ollama 请求超时（${timeoutMs}ms）：本机模型冷加载或长文本生成可能超过该预算，可稍后重试或调大 timeoutMs。`)
  }
  if (extractErrorCode(error) === 'ECONNREFUSED') {
    return new Error(`无法连接本机 Ollama（${baseUrl}），请确认 Ollama 已启动并监听该地址（可用 config.baseUrl 或环境变量 OLLAMA_BASE_URL 覆盖）。`)
  }
  return new Error(`Ollama 请求失败：${rawErrorMessage(error)}`)
}

/** 读取非 2xx 响应中的 Ollama `{error}` 字段并拼接中文状态错误。 */
async function readHttpError(response: Response): Promise<Error> {
  let detail = ''
  try {
    const json: unknown = await response.json()
    if (isRecord(json) && typeof json.error === 'string' && json.error.length > 0) detail = json.error
  } catch {
    // 错误响应不是 JSON 时忽略，仅保留状态码。
  }
  return new Error(`Ollama 返回错误（HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}）${detail ? `：${detail}` : ''}`)
}

/**
 * 列出本机已安装模型（GET /api/tags）。
 * @param options - baseUrl 与取消信号。
 * @returns 归一化模型列表；服务端异常或连接失败时抛中文 Error。
 */
export async function listModels(options: ListModelsOptions = {}): Promise<OllamaModel[]> {
  const baseUrl = resolveBaseUrl(options.baseUrl)
  let response: Response
  try {
    response = await fetch(`${baseUrl}/api/tags`, {
      method: 'GET',
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
  } catch (error) {
    if (options.signal?.aborted === true) throw error instanceof Error ? error : new Error(rawErrorMessage(error))
    throw translateTransportError(error, baseUrl, 0, false)
  }
  if (!response.ok) throw await readHttpError(response)
  const json: unknown = await response.json()
  if (!isRecord(json) || !Array.isArray(json.models)) {
    throw new Error('Ollama /api/tags 响应缺少 models 数组')
  }
  return json.models
    .map((entry): OllamaModel | null => {
      if (!isRecord(entry) || typeof entry.name !== 'string' || entry.name.length === 0) return null
      return {
        name: entry.name,
        size: finiteNumberOrNull(entry.size) ?? 0,
        modifiedAt: typeof entry.modified_at === 'string' ? entry.modified_at : null,
      }
    })
    .filter((model): model is OllamaModel => model !== null)
}

/**
 * 调用 POST /api/chat（非流式）。
 * @param options - 模型、消息、think/format/temperature、取消信号与超时。
 * @returns 解析后的 content 与统计。
 */
export async function chat(options: ChatOptions): Promise<ChatResult> {
  const baseUrl = resolveBaseUrl(options.baseUrl)
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`chat: timeoutMs 必须是正数，实得 ${String(options.timeoutMs)}`)
  }
  const numCtx = options.numCtx ?? DEFAULT_OLLAMA_NUM_CTX
  if (!Number.isInteger(numCtx) || numCtx <= 0) {
    throw new Error(`chat: numCtx 必须是正整数，实得 ${String(options.numCtx)}`)
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal = options.signal === undefined
    ? timeoutSignal
    : AbortSignal.any([options.signal, timeoutSignal])
  const body = buildChatRequest({ ...options, numCtx })

  let response: Response
  try {
    response = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    // 外部主动取消优先透传原始中止错误；内部超时给明确中文提示。
    if (options.signal?.aborted === true) {
      throw error instanceof Error ? error : new Error(rawErrorMessage(error))
    }
    throw translateTransportError(error, baseUrl, timeoutMs, timeoutSignal.aborted)
  }
  if (!response.ok) throw await readHttpError(response)
  const json: unknown = await response.json()
  const parsed = parseChatResponse(json)
  return { ...parsed, model: parsed.model.length > 0 ? parsed.model : options.model }
}
