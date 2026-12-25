#!/usr/bin/env node
// 智序浏览器桥 native messaging host 入口（由页问/Tabbit/Chrome 经 com.zhixu.browser_bridge 拉起）。
// 忽略浏览器追加的 chrome-extension://<id>/ 与 --parent-window 参数；stdio 是 NM 专用通道。
// 管道鉴权 token 解析顺序：ZHIXU_BRIDGE_TOKEN 环境变量 → ZHIXU_BRIDGE_TOKEN_FILE 指向的文件
// → host 目录下 bridge-host.local.json 的 tokenFile 字段（install.ps1 生成，已 gitignore）。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startBridgeHost, DEFAULT_PIPE_PATH, BRIDGE_PROTOCOL } from './bridge-core.mjs'

const here = dirname(fileURLToPath(import.meta.url))

function resolveAuthToken() {
  if (process.env.ZHIXU_BRIDGE_TOKEN && process.env.ZHIXU_BRIDGE_TOKEN.trim() !== '') {
    return process.env.ZHIXU_BRIDGE_TOKEN.trim()
  }
  const tokenFile = process.env.ZHIXU_BRIDGE_TOKEN_FILE
  if (tokenFile) {
    try { return readFileSync(tokenFile, 'utf8').trim() } catch {}
  }
  try {
    const localConfig = JSON.parse(readFileSync(join(here, 'bridge-host.local.json'), 'utf8'))
    if (typeof localConfig.token === 'string' && localConfig.token !== '') return localConfig.token.trim()
    if (typeof localConfig.tokenFile === 'string' && localConfig.tokenFile !== '') {
      return readFileSync(localConfig.tokenFile, 'utf8').trim()
    }
  } catch {
    // 没有本机配置就是无鉴权模式（仅推荐单测/临时验证）。
  }
  return null
}

const host = await startBridgeHost({
  pipePath: process.env.ZHIXU_BRIDGE_PIPE || DEFAULT_PIPE_PATH,
  authToken: resolveAuthToken() ?? undefined,
})

const stop = () => {
  try { host.shutdown() } catch {}
  setTimeout(() => process.exit(0), 100).unref?.()
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
process.on('disconnect', stop)

process.stdout.on('error', () => stop())
process.stdin.on('error', () => stop())

process.env.ZHIXU_BRIDGE_STARTED_AT = new Date().toISOString()
void BRIDGE_PROTOCOL
