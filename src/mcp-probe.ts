/**
 * MCP server 本机只读探测（D51）：用最小 JSON-RPC over stdio 完成
 * initialize → notifications/initialized → tools/list，拿到真实工具清单后立即结束进程。
 *
 * 不依赖 MCP SDK：智灵网关本身只通过 ACP 接触底座，不为探测引入额外依赖。
 * 探测只证明「此刻能握手且工具可枚举」，不代表工具业务调用一定成功。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { McpServerDeclaration } from './mcp.ts'
import type { McpProbeState, McpProbeTool } from './capabilities.ts'

const PROBE_TIMEOUT_MS = 8000
const MAX_TOOLS = 100
const MAX_DESCRIPTION_CHARS = 300
const MAX_SCHEMA_CHARS = 12000
const MAX_TOOL_RESULT_CHARS = 30000
const STDERR_TAIL_CHARS = 800

/**
 * 第三方/创作侧只读文本可能带有宿主自述；在网关出口做最小中性化。
 * 已知产品（如智觉）的用户向说明由 MCP_SERVER_CATALOG.guideText 提供，
 * 不把面向 agent 的完整导演契约直接倾倒到产品界面。
 */
export function toProductGuideText(raw: string): string {
  return raw
    .replace(
      /当前导演宿主是\s*TRAE\s*\+\s*本契约（[^）]*）。?/g,
      '当前内容由智灵以只读方式展示。',
    )
    .replace(/\bTRAE\b/g, '智灵')
    .replace(/\bTrae\b/g, '智灵')
}

interface JsonRpcMessage {
  jsonrpc?: string
  id?: number | string
  method?: string
  result?: unknown
  error?: { message?: unknown }
}

export async function probeMcpServer(server: McpServerDeclaration): Promise<McpProbeState> {
  if (!('command' in server)) {
    return { status: 'unsupported', reason: 'HTTP 插件暂不支持本机探测，配置已随会话加载' }
  }
  const stdio = server

  const startedAt = Date.now()
  return await new Promise<McpProbeState>(resolve => {
    let settled = false
    let child: ChildProcessWithoutNullStreams | null = null
    let buffer = ''
    let stderrTail = ''
    const tools: McpProbeTool[] = []

    const duration = (): number => Date.now() - startedAt

    const finish = (state: McpProbeState): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child?.kill() } catch { /* 进程可能已退出 */ }
      resolve(state)
    }

    const timer = setTimeout(() => {
      finish({ status: 'error', error: '探测超时：8 秒内未完成 MCP 握手', durationMs: duration() })
    }, PROBE_TIMEOUT_MS)

    const send = (message: Record<string, unknown>): void => {
      try { child?.stdin.write(`${JSON.stringify(message)}\n`) } catch { /* 退出中的管道由 exit 收口 */ }
    }

    const handleLine = (line: string): void => {
      const trimmed = line.trim()
      if (!trimmed) return
      let message: JsonRpcMessage
      try {
        message = JSON.parse(trimmed) as JsonRpcMessage
      } catch {
        return // 非 JSON 日志行不影响协议
      }

      if (message.id === 1 && message.result !== undefined) {
        send({ jsonrpc: '2.0', method: 'notifications/initialized' })
        send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
        return
      }

      if (message.id === 2) {
        if (message.error) {
          finish({ status: 'error', error: `tools/list 被拒绝：${String(message.error.message ?? '未知错误')}`, durationMs: duration() })
          return
        }
        const list = (message.result as { tools?: unknown } | null)?.tools
        if (Array.isArray(list)) {
          for (const item of list.slice(0, MAX_TOOLS)) {
            const tool = item as { name?: unknown; description?: unknown; inputSchema?: unknown } | null
            if (tool && typeof tool.name === 'string') {
              const entry: McpProbeTool = {
                name: tool.name,
                ...(typeof tool.description === 'string'
                  ? { description: tool.description.slice(0, MAX_DESCRIPTION_CHARS) }
                  : {}),
              }
              if (tool.inputSchema && schemaWithinLimit(tool.inputSchema)) entry.inputSchema = tool.inputSchema
              tools.push(entry)
            }
          }
        }
        finish({ status: 'ok', toolCount: tools.length, tools, durationMs: duration() })
      }
    }

    try {
      child = spawn(stdio.command, [...stdio.args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          ...Object.fromEntries(stdio.env.map(entry => [entry.name, entry.value])),
        },
      })
    } catch (error) {
      finish({ status: 'error', error: `启动失败：${spawnErrorMessage(error)}`, durationMs: duration() })
      return
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        handleLine(buffer.slice(0, newline))
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-STDERR_TAIL_CHARS)
    })

    child.on('error', error => {
      finish({ status: 'error', error: `启动失败：${spawnErrorMessage(error)}`, durationMs: duration() })
    })

    child.on('exit', (code, signal) => {
      if (settled) return
      const detail = stderrFirstLine(stderrTail)
      finish({
        status: 'error',
        error: `插件进程在握手前退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）${detail ? `：${detail}` : ''}`,
        durationMs: duration(),
      })
    })

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'zhixu-ling-capability-center', version: '1' },
      },
    })
  })
}

