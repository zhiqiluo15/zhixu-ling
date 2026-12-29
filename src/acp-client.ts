import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { ConfigOption } from './protocol.ts'
import type { PromptImage } from './prompt-images.ts'
import type { McpServerDeclaration } from './mcp.ts'
import { resolveAppVersion } from './version.ts'

export class AcpError extends Error {
  readonly code: number | string
  readonly data?: unknown

  constructor(code: number | string, message: string, data?: unknown) {
    super(message)
    this.name = 'AcpError'
    this.code = code
    this.data = data
  }
}

export interface AcpProcessOptions {
  bin: string
  pinnedVersion?: string
  cwd: string
  env: Record<string, string>
  /** Extra CLI flags appended after `--profile acp` (e.g. `--patch <user.patch.yml>`). */
  extraArgs?: string[]
  requestTimeoutMs: number
  /** Raw wire log: every parsed message both directions plus process events. */
  onRaw?: (dir: 'c2s' | 's2c' | 'proc', msg: unknown) => void
  onNotification: (method: string, params: unknown) => void
  onRequest: (method: string, params: unknown) => Promise<unknown>
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string }) => void
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

const MAX_UPSTREAM_LINE_BYTES = 32 * 1024 * 1024
const STDERR_TAIL_CHARS = 4096

/** Refuse to launch when the pinned version and the upstream install on disk disagree. */
export function verifyDshPin(bin: string, pinnedVersion: string | undefined): void {
  if (!pinnedVersion) return
  const packageJson = resolve(dirname(bin), '..', 'package.json')
  if (!existsSync(packageJson)) {
    throw new Error(`cannot verify pinned upstream version: no package.json next to ${bin}`)
  }
  let found: string | undefined
  try {
    found = (JSON.parse(readFileSync(packageJson, 'utf8')) as { version?: string }).version
  } catch (error) {
    throw new Error(`cannot read upstream package.json at ${packageJson}: ${String(error)}`)
  }
  if (found !== pinnedVersion) {
    throw new Error(
      `upstream version mismatch: pinned ${pinnedVersion}, found ${found ?? 'unknown'} at ${packageJson}`,
    )
  }
}

/** One upstream `zhixu --profile acp` stdio process (智灵只接智序) speaking line-delimited JSON-RPC. */
export class AcpProcess {
  private child: ChildProcessWithoutNullStreams | null = null
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private buffer = ''
  private stderrTail = ''
  private exited = false
  private intentionalKill = false
  private readonly options: AcpProcessOptions

  constructor(options: AcpProcessOptions) {
    this.options = options
  }

  get alive(): boolean {
    return this.child !== null && !this.exited
  }

  get stderr(): string {
    return this.stderrTail
  }

  get killedIntentionally(): boolean {
    return this.intentionalKill
  }

