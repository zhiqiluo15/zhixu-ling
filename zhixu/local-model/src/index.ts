/**
 * 智序按需能力 `local-model`：把云端主脑的「自包含文本子任务」委派给本机 Ollama 小模型。
 *
 * 产品边界（见 zhixu/DECISIONS.md 对应决策）：
 * - 不替换主聊天云端模型，也不把 Ollama 加为聊天智心；Ollama 只是可按需调用的本机智者工具；
 * - M1 仅两个工具：`local_model_list`（查看本机已安装模型）与 `local_model_complete`（单轮文本补全）；
 * - 纯 HTTP client（./client.ts），零新第三方依赖；不做语义索引、不自动拉取模型。
 *
 * 加载/卸载由 @zhixu/capabilities 的 use_capability 统一原子装配；两个工具均为 bound 宿主、
 * 并发安全（Ollama 自身串行化请求），不依赖 cwd/workingDirectory。
 */
import type { Context } from '@deepseek-ai/cordis'
import { ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_CHAT_TIMEOUT_MS,
  DEFAULT_OLLAMA_MODEL,
  DEFAULT_OLLAMA_NUM_CTX,
  chat,
  listModels,
  resolveBaseUrl,
  type OllamaChatStats,
  type OllamaModel,
} from './client.ts'

export const name = 'zhixu-local-model'
export const inject = ['tools']

/** 插件 config：部署侧可覆盖 Ollama 地址、默认模型、上下文窗口与请求超时。 */
export interface LocalModelConfig {
  /** Ollama 基地址；优先级高于环境变量 OLLAMA_BASE_URL。 */
  baseUrl?: string
  /** local_model_complete 未显式传 model 时使用的 tag（默认 qwen3.5:4b）。 */
  defaultModel?: string
  /** 单次 /api/chat 上下文窗口 tokens（默认 32768；覆盖 Ollama 默认 4096）。 */
  numCtx?: number
  /** 单次 /api/chat 超时毫秒数（默认 300000，覆盖冷加载）。 */
  defaultTimeoutMs?: number
}

/** prompt 最大字符数（DSL 不支持 maxLength，在 execute 中校验）。 */
export const PROMPT_MAX_CHARS = 20_000
/** system 最大字符数。 */
export const SYSTEM_MAX_CHARS = 8_000
/** schema 序列化后的最大字符数（防止超大 schema 挤占上下文）。 */
export const OUTPUT_SCHEMA_MAX_CHARS = 16_000
/** Ollama 结构化输出 schema 允许的根 type。 */
const SCHEMA_ROOT_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean'])
/** local_model_list 自身的工具超时（列表接口为轻量本地请求）。 */
const LIST_TOOL_TIMEOUT_MS = 30_000

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

type ToolResult = {
  ok: boolean
  message: string
} & Record<string, JsonValue>

/** 与 browser/everything 一致的 output 渲染：message 即面向模型的文本结果。 */
function renderMessage(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
  const text = typeof value === 'object' && value !== null && 'message' in value
    && typeof (value as { message?: unknown }).message === 'string'
    ? (value as { message: string }).message
    : JSON.stringify(value)
  return [{ type: 'text', text }]
}

function fail(error: unknown): ToolResult {
  return { ok: false, message: `本地模型调用失败：${error instanceof Error ? error.message : String(error)}` }
}

/** 字节数格式化为 `约 X.X GB`（Ollama size 为字节）。 */
export function formatSizeGb(sizeBytes: number): string {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return '体积未知'
  return `约 ${(sizeBytes / 1_000_000_000).toFixed(1)} GB`
}

/** local_model_list 的文本渲染（纯函数）。 */
export function formatModelListText(baseUrl: string, defaultModel: string, models: readonly OllamaModel[], numCtx?: number): string {
  const lines = [`本机 Ollama 已安装模型（${baseUrl}）：`]
  if (models.length === 0) {
    lines.push('- （/api/tags 返回空模型列表；若已安装模型，请确认 OLLAMA_MODELS 与服务地址。）')
  }
  for (const model of models) {
    lines.push(`- ${model.name}（${formatSizeGb(model.size)}）`)
  }
  const ctxNote = numCtx !== undefined ? `；上下文上限：${numCtx} tokens` : ''
  lines.push(`默认模型：${defaultModel}${ctxNote}；Ollama 地址：${baseUrl}`)
  return lines.join('\n')
}

/** local_model_complete 的文本渲染：模型原文 + 末尾一行小字统计。 */
export function formatCompletionText(model: string, content: string, stats: OllamaChatStats): string {
  const seconds = stats.totalDurationMs === null ? null : (stats.totalDurationMs / 1000).toFixed(1)
  const footer = `—— ${model} · completion ${stats.completionTokens ?? '?'} tokens`
    + `${seconds === null ? '' : ` · 总耗时 ${seconds}s`}`
  return `${content}\n\n${footer}`
}

