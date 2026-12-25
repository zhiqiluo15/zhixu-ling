/**
 * 仓库概览采集与格式化（与 Cordis 解耦的纯逻辑，便于无密钥单测与基准）。
 *
 * 文件清单优先来自 `git ls-files`（已跟踪 + 未被忽略的新文件，天然排除
 * `.gitignore` 忽略项如 node_modules 与 `.git` 元数据）；目录不在 git 仓库内或
 * git 不可用时回退到内置 ripgrep 的 `--files` 文件清单。随后在 Node 侧并发
 * stat/read 统计字节、LOC（文本文件按换行符计行；二进制与超大文件不计 LOC）、
 * 测试文件数、扩展名/目录分布、清单文件与最近提交历史。
 *
 * 口径固定并在模型输出中显式声明：`complete` 表示统计覆盖文件清单中的每个
 * 文件（未因 maxFiles 截断、无读取失败、文件清单未缺失）；`truncated` 表示
 * 某个展示表因展示上限省略了条目（省略的条目仍计入总计）。
 */

import { lstat, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** 文件清单来源：git 索引（含未忽略新文件）或内置 ripgrep 遍历。 */
export type SurveySource = 'git' | 'ripgrep'

/** 一条外部命令请求：`git` 直接执行，`rg` 由调用方替换为打包的 ripgrep。 */
export interface SurveyCommand {
  executable: 'git' | 'rg'
  argv: readonly string[]
}

/** 单条外部命令的执行结果。 */
export interface SurveyCommandResult {
  exitCode: number | null
  signal: string | null
  stdout: string
  /** stdout 是否因超过预算被截断。 */
  stdoutTruncated: boolean
  stderr: string
  /** 命令无法启动（例如可执行文件不存在）；调用方据此决定回退或失败。 */
  unavailable?: boolean
}

/** 命令执行器：插件用 ctx.subprocess 实现，测试/基准可用 Node 子进程实现。 */
export type SurveyCommandRunner = (
  command: SurveyCommand,
  cwd: string,
  options: { maxBytes: number; signal?: AbortSignal | undefined },
) => Promise<SurveyCommandResult>

/** 仓库概览的输入参数（路径已由调用方解析为绝对目录）。 */
export interface SurveyOptions {
  rootDir: string
  /** 模型可见的根目录标签（如 "." 或用户传入的 path）。 */
  rootLabel: string
  /** 目录结构表的最大深度（默认 2；0 表示不列目录）。 */
  maxDepth?: number
  /** 最近提交条数（默认 5；0 表示跳过历史）。 */
  history?: number
  /** 统计文件数上限（默认 20000；超过则 complete=false）。 */
  maxFiles?: number
  /** 计入 LOC 的单文件字节上限（默认 2 MiB；更大文件只计字节）。 */
  maxLocBytes?: number
  signal?: AbortSignal
  run: SurveyCommandRunner
}

/** 扩展名统计行。 */
export interface ExtensionStat {
  extension: string
  files: number
  bytes: number
  loc: number
}

/** 目录统计行（递归汇总该目录下所有文件）。 */
export interface DirectoryStat {
  path: string
  depth: number
  files: number
  bytes: number
  loc: number
  testFiles: number
}

/** 识别到的工程清单文件。 */
export interface ManifestInfo {
  kind: string
  path: string
  name?: string
  version?: string
}

/** 一条最近提交。 */
export interface CommitInfo {
  hash: string
  date: string
  subject: string
}

/** 根目录文件统计（不属于任何子目录的文件）。 */
export interface RootFileStat {
  files: number
  bytes: number
  loc: number
}

/** 仓库概览的完整结果（对应工具 canonical value）。 */
export interface RepoSurveyResult {
  root: string
  source: SurveySource
  complete: boolean
  truncated: boolean
  elapsedMs: number
  maxLocBytes: number
  totals: {
    files: number
    bytes: number
    loc: number
    testFiles: number
    binaryFiles: number
    largeFilesSkipped: number
    unreadableFiles: number
    symlinksSkipped: number
    missingFiles: number
    rootFiles: RootFileStat
  }
  extensions: ExtensionStat[]
  otherExtensions?: { count: number; files: number; bytes: number; loc: number }
  directories: DirectoryStat[]
  directoriesOmitted: number
  manifests: ManifestInfo[]
  manifestCount: number
  history: CommitInfo[]
  commitCount?: number
  rootPackage?: { name?: string; version?: string; description?: string }
  notes: string[]
}

export const DEFAULT_MAX_DEPTH = 2
export const MAX_DEPTH_LIMIT = 6
export const DEFAULT_HISTORY = 5
export const HISTORY_LIMIT = 50
export const DEFAULT_MAX_FILES = 50_000
export const DEFAULT_MAX_LOC_BYTES = 2 * 1024 * 1024
export const MAX_EXTENSIONS_SHOWN = 12
export const MAX_DIRECTORIES_SHOWN = 50
export const MAX_MANIFESTS_SHOWN = 20

/** 文件清单输出的字节上限；超过时报告清单溢出而不是静默截断统计。 */
const LIST_OUTPUT_MAX_BYTES = 32 * 1024 * 1024
const HISTORY_OUTPUT_MAX_BYTES = 512 * 1024
const STAT_CONCURRENCY = 64

/** 明显二进制扩展名：不读取内容做 LOC，直接归为二进制文件。 */
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.avif',
  '.pdf', '.zip', '.gz', '.bz2', '.xz', '.7z', '.rar', '.tar', '.jar', '.war', '.ear',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a', '.lib', '.class', '.pyc', '.pyo',
  '.wasm', '.node', '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.wav', '.ogg', '.flac', '.avi', '.mov', '.mkv', '.webm',
  '.sqlite', '.db', '.parquet', '.xlsx', '.xls', '.docx', '.doc', '.pptx', '.ppt',
])
const MANIFEST_KINDS = new Map<string, string>([
  ['package.json', 'package.json'],
  ['pyproject.toml', 'pyproject.toml'],
  ['Cargo.toml', 'Cargo.toml'],
  ['go.mod', 'go.mod'],
  ['pom.xml', 'pom.xml'],
])
const VCS_DIRS = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl'] as const

