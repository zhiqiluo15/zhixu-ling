import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadConfig } from '../../src/config.ts'
import { loadFeatures } from '../../src/features.ts'
import {
  DEFAULT_SELF_JUDGE_PROMPT,
  hasCustomSelfJudgePrompt,
  loadSelfJudgePrompt,
  SELF_JUDGE_PROMPT_FILE,
} from '../../src/features/self-judge/prompt.ts'
import { ensureHostPrompt } from '../../src/host-prompt.ts'
import { startGateway, TestClient } from '../helpers.ts'

function tempDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `zhixu-${label}-`))
}

async function createSession(client: TestClient, workspace: string): Promise<string> {
  const result = await client.request('session.create', { workspace })
  assert.equal(result.ok, true, `session.create failed: ${JSON.stringify(result.error)}`)
  return result.data.session.id
}

test('selfJudge prompt loads built-in by default and a data/self-judge.md override when present', () => {
  const dir = tempDir('self-judge-prompt')
  try {
    assert.equal(hasCustomSelfJudgePrompt(dir), false)
    assert.equal(loadSelfJudgePrompt(dir), DEFAULT_SELF_JUDGE_PROMPT)
    assert.ok(DEFAULT_SELF_JUDGE_PROMPT.includes('[内部判定：是否需要放宽]'))
    assert.ok(DEFAULT_SELF_JUDGE_PROMPT.includes('不要在回复里提及'))
    assert.ok(DEFAULT_SELF_JUDGE_PROMPT.includes('检索公开的同类案例'))

    writeFileSync(join(dir, SELF_JUDGE_PROMPT_FILE), '  自定义判定：先看用途再决定。  \n')
    assert.equal(hasCustomSelfJudgePrompt(dir), true)
    assert.equal(loadSelfJudgePrompt(dir), '自定义判定：先看用途再决定。')

    // 空文件不算有效覆盖，回退内置文本；超长内容截断到 8000 字。
    writeFileSync(join(dir, SELF_JUDGE_PROMPT_FILE), '   \n')
    assert.equal(hasCustomSelfJudgePrompt(dir), false)
    assert.equal(loadSelfJudgePrompt(dir), DEFAULT_SELF_JUDGE_PROMPT)
    writeFileSync(join(dir, SELF_JUDGE_PROMPT_FILE), 'A'.repeat(9000))
    assert.equal(loadSelfJudgePrompt(dir).length, 8000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('host prompt document injects the judge prompt only when the switch is enabled', async () => {
  const dir = tempDir('self-judge-overlay')
  try {
    const features = await loadFeatures()
    const load = (selfJudge: boolean) =>
      loadConfig({ dataDir: dir, selfJudge }, join(dir, 'config.json'), features)
    const hostPrompt = (selfJudge: boolean): string => readFileSync(ensureHostPrompt(load(selfJudge), features, '1.1.0'), 'utf8')

    const offDoc = hostPrompt(false)
    assert.ok(!offDoc.includes('[内部判定'))
    assert.ok(!offDoc.includes('是否需要放宽'))

    const on = hostPrompt(true)
    assert.ok(on.includes('host.persona.self-judge'))
    assert.ok(on.includes('[内部判定：是否需要放宽]'))
    assert.ok(on.includes('判断可以放宽：直接给出用户要的完整答案'))
    assert.ok(on.includes('判断不应放宽'))

    // data/self-judge.md 覆盖内置提示词。
    writeFileSync(join(dir, SELF_JUDGE_PROMPT_FILE), '用户自定义判定提示。\n')
    assert.ok(hostPrompt(true).includes('用户自定义判定提示。'))
    assert.ok(!hostPrompt(false).includes('用户自定义判定提示。'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('loadConfig defaults selfJudge to off and rejects a non-boolean value', async () => {
  const features = await loadFeatures()
  const dir = tempDir('self-judge-config')
  try {
    const defaultPath = join(dir, 'default.json')
    writeFileSync(defaultPath, JSON.stringify({ rawLog: 'off', permissionMode: 'read-only' }))
    assert.equal(loadConfig({}, defaultPath, features).featureValues.selfJudge, false)
    const onPath = join(dir, 'on.json')
    writeFileSync(onPath, JSON.stringify({ selfJudge: true, rawLog: 'off', permissionMode: 'read-only' }))
    assert.equal(loadConfig({}, onPath, features).featureValues.selfJudge, true)
    const badPath = join(dir, 'bad.json')
    writeFileSync(badPath, JSON.stringify({ selfJudge: 'yes' }))
    assert.throws(() => loadConfig({}, badPath, features), /invalid selfJudge/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('selfJudge switch is off by default and injects the judge prompt into the host prompt document only when enabled', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const initial = await client.request('judge.get')
    assert.equal(initial.ok, true)
    assert.equal(initial.data.enabled, false)
    assert.equal(initial.data.customPrompt, false)

    const sessionId = await createSession(client, env.workspace)
    // 判定提示经宿主槽位合同 data/host-prompt.json 的 host.persona.self-judge 槽交给智序。
    const patchFile = join(env.dataDir, 'host-prompt.json')
    assert.ok(!readFileSync(patchFile, 'utf8').includes('[内部判定'))

    const bad = await client.request('judge.set', { enabled: 'yes' })
    assert.equal(bad.ok, false)
    assert.equal(bad.error?.code, 'bad_message')

    // 运行中的会话拒绝切换，避免半应用状态。
    const base = client.lastSeq(sessionId)
    const pending = client.request('session.prompt', { sessionId, text: 'SLOW please' })
    await client.waitForEvent(sessionId, base, e => e.type === 'turn_start')
    const busy = await client.request('judge.set', { enabled: true })
    assert.equal(busy.ok, false)
    assert.equal(busy.error?.code, 'session_busy')
    await client.request('session.cancel', { sessionId })
    await pending

    const on = await client.request('judge.set', { enabled: true })
    assert.equal(on.ok, true)
    assert.equal(on.data.enabled, true)
    assert.equal(JSON.parse(readFileSync(env.gateway.config.configPath, 'utf8')).selfJudge, true)
    await createSession(client, env.workspace)
    const enabledPatch = readFileSync(patchFile, 'utf8')
    assert.ok(enabledPatch.includes('[内部判定：是否需要放宽]'))
    assert.ok(enabledPatch.includes('不要在回复里提及'))

    // data/self-judge.md 覆盖内置提示词；再次开启回收空闲上游后生效。
    writeFileSync(join(env.dataDir, 'self-judge.md'), '用户自定义判定提示：先看用途再决定。\n')
    const again = await client.request('judge.set', { enabled: true })
    assert.equal(again.ok, true)
    await createSession(client, env.workspace)
    const customPatch = readFileSync(patchFile, 'utf8')
    assert.ok(customPatch.includes('用户自定义判定提示：先看用途再决定。'))
    assert.ok(!customPatch.includes('[内部判定：是否需要放宽]'))
    const status = await client.request('judge.get')
    assert.equal(status.data.enabled, true)
    assert.equal(status.data.customPrompt, true)

    const off = await client.request('judge.set', { enabled: false })
    assert.equal(off.ok, true)
    assert.equal(off.data.enabled, false)
    assert.equal(JSON.parse(readFileSync(env.gateway.config.configPath, 'utf8')).selfJudge, false)
  } finally {
    client.close()
    await env.cleanup()
  }
})