interface CompleteToolArgs {
  prompt: string
  model?: string
  system?: string
  think?: boolean
  json?: boolean
  schema?: unknown
  temperature?: number
}

interface NormalizedCompleteInput {
  prompt: string
  model?: string
  system?: string
  think: boolean
  format?: 'json'
  schema?: Record<string, unknown>
  temperature?: number
}

/** 校验 schema 参数：必须是带合法根 type 的 JSON Schema 对象，序列化后不超过上限。 */
function parseSchemaArg(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ToolArgsError(['schema 必须是 JSON Schema 对象（例如 {"type":"object","properties":{"name":{"type":"string"}},"required":["name"],"additionalProperties":false}）。'])
  }
  const record = value as Record<string, unknown>
  const rootType = record.type
  if (typeof rootType !== 'string' || !SCHEMA_ROOT_TYPES.has(rootType)) {
    throw new ToolArgsError(['schema 必须是带 type 字段的 JSON Schema 对象（根 type 取 object/array/string/number/integer/boolean）；抽取类任务推荐 type:"object" + properties + required + additionalProperties:false。'])
  }
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(record)
  } catch {
    serialized = undefined
  }
  if (serialized === undefined || serialized.length > OUTPUT_SCHEMA_MAX_CHARS) {
    throw new ToolArgsError([`schema 必须可序列化为 JSON 且长度不超过 ${OUTPUT_SCHEMA_MAX_CHARS} 字符（当前 ${serialized?.length ?? 0} 字符）。`])
  }
  return record
}

/** 校验并归一化 local_model_complete 参数；非法参数抛 ToolArgsError（由工具层转成参数错误结果）。 */
export function parseCompleteArgs(args: CompleteToolArgs): NormalizedCompleteInput {
  const prompt = typeof args.prompt === 'string' ? args.prompt : ''
  if (prompt.trim().length === 0) {
    throw new ToolArgsError([`prompt 必须是非空字符串：把要委派给本地模型的自包含文本子任务（1–${PROMPT_MAX_CHARS} 字符）写入 prompt。`])
  }
  if (prompt.length > PROMPT_MAX_CHARS) {
    throw new ToolArgsError([`prompt 长度不能超过 ${PROMPT_MAX_CHARS} 字符（当前 ${prompt.length} 字符）；请先在主脑侧拆分或压缩。`])
  }
  if (args.model !== undefined && (typeof args.model !== 'string' || args.model.trim().length === 0)) {
    throw new ToolArgsError(['model 必须是非空字符串（Ollama tag，例如 qwen3.5:4b）；不确定可用 tag 时先调用 local_model_list。'])
  }
  if (args.system !== undefined) {
    if (typeof args.system !== 'string') throw new ToolArgsError(['system 必须是字符串。'])
    if (args.system.length > SYSTEM_MAX_CHARS) {
      throw new ToolArgsError([`system 长度不能超过 ${SYSTEM_MAX_CHARS} 字符（当前 ${args.system.length} 字符）。`])
    }
  }
  if (args.temperature !== undefined
    && (typeof args.temperature !== 'number' || !Number.isFinite(args.temperature)
      || args.temperature < 0 || args.temperature > 2)) {
    throw new ToolArgsError(['temperature 必须是 0–2 之间的数字。'])
  }
  const schema = parseSchemaArg(args.schema)
  return {
    prompt,
    ...(args.model !== undefined && args.model.trim().length > 0 ? { model: args.model.trim() } : {}),
    ...(args.system !== undefined ? { system: args.system } : {}),
    think: args.think === true,
    ...(args.json === true ? { format: 'json' as const } : {}),
    ...(schema !== undefined ? { schema } : {}),
    ...(args.temperature !== undefined ? { temperature: args.temperature } : {}),
  }
}

/**
 * 安装 local-model 能力的两个工具。
 * @param ctx - Cordis 上下文（仅需要 tools 服务）。
 * @param config - baseUrl/defaultModel/defaultTimeoutMs 覆盖。
 */
