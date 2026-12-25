/**
 * Everything 搜索的纯逻辑（与 Cordis 解耦）：参数模型、es.exe 参数构造、
 * JSON 输出解析与模型可读格式化，便于无密钥单测与基准。
 *
 * 口径：结果来自本机 Everything 的 NTFS 索引（文件名/路径/大小/修改时间元数据），
 * 不读取文件内容，索引可能略有滞后；`-n maxResults+1` 多取一条用于准确判断
 * `truncated`，超过上限时丢弃多余一条并明确提示。
 */

/** 排序方式（映射到 es.exe `-sort` 的固定取值）。 */
export type EverythingSort = 'date_modified' | 'name' | 'path' | 'size'

/** 结果类型过滤。 */
export type EverythingType = 'files' | 'folders' | 'all'

/** 已校验的搜索参数。 */
export interface EverythingSearchInput {
  /** Everything 搜索语法查询（单个 argv 元素交给 es.exe，不经过 shell）。 */
  query: string
  /** 限定目录（已解析为绝对路径，可省略）。 */
  path?: string
  /** 扩展名过滤（已规范化为 `pdf;docx` 形式，可省略）。 */
  ext?: string
  /** 返回条数上限（1-100）。 */
  maxResults: number
  sort: EverythingSort
  type: EverythingType
}

/** 一条 Everything 结果。 */
export interface EverythingEntry {
  filename: string
  size?: number
  date_modified?: string
}

/** es.exe 进程执行结果。 */
export interface EverythingCommandResult {
  exitCode: number | null
  signal: string | null
  stdout: string
  stdoutTruncated: boolean
  stderr: string
  /** 无法启动 es.exe（例如路径不存在）。 */
  unavailable?: boolean
}

/** 命令执行器（插件用 ctx.subprocess 实现，测试可用假实现）。 */
export type EverythingRunner = (
  argv: readonly string[],
  cwd: string,
  options: { maxBytes: number; signal?: AbortSignal | undefined },
) => Promise<EverythingCommandResult>

export const DEFAULT_ES_PATH = 'C:\\Program Files\\Everything\\es.exe'
export const DEFAULT_MAX_RESULTS = 25
export const MAX_RESULTS_LIMIT = 100

/** es.exe 命令行输出读取预算（100 条 JSON 远小于此值）。 */
export const RAW_OUTPUT_MAX_BYTES = 2 * 1024 * 1024

/** 等待 Everything 数据库加载（刚启动/登录预热期）的上限毫秒数。 */
export const ES_DATABASE_WAIT_MS = 5_000

const SORT_ARGS: Readonly<Record<EverythingSort, string>> = {
  date_modified: 'date-modified-descending',
  name: 'name-ascending',
  path: 'path-ascending',
  size: 'size-descending',
}

const SORT_LABELS: Readonly<Record<EverythingSort, string>> = {
  date_modified: '修改时间倒序',
  name: '名称升序',
  path: '路径升序',
  size: '大小降序',
}

const TYPE_ARGS: Readonly<Record<EverythingType, readonly string[]>> = {
  files: ['/a-d'],
  folders: ['/ad'],
  all: [],
}

/** 是否合法排序取值。 */
export function isEverythingSort(value: unknown): value is EverythingSort {
  return typeof value === 'string' && Object.hasOwn(SORT_ARGS, value)
}

/** 是否合法类型取值。 */
export function isEverythingType(value: unknown): value is EverythingType {
  return typeof value === 'string' && Object.hasOwn(TYPE_ARGS, value)
}

/**
 * 把用户传入的扩展名过滤规范化为 Everything 的 `ext:` 值（小写、去点、`;` 连接）。
 * 非法扩展名抛错，由调用方转为参数错误。
 * @param raw - 用户传入的扩展名串（可逗号/分号/空白分隔）。
 * @returns 规范化后的扩展名过滤串。
 */
export function normalizeExtensionFilter(raw: string): string {
  const parts = raw.trim().split(/[,;\s]+/).filter(Boolean).map(part => part.replace(/^\.+/, '').toLowerCase())
  if (parts.length === 0) throw new Error('ext must contain at least one extension')
  for (const part of parts) {
    if (!/^[a-z0-9][a-z0-9_.-]*$/.test(part)) throw new Error(`invalid extension in ext: ${JSON.stringify(part)}`)
  }
  return [...new Set(parts)].join(';')
}

