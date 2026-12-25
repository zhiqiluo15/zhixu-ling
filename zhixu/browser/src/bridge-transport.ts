/**
 * 路线 B 传输：经本机命名管道（Windows）/ Unix socket 连接 zhixu native host，
 * 由页问/Tabbit/Chrome 中的「智序浏览器桥」扩展在用户真实标签页执行操作（带登录态）。
 * 与 CDP BrowserManager 实现同一组方法面，插件层无感知。
 */
import net from 'node:net'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { formatSnapshot, type PageSnapshot } from './page-scripts.ts'
import { defaultScreenshotDir, type BrowserManagerConfig, type BrowserStatus, type BrowserTabInfo } from './manager.ts'

export const DEFAULT_BRIDGE_PIPE = process.platform === 'win32'
  ? '\\\\.\\pipe\\zhixu-browser-bridge-v1'
  : join(tmpdir(), 'zhixu-browser-bridge-v1.sock')

interface BridgeReply<T = unknown> {
  id: string
  ok: boolean
  result?: T
  error?: string
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

/**
 * 解析管道握手 token：显式传入 > ZHIXU_BROWSER_BRIDGE_TOKEN > ZHIXU_BROWSER_BRIDGE_TOKEN_FILE
 * > 用户目录默认文件 > 本机 T 盘约定位置（AGENTS.md 的 T 盘偏好，安装脚本写这里）。
 * 读不到时返回 undefined（宿主若启用鉴权会以 hello-error 拒绝，错误信息可诊断）。
 */
export function resolveBridgeToken(explicit?: string): string | undefined {
  if (explicit && explicit.trim() !== '') return explicit.trim()
  if (process.env.ZHIXU_BROWSER_BRIDGE_TOKEN?.trim()) return process.env.ZHIXU_BROWSER_BRIDGE_TOKEN.trim()
  const fileCandidates = [
    process.env.ZHIXU_BROWSER_BRIDGE_TOKEN_FILE,
    join(homedir(), '.zhixu-browser-bridge', 'token'),
    ...(process.platform === 'win32' ? ['T:\\zhixu-browser-bridge\\bridge-token'] : []),
  ].filter((p): p is string => Boolean(p))
  for (const file of fileCandidates) {
    try {
      const value = readFileSync(file, 'utf8').trim()
      if (value !== '') return value
    } catch {
      // 尝试下一个候选位置。
    }
  }
  return undefined
}

/** 换行 JSON RPC 客户端；一条管道连接可复用多次请求。 */
export class BridgeClient {
  private socket: net.Socket | null = null
  private lineBuffer = ''
  private readonly pending = new Map<string, PendingCall>()
  private nextId = 1
  connected = false
  private readonly token: string | undefined

  constructor(readonly pipePath: string = DEFAULT_BRIDGE_PIPE, options: { token?: string } = {}) {
    this.token = resolveBridgeToken(options.token)
  }

  connect(timeoutMs = 3000): Promise<void> {
    if (this.connected) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const socket = net.connect(this.pipePath)
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        socket.destroy()
        reject(new Error(`连接浏览器桥管道超时：${this.pipePath}（宿主/扩展是否已安装并随页问启动？）`))
      }, timeoutMs)
      timer.unref?.()

