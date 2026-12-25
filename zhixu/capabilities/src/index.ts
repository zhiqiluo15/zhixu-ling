/**
 * 智序能力装配层（M2）。
 *
 * - 能力包是运行时装配单位：描述卡（id/title/summary/triggerHints/provides/requires/conflicts/risk/
 *   permissionClass/cost）+ 挂载步骤（按需把插件的工具/服务挂到当前 Agent 作用域）。
 * - 模式只是能力包预设：smart（默认，不预加载）/ core / builder / research / full。
 * - 固定前缀：`systemPrompt.section` 只注册一行能力入口指针（完整索引在静态文档 CAPABILITY-INDEX.md，按需读取）；核心工具仍为原生工具。
 * - 动态状态只追加为尾部事件：`agent.inject` 注入 sourced user message（记录在会话日志），
 *   不修改 system prompt/历史消息；卸载同样以状态事件表达。
 * - 权限与能力解耦：加载不改变权限档位；高风险能力包的调用经 `tools/pre-execute` 走审批。
 * - 加载原子：任一挂载步骤失败即回滚已挂载插件，不留下半加载状态。
 */

import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
// Type-only: brings the systemPrompt / tools service declarations into scope.
import type {} from '@deepseek-ai/dsh-system-prompt'
import { assertSlotBudget } from '@zhixu/prompt-contract'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** 智序能力状态事件（加载/卸载后的完整状态快照，仅作为尾部消息追加）。 */
    'zhixu-capability': { kind: 'zhixu-capability' }
  }
}

export const name = 'zhixu-capabilities'
export const inject = ['tools', 'systemPrompt', 'agents']

export type CapabilityMode = 'smart' | 'core' | 'builder' | 'research' | 'full'
export type CapabilityRisk = 'low' | 'medium' | 'high'

export interface CapabilityConfig {
  mode?: CapabilityMode
}

export interface CapabilityPackStep {
  /** 工作区包名（按安装闭包解析）。 */
  packageSpecifier: string
  config?: Record<string, unknown>
}

export interface CapabilityPack {
  id: string
  title: string
  summary: string
  triggerHints: string[]
  provides: string[]
  requires: string[]
  conflicts: string[]
  risk: CapabilityRisk
  permissionClass: string
  cost: string
  steps: CapabilityPackStep[]
}

/**
 * 内置能力包目录（M2 初始集合）。每个包只复用 DSH 冻结快照中的插件，在 Agent 作用域内组合。
 * 注意：每步都必须真正可挂载；不可用能力不进目录，避免“假加载”。
 */
