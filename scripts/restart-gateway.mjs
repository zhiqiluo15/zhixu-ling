#!/usr/bin/env node
/**
 * 已安装/运行中智灵的网关原地重启工具。
 *
 * 通过本机认证 WS 发送 `gateway.restart`：网关空闲时先广播 `ui.reload`，再以约定
 * 退出码 42 优雅退出；Rust 桌面壳的看护线程会重新拉起 Node 网关，桌面窗口保持不变。
 *
 * 用法：
 *   node scripts/restart-gateway.mjs [--user-root <dir>] [--port <n>] [--token-file <file>]
 *     [--wait] [--wait-timeout-ms <ms>] [--interval-ms <ms>]
 *
 * 退出码：0 已送达/已等到新网关；3 有活动轮次；1 其他错误。
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const args = {
    userRoot: process.env.ZHIXU_LING_ROOT || process.env.ZHIXU_LING_USER_ROOT || '',
    port: process.env.ZHIXU_PORT || '',
    tokenFile: process.env.ZHIXU_TOKEN_FILE || '',
    timeoutMs: Number(process.env.ZHIXU_RESTART_TIMEOUT_MS || 10_000),
    wait: false,
    waitTimeoutMs: Number(process.env.ZHIXU_RESTART_WAIT_TIMEOUT_MS || 30_000),
    intervalMs: Number(process.env.ZHIXU_RESTART_INTERVAL_MS || 250),
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const inline = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : ''
    const next = () => (arg.includes('=') ? inline : (argv[++i] ?? ''))
    if (arg === '--user-root' || arg.startsWith('--user-root=')) args.userRoot = next()
    else if (arg === '--port' || arg.startsWith('--port=')) args.port = next()
    else if (arg === '--token-file' || arg.startsWith('--token-file=')) args.tokenFile = next()
    else if (arg === '--timeout-ms' || arg.startsWith('--timeout-ms=')) args.timeoutMs = Number(next())
    else if (arg === '--wait') args.wait = true
    else if (arg === '--wait-timeout-ms' || arg.startsWith('--wait-timeout-ms=')) args.waitTimeoutMs = Number(next())
    else if (arg === '--interval-ms' || arg.startsWith('--interval-ms=')) args.intervalMs = Number(next())
    else if (arg === '--help' || arg === '-h') {
      console.log('用法：node scripts/restart-gateway.mjs [--user-root <dir>] [--wait]')
      process.exit(0)
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  if (!args.userRoot) {
    const localAppData = process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '.', 'AppData', 'Local')
    args.userRoot = join(localAppData, 'zhixu-ling')
  }
  args.userRoot = resolve(args.userRoot)
  if (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0) args.timeoutMs = 10_000
  if (!Number.isFinite(args.waitTimeoutMs) || args.waitTimeoutMs <= 0) args.waitTimeoutMs = 30_000
  if (!Number.isFinite(args.intervalMs) || args.intervalMs <= 0) args.intervalMs = 250
  return args
}

function readJsonIfExists(path) {
  if (!existsSync(path)) return {}
  return JSON.parse(readFileSync(path, 'utf8'))
}

function resolveTokenFile(userRoot, config, explicit) {
  if (explicit) return resolve(explicit)
  const dataDirRaw = typeof config.dataDir === 'string' && config.dataDir.trim() ? config.dataDir.trim() : 'data'
  const dataDir = isAbsolute(dataDirRaw) ? dataDirRaw : resolve(userRoot, dataDirRaw)
  return join(dataDir, 'token')
}

function sleep(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

async function requestRestart(args) {
  const configPath = join(args.userRoot, 'config.json')
  const config = readJsonIfExists(configPath)
  const port = Number(args.port || config.port || 8787)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`非法端口：${port}`)
  const tokenFile = resolveTokenFile(args.userRoot, config, args.tokenFile)
  if (!existsSync(tokenFile)) throw new Error(`访问令牌文件不存在：${tokenFile}`)
  const token = readFileSync(tokenFile, 'utf8').trim()
  if (!token) throw new Error(`访问令牌为空：${tokenFile}`)

  const requireFromApp = createRequire(join(appRoot, 'package.json'))
  const WebSocket = requireFromApp('ws')
  const reqId = `gateway-restart-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

  const data = await new Promise((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` })
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { ws.close() } catch { /* already closed */ }
      if (error) rejectPromise(error)
      else resolvePromise(value)
    }
    const timer = setTimeout(
      () => finish(new Error(`等待网关 gateway.restart 结果超时（${args.timeoutMs}ms）`)),
      args.timeoutMs,
    )
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })))
    ws.on('message', raw => {
      let msg
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (msg.type === 'hello') {
        ws.send(JSON.stringify({ type: 'gateway.restart', reqId }))
        return
      }
      if (msg.type === 'result' && msg.reqId === reqId) {
        if (msg.ok) finish(null, { port, data: msg.data ?? null })
        else {
          const error = new Error(msg.error?.message || 'gateway.restart 被网关拒绝')
          error.code = msg.error?.code || 'restart_rejected'
          finish(error)
        }
      }
    })
    ws.on('error', error => finish(error))
  })
  return data
}

async function waitForNewGateway(port, oldPid, args) {
  const deadline = Date.now() + args.waitTimeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    await sleep(args.intervalMs)
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_000) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const health = await response.json()
      if (health.ok && Number.isInteger(health.pid) && health.pid !== oldPid) return health
      lastError = `旧网关仍在运行（pid=${health.pid}）`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
  }
  throw new Error(`等待新网关健康超时（${args.waitTimeoutMs}ms）：${lastError}`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const { port, data } = await requestRestart(args)
  console.log(JSON.stringify({ ok: true, method: 'gateway.restart', data }))
  if (args.wait) {
    if (!Number.isInteger(data?.pid)) throw new Error('gateway.restart 结果缺少旧网关 pid，无法确认进程切换')
    const health = await waitForNewGateway(port, data.pid, args)
    console.log(JSON.stringify({ ok: true, method: 'gateway.restart-ready', data: health }))
  }
}

main().catch(error => {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  console.error(JSON.stringify({
    ok: false,
    code: code || 'gateway_restart_failed',
    error: error instanceof Error ? error.message : String(error),
  }))
  process.exit(code === 'session_busy' ? 3 : 1)
})
