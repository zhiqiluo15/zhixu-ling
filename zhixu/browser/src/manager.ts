/**
 * 受控浏览器生命周期：探测本机页问/Chromium → 独立 profile 启动 → CDP 连接 →
 * 附着首个 page target → 提供快照/点击/输入/抽取/截图/关闭。
 * 一个 Manager 对应一个浏览器进程与一个活动标签；工具层在插件内持有单例。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { CdpConnection, connectBrowser, waitForCdp } from './cdp.ts'
import { detectBrowser, type BrowserCandidate } from './detect.ts'
import { formatSnapshot, pageClickRef, pageCollectSnapshot, pageExtract, pageTypeRef, type PageSnapshot } from './page-scripts.ts'

export interface BrowserManagerConfig {
  /** 显式浏览器可执行文件；缺省走探测（等价 ZHIXU_BROWSER_BIN）。 */
  bin?: string
  /** 独立用户数据根目录；缺省 ZHIXU_BROWSER_PROFILE_ROOT 或系统临时目录/zhixu-browser。 */
  profileRoot?: string
  /** profile 目录名（默认 profile-<family>；冒烟可用独立名隔离）。 */
  profileName?: string
  /** 无头模式；缺省取 ZHIXU_BROWSER_HEADLESS === '1'，否则有界面。 */
  headless?: boolean
  /** 固定 CDP 端口；缺省申请空闲端口。 */
  cdpPort?: number
  startupTimeoutMs?: number
  /** 传输选择：auto（默认，先探桥管道再回退 CDP）/ cdp / bridge。 */
  transport?: 'auto' | 'cdp' | 'bridge'
  /** bridge 命名管道/socket 路径覆盖（ZHIXU_BROWSER_BRIDGE_PIPE）。 */
  pipePath?: string
  /** bridge 握手 token（缺省走 ZHIXU_BROWSER_BRIDGE_TOKEN/文件解析）。 */
  bridgeToken?: string
  /** bridge 截图默认目录。 */
  screenshotDir?: string
}

export interface BrowserStatus {
  open: boolean
  mode?: 'cdp' | 'bridge' | undefined
  family?: string | undefined
  edition?: string | null | undefined
  executable?: string | undefined
  version?: string | undefined
  port?: number | undefined
  targetId?: string | undefined
  headless?: boolean | undefined
}

const NAV_TIMEOUT_MS = 20000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 截图默认目录：跟随当前上游进程工作区（智灵按会话工作区启动上游，因此截图天然落在
 * 该会话工作区内，支持视觉的模型/内置读图工具可直接按相对/绝对路径读取）；
 * ZHIXU_BROWSER_SCREENSHOT_DIR 可覆盖，config.screenshotDir 优先级最高。
 */
export function defaultScreenshotDir(): string {
  return process.env.ZHIXU_BROWSER_SCREENSHOT_DIR ?? join(process.cwd(), '.zhixu-browser', 'screenshots')
}

export interface BrowserTabInfo {
  id: string | number
  url?: string | undefined
  title?: string | undefined
  active?: boolean | undefined
}

/** 向系统申请一个当前空闲的 TCP 端口（申请后立即释放，存在理论竞争，本机单用户场景可接受）。 */
export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('无法获取空闲端口')))
        return
      }
      const port = address.port
      server.close(() => resolve(port))
    })
  })
}

export class BrowserManager {
  /** 传输模式标识，供插件层区分关闭语义与状态展示。 */
  readonly mode = 'cdp' as const
  private child: ChildProcess | null = null
  private conn: CdpConnection | null = null
  private sessionId: string | null = null
  private targetId: string | null = null
  /** targetId → flatten sessionId，多标签切换时复用已附着会话。 */
  private readonly sessions = new Map<string, string>()
  private candidate: BrowserCandidate | null = null
  private version: string | null = null
  private port: number | null = null
  private headless = false
  /** CDP 原生对话框自动处置策略（模型需在触发对话框前 arm）。 */
  private dialogArm: { action: 'accept' | 'dismiss'; text?: string | undefined } | null = null
  private lastDialog: unknown = null

  constructor(private readonly config: BrowserManagerConfig = {}) {}

  isOpen(): boolean {
    return this.sessionId !== null && this.conn !== null && !this.conn.closed
  }

  status(): BrowserStatus {
    return {
      open: this.isOpen(),
      mode: 'cdp',
      family: this.candidate?.family,
      edition: this.candidate?.edition,
      executable: this.candidate?.executable,
      version: this.version ?? undefined,
      port: this.port ?? undefined,
      targetId: this.targetId ?? undefined,
      headless: this.headless,
    }
  }