      socket.setEncoding('utf8')
      const onData = (chunk: string): void => {
        this.lineBuffer += chunk
        let index: number
        while ((index = this.lineBuffer.indexOf('\n')) >= 0) {
          const line = this.lineBuffer.slice(0, index).trim()
          this.lineBuffer = this.lineBuffer.slice(index + 1)
          if (!line) continue
          let message: { type?: string; error?: string }
          try { message = JSON.parse(line) } catch { continue }
          if (message.type === 'hello-ok') {
            if (settled) return
            settled = true
            clearTimeout(timer)
            this.socket = socket
            this.connected = true
            socket.removeListener('data', onData)
            socket.on('data', (c: string) => this.onData(c))
            socket.on('close', () => this.handleClose())
            socket.on('error', () => {})
            resolve()
            return
          }
          if (message.type === 'hello-error') {
            if (settled) return
            settled = true
            clearTimeout(timer)
            socket.destroy()
            reject(new Error(`浏览器桥鉴权失败：${message.error ?? 'unauthorized'}（检查 bridge token 与宿主版本）`))
          }
        }
      }
      socket.on('data', onData)
      socket.once('connect', () => {
        socket.write(JSON.stringify({ type: 'hello', protocol: 'zhixu-browser-bridge/2', token: this.token }) + '\n')
      })
      socket.once('error', (error: NodeJS.ErrnoException) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error(`无法连接浏览器桥管道 ${this.pipePath}：${error.code ?? ''} ${error.message}`))
      })
    })
  }

  private onData(chunk: string): void {
    this.lineBuffer += chunk
    let index: number
    while ((index = this.lineBuffer.indexOf('\n')) >= 0) {
      const line = this.lineBuffer.slice(0, index).trim()
      this.lineBuffer = this.lineBuffer.slice(index + 1)
      if (!line) continue
      let reply: BridgeReply
      try {
        reply = JSON.parse(line) as BridgeReply
      } catch {
        continue
      }
      const call = this.pending.get(reply.id)
      if (call === undefined) continue
      this.pending.delete(reply.id)
      clearTimeout(call.timer)
      if (reply.ok) call.resolve(reply.result)
      else call.reject(new Error(reply.error ?? 'bridge error'))
    }
  }

  private handleClose(): void {
    this.connected = false
    this.socket = null
    for (const [id, call] of this.pending) {
      clearTimeout(call.timer)
      call.reject(new Error('浏览器桥连接已关闭（页问或桥宿主退出？）'))
      this.pending.delete(id)
    }
  }

  call<T = unknown>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 45000): Promise<T> {
    if (!this.connected || this.socket === null) return Promise.reject(new Error('浏览器桥未连接'))
    const id = `c${this.nextId++}`
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`浏览器桥调用超时：${cmd}（${timeoutMs}ms）`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer })
      this.socket?.write(JSON.stringify({ id, cmd, args, timeoutMs }) + '\n')
    })
  }

  close(): void {
    try { this.socket?.end() } catch {}
    this.socket?.destroy()
    this.handleClose()
  }

  /** 低成本探测：管道可连且 ping 通才认为桥可用。 */
  static async probe(timeoutMs = 600, pipePath = DEFAULT_BRIDGE_PIPE): Promise<boolean> {
    const client = new BridgeClient(pipePath)
    try {
      await client.connect(timeoutMs)
      const pong = await client.call<{ pong?: boolean }>('ping', {}, timeoutMs)
      return pong?.pong === true
    } catch {
      return false
    } finally {
      client.close()
    }
  }
}

interface TabInfo {
  id: number
  windowId?: number
  url?: string
  title?: string
}

/** 路线 B 浏览器会话：绑定一个真实标签（默认新建），关闭时只断开桥，不动用户标签。 */
export class BridgeBrowser {
  readonly mode = 'bridge' as const
  private readonly client: BridgeClient
  private tabId: number | null = null
  private windowId: number | null = null
  private lastUrl: string | undefined
  private lastTitle: string | undefined
  readonly screenshotDir: string

  constructor(config: BrowserManagerConfig = {}) {
    const pipePath = config.pipePath ?? process.env.ZHIXU_BROWSER_BRIDGE_PIPE ?? DEFAULT_BRIDGE_PIPE
    this.client = new BridgeClient(pipePath, { ...(config.bridgeToken === undefined ? {} : { token: config.bridgeToken }) })
    this.screenshotDir = config.screenshotDir ?? defaultScreenshotDir()
    mkdirSync(this.screenshotDir, { recursive: true })
  }

  isOpen(): boolean {
    return this.client.connected
  }

  status(): BrowserStatus {
    return {
      open: this.isOpen(),
      mode: 'bridge',
      family: 'tabbit-or-chromium',
      edition: null,
      version: 'bridge/1',
      targetId: this.tabId === null ? undefined : String(this.tabId),
      headless: false,
    }
  }

  async open(url?: string): Promise<BrowserStatus & { url?: string; title?: string }> {
    if (!this.isOpen()) await this.client.connect()
    await this.client.call('ping', {}, 5000)
    if (url && url !== 'about:blank') {
      const tab = this.tabId === null
        ? await this.client.call<TabInfo>('createTab', { url, active: true })
        : await this.client.call<TabInfo>('updateTab', { tabId: this.tabId, url, active: true })
      this.tabId = tab.id
      this.windowId = tab.windowId ?? null
      this.lastUrl = tab.url ?? url
      this.lastTitle = tab.title
      await this.client.call('waitReady', { tabId: this.tabId, timeoutMs: 20000 }, 25000).catch(() => undefined)
    }
    return {
      ...this.status(),
      ...(this.lastUrl === undefined ? {} : { url: this.lastUrl }),
      ...(this.lastTitle === undefined ? {} : { title: this.lastTitle }),
    }
  }

  async navigate(url: string): Promise<{ url: string; title: string }> {
    const tab = await this.client.call<TabInfo>('updateTab', { tabId: this.tabId ?? undefined, url, active: true })
    this.tabId = tab.id
    this.windowId = tab.windowId ?? this.windowId
    const ready = await this.client.call<{ url: string; title: string }>('waitReady', { tabId: this.tabId, timeoutMs: 20000 }, 25000)
    this.lastUrl = ready.url
    this.lastTitle = ready.title
    return ready
  }

  async snapshot(maxNodes = 80, maxChars = 6000): Promise<{ text: string; snapshot: PageSnapshot }> {
    const snapshot = await this.client.call<PageSnapshot>('snapshot', {
      tabId: this.tabId ?? undefined,
      maxNodes,
      textLimit: 12000,
    })
    return { text: formatSnapshot(snapshot, maxChars), snapshot }
  }

