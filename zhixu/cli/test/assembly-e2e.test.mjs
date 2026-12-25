// 无密钥真 ACP 子进程装配门禁：拉起真实 zhixu --profile acp，把 llm-deepseek 指向本地
// mock Messages 服务器，跑通 system-prompt/assemble、pre-step/post-execute 与 _zhixu 扩展事件。
// 只用回环端口与一次性假 Key，不读 .env、不产生真实 API 费用。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { register } from 'tsx/esm/api'

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const BIN = join(ROOT, 'zhixu', 'cli', 'bin', 'zhixu.mjs')
register({ tsconfig: join(ROOT, 'tsconfig.json') })
const { startMockLlmServer } = await import('../../../packages/test-support/llm-mock-server/src/index.ts')

const MOCK_KEY = 'zhixu-keyless-mock-key'
const cleanupRoots = []
const cleanupServers = []

after(async () => {
  for (const server of cleanupServers.splice(0)) await server.close().catch(() => {})
  for (const dir of cleanupRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

function writeOverlay(workRoot, extraRows = []) {
  const rows = [
    {
      id: 'llm-deepseek',
      name: '@deepseek-ai/dsh-llm-deepseek-api-key',
      config: {
        baseURL: writeOverlay.baseURL,
        apiKeyEnv: 'DEEPSEEK_API_KEY',
        defaultContextWindow: 1000000,
        streamIdleTimeoutMs: 15000,
      },
    },
    ...extraRows,
  ]
  const file = join(workRoot, 'mock-overlay.yml')
  // YAML 1.2 兼容 JSON 文本，避免手写 YAML 缩进错误；不含任何 !!js。
  writeFileSync(file, JSON.stringify(rows), 'utf8')
  return file
}

async function launchAcp({ mockOptions, extraRows = [], timeoutMs = 45000 }) {
  const workRoot = mkdtempSync(join(tmpdir(), 'zhixu-acp-gate-'))
  cleanupRoots.push(workRoot)
  const workspace = join(workRoot, 'ws')
  mkdirSync(workspace, { recursive: true })
  const dshHome = join(workRoot, 'dsh-home')

  const server = await startMockLlmServer({ port: 0, apiKey: MOCK_KEY, repeatLast: true, ...mockOptions })
  cleanupServers.push(server)
  writeOverlay.baseURL = server.baseURL
  const overlay = writeOverlay(workRoot, extraRows)

  const env = {
    ...process.env,
    DEEPSEEK_API_KEY: MOCK_KEY,
    DSH_HOME: dshHome,
    DSH_PERMISSION_MODE: 'workspace-write',
  }
  for (const key of ['ZHIXU_USER_PROMPT_FILE', 'ZHIXU_ORG_POLICY_FILE', 'ZHIXU_HOST_PROMPT_FILE']) delete env[key]

  const child = spawn(process.execPath, [BIN, '--profile', 'acp', '--patch', overlay], {
    cwd: workspace,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-12000) })

  let nextId = 1
  const pending = new Map()
  const extEvents = []
  let text = ''

  child.stdout.setEncoding('utf8')
  let lineBuf = ''
  child.stdout.on('data', chunk => {
    lineBuf += chunk
    let idx
    while ((idx = lineBuf.indexOf('\n')) >= 0) {
      const line = lineBuf.slice(0, idx).replace(/\r$/, '')
      lineBuf = lineBuf.slice(idx + 1)
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      if (msg.method === '_zhixu/session_event') {
        extEvents.push(msg.params)
        continue
      }
      if (msg.method === 'session/update') {
        const update = msg.params?.update
        if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          text += update.content.text
        }
        continue
      }
      if (msg.method === 'session/request_permission') {
        const allow = msg.params.options.find(o => o.kind === 'allow_once') ?? msg.params.options[0]
        send({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'selected', optionId: allow.optionId } } })
        continue
      }
      if (msg.id !== undefined) {
        const entry = pending.get(msg.id)
        if (!entry) continue
        pending.delete(msg.id)
        clearTimeout(entry.timer)
        if (msg.error) entry.reject(new Error(`${msg.error.code}: ${msg.error.message}\nACP stderr tail:\n${stderr.slice(-4000)}`))
        else entry.resolve(msg.result)
      }
    }
  })

  const closed = new Promise(resolve => child.once('exit', resolve))

  function send(obj) {
    child.stdin.write(JSON.stringify(obj) + '\n')
  }

  function request(method, params, requestTimeout = timeoutMs) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`timeout waiting for ${method}\nstderr:\n${stderr.slice(-2000)}`))
      }, requestTimeout)
      pending.set(id, { resolve, reject, timer })
      send({ jsonrpc: '2.0', id, method, params })
    })
  }

  async function close() {
    for (const entry of pending.values()) clearTimeout(entry.timer)
    pending.clear()
    try { child.stdin.end() } catch {}
    const exited = await Promise.race([
      closed.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 1500)),
    ])
    if (!exited && child.exitCode === null) {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      } else {
        child.kill('SIGKILL')
      }
      await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 5000))])
    }
    await server.close().catch(() => {})
  }

  return { child, server, workspace, extEvents, request, close, getText: () => text, getStderr: () => stderr }
}

