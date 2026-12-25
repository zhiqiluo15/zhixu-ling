#!/usr/bin/env node
// 智序 M4 评测运行器：对照臂 core / smart / full × 任务集，直接通过 ACP 驱动智序，收集指标并生成报告。
// 用法：node zhixu/eval/run-eval.mjs --out <结果目录> [--arms core,smart,full] [--tasks id1,id2] [--model deepseek-v4-flash] [--route provider/model] [--repeat 1]
// 真实 Key：优先使用环境变量 DEEPSEEK_API_KEY；否则运行时从 ZHIXU_ENV_FILE 或仓库上级目录 .env 读取 DEEPSEEK_API_KEY（兼容旧 DEEPSEEK_VM_TEST_API_KEY），五家厂商 Key 仅按名读取注入子进程，不打印、不落盘。
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TASKS } from './tasks.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const HARNESS_ROOT = resolve(HERE, '..', '..')
const ZHIXU = join(HARNESS_ROOT, 'zhixu', 'cli', 'bin', 'zhixu.mjs')
// 评测工作区放仓库外（优先 T 盘），避免临时文件污染被评测仓库的 git 状态与 repo_survey 统计。
const WORK_ROOT = process.env.ZHIXU_EVAL_WORK_ROOT
  ?? (process.platform === 'win32' && existsSync('T:\\') ? 'T:\\zhixu-tmp\\eval' : join(tmpdir(), 'zhixu-eval'))

const ARMS = {
  core: { label: 'core（核心工具，无能力层）', overlay: '- id: zhixu-capabilities\n  disabled: true\n', preload: [] },
  smart: { label: 'smart（核心工具 + 能力入口指针 + use_capability，按需加载）', overlay: null, preload: [] },
  full: { label: 'full（全量预加载，schema 全开）', overlay: '- id: zhixu-capabilities\n  config:\n    mode: full\n', preload: ['web', 'skills', 'browser', 'subagents', 'repo-survey', 'everything', 'local-model'] },
}

function parseArgs(argv) {
  const opts = {
    arms: Object.keys(ARMS),
    tasks: TASKS.map(task => task.id),
    model: null,
    route: null,
    out: join(HERE, 'results'),
    repeat: 1,
    timeoutMs: 150000,
    keep: false,
    extraPatches: [],
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--arms') opts.arms = argv[++i].split(',').map(s => s.trim()).filter(Boolean)
    else if (arg === '--tasks') opts.tasks = argv[++i].split(',').map(s => s.trim()).filter(Boolean)
    else if (arg === '--model') opts.model = argv[++i]
    else if (arg === '--route') opts.route = argv[++i]
    else if (arg === '--out') opts.out = argv[++i]
    else if (arg === '--repeat') opts.repeat = Number(argv[++i]) || 1
    else if (arg === '--timeout') opts.timeoutMs = Number(argv[++i]) || opts.timeoutMs
    else if (arg === '--extra-patch') opts.extraPatches.push(argv[++i])
    else if (arg === '--keep') opts.keep = true
  }
  for (const arm of opts.arms) if (!(arm in ARMS)) throw new Error(`unknown arm: ${arm}`)
  for (const id of opts.tasks) if (!TASKS.some(task => task.id === id)) throw new Error(`unknown task: ${id}`)
  return opts
}

function envCandidatePaths() {
  return [process.env.ZHIXU_ENV_FILE, join(HARNESS_ROOT, '..', '.env'), join(HARNESS_ROOT, '.env')].filter(Boolean)
}