  async click(ref: string): Promise<{ ok: boolean; reason?: string; tag?: string; label?: string }> {
    return this.client.call('click', { tabId: this.tabId ?? undefined, ref })
  }

  async type(ref: string, text: string, clear = true, submit = false): Promise<{ ok: boolean; reason?: string; tag?: string }> {
    return this.client.call('type', { tabId: this.tabId ?? undefined, ref, text, clear, submit })
  }

  async extract(mode: 'text' | 'links' = 'text', selector = '', maxChars = 8000): Promise<unknown> {
    return this.client.call('extract', { tabId: this.tabId ?? undefined, mode, selector, maxChars })
  }

  async screenshot(filePath?: string, _fullPage = false): Promise<{ path: string; bytes: number }> {
    const target = filePath ?? join(this.screenshotDir, `shot-${Date.now()}.png`)
    // path 传给 native host：扩展回传 dataUrl 后由宿主落盘，避免大块数据绕管道。
    return this.client.call<{ path: string; bytes: number }>('screenshot', {
      tabId: this.tabId ?? undefined,
      path: target,
    }, 30000)
  }

  /** 列出真实浏览器全部窗口的标签（id 为扩展 tabId，数字）。 */
  async listTabs(): Promise<BrowserTabInfo[]> {
    const result = await this.client.call<{ tabs: Array<{ id: number; windowId?: number; active?: boolean; url?: string; title?: string }> }>('listTabs')
    return (result.tabs ?? []).map((tab) => ({ id: tab.id, url: tab.url, title: tab.title, active: tab.active }))
  }

  /** 在真实浏览器新建标签并设为当前操作目标。 */
  async newTab(url = 'about:blank'): Promise<BrowserTabInfo> {
    const tab = await this.client.call<TabInfo>('createTab', { url, active: true })
    this.tabId = tab.id
    this.windowId = tab.windowId ?? null
    return { id: tab.id, url: tab.url ?? url, title: tab.title }
  }

  /** 切换到指定标签并把它作为后续 snapshot/act 的目标。 */
  async activateTab(tabId: string | number): Promise<void> {
    const id = Number(tabId)
    if (!Number.isInteger(id)) throw new Error(`bridge 标签 id 必须是数字，收到：${String(tabId)}`)
    await this.client.call('activateTab', { tabId: id })
    this.tabId = id
  }

  /** 关闭真实标签（显式 browser_tabs close 才会调用；browser_close 不走这里）。 */
  async closeTab(tabId?: string | number): Promise<void> {
    const id = tabId === undefined ? this.tabId : Number(tabId)
    if (id === null || !Number.isInteger(id)) return
    await this.client.call('removeTab', { tabId: id })
    if (id === this.tabId) this.tabId = null
  }

  /**
   * 下载文件到 path：默认走扩展内 fetch（带登录 Cookie、无原生另存对话框、≤100MB），
   * 由 host 写盘；filename 仅 chrome.downloads 通道使用（保留参数对齐双传输接口）。
   */
  async download(options: { url: string; filename?: string; path?: string }): Promise<{ path?: string; bytes?: number; filename?: string }> {
    return this.client.call('downloadFetch', {
      tabId: this.tabId ?? undefined,
      url: options.url,
      path: options.path,
    }, 180000)
  }

  /** 读取本机文件并装入页面 <input type=file>（≤50MB，base64 走 NM）。 */
  async upload(options: { ref: string; filePath: string; mimeType?: string }): Promise<{ ok: boolean; name?: string; size?: number; reason?: string }> {
    const stat = statSync(options.filePath)
    if (!stat.isFile()) throw new Error(`上传文件不存在或不是文件：${options.filePath}`)
    if (stat.size > 50 * 1024 * 1024) throw new Error(`上传文件 ${stat.size} 字节超过 50MB 桥接上限`)
    const base64 = readFileSync(options.filePath).toString('base64')
    return this.client.call('upload', {
      tabId: this.tabId ?? undefined,
      ref: options.ref,
      fileName: basename(options.filePath),
      base64,
      mimeType: options.mimeType,
    }, 120000)
  }

  /** 预置/读取页面对话框（alert/confirm/prompt）钩子。 */
  async dialog(action: 'armAccept' | 'armDismiss' | 'armNative' | 'last', text?: string): Promise<unknown> {
    if (action === 'last') return this.client.call('dialogLast', { tabId: this.tabId ?? undefined })
    const mode = action === 'armAccept' ? 'accept' : action === 'armDismiss' ? 'dismiss' : 'native'
    return this.client.call('dialogArm', { tabId: this.tabId ?? undefined, mode, text })
  }

  /** 路线 B 不关用户标签/浏览器，只断开 RPC 与管道。 */
  async close(): Promise<void> {
    this.client.close()
    this.tabId = null
    this.windowId = null
  }
}
