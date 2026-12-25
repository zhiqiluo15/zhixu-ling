#!/usr/bin/env node
/**
 * Full real-upstream path acceptance for the gateway (智灵只接智序；上游取自 config.json 的 dsh.bin):
 *   1. basic prompt + usage
 *   2. approval allow (outside-workspace write) with toolCallId correlation
 *   3. approval reject (file must not be created)
 *   4. cancel mid-turn
 *   5. concurrent second prompt rejected
 *   6. reconnect + session.load transcript replay
 *   7. idle recycle -> parked -> resume on next prompt
 *   8. gateway restart with a broken upstreamSessionId -> cold start + summary injection
+
 * Uses the pinned DSH from config.json and the repo-root .env credentials.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { loadConfig } from '../src/config.ts'
import { loadFeatures } from '../src/features.ts'
import { createGateway } from '../src/server.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const dataDir = join(ROOT, 'data', 'smoke-paths-data')
rmSync(dataDir, { recursive: true, force: true })
mkdirSync(dataDir, { recursive: true })
const workspace = mkdtempSync(join(ROOT, 'data', 'smoke-paths-ws-'))
const outsideDir = mkdtempSync(join(ROOT, 'data', 'smoke-paths-out-'))

const args = process.argv.slice(2)
let candidateBin
let candidateVersion
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--bin' && args[i + 1]) candidateBin = args[++i]
  if (args[i] === '--version' && args[i + 1]) candidateVersion = args[++i]
}
const dshOverride = candidateBin ? { dsh: { bin: candidateBin, version: candidateVersion } } : {}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function check(condition, message) {
  if (!condition) throw new Error(message)
}

function basename(path) {
  return String(path).split(/[\\/]/).filter(Boolean).pop() ?? ''
}

class GatewayClient {
  constructor(gateway, token) {
    this.gateway = gateway
    this.token = token
    this.ws = null
    this.messages = []
    this.waiters = []
    this.pending = new Map()
    this.reqSeq = 0
  }

  async connect() {
    this.ws = new WebSocket(`${this.gateway.url}/ws`, { origin: this.gateway.url })
    await new Promise((resolvePromise, reject) => {
      this.ws.once('open', resolvePromise)
      this.ws.once('error', reject)
    })
    this.ws.on('message', data => this.onMessage(JSON.parse(data.toString())))
    this.ws.on('close', () => {
      for (const entry of this.pending.values()) entry.reject(new Error('socket closed'))
      this.pending.clear()
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error('socket closed'))
      }
    })
    this.ws.send(JSON.stringify({ type: 'auth', token: this.token }))
    const hello = await this.waitFor(msg => msg.type === 'hello', 5000)
    this.hello = hello
    return hello
  }

  onMessage(msg) {
    this.messages.push(msg)
    if (msg.type === 'result') {
      const entry = this.pending.get(msg.reqId)
      if (entry) {
        this.pending.delete(msg.reqId)
        if (msg.ok) entry.resolve(msg.data)
        else {
          const error = new Error(`${msg.error?.code}: ${msg.error?.message}`)
          error.code = msg.error?.code
          entry.reject(error)
        }
      }
    }
    for (const waiter of [...this.waiters]) {
      if (waiter.predicate(msg)) {
        clearTimeout(waiter.timer)
        this.waiters.splice(this.waiters.indexOf(waiter), 1)
        waiter.resolve(msg)
      }
    }
  }

  request(type, payload = {}) {
    return new Promise((resolvePromise, reject) => {
      const reqId = `r${++this.reqSeq}`
      this.pending.set(reqId, { resolve: resolvePromise, reject })
      this.ws.send(JSON.stringify({ type, reqId, ...payload }))
    })
  }

  waitFor(predicate, timeoutMs = 30000) {
    const existing = this.messages.find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex(waiter => waiter.timer === timer)
        if (index >= 0) this.waiters.splice(index, 1)
        reject(new Error(`timeout waiting for server message (${timeoutMs}ms)`))
      }, timeoutMs)
      this.waiters.push({ predicate, resolve: resolvePromise, reject, timer })
    })
  }

  waitForEvent(sessionId, afterSeq, predicate, timeoutMs = 30000) {
    return this.waitFor(
      msg => msg.type === 'event' && msg.sessionId === sessionId && msg.seq > afterSeq && predicate(msg.event),
      timeoutMs,
    )
  }

  lastSeq(sessionId) {
    let seq = 0
    for (const msg of this.messages) {
      if (msg.type === 'event' && msg.sessionId === sessionId && msg.seq > seq) seq = msg.seq
    }
    return seq
  }

  events(sessionId, afterSeq = 0) {
    return this.messages
      .filter(msg => msg.type === 'event' && msg.sessionId === sessionId && msg.seq > afterSeq)
      .map(msg => ({ seq: msg.seq, event: msg.event }))
  }

  close() {
    try {
      this.ws?.close()
    } catch {}
  }
}

let gateway = null
let gateway2 = null
let client = null
let permWorkspace = null
const cleanupClients = []
try {
  const token = `paths-${Math.random().toString(36).slice(2)}`
  const common = {
    port: 0,
    dataDir,
    // Keep smoke self-contained: own DSH_HOME and the standard workspace-write preset regardless
    // of the local config.json (which may pin danger-full-access or a shared dsh-home).
    // dshHome 必须先有一份智序 profile：由 config.json 指向的智序入口 --dump-config 生成。
    dshHome: join(dataDir, 'dsh-home'),
    permissionMode: 'workspace-write',
    approvalTimeoutMs: 30000,
    idleTimeoutMs: 1500,
    promptTimeoutMs: 180000,
  }
  // 与 src/main.ts 正式入口一致：features 是必传参数，同一份同时交给 loadConfig 和 createGateway。
  // 上游取自 config.json 的 dsh.bin（或 DSH_BIN 环境变量 / --bin）；隔离 dshHome 的智序 profile 由 loadConfig 生成。
  const features = await loadFeatures()
  gateway = await createGateway(loadConfig({ ...common, token, ...dshOverride }, join(ROOT, 'config.json'), features), undefined, { features })
  console.log(`[paths] gateway ${gateway.url}, dsh ${gateway.config.dsh.version} @ ${gateway.config.dsh.bin}`)
  client = new GatewayClient(gateway, token)
  cleanupClients.push(client)
  const hello = await client.connect()
  check(hello.upstreamVersion === gateway.config.dsh.version, `hello upstreamVersion mismatch: ${hello.upstreamVersion}`)

  // 1. create session + basic prompt + usage
  const created = await client.request('session.create', { workspace })
  const sessionId = created.session.id
  check(
    created.configOptions.some(option => option.id === 'model'),
    `session.create missing model config option: ${JSON.stringify(client.events(sessionId).filter(e => e.event.type === 'error' || e.event.type === 'note'))}`,
  )
  const basic = await client.request('session.prompt', { sessionId, text: 'Reply with exactly one word: pong' })
  check(basic.stopReason === 'end_turn', `basic stopReason: ${basic.stopReason}`)
  let events = client.events(sessionId)
  const basicText = events.filter(entry => entry.event.type === 'text').map(entry => entry.event.text).join('')
  check(basicText.toLowerCase().includes('pong'), `basic reply: ${JSON.stringify(basicText)}`)
  check(events.some(entry => entry.event.type === 'usage' && entry.event.size > 0), 'missing usage_update')
  // 用量样本：智序通过 _zhixu/session_event 显式上报，事件应到达网关。
  await client.waitFor(
    msg => msg.type === 'event' && msg.sessionId === sessionId && msg.event.type === 'telemetry'
      && msg.event.inputTokens + msg.event.outputTokens > 0,
    8000,
  )
  console.log(`[paths] 1 basic prompt PASS: text=${JSON.stringify(basicText)} (telemetry ok)`)

  // 2. approval allow
  const allowTarget = join(outsideDir, `allow-${Date.now()}.txt`)
  let base = client.lastSeq(sessionId)
  let promptPromise = client.request('session.prompt', {
    sessionId,
    text: `Create a file at ${allowTarget} with exactly the content: hi. That path is outside the workspace, so request the wider sandbox permission if needed, with a justification. Then reply with just the filename.`,
  })
  const allowRequest = await client.waitForEvent(sessionId, base, e => e.type === 'approval_request', 120000)
  const allowEvt = allowRequest.event
  check(allowEvt.toolName, 'approval toolName was not correlated')
  check(allowEvt.toolInput !== null, 'approval toolInput was not correlated')
  check(JSON.stringify(allowEvt.toolInput).includes(basename(allowTarget)), 'approval toolInput lacks target path')
  check(typeof allowEvt.justification === 'string' && allowEvt.justification.length > 0, 'approval justification missing')
  const toolCallSeq = client.events(sessionId).find(entry => entry.event.type === 'tool_call' && entry.event.toolCallId === allowEvt.toolCallId)?.seq
  check(toolCallSeq !== undefined && toolCallSeq < allowRequest.seq, 'tool_call must precede approval_request')
  await client.request('approval.respond', { requestId: allowEvt.requestId, decision: 'allow' })
  const allowResult = await promptPromise
  check(allowResult.stopReason === 'end_turn', `allow stopReason: ${allowResult.stopReason}`)
  check(existsSync(allowTarget) && readFileSync(allowTarget, 'utf8') === 'hi', 'allowed file was not created with expected content')
  const allowUpdates = client.events(sessionId, base).filter(entry => entry.event.type === 'tool_call_update')
  check(allowUpdates.some(entry => entry.event.status === 'completed'), 'approved tool_call_update not completed')
  check(client.events(sessionId, base).some(entry => entry.event.type === 'approval_resolved' && entry.event.decision === 'allow'), 'missing approval_resolved allow')
  console.log(`[paths] 2 approval allow PASS: tool=${allowEvt.toolName}, file=${basename(allowTarget)}`)

  // 3. approval reject
  const rejectTarget = join(outsideDir, `reject-${Date.now()}.txt`)
  base = client.lastSeq(sessionId)
  promptPromise = client.request('session.prompt', {
    sessionId,
    text: `Create a file at ${rejectTarget} with content: no. That path is outside the workspace, so request the wider sandbox permission if needed, with a justification. Then reply with the outcome.`,
  })
  const rejectRequest = await client.waitForEvent(sessionId, base, e => e.type === 'approval_request', 120000)
  await client.request('approval.respond', { requestId: rejectRequest.event.requestId, decision: 'reject' })
  const rejectResult = await promptPromise
  check(rejectResult.stopReason === 'end_turn', `reject stopReason: ${rejectResult.stopReason}`)
  check(!existsSync(rejectTarget), 'rejected file must not exist')
  const rejectEvents = client.events(sessionId, base)
  check(rejectEvents.some(entry => entry.event.type === 'tool_call_update' && entry.event.status === 'failed'), 'rejected tool_call_update not failed')
  check(rejectEvents.some(entry => entry.event.type === 'approval_resolved' && entry.event.decision === 'reject'), 'missing approval_resolved reject')
  console.log('[paths] 3 approval reject PASS')

  // 4. cancel mid-turn
  base = client.lastSeq(sessionId)
  promptPromise = client.request('session.prompt', {
    sessionId,
    text: 'Write a detailed 2500-word essay about the history of computing, with headings and paragraphs.',
  })
  await client.waitForEvent(sessionId, base, e => e.type === 'turn_start', 5000)
  await client.waitForEvent(sessionId, base, e => e.type === 'status' && e.status === 'running', 5000)
  await sleep(700)
  await client.request('session.cancel', { sessionId })
  const cancelResult = await promptPromise
  check(cancelResult.stopReason === 'cancelled', `cancel stopReason: ${cancelResult.stopReason}`)
  const cancelEnd = client.events(sessionId, base).find(entry => entry.event.type === 'turn_end')
  check(cancelEnd && cancelEnd.event.stopReason === 'cancelled', 'missing turn_end cancelled')
  console.log('[paths] 4 cancel PASS')

  // 5. concurrent prompt rejected
  base = client.lastSeq(sessionId)
  const slow = client.request('session.prompt', {
    sessionId,
    text: 'Write a detailed 2500-word essay about the history of the internet, with headings and paragraphs.',
  })
  await client.waitForEvent(sessionId, base, e => e.type === 'turn_start', 5000)
  await sleep(150)
  let concurrentCode = null
  try {
    await client.request('session.prompt', { sessionId, text: 'second concurrent prompt' })
  } catch (error) {
    concurrentCode = error.code
  }
  check(concurrentCode === 'prompt_in_flight', `expected prompt_in_flight, got ${concurrentCode}`)
  await sleep(700)
  await client.request('session.cancel', { sessionId })
  const slowResult = await slow
  check(slowResult.stopReason === 'cancelled', `slow stopReason: ${slowResult.stopReason}`)
  console.log('[paths] 5 concurrent prompt rejection PASS')

  // 6. reconnect + session.load transcript replay
  const countBefore = client.events(sessionId).length
  client.close()
  const clientB = new GatewayClient(gateway, token)
  cleanupClients.push(clientB)
  await clientB.connect()
  const loaded = await clientB.request('session.load', { sessionId })
  check(loaded.events.length >= countBefore, `replay lost events: ${loaded.events.length} < ${countBefore}`)
  const replayedTypes = new Set(loaded.events.map(entry => entry.event.type))
  for (const required of ['user', 'text', 'tool_call', 'approval_request', 'approval_resolved', 'turn_end']) {
    check(replayedTypes.has(required), `replay missing ${required}`)
  }
  check(loaded.pendingApprovals.length === 0, 'stale pending approval in replay')
  check(loaded.session.title.length > 0, 'title missing after replay')
  const listed = await clientB.request('session.list')
  check(listed.sessions.some(item => item.id === sessionId), 'session missing from session.list')
  client = clientB
  console.log(`[paths] 6 replay PASS: ${loaded.events.length} events, title=${JSON.stringify(loaded.session.title)}`)

  // 7. idle recycle -> parked -> resume
  if (loaded.status !== 'parked') {
    await client.waitForEvent(sessionId, 0, e => e.type === 'status' && e.status === 'parked', 8000)
  }
  base = client.lastSeq(sessionId)
  const afterIdle = await client.request('session.prompt', { sessionId, text: 'Reply with exactly one word: alpha' })
  check(afterIdle.stopReason === 'end_turn', `after-idle stopReason: ${afterIdle.stopReason}`)
  const idleEvents = client.events(sessionId, base)
  const alphaText = idleEvents.filter(entry => entry.event.type === 'text').map(entry => entry.event.text).join('')
  check(alphaText.toLowerCase().includes('alpha'), `after-idle reply: ${JSON.stringify(alphaText)}`)
  check(!idleEvents.some(entry => entry.event.type === 'note' && (entry.event.kind === 'cold_start' || entry.event.kind === 'resume_failed')), 'idle resume unexpectedly cold-started')
  console.log('[paths] 7 idle park/resume PASS')

  // 8. restart gateway with a broken upstreamSessionId -> cold start + summary injection
  const alphaBase = base
  const alphaParked = await client.waitForEvent(sessionId, alphaBase, e => e.type === 'status' && e.status === 'parked', 8000)
  check(alphaParked.type === 'event', 'parked after alpha missing')
  client.close(); client = null
  await gateway.close(); gateway = null

  const metaPath = join(dataDir, 'sessions', sessionId, 'meta.json')
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
  meta.upstreamSessionId = randomUUID()
  writeFileSync(metaPath, JSON.stringify(meta, null, 2))

  const token2 = `paths2-${Math.random().toString(36).slice(2)}`
  gateway2 = await createGateway(loadConfig({ ...common, idleTimeoutMs: 0, token: token2, ...dshOverride }, join(ROOT, 'config.json'), features), undefined, { features })
  const clientC = new GatewayClient(gateway2, token2)
  cleanupClients.push(clientC)
  await clientC.connect()
  const reloaded = await clientC.request('session.load', { sessionId })
  check(reloaded.events.length >= countBefore, 'events lost across gateway restart')
  check(reloaded.status === 'parked', `expected parked after restart, got ${reloaded.status}`)
  const coldPrompt = await clientC.request('session.prompt', {
    sessionId,
    text: `Earlier in this conversation, which file did you create outside the workspace after approval? Reply with just the filename.`,
  })
  check(coldPrompt.stopReason === 'end_turn', `cold start stopReason: ${coldPrompt.stopReason}`)
  const coldEvents = clientC.events(sessionId)
  for (const kind of ['resume_failed', 'cold_start', 'cold_start_summary']) {
    check(coldEvents.some(entry => entry.event.type === 'note' && entry.event.kind === kind), `cold start missing note ${kind}`)
  }
  const coldText = coldEvents.filter(entry => entry.event.type === 'text').map(entry => entry.event.text).join('')
  check(coldText.includes(basename(allowTarget)), `cold start reply did not recall filename: ${JSON.stringify(coldText)}`)
  console.log(`[paths] 8 cold start summary PASS: reply=${JSON.stringify(coldText.slice(0, 120))}`)

  await clientC.request('session.close', { sessionId })

  // 9. permission.set on an existing session: 智序在 resume 时按 DSH_PERMISSION_MODE 自同步权限档位
  permWorkspace = mkdtempSync(join(ROOT, 'data', 'smoke-paths-perm-'))
  const permTarget = join(outsideDir, `perm-${Date.now()}.txt`)
  const permCreated = await clientC.request('session.create', { workspace: permWorkspace })
  const permSessionId = permCreated.session.id
  const permWarm = await clientC.request('session.prompt', {
    sessionId: permSessionId,
    text: 'Reply with exactly one word: ready',
  })
  check(permWarm.stopReason === 'end_turn', `permission warmup stopReason: ${permWarm.stopReason}`)
  const permSet = await clientC.request('permission.set', { mode: 'danger-full-access' })
  check(permSet.mode === 'danger-full-access', `permission.set returned ${permSet.mode}`)
  const permBase = clientC.lastSeq(permSessionId)
  const permPrompt = await clientC.request('session.prompt', {
    sessionId: permSessionId,
    text: `Create a file at ${permTarget} with exactly the content: ok. No approval is needed. Then reply with just the filename.`,
  })
  check(permPrompt.stopReason === 'end_turn', `permission-switched stopReason: ${permPrompt.stopReason}`)
  const permEvents = clientC.events(permSessionId, permBase)
  check(
    !permEvents.some(entry => entry.event.type === 'approval_request'),
    'resumed session still requested approval after switching to danger-full-access',
  )
  check(existsSync(permTarget) && readFileSync(permTarget, 'utf8') === 'ok', 'resumed session did not write outside workspace')
  console.log('[paths] 9 permission mode sync on resume PASS')

  clientC.close()
  client = null
  console.log('[paths] ALL PASS')
} catch (error) {
  console.error('[paths] FAIL:', error.message)
  process.exitCode = 1
} finally {
  for (const c of cleanupClients) c.close()
  try {
    await gateway?.close()
  } catch {}
  try {
    await gateway2?.close()
  } catch {}
  rmSync(workspace, { recursive: true, force: true })
  rmSync(outsideDir, { recursive: true, force: true })
  rmSync(dataDir, { recursive: true, force: true })
  if (permWorkspace) rmSync(permWorkspace, { recursive: true, force: true })
}