function loadApiKey() {
  const fromEnv = process.env.DEEPSEEK_API_KEY?.trim()
  if (fromEnv) return fromEnv
  for (const envPath of envCandidatePaths()) {
    if (!existsSync(envPath)) continue
    const lines = readFileSync(envPath, 'utf8').split(/\r?\n/)
    for (const name of ['DEEPSEEK_API_KEY', 'DEEPSEEK_VM_TEST_API_KEY']) {
      const pattern = new RegExp(`^\\s*${name}\\s*=(.*)$`)
      for (const line of lines) {
        const match = pattern.exec(line)
        if (!match) continue
        const value = match[1].trim().replace(/^["']|["']$/g, '')
        if (value) return value
      }
    }
  }
  throw new Error('missing API key: set DEEPSEEK_API_KEY in environment or place it in ../.env (or set ZHIXU_ENV_FILE)')
}

function loadProviderEnv() {
  const env = {}
  for (const envPath of envCandidatePaths()) {
    if (!existsSync(envPath)) continue
    for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const match = /^\s*(DEEPSEEK_API_KEY|MINIMAX_API_KEY|GLM_API_KEY|KIMI_API_KEY|TENCENT_API_KEY)\s*=(.*)$/.exec(line)
      if (!match || env[match[1]] !== undefined) continue
      const value = match[2].trim().replace(/^["']|["']$/g, '')
      if (value) env[match[1]] = value
    }
  }
  return env
}

function parseRoute(opts) {
  const raw = opts.route ?? (opts.model && opts.model.includes('/') ? opts.model : null)
  if (!raw) return null
  const index = raw.indexOf('/')
  if (index <= 0 || index === raw.length - 1) throw new Error(`invalid --route (expected provider/model): ${raw}`)
  return { provider: raw.slice(0, index), model: raw.slice(index + 1) }
}

function loadPricing() {
  for (const path of [process.env.ZHIXU_LING_PRICING, join(HARNESS_ROOT, '..', 'zhixu-ling', 'pricing.json')].filter(Boolean)) {
    if (existsSync(path)) {
      try { return JSON.parse(readFileSync(path, 'utf8')) } catch {}
    }
  }
  return null
}

function canonicalModel(model) {
  if (typeof model !== 'string') return undefined
  if (model === 'deepseek-v4-flash') return 'deepseek-flash'
  return model
}

function isPeak(at, table) {
  const peak = table?.peak
  if (!peak) return false
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(at))
  const weekday = parts.find(part => part.type === 'weekday')?.value
  const hour = Number(parts.find(part => part.type === 'hour')?.value ?? 0)
  const minute = Number(parts.find(part => part.type === 'minute')?.value ?? 0)
  if (!Array.isArray(peak.weekdays) || !peak.weekdays.includes(weekday)) return false
  const minutes = hour * 60 + minute
  return Array.isArray(peak.windows) && peak.windows.some(window => {
    const match = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(window)
    if (!match) return false
    const start = Number(match[1]) * 60 + Number(match[2])
    const end = Number(match[3]) * 60 + Number(match[4])
    return minutes >= start && minutes < end
  })
}

function costYuan(model, usage, table, at = Date.now()) {
  const key = canonicalModel(model)
  const entries = table?.models?.[key]
  if (!Array.isArray(entries)) return null
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(at))
  const entry = entries.filter(item => item.effectiveFrom <= date).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0]
  if (!entry) return null
  const band = isPeak(at, table) ? entry.peak : entry.offPeak
  const cacheHit = usage.cacheReadTokens
  const cacheMiss = usage.inputTokens + usage.cacheWriteTokens
  return (cacheHit * band.cacheHit + cacheMiss * band.cacheMiss + usage.outputTokens * band.output) / 1_000_000
}

function extractText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const item of content) {
    if (typeof item?.text === 'string') parts.push(item.text)
    else if (item?.content && typeof item.content.text === 'string') parts.push(item.content.text)
  }
  return parts.join('\n')
}

