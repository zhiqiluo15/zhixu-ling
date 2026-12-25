/**
 * 本地语义向量层（2026-12-24，1.3.0-dev.8）。
 *
 * 默认对接本机 Ollama 的 `/api/embed`（qwen3-embedding:0.6b，1024 维），
 * 不访问任何云端。语义层是 best-effort：Ollama 未启动、模型缺失或调用超时时，
 * 调用方必须能退回纯关键词检索，不能让知识库主流程失败。
 *
 * 测试通过 {@link EmbeddingProvider} 接口注入确定性 fake，禁止单测连真实 Ollama。
 */

export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434'
export const DEFAULT_EMBEDDING_MODEL = 'qwen3-embedding:0.6b'

/**
 * Qwen3-Embedding 官方检索任务指令（模型卡用法）：query 侧包成
 * `Instruct: <task>\nQuery:<q>`，文档侧直接嵌入原文、不加指令。
 * 参考：https://huggingface.co/Qwen/Qwen3-Embedding-0.6B
 */
export const QUERY_RETRIEVAL_INSTRUCTION =
  'Given a web search query, retrieve relevant passages that answer the query'

/** 给检索 query 加官方任务前缀；文档嵌入不要使用本函数。 */
export function withQueryInstruction(query: string): string {
  return `Instruct: ${QUERY_RETRIEVAL_INSTRUCTION}\nQuery:${query.trim()}`
}

export interface EmbeddingProvider {
  /** 当前向量模型标识；换模型后旧向量按 model 不匹配被重建。 */
  readonly model: string
  /** 批量嵌入，返回向量顺序必须与入参 texts 一一对齐。 */
  embed(texts: readonly string[]): Promise<number[][]>
}

export interface OllamaEmbeddingOptions {
  baseUrl?: string
  model?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/** 调用本机 Ollama `/api/embed` 的向量提供方。 */
export class OllamaEmbeddingProvider implements EmbeddingProvider {
  readonly model: string
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(options: OllamaEmbeddingOptions = {}) {
    this.model = options.model?.trim() || DEFAULT_EMBEDDING_MODEL
    this.baseUrl = (options.baseUrl?.trim() || DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? 60_000
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    if (texts.length === 0) return []
    let response: Response
    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.model, input: [...texts] }),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      throw new Error(
        `无法连接本地向量服务（${this.baseUrl}）：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`向量服务返回 HTTP ${response.status}：${detail.slice(0, 200)}`)
    }
    const payload = (await response.json()) as { embeddings?: unknown; error?: string }
    if (typeof payload.error === 'string' && payload.error.trim()) {
      throw new Error(`向量服务错误：${payload.error}`)
    }
    if (!Array.isArray(payload.embeddings)) {
      throw new Error('向量服务返回缺少 embeddings 数组')
    }
    if (payload.embeddings.length !== texts.length) {
      throw new Error(`向量数量不匹配：期望 ${texts.length}，实际 ${payload.embeddings.length}`)
    }
    return payload.embeddings.map((vector, index) => {
      if (
        !Array.isArray(vector) ||
        vector.length === 0 ||
        vector.some(value => typeof value !== 'number' || !Number.isFinite(value))
      ) {
        throw new Error(`第 ${index + 1} 条向量不是有限数字数组`)
      }
      return vector as number[]
    })
  }
}