/** 概览采集失败（目标不存在、文件清单不可用等），由工具层转为可见错误。 */
export class SurveyError extends Error {
  readonly code: 'SURVEY_TARGET_INVALID' | 'SURVEY_LIST_FAILED' | 'SURVEY_LIST_OVERFLOW' | 'SURVEY_ABORTED'

  constructor(message: string, code: SurveyError['code']) {
    super(message)
    this.name = 'SurveyError'
    this.code = code
  }
}

function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new SurveyError('repo_survey 已被取消或超时', 'SURVEY_ABORTED')
}

/** 把 `\` 与重复/前导 `./` 归一为 `/` 分隔的相对路径。 */
export function normalizeListedPath(raw: string): string {
  let path = raw.replaceAll('\\', '/')
  while (path.startsWith('./')) path = path.slice(2)
  return path
}

function splitNulOrLines(text: string, separator: '\0' | '\n'): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  for (const piece of text.split(separator)) {
    if (piece.length === 0) continue
    const normalized = normalizeListedPath(piece)
    if (normalized.length === 0 || seen.has(normalized)) continue
    seen.add(normalized)
    paths.push(normalized)
  }
  return paths
}

interface FileListOutcome {
  paths: string[]
  source: SurveySource
  complete: boolean
  notes: string[]
}