export const CAPABILITY_PACKS: readonly CapabilityPack[] = [
  {
    id: 'web',
    title: '网页抓取',
    summary: '联网读取公开网页正文（web_fetch），适合查阅文档、URL 资料与在线说明。',
    triggerHints: ['网页', '链接', 'URL', '抓取', 'fetch', '资料', '官网', '文档', '搜索网页'],
    provides: ['web_fetch'],
    requires: [],
    conflicts: [],
    risk: 'medium',
    permissionClass: 'network',
    cost: '约 1 个工具 schema（web_fetch）',
    steps: [
      { packageSpecifier: '@deepseek-ai/dsh-web', config: { fetchProvider: 'http' } },
      { packageSpecifier: '@deepseek-ai/dsh-web-fetch-http' },
      { packageSpecifier: '@deepseek-ai/dsh-tool-web', config: { search: false, fetch: true } },
    ],
  },
  {
    id: 'skills',
    title: '技能库',
    summary: '从项目/用户技能目录按需加载技能说明（skill 工具与技能目录）。',
    triggerHints: ['技能', 'skill', 'skills', 'SKILL.md', '工作流手册', '流程说明'],
    provides: ['skill'],
    requires: [],
    conflicts: [],
    risk: 'low',
    permissionClass: 'read',
    cost: '约 1 个工具 schema（skill）+ 技能目录上下文',
    steps: [
      { packageSpecifier: '@deepseek-ai/dsh-skill' },
      { packageSpecifier: '@deepseek-ai/dsh-skill-filesystem' },
      { packageSpecifier: '@deepseek-ai/dsh-tool-skill' },
    ],
  },
  {
    id: 'browser',
    title: '浏览器操作',
    summary: '网页/标签自动化：CDP 隔离浏览器或扩展桥接管本机真实标签（含登录态），覆盖点击/输入/上传下载/弹窗/截图。',
    triggerHints: ['浏览器', '网页操作', '点击页面', '填表', '截图', 'browser'],
    provides: ['browser_open', 'browser_goto', 'browser_tabs', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_extract', 'browser_screenshot', 'browser_download', 'browser_upload', 'browser_dialog', 'browser_close'],
    requires: [],
    conflicts: [],
    risk: 'high',
    permissionClass: 'browser',
    cost: '12 个 browser_* 工具 + 浏览器进程/扩展桥',
    steps: [
      { packageSpecifier: '@zhixu/browser' },
    ],
  },
  {
    id: 'subagents',
    title: '子代理',
    summary: '委派独立子任务给子代理（subagent 工具，独立上下文并行处理）。',
    triggerHints: ['子代理', 'subagent', '委派', '并行', '拆分任务', '独立调查', 'delegate'],
    provides: ['subagent'],
    requires: [],
    conflicts: [],
    risk: 'high',
    permissionClass: 'delegate',
    cost: '约 1 个工具 schema（subagent）+ 子代理运行时服务',
    steps: [
      { packageSpecifier: '@deepseek-ai/dsh-subagent' },
      { packageSpecifier: '@deepseek-ai/dsh-subagent-spawn-in-process', config: { providerName: 'spawn' } },
      { packageSpecifier: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'spawn', toolName: 'subagent' } },
    ],
  },
  {
    id: 'repo-survey',
    title: '仓库概览',
    summary: '一次调用统计目录/仓库规模：文件数、字节、LOC、测试文件数、扩展名/目录分布、清单文件与最近提交（git ls-files，自动排除 node_modules 等忽略项）。',
    triggerHints: ['仓库', '项目结构', '代码统计', 'LOC', '文件数', '概览', '项目规模', '技术栈', 'repo', 'survey'],
    provides: ['repo_survey'],
    requires: [],
    conflicts: [],
    risk: 'low',
    permissionClass: 'read',
    cost: '约 1 个工具 schema（repo_survey）',
    steps: [
      { packageSpecifier: '@zhixu/repo-survey' },
    ],
  },
  {
    id: 'everything',
    title: '全盘文件定位',
    summary: '跨盘、工作区外按文件名/路径/扩展名/日期快速定位本机文件（读取 Everything 索引，只返回路径元数据，不读内容）。',
    triggerHints: ['全盘', '电脑上', '在哪', '找文件', '文件位置', '跨盘', '安装包', '下载', '截图', 'everything'],
    provides: ['everything_search'],
    requires: [],
    conflicts: [],
    risk: 'high',
    permissionClass: 'filesystem-index',
    cost: '约 1 个工具 schema（everything_search）+ 本机 Everything 进程/索引',
    steps: [
      { packageSpecifier: '@zhixu/everything' },
    ],
  },
  {
    id: 'local-model',
    title: '本机小模型',
    summary: '把自包含文本子任务（摘要/分类/抽取/改写/草稿）委派给本机 Ollama（默认 qwen3.5:4b，数据不出本机）。',
    triggerHints: ['本地模型', '本机模型', 'Ollama', '小模型', '离线', '隐私', '摘要', '分类', '信息抽取', '改写', '草稿', 'qwen'],
    provides: ['local_model_list', 'local_model_complete'],
    requires: [],
    conflicts: [],
    risk: 'low',
    permissionClass: 'local-compute',
    cost: '约 2 个工具 schema（local_model_list/local_model_complete）+ 本机 Ollama 推理（冷加载可能数十秒）',
    steps: [
      { packageSpecifier: '@zhixu/local-model' },
    ],
  },
]

export interface ModePreset {
  /** 新模式默认预加载的能力包（smart/core/builder 为空，由模型按需申请；research/full 预加载）。 */
  preload: readonly string[]
  description: string
}

export const MODE_PRESETS: Readonly<Record<CapabilityMode, ModePreset>> = {
  smart: { preload: [], description: '默认：核心读写/执行/搜索工具 + 能力入口指针与按需索引，其余按需加载' },
  core: { preload: [], description: '最小问答：核心工具 + 能力入口（仍可加载能力包补救）' },
  builder: { preload: [], description: '构建向：核心工具 + 能力入口，按需加载技能/子代理' },
  research: { preload: ['web'], description: '调研向：预加载网页抓取' },
  full: { preload: ['web', 'skills', 'browser', 'subagents', 'repo-survey', 'everything', 'local-model'], description: '全量：预加载全部能力包（对照/兜底档）' },
}

