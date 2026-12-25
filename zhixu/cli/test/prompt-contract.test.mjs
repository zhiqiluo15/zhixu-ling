// 智序提示词契约测试：固定前缀只保留身份、能力入口指针与硬边界；完整能力索引落静态文档；护栏保持最低保护。
// 运行：node --test zhixu/cli/test/prompt-contract.test.mjs
import { register } from 'tsx/esm/api'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

register({ tsconfig: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)) })
const {
  HARNESS_IDENTITY_TEXT,
  CAPABILITY_INDEX_PATH,
  renderCapabilityIndex,
  renderCatalogPointer,
} = await import('../../capabilities/src/index.ts')

describe('zhixu prompt contract', () => {
  it('harness identity declares 智序 and explains DSH compatibility names', () => {
    assert.match(HARNESS_IDENTITY_TEXT, /智序（zhixu-harness）/)
    assert.match(HARNESS_IDENTITY_TEXT, /DSH_\*/)
    assert.doesNotMatch(HARNESS_IDENTITY_TEXT, /DeepSeek Harness/)
  })

  it('prompt carries only a compact capability entry pointer with short pack hints; details stay on demand', () => {
    const pointer = renderCatalogPointer('smart')
    assert.match(pointer, /模式 smart/)
    assert.match(pointer, /use_capability/)
    assert.match(pointer, /web 网页抓取/)
    assert.match(pointer, /repo-survey 仓库规模统计（文件\/LOC\/测试\/提交）/) // 关键短语义保留，避免 DECISIONS #30 的发现性回归
    assert.doesNotMatch(pointer, /完整能力索引/)
    assert.doesNotMatch(pointer, /一次调用统计目录\/仓库规模/) // 长摘要不常驻
    assert.ok(!pointer.includes(CAPABILITY_INDEX_PATH), 'pointer no longer carries the absolute index path')
    assert.doesNotMatch(pointer, /DeepSeek Harness/)
    assert.doesNotMatch(pointer, /### web/) // 目录明细不在系统提示常驻
    assert.doesNotMatch(pointer, /触发：/) // 触发词/成本/权限类等详表只在索引文档
    assert.ok(pointer.length < 320, `capability pointer too long: ${pointer.length}`)

    const documentText = readFileSync(CAPABILITY_INDEX_PATH, 'utf8')
    assert.equal(documentText, `${renderCapabilityIndex()}\n`)
    assert.match(documentText, /### web（网页抓取）/)
    assert.match(documentText, /风险：high/)
    assert.match(documentText, /模式预设/)
  })

  it('capability pointer permission footer matches the live DSH_PERMISSION_MODE (no false auto-deny in danger-full-access)', () => {
    const previous = process.env.DSH_PERMISSION_MODE
    try {
      delete process.env.DSH_PERMISSION_MODE
      const normal = renderCatalogPointer('smart')
      assert.match(normal, /逐次请求审批/)
      assert.doesNotMatch(normal, /直接执行/)

      process.env.DSH_PERMISSION_MODE = 'danger-full-access'
      const danger = renderCatalogPointer('smart')
      assert.match(danger, /danger-full-access/)
      assert.match(danger, /高风险工具调用也直接执行/)
      assert.doesNotMatch(danger, /仍会请求审批/)
    } finally {
      if (previous === undefined) delete process.env.DSH_PERMISSION_MODE
      else process.env.DSH_PERMISSION_MODE = previous
    }
  })

  it('harness profile disables upstream DSH opener, drops tool guidance, and widens guard with all limits kept positive', () => {
    const patch = readFileSync(fileURLToPath(new URL('../../harness-acp/cordis.patch.yml', import.meta.url)), 'utf8')
    assert.match(patch, /- id: system-prompt[\s\S]*?includeHarnessIdentity: false/)
    assert.match(patch, /- id: zhixu-prompt-contract[\s\S]*?dropToolGuidance: true/)
    for (const key of ['maxStepsPerTurn', 'maxToolCallsPerTurn', 'maxRepeatedToolCalls', 'maxTurnDurationMs']) {
      const match = patch.match(new RegExp(`- id: zhixu-guard[\\s\\S]*?${key}: (\\d+)`))
      assert.ok(match, `missing guard limit ${key}`)
      assert.ok(Number(match[1]) > 0, `guard limit ${key} must stay positive to keep minimum protection`)
    }
    assert.match(patch, /- id: zhixu-guard[\s\S]*?maxStepsPerTurn: 80/)
  })
})
