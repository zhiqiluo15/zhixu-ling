import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseEnvFile, normalizeLiveModalities, compareModelCatalog, runModelProbe, resolveListingUrl } from '../probe-models.mjs'

test('listingUrl 解析：MiniMax Anthropic 推理端点映射到 OpenAI /v1/models，GLM 跟随覆盖 baseURL', () => {
  assert.equal(resolveListingUrl('minimax-cn', 'https://api.minimaxi.com/anthropic'), 'https://api.minimaxi.com/v1/models')
  assert.equal(resolveListingUrl('zai-coding-cn', 'https://open.bigmodel.cn/api/paas/v4'), 'https://open.bigmodel.cn/api/paas/v4/models')
})

test('模型探测 env 解析：支持引号与注释，不暴露 Key 到输出逻辑外', () => {
  const parsed = parseEnvFile('# comment\nDEEPSEEK_API_KEY = "abc-def"\nGLM_API_KEY=\'xyz\'\nBAD_LINE\n')
  assert.deepEqual(parsed, { DEEPSEEK_API_KEY: 'abc-def', GLM_API_KEY: 'xyz' })
})

test('模型探测模态解析：识别 text+image 与数组，未报告时返回 null（不猜）', () => {
  assert.deepEqual(normalizeLiveModalities({ input_modalities: 'text+image' }), ['image', 'text'])
  assert.deepEqual(normalizeLiveModalities({ input_modalities: ['text'] }), ['text'])
  assert.equal(normalizeLiveModalities({ id: 'x' }), null)
})

test('compareModelCatalog：只比较线上明确报告的字段，区分未入目录与字段差异', () => {
  const r = compareModelCatalog({
    routeKey: 'p',
    builtinIds: ['a', 'b'],
    effectiveModels: [{ id: 'a', input: ['text'], contextWindow: 1000 }, { id: 'b', input: ['text', 'image'], contextWindow: 2000 }],
    liveRows: [
      { id: 'a', input_modalities: 'text+image', context_window: 800 },
      { id: 'b' }, // 未报告模态/上下文：不应产生差异
      { id: 'c-new' },
    ],
  })
  assert.deepEqual(r.liveNotInBuiltin, ['c-new'])
  assert.deepEqual(r.liveNotInEffective, ['c-new'])
  assert.deepEqual(r.effectiveNotInLive, [])
  assert.deepEqual(r.modalityDiffs, [{ id: 'a', catalogInput: ['text'], liveInput: ['image', 'text'] }])
  assert.deepEqual(r.contextWindowDiffs, [{ id: 'a', catalogContextWindow: 1000, liveContextWindow: 800 }])
})

test('runModelProbe 注入式离线端到端：HTTP 报错回显 Key 时报告严格脱敏', async () => {
  const secret = 'SUPER_SECRET_TEST_KEY_123456789'
  const fetchImpl = async (url) => {
    if (String(url).includes('deepseek.com')) {
      return { ok: true, status: 200, async text() { return JSON.stringify({ data: [{ id: 'deepseek-flash', input_modalities: 'text+image', context_window: 1048576 }, { id: 'deepseek-v4-pro', input_modalities: 'text', context_window: 1048576 }] }) } }
    }
    // 错误响应正文故意回显 Key，验证脱敏防线
    return { ok: false, status: 401, async text() { return `unauthorized for key ${secret}` } }
  }
  const report = await runModelProbe({
    envMap: { DEEPSEEK_API_KEY: secret, MINIMAX_API_KEY: secret, GLM_API_KEY: secret, KIMI_API_KEY: secret, TENCENT_API_KEY: secret },
    fetchImpl,
  })
  const serialized = JSON.stringify(report)
  assert.ok(!serialized.includes(secret), '报告泄露了 API Key 明文')
  assert.equal(report.providers.find(p => p.provider === 'deepseek-official').ok, true)
  assert.equal(report.providers.filter(p => p.provider !== 'deepseek-official').every(p => p.ok === false), true)
  assert.ok(report.providers.some(p => p.provider === 'tencent-tokenhub'), '腾讯路由应进入探测清单')
  assert.equal(report.providers.find(p => p.provider === 'tencent-tokenhub').listingUrl, 'https://tokenhub.tencentmaas.com/v1/models')
  assert.ok(report.strictFailures.length >= 4)
})
