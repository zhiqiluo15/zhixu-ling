#!/usr/bin/env node
/**
 * Reproducible performance baseline for Zhixu Ling.
 *
 * Boots an isolated installed instance (temp user root + synthetic fixtures + fake ACP) with
 * WebView2 CDP enabled, then measures startup, DOM/process footprint, large session load,
 * file tree, streaming render, settings dialog, WS RPC latencies, knowledge index/search and
 * process memory. Writes raw JSON (`--out`) and prints a compact summary.
 *
 * Usage:
 *   node scripts/perf-baseline.mjs --app-root <installed app root> [--exe <exe>] [--work-dir <dir>]
 *                                  [--port 8799] [--debug-port 9333] [--out <result.json>] [--keep]
 *
 * Notes:
 * - Needs the installed app root (desktop exe + runtime/node + src/web); for a source checkout run
 *   `npm run desktop:build` and pack a stage first. Uses support/fake-acp.mjs from this repo.
 * - Starts a visible WebView2 window for a short run (minimized/background windows throttle rendering).
 * - Never touches the real user root: everything is seeded under --work-dir and removed afterwards
 *   unless --keep is given.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { get } from 'node:http'
import { cpus, hostname, tmpdir, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LARGE_SESSION_ID = 'aaaaaaaa-0000-4000-8000-000000000001'
const SMALL_SESSION_ID = 'aaaaaaaa-0000-4000-8000-000000000002'
const STREAM_COUNTS = [300, 1000]
const WORKSPACE_FILE_COUNT = 500
const VAULT_NOTE_COUNT = 120
const LARGE_SESSION_TURNS = 150

function arg(name, fallback = '') {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
const fail = message => {
  console.error(`[perf] ${message}`)
  process.exit(2)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const round = (value, digits = 1) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}
const percentile = (values, p) => {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]
}
const summarize = values => {
  const clean = values.filter(v => typeof v === 'number' && Number.isFinite(v))
  if (clean.length === 0) return null
  return {
    n: clean.length,
    avgMs: round(clean.reduce((a, b) => a + b, 0) / clean.length, 2),
    p50Ms: round(percentile(clean, 0.5), 2),
    p95Ms: round(percentile(clean, 0.95), 2),
    maxMs: round(Math.max(...clean), 2),
  }
}

const appRoot = resolve(
  arg('--app-root') ||
    process.env.ZHIXU_LING_INSTALL_DIR ||
    join(process.env.LOCALAPPDATA ?? '', 'Programs', 'zhixu-ling'),
)
const exe = resolve(arg('--exe') || join(appRoot, 'zhixu-ling.exe'))
const workDir = resolve(arg('--work-dir') || join(tmpdir(), 'zhixu-perf-baseline'))
const outFile = arg('--out') ? resolve(arg('--out')) : ''
const port = Number(arg('--port', '8799'))
const debugPort = Number(arg('--debug-port', '9333'))
const keep = process.argv.includes('--keep')
const fakeAcp = join(REPO_ROOT, 'support', 'fake-acp.mjs')

if (!existsSync(exe)) fail(`desktop exe not found: ${exe}`)
if (!existsSync(fakeAcp)) fail(`fake ACP not found: ${fakeAcp}`)

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
function seedProfile(root) {
  const profile = join(root, 'data', 'dsh-home', 'profiles', 'acp')
  mkdirSync(profile, { recursive: true })
  writeFileSync(
    join(profile, 'package.json'),
    JSON.stringify({ dsh: { profile: { bundles: ['@zhixu/harness-acp'] } } }),
  )
  writeFileSync(join(profile, 'cordis.yml'), '# perf baseline stub profile\n')
}

function writeSession(root, id, title, workspace, events, updatedAt) {
  const dir = join(root, 'data', 'sessions', id)
  mkdirSync(dir, { recursive: true })
  const meta = {
    id,
    workspace,
    title,
    titleSource: 'auto',
    createdAt: events[0]?.ts ?? updatedAt,
    updatedAt,
    upstreamSessionId: null,
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: '["deepseek-official","deepseek-flash"]',
        options: [
          {
            group: 'deepseek-official',
            name: 'DeepSeek',
            options: [{ value: '["deepseek-official","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' }],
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
          { value: 'high', name: 'High' },
        ],
      },
    ],
    needsSummary: false,
    closed: false,
  }
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2))
  writeFileSync(
    join(dir, 'events.jsonl'),
    events.map(entry => JSON.stringify(entry)).join('\n') + '\n',
  )
}

function buildLargeSessionEvents(turns) {
  let seq = 0
  let ts = Date.now() - turns * 8000
  const events = []
  const push = event => {
    seq += 1
    ts += 450
    events.push({ seq, ts, event })
  }
  for (let i = 0; i < turns; i++) {
    push({ type: 'turn_start', turnId: `turn-${i}` })
    push({
      type: 'user',
      messageId: `u-${i}`,
      text: `第 ${i + 1} 轮：请结合 src/file-${i}.ts 说明当前实现与边界条件，并给出可验证的修改建议。`,
    })
    push({ type: 'thought', messageId: `th-${i}`, delta: true, text: '先读取相关文件并梳理调用链与边界条件……' })
    push({
      type: 'tool_call',
      toolCallId: `tc-${i}`,
      name: i % 3 === 0 ? 'read' : i % 3 === 1 ? 'grep' : 'pwsh',
      kind: 'read',
      status: 'in_progress',
      input: i % 3 === 2 ? { command: `node scripts/check-${i}.mjs` } : { file_path: `src/file-${i}.ts` },
    })
    const lines = []
    for (let row = 0; row < 8; row++) {
      lines.push(`${row + 1}: const line${row} = "tool-output-${i}-${row}" // 说明文字与路径 src/file-${i}.ts`)
    }
    push({
      type: 'tool_call_update',
      toolCallId: `tc-${i}`,
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: lines.join('\n') } }],
    })
    push({
      type: 'text',
      messageId: `m-${i}`,
      delta: true,
      text: `第 ${i + 1} 轮结论：\n- 入口位于 \`src/file-${i}.ts\`，默认参数与错误分支需要显式校验；\n- 建议补充一条回归用例覆盖边界输入。\n`,
    })
    push({
      type: 'text',
      messageId: `m-${i}`,
      delta: true,
      text: `\n\`\`\`ts\nexport function check${i}(value: number): boolean {\n  return Number.isFinite(value) && value >= ${i}\n}\n\`\`\`\n`,
    })
    push({ type: 'turn_end', stopReason: 'end_turn' })
  }
  return events
}

function buildSmallSessionEvents(index) {
  let seq = 0
  let ts = Date.now() - (index + 2) * 3600_000
  const events = []
  const push = event => {
    seq += 1
    ts += 300
    events.push({ seq, ts, event })
  }
  push({ type: 'turn_start', turnId: `small-${index}` })
  push({ type: 'user', messageId: `su-${index}`, text: `示例会话 ${index}：检查第 ${index} 个模块的状态与边界。` })
  push({ type: 'text', messageId: `sm-${index}`, delta: true, text: `示例回复 ${index}：已检查模块 ${index}，没有发现异常。` })
  push({ type: 'turn_end', stopReason: 'end_turn' })
  return events
}

function seedVault(root) {
  for (let i = 0; i < VAULT_NOTE_COUNT; i++) {
    const dir = join(root, 'vault', i % 2 === 0 ? '项目' : '收件箱')
    mkdirSync(dir, { recursive: true })
    const body = [
      '---',
      'type: note',
      'tags:',
      '  - 性能基线',
      `  - 分组${i % 8}`,
      'updated: 2026-12-26',
      'verified: 2026-12-26',
      '---',
      '',
      `# 性能基线笔记 ${i}`,
      '',
      `这是合成笔记 ${i}，用于知识库索引与检索基准。独特关键词：基线术语${i}。`,
      '',
      '内容覆盖审批超时拒绝、知识库索引重建、文件树编辑保存、备份用户数据脚本、模型价格峰谷、',
      '会话搜索导出、智者整理提示词、影子策略静态提示、冷启动摘要注入、权限审计日志等主题。',
      '',
    ].join('\n')
    writeFileSync(join(dir, `note-${String(i).padStart(3, '0')}.md`), body)
  }
}

function seedWorkspace(ws) {
  mkdirSync(ws, { recursive: true })
  for (let i = 0; i < WORKSPACE_FILE_COUNT; i++) {
    writeFileSync(join(ws, `file-${String(i).padStart(3, '0')}.txt`), `workspace fixture ${i}\n`)
  }
}

// ---------------------------------------------------------------------------
// Network / CDP / gateway helpers
// ---------------------------------------------------------------------------
function httpGet(url, timeoutMs = 1000) {
  return new Promise((resolvePromise, reject) => {
    const req = get(url, { timeout: timeoutMs }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => (body += chunk))
      res.on('end', () => {
        if (res.statusCode !== 200) reject(new Error(`HTTP ${res.statusCode}`))
        else resolvePromise(body)
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
  })
}

async function waitFor(check, timeoutMs, intervalMs = 100) {
  const started = performance.now()
  let lastError = null
  while (performance.now() - started < timeoutMs) {
    try {
      const value = await check()
      if (value) return { value, elapsedMs: performance.now() - started }
    } catch (error) {
      lastError = error
    }
    await sleep(intervalMs)
  }
  throw new Error(`timeout after ${timeoutMs}ms${lastError ? `: ${lastError.message}` : ''}`)
}

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.seq = 0
    this.pending = new Map()
  }
  connect() {
    return new Promise((resolvePromise, reject) => {
      this.ws = new WebSocket(this.wsUrl, { perMessageDeflate: false })
      this.ws.once('open', () => resolvePromise())
      this.ws.once('error', reject)
      this.ws.on('message', data => {
        let msg
        try {
          msg = JSON.parse(String(data))
        } catch {
          return
        }
        if (msg.id && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          clearTimeout(entry.timer)
          if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message}`))
          else entry.resolve(msg.result)
        }
      })
    })
  }
  send(method, params = {}, timeoutMs = 30_000) {
    const id = ++this.seq
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP timeout: ${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolvePromise, reject, timer, method })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async evaluate(expression, { awaitPromise = true, timeoutMs = 60_000 } = {}) {
    const result = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise, returnByValue: true },
      timeoutMs,
    )
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text
      throw new Error(`page evaluate failed: ${detail}`)
    }
    return result.result?.value
  }
  close() {
    try {
      this.ws?.close()
    } catch {}
  }
}

class GatewayClient {
  constructor(wsPort, token) {
    this.wsPort = wsPort
    this.token = token
    this.seq = 0
    this.pending = new Map()
  }
  connect() {
    return new Promise((resolvePromise, reject) => {
      this.ws = new WebSocket(`ws://127.0.0.1:${this.wsPort}/ws`, {
        headers: { Origin: `http://127.0.0.1:${this.wsPort}` },
      })
      const timer = setTimeout(() => reject(new Error('gateway WS connect timeout')), 5000)
      this.ws.once('error', error => {
        clearTimeout(timer)
        reject(error)
      })
      this.ws.on('message', data => {
        let msg
        try {
          msg = JSON.parse(String(data))
        } catch {
          return
        }
        if (msg.type === 'hello') {
          clearTimeout(timer)
          this.hello = msg
          resolvePromise()
          return
        }
        if (msg.type === 'result' && msg.reqId && this.pending.has(msg.reqId)) {
          const entry = this.pending.get(msg.reqId)
          this.pending.delete(msg.reqId)
          if (msg.ok) entry.resolve({ data: msg.data, ms: performance.now() - entry.t0 })
          else entry.reject(Object.assign(new Error(msg.error?.message || 'request failed'), { code: msg.error?.code }))
        }
      })
      this.ws.once('open', () => {
        this.ws.send(JSON.stringify({ type: 'auth', token: this.token }))
      })
    })
  }
  request(type, payload = {}, timeoutMs = 60_000) {
    const reqId = `r${++this.seq}`
    const t0 = performance.now()
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId)
        reject(new Error(`gateway request timeout: ${type}`))
      }, timeoutMs)
      this.pending.set(reqId, {
        t0,
        resolve: value => {
          clearTimeout(timer)
          resolvePromise(value)
        },
        reject: error => {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.ws.send(JSON.stringify({ type, reqId, ...payload }))
    })
  }
  close() {
    try {
      this.ws?.close()
    } catch {}
  }
}

function psQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

function sampleProcesses(shellPid, patterns) {
  const script = `
$patterns = @(${patterns.map(psQuote).join(',')})
$rows = Get-CimInstance Win32_Process | Where-Object {
  $c = $_.CommandLine
  if ($_.ProcessId -eq ${shellPid}) { return $true }
  if (-not $c) { return $false }
  foreach ($p in $patterns) { if ($c.Contains($p)) { return $true } }
  return $false
} | ForEach-Object { [pscustomobject]@{ name = $_.Name; ws = [int64]$_.WorkingSetSize } }
ConvertTo-Json -InputObject @($rows) -Compress
`
  const out = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
    timeout: 15_000,
  })
  if (out.status !== 0) return { error: out.stderr.trim() || `powershell exit ${out.status}` }
  try {
    const rows = JSON.parse(out.stdout.trim() || '[]')
    const list = Array.isArray(rows) ? rows : [rows]
    const sumByName = name =>
      list.filter(row => row.name?.toLowerCase() === name).reduce((acc, row) => acc + Number(row.ws || 0), 0)
    const webviewCount = list.filter(row => row.name?.toLowerCase() === 'msedgewebview2.exe').length
    const webviewMB = sumByName('msedgewebview2.exe') / 1048576
    const shellMB = list.filter(row => row.name?.toLowerCase() === 'zhixu-ling.exe').reduce((a, r) => a + Number(r.ws || 0), 0) / 1048576
    const nodeMB = sumByName('node.exe') / 1048576
    return {
      webview2Processes: webviewCount,
      webview2MB: round(webviewMB, 1),
      gatewayAndUpstreamMB: round(nodeMB, 1),
      shellMB: round(shellMB, 1),
      totalMB: round(webviewMB + nodeMB + shellMB, 1),
    }
  } catch (error) {
    return { error: `parse process sample: ${error.message}` }
  }
}

function killApp(shellPid, patterns) {
  if (shellPid) {
    spawnSync('taskkill', ['/PID', String(shellPid), '/T', '/F'], { stdio: 'ignore' })
  }
  const script = `
$patterns = @(${patterns.map(psQuote).join(',')})
Get-CimInstance Win32_Process | Where-Object {
  $c = $_.CommandLine
  if ($_.ProcessId -eq ${shellPid || 0}) { return $true }
  if (-not $c) { return $false }
  foreach ($p in $patterns) { if ($c.Contains($p)) { return $true } }
  return $false
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
`
  spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', timeout: 15_000 })
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const result = {
  meta: {
    timestamp: new Date().toISOString(),
    appRoot,
    exe,
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    os: hostname(),
    cpu: cpus()[0]?.model ?? '',
    cpuCount: cpus().length,
    totalMemGB: round(totalmem() / 1024 ** 3, 1),
    webIndex: (() => {
      const file = join(appRoot, 'web', 'index.html')
      if (!existsSync(file)) return null
      return { bytes: statSync(file).size, lines: readFileSync(file, 'utf8').split('\n').length }
    })(),
    fixtures: {
      largeSessionTurns: LARGE_SESSION_TURNS,
      largeSessionEvents: LARGE_SESSION_TURNS * 8,
      smallSessions: 24,
      workspaceFiles: WORKSPACE_FILE_COUNT,
      vaultNotes: VAULT_NOTE_COUNT,
      streamChunks: STREAM_COUNTS,
      embeddingLayer: 'disabled (deterministic keyword baseline)',
    },
  },
  startup: {},
  ui: {},
  gateway: {},
  memory: {},
}

let child = null
let shellPid = 0
let cdp = null
let gw = null
const root = join(workDir, 'root')
const rootConfigPath = join(root, 'config.json')
const webviewDir = join(root, 'data', 'webview2')
const cleanupPatterns = () => [rootConfigPath, webviewDir, fakeAcp]

try {
  // Fail early if the chosen ports are busy.
  for (const p of [port, debugPort]) {
    const busy = await new Promise(resolvePromise => {
      const socket = new WebSocket(`ws://127.0.0.1:${p}/ws`)
      const done = value => {
        try {
          socket.terminate()
        } catch {}
        resolvePromise(value)
      }
      socket.once('open', () => done(true))
      socket.once('error', () => done(false))
      setTimeout(() => done(false), 300)
    })
    if (busy) fail(`port ${p} is already in use; pass --port/--debug-port`)
  }

  rmSync(workDir, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
  seedProfile(root)
  const workspace = join(workDir, 'workspace')
  seedWorkspace(workspace)
  seedVault(root)

  const largeEvents = buildLargeSessionEvents(LARGE_SESSION_TURNS)
  const now = Date.now()
  writeSession(root, LARGE_SESSION_ID, '性能基线·长会话（1200 事件）', workspace, largeEvents, now)
  writeSession(root, SMALL_SESSION_ID, '性能基线·短会话', workspace, buildSmallSessionEvents(0), now - 60_000)
  for (let i = 1; i <= 24; i++) {
    const id = `bbbbbbbb-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`
    writeSession(root, id, `示例会话 ${i}`, workspace, buildSmallSessionEvents(i), now - (i + 1) * 60_000)
  }

  const config = {
    host: '127.0.0.1',
    port,
    dataDir: 'data',
    dshHome: 'data/dsh-home',
    dsh: { bin: fakeAcp.replaceAll('\\', '/') },
    identity: false,
    permissionMode: 'workspace-write',
    rawLog: 'off',
    dotenvPath: 'data/no-keys.env',
    knowledgeVaultDir: 'vault',
    knowledgeEmbeddings: { enabled: false, baseUrl: 'http://127.0.0.1:11434', model: 'qwen3-embedding:0.6b' },
    approvalTimeoutMs: 60000,
    idleTimeoutMs: 600000,
    maxEventsInMemory: 1000,
  }
  writeFileSync(rootConfigPath, JSON.stringify(config, null, 2))

  // ---- Launch installed desktop app ----
  const childEnv = {
    ...process.env,
    ZHIXU_LING_ROOT: root,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort} --remote-allow-origins=*`,
  }
  // Keep provider keys from the ambient environment out of the isolated baseline instance.
  for (const key of Object.keys(childEnv)) {
    if (/^(DEEPSEEK|AMAP|TENCENT|MINIMAX|GLM|KIMI|ZHIPU|MOONSHOT|OPENAI|ANTHROPIC)/i.test(key)) delete childEnv[key]
  }
  const launchAt = performance.now()
  child = spawn(exe, [], {
    cwd: appRoot,
    stdio: 'ignore',
    env: childEnv,
  })
  shellPid = child.pid ?? 0

  const health = await waitFor(async () => {
    const body = await httpGet(`http://127.0.0.1:${port}/health`, 500)
    return JSON.parse(body)
  }, 20_000, 80)
  result.startup.healthReadyMs = round(health.elapsedMs, 1)

  const targets = await waitFor(async () => {
    const body = await httpGet(`http://127.0.0.1:${debugPort}/json/list`, 800)
    const list = JSON.parse(body)
    const page = list.find(item => item.type === 'page' && item.url.includes(`127.0.0.1:${port}`))
    return page?.webSocketDebuggerUrl ? page : null
  }, 20_000, 120)
  result.startup.cdpPageTargetMs = round(targets.elapsedMs, 1)
  result.startup.cdpPageTargetAtMs = round(performance.now() - launchAt, 1)

  cdp = new Cdp(targets.value.webSocketDebuggerUrl)
  await cdp.connect()
  await cdp.send('Runtime.enable')
  await cdp.send('Performance.enable')

  const ready = await waitFor(async () => {
    const state = await cdp
      .evaluate(
        `(() => ({ ready: document.readyState, ui: !!window.ZhixuLingUI, sessions: document.querySelectorAll('#sessions > *').length, setupVisible: !document.getElementById('setup-screen')?.hidden }))()`,
        { awaitPromise: false },
      )
      .catch(() => null)
    return state && state.ready === 'complete' && state.ui && state.sessions >= 1 ? state : null
  }, 15_000, 80)
  result.startup.uiReadyAtMs = round(performance.now() - launchAt, 1)
  result.startup.uiReadyWaitMs = round(ready.elapsedMs, 1)

  // Dismiss onboarding setup screen if it appeared (isolated root has no provider key). Wait briefly so a late
  // credentials.status reply cannot re-open it after we clicked cancel.
  const setupDismissed = await cdp.evaluate(`(async () => {
    const deadline = performance.now() + 1500
    while (performance.now() < deadline) {
      const screen = document.getElementById('setup-screen')
      if (screen && !screen.hidden) {
        await new Promise(resolve => setTimeout(resolve, 150))
        if (!screen.hidden) {
          document.getElementById('setup-cancel')?.click()
          return true
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    return false
  })()`)
  result.startup.setupScreenAutoOpened = Boolean(setupDismissed)
  await waitFor(
    async () => cdp.evaluate(`document.getElementById('setup-screen')?.hidden === true`, { awaitPromise: false }),
    2000,
    50,
  ).catch(() => null)

  result.startup.navigation = await cdp.evaluate(`(() => {
    const n = performance.getEntriesByType('navigation')[0]
    if (!n) return null
    const resources = performance.getEntriesByType('resource')
    return {
      domContentLoadedMs: Math.round(n.domContentLoadedEventEnd * 10) / 10,
      loadEventMs: Math.round(n.loadEventEnd * 10) / 10,
      durationMs: Math.round(n.duration * 10) / 10,
      transferSizeBytes: n.transferSize,
      decodedBodySizeBytes: n.decodedBodySize,
      resourceEntries: resources.length,
    }
  })()`)

  const perfHelpers = await cdp.evaluate(`(() => {
    window.__perfLongTasks = window.__perfLongTasks || []
    if (!window.__perfLongTaskObs) {
      try {
        window.__perfLongTaskObs = new PerformanceObserver(list => {
          for (const entry of list.getEntries()) {
            window.__perfLongTasks.push({ start: Math.round(entry.startTime * 10) / 10, duration: Math.round(entry.duration * 10) / 10 })
          }
        })
        window.__perfLongTaskObs.observe({ type: 'longtask', buffered: false })
      } catch (error) {
        window.__perfLongTaskError = String(error)
      }
    }
    window.__perfResetLongTasks = () => { window.__perfLongTasks.length = 0 }
    window.__perfTakeLongTasks = () => { const list = window.__perfLongTasks.slice(); window.__perfLongTasks.length = 0; return list }
    window.__perfStartFrames = () => {
      const state = window.__perfFrames = { active: true, last: null, intervals: [] }
      const tick = ts => {
        if (!state.active) return
        if (state.last !== null) state.intervals.push(ts - state.last)
        state.last = ts
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    }
    window.__perfStopFrames = () => {
      const state = window.__perfFrames
      if (!state) return null
      state.active = false
      const sorted = state.intervals.slice().sort((a, b) => a - b)
      const sum = sorted.reduce((a, b) => a + b, 0)
      const at = p => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] : 0)
      return {
        frames: sorted.length,
        avgMs: sorted.length ? Math.round((sum / sorted.length) * 10) / 10 : 0,
        p50Ms: Math.round(at(0.5) * 10) / 10,
        p95Ms: Math.round(at(0.95) * 10) / 10,
        maxMs: Math.round((sorted.length ? sorted[sorted.length - 1] : 0) * 10) / 10,
      }
    }
    return { longTaskObserver: !window.__perfLongTaskError, longTaskError: window.__perfLongTaskError || null }
  })()`)
  result.ui.perfHelpers = perfHelpers

  const metricsSnapshot = async () => {
    const perf = await cdp.send('Performance.getMetrics')
    const map = Object.fromEntries((perf.metrics ?? []).map(entry => [entry.name, entry.value]))
    return {
      nodes: map.Nodes ?? null,
      eventListeners: map.JSEventListeners ?? null,
      documents: map.Documents ?? null,
      layoutCount: map.LayoutCount ?? null,
      recalcStyleCount: map.RecalcStyleCount ?? null,
      scriptDurationMs: round((map.ScriptDuration ?? 0) * 1000, 1),
      layoutDurationMs: round((map.LayoutDuration ?? 0) * 1000, 1),
      recalcStyleDurationMs: round((map.RecalcStyleDuration ?? 0) * 1000, 1),
      taskDurationMs: round((map.TaskDuration ?? 0) * 1000, 1),
      jsHeapUsedMB: round((map.JSHeapUsedSize ?? 0) / 1048576, 2),
      jsHeapTotalMB: round((map.JSHeapTotalSize ?? 0) / 1048576, 2),
    }
  }
  const diffMetrics = (before, after) => {
    if (!before || !after) return null
    const delta = {}
    for (const key of Object.keys(after)) {
      if (typeof after[key] !== 'number' || typeof before[key] !== 'number') continue
      const isCount = ['nodes', 'eventListeners', 'documents', 'layoutCount', 'recalcStyleCount'].includes(key)
      delta[key] = round(after[key] - before[key], isCount ? 0 : 1)
    }
    return delta
  }
  const domStats = () =>
    cdp.evaluate(`(() => {
      const transcript = document.getElementById('transcript')
      return {
        totalNodes: document.querySelectorAll('*').length,
        transcriptChildren: transcript ? transcript.childElementCount : 0,
        turnDots: document.querySelectorAll('#turn-dots .turn-dot').length,
        fileNodes: document.querySelectorAll('#file-tree .file-node').length,
      }
    })()`)

  // ---- Idle baseline + control channel ----
  await sleep(800)
  const token = readFileSync(join(root, 'data', 'token'), 'utf8').trim()
  gw = new GatewayClient(port, token)
  await gw.connect()

  result.ui.idle = {
    dom: await domStats(),
    metrics: await metricsSnapshot(),
  }
  result.memory.idle = sampleProcesses(shellPid, cleanupPatterns())

  // ---- Gateway WS RPC latencies ----
  const listMs = []
  for (let i = 0; i < 5; i++) listMs.push((await gw.request('session.list')).ms)
  const loadMs = []
  let largeLoadMeta = null
  for (let i = 0; i < 5; i++) {
    const response = await gw.request('session.load', { sessionId: LARGE_SESSION_ID })
    loadMs.push(response.ms)
    if (!largeLoadMeta) largeLoadMeta = { events: response.data?.events?.length ?? null, trimmed: response.data?.trimmed ?? null }
  }
  const treeMs = []
  for (let i = 0; i < 5; i++) treeMs.push((await gw.request('workspace.tree', { sessionId: LARGE_SESSION_ID })).ms)
  result.gateway.ws = {
    sessionList: summarize(listMs),
    sessionLoadLarge: summarize(loadMs),
    largeSessionLoad: largeLoadMeta,
    workspaceTree500: summarize(treeMs),
  }

  // ---- UI: large session load (cold + warm) ----
  const measureOpen = targetId =>
    cdp.evaluate(`(async () => {
      window.__perfResetLongTasks()
      const t0 = performance.now()
      await window.ZhixuLingUI.openSession(${JSON.stringify(targetId)})
      const opened = performance.now()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return {
        openMs: Math.round((opened - t0) * 10) / 10,
        openAndPaintMs: Math.round((performance.now() - t0) * 10) / 10,
        longTasks: window.__perfTakeLongTasks(),
        dom: (() => {
          const transcript = document.getElementById('transcript')
          return {
            totalNodes: document.querySelectorAll('*').length,
            transcriptChildren: transcript ? transcript.childElementCount : 0,
            turnDots: document.querySelectorAll('#turn-dots .turn-dot').length,
          }
        })(),
        trimmedNotice: (() => { const text = document.getElementById('transcript-wrap')?.textContent || ''; return text.includes('还有更早的消息未显示') || text.includes('仅显示最近') })(),
      }
    })()`)

  const cold = await measureOpen(LARGE_SESSION_ID)
  await cdp.evaluate(`window.ZhixuLingUI.openSession(${JSON.stringify(SMALL_SESSION_ID)})`)
  const warm = await measureOpen(LARGE_SESSION_ID)
  if (!warm.dom || warm.dom.transcriptChildren < 100 || warm.dom.turnDots < 50) {
    throw new Error(`large session fixture did not render as expected: ${JSON.stringify(warm.dom)}`)
  }
  result.ui.sessionLoadLarge = { cold, warm }
  result.ui.afterLargeMetrics = await metricsSnapshot()
  result.memory.afterLargeSession = sampleProcesses(shellPid, cleanupPatterns())

  // ---- UI: file tree with 500 entries ----
  result.ui.fileTree = await cdp.evaluate(`(async () => {
    window.__perfResetLongTasks()
    const t0 = performance.now()
    document.getElementById('tab-files').click()
    while (performance.now() - t0 < 8000) {
      if (document.querySelectorAll('#file-tree .file-node').length >= 400) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const elapsed = performance.now() - t0
    document.getElementById('tab-sessions').click()
    return {
      clickToRenderMs: Math.round(elapsed * 10) / 10,
      fileNodes: document.querySelectorAll('#file-tree .file-node').length,
      longTasks: window.__perfTakeLongTasks(),
      totalNodes: document.querySelectorAll('*').length,
    }
  })()`)

  // ---- UI: settings modal open ----
  result.ui.settingsOpen = await cdp.evaluate(`(async () => {
    window.__perfResetLongTasks()
    const t0 = performance.now()
    document.getElementById('settings-btn').click()
    while (performance.now() - t0 < 3000) {
      if (document.getElementById('settings-layer')?.hidden === false) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const elapsed = performance.now() - t0
    const visible = document.getElementById('settings-layer')?.hidden === false
    document.getElementById('settings-cancel')?.click()
    return {
      openMs: Math.round(elapsed * 10) / 10,
      visible,
      longTasks: window.__perfTakeLongTasks(),
    }
  })()`)

  // ---- UI: streaming render with fake ACP bursts ----
  const created = await gw.request('session.create', { workspace })
  const createdRaw = JSON.stringify(created.data ?? {})
  const createdId = createdRaw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0]
  if (!createdId) throw new Error(`could not find session id in session.create response: ${createdRaw.slice(0, 200)}`)
  await cdp.evaluate(`window.ZhixuLingUI.openSession(${JSON.stringify(createdId)})`)
  // Warm up upstream so the measured prompts reuse an already-started fake ACP process.
  await gw.request('session.prompt', { sessionId: createdId, text: 'STREAM:10' })
  await sleep(300)

  result.ui.streaming = []
  for (const count of STREAM_COUNTS) {
    const beforeMetrics = await metricsSnapshot()
    await cdp.evaluate(`(() => { window.__perfResetLongTasks(); window.__perfStartFrames(); return true })()`)
    const promptStart = performance.now()
    const promptResult = await gw.request('session.prompt', { sessionId: createdId, text: `STREAM:${count}` }, 120_000)
    const promptRpcMs = promptResult.ms
    const ui = await cdp.evaluate(`(async () => {
      const target = '基线流式段 ${count - 1}：'
      const t0 = performance.now()
      let reached = false
      while (performance.now() - t0 < 30_000) {
        const text = document.getElementById('transcript')?.textContent || ''
        if (text.includes(target)) { reached = true; break }
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      await new Promise(resolve => setTimeout(resolve, 60))
      const frames = window.__perfStopFrames()
      return {
        reachedLastChunk: reached,
        settleMs: Math.round((performance.now() - t0) * 10) / 10,
        frames,
        longTasks: window.__perfTakeLongTasks(),
        dom: (() => {
          const transcript = document.getElementById('transcript')
          return {
            totalNodes: document.querySelectorAll('*').length,
            transcriptChildren: transcript ? transcript.childElementCount : 0,
            transcriptTextLength: transcript ? transcript.textContent.length : 0,
          }
        })(),
      }
    })()`)
    const afterMetrics = await metricsSnapshot()
    result.ui.streaming.push({
      chunks: count,
      promptRpcMs: round(promptRpcMs, 1),
      wallMs: round(performance.now() - promptStart, 1),
      ui,
      metricsDelta: diffMetrics(beforeMetrics, afterMetrics),
    })
  }
  result.memory.afterStreaming = sampleProcesses(shellPid, cleanupPatterns())

  // ---- Knowledge index + search latency ----
  const statusBefore = await gw.request('knowledge.status')
  const reindex = await gw.request('knowledge.reindex', { force: true }, 180_000)
  const statusAfter = await gw.request('knowledge.status')
  const queries = [
    '基线术语7', '基线术语23', '基线术语42', '基线术语65', '基线术语88', '基线术语101', '基线术语119',
    '审批 超时 拒绝', '知识库 索引 重建', '文件树 编辑 保存', '备份 用户数据 脚本', '模型 价格 峰谷',
    '会话 搜索 导出', '智者 整理 提示词', '影子策略 静态提示', '冷启动 摘要 注入', '权限 审计 日志',
    'flow chart', 'model pricing', 'baseline note',
  ]
  const searchMs = []
  let totalHits = 0
  for (let roundIdx = 0; roundIdx < 2; roundIdx++) {
    for (const query of queries) {
      const response = await gw.request('knowledge.search', { query, limit: 10 })
      searchMs.push(response.ms)
      totalHits += Number(response.data?.total ?? 0)
    }
  }
  const status = statusAfter.data ?? {}
  result.gateway.knowledge = {
    statusBeforeMs: round(statusBefore.ms, 1),
    reindexMs: round(reindex.ms, 1),
    statusAfterMs: round(statusAfter.ms, 1),
    searchLatency: summarize(searchMs),
    queries: queries.length * 2,
    averageHits: round(totalHits / (queries.length * 2), 1),
    indexStats: {
      sessions: status.sessions ?? status.indexedSessions ?? null,
      documents: status.documents ?? null,
      chunks: status.chunks ?? status.indexedChunks ?? null,
      semantic: status.semantic ?? status.semanticState ?? null,
    },
  }
  result.memory.afterKnowledge = sampleProcesses(shellPid, cleanupPatterns())

  // ---- Final summary & output ----
  const summaryLines = []
  summaryLines.push(`startup: health ${result.startup.healthReadyMs}ms / CDP target ${result.startup.cdpPageTargetAtMs}ms / UI ready ${result.startup.uiReadyAtMs}ms`)
  summaryLines.push(`idle DOM: ${result.ui.idle.dom.totalNodes} nodes, ${result.ui.idle.metrics.eventListeners} listeners, heap ${result.ui.idle.metrics.jsHeapUsedMB}MB`)
  summaryLines.push(`large session (${largeLoadMeta?.events ?? '?'} loaded, trimmed=${largeLoadMeta?.trimmed}): cold ${cold.openAndPaintMs}ms (open ${cold.openMs}ms), warm ${warm.openAndPaintMs}ms (open ${warm.openMs}ms); DOM ${warm.dom.totalNodes} nodes, transcript blocks ${warm.dom.transcriptChildren}, turn dots ${warm.dom.turnDots}`)
  summaryLines.push(`file tree 500: ${result.ui.fileTree.clickToRenderMs}ms, nodes ${result.ui.fileTree.fileNodes}, long tasks ${result.ui.fileTree.longTasks.length}`)
  summaryLines.push(`settings open: ${result.ui.settingsOpen.openMs}ms`)
  for (const item of result.ui.streaming) {
    const longest = Math.max(0, ...item.ui.longTasks.map(t => t.duration))
    const totalLong = item.ui.longTasks.reduce((a, t) => a + t.duration, 0)
    summaryLines.push(`stream ${item.chunks} chunks: promptRPC ${item.promptRpcMs}ms, UI wall ${item.wallMs}ms (task +${item.metricsDelta?.taskDurationMs}ms, layout +${item.metricsDelta?.layoutDurationMs}ms), frames p50 ${item.ui.frames?.p50Ms}ms p95 ${item.ui.frames?.p95Ms}ms max ${item.ui.frames?.maxMs}ms, DOM ${item.ui.dom.totalNodes}`)
  }
  summaryLines.push(`gateway WS: session.list p50 ${result.gateway.ws.sessionList?.p50Ms}ms, session.load p50 ${result.gateway.ws.sessionLoadLarge?.p50Ms}ms, tree p50 ${result.gateway.ws.workspaceTree500?.p50Ms}ms`)
  summaryLines.push(`knowledge: reindex ${result.gateway.knowledge.reindexMs}ms, search p50 ${result.gateway.knowledge.searchLatency?.p50Ms}ms p95 ${result.gateway.knowledge.searchLatency?.p95Ms}ms (${result.gateway.knowledge.queries} queries, avg hits ${result.gateway.knowledge.averageHits})`)
  summaryLines.push(`memory: idle ${result.memory.idle?.totalMB}MB (webview2 ${result.memory.idle?.webview2MB}MB) -> after stream ${result.memory.afterStreaming?.totalMB}MB -> after knowledge ${result.memory.afterKnowledge?.totalMB}MB`)

  result.summary = summaryLines
  if (outFile) {
    mkdirSync(dirname(outFile), { recursive: true })
    writeFileSync(outFile, JSON.stringify(result, null, 2))
  }
  for (const line of summaryLines) console.log(`[perf] ${line}`)
  if (outFile) console.log(`[perf] raw result: ${outFile}`)
} catch (error) {
  console.error(`[perf] failed: ${error.stack || error.message}`)
  for (const file of ['desktop-shell.log', 'desktop-gateway.log']) {
    const path = join(root, 'data', file)
    if (existsSync(path)) {
      const tail = readFileSync(path, 'utf8').split('\n').slice(-12).join('\n')
      console.error(`[perf] --- ${file} tail ---\n${tail}`)
    }
  }
  process.exitCode = 1
} finally {
  try {
    gw?.close()
  } catch {}
  try {
    cdp?.close()
  } catch {}
  try {
    if (shellPid) killApp(shellPid, cleanupPatterns())
  } catch {}
  if (!keep) {
    await sleep(300)
    try {
      rmSync(workDir, { recursive: true, force: true })
    } catch {}
  }
}
