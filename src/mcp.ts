// 智灵 config.json 的通用 MCP Server 声明（ACP 标准线缆形状）归一化与严格校验。
// mcpServers 是通用插槽（默认 []）：智灵不内置任何专用 server，声明随 session/new|resume
// 透传给智序 ACP，由底座 packages/acp/src/mcp.ts 的 mountAcpMcpServers 真正挂载
// （stdio command 必须为绝对路径，http 仅允许 http/https）。

import { isAbsolute, resolve } from 'node:path'

export interface McpNameValue {
  name: string
  value: string
}

/** ACP 线缆上的 MCP Server 声明：stdio 形态不带 `type`（底座只认缺省 type 或 `type:'http'`）。 */
export type McpServerDeclaration =
  | { name: string; command: string; args?: string[]; env?: McpNameValue[] }
  | { name: string; type: 'http'; url: string; headers?: McpNameValue[] }

function failAt(index: number, message: string): never {
  throw new Error(`invalid config mcpServers[${index}]: ${message}`)
}

/** 环境变量/请求头：兼容配置文件友好的对象形式与 ACP 线缆的 {name,value} 数组形式。 */
function toNameValueEntries(raw: unknown, field: string, index: number): McpNameValue[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (Array.isArray(raw)) {
    const seen = new Set<string>()
    return raw.map((entry, i) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        failAt(index, `${field}[${i}] 必须是 {name,value} 对象`)
      }
      const e = entry as Record<string, unknown>
      if (typeof e.name !== 'string' || !e.name.trim() || e.name.includes('\0')) {
        failAt(index, `${field}[${i}].name 必须是非空字符串且不含 NUL`)
      }
      if (typeof e.value !== 'string' || e.value.includes('\0')) {
        failAt(index, `${field}[${i}].value 必须是字符串且不含 NUL`)
      }
      if (seen.has(e.name)) failAt(index, `${field} 存在重复键: ${e.name}`)
      seen.add(e.name)
      return { name: e.name, value: e.value }
    })
  }
  if (typeof raw === 'object') {
    const entries: McpNameValue[] = []
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!name.trim() || name.includes('\0')) failAt(index, `${field} 含非法键名`)
      if (typeof value !== 'string') failAt(index, `${field}.${name} 仅支持字符串值（复杂值请改用 {name,value} 数组）`)
      entries.push({ name, value })
    }
    return entries.length ? entries : undefined
  }
  failAt(index, `${field} 必须是对象或 {name,value} 数组`)
}

/**
 * 把 config.json 的 `mcpServers` 原始值校验并归一化为 ACP 线缆声明。
 * 相对 `command` 相对配置文件目录解析为绝对路径（底座强制）；非法配置在加载时即报错。
 */
export function normalizeMcpServers(raw: unknown, configDir: string): McpServerDeclaration[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('invalid config mcpServers: 必须是数组')

  const names = new Set<string>()
  return raw.map((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) failAt(index, '必须是对象')
    const s = item as Record<string, unknown>

    if (typeof s.name !== 'string' || !s.name.trim() || /[\u0000-\u001f\u007f]/.test(s.name)) {
      failAt(index, 'name 必须是非空字符串且不含控制字符')
    }
    if (names.has(s.name)) failAt(index, `名称重复: ${s.name}`)
    names.add(s.name)

    if (s.type === undefined || s.type === 'stdio') {
      // 底座 mcp.ts 的分支是 `!('type' in server)` 才走 stdio；显式 `type:'stdio'` 会被判为
      // 不支持的传输，因此归一化输出必须剥掉 type 字段。
      if (typeof s.command !== 'string' || !s.command.trim()) failAt(index, 'stdio server 必须有非空 command')
      const command = isAbsolute(s.command) ? s.command : resolve(configDir, s.command)

      let args: string[] | undefined
      if (s.args !== undefined) {
        if (!Array.isArray(s.args) || s.args.some(a => typeof a !== 'string')) {
          failAt(index, 'args 必须是字符串数组')
        }
        if (s.args.length) args = [...(s.args as string[])]
      }
      const env = toNameValueEntries(s.env, 'env', index)
      return {
        name: s.name,
        command,
        ...(args ? { args } : {}),
        ...(env ? { env } : {}),
      }
    }

    if (s.type === 'http') {
      if (typeof s.url !== 'string' || !s.url.trim()) failAt(index, 'http server 必须有非空 url')
      let url: URL
      try {
        url = new URL(s.url)
      } catch {
        failAt(index, 'url 不是合法的绝对 URL')
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') failAt(index, 'url 仅允许 http/https 协议')
      const headers = toNameValueEntries(s.headers, 'headers', index)
      return {
        name: s.name,
        type: 'http',
        url: s.url,
        ...(headers ? { headers } : {}),
      }
    }

    failAt(index, `不支持的 type: ${JSON.stringify(s.type)}（仅支持缺省/stdio 与 http）`)
  })
}
