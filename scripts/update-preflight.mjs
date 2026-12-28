#!/usr/bin/env node
/**
 * 已安装/运行中智灵的重启前预检小工具。
 *
 * 通过本机认证 WS 调用只读 `update.preflight`，报告是否仍有活动轮次。
 * `--wait` 时轮询到空闲或等待超时，供 sync-installed.ps1 -WaitForIdle 在关闭应用前安全等待。
 *
 * 用法：
 *   node scripts/update-preflight.mjs [--user-root <dir>] [--port <n>] [--token-file <file>]
 *     [--wait] [--wait-timeout-ms <ms>] [--interval-ms <ms>] [--timeout-ms <ms>]
 *
 * 退出码：0 可重启/已空闲；2 参数错误；3 有活动轮次或等待超时；1 其他错误。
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
    timeoutMs: Number(process.env.ZHIXU_PREFLIGHT_TIMEOUT_MS || 10_000),
    wait: false,
    waitTimeoutMs: Number(process.env.ZHIXU_PREFLIGHT_WAIT_TIMEOUT_MS || 15 * 60_000),
    intervalMs: Number(process.env.ZHIXU_PREFLIGHT_INTERVAL_MS || 2_000),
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
      console.log('用法：node scripts/update-preflight.mjs [--user-root <dir>] [--wait] [--wait-timeout-ms <ms>]')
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
  if (!Number.isFinite(args.waitTimeoutMs) || args.waitTimeoutMs <= 0) args.waitTimeoutMs = 15 * 60_000
  if (!Number.isFinite(args.intervalMs) || args.intervalMs <= 0) args.intervalMs = 2_000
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

async function preflightOnce(args) {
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
  const reqId = `update-preflight-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

  return await new Promise((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      origin: `http://127.0.0.1:${port}`,
    })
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
      () => finish(new Error(`等待网关 update.preflight 结果超时（${args.timeoutMs}ms）`)),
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
        ws.send(JSON.stringify({ type: 'update.preflight', reqId }))
        return
      }
      if (msg.type === 'result' && msg.reqId === reqId) {
        if (msg.ok) finish(null, msg.data ?? null)
        else finish(new Error(msg.error?.message || 'update.preflight 被网关拒绝'))
      }
    })
    ws.on('error', error => finish(error))
  })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const startedAt = Date.now()
  let attempt = 0

  while (true) {
    attempt += 1
    let data
    try {
      data = await preflightOnce(args)
    } catch (error) {
      if (!args.wait || Date.now() - startedAt >= args.waitTimeoutMs) throw error
      const delay = Math.min(args.intervalMs, Math.max(0, args.waitTimeoutMs - (Date.now() - startedAt)))
      console.error(JSON.stringify({ ok: false, code: 'preflight_retry', attempt, error: error instanceof Error ? error.message : String(error), retryInMs: delay }))
      await sleep(delay)
      continue
    }

    if (!data.busy) {
      console.log(JSON.stringify({ ok: true, method: 'update.preflight', attempt, data }))
      return
    }

    const elapsed = Date.now() - startedAt
    if (!args.wait || elapsed >= args.waitTimeoutMs) {
      const error = new Error(`仍有 ${data.runningCount} 个会话正在运行，已达到等待上限`)
      error.code = 'session_busy'
      error.data = data
      throw error
    }

    const delay = Math.min(args.intervalMs, args.waitTimeoutMs - elapsed)
    console.error(JSON.stringify({
      ok: false,
      code: 'session_busy',
      waiting: true,
      attempt,
      runningCount: data.runningCount,
      runningSessions: data.runningSessions,
      nextPollInMs: delay,
    }))
    await sleep(delay)
  }
}

main().catch(error => {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  const payload = {
    ok: false,
    code: code || 'update_preflight_failed',
    error: error instanceof Error ? error.message : String(error),
  }
  if (error && typeof error === 'object' && 'data' in error) payload.data = error.data
  console.error(JSON.stringify(payload))
  process.exit(code === 'session_busy' ? 3 : 1)
})
