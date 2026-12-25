import { test } from 'node:test'
import assert from 'node:assert/strict'
import { satisfiesNodeEngine, collectVitestSpecs, ROOT } from '../check-zhixu.mjs'
import { loadManifest } from '../check-upstream-patches.mjs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

test('Node engines 判断精确匹配 ^24.22.3 || >=26.13.1', () => {
  assert.equal(satisfiesNodeEngine('24.22.3'), true)
  assert.equal(satisfiesNodeEngine('v24.23.0'), true)
  assert.equal(satisfiesNodeEngine('24.22.2'), false)
  assert.equal(satisfiesNodeEngine('24.15.0'), false)
  assert.equal(satisfiesNodeEngine('25.5.0'), false)
  assert.equal(satisfiesNodeEngine('26.13.1'), true)
  assert.equal(satisfiesNodeEngine('26.12.9'), false)
  assert.equal(satisfiesNodeEngine('27.0.0'), true)
})

test('门禁 Vitest 清单由补丁 manifest 汇总且全部目标真实存在', () => {
  const specs = collectVitestSpecs(loadManifest(ROOT))
  assert.ok(specs.length >= 10)
  for (const spec of specs) {
    assert.ok(existsSync(join(ROOT, spec)), `缺失测试路径：${spec}`)
  }
})