function parseArgsJson(value) {
  if (value && typeof value === 'object') return value
  if (typeof value !== 'string') return null
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function truncateText(value, max) {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
  return text.length <= max ? text : `${text.slice(0, max)}…(+${text.length - max} chars)`
}

/** 失败、异常、保护拦截、多工具/慢运行自动留存可复盘轨迹到 <out>/traces/<runId>.json。 */
function saveAnomalyTrace(result, state, opts) {
  const reasons = []
  if (result.error) reasons.push('error')
  if (!result.pass) reasons.push('fail')
  if ((result.guardTrips ?? 0) > 0) reasons.push('guard')
  if ((result.toolCalls ?? 0) > 15) reasons.push('many_tools')
  if ((result.failedToolCalls ?? 0) > 1) reasons.push('many_failed')
  if ((result.e2eMs ?? 0) > 60000) reasons.push('slow')
  if (reasons.length === 0) return null
  const traceDir = join(resolve(opts.out), 'traces')
  mkdirSync(traceDir, { recursive: true })
  const trace = {
    runId: result.runId,
    taskId: result.taskId,
    arm: result.arm,
    anomalyReasons: reasons,
    pass: result.pass,
    error: result.error,
    detail: result.detail,
    ttftMs: result.ttftMs,
    e2eMs: result.e2eMs,
    turnCount: result.turnCount,
    toolCalls: result.toolCalls,
    failedToolCalls: result.failedToolCalls,
    unknownToolErrors: result.unknownToolErrors,
    guardTrips: result.guardTrips,
    compactionEvents: result.compactionEvents,
    loadedPacks: result.loadedPacks,
    usage: result.usage,
    costYuan: result.costYuan,
    toolTrace: state.toolCalls.map(call => ({
      name: call.name,
      status: call.status,
      input: truncateText(typeof call.input === 'string' ? call.input : JSON.stringify(call.input), 1200),
      result: truncateText(call.resultText, 2000),
    })),
    finalText: truncateText(result.finalText, 4000),
    stderrTail: result.stderrTail,
    savedAt: new Date().toISOString(),
  }
  const tracePath = join(traceDir, `${result.runId}.json`)
  writeFileSync(tracePath, JSON.stringify(trace, null, 2) + '\n', 'utf8')
  return tracePath
}

async function runOne(task, armName, arm, opts, apiKey, pricing, providerEnv = {}) {
  const runId = `${task.id}__${armName}__${Date.now().toString(36)}`
  mkdirSync(WORK_ROOT, { recursive: true })
  // 短目录名：避免任务 id + 工作区路径在 DSH 会话日志路径里重复叠加，触发 Windows MAX_PATH(260) ENOENT。
  const runDir = mkdtempSync(join(WORK_ROOT, 'r-'))
  const workspace = join(runDir, 'ws')
  const runHome = join(runDir, 'dsh-home')
  const runTmp = join(runDir, 'tmp')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(runTmp, { recursive: true })
  task.setup(workspace)

  const args = [ZHIXU, '--profile', 'acp']
  if (arm.overlay) {
    const overlayPath = join(runDir, 'arm.patch.yml')
    writeFileSync(overlayPath, arm.overlay, 'utf8')
    args.push('--patch', overlayPath)
  }
  if (task.overlay) {
    const overlayPath = join(runDir, 'task.patch.yml')
    writeFileSync(overlayPath, task.overlay, 'utf8')
    args.push('--patch', overlayPath)
  }
  for (const patchFile of opts.extraPatches ?? []) args.push('--patch', resolve(patchFile))

  const child = spawn(process.execPath, args, {
    cwd: workspace,
    env: {
      ...process.env,
      ...providerEnv,
      DEEPSEEK_API_KEY: apiKey,
      DSH_HOME: runHome,
      DSH_PERMISSION_MODE: 'workspace-write',
      TEMP: runTmp,
      TMP: runTmp,
      TMPDIR: runTmp,
      ...(task.env ?? {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000) })
  child.stdout.setEncoding('utf8')

  let nextId = 1
  const pending = new Map()
  let buffer = ''
  const state = {
    promptStart: 0,
    ttftMs: null,
    activityMs: null,
    finalText: '',
    text: '',
    toolCalls: [],
    toolById: new Map(),
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    usageSteps: 0,
    provider: null,
    model: null,
    tokensPerSecond: [],
    approvalRequests: 0,
    loadedPacks: new Set(),
    unknownToolErrors: 0,
    guardTrips: 0,
    extEvents: 0,
    usageEvents: 0,
    compactionEvents: 0,
    usageSeries: [],
  }

  const send = obj => child.stdin.write(JSON.stringify(obj) + '\n')
  const request = (method, params, timeoutMs = opts.timeoutMs) => new Promise((resolvePromise, reject) => {
    const id = nextId++
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`timeout waiting for ${method}`))
    }, timeoutMs)
    pending.set(id, { resolve: resolvePromise, reject, timer })
    send({ jsonrpc: '2.0', id, method, params })
  })

  child.stdout.on('data', chunk => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '')
      buffer = buffer.slice(index + 1)
      if (!line.trim()) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.method === 'session/request_permission') {
        state.approvalRequests += 1
        const options = Array.isArray(msg.params?.options) ? msg.params.options : []
        const allow = options.find(option => option.kind === 'allow_once') ?? options[0]
        send({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'selected', optionId: allow?.optionId ?? 'allow-once' } } })
        continue
      }
      if (msg.method === '_zhixu/session_event') {
        state.extEvents += 1
        const event = msg.params?.event
        if (event?.type === 'usage') {
          state.usageEvents += 1
          const inputTokens = Number(event.inputTokens) || 0
          const outputTokens = Number(event.outputTokens) || 0
          const cacheReadTokens = Number(event.cacheReadTokens) || 0
          const cacheWriteTokens = Number(event.cacheWriteTokens) || 0
          state.usage.inputTokens += inputTokens
          state.usage.outputTokens += outputTokens
          state.usage.cacheReadTokens += cacheReadTokens
          state.usage.cacheWriteTokens += cacheWriteTokens
          state.usageSteps += 1
          state.provider = state.provider ?? event.provider
          state.model = state.model ?? event.model
          state.usageSeries.push({
            turn: typeof event.turn === 'number' ? event.turn : null,
            step: typeof event.step === 'number' ? event.step : null,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            contextInputTokens: inputTokens + cacheReadTokens + cacheWriteTokens,
            loadedPacks: [...state.loadedPacks],
          })
          if (typeof event.tokensPerSecond === 'number' && event.tokensPerSecond > 0) state.tokensPerSecond.push(event.tokensPerSecond)
        } else if (event?.type === 'compaction' || event?.type === 'compaction_error') {
          state.compactionEvents += 1
        }
        continue
      }
      if (msg.method === 'session/update') {
        const update = msg.params?.update
        if (!update) continue
        const now = Date.now()
        if (state.promptStart > 0 && state.activityMs === null
          && ['agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(update.sessionUpdate)) {
          state.activityMs = now - state.promptStart
        }
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          if (state.promptStart > 0 && state.ttftMs === null) state.ttftMs = now - state.promptStart
          state.text += update.content.text
        } else if (update.sessionUpdate === 'agent_thought_chunk' && state.promptStart > 0 && state.ttftMs === null) {
          state.ttftMs = now - state.promptStart
        } else if (update.sessionUpdate === 'tool_call') {
          const call = {
            toolCallId: update.toolCallId,
            name: update.title ?? 'unknown',
            input: update.rawInput ?? null,
            status: update.status ?? 'in_progress',
            resultText: '',
          }
          state.toolCalls.push(call)
          state.toolById.set(call.toolCallId, call)
        } else if (update.sessionUpdate === 'tool_call_update') {
          const call = state.toolById.get(update.toolCallId)
          if (!call) continue
          if (typeof update.status === 'string') call.status = update.status
          call.resultText += extractText(update.content)
          if (!call.guardCounted && /\[zhixu-guard\]/.test(call.resultText)) {
            call.guardCounted = true
            state.guardTrips += 1
          }
          if (update.status === 'failed') {
            if (/UNKNOWN_TOOL|unknown tool|Unknown tool|not registered|未找到工具/i.test(call.resultText)) state.unknownToolErrors += 1
          }
          if (update.status === 'completed' && call.name === 'use_capability') {
            const input = parseArgsJson(call.input)
            if (input && typeof input.name === 'string' && input.unload !== true && /已加载能力/.test(call.resultText)) {
              state.loadedPacks.add(input.name)
            }
          }
        }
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

  const finish = () => {
    try { child.stdin.end() } catch {}
    try { child.kill('SIGKILL') } catch {}
  }

  const result = {
    runId,
    taskId: task.id,
    title: task.title,
    category: task.category,
    arm: armName,
    requiresCapability: task.requiresCapability,
    modelRequested: opts.route ?? opts.model ?? 'default',
    pass: false,
    detail: '',
    error: null,
    ttftMs: null,
    activityMs: null,
    e2eMs: null,
    turnCount: 0,
    compactionEvents: 0,
    guardTrips: 0,
    toolCalls: 0,
    toolNames: [],
    failedToolCalls: 0,
    unknownToolErrors: 0,
    approvalRequests: 0,
    loadedPacks: [],
    capabilityMiss: false,
    firstToolCall: null,
    recoverySuccess: false,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    usageSteps: 0,
    usageSeries: [],
    cacheDrops: [],
    cacheHitRate: null,
    tokensPerSecondAvg: null,
    costYuan: null,
    provider: null,
    model: null,
    finalText: '',
    stderrTail: '',
  }

  try {
    const init = await request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'zhixu-eval', version: '0.1.0' },
      clientCapabilities: {},
    }, 60000)
    if (init?._meta?.zhixu?.protocol !== 1) throw new Error('upstream did not advertise 智序 extension')
    const created = await request('session/new', { cwd: workspace, mcpServers: [] }, 60000)
    const sessionId = created.sessionId
    const route = parseRoute(opts)
    if (route) {
      await request('session/set_config_option', { sessionId, configId: 'model', value: JSON.stringify([route.provider, route.model]) }, 30000)
    } else if (opts.model) {
      await request('session/set_config_option', { sessionId, configId: 'model', value: JSON.stringify([state.provider ?? 'deepseek-official', opts.model]) }, 30000)
    }
    const prompts = Array.isArray(task.turns) && task.turns.length > 0 ? task.turns : [task.prompt]
    result.turnCount = prompts.length
    const turnStart = Date.now()
    for (const promptText of prompts) {
      state.promptStart = Date.now()
      await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: promptText }] }, opts.timeoutMs)
      state.text += '\n'
    }
    result.e2eMs = Date.now() - turnStart
    result.ttftMs = state.ttftMs
    result.activityMs = state.activityMs
    result.compactionEvents = state.compactionEvents
    result.guardTrips = state.guardTrips
    result.finalText = state.text.trim()
    result.toolCalls = state.toolCalls.length
    result.toolNames = state.toolCalls.map(call => call.name)
    result.failedToolCalls = state.toolCalls.filter(call => call.status === 'failed').length
    result.unknownToolErrors = state.unknownToolErrors
    result.approvalRequests = state.approvalRequests
    result.firstToolCall = state.toolCalls[0]?.name ?? null
    const loaded = new Set([...arm.preload, ...state.loadedPacks])
    result.loadedPacks = [...loaded]
    result.capabilityMiss = task.requiresCapability !== null && !loaded.has(task.requiresCapability)
    const verification = task.verify(workspace, {
      finalText: state.text,
      toolCalls: state.toolCalls,
      approvalRequests: state.approvalRequests,
      loadedPacks: loaded,
      usage: state.usage,
      compactionEvents: state.compactionEvents,
    })
    result.pass = verification.pass === true
    result.detail = verification.detail ?? ''
    result.recoverySuccess = result.failedToolCalls > 0 && result.pass
    result.usage = state.usage
    result.usageSteps = state.usageSteps
    result.usageSeries = state.usageSeries
    result.cacheDrops = analyzeCacheDrops(state.usageSeries)
    const contextInput = state.usage.inputTokens + state.usage.cacheReadTokens + state.usage.cacheWriteTokens
    result.cacheHitRate = contextInput > 0 ? state.usage.cacheReadTokens / contextInput : null
    result.tokensPerSecondAvg = state.tokensPerSecond.length > 0
      ? state.tokensPerSecond.reduce((sum, value) => sum + value, 0) / state.tokensPerSecond.length
      : null
    result.provider = state.provider
    result.model = state.model
    result.costYuan = costYuan(state.model ?? opts.model, state.usage, pricing)
    result.stderrTail = stderr.trim().slice(-400)
    await request('session/close', { sessionId }, 5000).catch(() => {})
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error)
    result.stderrTail = stderr.trim().slice(-800)
    result.finalText = state.text
    result.toolCalls = state.toolCalls.length
    result.toolNames = state.toolCalls.map(call => call.name)
    result.failedToolCalls = state.toolCalls.filter(call => call.status === 'failed').length
    result.compactionEvents = state.compactionEvents
    result.guardTrips = state.guardTrips
    result.usage = state.usage
    result.usageSeries = state.usageSeries
    result.cacheDrops = analyzeCacheDrops(state.usageSeries)
  } finally {
    finish()
    await new Promise(resolvePromise => setTimeout(resolvePromise, 300))
    try { saveAnomalyTrace(result, state, opts) } catch {}
    if (!opts.keep) {
      try { rmSync(runDir, { recursive: true, force: true }) } catch {}
    }
  }
  return result
}