export function apply(ctx: Context, config: LocalModelConfig = {}): void {
  const baseUrl = resolveBaseUrl(config.baseUrl)
  const defaultModel = config.defaultModel !== undefined && config.defaultModel.trim().length > 0
    ? config.defaultModel.trim()
    : DEFAULT_OLLAMA_MODEL
  const numCtx = config.numCtx ?? DEFAULT_OLLAMA_NUM_CTX
  if (!Number.isInteger(numCtx) || numCtx <= 0) {
    throw new Error(`zhixu-local-model: numCtx 必须是正整数 tokens，实得 ${String(config.numCtx)}`)
  }
  const defaultTimeoutMs = config.defaultTimeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS
  if (!Number.isInteger(defaultTimeoutMs) || defaultTimeoutMs <= 0) {
    throw new Error(`zhixu-local-model: defaultTimeoutMs 必须是正整数毫秒，实得 ${String(config.defaultTimeoutMs)}`)
  }

  ctx.tools.register(defineTool({
    name: 'local_model_list',
    description: '查看本机 Ollama 已安装的模型（名称与体积）。当不确定可用的 model tag，或需要按体积/能力挑选本地模型时先调用本工具。数据来自本机 Ollama 服务（默认 http://127.0.0.1:11434），不访问外网；若连接失败会提示启动 Ollama。',
    parameters: {},
    timeoutMs: LIST_TOOL_TIMEOUT_MS,
    host: 'bound',
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean', required: true },
          message: { type: 'string', required: true },
        },
      },
      render: renderMessage,
    },
    async execute(_args, exec): Promise<ToolResult> {
      try {
        const models = await listModels({ baseUrl, signal: exec.signal })
        const message = formatModelListText(baseUrl, defaultModel, models, numCtx)
        return {
          ok: true,
          message,
          baseUrl,
          defaultModel,
          numCtx,
          models: models.map(model => ({ name: model.name, sizeBytes: model.size })),
        }
      } catch (error) {
        return fail(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'local_model_complete',
    description: `把一个【自包含的文本子任务】委派给本机 Ollama 小模型（默认 ${defaultModel}；可用 local_model_list 查看已安装 tag，如 qwen3.5:9b 或 qwen2.5:7b）完成。`
      + '适用：离线/隐私/批量的摘要、分类、信息抽取、格式转换、草稿、简单问答。'
      + '不适用：需要操作仓库/工具链/实时信息的任务（那些由主脑自己的工具完成）、复杂多步 agent 规划（小模型不可靠）。'
      + '输入必须自包含：本地模型看不到当前对话、仓库与任何工具结果，所需上下文要全部写进 prompt。'
      + `单次请求上下文上限 ${numCtx} tokens（含 system、prompt 与输出）；长文本或模型冷启动可能需要数十秒（超时预算 300s）。`
      + '默认 think=false（混合推理开关；简单抽取/分类/改写不要开）；需要 JSON 时优先传 schema（JSON Schema 对象，Ollama 约束解码：字段/类型/枚举由语法强制，推荐 type:"object" + properties + required + additionalProperties:false），否则可用 json=true 仅要求合法 JSON（两者同时传时 schema 优先）。'
      + '模型选择：默认模型（本机智者）适合摘要/分类/抽取/草稿等常规任务；长文或复杂结构化任务可显式指定 qwen3.5:9b；复杂多步规划不要委派给本机模型。',
    parameters: {
      prompt: {
        type: 'string',
        required: true,
        description: `自包含的任务指令与全部必要上下文（1–${PROMPT_MAX_CHARS} 字符）；本地模型看不到当前对话与仓库。`,
      },
      model: {
        type: 'string',
        description: `Ollama model tag（默认 ${defaultModel}；不确定可用 tag 时先调用 local_model_list）。`,
      },
      system: {
        type: 'string',
        description: `可选 system 指令（≤${SYSTEM_MAX_CHARS} 字符）。`,
      },
      think: {
        type: 'boolean',
        description: '是否开启 qwen3 混合推理（默认 false；简单抽取/分类/改写不要开）。',
      },
      json: {
        type: 'boolean',
        description: 'true 时设置 Ollama format=json，要求模型只输出合法 JSON（默认 false；不校验字段结构，不自动改写 prompt）。',
      },
      schema: {
        type: 'json',
        description: '结构化输出 JSON Schema 对象（可选；设置后以 Ollama 约束解码保证输出字段/类型/枚举，优先于 json）。示例：{"type":"object","properties":{"name":{"type":"string"}},"required":["name"],"additionalProperties":false}。',
      },
      temperature: {
        type: 'number',
        description: '采样温度 0–2（可选；缺省由 Ollama/模型默认值决定）。',
      },
    },
    timeoutMs: defaultTimeoutMs,
    host: 'bound',
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean', required: true },
          message: { type: 'string', required: true },
        },
      },
      render: renderMessage,
    },
    async execute(args, exec): Promise<ToolResult> {
      const input = parseCompleteArgs(args)
      try {
        const result = await chat({
          baseUrl,
          model: input.model ?? defaultModel,
          messages: [{ role: 'user', content: input.prompt }],
          ...(input.system !== undefined ? { system: input.system } : {}),
          think: input.think,
          ...(input.format !== undefined ? { format: input.format } : {}),
          ...(input.schema !== undefined ? { schema: input.schema } : {}),
          ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
          numCtx,
          signal: exec.signal,
          timeoutMs: defaultTimeoutMs,
        })
        const message = formatCompletionText(result.model, result.content, result.stats)
        return {
          ok: true,
          message,
          model: result.model,
          content: result.content,
          stats: {
            promptTokens: result.stats.promptTokens,
            completionTokens: result.stats.completionTokens,
            loadDurationMs: result.stats.loadDurationMs,
            totalDurationMs: result.stats.totalDurationMs,
          },
        }
      } catch (error) {
        return fail(error)
      }
    },
  }))
}

export default { name, inject, apply }