async function acquireFileList(options: SurveyOptions): Promise<FileListOutcome> {
  const { rootDir, signal, run } = options
  const notes: string[] = []
  let gitFailure = ''
  try {
    const git = await run(
      { executable: 'git', argv: ['-c', 'core.quotepath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'] },
      rootDir,
      { maxBytes: LIST_OUTPUT_MAX_BYTES, signal },
    )
    if (git.exitCode === 0 && !git.unavailable) {
      if (git.stdoutTruncated) {
        throw new SurveyError('git ls-files 输出超过 32 MiB 清单预算；请用 path 缩小统计目录', 'SURVEY_LIST_OVERFLOW')
      }
      return { paths: splitNulOrLines(git.stdout, '\0'), source: 'git', complete: true, notes }
    }
    gitFailure = git.unavailable === true ? 'git 不可用' : git.stderr.trim()
  } catch (error) {
    if (error instanceof SurveyError) throw error
    gitFailure = error instanceof Error ? error.message : String(error)
  }

  const rg = await run(
    {
      executable: 'rg',
      argv: [
        '--files', '--null', '--hidden', '--no-require-git',
        ...VCS_DIRS.flatMap(name => [`--glob=!**/${name}`, `--glob=!**/${name}/**`]),
      ],
    },
    rootDir,
    { maxBytes: LIST_OUTPUT_MAX_BYTES, signal },
  )
  if (rg.unavailable === true) {
    throw new SurveyError(`文件清单不可用：git 失败（${gitFailure || '未知原因'}）且内置 ripgrep 无法启动（${rg.stderr}）`, 'SURVEY_LIST_FAILED')
  }
  if (rg.exitCode !== 0 && rg.exitCode !== 1 && rg.stdout.length === 0) {
    throw new SurveyError(`文件清单不可用：git 失败（${gitFailure || '未知原因'}）；ripgrep 失败（exit ${String(rg.exitCode)}）${rg.stderr.length > 0 ? `：${rg.stderr.trim()}` : ''}`, 'SURVEY_LIST_FAILED')
  }
  if (rg.stdoutTruncated) {
    throw new SurveyError('ripgrep 文件清单输出超过 32 MiB 预算；请用 path 缩小统计目录', 'SURVEY_LIST_OVERFLOW')
  }
  const paths = splitNulOrLines(rg.stdout, '\0')
  const partial = rg.exitCode === 2
  notes.push(partial
    ? `文件清单部分失败（ripgrep exit 2）：${rg.stderr.trim() || '部分路径无法读取'}；统计只覆盖可读取的文件。`
    : '目录不在 git 仓库内（或 git 不可用），文件清单改用内置 ripgrep：尊重 .gitignore/.ignore，含隐藏文件，排除 VCS 元数据。')
  return { paths, source: 'ripgrep', complete: !partial, notes }
}

function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot) : '(no extension)'
}

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** 测试文件启发式：test(s)/__tests__/spec(s) 目录，或常见 test/spec 命名。 */
export function isTestFile(path: string): boolean {
  const lower = path.toLowerCase()
  const base = basenameOf(lower)
  if (/\.(test|spec)\.[^./]+$/.test(base)) return true
  if (/^test_.*\.py$/.test(base) || /_test\.(go|py|rb|rs|ts|js)$/.test(base) || /tests?\.(py|js|ts)$/.test(base)) return true
  const directories = lower.split('/').slice(0, -1)
  return directories.some(segment => segment === 'test' || segment === 'tests' || segment === '__tests__' || segment === 'spec' || segment === 'specs')
}

function countLines(buffer: Uint8Array): number {
  if (buffer.length === 0) return 0
  let lines = 0
  let position = buffer.indexOf(0x0a)
  while (position !== -1) {
    lines += 1
    position = buffer.indexOf(0x0a, position + 1)
  }
  if (buffer[buffer.length - 1] !== 0x0a) lines += 1
  return lines
}

function containsNul(buffer: Uint8Array): boolean {
  return buffer.includes(0)
}

async function mapLimit<T, R>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const count = Math.min(limit, items.length)
  const runners = Array.from({ length: count }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      const item = items[index]
      if (item === undefined) return
      results[index] = await worker(item, index)
    }
  })
  await Promise.all(runners)
  return results
}

interface FileStatOutcome {
  bytes: number
  loc: number
  testFile: boolean
  binary: boolean
  largeSkipped: boolean
  unreadable: boolean
  symlink: boolean
  missing: boolean
}

async function statOne(rootDir: string, relativePath: string, isTest: boolean, maxLocBytes: number): Promise<FileStatOutcome> {
  const empty: FileStatOutcome = {
    bytes: 0, loc: 0, testFile: isTest, binary: false, largeSkipped: false, unreadable: false, symlink: false, missing: false,
  }
  const absolute = join(rootDir, ...relativePath.split('/'))
  let info: Awaited<ReturnType<typeof lstat>>
  try {
    info = await lstat(absolute)
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ...empty, missing: true }
    return { ...empty, unreadable: true }
  }
  if (info.isSymbolicLink()) return { ...empty, symlink: true }
  if (!info.isFile()) return { ...empty, missing: true }
  const bytes = info.size
  if (bytes === 0) return { ...empty, bytes: 0 }
  const extension = extensionOf(relativePath)
  if (BINARY_EXTENSIONS.has(extension)) return { ...empty, bytes, binary: true }
  if (bytes > maxLocBytes) return { ...empty, bytes, largeSkipped: true }
  try {
    const buffer = await readFile(absolute)
    if (containsNul(buffer)) return { ...empty, bytes, binary: true }
    return { ...empty, bytes, loc: countLines(buffer) }
  } catch {
    return { ...empty, bytes, unreadable: true }
  }
}