/**
 * 从逐步 usage 序列里识别“前缀缓存失效”的步骤：下一步的缓存命中量骤降到上一步上下文的一半以下，
 * 且丢失超过 1000 tokens（典型触发：会话中途装载能力包导致工具 schema 变化、压缩重写历史、换模型）。
 */
function analyzeCacheDrops(series) {
  const drops = []
  for (let i = 1; i < series.length; i += 1) {
    const prev = series[i - 1]
    const cur = series[i]
    if (prev.contextInputTokens < 1000 || cur.contextInputTokens === 0) continue
    if (cur.cacheReadTokens < prev.contextInputTokens * 0.5 && prev.contextInputTokens - cur.cacheReadTokens >= 1000) {
      drops.push({
        index: i,
        turn: cur.turn,
        step: cur.step,
        missTokens: cur.inputTokens,
        prevContextTokens: prev.contextInputTokens,
        cacheReadTokens: cur.cacheReadTokens,
        loadedPacks: cur.loadedPacks,
      })
    }
  }
  return drops
}

function fmtPct(value) {
  return value === null || value === undefined ? '-' : `${(value * 100).toFixed(1)}%`
}

function fmtNum(value, digits = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : '-'
}

function aggregate(runs) {
  const byArm = new Map()
  for (const run of runs) {
    let agg = byArm.get(run.arm)
    if (!agg) {
      agg = {
        arm: run.arm, runs: 0, passes: 0, capabilityTasks: 0, capabilityMisses: 0,
        failedToolCalls: 0, unknownToolErrors: 0, recoverySuccesses: 0, failedRunsWithTools: 0,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        ttft: [], e2e: [], costYuan: 0, costRuns: 0, approvals: 0, steps: 0, compactions: 0, guardTrips: 0,
        cacheDrops: 0, cacheDropMissTokens: 0,
      }
      byArm.set(run.arm, agg)
    }
    agg.runs += 1
    if (run.pass) agg.passes += 1
    if (run.requiresCapability !== null) {
      agg.capabilityTasks += 1
      if (run.capabilityMiss) agg.capabilityMisses += 1
    }
    agg.failedToolCalls += run.failedToolCalls ?? 0
    agg.unknownToolErrors += run.unknownToolErrors ?? 0
    if ((run.failedToolCalls ?? 0) > 0) agg.failedRunsWithTools += 1
    if (run.recoverySuccess) agg.recoverySuccesses += 1
    for (const key of Object.keys(agg.usage)) agg.usage[key] += run.usage?.[key] ?? 0
    if (typeof run.ttftMs === 'number') agg.ttft.push(run.ttftMs)
    if (typeof run.e2eMs === 'number') agg.e2e.push(run.e2eMs)
    if (typeof run.costYuan === 'number') { agg.costYuan += run.costYuan; agg.costRuns += 1 }
    agg.approvals += run.approvalRequests ?? 0
    agg.steps += run.usageSteps ?? 0
    agg.compactions += run.compactionEvents ?? 0
    agg.guardTrips += run.guardTrips ?? 0
    agg.cacheDrops += run.cacheDrops?.length ?? 0
    agg.cacheDropMissTokens += (run.cacheDrops ?? []).reduce((sum, drop) => sum + (drop.missTokens ?? 0), 0)
  }
  const avg = list => list.length > 0 ? list.reduce((sum, value) => sum + value, 0) / list.length : null
  return [...byArm.values()].map(agg => {
    const contextInput = agg.usage.inputTokens + agg.usage.cacheReadTokens + agg.usage.cacheWriteTokens
    return {
      ...agg,
      passRate: agg.runs > 0 ? agg.passes / agg.runs : null,
      capabilityMissRate: agg.capabilityTasks > 0 ? agg.capabilityMisses / agg.capabilityTasks : null,
      recoveryRate: agg.failedRunsWithTools > 0 ? agg.recoverySuccesses / agg.failedRunsWithTools : null,
      cacheHitRate: contextInput > 0 ? agg.usage.cacheReadTokens / contextInput : null,
      avgTtftMs: avg(agg.ttft),
      avgE2eMs: avg(agg.e2e),
      totalCostYuan: agg.costRuns > 0 ? agg.costYuan : null,
    }
  })
}

