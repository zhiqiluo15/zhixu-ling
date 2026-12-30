/**
 * 能力中心目录与视图模型（D51；D53 起定位为「元层注册表」）。
 *
 * 这里是智灵左侧「能力」标签的唯一产品文案源：只维护能力的 id/本体定义/
 * 工具名/权限等**元信息**，以及智序 `zhixu/capabilities` 注册表的一致性
 * （由 test/capabilities.test.ts 做漂移守卫）。**不内置场景示例/话术**——
 * 探索与具体用法留给用户和对话（D53 产品原则：元信息优先，预设引导降级）。
 * MCP server 只产出脱敏视图：env/headers 的值永远不进入下发给前端的对象。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Dirent } from 'node:fs'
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
  /** 可只读调用的说明书工具名（D55 契约浏览器「阅读说明书」）；只允许调用此白名单工具。 */
  guideTool?: string
  /** 产品界面直接展示的精简说明；存在时 toolGuide 不再把创作侧完整契约原样透传给用户。 */
  guideText?: string
}

export const MCP_SERVER_CATALOG: Readonly<Record<string, McpServerCatalogMeta>> = {
  zhijue: {
    // D59：展示名只用「智觉」。豆包技能矩阵接入后能力覆盖图/视频/声音，
    // 不再用「视频生产」窄标签；定位由 tagline「视听内容生产层」与 VISION 承担。
    displayName: '智觉',
    glyph: '觉',
    tagline: '讲解视频、配音字幕、信息图、AI 图片与音乐。',
    tools: ['zhijue_guide', 'zhijue_validate', 'zhijue_preview', 'zhijue_render', 'zhijue_job', 'zhijue_image', 'zhijue_music'],
    guideTool: 'zhijue_guide',
    guideText: [
      '讲解视频、配音字幕、信息图、AI 图片与音乐。',
      '',
      '- 视频：从脚本生成配音、字幕、画面与成片。',
      '- 素材：生成 AI 图片与音乐。',
      '- 产物：保存在当前工作区，可直接预览或在文件夹中定位。',
      '- 云端生成：图片和音乐通过已登录的豆包账号完成。',
    ].join('\n'),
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
  /** tools/list 返回的 JSON Schema 入参契约（D55 契约浏览器）；体积过大时省略。 */
  inputSchema?: unknown
}

export interface McpCapabilityView {
  name: string
  displayName: string
  glyph: string
  tagline: string | null
  /** 契约层工具名（来自已知目录；探测成功后 probe.tools 另带描述与 inputSchema）。 */
  tools: readonly string[]
  /** 目录登记的只读说明书工具名（D55），无则不展示「阅读说明书」。 */
  guideTool: string | null
  transport: 'stdio' | 'http'
  /** 可展示的启动目标（命令+参数或 URL）；不含 env/headers 的值。 */
  target: string
  probe: McpProbeState
}

export type SkillRootSource = 'project-dsh' | 'project-agents' | 'user-dsh' | 'user-agents'

export interface SkillRootCount {
  source: SkillRootSource
  /** 扫描的绝对根目录（仅本机 WS 下发给本机前端，用于 tooltip 对账）。 */
  path: string
  /** 该根下通过 frontmatter 校验且未禁用的 skill 条目数（未跨根去重）。 */
  count: number
}

export interface SkillCatalogSummary {
  /** 跨根按技能名去重后的可用技能数（与 dsh-skill-filesystem 目录口径近似）。 */
  total: number
  roots: readonly SkillRootCount[]
}

export interface CapabilitiesStatus {
  builtin: readonly BuiltinCapabilityCatalogEntry[]
  mcp: readonly McpCapabilityView[]
  /** 7 个内置包 provides 工具名之和（当前 19）。 */
  builtinToolCount: number
  /** MCP 工具数：探测成功用真实 tools/list 数，否则回退契约目录 tools 数。 */
  mcpToolCount: number
  /** 技能库包按需读取的 SKILL.md 手册扫描结果（第三类计数单位，区别于包/工具）。 */
  skills: SkillCatalogSummary
}

/**
 * 扫描本机技能目录，口径对齐 @deepseek-ai/dsh-skill-filesystem：
 * 根为 <projectRoot>/.dsh/skills、<projectRoot>/.agents/skills、
 * $DSH_HOME/skills（跳过 .system）、~/.agents/skills；技能形态为顶层
 * <name>/SKILL.md 目录束或平铺 <name>.md；frontmatter 必须含 name+description，
 * disable-model-invocation 为真的条目不面向模型，不计入。跨根同名按一个技能去重。
 */
export function scanSkillCatalog(
  options: { workspace?: string; dshHome?: string; agentsHome?: string; home?: string } = {},
): SkillCatalogSummary {
  const home = options.home ?? homedir()
  const roots: Array<{ source: SkillRootSource; path: string }> = []
  if (options.workspace && options.workspace.trim()) {
    const projectRoot = findSkillProjectRoot(options.workspace)
    roots.push({ source: 'project-dsh', path: join(projectRoot, '.dsh', 'skills') })
    roots.push({ source: 'project-agents', path: join(projectRoot, '.agents', 'skills') })
  }
  roots.push({
    source: 'user-dsh',
    path: join(options.dshHome ?? process.env.DSH_HOME ?? join(home, '.dsh'), 'skills'),
  })
  roots.push({
    source: 'user-agents',
    path: join(options.agentsHome ?? process.env.DSH_AGENTS_HOME ?? join(home, '.agents'), 'skills'),
  })

  const seenNames = new Set<string>()
  const rootCounts: SkillRootCount[] = []
  for (const root of roots) {
    const names = scanOneSkillRoot(root.path, root.source)
    rootCounts.push({ source: root.source, path: root.path, count: names.length })
    for (const name of names) seenNames.add(name)
  }
  return { total: seenNames.size, roots: rootCounts }
}

/** 项目根 = workspace 向上最近的含 .git 的祖先；找不到则以 workspace 自身为根。 */
function findSkillProjectRoot(workspace: string): string {
  let current = resolve(workspace)
  for (let depth = 0; depth < 24; depth += 1) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return resolve(workspace)
}

function scanOneSkillRoot(root: string, source: SkillRootSource): string[] {
  let entries: Dirent[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return [] // 根不存在/不可读是常态（未配置技能目录），静默为 0。
  }
  const names: string[] = []
  for (const entry of entries) {
    if (source === 'user-dsh' && entry.name === '.system') continue
    let file: string | null = null
    let fallbackName = entry.name
    if (entry.isDirectory()) {
      const bundle = ['SKILL.md', 'skill.md']
        .map(filename => join(root, entry.name, filename))
        .find(candidate => existsSync(candidate))
      if (bundle) file = bundle
    } else if (entry.isFile() && /\.md$/i.test(entry.name) && entry.name.toUpperCase() !== 'SKILL.MD') {
      file = join(root, entry.name)
      fallbackName = entry.name.replace(/\.md$/i, '')
    }
    if (!file) continue
    const meta = readSkillMeta(file, fallbackName)
    if (meta && !meta.disabled) names.push(meta.name)
  }
  return names
}

/** 只读取文件头部 4KB 解析必需 frontmatter，避免把技能正文读进内存/响应。 */
function readSkillMeta(file: string, fallbackName: string): { name: string; disabled: boolean } | null {
  let head: string
  try {
    head = readFileSync(file, 'utf8').slice(0, 4096)
  } catch {
    return null
  }
  const frontmatter = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(head)?.[1]
  if (!frontmatter) return null
  const nameMatch = /^name:\s*(?:"([^"]*)"|'([^']*)'|(.+?))\s*$/m.exec(frontmatter)
  const hasDescription = /^description:\s*\S/m.test(frontmatter)
  if (!nameMatch || !hasDescription) return null
  const name = (nameMatch[1] ?? nameMatch[2] ?? nameMatch[3] ?? '').trim() || fallbackName
  const disabled = /^disable-model-invocation:\s*(?:true|yes|on|1)\s*$/mi.test(frontmatter)
  return { name, disabled }
}

/** 把归一化 MCP 声明转成前端安全视图；探测结果按 server 名合并。 */
export function buildCapabilitiesStatus(
  servers: readonly McpServerDeclaration[],
  probes: ReadonlyMap<string, McpProbeState> = new Map(),
  skills: SkillCatalogSummary = { total: 0, roots: [] },
): CapabilitiesStatus {
  const mcp = servers.map(server => toMcpCapabilityView(server, probes.get(server.name) ?? { status: 'unchecked' }))
  return {
    builtin: BUILTIN_CAPABILITIES,
    mcp,
    builtinToolCount: BUILTIN_CAPABILITIES.reduce((sum, capability) => sum + capability.tools.length, 0),
    mcpToolCount: mcp.reduce((sum, view) => sum + (view.probe.status === 'ok' ? view.probe.toolCount : view.tools.length), 0),
    skills,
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
    guideTool: meta?.guideTool ?? null,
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
