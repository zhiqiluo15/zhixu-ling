/**
 * 能力中心目录与视图模型（D51；D53 起定位为「元层注册表」）。
 *
 * 这里是智灵左侧「能力」标签的唯一产品文案源：只维护能力的 id/本体定义/
 * 工具名/权限等**元信息**，以及智序 `zhixu/capabilities` 注册表的一致性
 * （由 test/capabilities.test.ts 做漂移守卫）。**不内置场景示例/话术**——
 * 探索与具体用法留给用户和对话（D53 产品原则：元信息优先，预设引导降级）。
 * MCP server 只产出脱敏视图：env/headers 的值永远不进入下发给前端的对象。
 */
import type { McpServerDeclaration } from './mcp.ts'

export type CapabilityRisk = 'low' | 'medium' | 'high'

export interface BuiltinCapabilityCatalogEntry {
  /** 必须与智序能力注册表 id 一致（use_capability 的 name）。 */
  id: string
  /** 单字标识，用于无 emoji 的质感字标。 */
  glyph: string
  name: string
  tagline: string
  /** 模型实际可调用的工具名，用于卡片展开的技术明细。 */
  tools: readonly string[]
  risk: CapabilityRisk
}

export const BUILTIN_CAPABILITIES: readonly BuiltinCapabilityCatalogEntry[] = [
  {
    id: 'web',
    glyph: '网',
    name: '联网查阅',
    tagline: '抓取并阅读公开网页正文，查文档、URL 资料与在线说明。',
    tools: ['web_fetch'],
    risk: 'medium',
  },
  {
    id: 'skills',
    glyph: '技',
    name: '技能库',
    tagline: '按需加载项目与用户技能目录里的专项工作流与操作手册。',
    tools: ['skill'],
    risk: 'low',
  },
  {
    id: 'browser',
    glyph: '览',
    name: '浏览器操作',
    tagline: '自动操作网页：打开、点击、填表、截图、提取数据与上传下载。',
    tools: [
      'browser_open', 'browser_goto', 'browser_tabs', 'browser_snapshot',
      'browser_click', 'browser_type', 'browser_extract', 'browser_screenshot',
      'browser_download', 'browser_upload', 'browser_dialog', 'browser_close',
    ],
    risk: 'high',
  },
  {
    id: 'subagents',
    glyph: '派',
    name: '子代理',
    tagline: '把相互独立的子任务委派给并行子代理，主线程汇总结果。',
    tools: ['subagent'],
    risk: 'high',
  },
  {
    id: 'repo-survey',
    glyph: '测',
    name: '仓库概览',
    tagline: '一次统计项目规模：文件数、代码行、语言分布、测试与最近提交。',
    tools: ['repo_survey'],
    risk: 'low',
  },
  {
    id: 'everything',
    glyph: '寻',
    name: '全盘找文件',
    tagline: '按文件名跨盘快速定位本机文件、安装包与下载（只读路径元数据）。',
    tools: ['everything_search'],
    risk: 'high',
  },
  {
    id: 'local-model',
    glyph: '本',
    name: '本机小模型',
    tagline: '摘要、分类、抽取、改写等文本子任务交给本机 Ollama，数据不出电脑。',
    tools: ['local_model_list', 'local_model_complete'],
    risk: 'low',
  },
]

/** 已知 MCP server 的元层定义；未知 server 回退到通用卡片。 */
export interface McpServerCatalogMeta {
  displayName: string
  glyph: string
  /** 本体定义：它是哪一层/哪类原语、暴露什么契约，而非具体使用场景。 */
  tagline: string
  /** 已验证的工具名（D50/D51 真机探测），用于智者成稿时的能力感知与卡片契约展开。 */
  tools?: readonly string[]
}

