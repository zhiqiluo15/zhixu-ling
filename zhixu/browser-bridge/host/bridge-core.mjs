// 智序浏览器桥 native host 核心（无第三方依赖，可在单测中注入 stdin/stdout/管道路径）。
// 浏览器 ↔ host：Chrome Native Messaging 帧（4 字节小端长度 + UTF-8 JSON）。
// 智序 ↔ host：Windows 命名管道 / Unix domain socket 上的换行分隔 JSON（请求带 id 关联）。
import net from 'node:net'
import { appendFileSync, copyFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { timingSafeEqual } from 'node:crypto'

export const BRIDGE_PROTOCOL = 'zhixu-browser-bridge/1'
export const DEFAULT_PIPE_PATH = process.platform === 'win32'
  ? '\\\\.\\pipe\\zhixu-browser-bridge-v1'
  : join(tmpdir(), 'zhixu-browser-bridge-v1.sock')

/** 编码一条 Native Messaging 帧。 */
export function encodeFrame(message) {
  const json = Buffer.from(JSON.stringify(message), 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32LE(json.length, 0)
  return Buffer.concat([header, json])
}

/**
 * 增量解析 Native Messaging 字节流。
 * @returns {{ buffer: Buffer, messages: object[] }}
 */
export function drainFrames(state, chunk) {
  let buffer = Buffer.concat([state.buffer, chunk])
  const messages = []
  while (buffer.length >= 4) {
    const length = buffer.readUInt32LE(0)
    if (length > 256 * 1024 * 1024) {
      // 256MB 保护：扩展→宿主方向理论上限很大，但本机桥不需要这么大。
      throw new Error(`native message too large: ${length}`)
    }
    if (buffer.length < 4 + length) break
    const body = buffer.subarray(4, 4 + length)
    buffer = buffer.subarray(4 + length)
    try {
      messages.push(JSON.parse(body.toString('utf8')))
    } catch {
      // 单条坏消息不杀宿主；浏览器侧会按超时处理。
    }
  }
  return { buffer, messages }
}

function defaultLog(line) {
  const file = process.env.ZHIXU_BRIDGE_LOG || join(tmpdir(), 'zhixu-browser-bridge-host.log')
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // 日志失败不影响桥接。
  }
}

/**
 * 启动桥宿主。
 * @param {object} options
 * @param {NodeJS.ReadableStream} options.input  浏览器→host 的 NM 字节流（process.stdin）
 * @param {NodeJS.WritableStream} options.output host→浏览器 的 NM 字节流（process.stdout）
 * @param {string} [options.pipePath]
 * @param {(line:string)=>void} [options.log]
 */
export function startBridgeHost(options = {}) {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const pipePath = options.pipePath ?? DEFAULT_PIPE_PATH
  const log = options.log ?? defaultLog
  /** 可选管道握手 token；设置后每个管道客户端第一帧必须是 {type:'hello',token}。 */
  const authToken = typeof options.authToken === 'string' && options.authToken !== '' ? options.authToken : null

  /** @type {Map<string, {socket: net.Socket, cmd: string, screenshotPath?: string, downloadPath?: string, timer: NodeJS.Timeout}>} */
  const pending = new Map()
  let frameState = { buffer: Buffer.alloc(0) }
  let closing = false

  function sendToExtension(message) {
    if (closing) return
    output.write(encodeFrame(message))
  }

  function replyToClient(id, payload) {
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    clearTimeout(entry.timer)
    try {
      entry.socket.write(JSON.stringify(payload) + '\n')
    } catch {
      // 客户端已断开；忽略。
    }
  }

  async function handleExtensionMessage(message) {
    if (!message || typeof message.id !== 'string') return
    const entry = pending.get(message.id)
    if (!entry) return

    // 截图在扩展侧是 dataUrl（可能 >1MB NM host→扩展限制不适用于扩展→host 方向）；
    // 由宿主直接落盘，管道里只回文件元数据。
    if (message.ok && entry.cmd === 'screenshot' && entry.screenshotPath && message.result?.dataUrl) {
      try {
        const match = /^data:image\/png;base64,(.+)$/s.exec(message.result.dataUrl)
        const buffer = Buffer.from(match ? match[1] : message.result.dataUrl, 'base64')
        mkdirSync(dirname(entry.screenshotPath), { recursive: true })
        writeFileSync(entry.screenshotPath, buffer)
        message.result = { path: entry.screenshotPath, bytes: buffer.byteLength }
      } catch (error) {
        message.ok = false
        message.error = `screenshot write failed: ${error instanceof Error ? error.message : String(error)}`
      }
    }
    // 下载通道一：扩展 chrome.downloads 完成（可带登录 Cookie、支持大文件），落在浏览器下载目录；
    // 若 RPC 指定了绝对目标路径，宿主复制一份过去（跨盘也可），管道只回目标元数据。
    if (message.ok && entry.cmd === 'download' && entry.downloadPath && message.result?.filename) {
      try {
        mkdirSync(dirname(entry.downloadPath), { recursive: true })
        copyFileSync(message.result.filename, entry.downloadPath)
        const bytes = statSync(entry.downloadPath).size
        message.result = { path: entry.downloadPath, bytes, browserFile: message.result.filename }
      } catch (error) {
        message.ok = false
        message.error = `download copy failed: ${error instanceof Error ? error.message : String(error)}`
      }
    }
    // 下载通道二：扩展内 fetch 回传 base64，宿主直接写到 RPC 指定路径（无原生对话框）。
    if (message.ok && entry.cmd === 'downloadFetch' && entry.downloadPath && typeof message.result?.base64 === 'string') {
      try {
        const buffer = Buffer.from(message.result.base64, 'base64')
        mkdirSync(dirname(entry.downloadPath), { recursive: true })
        writeFileSync(entry.downloadPath, buffer)
        message.result = { path: entry.downloadPath, bytes: buffer.byteLength }
      } catch (error) {
        message.ok = false
        message.error = `downloadFetch write failed: ${error instanceof Error ? error.message : String(error)}`
      }
    }
    replyToClient(message.id, message)
  }

  input.on('data', (chunk) => {
    try {
      const drained = drainFrames(frameState, chunk)
      frameState.buffer = drained.buffer
      for (const message of drained.messages) void handleExtensionMessage(message)
    } catch (error) {
      log(`frame error: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
  input.on('end', () => {
    log('native input ended; closing bridge host')
    shutdown()
  })

  function tokenMatches(provided) {
    // 未启用鉴权时接受任意 hello（包括无 token 的旧客户端风格握手帧）。
    if (authToken === null) return true
    if (typeof provided !== 'string' || provided.length === 0) return false
    const a = Buffer.from(provided)
    const b = Buffer.from(authToken)
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  }

  function handleRpcLine(socket, line) {
    let request
    try {
      request = JSON.parse(line)
    } catch {
      socket.write(JSON.stringify({ id: null, ok: false, error: 'request must be newline JSON' }) + '\n')
      return
    }
    if (typeof request.id !== 'string' || typeof request.cmd !== 'string') {
      socket.write(JSON.stringify({ id: request.id ?? null, ok: false, error: 'id(string) and cmd(string) required' }) + '\n')
      return
    }
    const timeoutMs = Number.isFinite(request.timeoutMs) ? Math.max(1000, Math.min(180000, request.timeoutMs)) : 45000
    const timer = setTimeout(() => {
      if (pending.has(request.id)) {
        pending.delete(request.id)
        socket.write(JSON.stringify({ id: request.id, ok: false, error: `bridge timeout after ${timeoutMs}ms (扩展未响应，检查页问与桥扩展)` }) + '\n')
      }
    }, timeoutMs)
    timer.unref?.()
    pending.set(request.id, {
      socket,
      cmd: request.cmd,
      screenshotPath: request.cmd === 'screenshot' && typeof request.args?.path === 'string' ? request.args.path : undefined,
      downloadPath: (request.cmd === 'download' || request.cmd === 'downloadFetch') && typeof request.args?.path === 'string' ? request.args.path : undefined,
      timer,
    })
    sendToExtension({ id: request.id, cmd: request.cmd, args: request.args ?? {} })
    log(`rpc ${request.id} ${request.cmd}`)
  }

  const server = net.createServer((socket) => {
    let lineBuffer = ''
    // 所有连接都先收 hello；authToken=null 时 tokenMatches 接受任意握手。
    let handshakeDone = false
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      lineBuffer += chunk
      let index
      while ((index = lineBuffer.indexOf('\n')) >= 0) {
        const line = lineBuffer.slice(0, index).trim()
        lineBuffer = lineBuffer.slice(index + 1)
        if (!line) continue

        if (!handshakeDone) {
          let hello
          try {
            hello = JSON.parse(line)
          } catch {
            socket.write(JSON.stringify({ type: 'hello-error', error: 'invalid hello JSON' }) + '\n')
            socket.destroy()
            return
          }
          if (hello?.type !== 'hello' || !tokenMatches(hello.token)) {
            log('pipe handshake rejected (bad token)')
            socket.write(JSON.stringify({ type: 'hello-error', error: 'unauthorized' }) + '\n')
            socket.destroy()
            return
          }
          handshakeDone = true
          socket.write(JSON.stringify({ type: 'hello-ok', protocol: 'zhixu-browser-bridge/2' }) + '\n')
          log('pipe client authenticated')
          continue
        }
        handleRpcLine(socket, line)
      }
    })
    socket.on('error', () => {
      // 单客户端错误不杀服务。
    })
  })

  function shutdown() {
    if (closing) return
    closing = true
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer)
      try { entry.socket.write(JSON.stringify({ id, ok: false, error: 'bridge host shutting down' }) + '\n') } catch {}
    }
    pending.clear()
    // 只关闭管道服务；进程退出由入口/事件循环决定（stdin 结束且 server 关闭后自然退出）。
    server.close()
  }

  return new Promise((resolve, reject) => {
    server.on('error', (error) => {
      log(`pipe server error: ${error instanceof Error ? error.message : String(error)}`)
      reject(error)
    })
    server.listen(pipePath, () => {
      log(`bridge host ready pipe=${pipePath} protocol=${BRIDGE_PROTOCOL}`)
      resolve({ server, pipePath, shutdown })
    })
  })
}
