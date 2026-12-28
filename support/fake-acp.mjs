#!/usr/bin/env node
/**
 * Deterministic fake of 智序 `--profile acp` for gateway tests.
 * Mimics the ACP wire shapes recorded from real upstream fixtures and advertises the
 * 智序 extension protocol (`_meta.zhixu`) on initialize; usage arrives as explicit
 * `_zhixu/session_event` notifications. Set FAKE_ACP_NO_ZHIXU_EXT=1 to simulate an
 * upstream that is not 智序 (the gateway must refuse to start a session).
 * Keyword-triggered behaviors cover the negative cases.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

const statePath = process.env.FAKE_ACP_STATE
const resumeFailFlagPath = process.env.FAKE_ACP_RESUME_FAIL_FILE
const resumeFailEnv = process.env.FAKE_ACP_RESUME_FAIL === '1'

// Simulate DSH rejecting a malformed user overlay so the gateway's fallback path is testable.
if (
  process.env.FAKE_ACP_FAIL_USER_PATCH === '1' &&
  process.argv.some(arg => String(arg).replace(/\\/g, '/').endsWith('/user.patch.yml') || String(arg) === 'user.patch.yml')
) {
  process.stderr.write('fake-acp: invalid user patch\n')
  process.exit(1)
}

function resumeFails() {
  return resumeFailEnv || (resumeFailFlagPath !== undefined && existsSync(resumeFailFlagPath))
}

let state = { sessions: {}, counter: 0 }
if (statePath && existsSync(statePath)) {
  try {
    state = JSON.parse(readFileSync(statePath, 'utf8'))
  } catch {
    state = { sessions: {}, counter: 0 }
  }
}

function save() {
  if (statePath) writeFileSync(statePath, JSON.stringify(state, null, 2))
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function defaultConfigOptions() {
  if (process.env.FAKE_ACP_PROVIDERS === '1') {
    return [
      {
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
            options: [
              { value: '["moonshotai-cn","kimi-k3.1-pro"]', name: 'Kimi K3.1 Pro' },
              { value: '["moonshotai-cn","kimi-k3.2-flash"]', name: 'Kimi K3.2 Flash' },
            ],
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
      },
      {
        id: 'reasoning_effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'off', name: 'Off' },
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ]
  }
  if (process.env.FAKE_ACP_LEGACY_MODEL === '1') {
    return [
      {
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
              { value: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
            ],
          },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'off', name: 'Off' },
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ]
  }
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: '["fake","fake-model"]',
      options: [{ value: '["fake","fake-model"]', name: 'fake-model' }],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'off', name: 'Off' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    },
  ]
}

const active = new Map()
const pendingPermission = new Map()
let nextServerRequestId = 0

function sameDir(a, b) {
  const norm = value => String(value).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

function notifyUpdate(sessionId, update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
}

/** 智序显式用量事件（等价于真实上游每个 step 结束时上报的一条 usage）。 */
function notifyUsage(sessionId, inputTokens, outputTokens, cacheReadTokens) {
  if (process.env.FAKE_ACP_NO_ZHIXU_EXT === '1') return
  send({
    jsonrpc: '2.0',
    method: '_zhixu/session_event',
    params: {
      sessionId,
      event: {
        type: 'usage',
        turn: 1,
        step: 1,
        provider: 'fake',
        model: 'fake-model',
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
        stepDurationMs: 20,
      },
    },
  })
}