function spawnErrorMessage(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOENT') return 'command 路径不存在或对应运行时缺失'
  return error instanceof Error ? error.message : String(error)
}

function stderrFirstLine(tail: string): string {
  const line = tail.split(/\r?\n/).map(item => item.trim()).find(Boolean)
  return line ? line.slice(0, 200) : ''
}

function schemaWithinLimit(schema: unknown): boolean {
  try {
    return JSON.stringify(schema).length <= MAX_SCHEMA_CHARS
  } catch {
    return false // 循环引用等不可序列化 schema 不下发。
  }
}

/**
 * 调用 MCP server 的单个只读工具（D55：契约浏览器读取已登记的 guideTool）。
 * 独立最小 JSON-RPC 客户端：initialize → initialized → tools/call，
 * 只提取 text 内容并截断；不用于任意工具执行（任意调用属 D54 管理/审批范畴）。
 */
export async function callMcpReadOnlyTool(
  server: McpServerDeclaration,
  toolName: string,
  args: Record<string, unknown> = {},
): Promise<string> {
  if (!('command' in server)) throw new Error('HTTP 插件暂不支持本机只读调用')
  const stdio = server
  return await new Promise<string>((resolve, reject) => {
    let settled = false
    let child: ChildProcessWithoutNullStreams | null = null
    let buffer = ''
    let stderrTail = ''

    const cleanup = (): void => {
      clearTimeout(timer)
      try { child?.kill() } catch { /* 已退出 */ }
    }
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const succeed = (text: string): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(text.slice(0, MAX_TOOL_RESULT_CHARS))
    }

    const timer = setTimeout(() => fail(new Error('调用超时：8 秒内未完成 MCP 握手/调用')), PROBE_TIMEOUT_MS)

    const send = (message: Record<string, unknown>): void => {
      try { child?.stdin.write(`${JSON.stringify(message)}\n`) } catch { /* exit 收口 */ }
    }

    const handleLine = (line: string): void => {
      const trimmed = line.trim()
      if (!trimmed) return
      let message: JsonRpcMessage & { id?: number }
      try {
        message = JSON.parse(trimmed) as JsonRpcMessage & { id?: number }
      } catch {
        return
      }
      if (message.id === 1 && message.result !== undefined) {
        send({ jsonrpc: '2.0', method: 'notifications/initialized' })
        send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: args } })
        return
      }
      if (message.id !== 2) return
      if (message.error) {
        fail(new Error(`工具 ${toolName} 被拒绝：${String(message.error.message ?? '未知错误')}`))
        return
      }
      const result = message.result as { isError?: boolean; content?: unknown } | null
      const text = extractTextContent(result?.content)
      if (result?.isError) {
        fail(new Error(text || `工具 ${toolName} 返回 isError`))
        return
      }
      succeed(text)
    }

    try {
      child = spawn(stdio.command, [...stdio.args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ...Object.fromEntries(stdio.env.map(entry => [entry.name, entry.value])) },
      })
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
      return
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        handleLine(buffer.slice(0, newline))
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { stderrTail = `${stderrTail}${chunk}`.slice(-STDERR_TAIL_CHARS) })
    child.on('error', error => fail(error))
    child.on('exit', () => {
      if (!settled) fail(new Error(`插件进程在返回结果前退出：${stderrFirstLine(stderrTail) || '无 stderr'}`))
    })

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'zhixu-ling-contract-browser', version: '1' },
      },
    })
  })
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(block => {
      const item = block as { type?: unknown; text?: unknown } | null
      return item && item.type === 'text' && typeof item.text === 'string' ? item.text : ''
    })
    .filter(Boolean)
    .join('\n')
}
