import assert from 'node:assert/strict'
import test from 'node:test'
import type { ConfigOption } from '../src/protocol.ts'
import {
  canonicalModelId,
  chooseModelValue,
  DEFAULT_PROVIDER_IDS,
  DEFAULT_PROVIDER_MODELS,
  filterConfigOptionsByProviders,
  filterVisibleModels,
  normalizeConfigOptions,
  preferredModelValue,
  providerForModelValue,
  replacementModelValue,
  VISIBLE_PROVIDER_MODELS,
} from '../src/model-options.ts'

function dshModelOption(overrides: Partial<ConfigOption> = {}): ConfigOption {
  return {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: '["deepseek-official","deepseek-v4-flash"]',
    options: [
      {
        group: 'deepseek-official',
        name: 'DeepSeek API',
        options: [
          { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' },
          { value: '["deepseek-official","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
          {
            value: '["deepseek-official","deepseek-v4-pro"]',
            name: 'DeepSeek-V4-Pro',
            description: 'Stronger agentic coding',
          },
        ],
      },
    ],
    ...overrides,
  }
}

test('normalizeConfigOptions collapses the legacy DSH default alias to the two catalog models', () => {
  const reasoning: ConfigOption = {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    category: 'thought_level',
    type: 'select',
    currentValue: 'high',
    options: [{ value: 'off', name: 'Off' }, { value: 'high', name: 'High' }],
  }
  const normalized = normalizeConfigOptions([dshModelOption(), reasoning])
  assert.equal(normalized.length, 2)
  const model = normalized[0]
  assert.equal(model.currentValue, '["deepseek-official","deepseek-flash"]')
  const groups = model.options as Array<{ group: string; name: string; options: Array<Record<string, unknown>> }>
  assert.equal(groups.length, 1)
  assert.equal(groups[0].name, 'DeepSeek')
  assert.deepEqual(groups[0].options.map(choice => [choice.value, choice.name]), [
    ['["deepseek-official","deepseek-flash"]', 'DeepSeek-V4.1-Flash'],
    ['["deepseek-official","deepseek-v4-pro"]', 'DeepSeek-V4-Pro'],
  ])
  assert.equal(groups[0].options[1].description, 'Stronger agentic coding')
  assert.deepEqual(normalized[1], reasoning)
})

test('normalizeConfigOptions leaves an already canonical two-model list unchanged', () => {
  const canonical = dshModelOption({
    currentValue: '["deepseek-official","deepseek-v4-pro"]',
    options: [
      {
        group: 'deepseek-official',
        name: 'DeepSeek',
        options: [
          { value: '["deepseek-official","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
          { value: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
        ],
      },
    ],
  })
  const normalized = normalizeConfigOptions([canonical])
  assert.deepEqual(normalized, [canonical])
})

test('normalizeConfigOptions rewrites a legacy currentValue even when the alias option is absent', () => {
  const option = dshModelOption({
    options: [
      {
        group: 'deepseek-official',
        name: 'DeepSeek API',
        options: [
          { value: '["deepseek-official","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
          { value: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
        ],
      },
    ],
  })
  const normalized = normalizeConfigOptions([option])
  assert.equal(normalized[0].currentValue, '["deepseek-official","deepseek-flash"]')
})

test('normalizeConfigOptions handles flat option lists and keeps genuinely distinct models', () => {
  const flat: ConfigOption = {
    id: 'model',
    currentValue: '["p","legacy-alias"]',
    options: [
      { value: '["p","legacy-alias"]', name: 'legacy-alias' },
      { value: '["p","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
      { value: '["p","other-model"]', name: 'Other Model' },
    ],
  }
  // Unknown provider alias is not in the alias table, so all three distinct ids stay.
  assert.equal((normalizeConfigOptions([flat])[0].options as unknown[]).length, 3)
  assert.equal(canonicalModelId('deepseek-v4-flash'), 'deepseek-flash')
  assert.equal(canonicalModelId('deepseek-v4-flash-vision-exp'), 'deepseek-flash')
  assert.equal(canonicalModelId('deepseek-v4-pro'), 'deepseek-v4-pro')

  const flatReal: ConfigOption = {
    id: 'model',
    currentValue: '["deepseek-official","deepseek-v4-flash"]',
    options: [
      { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' },
      { value: '["deepseek-official","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
    ],
  }
  const normalized = normalizeConfigOptions([flatReal])[0]
  assert.equal(normalized.currentValue, '["deepseek-official","deepseek-flash"]')
  assert.deepEqual((normalized.options as Array<Record<string, unknown>>).map(choice => choice.value), [
    '["deepseek-official","deepseek-flash"]',
  ])
})

test('normalizeConfigOptions keeps all five 智心 provider groups while collapsing the DeepSeek legacy alias', () => {
  const option = dshModelOption({
    options: [
      {
        group: 'deepseek-official',
        name: 'DeepSeek API',
        options: [
          { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' },
          { value: '["deepseek-official","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
          { value: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
        ],
      },
      {
        group: 'minimax-cn',
        name: 'MiniMax',
        options: [
          { value: '["minimax-cn","MiniMax-M3.1-Flash"]', name: 'MiniMax-M3.1-Flash' },
          { value: '["minimax-cn","MiniMax-M4"]', name: 'MiniMax-M4' },
        ],
      },
      {
        group: 'zai-coding-cn',
        name: 'GLM',
        options: [{ value: '["zai-coding-cn","glm-5.4"]', name: 'GLM-5.4' }],
      },
      {
        group: 'moonshotai-cn',
        name: 'Kimi',
        options: [{ value: '["moonshotai-cn","kimi-k3.1-pro"]', name: 'Kimi K3.1 Pro' }],
      },
      {
        group: 'tencent-tokenhub',
        name: '腾讯',
        options: [
          { value: '["tencent-tokenhub","hy4-flash"]', name: 'Hy4 flash' },
          { value: '["tencent-tokenhub","hy4"]', name: 'Hy4' },
        ],
      },
    ],
  })
  const normalized = normalizeConfigOptions([option])[0]
  assert.equal(normalized.currentValue, '["deepseek-official","deepseek-flash"]')
  const groups = normalized.options as Array<{ group: string; name: string; options: Array<Record<string, unknown>> }>
  assert.deepEqual(groups.map(group => group.name), ['DeepSeek', 'MiniMax', 'GLM', 'Kimi', '腾讯'])
  assert.deepEqual(groups[0].options.map(choice => choice.value), [
    '["deepseek-official","deepseek-flash"]',
    '["deepseek-official","deepseek-v4-pro"]',
  ])
  assert.equal(groups[1].options.length, 2)
  assert.equal(groups[2].options[0].name, 'GLM-5.4')
  assert.equal(groups[3].options[0].name, 'Kimi K3.1 Pro')
  assert.equal(groups[4].options[0].name, 'Hy4 flash')
})

function fourProviderOption(): ConfigOption {
  return dshModelOption({
    options: [
      {
        group: 'deepseek-official',
        name: 'DeepSeek API',
        options: [
          { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' },
          { value: '["deepseek-official","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
          { value: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
        ],
      },
      {
        group: 'minimax-cn',
        name: 'MiniMax',
        options: [
          { value: '["minimax-cn","MiniMax-M3.1-Flash"]', name: 'MiniMax-M3.1-Flash' },
          { value: '["minimax-cn","MiniMax-M3"]', name: 'MiniMax-M3' },
        ],
      },
      {
        group: 'zai-coding-cn',
        name: 'GLM',
        options: [{ value: '["zai-coding-cn","glm-5.4"]', name: 'GLM-5.4' }],
      },
      {
        group: 'moonshotai-cn',
        name: 'Kimi',
        options: [{ value: '["moonshotai-cn","kimi-k3.2-flash"]', name: 'Kimi K3.2 Flash' }],
      },
      {
        group: 'tencent-tokenhub',
        name: '腾讯',
        options: [
          { value: '["tencent-tokenhub","hy4-flash"]', name: 'Hy4 flash' },
          { value: '["tencent-tokenhub","hy4"]', name: 'Hy4' },
        ],
      },
    ],
  })
}

test('preferredModelValue maps each 智心 provider to its default model and falls back to the provider first model', () => {
  const option = normalizeConfigOptions([fourProviderOption()])[0]
  assert.equal(preferredModelValue([option], 'deepseek'), '["deepseek-official","deepseek-flash"]')
  assert.equal(preferredModelValue([option], 'minimax'), '["minimax-cn","MiniMax-M3.1-Flash"]')
  // GLM 目录只有 glm-5.4 时回退到该厂商第一个可用模型。
  assert.equal(preferredModelValue([option], 'glm'), '["zai-coding-cn","glm-5.4"]')
  assert.equal(preferredModelValue([option], 'kimi'), '["moonshotai-cn","kimi-k3.2-flash"]')
  assert.equal(preferredModelValue([option], 'tencent'), '["tencent-tokenhub","hy4-flash"]')
  assert.equal(DEFAULT_PROVIDER_MODELS.minimax.provider, 'minimax-cn')
  assert.equal(DEFAULT_PROVIDER_MODELS.tencent.provider, 'tencent-tokenhub')

  const onlyDeepseek = normalizeConfigOptions([dshModelOption()])[0]
  assert.equal(preferredModelValue([onlyDeepseek], 'minimax'), null)
  assert.equal(preferredModelValue([], 'deepseek'), null)
})

test('filterConfigOptionsByProviders hides providers without keys and keeps unknown groups', () => {
  const option = normalizeConfigOptions([fourProviderOption()])[0]
  const onlyMinimax = filterConfigOptionsByProviders([option], new Set(['minimax']))
  const groups = onlyMinimax[0].options as Array<{ group: string }>
  assert.deepEqual(groups.map(group => group.group), ['minimax-cn'])
  assert.equal(chooseModelValue(onlyMinimax, new Set(['minimax'])), '["minimax-cn","MiniMax-M3.1-Flash"]')

  // 多厂商都有 Key 时按固定厂商顺序选第一个厂商的默认模型。
  const all = filterConfigOptionsByProviders([option], new Set(['glm', 'minimax']))
  assert.equal(chooseModelValue(all, new Set(['glm', 'minimax'])), '["minimax-cn","MiniMax-M3.1-Flash"]')
  const tencentOnly = filterConfigOptionsByProviders([option], new Set(['tencent']))
  assert.deepEqual((tencentOnly[0].options as Array<{ group: string }>).map(group => group.group), ['tencent-tokenhub'])
  assert.equal(chooseModelValue(tencentOnly, new Set(['tencent'])), '["tencent-tokenhub","hy4-flash"]')

  const none = filterConfigOptionsByProviders([option], new Set())
  assert.deepEqual((none[0].options as unknown[]), [])
  assert.equal(chooseModelValue(none, new Set()), null)

  const unknown: ConfigOption = {
    id: 'model',
    currentValue: '["fake","fake-model"]',
    options: [{ value: '["fake","fake-model"]', name: 'fake-model' }],
  }
  assert.deepEqual(filterConfigOptionsByProviders([unknown], new Set()), [unknown])
  assert.equal(providerForModelValue('["zai-coding-cn","glm-5.4"]'), 'glm')
  assert.equal(providerForModelValue('["tencent-tokenhub","hy4"]'), 'tencent')
  assert.equal(providerForModelValue('["fake","fake-model"]'), null)
})

/** 与智序 patch 同款的五家全量目录（20 个模型，含 D46 两个新型号）+ 一个未知 provider 组。 */
function fullCatalogOption(): ConfigOption {
  const group = (provider: string, name: string, models: Array<[string, string]>): Record<string, unknown> => ({
    group: provider,
    name,
    options: models.map(([model, display]) => ({ value: `["${provider}","${model}"]`, name: display })),
  })
  return {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: '["minimax-cn","MiniMax-M3"]',
    options: [
      group('deepseek-official', 'DeepSeek', [
        ['deepseek-flash', 'DeepSeek-V4.1-Flash'],
        ['deepseek-v4-pro', 'DeepSeek-V4-Pro'],
      ]),
      group('minimax-cn', 'MiniMax', [
        ['MiniMax-M2.7', 'MiniMax-M2.7'],
        ['MiniMax-M2.7-highspeed', 'MiniMax-M2.7-highspeed'],
        ['MiniMax-M3', 'MiniMax-M3'],
        ['MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash'],
        ['MiniMax-M4', 'MiniMax-M4'],
        ['MiniMax-M4-Highspeed', 'MiniMax-M4-Highspeed'],
      ]),
      group('zai-coding-cn', 'GLM', [
        ['glm-5.3', 'GLM-5.3'],
        ['glm-5.3-flash', 'GLM-5.3-Flash'],
        ['glm-5.4', 'GLM-5.4'],
      ]),
      group('moonshotai-cn', 'Kimi', [
        ['kimi-k2.6', 'Kimi K2.6'],
        ['kimi-k2.7-code', 'Kimi K2.7 Code'],
        ['kimi-k2.7-code-highspeed', 'Kimi K2.7 Code HighSpeed'],
        ['kimi-k3', 'Kimi K3'],
        ['kimi-k3.1-pro', 'Kimi K3.1 Pro'],
        ['kimi-k3.1-pro-highspeed', 'Kimi K3.1 Pro Highspeed'],
        ['kimi-k3.2-flash', 'Kimi K3.2 Flash'],
      ]),
      group('tencent-tokenhub', '腾讯', [
        ['hy4-flash', 'Hy4 flash'],
        ['hy4', 'Hy4'],
      ]),
      group('fake-provider', 'Fake', [
        ['fake-old', 'Fake Old'],
        ['fake-new', 'Fake New'],
      ]),
    ],
  }
}

test('filterConfigOptionsByProviders trims each known provider group to its representative models', () => {
  const configured = new Set(DEFAULT_PROVIDER_IDS)
  const filtered = filterConfigOptionsByProviders([fullCatalogOption()], configured)
  const model = filtered[0]
  const groups = model.options as Array<{ group: string; options: Array<{ value: string }> }>
  assert.deepEqual(groups.map(item => item.group), [
    'deepseek-official',
    'minimax-cn',
    'zai-coding-cn',
    'moonshotai-cn',
    'tencent-tokenhub',
    'fake-provider',
  ])
  assert.deepEqual(groups[0].options.map(choice => choice.value), [
    '["deepseek-official","deepseek-flash"]',
    '["deepseek-official","deepseek-v4-pro"]',
  ])
  assert.deepEqual(groups[1].options.map(choice => choice.value), [
    '["minimax-cn","MiniMax-M3.1-Flash"]',
    '["minimax-cn","MiniMax-M4"]',
    '["minimax-cn","MiniMax-M4-Highspeed"]',
  ])
  assert.deepEqual(groups[2].options.map(choice => choice.value), [
    '["zai-coding-cn","glm-5.3-flash"]',
    '["zai-coding-cn","glm-5.4"]',
  ])
  assert.deepEqual(groups[3].options.map(choice => choice.value), [
    '["moonshotai-cn","kimi-k3.1-pro"]',
    '["moonshotai-cn","kimi-k3.2-flash"]',
  ])
  assert.deepEqual(groups[4].options.map(choice => choice.value), [
    '["tencent-tokenhub","hy4-flash"]',
    '["tencent-tokenhub","hy4"]',
  ])
  // 未知 provider 不受白名单影响。
  assert.equal(groups[5].options.length, 2)
  // 五家已知厂商共保留 11 个代表模型（D46 接入两个新型号；同日按用户决定移除将下架的 K2 系列）；被砍掉的旧型号不再出现。
  assert.equal(groups.slice(0, 5).reduce((count, item) => count + item.options.length, 0), 11)
  const allValues = groups.flatMap(item => item.options.map(choice => choice.value))
  for (const added of ['MiniMax-M4-Highspeed"', 'kimi-k3.2-flash"']) {
    assert.equal(allValues.some(value => value.includes(added)), true, `${added} should be visible`)
  }
  for (const removed of [
    'MiniMax-M2.7"',
    'MiniMax-M2.7-highspeed"',
    'MiniMax-M3"',
    'glm-5.3"',
    'kimi-k2.6"',
    'kimi-k2.7-code"',
    'kimi-k2.7-code-highspeed"',
    'kimi-k3"',
    'kimi-k3.1-pro-highspeed"',
  ]) {
    assert.equal(allValues.some(value => value.includes(removed)), false, `${removed} should be hidden`)
  }
  // 过滤只裁选项，不重写 currentValue：失效当前值的回退/切换由 SessionManager 负责。
  assert.equal(model.currentValue, '["minimax-cn","MiniMax-M3"]')
})

test('filterVisibleModels fail-opens when a known group has no whitelisted model, and handles flat lists', () => {
  const onlyLegacy: ConfigOption = {
    id: 'model',
    currentValue: '["minimax-cn","MiniMax-M2"]',
    options: [
      {
        group: 'minimax-cn',
        name: 'MiniMax',
        options: [{ value: '["minimax-cn","MiniMax-M2"]', name: 'MiniMax-M2' }],
      },
    ],
  }
  const grouped = filterVisibleModels([onlyLegacy])[0]
  assert.equal(((grouped.options as Array<{ options: unknown[] }>)[0]).options.length, 1)
  assert.equal(grouped.currentValue, '["minimax-cn","MiniMax-M2"]')

  const flat: ConfigOption = {
    id: 'model',
    currentValue: '["minimax-cn","MiniMax-M3"]',
    options: [
      { value: '["minimax-cn","MiniMax-M3"]', name: 'MiniMax-M3' },
      { value: '["minimax-cn","MiniMax-M4"]', name: 'MiniMax-M4' },
      { value: '["fake","fake-model"]', name: 'fake-model' },
    ],
  }
  const result = filterVisibleModels([flat])[0]
  assert.deepEqual((result.options as Array<{ value: string }>).map(choice => choice.value), [
    '["minimax-cn","MiniMax-M4"]',
    '["fake","fake-model"]',
  ])

  // 非 model 选项与没有选项的 model 原样返回。
  const reasoning: ConfigOption = { id: 'reasoning_effort', type: 'select', options: [{ value: 'high' }] }
  assert.deepEqual(filterVisibleModels([reasoning]), [reasoning])
})

test('every provider default model is itself visible', () => {
  for (const id of DEFAULT_PROVIDER_IDS) {
    const target = DEFAULT_PROVIDER_MODELS[id]
    assert.ok(
      VISIBLE_PROVIDER_MODELS[id].includes(target.model),
      `${id} 默认模型 ${target.model} 必须在 VISIBLE_PROVIDER_MODELS 中`,
    )
  }
})

test('replacementModelValue migrates a delisted model within the same provider', () => {
  const all = new Set(DEFAULT_PROVIDER_IDS)
  const filtered = filterConfigOptionsByProviders([fullCatalogOption()], all)

  // 五家 Key 全配时，下架的 k2.7-code 必须迁到 Kimi 同厂新默认，而不是跨厂商跳到 DeepSeek。
  assert.equal(
    replacementModelValue(filtered, '["moonshotai-cn","kimi-k2.7-code"]', all),
    '["moonshotai-cn","kimi-k3.2-flash"]',
  )
  // 只配 Kimi 一家时同样留在 Kimi。
  assert.equal(
    replacementModelValue(filtered, '["moonshotai-cn","kimi-k2.7-code"]', new Set(['kimi'])),
    '["moonshotai-cn","kimi-k3.2-flash"]',
  )
  // MiniMax 旧默认 M3（已被白名单隐藏）迁到同厂默认 M3.1-Flash。
  assert.equal(
    replacementModelValue(filtered, '["minimax-cn","MiniMax-M3"]', all),
    '["minimax-cn","MiniMax-M3.1-Flash"]',
  )
  // 原厂商未配置 Key 时回退到第一个已配置厂商的默认（DeepSeek）。
  assert.equal(
    replacementModelValue(filtered, '["minimax-cn","MiniMax-M3"]', new Set(['deepseek', 'kimi'])),
    '["deepseek-official","deepseek-flash"]',
  )
  // 无记忆值或无法解析的厂商：按厂商顺序选默认。
  assert.equal(replacementModelValue(filtered, null, all), '["deepseek-official","deepseek-flash"]')
  assert.equal(
    replacementModelValue(filtered, '["fake","fake-model"]', all),
    '["deepseek-official","deepseek-flash"]',
  )
})