function parsePackageJson(buffer: Buffer): { name?: string; version?: string; description?: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(buffer.toString('utf8'))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const record = parsed as { name?: unknown; version?: unknown; description?: unknown }
    const result: { name?: string; version?: string; description?: string } = {}
    if (typeof record.name === 'string') result.name = record.name
    if (typeof record.version === 'string') result.version = record.version
    if (typeof record.description === 'string') result.description = record.description
    return result
  } catch {
    return undefined
  }
}

async function readRootPackage(rootDir: string, signal: AbortSignal | undefined): Promise<{ rootPackage?: RepoSurveyResult['rootPackage']; manifest?: ManifestInfo }> {
  checkAborted(signal)
  try {
    const buffer = await readFile(join(rootDir, 'package.json'))
    const parsed = parsePackageJson(buffer)
    if (parsed === undefined) return {}
    const manifest: ManifestInfo = { kind: 'package.json', path: 'package.json', ...parsed.name !== undefined ? { name: parsed.name } : {}, ...parsed.version !== undefined ? { version: parsed.version } : {} }
    return {
      rootPackage: {
        ...parsed.name !== undefined ? { name: parsed.name } : {},
        ...parsed.version !== undefined ? { version: parsed.version } : {},
        ...parsed.description !== undefined ? { description: parsed.description } : {},
      },
      manifest,
    }
  } catch {
    return {}
  }
}

function applyPackageFields(info: ManifestInfo, parsed: { name?: string; version?: string } | undefined): ManifestInfo {
  if (parsed?.name !== undefined) info.name = parsed.name
  if (parsed?.version !== undefined) info.version = parsed.version
  return info
}

async function readManifest(rootDir: string, relativePath: string, kind: string, signal: AbortSignal | undefined): Promise<ManifestInfo> {
  const info: ManifestInfo = { kind, path: relativePath }
  if (kind !== 'package.json') return info
  checkAborted(signal)
  try {
    return applyPackageFields(info, parsePackageJson(await readFile(join(rootDir, ...relativePath.split('/')))))
  } catch (_unreadableManifest) {
    // 清单内容只作补充信息，读取失败不影响统计。
  }
  return info
}

function parseCommitCount(result: Awaited<ReturnType<SurveyCommandRunner>>): number | undefined {
  if (result.exitCode !== 0) return undefined
  const parsed = Number.parseInt(result.stdout.trim(), 10)
  return Number.isFinite(parsed) ? parsed : undefined
}

function splitHistoryOutput(stdout: string): CommitInfo[] {
  const commits: CommitInfo[] = []
  for (const line of stdout.split('\n')) {
    if (line.length === 0) continue
    const firstTab = line.indexOf('\t')
    const secondTab = firstTab === -1 ? -1 : line.indexOf('\t', firstTab + 1)
    if (firstTab === -1 || secondTab === -1) continue
    commits.push({
      hash: line.slice(0, firstTab),
      date: line.slice(firstTab + 1, secondTab),
      subject: line.slice(secondTab + 1),
    })
  }
  return commits
}

/**
 * 采集一个目录的仓库概览。
 * @param options - 目标目录、展示参数、上限与命令执行器。
 * @returns 完整统计结果（含 complete/truncated 与口径说明）。
 */
