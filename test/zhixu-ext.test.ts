import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadConfig } from '../src/config.ts'
import { loadFeatures } from '../src/features.ts'
import { ensureHostPrompt, existingPromptFile, HOST_PROMPT_FILE, ORG_POLICY_FILE, renderHostPromptDocument, USER_PROMPT_FILE } from '../src/host-prompt.ts'
import { normalizeZhixuSessionEvent, supportsZhixuExt } from '../src/zhixu-ext.ts'

// 共享测试：不依赖任何可选特性（依赖 location / self-judge 的槽位合同用例在 test/features/host-prompt.test.ts）。
test('supportsZhixuExt reads _meta.zhixu protocol 1 only', () => {
  assert.equal(supportsZhixuExt({ _meta: { zhixu: { protocol: 1, features: ['telemetry.usage'] } } }), true)
  assert.equal(supportsZhixuExt({ _meta: { zhixu: { protocol: 2 } } }), false)
  assert.equal(supportsZhixuExt({ agentInfo: { name: 'deepseek-harness-acp' } }), false)
  assert.equal(supportsZhixuExt(null), false)
})

test('normalizeZhixuSessionEvent maps explicit usage events to gateway telemetry', () => {
  const event = normalizeZhixuSessionEvent({
    sessionId: 'up-1',
    event: {
      type: 'usage',
      turn: 2,
      step: 1,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 900,
      cacheWriteTokens: 5,
      cacheWrite5mTokens: 3,
      cacheWrite1hTokens: 2,
      reasoningTokens: 4,
      stepDurationMs: 1234,
      tokensPerSecond: 45.6,
    },
  })
  assert.deepEqual(event, {
    type: 'telemetry',
    turn: 2,
    step: 1,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 900,
    cacheWriteTokens: 5,
    cacheWrite5mTokens: 3,
    cacheWrite1hTokens: 2,
    reasoningTokens: 4,
    stepDurationMs: 1234,
    tokensPerSecond: 45.6,
    contextInputTokens: 1005,
    cacheHitRate: 900 / 1005,
  })
  assert.equal(normalizeZhixuSessionEvent({
    event: { type: 'usage', inputTokens: 1, outputTokens: 1, cacheWrite5mTokens: 0, reasoningTokens: -1 },
  })?.type, 'telemetry')
  assert.equal(normalizeZhixuSessionEvent({ event: { type: 'usage', inputTokens: 0, outputTokens: 0 } }), null)
  assert.equal(normalizeZhixuSessionEvent({ event: { type: 'usage', inputTokens: 'x' } }), null)
  assert.equal(normalizeZhixuSessionEvent({ event: 'bad' }), null)
  assert.equal(normalizeZhixuSessionEvent(null), null)
})

