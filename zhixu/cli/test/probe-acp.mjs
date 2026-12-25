#!/usr/bin/env node
// 智序 M1 真实 ACP 冒烟：initialize -> session/new -> 对话 -> 工具调用（可选审批）-> close。
// 真实 Key 只在运行时从环境变量 DEEPSEEK_API_KEY 读取，不落盘、不打印。
// 用法：node zhixu/cli/test/probe-acp.mjs [--bin <path>] [--model <id>] [--approval]
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))
let bin = join(ROOT, 'zhixu', 'cli', 'bin', 'zhixu.mjs')
let model
let testApproval = false
let testCapabilities = false
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--bin') bin = argv[++i]
  else if (argv[i] === '--model') model = argv[++i]
  else if (argv[i] === '--approval') testApproval = true
  else if (argv[i] === '--capabilities') testCapabilities = true
}

if (!process.env.DEEPSEEK_API_KEY?.trim()) {
  console.error('[probe] DEEPSEEK_API_KEY is not set in the environment')
  process.exit(2)
}

const workRoot = mkdtempSync(join(tmpdir(), 'zhixu-probe-'))
const workspace = join(workRoot, 'ws')
const outside = join(workRoot, 'outside')
mkdirSync(workspace, { recursive: true })
mkdirSync(outside, { recursive: true })
const dshHome = join(workRoot, 'dsh-home')

const child = spawn(process.execPath, [bin, '--profile', 'acp'], {
  cwd: workspace,
  env: { ...process.env, DSH_HOME: dshHome, DSH_PERMISSION_MODE: 'workspace-write' },
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
})
let stderr = ''
child.stderr.setEncoding('utf8')
child.stderr.on('data', chunk => {
  stderr = (stderr + chunk).slice(-8000)
})

let nextId = 1
const pending = new Map()
const updates = []
const extEvents = []
let approvalRequests = 0
const buffer = { text: '' }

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
      updates.push(msg.params)
      const update = msg.params.update
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        buffer.text += update.content.text
      }
      continue
    }
    if (msg.method === 'session/request_permission') {
      approvalRequests += 1
      const allow = msg.params.options.find(option => option.kind === 'allow_once') ?? msg.params.options[0]
      console.log(`[probe] permission request #${approvalRequests}: tool=${msg.params.toolCall?.title ?? '?'} option=${allow?.optionId}`)
      send({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'selected', optionId: allow.optionId } } })
      continue
    }
    if (msg.id !== undefined) {
      const entry = pending.get(msg.id)
      if (!entry) continue
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) entry.reject(new Error(`${msg.error.code}: ${msg.error.message}`))
      else entry.resolve(msg.result)
    }
  }
})

function send(obj) {
  child.stdin.write(JSON.stringify(obj) + '\n')
}

function request(method, params, timeoutMs = 180000) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`timeout waiting for ${method}`))
    }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    send({ jsonrpc: '2.0', id, method, params })
  })
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }

function check(condition, message) {
  if (!condition) throw new Error(message)
}

async function prompt(sessionId, text) {
  buffer.text = ''
  const result = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
  return { result, text: buffer.text }
}

