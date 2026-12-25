/**
 * 智序按需能力 `everything`：注册 `everything_search` 工具，经本机 Everything
 * 命令行 `es.exe` 跨盘快速定位文件/目录（只返回路径元数据，不读取内容）。
 *
 * 运行前提：本机 Everything 普通模式正在运行（服务模式在 Session 0，窗口 IPC
 * 跨会话不通）；本机已启用 `Everything-Admin-Startup` 计划任务登录启动。es.exe
 * 不可用或 IPC 不通时返回可读错误并引导回退 glob/grep/repo-survey。
 */
import type { Context } from '@deepseek-ai/cordis'
import { isAbsolute, resolve } from 'node:path'
import { ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import {
  DEFAULT_ES_PATH,
  DEFAULT_MAX_RESULTS,
  MAX_RESULTS_LIMIT,
  RAW_OUTPUT_MAX_BYTES,
  buildEverythingArgs,
  formatEverythingResult,
  isEverythingSort,
  isEverythingType,
  normalizeExtensionFilter,
  parseEverythingJson,
  type EverythingCommandResult,
  type EverythingRunner,
  type EverythingSearchInput,
} from './everything.ts'

export const name = 'zhixu-everything'
export const inject = ['tools', 'subprocess', 'workingDirectory']

/** 插件配置：es.exe 路径、结果上限与工具超时。 */
export interface EverythingConfig {
  /** es.exe 路径（默认 `C:\Program Files\Everything\es.exe`）。 */
  esPath?: string
  /** 单次返回上限的默认值（1-100，默认 25）。 */
  maxResults?: number
  /** 工具调用超时毫秒数（默认 10000）。 */
  timeoutMs?: number
  /** 子进程终止宽限毫秒数（默认 2000）。 */
  graceMs?: number
}

export { buildEverythingArgs, formatEverythingResult, parseEverythingJson } from './everything.ts'
export type { EverythingEntry, EverythingSearchInput } from './everything.ts'

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_GRACE_MS = 2_000
const STDERR_MAX_BYTES = 64 * 1024

interface RawEverythingArgs {
  query: string
  path?: string
  ext?: string
  maxResults?: number
  sort?: string
  type?: string
}

/** 校验并规范化模型参数（schema 未覆盖的取值约束都在这里 fail loud）。 */
function parseArgs(args: RawEverythingArgs, defaultMaxResults: number): EverythingSearchInput {
  const query = args.query.trim()
  if (query.length === 0) throw new ToolArgsError(['query must be a non-empty string'])
  if (query.startsWith('-')) throw new ToolArgsError(['query must not start with "-" (es.exe would parse it as a switch)'])
  if (args.path !== undefined && args.path.trim().length === 0) throw new ToolArgsError(['path must be a non-empty string when given'])
  let ext: string | undefined
  if (args.ext !== undefined) {
    try {
      ext = normalizeExtensionFilter(args.ext)
    } catch (error) {
      throw new ToolArgsError([error instanceof Error ? error.message : String(error)])
    }
  }
  const maxResults = args.maxResults ?? defaultMaxResults
  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > MAX_RESULTS_LIMIT) {
    throw new ToolArgsError([`maxResults must be an integer between 1 and ${MAX_RESULTS_LIMIT}`])
  }
  const sort = args.sort ?? 'date_modified'
  if (!isEverythingSort(sort)) throw new ToolArgsError(['sort must be one of date_modified, name, path, size'])
  const type = args.type ?? 'files'
  if (!isEverythingType(type)) throw new ToolArgsError(['type must be one of files, folders, all'])
  return {
    query,
    ...args.path !== undefined ? { path: args.path } : {},
    ...ext !== undefined ? { ext } : {},
    maxResults,
    sort,
    type,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 安装 everything 工具。
 * @param ctx - Cordis 上下文（需要 tools/subprocess/workingDirectory）。
 * @param config - es.exe 路径、默认上限与超时配置。
 */
export function apply(ctx: Context, config: EverythingConfig = {}): void {
  const esPath = config.esPath ?? DEFAULT_ES_PATH
  const defaultMaxResults = config.maxResults ?? DEFAULT_MAX_RESULTS
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const graceMs = config.graceMs ?? DEFAULT_GRACE_MS

  const run: EverythingRunner = async (argv, cwd, options): Promise<EverythingCommandResult> => {
    try {
      const handle = await ctx.subprocess.spawn({
        argv: [esPath, ...argv],
        cwd,
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: options.maxBytes },
          stderr: { maxBytes: STDERR_MAX_BYTES },
        },
        graceMs,
        ...options.signal !== undefined ? { signal: options.signal } : {},
      })
      const outcome = await handle.done
      const stdout = handle.collected.stdout?.readFrom(0)
      const stderr = handle.collected.stderr?.readFrom(0)
      return {
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        stdout: stdout?.text ?? '',
        stdoutTruncated: stdout?.lossy ?? false,
        stderr: stderr?.text ?? '',
      }
    } catch (error) {
      if (options.signal?.aborted === true) {
        const aborted = new Error('everything_search aborted')
        aborted.name = 'AbortError'
        throw aborted
      }
      return {
        exitCode: null,
        signal: null,
        stdout: '',
        stdoutTruncated: false,
        stderr: errorMessage(error),
        unavailable: true,
      }
    }
  }

  ctx.tools.register(defineTool({
    name: 'everything_search',
    description: 'Locate files or folders across the whole computer by filename, path, extension, size, or date via the local '
      + 'Everything index (es.exe) in milliseconds. Returns path metadata only (filename, size, modified time) and never reads '
      + 'file contents; the index may lag slightly. Use for locating files outside the current workspace; for workspace '
      + 'content search or repository statistics prefer grep/glob/repo_survey.',
    parameters: {
      query: { type: 'string', required: true, description: 'Everything search text (filename words, wildcards, or Everything filters like ext:pdf; combine with the structured parameters below).' },
      path: { type: 'string', description: 'Directory to restrict the search to. Defaults to no restriction (whole computer); a relative path resolves against the session workspace.' },
      ext: { type: 'string', description: 'Extension filter (one or more, comma/semicolon/space separated, e.g. "pdf,docx" or ".png"). Matched case-insensitively.' },
      maxResults: { type: 'number', description: `Maximum results to return (1-${MAX_RESULTS_LIMIT}, default ${defaultMaxResults}). Results reaching the limit are reported as truncated.` },
      sort: { type: 'string', enum: ['date_modified', 'name', 'path', 'size'], description: 'Result ordering (default date_modified: newest modified first).' },
      type: { type: 'string', enum: ['files', 'folders', 'all'], description: 'Restrict result type (default files).' },
    },
    timeoutMs,
    host: 'bound',
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean', required: true },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      const input = parseArgs(args, defaultMaxResults)
      const cwd = exec.agent === undefined
        ? process.cwd()
        : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      const displayPath = input.path === undefined
        ? undefined
        : isAbsolute(input.path) ? input.path : resolve(cwd, input.path)
      const searchInput: EverythingSearchInput = displayPath === undefined ? input : { ...input, path: displayPath }
      const startedAt = Date.now()
      let result: EverythingCommandResult
      try {
        result = await run(buildEverythingArgs(searchInput), cwd, { maxBytes: RAW_OUTPUT_MAX_BYTES, signal: exec.signal })
      } catch (error) {
        return { ok: false, message: `Everything 搜索失败：${errorMessage(error)}` }
      }
      if (result.unavailable === true) {
        return {
          ok: false,
          message: `Everything 搜索不可用：无法启动 es.exe（${esPath}）：${result.stderr}。请确认已安装 Everything 与 es.exe，或在插件配置 esPath 指定路径；工作区内查找请改用 glob/grep，仓库统计用 repo-survey。`,
        }
      }
      if (result.exitCode !== 0) {
        const detail = result.stderr.trim() || result.stdout.trim()
        return {
          ok: false,
          message: `Everything 搜索失败（es.exe exit ${String(result.exitCode)}）${detail.length > 0 ? `：${detail}` : ''}。通常是 Everything 正常模式未运行或 IPC 不通；请确认本机 Everything 正在运行（计划任务 Everything-Admin-Startup），工作区内查找改用 glob/grep。`,
        }
      }
      if (result.stdoutTruncated) {
        return { ok: false, message: 'Everything 输出超过 2 MiB 读取预算而无法完整解析；请收窄查询/路径或降低 maxResults。' }
      }
      let entries
      try {
        entries = parseEverythingJson(result.stdout)
      } catch (error) {
        return { ok: false, message: `Everything 输出解析失败：${errorMessage(error)}；原始输出开头：${result.stdout.slice(0, 200)}` }
      }
      const truncated = entries.length > searchInput.maxResults
      const shown = truncated ? entries.slice(0, searchInput.maxResults) : entries
      const elapsedMs = Date.now() - startedAt
      return { ok: true, message: formatEverythingResult(searchInput, shown, truncated, elapsedMs) }
    },
  }))
}
