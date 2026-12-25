import assert from 'node:assert/strict'
import test from 'node:test'
import type { ConfigOption } from '../src/protocol.ts'
import {
  canonicalModelId,
  chooseModelValue,
  DEFAULT_PROVIDER_MODELS,
  filterConfigOptionsByProviders,
  normalizeConfigOptions,
  preferredModelValue,
  providerForModelValue,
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
        options: [{ value: '["moonshotai-cn","kimi-k2.7-code"]', name: 'Kimi K2.7 Code' }],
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
  assert.equal(preferredModelValue([option], 'minimax'), '["minimax-cn","MiniMax-M3"]')
  // GLM 目录只有 glm-5.4 时回退到该厂商第一个可用模型。
  assert.equal(preferredModelValue([option], 'glm'), '["zai-coding-cn","glm-5.4"]')
  assert.equal(preferredModelValue([option], 'kimi'), '["moonshotai-cn","kimi-k2.7-code"]')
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
  assert.equal(chooseModelValue(onlyMinimax, new Set(['minimax'])), '["minimax-cn","MiniMax-M3"]')

  // 多厂商都有 Key 时按固定厂商顺序选第一个厂商的默认模型。
  const all = filterConfigOptionsByProviders([option], new Set(['glm', 'minimax']))
  assert.equal(chooseModelValue(all, new Set(['glm', 'minimax'])), '["minimax-cn","MiniMax-M3"]')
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