test('normalizeZhixuSessionEvent maps compaction, compaction error and ignores permission_state', () => {
  const compacted = normalizeZhixuSessionEvent({
    sessionId: 'up-1',
    event: { type: 'compaction', shadowedTokenCount: 1500, provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  assert.ok(compacted && compacted.type === 'note')
  assert.equal(compacted.kind, 'context_compacted')
  assert.ok(compacted.text.includes('1.5k'))
  assert.deepEqual(compacted.data, { shadowedTokenCount: 1500, provider: 'deepseek-official', model: 'deepseek-flash' })

  const failed = normalizeZhixuSessionEvent({
    sessionId: 'up-1',
    event: { type: 'compaction_error', message: 'context overflow' },
  })
  assert.ok(failed && failed.type === 'note')
  assert.equal(failed.kind, 'context_compaction_failed')
  assert.ok(failed.text.includes('context overflow'))

  assert.equal(normalizeZhixuSessionEvent({ event: { type: 'compaction_error', message: '   ' } }), null)
  assert.equal(normalizeZhixuSessionEvent({ event: { type: 'permission_state', preset: 'workspace-write' } }), null)
  assert.equal(normalizeZhixuSessionEvent({ event: { type: 'future_event' } }), null)
})

test('normalizeZhixuSessionEvent surfaces a guard-blocked turn as a note', () => {
  const blocked = normalizeZhixuSessionEvent({ sessionId: 'up-1', event: { type: 'guard_blocked', turn: 3 } })
  assert.ok(blocked && blocked.type === 'note')
  assert.equal(blocked.kind, 'guard_blocked')
  assert.ok(blocked.text.includes('护栏'))
  assert.ok(blocked.text.includes('最终回复'))
})

test('host prompt document with no features carries the stable identity and knowledge slots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-host-doc-'))
  try {
    const doc = renderHostPromptDocument('1.1.0-dev.1', loadConfig({ dataDir: dir }, join(dir, 'config.json'), []), [])
  assert.equal(doc.schemaVersion, 1)
  assert.equal(doc.owner, 'zhixu-ling')
  assert.deepEqual(doc.slots.map(slot => `${slot.key}:${slot.cacheClass}`), ['host.persona.identity:stable', 'host.context.knowledge:stable'])
  assert.equal(doc.slots[0].trust, 'product-instruction')
  assert.match(doc.slots[0].value, /你是「智序之灵」/)
  assert.match(doc.slots[0].value, /运行底座（智序）/)
  assert.ok(doc.slots[0].provenance)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('knowledge guidance is fixed: trusted cards with explicit conflict and old-snapshot boundaries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-host-trust-'))
  try {
    const config = loadConfig({ dataDir: dir }, join(dir, 'config.json'), [])
    const doc = renderHostPromptDocument('1.1.0-dev.1', config, [])
    assert.deepEqual(doc.slots.map(slot => slot.key), ['host.persona.identity', 'host.context.knowledge'])
    const value = doc.slots[1].value
    assert.match(value, /信任但不盲从/)
    assert.match(value, /知识库索引\.md/)
    assert.match(value, /可先据此行动/)
    assert.match(value, /易变事实与源码\/文档\/实测\/用户指令冲突时以证据为准并指出/)
    assert.match(value, /对话沉淀\/ 仅作旧快照、不作行动依据/)
    const normalized = value.replace(join(dir, 'vault'), '<vault>')
    assert.ok(normalized.length <= 230, `knowledge block grew to ${normalized.length} chars (ceiling 230)`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ensureHostPrompt writes host-prompt.json only when changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-host-prompt-'))
  try {
    const features = await loadFeatures()
    const config = loadConfig({ dataDir: dir }, join(dir, 'config.json'), features)
    const file = ensureHostPrompt(config, features, '1.1.0-dev.1')
    assert.equal(file, join(dir, HOST_PROMPT_FILE))
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(parsed.schemaVersion, 1)
    assert.equal(parsed.owner, 'zhixu-ling')
    assert.ok(Array.isArray(parsed.slots))
    assert.ok(parsed.slots.some((slot: { key: string; cacheClass: string }) =>
      slot.key === 'host.persona.identity' && slot.cacheClass === 'stable'))
    const before = readFileSync(file, 'utf8')
    ensureHostPrompt(config, features, '1.1.0-dev.1')
    assert.equal(readFileSync(file, 'utf8'), before)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('loadConfig resolves optional userPromptFile/orgPolicyFile and rejects empty paths', async () => {
  // 智序集成已并入核心：这两个键是核心配置（不再是特性键）。
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-config-prompt-files-'))
  try {
    const configPath = join(dir, 'config.json')
    writeFileSync(configPath, JSON.stringify({
      rawLog: 'off',
      permissionMode: 'workspace-write',
      userPromptFile: 'data/user-prompt.json',
      orgPolicyFile: join(dir, 'org-policy.json'),
    }))
    const config = loadConfig({}, configPath, [])
    assert.equal(config.userPromptFile, join(dir, 'data', 'user-prompt.json'))
    assert.equal(config.orgPolicyFile, join(dir, 'org-policy.json'))
    const plain = join(dir, 'plain.json')
    writeFileSync(plain, JSON.stringify({ rawLog: 'off', permissionMode: 'workspace-write' }))
    const loadedPlain = loadConfig({}, plain, [])
    assert.equal(loadedPlain.userPromptFile, undefined)
    assert.equal(loadedPlain.orgPolicyFile, undefined)
    for (const key of ['userPromptFile', 'orgPolicyFile'] as const) {
      const bad = join(dir, `${key}-bad.json`)
      writeFileSync(bad, JSON.stringify({ [key]: '   ' }))
      assert.throws(() => loadConfig({}, bad, []), new RegExp(`invalid config ${key}`))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('existingPromptFile auto-detects data/user-prompt.json and data/org-policy.json regular files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-prompt-files-auto-'))
  try {
    assert.equal(existingPromptFile(dir, USER_PROMPT_FILE), null)
    assert.equal(existingPromptFile(dir, ORG_POLICY_FILE), null)
    const userFile = join(dir, USER_PROMPT_FILE)
    writeFileSync(userFile, '{"schemaVersion":1,"owner":"user","overrides":[]}\n')
    assert.equal(existingPromptFile(dir, USER_PROMPT_FILE), userFile)
    mkdirSync(join(dir, ORG_POLICY_FILE))
    assert.equal(existingPromptFile(dir, ORG_POLICY_FILE), null, 'a directory is not a prompt file')
    rmSync(join(dir, ORG_POLICY_FILE), { recursive: true, force: true })
    writeFileSync(join(dir, ORG_POLICY_FILE), '{"schemaVersion":1,"owner":"org","slots":[]}\n')
    assert.equal(existingPromptFile(dir, ORG_POLICY_FILE), join(dir, ORG_POLICY_FILE))
    assert.equal(existsSync(join(dir, 'missing.json')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
