import type { ConfigOption } from './protocol.ts'

/** Legacy DSH model ids (ACP shipped default / older catalogs) that resolve to a current catalog model. */
export const MODEL_ID_ALIASES: Record<string, string> = {
  'deepseek-v4-flash': 'deepseek-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-flash',
}

export function canonicalModelId(model: string): string {
  return MODEL_ID_ALIASES[model] ?? model
}

interface ModelRoute {
  provider: string
  model: string
}

function parseModelValue(value: unknown): ModelRoute | null {
  if (typeof value !== 'string') return null
  try {
    const parsed = JSON.parse(value) as unknown
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      return { provider: parsed[0], model: parsed[1] }
    }
  } catch {
    // Not a JSON route tuple.
  }
  return null
}

function routeKey(route: ModelRoute): string {
  return `${route.provider}\u0000${canonicalModelId(route.model)}`
}

type ChoiceLike = Record<string, unknown> & { value?: unknown; options?: unknown }

/** 五家厂商在模型分组里统一使用的显示名（去掉上游各自的中文注解/API 后缀差异）。 */
export const MODEL_GROUP_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  'deepseek-official': 'DeepSeek',
  'minimax-cn': 'MiniMax',
  'zai-coding-cn': 'GLM',
  'moonshotai-cn': 'Kimi',
  'tencent-tokenhub': '腾讯',
}

/**
 * DSH's ACP app ships with the legacy default model `deepseek-v4-flash` while the catalog only
 * lists `deepseek-flash` and `deepseek-v4-pro`; dsh-acp unshifts that unknown current value into
 * the option list, so a fresh session shows three model choices (legacy alias + two catalog
 * entries) until the user picks a catalog entry. Collapse alias duplicates into the canonical
 * catalog entry and rewrite `currentValue` to it. Genuinely distinct models are left untouched.
 */
export function normalizeConfigOptions(options: readonly ConfigOption[]): ConfigOption[] {
  return options.map(option => (option.id === 'model' && Array.isArray(option.options) ? normalizeModelOption(option) : option))
}

function isChoice(value: unknown): value is ChoiceLike {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && 'value' in value
}

function normalizeModelOption(option: ConfigOption): ConfigOption {
  const rawGroups = option.options
  if (!Array.isArray(rawGroups)) return option
  const choiceLists: ChoiceLike[][] = []
  const grouped = rawGroups.some(item => item && typeof item === 'object' && Array.isArray((item as ChoiceLike).options))
  if (grouped) {
    for (const item of rawGroups) {
      if (!item || typeof item !== 'object') continue
      const group = item as ChoiceLike
      if (Array.isArray(group.options)) choiceLists.push(group.options.filter(isChoice))
    }
  } else {
    choiceLists.push(rawGroups.filter(isChoice))
  }

  // Pick one survivor per canonical (provider, model). Prefer a canonical catalog entry over an alias.
  const survivors = new Map<string, ChoiceLike>()
  const isAliasChoice = (choice: ChoiceLike): boolean => {
    const route = parseModelValue(choice.value)
    return route !== null && canonicalModelId(route.model) !== route.model
  }
  for (const list of choiceLists) {
    for (const choice of list) {
      const route = parseModelValue(choice.value)
      if (!route) continue
      const key = routeKey(route)
      const existing = survivors.get(key)
      if (!existing || (isAliasChoice(existing) && !isAliasChoice(choice))) {
        survivors.set(key, choice)
      }
    }
  }
  if (survivors.size === 0) return option

  const keep = new Set<ChoiceLike>(survivors.values())
  const filterList = (list: ChoiceLike[]): ChoiceLike[] => list.filter(choice => {
    const route = parseModelValue(choice.value)
    if (!route) return true
    return keep.has(choice) || !survivors.has(routeKey(route))
  })

  let changed = false
  let normalizedOptions: unknown[]
  if (grouped) {
    normalizedOptions = rawGroups.map(item => {
      if (!item || typeof item !== 'object') return item
      const group = item as ChoiceLike
      if (!Array.isArray(group.options)) return item
      const choices = group.options.filter(isChoice)
      const nextChoices = filterList(choices)
      const provider = typeof group.group === 'string'
        ? group.group
        : (choices.length > 0 ? parseModelValue(choices[0].value)?.provider : undefined)
      const displayName = provider ? MODEL_GROUP_DISPLAY_NAMES[provider] : undefined
      const choicesChanged = nextChoices.length !== choices.length
      const nameChanged = displayName !== undefined && group.name !== displayName
      if (!choicesChanged && !nameChanged) return item
      changed = true
      const next: ChoiceLike = {
        ...group,
        options: choicesChanged
          ? group.options.filter((child: unknown) => !isChoice(child) || nextChoices.includes(child))
          : group.options,
      }
      if (displayName !== undefined) next.name = displayName
      return next
    })
  } else {
    const choices = rawGroups.filter(isChoice)
    normalizedOptions = filterList(choices)
    changed = normalizedOptions.length !== rawGroups.length
  }

  let currentValue = option.currentValue
  const currentRoute = parseModelValue(currentValue)
  if (currentRoute) {
    const survivor = survivors.get(routeKey(currentRoute))
    if (survivor && survivor.value !== currentValue) {
      currentValue = survivor.value
      changed = true
    }
  }

  return changed ? { ...option, options: normalizedOptions, currentValue } : option
}