const PACKS_BY_ID = new Map(CAPABILITY_PACKS.map(pack => [pack.id, pack]))
/** 能力包提供的工具/路由 → 所属包，用于调用时风险审批。 */
const PACK_BY_PROVIDE = new Map<string, CapabilityPack>()
for (const pack of CAPABILITY_PACKS) {
  for (const provide of pack.provides) PACK_BY_PROVIDE.set(provide, pack)
}

interface LoadedPack {
  fibers: { dispose?: () => Promise<void> | void }[]
  tools: string[]
}

interface AgentCapabilityState {
  loaded: Map<string, LoadedPack>
}

function isMode(value: unknown): value is CapabilityMode {
  return typeof value === 'string' && Object.hasOwn(MODE_PRESETS, value)
}

/** 智序自有固定前缀的运行时身份声明（不依赖上游 DSH 内置 opener，也不写用户 AGENTS.md）。 */
export const HARNESS_IDENTITY_TEXT = '你运行在智序（zhixu-harness）上：这是当前使用的 agent harness；环境变量 DSH_*、目录名 dsh-home 与 profile 名 acp 只是兼容命名。'

/**
 * 权限尾部说明必须反映当前上游进程的真实档位：
 * danger-full-access 下能力钩子与 DSH 审批都不拦截（与上游 approval:policy 模板
 * “prompts disabled” 的保守措辞并存时，模型容易误判高风险能力会被自动拒绝，这里显式消歧）。
 */
export function permissionBoundaryText(): string {
  return process.env.DSH_PERMISSION_MODE === 'danger-full-access'
    ? '当前会话为 danger-full-access 档位：加载能力不弹窗，高风险工具调用也直接执行（操作安全由使用者确认）。'
    : '加载只开放能力，不提升权限；高风险调用在非 danger-full-access 档位下逐次请求审批，拒绝/超时按拒绝处理。'
}

/** 静态能力索引文档（按需读取，不常驻系统提示）。 */
export const CAPABILITY_INDEX_PATH = fileURLToPath(new URL('../CAPABILITY-INDEX.md', import.meta.url))

/** 生成静态能力索引文档内容，与仓库内 CAPABILITY-INDEX.md 保持一致（测试校验）。 */
export function renderCapabilityIndex(): string {
  const lines = [
    '# 智序能力索引（按需加载）',
    '',
    '核心工具（文件读写/编辑、PowerShell/Bash、文件搜索、todo、jobs）已常驻，无需加载。其余能力包默认不加载；需要时调用 `use_capability`：',
    '- 不带参数：列出全部能力包',
    '- `query`：按需求描述匹配候选',
    '- `name`：加载对应能力包；`name` + `unload: true` 卸载',
    '',
    '加载只开放能力，不提升权限；高风险调用在非 danger-full-access 档位下逐次请求审批，拒绝/超时按拒绝处理。',
    '',
    '## 能力包',
  ]
  for (const pack of CAPABILITY_PACKS) {
    lines.push(
      '',
      `### ${pack.id}（${pack.title}）`,
      `- 摘要：${pack.summary}`,
      `- 提供工具：${pack.provides.join(', ') || '（服务/提示段）'}`,
      `- 风险：${pack.risk}；权限类：${pack.permissionClass}`,
      `- 成本：${pack.cost}`,
      `- 触发词：${pack.triggerHints.join('、')}`,
    )
  }
  lines.push('', '## 模式预设')
  for (const [mode, preset] of Object.entries(MODE_PRESETS)) {
    lines.push(`- ${mode}：${preset.description}${preset.preload.length > 0 ? `（预加载：${preset.preload.join(', ')}）` : ''}`)
  }
  return lines.join('\n')
}

/**
 * 固定前缀里的能力入口指针：只留入口用法 + 每包 2–4 字短语义 + 权限边界。
 * 已知回归（DECISIONS #30）：纯包名列表会让模型不列能力/直接硬算（repo-overview 0/3），
 * 因此保留一行最短语义帮助发现，但不放长摘要/触发词/成本/索引绝对路径；明细按需经 use_capability 获取。
 */
const PACK_POINTER_BRIEFS: Record<string, string> = {
  web: '网页抓取',
  skills: '技能库',
  browser: '浏览器自动化',
  subagents: '子代理',
  'repo-survey': '仓库规模统计（文件/LOC/测试/提交）',
  everything: '本机文件搜索',
  'local-model': '本机模型',
}