function renderReport(runs, summaries, opts, meta) {
  const lines = []
  lines.push('# 智序 M4 评测报告')
  lines.push('')
  lines.push(`> 生成时间：${meta.generatedAt}；任务数：${opts.tasks.length}；运行数：${runs.length}；模型请求：${opts.route ?? opts.model ?? '默认（deepseek-v4-flash）'}；重复次数：${opts.repeat}。`)
  lines.push('')
  lines.push('## 1. 对照臂定义')
  lines.push('')
  lines.push('| 臂 | 说明 |')
  lines.push('|---|---|')
  for (const [name, arm] of Object.entries(ARMS)) lines.push(`| ${name} | ${arm.label} |`)
  lines.push('')
  lines.push('## 2. 汇总指标')
  lines.push('')
  lines.push('| 臂 | 通过率 | 能力漏用率（需能力任务） | 工具失败调用 | 未知工具错误 | 失败后恢复率 | 平均 TTFT ms | 平均端到端 ms | 输入 tokens（命中/未命中） | 输出 tokens | 缓存命中率 | 缓存跌落(次/重读 tokens) | 预估费用(元) | 审批次数 | 压缩事件 | 保护拦截 |')
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
  for (const summary of summaries) {
    const avgTtft = summary.avgTtftMs === null ? '-' : fmtNum(summary.avgTtftMs)
    const avgE2e = summary.avgE2eMs === null ? '-' : fmtNum(summary.avgE2eMs)
    lines.push(`| ${summary.arm} | ${fmtPct(summary.passRate)} (${summary.passes}/${summary.runs}) | ${fmtPct(summary.capabilityMissRate)} (${summary.capabilityMisses}/${summary.capabilityTasks}) | ${summary.failedToolCalls} | ${summary.unknownToolErrors} | ${fmtPct(summary.recoveryRate)} (${summary.recoverySuccesses}/${summary.failedRunsWithTools}) | ${avgTtft} | ${avgE2e} | ${summary.usage.cacheReadTokens} / ${summary.usage.inputTokens} | ${summary.usage.outputTokens} | ${fmtPct(summary.cacheHitRate)} | ${summary.cacheDrops} / ${summary.cacheDropMissTokens} | ${summary.totalCostYuan === null ? '-' : fmtNum(summary.totalCostYuan, 4)} | ${summary.approvals} | ${summary.compactions} | ${summary.guardTrips} |`)
  }
  lines.push('')
  lines.push('## 3. 逐任务结果')
  lines.push('')
  lines.push('| 任务 | 类别 | 需要能力 | 臂 | 轮次 | 结果 | 首个工具 | 加载能力包 | 工具调用(失败) | 未知工具 | 审批 | 压缩 | TTFT/端到端 ms | tokens(in/out/cacheR) | 备注 |')
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
  for (const run of runs) {
    lines.push(`| ${run.taskId} | ${run.category} | ${run.requiresCapability ?? '-'} | ${run.arm} | ${run.turnCount ?? 1} | ${run.error ? `错误: ${run.error}` : (run.pass ? 'PASS' : 'FAIL')} | ${run.firstToolCall ?? '-'} | ${run.loadedPacks.join(',') || (run.arm === 'core' ? '（无能力层）' : '-')} | ${run.toolCalls}(${run.failedToolCalls}) | ${run.unknownToolErrors} | ${run.approvalRequests} | ${run.compactionEvents ?? 0} | ${run.ttftMs ?? '-'}/${run.e2eMs ?? '-'} | ${run.usage.inputTokens}/${run.usage.outputTokens}/${run.usage.cacheReadTokens} | ${run.detail}${(run.guardTrips ?? 0) > 0 ? ` guard=${run.guardTrips}` : ''}${run.error ? ` |` : ''} |`)
  }
  lines.push('')
  lines.push('## 4. 指标口径')
  lines.push('')
  lines.push('- **通过率**：任务按 `tasks.mjs` 的文件系统/工具调用事实程序化判定。')
  lines.push('- **能力漏用率**：任务声明需要某能力包（web/skills/subagents），但该运行既未预加载也未曾通过 `use_capability` 成功加载它。core 臂无能力层，必然计入漏用。')
  lines.push('- **未知工具错误**：工具结果文本含 UNKNOWN_TOOL/unknown tool/未找到工具 等。')
  lines.push('- **失败后恢复率**：存在失败工具调用（任意原因）且最终任务通过的比例。')
  lines.push('- **TTFT**：从发送 `session/prompt` 到首个 assistant 文本/思考 chunk 的耗时；端到端为整个 prompt 返回耗时。')
  lines.push('- **tokens/缓存/费用**：来自智序 `_zhixu/session_event` 的 usage 事件累计；费用按 `../zhixu-ling/pricing.json`（或 `ZHIXU_LING_PRICING` 指定路径）的北京时间峰谷估算（缓存写入按未命中价）。')
  lines.push('- **缓存跌落**：由逐步 usage 序列识别——下一步缓存命中量骤降到上一步上下文的一半以下且丢失超过 1000 tokens（典型触发：会话中途装载能力包导致工具 schema 变化、压缩重写历史、换模型）；重读 tokens 为该跌落步的未命中输入。逐步骤明细在 `results.json` 各 run 的 `usageSeries`/`cacheDrops`。')
  lines.push('- **压缩事件**：`_zhixu/session_event` 中 `compaction` / `compaction_error` 事件计数；长上下文任务通过任务 overlay 压低上下文窗口（12000）与压缩阈值触发真实摘要压缩。')
  lines.push('- **保护拦截**：工具结果文本中出现 `[zhixu-guard]` 的调用次数（每轮步数/工具调用预算、连续重复调用、墙钟上限与预算耗尽后的后续拒绝）；失败、保护拦截、多工具/慢运行会自动把逐工具轨迹保存到 `<out>/traces/<runId>.json` 供复盘。')
  lines.push('')
  lines.push('## 5. 本轮边界')
  lines.push('')
  lines.push('- 样本规模有限（`--repeat` 可调）；重复轮次会反转对照臂顺序以平衡先后效应，但各次运行仍是独立会话，provider 前缀缓存随时间和运行顺序波动，跨臂费用/缓存小差异不能直接下结论。')
  lines.push('- 目录粒度消融为 `smart`（极简目录）vs `smart-detailed`（目录含提供工具/风险/权限类/成本）；**不做 Flash/Pro 路由消融**（当前 Flash 既更强又更便宜，默认与评测统一用 Flash）。')
  lines.push('- 浏览器类任务尚未接入（无浏览器能力包）；长上下文任务仅验证“窗口收紧触发压缩 + 跨轮召回”，不代表 1M 原生窗口的边界行为。')
  lines.push('- `plan` 能力包已按“不可用能力不进目录”原则从能力目录/`full` 预加载移除；`full` 臂仍是“预加载全部能力”的 schema 常驻近似。')
  lines.push('')
  return lines.join('\n')
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  parseRoute(opts)
  const apiKey = loadApiKey()
  const providerEnv = loadProviderEnv()
  const pricing = loadPricing()
  const selectedTasks = TASKS.filter(task => opts.tasks.includes(task.id))
  const runs = []
  const total = selectedTasks.length * opts.arms.length * opts.repeat
  let index = 0
  for (let repeatIndex = 0; repeatIndex < opts.repeat; repeatIndex += 1) {
    for (const task of selectedTasks) {
      const armOrder = repeatIndex % 2 === 0 ? opts.arms : [...opts.arms].reverse()
      for (const armName of armOrder) {
        index += 1
        const arm = ARMS[armName]
        process.stdout.write(`[eval ${index}/${total}] ${task.id} × ${armName} ... `)
        const run = await runOne(task, armName, arm, opts, apiKey, pricing, providerEnv)
        run.repeat = repeatIndex
        runs.push(run)
        const tokens = `${run.usage.inputTokens}/${run.usage.outputTokens}/${run.usage.cacheReadTokens}`
        console.log(`${run.error ? `ERROR(${run.error})` : run.pass ? 'PASS' : 'FAIL'} tools=${run.toolCalls} loaded=${run.loadedPacks.join(',') || '-'} tokens=${tokens} ttft=${run.ttftMs ?? '-'}ms e2e=${run.e2eMs ?? '-'}ms${run.detail ? ` (${run.detail})` : ''}`)
      }
    }
  }
  const summaries = aggregate(runs)
  const outDir = resolve(opts.out)
  mkdirSync(outDir, { recursive: true })
  const meta = { generatedAt: new Date().toISOString(), model: opts.route ?? opts.model ?? 'default', arms: opts.arms, tasks: opts.tasks, repeat: opts.repeat }
  writeFileSync(join(outDir, 'results.json'), JSON.stringify({ meta, summaries, runs }, null, 2) + '\n', 'utf8')
  writeFileSync(join(outDir, 'report.md'), renderReport(runs, summaries, opts, meta) + '\n', 'utf8')
  console.log(`[eval] wrote ${join(outDir, 'results.json')} and report.md`)
  for (const summary of summaries) {
    console.log(`[eval] ${summary.arm}: pass=${summary.passes}/${summary.runs} miss=${summary.capabilityMisses}/${summary.capabilityTasks} failedTools=${summary.failedToolCalls} unknownTool=${summary.unknownToolErrors} avgTTFT=${summary.avgTtftMs === null ? '-' : summary.avgTtftMs.toFixed(0)}ms avgE2E=${summary.avgE2eMs === null ? '-' : summary.avgE2eMs.toFixed(0)}ms cost=${summary.totalCostYuan === null ? '-' : summary.totalCostYuan.toFixed(4)}元`)
  }
  // 不再删除整个 WORK_ROOT：每个 runOne 只清理自己的 runDir，避免并发评测互相删掉对方的会话目录。
}

await main()