/** 智心五家模型厂商（Key 管理与模型分组共用）。 */
export type DefaultProviderId = 'deepseek' | 'minimax' | 'glm' | 'kimi' | 'tencent'
export const DEFAULT_PROVIDER_IDS: readonly DefaultProviderId[] = ['deepseek', 'minimax', 'glm', 'kimi', 'tencent']
/** 首次使用/回退时每家厂商优先选用的模型（与 VISIBLE_PROVIDER_MODELS 中的默认档一致）。 */
export const DEFAULT_PROVIDER_MODELS: Readonly<Record<DefaultProviderId, { provider: string; model: string }>> = {
  deepseek: { provider: 'deepseek-official', model: 'deepseek-flash' },
  minimax: { provider: 'minimax-cn', model: 'MiniMax-M3.1-Flash' },
  glm: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
  kimi: { provider: 'moonshotai-cn', model: 'kimi-k3.2-flash' },
  tencent: { provider: 'tencent-tokenhub', model: 'hy4-flash' },
}

/**
 * 每家厂商在模型下拉里保留的代表模型（2026-12-29 按五家线上 GET /models 实测目录精简；
 * 同日接入智序薄覆盖的两个新型号，并按用户「快下架的直接不收」移除计划 12 月底下线的
 * Kimi K2 系列、Kimi 默认迁 k3.2-flash）：一般是「高性价比默认档 + 旗舰/特化档」，
 * MiniMax 保留三个有明确分工的当代型号，Kimi 保留 Flash + Pro 两个。这是网关展示层白名单——只裁剪 ACP 下发的选项，
 * 不改冻结的上游 pi-ai 目录，也不删 pricing.json 里的历史价格（旧模型账单/用量仍可计价）。
 * 未登记的 provider 原样保留；已登记厂商若白名单在其组内零命中（上游换代/目录异常）则
 * fail-open 保留整组，避免下拉被清空把用户锁死。新增上游模型需先在智序 patch/目录声明，再扩这里。
 */
export const VISIBLE_PROVIDER_MODELS: Readonly<Record<DefaultProviderId, readonly string[]>> = {
  deepseek: ['deepseek-flash', 'deepseek-v4-pro'],
  minimax: ['MiniMax-M3.1-Flash', 'MiniMax-M4', 'MiniMax-M4-Highspeed'],
  glm: ['glm-5.3-flash', 'glm-5.4'],
  // K2 系列（k2.6/k2.7-code/k2.7-code-highspeed）官方计划 2026-12 底下线，按用户决定不收；
  // 默认是 k3.2-flash（见 DEFAULT_PROVIDER_MODELS），k3.1-pro 为旗舰档。
  kimi: ['kimi-k3.1-pro', 'kimi-k3.2-flash'],
  tencent: ['hy4-flash', 'hy4'],
}

/** ACP model 选项里的上游 provider 路由名到智心厂商 id 的对应关系。 */
export const PROVIDER_ROUTE_TO_PROVIDER_ID: Readonly<Record<string, DefaultProviderId>> = {
  'deepseek-official': 'deepseek',
  'minimax-cn': 'minimax',
  'zai-coding-cn': 'glm',
  'moonshotai-cn': 'kimi',
  'tencent-tokenhub': 'tencent',
}