/**
 * 固定提示总预算红线（用户 2026-12-26 定）：系统提示 + 核心工具 schema + 宿主/动态上下文 <= 10k tokens。
 * 这里用保守估算（CJK 按 1 token/字、其余按 1 token/4 字符）守住 harness 侧，并为智灵宿主槽/自判/位置/运行时上下文预留 2500。
 * 真实 tokenizer 以真机会话 usage 为准；任何提示或常驻工具变更后仍需真机复测，不得突破 10k。
 */
const FIXED_PROMPT_REDLINE_TOKENS = 10000
const HOST_DYNAMIC_RESERVE_TOKENS = 2500
function conservativePromptTokens(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  let cjk = 0
  let other = 0
  for (const ch of text) {
    if (/[\u2e80-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/.test(ch)) cjk += 1
    else other += 1
  }
  return cjk + Math.ceil(other / 4)
}

async function initAndNewSession(h) {
  const init = await h.request('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'zhixu-keyless-gate', version: '1.0.0' },
    clientCapabilities: {},
  })
  assert.equal(init._meta?.zhixu?.protocol, 1)
  const session = await h.request('session/new', { cwd: h.workspace, mcpServers: [] })
  assert.ok(typeof session.sessionId === 'string' && session.sessionId.length > 0)
  return session.sessionId
}