  start(): void {
    verifyDshPin(this.options.bin, this.options.pinnedVersion)
    const child = spawn(process.execPath, [this.options.bin, '--profile', 'acp', ...(this.options.extraArgs ?? [])], {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.onStdout(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS)
      this.options.onRaw?.('proc', { event: 'stderr', text: chunk })
    })
    child.on('error', error => {
      this.handleExit(null, null, `spawn error: ${error.message}`)
    })
    child.on('exit', (code, signal) => {
      this.handleExit(code, signal, '')
    })
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null, extra: string): void {
    if (this.exited) return
    this.exited = true
    if (extra) this.stderrTail = (this.stderrTail + extra).slice(-STDERR_TAIL_CHARS)
    this.options.onRaw?.('proc', { event: 'exit', code, signal })
    const error = new AcpError('upstream_exit', `upstream ACP process exited (code=${code}, signal=${signal})`)
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    this.options.onExit?.({ code, signal, stderrTail: this.stderrTail })
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk
    if (this.buffer.length > MAX_UPSTREAM_LINE_BYTES) {
      this.options.onRaw?.('proc', { event: 'line_too_large', bytes: this.buffer.length })
      this.buffer = ''
      return
    }
    let idx: number
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '')
      this.buffer = this.buffer.slice(idx + 1)
      if (!line.trim()) continue
      let msg: unknown
      try {
        msg = JSON.parse(line)
      } catch {
        this.options.onRaw?.('s2c', { unparsed: line })
        continue
      }
      this.options.onRaw?.('s2c', msg)
      this.dispatch(msg)
    }
  }

  private dispatch(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return
    const msg = raw as {
      id?: number | string
      method?: string
      params?: unknown
      result?: unknown
      error?: { code?: number; message?: string; data?: unknown }
    }
    if (typeof msg.method === 'string') {
      if (msg.id !== undefined) {
        const id = msg.id
        void this.handleServerRequest(msg.method, msg.params).then(
          result => this.send({ jsonrpc: '2.0', id, result }),
          error => this.send({
            jsonrpc: '2.0',
            id,
            error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
          }),
        )
      } else {
        try {
          this.options.onNotification(msg.method, msg.params)
        } catch (error) {
          this.options.onRaw?.('proc', { event: 'notification_handler_error', error: String(error) })
        }
      }
      return
    }
    if (msg.id === undefined) return
    const pending = this.pending.get(Number(msg.id))
    if (!pending) return
    this.pending.delete(Number(msg.id))
    clearTimeout(pending.timer)
    if (msg.error) {
      pending.reject(new AcpError(msg.error.code ?? -32603, msg.error.message ?? 'upstream error', msg.error.data))
    } else {
      pending.resolve(msg.result)
    }
  }

  private async handleServerRequest(method: string, params: unknown): Promise<unknown> {
    if (method === 'session/request_permission') {
      return await this.options.onRequest(method, params)
    }
    this.options.onRaw?.('proc', { event: 'unhandled_server_request', method })
    return {}
  }

  private send(obj: unknown): void {
    if (!this.child || this.exited) return
    this.options.onRaw?.('c2s', obj)
    this.child.stdin.write(JSON.stringify(obj) + '\n')
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs = this.options.requestTimeoutMs): Promise<T> {
    if (!this.alive) return Promise.reject(new AcpError('upstream_exit', 'upstream ACP process is not running'))
    const id = this.nextId++
    return new Promise<T>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new AcpError('timeout', `upstream request timed out: ${method} (${timeoutMs}ms)`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: value => resolvePromise(value as T),
        reject,
        timer,
      })
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params })
  }

  async initialize(): Promise<{
    agentInfo?: { name?: string; version?: string }
    _meta?: { zhixu?: { protocol?: number; features?: string[] } }
  }> {
    const result = await this.request<Record<string, unknown>>(
      'initialize',
      {
        protocolVersion: 1,
        clientInfo: { name: 'zhixu-ling-gateway', version: resolveAppVersion() },
        clientCapabilities: {},
      },
      this.options.requestTimeoutMs,
    )
    return result as {
      agentInfo?: { name?: string; version?: string }
      _meta?: { zhixu?: { protocol?: number; features?: string[] } }
    }
  }

  async newSession(
    cwd: string,
    mcpServers: readonly McpServerDeclaration[] = [],
  ): Promise<{ sessionId: string; configOptions: ConfigOption[] }> {
    return await this.request('session/new', { cwd, mcpServers })
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    mcpServers: readonly McpServerDeclaration[] = [],
  ): Promise<{ configOptions: ConfigOption[] }> {
    return await this.request('session/resume', { sessionId, cwd, mcpServers })
  }

  async prompt(
    sessionId: string,
    text: string,
    timeoutMs: number,
    images: readonly PromptImage[] = [],
  ): Promise<{ stopReason: string }> {
    return await this.request(
      'session/prompt',
      {
        sessionId,
        prompt: [
          { type: 'text', text },
          ...images.map(image => ({ type: 'image', mimeType: image.mediaType, data: image.data })),
        ],
      },
      timeoutMs,
    )
  }

  cancel(sessionId: string): void {
    this.notify('session/cancel', { sessionId })
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<{ configOptions: ConfigOption[] }> {
    return await this.request('session/set_config_option', { sessionId, configId, value })
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.request('session/close', { sessionId }, 5000)
  }

  async kill(): Promise<void> {
    if (!this.child || this.exited) return
    this.intentionalKill = true
    try {
      this.child.stdin.end()
    } catch {
      // already closed
    }
    await new Promise<void>(resolvePromise => {
      if (this.exited) return resolvePromise()
      const timer = setTimeout(() => {
        try {
          this.child?.kill('SIGKILL')
        } catch {
          // already gone
        }
        resolvePromise()
      }, 2000)
      this.child?.once('exit', () => {
        clearTimeout(timer)
        resolvePromise()
      })
    })
  }
}