export function providerIdForRoute(route: string): DefaultProviderId | null {
  return PROVIDER_ROUTE_TO_PROVIDER_ID[route] ?? null
}

export function providerForModelValue(value: unknown): DefaultProviderId | null {
  const route = parseModelValue(value)
  return route ? providerIdForRoute(route.provider) : null
}

function groupProvider(choices: readonly ChoiceLike[], group: ChoiceLike): string {
  if (typeof group.group === 'string' && group.group.trim()) return group.group
  for (const choice of choices) {
    const route = parseModelValue(choice.value)
    if (route) return route.provider
  }
  return ''
}

/**
 * 模型目录的唯一展示过滤入口：先按已配置厂商 Key 隐藏整组，再用 VISIBLE_PROVIDER_MODELS
 * 把每家裁剪到代表模型。未登记的 provider（如测试假上游）原样保留。注意本函数只裁选项，
 * 不重写 `currentValue`——当前值失效后的回退与上游切换由 SessionManager.resolveModelConfig 负责。
 */
export function filterConfigOptionsByProviders(
  options: readonly ConfigOption[],
  configured: ReadonlySet<DefaultProviderId>,
): ConfigOption[] {
  const keyFiltered = options.map(option => {
    if (option.id !== 'model' || !Array.isArray(option.options)) return option
    const raw = option.options
    const grouped = raw.some(item => item && typeof item === 'object' && Array.isArray((item as ChoiceLike).options))
    let changed = false
    const next: unknown[] = []
    if (grouped) {
      for (const item of raw) {
        if (!item || typeof item !== 'object') {
          next.push(item)
          continue
        }
        const group = item as ChoiceLike
        if (!Array.isArray(group.options)) {
          next.push(item)
          continue
        }
        const choices = group.options.filter(isChoice)
        const providerId = providerIdForRoute(groupProvider(choices, group))
        if (providerId && !configured.has(providerId)) {
          changed = true
          continue
        }
        next.push(item)
      }
    } else {
      for (const item of raw) {
        const choice = isChoice(item) ? item : null
        const route = choice ? parseModelValue(choice.value) : null
        const providerId = route ? providerIdForRoute(route.provider) : null
        if (providerId && !configured.has(providerId)) {
          changed = true
          continue
        }
        next.push(item)
      }
    }
    return changed ? { ...option, options: next } : option
  })
  return filterVisibleModels(keyFiltered)
}

/** 同一厂商的一组选项按白名单裁剪；无法解析路由的选项保留；白名单零存活时 fail-open 返回原数组。 */
function surviveVisibleChoices(providerId: DefaultProviderId, choices: ChoiceLike[]): ChoiceLike[] {
  const allowed = VISIBLE_PROVIDER_MODELS[providerId]
  const kept = choices.filter(choice => {
    const route = parseModelValue(choice.value)
    return !route || allowed.includes(canonicalModelId(route.model))
  })
  return kept.length > 0 ? kept : choices
}

/**
 * 按 VISIBLE_PROVIDER_MODELS 把 model 选项裁剪为每家代表模型；非 model 选项、未知 provider 组
 * 与无选项的组原样返回。分组（optgroup）与扁平两种形态都支持；不改动 `currentValue`。
 */
