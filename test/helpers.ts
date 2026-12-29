import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import WebSocket from 'ws'
import { loadConfig, ROOT, type GatewayConfig } from '../src/config.ts'
import { loadFeatures } from '../src/features.ts'
import type { NormalizedEvent, ServerMessage } from '../src/protocol.ts'
import { createGateway, type Gateway, type GatewayDeps } from '../src/server.ts'
import type { McpServerDeclaration } from '../src/mcp.ts'

export const FAKE_ACP_BIN = resolve(ROOT, 'support', 'fake-acp.mjs')

/** A real 1x1 transparent PNG, shared by image-preview/tool-image tests. */
export const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

/**
 * 最小 MCP stdio JSON-RPC 夹具（node -e 内联脚本，无额外文件）：
 * 响应 initialize 与 tools/list，返回 zhijue_validate/zhijue_render 两个工具。
 * 注意模板里的 \\n 会成为子进程脚本源码中的换行转义。
 */
export const FAKE_MCP_SERVER_SCRIPT = `
let mcpBuffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  mcpBuffer += chunk;
  let newline = mcpBuffer.indexOf('\\n');
  while (newline >= 0) {
    const line = mcpBuffer.slice(0, newline);
    mcpBuffer = mcpBuffer.slice(newline + 1);
    newline = mcpBuffer.indexOf('\\n');
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === 1) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake-mcp', version: '1' } } }) + '\\n');
    } else if (msg.id === 2 && msg.method === 'tools/call') {
      const text = msg.params && msg.params.name === 'zhijue_guide'
        ? '# FAKE_GUIDE_CONTENT\\n\\n这是假的智觉导演契约：校验、预览、渲染。\\n\\n- 当前导演宿主是 TRAE + 本契约（已安装为工作区 skill zhijue-director，权威源始终是本文件）。'
        : 'FAKE_TOOL_RESULT';
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text }] } }) + '\\n');
    } else if (msg.id === 2) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [
        { name: 'zhijue_validate', description: 'validate a zhijue project', inputSchema: { type: 'object', properties: { projectPath: { type: 'string', description: 'script.json 绝对路径' } }, required: ['projectPath'] } },
        { name: 'zhijue_render', description: 'render a zhijue video', inputSchema: { type: 'object', properties: { quality: { type: 'string', enum: ['draft', 'final'] } } } },
      ] } }) + '\\n');
    }
  }
});
`

export function fakeMcpServerDeclaration(overrides: Record<string, unknown> = {}): McpServerDeclaration {
  const declaration: McpServerDeclaration = {
    name: 'zhijue',
    command: process.execPath,
    args: ['-e', FAKE_MCP_SERVER_SCRIPT],
    env: [],
  }
  return { ...declaration, ...overrides } as McpServerDeclaration
}

export interface TestEnv {
  dir: string
  workspace: string
  workspace2: string
  dataDir: string
  token: string
  gateway: Gateway
  cleanup(): Promise<void>
}

/** 写一份“已是智序 profile”的桩（bundle 清单含 @zhixu/harness-acp），避免测试真的跑 --dump-config。 */
export function seedZhixuProfile(dshHome: string): void {
  const profile = join(dshHome, 'profiles', 'acp')
  mkdirSync(profile, { recursive: true })
  const cordis = join(profile, 'cordis.yml')
  if (!existsSync(cordis)) writeFileSync(cordis, '# test stub for fake ACP\n')
  const manifest = join(profile, 'package.json')
  if (!existsSync(manifest)) {
    writeFileSync(manifest, JSON.stringify({ dsh: { profile: { bundles: ['@zhixu/harness-acp'] } } }))
  }
}