export function renderCatalogPointer(mode: CapabilityMode): string {
  const briefs = CAPABILITY_PACKS
    .map(pack => `${pack.id} ${PACK_POINTER_BRIEFS[pack.id] ?? pack.title}`)
    .join('、')
  return [
    '## 能力',
    `模式 ${mode}：需要额外能力时调用 \`use_capability\`（无参列出，\`query\` 查询，\`name\` 加载，\`unload\` 卸载）。可选包：${briefs}。`,
    permissionBoundaryText(),
  ].join('\n')
}

function renderStateText(state: AgentCapabilityState): string {
  if (state.loaded.size === 0) return '[能力状态] 当前没有已加载的能力包（核心工具常驻）。'
  const lines = ['[能力状态] 已加载能力包：']
  for (const [id, entry] of state.loaded) {
    const pack = PACKS_BY_ID.get(id)
    const tools = entry.tools.length > 0 ? entry.tools.join(', ') : (pack?.provides.join(', ') ?? '（服务已挂载）')
    lines.push(`- ${id}（${pack?.title ?? id}）：可用 ${tools}`)
  }
  return lines.join('\n')
}

function scorePack(pack: CapabilityPack, query: string): number {
  const q = query.trim().toLowerCase()
  if (!q) return 0
  let score = 0
  const haystackParts = [pack.id, pack.title, pack.summary, ...pack.triggerHints, ...pack.provides]
  for (const part of haystackParts) {
    const p = part.toLowerCase()
    if (q.includes(p) || p.includes(q)) score += 8
  }
  // 中文/英文两字片段重叠兜底，避免必须整词命中。
  for (const token of q.split(/[\s,.;:!?，。；：]+/u).filter(Boolean)) {
    for (const part of haystackParts) {
      if (part.toLowerCase().includes(token)) score += 3
    }
  }
  for (let i = 0; i + 1 < q.length; i += 1) {
    const bigram = q.slice(i, i + 2)
    if (!/[\p{L}\p{N}]{2}/u.test(bigram)) continue
    if (haystackParts.some(part => part.toLowerCase().includes(bigram))) score += 1
  }
  return score
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 安装智序能力装配层。
 * @param ctx - Cordis 上下文，需提供 tools/systemPrompt/agents 服务。
 * @param config - `mode` 选择能力包预设，默认 `smart`。
 */
export function apply(ctx: Context, config: CapabilityConfig = {}): void {
  const mode: CapabilityMode = config.mode ?? 'smart'
  if (!isMode(mode)) {
    throw new Error(`zhixu-capabilities: unknown mode ${JSON.stringify(config.mode)}; expected one of ${Object.keys(MODE_PRESETS).join(', ')}`)
  }
  const catalogText = renderCatalogPointer(mode)
  assertSlotBudget('harness.identity', HARNESS_IDENTITY_TEXT)
  assertSlotBudget('capabilities.catalog', catalogText)
  const preset = MODE_PRESETS[mode]
  const states = new WeakMap<Agent, AgentCapabilityState>()
  for (const id of preset.preload) {
    if (!PACKS_BY_ID.has(id)) throw new Error(`zhixu-capabilities: mode ${mode} preloads unknown capability ${id}`)
  }

  const stateOf = (agent: Agent): AgentCapabilityState => {
    let state = states.get(agent)
    if (state === undefined) {
      state = { loaded: new Map() }
      states.set(agent, state)
    }
    return state
  }

  const visibleToolNames = (agent: Agent): Set<string> => {
    try {
      return new Set(ctx.tools.getAll(agent).map(tool => tool.name))
    } catch {
      return new Set()
    }
  }

  const injectState = (agent: Agent, state: AgentCapabilityState): void => {
    try {
      agent.inject(createUserMessage({
        content: [{ type: 'text', text: renderStateText(state) }],
        source: { kind: 'zhixu-capability' },
      }))
    } catch (error) {
      ctx.logger?.warn?.(`zhixu-capabilities: failed to queue capability state event: ${errorMessage(error)}`)
    }
  }

  const loadPack = async (agent: Agent, pack: CapabilityPack): Promise<{ tools: string[]; alreadyLoaded: boolean }> => {
    const state = stateOf(agent)
    const existing = state.loaded.get(pack.id)
    if (existing !== undefined) return { tools: existing.tools, alreadyLoaded: true }
    for (const conflict of pack.conflicts) {
      if (state.loaded.has(conflict)) {
        throw new Error(`capability ${pack.id} conflicts with loaded capability ${conflict}`)
      }
    }
    for (const required of pack.requires) {
      if (!state.loaded.has(required)) {
        throw new Error(`capability ${pack.id} requires capability ${required}; load it first`)
      }
    }
    const before = visibleToolNames(agent)
    const fibers: { dispose?: () => Promise<void> | void }[] = []
    try {
      for (const step of pack.steps) {
        const mod = await import(step.packageSpecifier)
        const plugin = mod.default ?? mod
        const fiber = await agent.ctx.plugin(plugin, step.config ?? {})
        if (fiber && typeof fiber === 'object') fibers.push(fiber)
      }
    } catch (error) {
      for (const fiber of fibers.reverse()) {
        try { await fiber.dispose?.() } catch {}
      }
      throw new Error(`capability ${pack.id} failed to mount atomically: ${errorMessage(error)}`)
    }
    const after = visibleToolNames(agent)
    const tools = [...after].filter(toolName => !before.has(toolName))
    state.loaded.set(pack.id, { fibers, tools })
    return { tools, alreadyLoaded: false }
  }

  // 1. 固定前缀：智序运行时身份（取代上游 DSH 默认 opener）+ 极简能力入口指针（完整索引按需读取）。
  ctx.systemPrompt.section({
    name: 'zhixu:harness-identity',
    order: -900,
    interpolate: false,
    text: HARNESS_IDENTITY_TEXT,
  })
  ctx.systemPrompt.section({
    name: 'zhixu:capability-catalog',
    order: 9000,
    interpolate: false,
    text: catalogText,
  })

  // 2. 模式预设：为新 Agent 预加载能力包（默认 smart 为空，由模型或正信号按需加载）。
  ctx.on('agent/created', async ({ agent }) => {
    const state = stateOf(agent)
    let changed = false
    for (const id of preset.preload) {
      const pack = PACKS_BY_ID.get(id)
      if (pack === undefined) continue
      try {
        const result = await loadPack(agent, pack)
        if (!result.alreadyLoaded) changed = true
      } catch (error) {
        ctx.logger?.warn?.(`zhixu-capabilities: preload ${id} failed: ${errorMessage(error)}`)
      }
    }
    if (changed) injectState(agent, state)
  })
  ctx.on('agent/disposed', ({ agent }) => { states.delete(agent) })

  // 3. 常驻能力入口 / 分发器：按名加载、语义查询、列举、卸载。
  ctx.tools.register(defineTool({
    name: 'use_capability',
    description: '智序能力入口：不带参数列出全部能力包；query 按需求匹配候选；name 加载能力包（返回立即可用的工具与调用方式）或配合 unload 卸载。'
      + '当任务需要的能力不在当前工具列表中时使用；参数无效/环境错误不代表需要加载新能力。',
    parameters: {
      name: { type: 'string', description: '要加载（或卸载）的能力包 id；可先不带参数列出或按 query 查询。' },
      query: { type: 'string', description: '能力需求描述；返回按相关度排序的候选能力包 id 与说明。' },
      unload: { type: 'boolean', description: '与 name 同用：true 时卸载该能力包（以尾部状态事件记录，不删除历史）。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          message: { type: 'string', required: true },
          tools: { type: 'array', items: { type: 'string' } },
          data: { type: 'json' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: typeof value.message === 'string' ? value.message : JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) {
        return { ok: false, action: 'error', message: 'use_capability 需要在一个 Agent 会话内调用。' }
      }
      const state = stateOf(agent)

      if (args.name !== undefined) {
        const pack = PACKS_BY_ID.get(args.name)
        if (pack === undefined) {
          return {
            ok: false,
            action: args.unload === true ? 'unload' : 'load',
            message: `未找到能力包 "${args.name}"。可用能力包：${CAPABILITY_PACKS.map(p => p.id).join(', ')}。可用 query 查询匹配能力。`,
            data: { available: CAPABILITY_PACKS.map(p => p.id) },
          }
        }
        if (args.unload === true) {
          const entry = state.loaded.get(pack.id)
          if (entry === undefined) {
            return { ok: true, action: 'unload', message: `能力包 "${pack.id}" 本就未加载。`, tools: [] }
          }
          for (const fiber of [...entry.fibers].reverse()) {
            try { await fiber.dispose?.() } catch (error) {
              ctx.logger?.warn?.(`zhixu-capabilities: unload ${pack.id} step dispose failed: ${errorMessage(error)}`)
            }
          }
          state.loaded.delete(pack.id)
          injectState(agent, state)
          return {
            ok: true,
            action: 'unload',
            message: `已卸载能力包 "${pack.id}"（${pack.title}）。其工具不再出现在后续步骤中；历史消息与已产生结果保留，状态已追加到对话尾部。`,
            tools: [],
          }
        }
        try {
          const result = await loadPack(agent, pack)
          if (!result.alreadyLoaded) injectState(agent, state)
          const toolList = result.tools.length > 0 ? result.tools : pack.provides
          const toolText = toolList.length > 0
            ? `已加载能力 "${pack.id}"（${pack.title}），后续步骤可用工具：${toolList.join(', ')}。按这些工具的正常 JSON 参数直接调用即可。`
            : `已加载能力 "${pack.id}"（${pack.title}），其服务/提示段已生效。`
          const permissionText = `风险等级：${pack.risk}；权限类：${pack.permissionClass}。加载不改变权限档位：`
            + (pack.risk === 'high'
              ? '该能力的高风险调用在非 danger-full-access 档位下会逐次请求审批。'
              : '调用仍受当前沙箱与审批策略约束。')
          return {
            ok: true,
            action: 'load',
            message: `${toolText}${result.alreadyLoaded ? '（此前已加载）' : ''}\n${permissionText}`,
            tools: toolList,
            data: {
              id: pack.id,
              title: pack.title,
              risk: pack.risk,
              permissionClass: pack.permissionClass,
              tools: toolList,
              alreadyLoaded: result.alreadyLoaded,
            },
          }
        } catch (error) {
          return { ok: false, action: 'load', message: `加载能力包 "${pack.id}" 失败（已回滚，不留下半加载状态）：${errorMessage(error)}` }
        }
      }

      if (args.query !== undefined && args.query.trim() !== '') {
        const ranked = CAPABILITY_PACKS
          .map(pack => ({ pack, score: scorePack(pack, args.query as string) }))
          .filter(entry => entry.score > 0)
          .sort((a, b) => b.score - a.score)
        if (ranked.length === 0) {
          return {
            ok: true,
            action: 'query',
            message: `没有匹配 "${args.query}" 的能力包。可用能力包：${CAPABILITY_PACKS.map(p => `${p.id}（${p.title}）`).join('、')}。`,
            data: { query: args.query, candidates: [] },
          }
        }
        const lines = ranked.map(({ pack }) => {
          const loaded = state.loaded.has(pack.id) ? '（已加载）' : ''
          return `- ${pack.id}（${pack.title}）${loaded}：${pack.summary}`
        })
        return {
          ok: true,
          action: 'query',
          message: `匹配 "${args.query}" 的能力包：\n${lines.join('\n')}\n用 use_capability {"name":"<id>"} 加载。`,
          data: { query: args.query, candidates: ranked.map(({ pack }) => pack.id) },
        }
      }

      const lines = CAPABILITY_PACKS.map(pack => {
        const loaded = state.loaded.has(pack.id) ? ' [已加载]' : ''
        return `- ${pack.id}（${pack.title}）${loaded}：${pack.summary} 风险=${pack.risk}，权限类=${pack.permissionClass}，成本=${pack.cost}`
      })
      return {
        ok: true,
        action: 'list',
        message: `可用能力包（模式 ${mode}）：\n${lines.join('\n')}\n${permissionBoundaryText()}`,
        data: { mode, packs: CAPABILITY_PACKS.map(p => p.id), loaded: [...state.loaded.keys()] },
      }
    },
  }))

  // 4. 权限与能力解耦：高风险能力包的调用在调用时逐次请求审批（加载不提升权限）。
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.agent !== undefined && process.env.DSH_PERMISSION_MODE !== 'danger-full-access') {
      const state = states.get(exec.agent)
      const pack = PACK_BY_PROVIDE.get(exec.name)
      if (state !== undefined && pack !== undefined && state.loaded.has(pack.id) && pack.risk === 'high') {
        return {
          kind: 'ask',
          reason: `高风险能力包 "${pack.id}"（${pack.permissionClass}）的工具 ${exec.name} 需要逐次批准。`,
        }
      }
    }
    return next()
  })
}