  /** 启动（如未启动）受控浏览器并打开 URL；已打开时直接导航。 */
  async open(url?: string, headed?: boolean): Promise<BrowserStatus & { url?: string; title?: string }> {
    if (this.isOpen()) {
      if (url !== undefined && url !== '') await this.navigate(url)
      const info = await this.pageInfo()
      return { ...this.status(), ...info }
    }

    const envBin = process.env.ZHIXU_BROWSER_BIN
    this.candidate = this.config.bin !== undefined && this.config.bin !== ''
      ? { family: 'chromium', executable: this.config.bin, edition: null, source: 'config' }
      : detectBrowser(envBin !== undefined && envBin.trim() !== '' ? { env: { ...process.env, ZHIXU_BROWSER_BIN: envBin } } : {})
    if (this.candidate === null) {
      throw new Error('未找到可用的 Chromium 内核浏览器（页问/Tabbit、Chrome、Edge）。请设置 ZHIXU_BROWSER_BIN 或在浏览器能力配置中指定 bin。')
    }

    this.port = this.config.cdpPort ?? await findFreePort()
    const profileRoot = this.config.profileRoot
      ?? process.env.ZHIXU_BROWSER_PROFILE_ROOT
      ?? join(tmpdir(), 'zhixu-browser')
    const profileDir = join(profileRoot, this.config.profileName ?? `profile-${this.candidate.family}`)
    mkdirSync(profileDir, { recursive: true })

    this.headless = headed === true
      ? false
      : headed === false
        ? true
        : (this.config.headless ?? process.env.ZHIXU_BROWSER_HEADLESS === '1')

    const args = [
      `--remote-debugging-port=${this.port}`,
      '--remote-allow-origins=*',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-default-apps',
      '--disable-popup-blocking',
      '--disable-background-networking',
      'about:blank',
    ]
    if (this.headless) args.push('--headless=new', '--disable-gpu', '--hide-scrollbars')

    this.child = spawn(this.candidate.executable, args, {
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: 'ignore',
    })
    this.child.on('error', (error) => {
      throw new Error(`启动浏览器失败：${error.message}`)
    })

    const versionInfo = await waitForCdp(this.port, this.config.startupTimeoutMs ?? 30000)
    this.version = versionInfo.Browser
    this.conn = await connectBrowser(versionInfo)
    this.conn.on('Page.javascriptDialogOpening', (params, sessionId) => {
      if (sessionId !== this.sessionId) return
      this.lastDialog = params
      if (this.dialogArm !== null && this.conn !== null) {
        void this.conn.send('Page.handleJavaScriptDialog', {
          accept: this.dialogArm.action === 'accept',
          promptText: this.dialogArm.text,
        }, this.sessionId ?? undefined).catch(() => undefined)
      }
    })
    await this.attachFirstPage()

    if (url !== undefined && url !== '' && url !== 'about:blank') await this.navigate(url)
    const info = await this.pageInfo()
    return { ...this.status(), ...info }
  }