export const MCP_SERVER_CATALOG: Readonly<Record<string, McpServerCatalogMeta>> = {
  zhijue: {
    displayName: '智觉 · 视频生产',
    glyph: '觉',
    tagline: '视听内容生产层（L0–L5）：中立工程契约描述脚本/旁白/画面/字幕，经确定性时间轴、配音字幕与质量门生产讲解视频及信息视觉；通过 MCP 暴露契约、校验、预览、渲染与作业原语。',
    tools: ['zhijue_guide', 'zhijue_validate', 'zhijue_preview', 'zhijue_render', 'zhijue_job'],
  },
}

/**
 * 给智者（本机澄清模型）的精简能力清单：让它在追问与整理最终提示词时
 * 知道智灵可调度哪些能力/工具。只列名称与一句话边界，控制本机小模型上下文。
 * `enabledMcpNames` 传入当前 config 已声明的 MCP server 名，未配置的已知插件不列。
 */
export function buildCapabilityBrief(enabledMcpNames?: readonly string[]): string {
  const lines = BUILTIN_CAPABILITIES.map((capability, index) =>
    `${index + 1}. ${capability.name}（${capability.id}）：${capability.tagline}`,
  )
  const mcpLines = Object.entries(MCP_SERVER_CATALOG)
    .filter(([name]) => !enabledMcpNames || enabledMcpNames.includes(name))
    .map(([name, meta]) => {
      const tools = meta.tools?.length ? `；工具 ${meta.tools.join(' / ')}` : ''
      return `- 插件 ${meta.displayName}（mcp:${name}）：${meta.tagline}${tools}`
    })
  return [
    '智灵主会话可调度以下能力。澄清时据此问清关键参数；整理最终提示词时可点明建议使用的能力或工具，但不要编造本清单之外的工具：',
    ...lines,
    ...(mcpLines.length ? ['已接入的 MCP 插件：', ...mcpLines] : []),
  ].join('\n')
}

export type McpProbeState =
  | { status: 'unchecked' }
  | { status: 'probing' }
  | { status: 'ok'; toolCount: number; tools: readonly McpProbeTool[]; durationMs: number }
  | { status: 'error'; error: string; durationMs?: number }
  | { status: 'unsupported'; reason: string }

export interface McpProbeTool {
  name: string
  description?: string
}

export interface McpCapabilityView {
  name: string
  displayName: string
  glyph: string
  tagline: string | null
  /** 契约层工具名（来自已知目录；探测成功后 probe.tools 另带描述）。 */
  tools: readonly string[]
  transport: 'stdio' | 'http'
  /** 可展示的启动目标（命令+参数或 URL）；不含 env/headers 的值。 */
  target: string
  probe: McpProbeState
}

export interface CapabilitiesStatus {
  builtin: readonly BuiltinCapabilityCatalogEntry[]
  mcp: readonly McpCapabilityView[]
}

/** 把归一化 MCP 声明转成前端安全视图；探测结果按 server 名合并。 */
export function buildCapabilitiesStatus(
  servers: readonly McpServerDeclaration[],
  probes: ReadonlyMap<string, McpProbeState> = new Map(),
): CapabilitiesStatus {
  return {
    builtin: BUILTIN_CAPABILITIES,
    mcp: servers.map(server => toMcpCapabilityView(server, probes.get(server.name) ?? { status: 'unchecked' })),
  }
}

export function toMcpCapabilityView(server: McpServerDeclaration, probe: McpProbeState): McpCapabilityView {
  const meta = MCP_SERVER_CATALOG[server.name]
  let target: string
  let transport: 'stdio' | 'http'
  if ('command' in server) {
    target = [server.command, ...server.args].join(' ')
    transport = 'stdio'
  } else {
    target = server.url
    transport = 'http'
  }
  return {
    name: server.name,
    displayName: meta?.displayName ?? server.name,
    glyph: meta?.glyph ?? server.name.slice(0, 1).toUpperCase(),
    tagline: meta?.tagline ?? null,
    tools: meta?.tools ?? [],
    transport,
    target,
    probe,
  }
}

/** 风险等级的用户可见文案与样式键，集中维护避免前端散落判断。 */
export const RISK_LABEL: Readonly<Record<CapabilityRisk, string>> = {
  low: '低风险',
  medium: '需联网',
  high: '高权限',
}