export async function surveyRepository(options: SurveyOptions): Promise<RepoSurveyResult> {
  const startedAt = Date.now()
  const { rootDir, rootLabel, signal, run } = options
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  const historyLimit = options.history ?? DEFAULT_HISTORY
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES
  const maxLocBytes = options.maxLocBytes ?? DEFAULT_MAX_LOC_BYTES
  checkAborted(signal)

  let targetInfo: Awaited<ReturnType<typeof stat>>
  try {
    targetInfo = await stat(rootDir)
  } catch (error) {
    throw new SurveyError(`目标目录不存在或无法访问：${rootLabel}（${error instanceof Error ? error.message : String(error)}）`, 'SURVEY_TARGET_INVALID')
  }
  if (!targetInfo.isDirectory()) {
    throw new SurveyError(`目标不是目录：${rootLabel}`, 'SURVEY_TARGET_INVALID')
  }

  const listed = await acquireFileList(options)
  checkAborted(signal)
  const notes = [...listed.notes]
  let complete = listed.complete
  let truncated = false
  const discovered = listed.paths.length

  let selected = listed.paths
  if (discovered > maxFiles) {
    const sorted = [...listed.paths].sort((a, b) => a.localeCompare(b))
    selected = sorted.slice(0, maxFiles)
    complete = false
    notes.push(`文件清单共 ${discovered} 个，超过上限 maxFiles=${maxFiles}，只统计按路径排序的前 ${maxFiles} 个；可用 path 缩小范围后重试。`)
  }

  const extensions = new Map<string, ExtensionStat>()
  const directories = new Map<string, DirectoryStat>()
  const rootFiles: RootFileStat = { files: 0, bytes: 0, loc: 0 }
  const totals = {
    files: 0, bytes: 0, loc: 0, testFiles: 0, binaryFiles: 0,
    largeFilesSkipped: 0, unreadableFiles: 0, symlinksSkipped: 0, missingFiles: 0,
    rootFiles,
  }

  const outcomes = await mapLimit(selected, STAT_CONCURRENCY, async (relativePath) => {
    checkAborted(signal)
    return statOne(rootDir, relativePath, isTestFile(relativePath), maxLocBytes)
  })

  for (let index = 0; index < selected.length; index += 1) {
    const relativePath = selected[index]
    const outcome = outcomes[index]
    if (relativePath === undefined || outcome === undefined) continue
    if (outcome.missing) { totals.missingFiles += 1; continue }
    if (outcome.symlink) { totals.symlinksSkipped += 1; continue }
    if (outcome.unreadable) {
      totals.unreadableFiles += 1
      complete = false
      continue
    }
    totals.files += 1
    totals.bytes += outcome.bytes
    totals.loc += outcome.loc
    if (outcome.testFile) totals.testFiles += 1
    if (outcome.binary) totals.binaryFiles += 1
    if (outcome.largeSkipped) totals.largeFilesSkipped += 1

    const extension = extensionOf(relativePath)
    const extEntry = extensions.get(extension) ?? { extension, files: 0, bytes: 0, loc: 0 }
    extEntry.files += 1
    extEntry.bytes += outcome.bytes
    extEntry.loc += outcome.loc
    extensions.set(extension, extEntry)

    const segments = relativePath.split('/')
    const directorySegments = segments.slice(0, -1)
    if (directorySegments.length === 0) {
      rootFiles.files += 1
      rootFiles.bytes += outcome.bytes
      rootFiles.loc += outcome.loc
    } else {
      const limit = Math.min(maxDepth, directorySegments.length)
      for (let depth = 1; depth <= limit; depth += 1) {
        const path = directorySegments.slice(0, depth).join('/')
        const dirEntry = directories.get(path) ?? { path, depth, files: 0, bytes: 0, loc: 0, testFiles: 0 }
        dirEntry.files += 1
        dirEntry.bytes += outcome.bytes
        dirEntry.loc += outcome.loc
        if (outcome.testFile) dirEntry.testFiles += 1
        directories.set(path, dirEntry)
      }
    }
  }

  if (totals.unreadableFiles > 0) {
    notes.push(`有 ${totals.unreadableFiles} 个文件读取失败，未计入统计（complete=false）。`)
  }

  const allExtensions = [...extensions.values()].sort((a, b) => b.bytes - a.bytes || b.files - a.files || a.extension.localeCompare(b.extension))
  let extShown = allExtensions
  let otherExtensions: RepoSurveyResult['otherExtensions']
  if (allExtensions.length > MAX_EXTENSIONS_SHOWN) {
    extShown = allExtensions.slice(0, MAX_EXTENSIONS_SHOWN)
    const rest = allExtensions.slice(MAX_EXTENSIONS_SHOWN)
    otherExtensions = {
      count: rest.length,
      files: rest.reduce((sum, entry) => sum + entry.files, 0),
      bytes: rest.reduce((sum, entry) => sum + entry.bytes, 0),
      loc: rest.reduce((sum, entry) => sum + entry.loc, 0),
    }
    truncated = true
    notes.push(`扩展名表按字节只列前 ${MAX_EXTENSIONS_SHOWN} 种；其余 ${otherExtensions.count} 种合计显示为「其他扩展名」（数据仍计入总计）。`)
  }

  const allDirectories = [...directories.values()].sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path))
  let directoryShown = allDirectories
  let directoriesOmitted = 0
  if (allDirectories.length > MAX_DIRECTORIES_SHOWN) {
    directoryShown = allDirectories.slice(0, MAX_DIRECTORIES_SHOWN)
    directoriesOmitted = allDirectories.length - MAX_DIRECTORIES_SHOWN
    truncated = true
    notes.push(`目录表按字节只列前 ${MAX_DIRECTORIES_SHOWN} 个目录；另有 ${directoriesOmitted} 个目录未列出（其数据仍计入总计与上级目录）。`)
  }
  directoryShown = [...directoryShown].sort((a, b) => a.path.localeCompare(b.path) || a.depth - b.depth)

  const manifestEntries = selected
    .map(path => ({ path, kind: MANIFEST_KINDS.get(basenameOf(path)) }))
    .filter((entry): entry is { path: string; kind: string } => entry.kind !== undefined)
    .sort((a, b) => a.path.localeCompare(b.path))
  const manifestCount = manifestEntries.length
  const manifestShown = manifestEntries.slice(0, MAX_MANIFESTS_SHOWN)
  if (manifestCount > MAX_MANIFESTS_SHOWN) {
    truncated = true
    notes.push(`清单文件共 ${manifestCount} 个，只列按路径排序的前 ${MAX_MANIFESTS_SHOWN} 个。`)
  }
  const manifests = await Promise.all(manifestShown.map(entry => readManifest(rootDir, entry.path, entry.kind, signal)))

  const rootInfo = await readRootPackage(rootDir, signal)
  if (rootInfo.manifest !== undefined && !manifests.some(entry => entry.path === 'package.json')) {
    manifests.unshift(rootInfo.manifest)
  }

  let history: CommitInfo[] = []
  let commitCount: number | undefined
  if (historyLimit > 0 && listed.source === 'git' && signal?.aborted !== true) {
    try {
      const log = await run(
        { executable: 'git', argv: ['-c', 'core.quotepath=false', 'log', `-n${historyLimit}`, '--date=short', '--pretty=format:%h%x09%ad%x09%s'] },
        rootDir,
        { maxBytes: HISTORY_OUTPUT_MAX_BYTES, signal },
      )
      if (log.exitCode === 0) history = splitHistoryOutput(log.stdout)
    } catch (error) {
      if (error instanceof SurveyError) throw error
      notes.push(`最近提交读取失败：${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      commitCount = parseCommitCount(await run(
        { executable: 'git', argv: ['rev-list', '--count', 'HEAD'] },
        rootDir,
        { maxBytes: 1024, signal },
      ))
    } catch (_missingCommitHistory) {
      // 提交总数只是附加信息；仓库还没有提交时 git 也会失败。
    }
  }

  const elapsedMs = Date.now() - startedAt
  return {
    root: rootLabel,
    source: listed.source,
    complete,
    truncated,
    elapsedMs,
    maxLocBytes,
    totals,
    extensions: extShown,
    ...otherExtensions !== undefined ? { otherExtensions } : {},
    directories: directoryShown,
    directoriesOmitted,
    manifests,
    manifestCount,
    history,
    ...commitCount !== undefined ? { commitCount } : {},
    ...rootInfo.rootPackage !== undefined ? { rootPackage: rootInfo.rootPackage } : {},
    notes,
  }
}

function formatInt(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * 把概览结果渲染成紧凑的模型可读文本。
 * @param result - 采集结果。
 * @returns 供工具结果展示的多行文本。
 */
export function formatSurveyResult(result: RepoSurveyResult): string {
  const lines: string[] = []
  const sourceText = result.source === 'git'
    ? 'git ls-files（已跟踪 + 未忽略的新文件；尊重 .gitignore，排除 .git 等 VCS 元数据）'
    : '内置 ripgrep 文件清单（尊重 .gitignore/.ignore，含隐藏文件，排除 VCS 元数据）'
  const rootLabel = result.root === '.' ? '当前工作目录' : result.root
  lines.push(
    `仓库概览：${rootLabel}`,
    `来源：${sourceText}`,
    `完整：${result.complete ? '是' : '否'}；展示截断：${result.truncated ? '是' : '否'}；耗时：${result.elapsedMs} ms`,
    '',
    `总计：${formatInt(result.totals.files)} 个文件 | ${formatBytes(result.totals.bytes)}（${formatInt(result.totals.bytes)} B）| ${formatInt(result.totals.loc)} 行代码（LOC）| 测试文件 ${formatInt(result.totals.testFiles)} 个`,
    `  根目录文件：${formatInt(result.totals.rootFiles.files)} 个 | ${formatInt(result.totals.rootFiles.bytes)} B | ${formatInt(result.totals.rootFiles.loc)} LOC`,
    `  二进制文件 ${formatInt(result.totals.binaryFiles)} 个（不计 LOC）；>${formatBytes(result.maxLocBytes)} 跳过 LOC ${formatInt(result.totals.largeFilesSkipped)} 个；无法读取 ${formatInt(result.totals.unreadableFiles)} 个；符号链接跳过 ${formatInt(result.totals.symlinksSkipped)} 个；清单中缺失 ${formatInt(result.totals.missingFiles)} 个`,
    '口径：LOC=文本文件按换行符计行（二进制与超大文件不计）；测试文件=路径含 test(s)/__tests__/spec(s) 目录或 *.test.* / *.spec.* / test_* / *_test 等命名。',
  )
  if (result.rootPackage !== undefined) {
    const parts = [result.rootPackage.name, result.rootPackage.version].filter((part): part is string => part !== undefined && part.length > 0)
    const description = result.rootPackage.description !== undefined ? ` — ${result.rootPackage.description}` : ''
    lines.push(`根包：${parts.join(' ') || '(未命名)'}${description}`)
  }
  lines.push('', `按扩展名（按字节排序，前 ${MAX_EXTENSIONS_SHOWN} 种）：`)
  for (const entry of result.extensions) {
    lines.push(`- ${entry.extension} | ${formatInt(entry.files)} 文件 | ${formatInt(entry.bytes)} B | ${formatInt(entry.loc)} LOC`)
  }
  if (result.otherExtensions !== undefined) {
    const other = result.otherExtensions
    lines.push(`- 其他 ${other.count} 种扩展名 | ${formatInt(other.files)} 文件 | ${formatInt(other.bytes)} B | ${formatInt(other.loc)} LOC`)
  }
  lines.push('', `按目录（递归汇总，最大深度内按字节列前 ${MAX_DIRECTORIES_SHOWN} 个）：`)
  if (result.directories.length === 0) {
    lines.push('- （最大深度为 0 或没有子目录）')
  }
  for (const directory of result.directories) {
    const indent = '  '.repeat(Math.max(0, directory.depth - 1))
    const tests = directory.testFiles > 0 ? ` | 测试 ${formatInt(directory.testFiles)}` : ''
    lines.push(`${indent}${directory.path}/ | ${formatInt(directory.files)} 文件 | ${formatInt(directory.bytes)} B | ${formatInt(directory.loc)} LOC${tests}`)
  }
  if (result.directoriesOmitted > 0) lines.push(`- 另有 ${result.directoriesOmitted} 个目录未列出（计入总计）`)
  lines.push('', `清单文件（共 ${formatInt(result.manifestCount)} 个，显示 ${result.manifests.length} 个）：`)
  if (result.manifests.length === 0) {
    lines.push('- 未发现 package.json / pyproject.toml / Cargo.toml / go.mod / pom.xml')
  }
  for (const manifest of result.manifests) {
    const name = manifest.name !== undefined ? ` (${manifest.name}${manifest.version !== undefined ? ` ${manifest.version}` : ''})` : ''
    lines.push(`- ${manifest.kind}: ${manifest.path}${name}`)
  }
  if (result.source === 'git' && result.history.length > 0) {
    const countText = result.commitCount !== undefined ? ` / 共 ${formatInt(result.commitCount)} 条` : ''
    lines.push('', `最近提交（最近 ${result.history.length} 条${countText}）：`)
    for (const commit of result.history) lines.push(`- ${commit.hash} ${commit.date} ${commit.subject}`)
  } else if (result.source === 'git') {
    lines.push('', '最近提交：无（仓库可能还没有提交，或 history=0）')
  } else {
    lines.push('', '最近提交：不可用（目录不在 git 仓库内）')
  }
  if (result.notes.length > 0) {
    lines.push('', '说明：')
    for (const note of result.notes) lines.push(`- ${note}`)
  }
  return lines.join('\n')
}
