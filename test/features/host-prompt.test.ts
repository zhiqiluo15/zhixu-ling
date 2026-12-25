import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadConfig } from '../../src/config.ts'
import { loadFeatures } from '../../src/features.ts'
import { saveSavedLocation } from '../../src/features/location/location-store.ts'
import { SELF_JUDGE_PROMPT_FILE } from '../../src/features/self-judge/prompt.ts'
import { renderHostPromptDocument } from '../../src/host-prompt.ts'

// 依赖可选特性（location / self-judge）的宿主槽位合同用例：按特性分组放在 test/features/。

function fakeZhixuBin(dir: string): string {
  const zhixuPkg = join(dir, 'zhixu-pkg')
  mkdirSync(join(zhixuPkg, 'bin'), { recursive: true })
  writeFileSync(join(zhixuPkg, 'package.json'), JSON.stringify({ name: '@zhixu/harness' }))
  const bin = join(zhixuPkg, 'bin', 'zhixu.mjs')
  writeFileSync(bin, 'process.exit(0)\n')
  return bin
}

test('host prompt document keeps stable identity/self-judge and volatile location under the contract schema', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-host-doc-'))
  try {
    const features = await loadFeatures()
    const plain = loadConfig({ dataDir: dir }, join(dir, 'config.json'), features)
    const doc = renderHostPromptDocument('1.1.0-dev.1', plain, features)
    assert.equal(doc.schemaVersion, 1)
    assert.equal(doc.owner, 'zhixu-ling')
    assert.deepEqual(doc.slots.map(slot => slot.key), ['host.persona.identity', 'host.context.knowledge'])
    assert.equal(doc.slots[0].trust, 'product-instruction')
    assert.equal(doc.slots[0].cacheClass, 'stable')
    assert.match(doc.slots[0].value, /你是「智序之灵」/)
    assert.ok(doc.slots[0].provenance)
    assert.equal(doc.slots[1].trust, 'application-state')
    assert.equal(doc.slots[1].cacheClass, 'stable')
    assert.ok(doc.slots[1].value.includes(join(dir, 'vault')))
    assert.match(doc.slots[1].value, /对话沉淀/)
    assert.match(doc.slots[1].value, /可能过时/)
    assert.match(doc.slots[1].value, /收件箱/)
    assert.match(doc.slots[1].value, /可新增\/更新 项目\/、偏好与约定\/、坑与教训\/ 卡片/)
    assert.match(doc.slots[1].value, /写前核对源码\/文档/)
    assert.match(doc.slots[1].value, /重大改写先问用户/)
    assert.match(doc.slots[1].value, /不改不删 对话沉淀\//)
    assert.doesNotMatch(doc.slots[1].value, /可自由读写/)
    assert.match(doc.slots[1].value, /信任但不盲从/)
    assert.match(doc.slots[1].value, /易变事实与源码\/文档\/实测\/用户指令冲突时以证据为准并指出/)
    assert.match(doc.slots[1].value, /对话沉淀\/ 仅作旧快照、不作行动依据/)

    saveSavedLocation(dir, { name: '北京市', address: '', lng: 116.4, lat: 39.9, source: 'manual' })
    writeFileSync(join(dir, SELF_JUDGE_PROMPT_FILE), '内部判定提示\n')
    const full = loadConfig(
      { dataDir: dir, locationContext: true, selfJudge: true },
      join(dir, 'config.json'),
      features,
    )
    const withAll = renderHostPromptDocument('1.1.0-dev.1', full, features)
    assert.deepEqual(withAll.slots.map(slot => `${slot.key}:${slot.cacheClass}`), [
      'host.persona.identity:stable',
      'host.context.knowledge:stable',
      'host.persona.self-judge:stable',
      'host.context.location:volatile',
    ])
    const location = withAll.slots.find(slot => slot.key === 'host.context.location')
    assert.equal(location?.trust, 'application-state')
    assert.match(location?.value ?? '', /位置上下文/)
    assert.match(location?.value ?? '', /北京市/)
    assert.doesNotMatch(withAll.slots[0].value, /位置上下文/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('built-in prompt text stays within the length ceiling (growth guard)', async () => {
  // 2026-12-22 用户明确：控制内置提示词篇幅是对智灵的终极追求。
  // dev.26 按"无必要不加、系统提示只留边界与指针"原则做提示词瘦身：身份卡 260→160、知识库 320→230、
  // 位置 170→145、合计 720→520（上限只降不升；再扩充必须先说明收益并替换旧文本）。
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-prompt-ceiling-'))
  try {
    const features = await loadFeatures()
    const zhixuBin = fakeZhixuBin(dir)
    saveSavedLocation(dir, {
      name: '北京市',
      address: '北京市朝阳区示例街道示例路示例大厦',
      lng: 116.4,
      lat: 39.9,
      source: 'system',
      accuracy: 120,
    })
    const config = loadConfig(
      { dataDir: dir, dsh: { bin: zhixuBin, version: '0.1.0-dev.1' }, locationContext: true },
      join(dir, 'config.json'),
      features,
    )
    const doc = renderHostPromptDocument('1.1.0-dev.1', config, features)
    const identity = doc.slots.find(slot => slot.key === 'host.persona.identity')?.value ?? ''
    const knowledge = doc.slots.find(slot => slot.key === 'host.context.knowledge')?.value ?? ''
    const location = doc.slots.find(slot => slot.key === 'host.context.location')?.value ?? ''
    // 知识库块含宿主动态 vault 路径；按固定占位计量，避免 CI/不同机器的临时目录长度影响篇幅守卫。
    const knowledgeText = knowledge.replace(join(dir, 'vault'), '<vault>')
    assert.match(identity, /运行底座（智序）/)
    assert.ok(identity.length <= 160, `built-in identity grew to ${identity.length} chars (ceiling 160)`)
    assert.ok(knowledgeText.length <= 230, `knowledge context grew to ${knowledgeText.length} chars (ceiling 230)`)
    assert.ok(location.length <= 145, `location context grew to ${location.length} chars (ceiling 145)`)
    assert.ok(
      identity.length + knowledgeText.length + location.length <= 520,
      `built-in prompt grew to ${identity.length + knowledgeText.length + location.length} chars (ceiling 520)`,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
