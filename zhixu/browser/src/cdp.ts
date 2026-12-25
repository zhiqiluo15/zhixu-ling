/**
 * 最小 Chrome DevTools Protocol 客户端：
 * - 仅实现本能力包需要的请求/响应关联、sessionId 透传与事件订阅；
 * - 传输层抽象为 CdpTransportLike，单测可注入假 transport，不依赖真实浏览器或 ws 包；
 * - 真实连接使用 Node 24 全局 WebSocket。
 */

export interface CdpMessage {
  id?: number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code?: number; message: string }
  sessionId?: string
}

export interface CdpTransportLike {
  send(data: string): void
  addEventListener(type: 'message' | 'close' | 'error', listener: (event: unknown) => void): void
  removeEventListener?(type: 'message' | 'close' | 'error', listener: (event: unknown) => void): void
  close?(): void
}

type EventListener = (params: unknown, sessionId?: string) => void

interface PendingCall {
  method: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

export class CdpError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message)
    this.name = 'CdpError'
  }
}

/** 可注入传输的 CDP 连接；一个连接对应一个 browser/page WebSocket。 */
export class CdpConnection {
  private nextId = 1
  private readonly pending = new Map<number, PendingCall>()
  private readonly listeners = new Map<string, Set<EventListener>>()
  closed = false

  constructor(private readonly transport: CdpTransportLike) {
    transport.addEventListener('message', (event) => {
      const data = (event as { data?: unknown })?.data
      if (typeof data !== 'string') return
      let message: CdpMessage
      try {
        message = JSON.parse(data) as CdpMessage
      } catch {
        return
      }
      this.dispatch(message)
    })
    transport.addEventListener('close', () => {
      this.closed = true
      for (const [id, call] of this.pending) {
        this.pending.delete(id)
        call.reject(new CdpError(`CDP connection closed while waiting for ${call.method}`))
      }
    })
  }

  private dispatch(message: CdpMessage): void {
    if (message.id !== undefined) {
      const call = this.pending.get(message.id)
      if (call === undefined) return
      this.pending.delete(message.id)
      if (message.error !== undefined) {
        call.reject(new CdpError(`${call.method}: ${message.error.message}`, message.error.code))
      } else {
        call.resolve(message.result)
      }
      return
    }
    if (message.method !== undefined) {
      for (const listener of this.listeners.get(message.method) ?? []) {
        listener(message.params, message.sessionId)
      }
    }
  }

  /** 发送 CDP 命令；带 sessionId 时发往 flatten 模式下的 page target 会话。 */
  send<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new CdpError(`CDP connection closed; cannot send ${method}`))
    const id = this.nextId++
    const payload: CdpMessage = { id, method, params }
    if (sessionId !== undefined) payload.sessionId = sessionId
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject })
      try {
        this.transport.send(JSON.stringify(payload))
      } catch (error) {
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  on(method: string, listener: EventListener): () => void {
    let set = this.listeners.get(method)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(method, set)
    }
    set.add(listener)
    return () => set?.delete(listener)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.transport.close?.()
    for (const [id, call] of this.pending) {
      this.pending.delete(id)
      call.reject(new CdpError(`CDP connection closed by client while waiting for ${call.method}`))
    }
  }
}

export interface CdpVersionInfo {
  Browser: string
  'User-Agent': string
  webSocketDebuggerUrl: string
}

/** 读取 CDP HTTP 发现端点（/json/version）。 */
export async function fetchCdpVersion(port: number, host = '127.0.0.1', timeoutMs = 3000): Promise<CdpVersionInfo> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`http://${host}:${port}/json/version`, { signal: controller.signal })
    if (!response.ok) throw new CdpError(`/json/version HTTP ${response.status}`)
    return (await response.json()) as CdpVersionInfo
  } finally {
    clearTimeout(timer)
  }
}

/** 轮询等待 CDP 端点就绪（浏览器启动后 DevTools 端口有短暂延迟）。 */
export async function waitForCdp(port: number, timeoutMs = 30000, host = '127.0.0.1'): Promise<CdpVersionInfo> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      return await fetchCdpVersion(port, host, Math.min(3000, deadline - Date.now()))
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
  }
  throw new CdpError(`等待 CDP 端口 ${port} 就绪超时（${timeoutMs}ms）：${lastError instanceof Error ? lastError.message : String(lastError)}`)
}

/** 连接浏览器级 WebSocket（/json/version 的 webSocketDebuggerUrl）。 */
export async function connectBrowser(version: CdpVersionInfo): Promise<CdpConnection> {
  const webSocket = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    const onOpen = (): void => {
      webSocket.removeEventListener('error', onError)
      resolve()
    }
    const onError = (event: unknown): void => {
      webSocket.removeEventListener('open', onOpen)
      reject(new CdpError(`连接 CDP WebSocket 失败：${JSON.stringify((event as { message?: unknown })?.message ?? event)}`))
    }
    webSocket.addEventListener('open', onOpen, { once: true })
    webSocket.addEventListener('error', onError, { once: true })
  })
  const transport: CdpTransportLike = {
    send: (data) => { webSocket.send(data) },
    addEventListener: (type, listener) => {
      webSocket.addEventListener(type, (event) => { listener(event) })
    },
    close: () => { webSocket.close() },
  }
  return new CdpConnection(transport)
}