async function handlePrompt(id, params) {
  const session = active.get(params.sessionId)
  if (!session) {
    replyError(id, -32602, `Invalid params: unknown session: ${params.sessionId}`)
    return
  }
  if (session.busy) {
    replyError(id, -32602, 'Invalid params: a prompt is already in flight for this session')
    return
  }
  const blocks = Array.isArray(params.prompt) ? params.prompt : []
  const text = blocks.map(block => (typeof block?.text === 'string' ? block.text : '')).join('')
  const images = blocks
    .filter(block => block?.type === 'image')
    .map(block => ({ mimeType: block.mimeType, dataLength: typeof block.data === 'string' ? block.data.length : 0 }))
  const sessionId = params.sessionId
  // Scenario keywords apply only to the actual user message, not to an injected history summary.
  const command = text.includes('[摘要结束]')
    ? text.slice(text.lastIndexOf('[摘要结束]') + '[摘要结束]'.length).trim()
    : text
  session.busy = true
  let finished = false
  let resolveSlow = null

  const finish = stopReason => {
    if (finished) return
    finished = true
    session.busy = false
    session.pendingCancel = null
    state.sessions[sessionId]?.messages?.push({ role: 'prompt', text, images })
    save()
    reply(id, { stopReason })
  }
  session.pendingCancel = () => finish('cancelled')

  try {
    if (command.includes('NO_IMAGE_MODEL') && images.length > 0) {
      // Mirrors the upstream refusal for a model that declares no image input.
      session.busy = false
      replyError(id, -32602, 'Invalid params: model "fake-model" does not declare image input')
      return
    }

    if (command.includes('CRASH')) {
      process.exit(1)
    }

    if (command.includes('AUDIT_EVENTS')) {
      if (process.env.FAKE_ACP_NO_ZHIXU_EXT !== '1') {
        send({
          jsonrpc: '2.0',
          method: '_zhixu/session_event',
          params: {
            sessionId,
            event: { type: 'permission_state', preset: 'workspace-write', sandbox: 'workspace-write', approval: 'ask' },
          },
        })
        send({
          jsonrpc: '2.0',
          method: '_zhixu/session_event',
          params: { sessionId, event: { type: 'guard_blocked', turn: 7 } },
        })
      }
      notifyUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_audit',
        content: { type: 'text', text: 'audited' },
      })
      finish('end_turn')
      return
    }

    if (command.includes('SLOW')) {
      await new Promise(resolve => {
        resolveSlow = resolve
        session.pendingSlow = resolve
      })
      if (!finished) finish('end_turn')
      return
    }

    if (command.includes('APPROVAL_LATE')) {
      // Permission request arrives before the tool_call update: the shell cannot correlate it.
      const toolCallId = `call_late_${nextServerRequestId}`
      const permId = nextServerRequestId++
      const response = await new Promise(resolve => {
        pendingPermission.set(permId, resolve)
        send({
          jsonrpc: '2.0',
          id: permId,
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: { toolCallId },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
          },
        })
      })
      const outcome = response?.result?.outcome
      const allowed = outcome?.outcome === 'selected' && outcome?.optionId === 'allow-once'
      notifyUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: 'write',
        kind: 'other',
        status: 'in_progress',
        rawInput: { file_path: 'C:/outside/late.txt' },
      })
      notifyUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: allowed ? 'completed' : 'failed',
        content: [{ type: 'content', content: { type: 'text', text: allowed ? 'ok' : 'denied' } }],
      })
      notifyUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_late',
        content: { type: 'text', text: allowed ? 'approved' : 'rejected' },
      })
      finish('end_turn')
      return
    }

    if (command.includes('APPROVAL_ORPHAN') || command.includes('APPROVAL')) {
      const toolCallId = `call_fake_${nextServerRequestId}`
      if (!command.includes('APPROVAL_ORPHAN')) {
        notifyUpdate(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: 'write',
          kind: 'other',
          status: 'in_progress',
          rawInput: {
            file_path: 'C:/outside/fake.txt',
            content: 'x',
            sandbox_permissions: 'danger-full-access',
            justification: 'fake justification for test',
          },
        })
      }
      const permId = nextServerRequestId++
      const response = await new Promise(resolve => {
        pendingPermission.set(permId, resolve)
        send({
          jsonrpc: '2.0',
          id: permId,
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: { toolCallId },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
          },
        })
      })
      const outcome = response?.result?.outcome
      const allowed = outcome?.outcome === 'selected' && outcome?.optionId === 'allow-once'
      notifyUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: allowed ? 'completed' : 'failed',
        content: [{ type: 'content', content: { type: 'text', text: allowed ? 'ok' : 'denied' } }],
      })
      notifyUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_approval',
        content: { type: 'text', text: allowed ? 'approved' : 'rejected' },
      })
      finish('end_turn')
      return
    }

    if (command.includes('STDERR')) {
      process.stderr.write('fake-stderr-line\n')
    }

    if (command.includes('UNKNOWN')) {
      notifyUpdate(sessionId, { sessionUpdate: 'future_thing', payload: { x: 1 } })
      notifyUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_unknown',
        content: { type: 'text', text: 'after-unknown' },
      })
      finish('end_turn')
      return
    }

    if (command.includes('ECHO')) {
      notifyUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_echo',
        content: { type: 'text', text: `ECHO:${text}` },
      })
      notifyUpdate(sessionId, { sessionUpdate: 'usage_update', used: 42, size: 1000 })
      notifyUsage(sessionId, 100, 7, 0)
      finish('end_turn')
      return
    }

    if (command.includes('CANCELLED_REPLY')) {
      notifyUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_cancelled',
        content: { type: 'text', text: '这是被取消的半段回复。' },
      })
      notifyUpdate(sessionId, { sessionUpdate: 'usage_update', used: 12, size: 1000 })
      notifyUsage(sessionId, 20, 3, 0)
      finish('cancelled')
      return
    }

    const streamMatch = command.match(/STREAM:(\d+)(?::(\d+))?/)
    if (streamMatch) {
      // Performance/UI scenario: `STREAM:<count>` bursts chunks; `STREAM:<count>:<delayMs>` simulates a real cadence.
      const count = Math.max(1, Math.min(2000, Number(streamMatch[1] ?? 100)))
      const delayMs = Math.max(0, Math.min(1000, Number(streamMatch[2] ?? 0)))
      const messageId = 'msg_stream'
      const sendChunk = i => notifyUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        messageId,
        content: { type: 'text', text: `基线流式段 ${i}：abcdefghijklmnopqrstuvwxyz0123456789 ` },
      })
      const finishStream = () => {
        notifyUpdate(sessionId, { sessionUpdate: 'usage_update', used: 100, size: 1000 })
        notifyUsage(sessionId, 256, 64, 0)
        finish('end_turn')
      }
      if (delayMs > 0) {
        let index = 0
        const timer = setInterval(() => {
          sendChunk(index)
          index += 1
          if (index >= count) {
            clearInterval(timer)
            finishStream()
          }
        }, delayMs)
      } else {
        for (let i = 0; i < count; i++) sendChunk(i)
        finishStream()
      }
      return
    }

    if (command.includes('STREAM_MD:')) {
      const delayMs = Math.max(0, Math.min(1000, Number(command.match(/STREAM_MD:(\d+)/)?.[1] ?? 20)))
      const messageId = 'msg_stream_md'
      const chunks = [
        '# 流式 Markdown 标题\n\n',
        '这是**跨片段粗体',
        '**与行内 `code`。\n\n',
        '```ts\nconst answer = 42\n',
        'console.log(answer)\n```\n\n',
        '| 名称 | 值 |\n| --- | ---: |\n| 答案 | 42 |\n',
      ]
      let index = 0
      const sendChunk = () => notifyUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        messageId,
        content: { type: 'text', text: chunks[index] },
      })
      const finishStream = () => {
        notifyUpdate(sessionId, { sessionUpdate: 'usage_update', used: 100, size: 1000 })
        notifyUsage(sessionId, 256, 64, 0)
        finish('end_turn')
      }
      if (delayMs > 0) {
        const timer = setInterval(() => {
          sendChunk()
          index += 1
          if (index >= chunks.length) {
            clearInterval(timer)
            finishStream()
          }
        }, delayMs)
      } else {
        for (const chunk of chunks) sendChunk()
        finishStream()
      }
      return
    }

    notifyUpdate(sessionId, {
      sessionUpdate: 'agent_thought_chunk',
      messageId: 'msg_thought',
      content: { type: 'text', text: 'thinking' },
    })
    notifyUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'msg_default',
      content: { type: 'text', text: `reply:${command}` },
    })
    notifyUpdate(sessionId, { sessionUpdate: 'usage_update', used: 10, size: 1000 })
    notifyUsage(sessionId, 10, 2, 0)
    finish('end_turn')
  } catch (error) {
    finish('error')
  }
}