  /** 附着到浏览器启动时已存在的第一个 page target；没有则新建。 */
  private async attachFirstPage(): Promise<void> {
    if (this.conn === null) throw new Error('CDP 尚未连接')
    const result = await this.conn.send<{ targetInfos: Array<{ targetId: string; type: string }> }>('Target.getTargets')
    let target = result.targetInfos.find((item) => item.type === 'page')
    if (target === undefined) {
      const created = await this.conn.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })
      target = { targetId: created.targetId, type: 'page' }
    }
    await this.attachTarget(target.targetId, true)
  }

  /** 附着（或复用）指定 page target，并把它设为当前会话。 */
  private async attachTarget(targetId: string, enableDomains: boolean): Promise<string> {
    if (this.conn === null) throw new Error('CDP 尚未连接')
    let sessionId = this.sessions.get(targetId)
    if (sessionId === undefined) {
      const attached = await this.conn.send<{ sessionId: string }>('Target.attachToTarget', {
        targetId,
        flatten: true,
      })
      sessionId = attached.sessionId
      this.sessions.set(targetId, sessionId)
    }
    this.targetId = targetId
    this.sessionId = sessionId
    if (enableDomains) {
      await this.conn.send('Page.enable', {}, sessionId)
      await this.conn.send('Runtime.enable', {}, sessionId)
    }
    return sessionId
  }

  /** 列出浏览器所有 page 标签（CDP 隔离模式下通常只有受控窗口的标签）。 */
  async listTabs(): Promise<BrowserTabInfo[]> {
    const { conn } = this.requireSession()
    const result = await conn.send<{ targetInfos: Array<{ targetId: string; type: string; url: string; title: string }> }>('Target.getTargets')
    return result.targetInfos
      .filter((target) => target.type === 'page')
      .map((target) => ({ id: target.targetId, url: target.url, title: target.title, active: target.targetId === this.targetId }))
  }

  async newTab(url = 'about:blank'): Promise<BrowserTabInfo> {
    const { conn } = this.requireSession()
    const created = await conn.send<{ targetId: string }>('Target.createTarget', { url })
    await this.attachTarget(created.targetId, true)
    return { id: created.targetId, url }
  }

  async activateTab(tabId: string | number): Promise<void> {
    const { conn } = this.requireSession()
    await this.attachTarget(String(tabId), true)
    await conn.send('Page.bringToFront', {}, this.sessionId ?? undefined).catch(() => undefined)
  }

  async closeTab(tabId?: string | number): Promise<void> {
    const { conn } = this.requireSession()
    const id = tabId === undefined ? this.targetId : String(tabId)
    if (id === null) return
    await conn.send('Target.closeTarget', { targetId: id }).catch(() => undefined)
    this.sessions.delete(id)
    if (this.targetId === id) {
      const result = await conn.send<{ targetInfos: Array<{ targetId: string; type: string }> }>('Target.getTargets')
      const next = result.targetInfos.find((target) => target.type === 'page')
      if (next) await this.attachTarget(next.targetId, true)
      else {
        this.targetId = null
        this.sessionId = null
      }
    }
  }

  private requireSession(): { conn: CdpConnection; sessionId: string } {
    if (this.conn === null || this.sessionId === null || this.conn.closed) {
      throw new Error('浏览器尚未打开：先调用 browser_open 启动受控浏览器')
    }
    return { conn: this.conn, sessionId: this.sessionId }
  }

  /** 在页面会话内求值（函数经 toString 注入，参数走 JSON 序列化）。 */
  async evaluate<T>(expression: string): Promise<T> {
    const { conn, sessionId } = this.requireSession()
    const result = await conn.send<{ result?: { value: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true, timeout: NAV_TIMEOUT_MS },
      sessionId,
    )
    if (result.exceptionDetails !== undefined) {
      throw new Error(`页面脚本异常：${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'unknown'}`)
    }
    return result.result?.value as T
  }

  /** 导航到 http(s)/data/about 链接，并等待 document.readyState=complete（上限 NAV_TIMEOUT_MS）。 */
  async navigate(url: string): Promise<{ url: string; title: string }> {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new Error(`非法 URL：${url}`)
    }
    if (!['http:', 'https:', 'data:', 'about:'].includes(parsed.protocol)) {
      throw new Error(`不允许的协议 ${parsed.protocol}（仅 http/https/data/about）`)
    }
    const { conn, sessionId } = this.requireSession()
    await conn.send('Page.navigate', { url }, sessionId)
    const deadline = Date.now() + NAV_TIMEOUT_MS
    while (Date.now() < deadline) {
      const ready = await this.evaluate<string>('document.readyState').catch(() => 'loading')
      if (ready === 'complete') break
      await sleep(250)
    }
    // 给前端渲染一个短稳定窗口，避免快照打到空白骨架。
    await sleep(350)
    return this.pageInfo()
  }

  async pageInfo(): Promise<{ url: string; title: string }> {
    const value = await this.evaluate<{ url: string; title: string }>('JSON.stringify({ url: location.href, title: document.title })')
    return typeof value === 'string' ? JSON.parse(value) as { url: string; title: string } : value
  }

  /** 采集快照并格式化为模型可读文本。 */
  async snapshot(maxNodes = 80, maxChars = 6000): Promise<{ text: string; snapshot: PageSnapshot }> {
    const limitNodes = Math.max(1, Math.min(200, Math.floor(maxNodes)))
    const limitChars = Math.max(500, Math.min(20000, Math.floor(maxChars)))
    const expression = `(${pageCollectSnapshot.toString()})(${limitNodes}, 12000)`
    const snapshot = await this.evaluate<PageSnapshot>(expression)
    return { text: formatSnapshot(snapshot, limitChars), snapshot }
  }

  async click(ref: string): Promise<{ ok: boolean; reason?: string; tag?: string; label?: string }> {
    return this.evaluate(`(${pageClickRef.toString()})(${JSON.stringify(ref)})`)
  }

  async type(ref: string, text: string, clear = true, submit = false): Promise<{ ok: boolean; reason?: string; tag?: string }> {
    return this.evaluate(`(${pageTypeRef.toString()})(${JSON.stringify(ref)}, ${JSON.stringify(text)}, ${clear}, ${submit})`)
  }

  async extract(mode: 'text' | 'links' = 'text', selector = '', maxChars = 8000): Promise<unknown> {
    const limitChars = Math.max(200, Math.min(30000, Math.floor(maxChars)))
    return this.evaluate(`(${pageExtract.toString()})(${JSON.stringify(mode)}, ${JSON.stringify(selector)}, ${limitChars})`)
  }

  /** 整页或视口截图，落盘 PNG 并返回路径与字节数。 */
  async screenshot(filePath?: string, fullPage = false): Promise<{ path: string; bytes: number }> {
    const { conn, sessionId } = this.requireSession()
    const result = await conn.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: fullPage,
    }, sessionId)
    const buffer = Buffer.from(result.data, 'base64')
    const target = filePath ?? join(this.config.screenshotDir ?? defaultScreenshotDir(), `shot-${Date.now()}.png`)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, buffer)
    return { path: target, bytes: buffer.byteLength }
  }

  /** CDP 模式下载：在页面上下文 fetch（带 Cookie）转 base64 后由 Node 落盘，≤100MB；filename 仅为与 bridge 签名对齐，CDP 命名由 path 决定。 */
  async download(options: { url: string; path?: string; filename?: string }): Promise<{ path: string; bytes: number }> {
    const target = options.path ?? join(defaultScreenshotDir(), 'downloads', `download-${Date.now()}.bin`)
    const expression = `(async () => {
      const response = await fetch(${JSON.stringify(options.url)}, { credentials: 'include' })
      if (!response.ok) throw new Error('HTTP ' + response.status)
      const buffer = new Uint8Array(await response.arrayBuffer())
      let binary = ''
      const CHUNK = 0x8000
      for (let i = 0; i < buffer.length; i += CHUNK) binary += String.fromCharCode.apply(null, buffer.subarray(i, i + CHUNK))
      return { base64: btoa(binary), bytes: buffer.length }
    })()`
    const data = await this.evaluate<{ base64: string; bytes: number }>(expression)
    if (data.bytes > 100 * 1024 * 1024) throw new Error(`CDP 下载 ${data.bytes} 字节超过 100MB 上限`)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, Buffer.from(data.base64, 'base64'))
    return { path: target, bytes: data.bytes }
  }

  /** CDP 模式上传：按 data-zx-ref 定位文件输入框并直接设置本机文件路径（mimeType 在 CDP 原生设文件时无需提供）。 */
  async upload(options: { ref: string; filePath: string; mimeType?: string }): Promise<{ ok: true }> {
    const { conn, sessionId } = this.requireSession()
    await conn.send('DOM.enable', {}, sessionId)
    const doc = await conn.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: -1 }, sessionId)
    const found = await conn.send<{ nodeId: number }>('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector: `[data-zx-ref="${options.ref}"]`,
    }, sessionId)
    if (found.nodeId === 0) throw new Error(`未找到 ref ${options.ref} 对应的元素，请重新 browser_snapshot 并确认它是文件输入框`)
    await conn.send('DOM.setFileInputFiles', { files: [options.filePath], nodeId: found.nodeId }, sessionId)
    return { ok: true }
  }

  /** 对话框预置/读取；arm 后由 Page.javascriptDialogOpening 事件自动处置。 */
  async dialog(action: 'armAccept' | 'armDismiss' | 'armNative' | 'last', text?: string): Promise<unknown> {
    if (action === 'last') return this.lastDialog
    if (action === 'armNative') {
      this.dialogArm = null
      return { armed: false, mode: 'native' }
    }
    const arm = { action: action === 'armAccept' ? 'accept' as const : 'dismiss' as const, text }
    this.dialogArm = arm
    return { armed: true, action: arm.action, text: arm.text ?? null }
  }

  /** 关闭标签/浏览器并清理进程树（Windows 用 taskkill /T，其它平台杀进程组）。 */
  async close(): Promise<void> {
    const child = this.child
    this.child = null
    if (this.sessionId !== null && this.conn !== null && !this.conn.closed && this.targetId !== null) {
      await this.conn.send('Target.closeTarget', { targetId: this.targetId }).catch(() => undefined)
    }
    this.conn?.close()
    this.conn = null
    this.sessionId = null
    this.targetId = null
    this.sessions.clear()
    this.version = null
    this.port = null
    if (child !== null && child.pid !== undefined && child.exitCode === null) {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      } else {
        try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
      }
    }
  }
}
