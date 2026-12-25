import { existsSync, readdirSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { GatewayConfig } from './config.ts'
import type { NormalizedEvent } from './protocol.ts'

/**
 * 可选特性扩展：可选能力放在 `src/features/<id>/index.ts`，默认导出一个 LingFeature。
 * 核心启动时按目录动态发现——目录不存在或为空时自动得到零特性，
 * 核心源码在两个发行集里逐字节一致，不需要手工摘接线。
 */

/** 注入系统提示的提示块；核心只负责按 order 装配，不认识具体内容。 */
export interface PromptBlock {
  key: string
  trust: 'product-instruction' | 'application-state'
  cacheClass: 'stable' | 'volatile'
  provenance: string
  order: number
  value: string
}

export interface FeatureConfigContext {
  file: Record<string, unknown>
  overrides: Record<string, unknown>
}

export interface FeatureConfigHooks {
  /** 本特性认领的 config.json 顶层键（核心据此放行/合并）。 */
  keys: readonly string[]
  /** 校验 config.json 中的原始值；错误文案保持 `invalid config <key>: ...` 风格。 */
  validate?(file: Record<string, unknown>, path: string): void
  /** 解析本特性的配置值到 GatewayConfig.featureValues。 */
  resolve?(ctx: FeatureConfigContext): Record<string, unknown>
}

export interface UpstreamObserveContext {
  dataDir: string
  now: () => number
}

/** 上游只读观察钩子：特性可以记录工具调用、给审批卡附展示字段，但不参与任何裁决。 */
export interface FeatureUpstreamHooks {
  observeToolCall?(
    ctx: UpstreamObserveContext,
    sessionId: string,
    workspace: string,
    toolCallId: string,
    name: string,
    input: unknown,
  ): void
  observeToolStatus?(ctx: UpstreamObserveContext, sessionId: string, toolCallId: string, status: string): void
  /** 为审批请求附加只读补充字段（核心按 key 写入事件，不参与审批决策）。 */
  approvalDecoration?(
    ctx: UpstreamObserveContext,
    toolName: unknown,
    toolInput: unknown,
    workspace: string,
  ): { key: string; value: unknown } | null
}

export interface FeatureSessionControl {
  hasRunningSession(): boolean
  recycleIdleUpstreams(busyMessage: string): Promise<void>
  /** 新建会话（工作区校验同 `session.create`）。 */
  createSession(workspace: unknown): Promise<{ session: { id: string; workspace: string; title: string } }>
  /** 向会话发送一轮 prompt；同一会话并发由核心报 `prompt_in_flight`。 */
  prompt(sessionId: string, text: unknown, images?: unknown): Promise<{ stopReason: string }>
}

export interface FeatureGatewayWsContext {
  config: GatewayConfig
  sessions: FeatureSessionControl
  /** 网关依赖注入的透传袋（测试探针等）。 */
  deps: Readonly<Record<string, unknown>>
}

export interface FeatureHttpContext {
  config: GatewayConfig
  url: URL
  req: IncomingMessage
  res: ServerResponse
  deps: Readonly<Record<string, unknown>>
}

export interface FeatureGatewayHooks {
  /** 扩展 WebSocket 请求：type → 返回 result.data；抛 ShellError 由核心统一包装。 */
  wsHandlers?: Record<string, (msg: Record<string, unknown>, ctx: FeatureGatewayWsContext) => Promise<unknown> | unknown>
  /** 扩展只读 HTTP 路由（同源 GET，核心按 pathname 精确匹配）。 */
  http?: { path: string; handle(ctx: FeatureHttpContext): Promise<void> | void }[]
  /** 追加到 hello 帧的字段。 */
  hello?(config: GatewayConfig): Record<string, unknown>
  /** 特性前端资源文件名（web/features/<name>，由网关同源托管并注入 index.html）。 */
  webAssets?: readonly string[]
}

export interface LingFeature {
  id: string
  config?: FeatureConfigHooks
  /** 追加到身份提示卡的提示块（identity 开启时生效）。 */
  promptBlocks?(ctx: { config: GatewayConfig; version: string }): PromptBlock[]
  upstream?: FeatureUpstreamHooks
  gateway?: FeatureGatewayHooks
  /** 外部链接白名单主机（匹配精确域及其子域）。 */
  externalHosts?: readonly string[]
}

/** 目录发现：按目录名排序加载 `src/features/<id>/index.ts` 的默认导出。 */
export async function loadFeatures(): Promise<LingFeature[]> {
  const dir = join(dirname(fileURLToPath(import.meta.url)), 'features')
  if (!existsSync(dir)) return []
  const features: LingFeature[] = []
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const file = join(dir, entry.name, 'index.ts')
    if (!existsSync(file)) continue
    const mod = (await import(pathToFileURL(file).href)) as { default?: LingFeature }
    if (mod.default) features.push(mod.default)
  }
  return features
}

/** 合并各特性认领的 config.json 顶层键。 */
export function claimedConfigKeys(features: readonly LingFeature[]): Set<string> {
  const keys = new Set<string>()
  for (const feature of features) for (const key of feature.config?.keys ?? []) keys.add(key)
  return keys
}

/** 校验特性认领的原始配置键（核心通用校验之后调用）。 */
export function validateFeatureConfig(features: readonly LingFeature[], file: Record<string, unknown>, path: string): void {
  for (const feature of features) feature.config?.validate?.(file, path)
}