export function filterVisibleModels(options: readonly ConfigOption[]): ConfigOption[] {
  return options.map(option => {
    if (option.id !== 'model' || !Array.isArray(option.options)) return option
    const raw = option.options
    const grouped = raw.some(item => item && typeof item === 'object' && Array.isArray((item as ChoiceLike).options))
    let changed = false
    let next: unknown[]
    if (grouped) {
      next = raw.map(item => {
        if (!item || typeof item !== 'object') return item
        const group = item as ChoiceLike
        if (!Array.isArray(group.options)) return item
        const choices = group.options.filter(isChoice)
        const providerId = providerIdForRoute(groupProvider(choices, group))
        if (!providerId || choices.length === 0) return item
        const survivors = surviveVisibleChoices(providerId, choices)
        if (survivors.length === choices.length && survivors.every((choice, index) => choice === choices[index])) {
          return item
        }
        changed = true
        return {
          ...group,
          options: group.options.filter((child: unknown) => !isChoice(child) || survivors.includes(child)),
        }
      })
    } else {
      // 扁平列表：先按 provider 分桶应用白名单/fail-open，再统一移除被裁掉的 choice。
      const byProvider = new Map<DefaultProviderId, ChoiceLike[]>()
      for (const item of raw) {
        const choice = isChoice(item) ? item : null
        const route = choice ? parseModelValue(choice.value) : null
        const providerId = route ? providerIdForRoute(route.provider) : null
        if (!providerId || !choice) continue
        const bucket = byProvider.get(providerId)
        if (bucket) bucket.push(choice)
        else byProvider.set(providerId, [choice])
      }
      const hidden = new Set<ChoiceLike>()
      for (const [providerId, choices] of byProvider) {
        const survivors = new Set(surviveVisibleChoices(providerId, choices))
        for (const choice of choices) {
          if (!survivors.has(choice)) hidden.add(choice)
        }
      }
      next = raw.filter(item => !isChoice(item) || !hidden.has(item))
      changed = next.length !== raw.length
    }
    return changed ? { ...option, options: next } : option
  })
}

/**
 * 已记住/当前的模型值失效（被展示白名单下架、厂商 Key 移除等）时的迁移选择：
 * 优先留在原厂商并取其当代默认（或该组首个可用模型），避免五家 Key 全配时把 Kimi 旧会话
 * 静默跳到 DeepSeek；原厂商不可用（无 Key/整组消失）时再按厂商顺序选第一个已配置厂商。
 */
export function replacementModelValue(
  options: readonly ConfigOption[],
  staleValue: string | null | undefined,
  configured: ReadonlySet<DefaultProviderId>,
): string | null {
  if (staleValue) {
    const route = parseModelValue(staleValue)
    const providerId = route ? providerIdForRoute(route.provider) : null
    if (providerId && configured.has(providerId)) {
      const sameProvider = preferredModelValue(options, providerId)
      if (sameProvider) return sameProvider
    }
  }
  return chooseModelValue(options, configured)
}

/** 从已过滤的选项里按厂商顺序选一个可用模型值（首次使用/回退）；都没有时返回 null。 */
export function chooseModelValue(
  options: readonly ConfigOption[],
  configured: ReadonlySet<DefaultProviderId>,
): string | null {
  const option = options.find(item => item.id === 'model')
  if (!option || !Array.isArray(option.options)) return null
  for (const id of DEFAULT_PROVIDER_IDS) {
    if (!configured.has(id)) continue
    const preferred = preferredModelValue([option], id)
    if (preferred) return preferred
  }
  for (const item of option.options) {
    if (!item || typeof item !== 'object') continue
    const group = item as ChoiceLike
    const choices = Array.isArray(group.options) ? group.options.filter(isChoice) : isChoice(item) ? [item] : []
    const first = choices.find(choice => typeof choice.value === 'string')
    if (first) return first.value as string
  }
  return null
}

/** 从 ACP model 选项里找出指定厂商的默认模型路由值；找不到时回退到该厂商第一个模型；厂商不存在返回 null。 */
export function preferredModelValue(options: readonly ConfigOption[], providerId: DefaultProviderId): string | null {
  const option = options.find(item => item.id === 'model')
  if (!option || !Array.isArray(option.options)) return null
  const target = DEFAULT_PROVIDER_MODELS[providerId]
  const choices: ChoiceLike[] = []
  for (const item of option.options) {
    if (!item || typeof item !== 'object') continue
    const group = item as ChoiceLike
    if (Array.isArray(group.options)) {
      for (const choice of group.options) if (isChoice(choice)) choices.push(choice)
    } else if (isChoice(item)) {
      choices.push(item)
    }
  }
  let fallback: string | null = null
  for (const choice of choices) {
    const route = parseModelValue(choice.value)
    if (!route || route.provider !== target.provider) continue
    if (canonicalModelId(route.model) === canonicalModelId(target.model)) return choice.value as string
    if (fallback === null) fallback = choice.value as string
  }
  return fallback
}