function handleRequest(msg) {
  const { id, method, params } = msg
  if (method === 'initialize') {
    const result = {
      protocolVersion: 1,
      agentInfo: { name: 'deepseek-harness-acp', version: '0.0.1' },
      agentCapabilities: {
        mcpCapabilities: { http: true },
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        sessionCapabilities: { close: {}, list: {}, resume: {} },
      },
      authMethods: [],
      ...(process.env.FAKE_ACP_NO_ZHIXU_EXT === '1'
        ? {}
        : { _meta: { zhixu: { protocol: 1, features: ['host-prompt', 'explicit-events'] } } }),
    }
    const delayMs = Number(process.env.FAKE_ACP_START_DELAY_MS || 0)
    if (delayMs > 0) setTimeout(() => reply(id, result), delayMs)
    else reply(id, result)
    return
  }
  if (method === 'authenticate') {
    reply(id, {})
    return
  }
  if (method === 'session/new') {
    if (typeof params?.cwd !== 'string' || (params.cwd.length > 1 && params.cwd[1] !== ':' && !params.cwd.startsWith('/'))) {
      if (!params?.cwd || !(params.cwd.startsWith('/') || /^[A-Za-z]:[\\/]/.test(params.cwd))) {
        replyError(id, -32602, `Invalid params: cwd must be an absolute path: ${params?.cwd}`)
        return
      }
    }
    const sessionId = `up-${++state.counter}-${Math.random().toString(36).slice(2, 8)}`
    const configOptions = defaultConfigOptions()
    state.sessions[sessionId] = { cwd: params.cwd, configOptions, messages: [] }
    save()
    active.set(sessionId, {
      cwd: params.cwd,
      configOptions,
      busy: false,
      pendingCancel: null,
      pendingSlow: null,
    })
    reply(id, { sessionId, configOptions })
    return
  }
  if (method === 'session/resume') {
    const sessionId = params?.sessionId
    if (resumeFails()) {
      replyError(id, -32602, `Invalid params: session is not resumable: ${sessionId}`)
      return
    }
    if (active.has(sessionId)) {
      replyError(id, -32602, `Invalid params: session is already active: ${sessionId}`)
      return
    }
    const persisted = state.sessions[sessionId]
    if (!persisted) {
      replyError(id, -32602, `Invalid params: session is not resumable: ${sessionId}`)
      return
    }
    if (!sameDir(persisted.cwd, params?.cwd)) {
      replyError(id, -32602, `Invalid params: session cwd does not match: ${params?.cwd}`)
      return
    }
    active.set(sessionId, {
      cwd: persisted.cwd,
      configOptions: persisted.configOptions,
      busy: false,
      pendingCancel: null,
      pendingSlow: null,
    })
    reply(id, { configOptions: persisted.configOptions })
    return
  }
  if (method === 'session/list') {
    const sessions = Object.entries(state.sessions)
      .filter(([sessionId]) => !active.has(sessionId))
      .map(([sessionId, session]) => ({ sessionId, cwd: session.cwd }))
    reply(id, { sessions })
    return
  }
  if (method === 'session/close') {
    const sessionId = params?.sessionId
    if (!active.has(sessionId)) {
      replyError(id, -32602, `Invalid params: unknown session: ${sessionId}`)
      return
    }
    const session = active.get(sessionId)
    active.delete(sessionId)
    session.pendingCancel?.()
    const delayMs = Number(process.env.FAKE_ACP_CLOSE_DELAY_MS || 0)
    if (delayMs > 0) setTimeout(() => reply(id, {}), delayMs)
    else reply(id, {})
    return
  }
  if (method === 'session/set_config_option') {
    const session = active.get(params?.sessionId)
    if (!session) {
      replyError(id, -32602, `Invalid params: unknown session: ${params?.sessionId}`)
      return
    }
    const option = session.configOptions.find(item => item.id === params.configId)
    if (!option) {
      replyError(id, -32602, `Invalid params: unknown config option: ${params?.configId}`)
      return
    }
    option.currentValue = params.value
    state.sessions[params.sessionId].configOptions = session.configOptions
    save()
    reply(id, { configOptions: session.configOptions })
    return
  }
  if (method === 'session/prompt') {
    void handlePrompt(id, params ?? {})
    return
  }
  replyError(id, -32601, `"Method not found": ${method}`)
}

function handleNotification(msg) {
  if (msg.method === 'session/cancel') {
    const session = active.get(msg.params?.sessionId)
    if (!session) return
    const pending = session.pendingCancel
    if (pending) pending()
    if (session.pendingSlow) {
      const slow = session.pendingSlow
      session.pendingSlow = null
      slow()
    }
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let idx
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).replace(/\r$/, '')
    buffer = buffer.slice(idx + 1)
    if (!line.trim()) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    if (msg.method !== undefined) {
      if (msg.id !== undefined) handleRequest(msg)
      else handleNotification(msg)
    } else if (msg.id !== undefined && pendingPermission.has(msg.id)) {
      const resolve = pendingPermission.get(msg.id)
      pendingPermission.delete(msg.id)
      resolve(msg)
    }
  }
})
process.stdin.on('end', () => process.exit(0))
process.stdin.on('close', () => process.exit(0))
