#!/usr/bin/env node
/**
 * 已安装/运行中智灵的前端热刷新小工具。
 *
 * 只通过本机认证 WS 发送 `ui.reload`：网关在空闲时向所有已认证窗口广播刷新事件。
 * 不重启网关、不替换文件；文件同步由 sync-installed.ps1 -WebOnly 完成。
 *
 * 用法：
 *   node scripts/reload-ui.mjs [--user-root <dir>] [--port <n>] [--token-file <file>]
 *
 * 退出码：0 已送达；2 参数/超时/连接失败；3 网关拒绝（例如有活动轮次）。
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
    timeoutMs: Number(process.env.ZHIXU_RELOAD_TIMEOUT_MS || 10_000),
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const inline = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : ''
    const next = () => (arg.includes('=') ? inline : (argv[++i] ?? ''))
    if (arg === '--user-root' || arg.startsWith('--user-root=')) args.userRoot = next()
    else if (arg === '--port' || arg.startsWith('--port=')) args.port = next()
    else if (arg === '--token-file' || arg.startsWith('--token-file=')) args.tokenFile = next()
    else if (arg === '--timeout-ms' || arg.startsWith('--timeout-ms=')) args.timeoutMs = Number(next())
    else if (arg === '--help' || arg === '-h') {
      console.log('用法：node scripts/reload-ui.mjs [--user-root <dir>] [--port <n>] [--token-file <file>]')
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

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const configPath = join(args.userRoot, 'config.json')
  const config = readJsonIfExists(configPath)
  const port = Number(args.port || config.port || 8787)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`非法端口：${port}`)
  const tokenFile = resolveTokenFile(args.userRoot, config, args.tokenFile)
  if (!existsSync(tokenFile)) throw new Error(`访问令牌文件不存在：${tokenFile}`)
  const token = readFileSync(tokenFile, 'utf8').trim()
  if (!token) throw new Error(`访问令牌为空：${tokenFile}`)

  // 安装树和仓库都带生产依赖 ws；用 createRequire 从程序根解析，避免依赖调用方 cwd。
  const requireFromApp = createRequire(join(appRoot, 'package.json'))
  const WebSocket = requireFromApp('ws')
  const reqId = `reload-ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

  await new Promise((resolvePromise, rejectPromise) => {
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
    const timer = setTimeout(() => finish(new Error(`等待网关 ui.reload 结果超时（${args.timeoutMs}ms）`)), args.timeoutMs)
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })))
    ws.on('message', raw => {
      let msg
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (msg.type === 'hello') {
        ws.send(JSON.stringify({ type: 'ui.reload', reqId }))
        return
      }
      if (msg.type === 'result' && msg.reqId === reqId) {
        if (msg.ok) {
          console.log(JSON.stringify({ ok: true, method: 'ui.reload', data: msg.data ?? null }))
          finish(null)
        } else {
          const error = new Error(msg.error?.message || 'ui.reload 被网关拒绝')
          error.code = msg.error?.code || 'reload_rejected'
          finish(error)
        }
      }
    })
    ws.on('error', error => finish(error))
  })
}

main().catch(error => {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  console.error(JSON.stringify({ ok: false, code: code || 'reload_ui_failed', error: error instanceof Error ? error.message : String(error) }))
  process.exit(code === 'session_busy' ? 3 : 1)
})