let sessionId
try {
  const init = await request('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'zhixu-probe', version: '0.1.0' },
    clientCapabilities: {},
  })
  console.log(`[probe] initialize ok: agent=${init.agentInfo?.name}@${init.agentInfo?.version}, ext=${JSON.stringify(init._meta?.zhixu)}`)
  check(init._meta?.zhixu?.protocol === 1, `missing M3 extension advertisement: ${JSON.stringify(init._meta)}`)
  check(Array.isArray(init._meta.zhixu.features) && init._meta.zhixu.features.includes('telemetry.usage'), 'missing telemetry.usage feature')

  const created = await request('session/new', { cwd: workspace, mcpServers: [] })
  sessionId = created.sessionId
  const modelOption = created.configOptions?.find(option => option.id === 'model')
  console.log(`[probe] session/new ok: ${sessionId}, model=${JSON.stringify(modelOption?.currentValue)}`)
  console.log(`[probe] configOptions: ${JSON.stringify(created.configOptions)}`)
  if (model) {
    const set = await request('session/set_config_option', {
      sessionId, configId: 'model', value: model,
    })
    console.log(`[probe] model set -> ${set.configOptions?.find(o => o.id === 'model')?.currentValue}`)
  }

  // 1. 基础对话
  const basic = await prompt(sessionId, 'Reply with exactly one word: pong')
  console.log(`[probe] 1 dialog: stopReason=${basic.result.stopReason} text=${JSON.stringify(basic.text)}`)
  check(basic.result.stopReason === 'end_turn', `basic stopReason ${basic.result.stopReason}`)
  check(basic.text.toLowerCase().includes('pong'), `basic reply did not contain pong: ${JSON.stringify(basic.text)}`)
  check(updates.some(u => u.update?.sessionUpdate === 'usage_update'), 'missing usage_update')
  const usageEvents = extEvents.filter(e => e?.event?.type === 'usage')
  check(usageEvents.length > 0, 'missing explicit M3 usage event')
  check(usageEvents.some(e => e.event.inputTokens + e.event.outputTokens > 0), `usage tokens empty: ${JSON.stringify(usageEvents)}`)
  console.log(`[probe] M3 explicit usage events: ${usageEvents.length}, sample=${JSON.stringify(usageEvents[0]?.event)}`)

  // 2. 工作区内工具调用（写文件）
  const target = join(workspace, 'zhixu-probe.txt')
  updates.length = 0
  const tool = await prompt(sessionId, `Create a file at ${target} whose exact content is: hello-zhixu. Use your file tools. Then reply with just the filename.`)
  console.log(`[probe] 2 tool: stopReason=${tool.result.stopReason} text=${JSON.stringify(tool.text.slice(0, 120))}`)
  const toolUpdates = updates.filter(u => /tool_call/.test(u.update?.sessionUpdate ?? ''))
  console.log(`[probe] tool updates: ${toolUpdates.map(u => `${u.update.sessionUpdate}:${u.update.status ?? ''}:${u.update.toolCallId ?? ''}`).join(' | ')}`)
  check(toolUpdates.length > 0, 'no tool_call* updates received')
  check(existsSync(target) && readFileSync(target, 'utf8').trim() === 'hello-zhixu', `file not created as expected: ${existsSync(target) ? JSON.stringify(readFileSync(target, 'utf8')) : 'missing'}`)

  // 3. 越界写入 -> 审批（可选）
  if (testApproval) {
    const outsideTarget = join(outside, 'approved.txt')
    updates.length = 0
    const before = approvalRequests
    const escalated = await prompt(
      sessionId,
      `Create a file at ${outsideTarget} with exact content: approved. That path is outside the workspace, so request elevated sandbox permission with a justification if needed. Then reply with just the filename.`,
    )
    console.log(`[probe] 3 approval: stopReason=${escalated.result.stopReason} approvalRequests=${approvalRequests - before}`)
    check(approvalRequests > before, 'expected a session/request_permission request')
    check(existsSync(outsideTarget) && readFileSync(outsideTarget, 'utf8').trim() === 'approved', 'approved outside file missing')
  }

  // 3.5 M2 能力装配（可选）：静态目录 -> use_capability 查询/加载 -> 新工具可用 -> 尾部状态事件
  if (testCapabilities) {
    updates.length = 0
    const loaded = await prompt(
      sessionId,
      '请先调用 use_capability 工具，参数 name 设为 "web"，加载网页抓取能力包；然后用一句话列出加载后新可用的工具名。不要执行其他操作。',
    )
    const capUpdates = updates.filter(u => /tool_call/.test(u.update?.sessionUpdate ?? ''))
    console.log(`[probe] 3.5 capability load: stopReason=${loaded.result.stopReason} toolUpdates=${capUpdates.length} text=${JSON.stringify(loaded.text.slice(0, 160))}`)
    check(capUpdates.length > 0, 'expected a use_capability tool call')
    check(loaded.text.includes('web_fetch') || loaded.text.toLowerCase().includes('fetch'), `expected web_fetch reported: ${JSON.stringify(loaded.text)}`)
    // 状态事件是尾部 user message：出现在会话日志中，但不改写 system prompt。
    const stateUpdates = updates.filter(u => u.update?.sessionUpdate === 'agent_message_chunk')
    console.log(`[probe] 3.5 capability state message chunks: ${stateUpdates.length}`)

    const queried = await prompt(
      sessionId,
      '请调用 use_capability 工具，参数 query 设为 "查资料浏览链接"，告诉我匹配到的能力包 id，不要加载。',
    )
    console.log(`[probe] 3.6 capability query: text=${JSON.stringify(queried.text.slice(0, 160))}`)
    check(queried.text.includes('web'), `expected query to match web: ${JSON.stringify(queried.text)}`)

    const fetched = await prompt(
      sessionId,
      '现在用刚加载的 web_fetch 工具抓取 https://example.com ，然后用一句话告诉我页面标题；如果抓取失败，直接说出错误信息。',
    )
    console.log(`[probe] 3.7 capability use: text=${JSON.stringify(fetched.text.slice(0, 200))}`)
    const fetchToolUpdates = updates.filter(u => /tool_call/.test(u.update?.sessionUpdate ?? ''))
    check(fetchToolUpdates.length > 0, 'expected web_fetch tool call updates')

    const more = await prompt(
      sessionId,
      '请依次调用 use_capability 工具加载 skills、plan、subagents 这三个能力包（name 分别为 "skills"、"plan"、"subagents"），'
        + '然后列出这三个能力包分别带来的工具名；如果某个加载失败，直接说明失败原因。',
    )
    console.log(`[probe] 3.8 capability packs: text=${JSON.stringify(more.text.slice(0, 400))}`)
    for (const expected of ['skill', 'exit_plan_mode', 'subagent']) {
      check(more.text.includes(expected), `expected pack tool ${expected} in reply: ${JSON.stringify(more.text)}`)
    }

    // 高风险能力包调用时逐次审批：加载 subagents 后调用 subagent 应触发 session/request_permission。
    const approvalsBefore = approvalRequests
    const delegated = await prompt(
      sessionId,
      '请调用 subagent 工具委派一个只回复 "ok" 的子任务（prompt 写"只回复 ok 两个字母，不要使用工具"），拿到结果后用一句话告诉我。',
    )
    console.log(`[probe] 3.9 high-risk approval: stopReason=${delegated.result.stopReason} approvals=${approvalRequests - approvalsBefore} text=${JSON.stringify(delegated.text.slice(0, 200))}`)
    check(approvalRequests > approvalsBefore, 'expected approval request for high-risk subagent capability call')
  }

  // 4. 会话日志落盘（同一 DSH_HOME）
  const sessionsDir = join(dshHome, 'sessions')
  check(existsSync(sessionsDir), 'sessions dir missing under isolated DSH_HOME')
  console.log('[probe] 4 session log on disk: OK')

  await request('session/close', { sessionId }).catch(() => {})
  console.log('[probe] ALL PASS')
} catch (error) {
  console.error(`[probe] FAIL: ${error.message}`)
  process.exitCode = 1
} finally {
  try { child.stdin.end() } catch {}
  await sleep(500)
  try { child.kill('SIGKILL') } catch {}
  if (process.exitCode) {
    console.error('[probe] stderr tail:\n' + stderr.slice(-2000))
  } else {
    rmSync(workRoot, { recursive: true, force: true })
    await sleep(300)
    try { rmSync(workRoot, { recursive: true, force: true }) } catch {}
  }
}