export async function startGateway(
  overrides: Partial<GatewayConfig> & Record<string, unknown> = {},
  deps: Partial<GatewayDeps> = {},
): Promise<TestEnv> {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-ling-test-'))
  const workspace = join(dir, 'ws1')
  const workspace2 = join(dir, 'ws2')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(workspace2, { recursive: true })
  const dataDir = join(dir, 'data')
  const token = `test-token-${Math.random().toString(36).slice(2)}`
  const { upstreamEnv: extraUpstreamEnv, ...restOverrides } = overrides
  if (restOverrides.dshHome) seedZhixuProfile(restOverrides.dshHome)
  const features = await loadFeatures()
  // mcpServers 只从配置文件读取（loadConfig 不走 overrides）；测试传入时落一份最小 config.json。
  const configPath = join(dir, restOverrides.mcpServers ? 'test-config.json' : 'absent-config.json')
  if (restOverrides.mcpServers) {
    writeFileSync(configPath, JSON.stringify({ mcpServers: restOverrides.mcpServers }), 'utf8')
  }
  const config = loadConfig(
    {
      host: '127.0.0.1',
      port: 0,
      token,
      dataDir,
      dsh: { bin: FAKE_ACP_BIN },
      approvalTimeoutMs: 600,
      idleTimeoutMs: 0,
      promptTimeoutMs: 8000,
      requestTimeoutMs: 8000,
      maxWsPayloadBytes: 64 * 1024,
      dotenvPath: join(dir, 'absent.env'),
      upstreamEnv: {
        FAKE_ACP_STATE: join(dir, 'fake-state.json'),
        FAKE_ACP_RESUME_FAIL_FILE: join(dir, 'resume-fail.flag'),
        ...extraUpstreamEnv,
      },
      ...restOverrides,
    },
    configPath,
    features,
  )
  const gateway = await createGateway(config, undefined, {
    // 测试默认关闭语义向量层与真实文件打开；需要语义/打开断言的用例经 deps 注入 fake 覆盖。
    knowledgeEmbeddings: null,
    openDocument: async () => {},
    listLocalModels: async () => [],
    ...deps,
    features,
  })
  return {
    dir,
    workspace,
    workspace2,
    dataDir,
    token,
    gateway,
    async cleanup() {
      await gateway.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export function connectAttempt(
  url: string,
  origin?: string,
): Promise<{ opened: boolean; statusCode?: number }> {
  return new Promise(resolvePromise => {
    const ws = origin ? new WebSocket(url, { origin }) : new WebSocket(url)
    const done = (result: { opened: boolean; statusCode?: number }): void => {
      try {
        ws.terminate()
      } catch {
        // already closed
      }
      resolvePromise(result)
    }
    ws.on('open', () => done({ opened: true }))
    ws.on('unexpected-response', (_req, res) => {
      res.resume()
      done({ opened: false, statusCode: res.statusCode })
    })
    ws.on('error', () => done({ opened: false }))
  })
}

export class TestClient {
  readonly ws: WebSocket
  readonly messages: ServerMessage[] = []
  private readonly waiters: Array<{
    predicate: (msg: ServerMessage) => boolean
    resolve: (msg: ServerMessage) => void
    reject: (error: Error) => void
    timer: NodeJS.Timeout
  }> = []
  private reqId = 0
  closed = false

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.on('message', data => {
      const msg = JSON.parse(data.toString()) as ServerMessage
      this.messages.push(msg)
      for (const waiter of [...this.waiters]) {
        if (waiter.predicate(msg)) {
          clearTimeout(waiter.timer)
          this.waiters.splice(this.waiters.indexOf(waiter), 1)
          waiter.resolve(msg)
        }
      }
    })
    ws.on('close', () => {
      this.closed = true
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error('websocket closed'))
      }
    })
  }

  static async connect(url: string, origin: string = new URL(url).origin): Promise<TestClient> {
    const ws = new WebSocket(url, { origin })
    await new Promise<void>((resolvePromise, reject) => {
      ws.once('open', () => resolvePromise())
      ws.once('error', error => reject(error))
    })
    return new TestClient(ws)
  }

  static async authed(env: TestEnv): Promise<TestClient> {
    const client = await TestClient.connect(`${env.gateway.url}/ws`)
    const hello = await client.authenticate(env.token)
    if (hello.type !== 'hello') throw new Error('expected hello')
    return client
  }

  authenticate(token: string): Promise<ServerMessage> {
    this.send({ type: 'auth', token })
    return this.waitFor(msg => msg.type === 'hello' || msg.type === 'error', 2000)
  }

  send(obj: unknown): void {
    this.ws.send(JSON.stringify(obj))
  }

  sendRaw(text: string): void {
    this.ws.send(text)
  }

  async request(type: string, payload: Record<string, unknown> = {}): Promise<{
    ok: boolean
    data?: any
    error?: { code: string; message: string }
  }> {
    const reqId = `r${++this.reqId}`
    this.send({ type, reqId, ...payload })
    // 20s：`credentials.save` / 启动时的 `whoami` + `icacls` 是同步子进程，Windows  Defender 扫描或
    // 系统高负载下偶发数秒级停顿（实测单次 save 50ms，极端一次 4s），8s 上限会误判成失败。
    const msg = await this.waitFor(
      candidate => candidate.type === 'result' && candidate.reqId === reqId,
      20000,
    )
    if (msg.type !== 'result') throw new Error('unexpected result shape')
    return msg
  }

  waitFor(predicate: (msg: ServerMessage) => boolean, timeoutMs = 5000): Promise<ServerMessage> {
    for (const existing of this.messages) {
      if (predicate(existing)) return Promise.resolve(existing)
    }
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex(waiter => waiter.timer === timer)
        if (index >= 0) this.waiters.splice(index, 1)
        reject(new Error(`timeout waiting for server message (${timeoutMs}ms)`))
      }, timeoutMs)
      this.waiters.push({ predicate, resolve: resolvePromise, reject, timer })
    })
  }

  /** Wait for an event envelope on a session with seq greater than `afterSeq`. */
  async waitForEvent(
    sessionId: string,
    afterSeq: number,
    predicate: (event: NormalizedEvent) => boolean,
    timeoutMs = 5000,
  ): Promise<{ seq: number; event: NormalizedEvent }> {
    const match = await this.waitFor(
      msg =>
        msg.type === 'event' &&
        msg.sessionId === sessionId &&
        msg.seq > afterSeq &&
        predicate(msg.event),
      timeoutMs,
    )
    if (match.type !== 'event') throw new Error('expected event envelope')
    return { seq: match.seq, event: match.event }
  }

  /** Highest event seq seen for a session so far. */
  lastSeq(sessionId: string): number {
    let seq = 0
    for (const msg of this.messages) {
      if (msg.type === 'event' && msg.sessionId === sessionId && msg.seq > seq) seq = msg.seq
    }
    return seq
  }

  close(): void {
    try {
      this.ws.close()
    } catch {
      // already closed
    }
  }
}

export function eventSeq(messages: ServerMessage[], sessionId: string): Array<{ seq: number; event: NormalizedEvent }> {
  const result: Array<{ seq: number; event: NormalizedEvent }> = []
  for (const msg of messages) {
    if (msg.type === 'event' && msg.sessionId === sessionId) result.push({ seq: msg.seq, event: msg.event })
  }
  return result
}