test('真 ACP 无密钥：smart 一轮装配、无 DSH 身份残留、收到 usage 扩展事件', { timeout: 60000 }, async () => {
  const h = await launchAcp({ mockOptions: { sequence: ['success'], successText: 'zhixu-gate-pong' } })
  try {
    const sessionId = await initAndNewSession(h)
    const result = await h.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Reply with pong.' }] })
    assert.equal(result.stopReason, 'end_turn')
    assert.match(h.getText(), /zhixu-gate-pong/)
    assert.equal(h.server.requests.length, 1)
    const body = h.server.requests[0].body
    const systemText = JSON.stringify(body.system ?? '')
    assert.match(systemText, /zhixu|智序/i)
    assert.doesNotMatch(systemText, /powered by DeepSeek Harness/i)
    assert.match(systemText, /提示词与信任边界/)
    assert.match(systemText, /use_capability/)
    assert.match(systemText, /repo-survey 仓库规模统计/)
    assert.doesNotMatch(systemText, /完整能力索引|### web/)
    assert.doesNotMatch(systemText, /Use the read tool/)
    assert.doesNotMatch(systemText, /Track every background job id/)
    assert.doesNotMatch(systemText, /## 智序能力目录（按需加载）/)
    const toolNames = (body.tools ?? []).map(t => t.name)
    assert.ok(toolNames.includes('use_capability'), `缺少 use_capability，实得：${toolNames.join(',')}`)
    assert.ok(!toolNames.includes('web_fetch'), 'smart 档不应常驻 web_fetch schema')
    const fixedHarnessTokens = conservativePromptTokens(body.system) + conservativePromptTokens(body.tools)
    assert.ok(
      fixedHarnessTokens + HOST_DYNAMIC_RESERVE_TOKENS <= FIXED_PROMPT_REDLINE_TOKENS,
      `固定提示超 10k 红线（保守估算 harness ${fixedHarnessTokens} + 宿主/动态预留 ${HOST_DYNAMIC_RESERVE_TOKENS} > ${FIXED_PROMPT_REDLINE_TOKENS}）`,
    )
    const usageEvents = h.extEvents.filter(e => e.event?.type === 'usage')
    assert.ok(usageEvents.length >= 1, `未收到 _zhixu usage 事件：${JSON.stringify(h.extEvents).slice(0, 400)}`)
  } finally {
    await h.close()
  }
})

test('真 ACP 无密钥：只读 glob 工具调用后二轮重装配通过', { timeout: 60000 }, async () => {
  const h = await launchAcp({
    mockOptions: {
      sequence: ['tool_call_success', 'success'],
      toolName: 'glob',
      toolArguments: JSON.stringify({ pattern: '*.txt' }),
      successText: 'zhixu-gate-tool-done',
    },
  })
  try {
    writeFileSync(join(h.workspace, 'note.txt'), 'hello', 'utf8')
    const sessionId = await initAndNewSession(h)
    const result = await h.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Find txt files.' }] })
    assert.equal(result.stopReason, 'end_turn')
    assert.match(h.getText(), /zhixu-gate-tool-done/)
    assert.ok(h.server.requests.length >= 2, `工具调用后应有第二次模型请求，实得 ${h.server.requests.length}`)
    const secondBody = JSON.stringify(h.server.requests[1].body)
    assert.ok(secondBody.includes('tool_result'), '第二轮请求应携带工具结果')
  } finally {
    await h.close()
  }
})

test('关键护栏插件启动失败时 zhixu 进程非零退出，不降级裸跑', { timeout: 60000 }, async () => {
  const h = await launchAcp({
    mockOptions: { sequence: ['success'] },
    extraRows: [{
      id: 'zhixu-prompt-contract',
      name: '@zhixu/prompt-contract',
      config: { orgPolicyFile: join(tmpdir(), `zhixu-definitely-missing-${process.pid}-${Date.now()}.json`) },
    }],
  })
  try {
    const code = await Promise.race([
      new Promise(resolve => h.child.once('exit', resolve)),
      new Promise(resolve => setTimeout(() => resolve('still-running'), 20000)),
    ])
    assert.notEqual(code, 'still-running', `护栏插件加载失败但进程仍在运行（裸奔）\nstderr:\n${h.getStderr()}`)
    assert.notEqual(code, 0, `护栏插件加载失败但退出码为 0\nstderr:\n${h.getStderr()}`)
    assert.match(h.getStderr(), /zhixu-prompt-contract/)
  } finally {
    await h.close()
  }
})

test('真 ACP 无密钥：装配预算超限时 fail-closed，模型请求数为 0', { timeout: 60000 }, async () => {
  const h = await launchAcp({
    mockOptions: { sequence: ['success'], successText: 'zhixu-should-never-reach-model' },
    extraRows: [{
      id: 'zhixu-prompt-contract',
      name: '@zhixu/prompt-contract',
      config: { assemblyTokenBudget: 120 },
    }],
  })
  try {
    const sessionId = await initAndNewSession(h)
    let failed = false
    try {
      await h.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Say hi.' }] }, 25000)
    } catch {
      failed = true
    }
    const summary = h.server.requests.map(r => JSON.stringify({ path: r.path, maxTokens: r.body?.max_tokens, messages: r.body?.messages?.map(m => ({ role: m.role, len: JSON.stringify(m.content).length })) }))
    assert.equal(h.server.requests.length, 0, `装配失败但模型收到了 ${h.server.requests.length} 次请求 (failed=${failed}, text=${h.getText()}): ${summary.join(' | ')}\nstderr:\n${h.getStderr()}`)
    assert.ok(failed || !h.getText().includes('zhixu-should-never-reach-model'), '装配失败不应产出 mock 模型回复')
  } finally {
    await h.close()
  }
})
