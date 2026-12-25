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
/** 首次使用/回退时每家厂商优先选用的模型。 */
export const DEFAULT_PROVIDER_MODELS: Readonly<Record<DefaultProviderId, { provider: string; model: string }>> = {
  deepseek: { provider: 'deepseek-official', model: 'deepseek-flash' },
  minimax: { provider: 'minimax-cn', model: 'MiniMax-M3' },
  glm: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
  kimi: { provider: 'moonshotai-cn', model: 'kimi-k2.7-code' },
  tencent: { provider: 'tencent-tokenhub', model: 'hy4-flash' },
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

/** 只保留已配置对应厂商 Key 的模型组/模型；未登记的 provider（如测试假上游）原样保留。 */
export function filterConfigOptionsByProviders(
  options: readonly ConfigOption[],
  configured: ReadonlySet<DefaultProviderId>,
): ConfigOption[] {
  return options.map(option => {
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