/**
 * 构造 es.exe 的参数向量（不含 es.exe 路径本身）。所有模型值都作为独立 argv 元素，
 * 查询文本放在最后且不经过 shell；查询以 `-` 开头会被拒绝（否则会被 es.exe 当作开关）。
 * @param input - 已校验的搜索参数。
 * @returns es.exe 参数数组。
 */
export function buildEverythingArgs(input: EverythingSearchInput): string[] {
  const query = input.query.trim()
  const queryParts = [query]
  if (input.ext !== undefined && input.ext.length > 0) queryParts.push(`ext:${input.ext}`)
  return [
    '-n', String(input.maxResults + 1),
    '-timeout', String(ES_DATABASE_WAIT_MS),
    '-json',
    '-size',
    '-dm',
    '-date-format', '1',
    '-sort', SORT_ARGS[input.sort],
    ...TYPE_ARGS[input.type],
    ...input.path !== undefined ? ['-path', input.path] : [],
    queryParts.join(' '),
  ]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 解析 es.exe `-json` 输出为结果数组。空输出表示零结果。
 * @param stdout - es.exe 的完整 stdout。
 * @returns 解析后的结果条目。
 */
export function parseEverythingJson(stdout: string): EverythingEntry[] {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error) {
    throw new Error(`malformed Everything JSON output: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!Array.isArray(parsed)) throw new Error('malformed Everything JSON output: expected an array')
  const entries: EverythingEntry[] = []
  for (const item of parsed) {
    if (!isRecord(item) || typeof item.filename !== 'string' || item.filename.length === 0) continue
    const entry: EverythingEntry = { filename: item.filename }
    if (typeof item.size === 'number' && Number.isFinite(item.size)) entry.size = item.size
    if (typeof item.date_modified === 'string') entry.date_modified = item.date_modified
    entries.push(entry)
  }
  return entries
}

function formatSize(size: number | undefined): string {
  if (size === undefined) return '大小未知'
  return `${String(size).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} B`
}

/**
 * 把搜索参数、结果与耗时渲染成模型可读文本。
 * @param input - 搜索参数。
 * @param entries - 展示条目（已按 maxResults 截断）。
 * @param truncated - 是否因达到上限而截断。
 * @param elapsedMs - 本次查询耗时（毫秒）。
 * @returns 面向模型的文本。
 */
export function formatEverythingResult(
  input: EverythingSearchInput,
  entries: readonly EverythingEntry[],
  truncated: boolean,
  elapsedMs: number,
): string {
  const typeLabel = input.type === 'files' ? '文件' : input.type === 'folders' ? '目录' : '文件与目录'
  const filters = [
    input.path !== undefined ? `路径=${input.path}` : null,
    input.ext !== undefined ? `扩展名=${input.ext}` : null,
    `类型=${typeLabel}`,
    `排序=${SORT_LABELS[input.sort]}`,
    `上限=${input.maxResults}`,
  ].filter((part): part is string => part !== null).join('；')
  const lines = [
    'Everything 全盘文件定位（来源：本机 Everything NTFS 索引，只返回路径/大小/修改时间元数据，不读取文件内容；索引可能略有滞后）',
    `查询：${input.query}（${filters}）`,
  ]
  if (entries.length === 0) {
    lines.push('', '未找到匹配项。可放宽查询、去掉 path/ext 过滤，或确认 Everything 正常模式正在运行且目标盘已索引。')
    return lines.join('\n')
  }
  lines.push(`返回 ${entries.length} 条 | truncated=${truncated ? 'true' : 'false'} | 耗时 ${elapsedMs} ms`)
  for (const entry of entries) {
    lines.push(`- ${entry.filename} | ${formatSize(entry.size)} | ${entry.date_modified ?? '时间未知'}`)
  }
  if (truncated) {
    lines.push('', `结果已截断：只显示前 ${input.maxResults} 条（可能有更多）；请收窄 query/path/ext，或增大 maxResults（上限 ${MAX_RESULTS_LIMIT}）。`)
  }
  return lines.join('\n')
}
