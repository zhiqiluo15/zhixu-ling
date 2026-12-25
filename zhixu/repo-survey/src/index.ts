/**
 * 智序按需能力 `repo-survey`：注册 `repo_survey` 工具，一次调用给出目录/仓库的
 * 文件数、字节、LOC、测试文件数、扩展名/目录分布、清单文件与最近提交历史。
 * 加载/卸载由 @zhixu/capabilities 的 use_capability 统一装配；工具只读。
 */
import type { Context } from '@deepseek-ai/cordis'
import { resolve } from 'node:path'
import { ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { spawnRipgrep } from '@deepseek-ai/dsh-util-ripgrep'
import {
  DEFAULT_HISTORY,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_LOC_BYTES,
  HISTORY_LIMIT,
  MAX_DEPTH_LIMIT,
  SurveyError,
  formatSurveyResult,
  surveyRepository,
  type SurveyCommandResult,
  type SurveyCommandRunner,
} from './survey.ts'

export const name = 'zhixu-repo-survey'
export const inject = ['tools', 'subprocess', 'workingDirectory']

/** 插件配置：统计上限与工具超时（部署可在 cordis 配置覆盖）。 */
export interface RepoSurveyConfig {
  /** 单次统计的文件数上限（默认 20000）。 */
  maxFiles?: number
  /** 计入 LOC 的单文件字节上限（默认 2 MiB）。 */
  maxLocBytes?: number
  /** 工具调用超时毫秒数（默认 30000）。 */
  timeoutMs?: number
  /** 子进程终止宽限毫秒数（默认 3000）。 */
  graceMs?: number
}

export { formatSurveyResult, surveyRepository } from './survey.ts'
export type { RepoSurveyResult, SurveyCommandRunner } from './survey.ts'

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_GRACE_MS = 3_000
const STDERR_MAX_BYTES = 64 * 1024

/** 解析并校验工具参数。 */
function parseArgs(args: { path?: string; maxDepth?: number; history?: number }): { path?: string; maxDepth: number; history: number } {
  if (args.path !== undefined && args.path.trim().length === 0) {
    throw new ToolArgsError(['path must be a non-empty string when given'])
  }
  const maxDepth = args.maxDepth ?? DEFAULT_MAX_DEPTH
  if (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > MAX_DEPTH_LIMIT) {
    throw new ToolArgsError([`maxDepth must be an integer between 0 and ${MAX_DEPTH_LIMIT}`])
  }
  const history = args.history ?? DEFAULT_HISTORY
  if (!Number.isInteger(history) || history < 0 || history > HISTORY_LIMIT) {
    throw new ToolArgsError([`history must be an integer between 0 and ${HISTORY_LIMIT}`])
  }
  return {
    ...args.path !== undefined ? { path: args.path } : {},
    maxDepth,
    history,
  }
}

/**
 * 安装 repo-survey 工具。
 * @param ctx - Cordis 上下文（需要 tools/subprocess/workingDirectory）。
 * @param config - 统计上限与超时配置。
 */
export function apply(ctx: Context, config: RepoSurveyConfig = {}): void {
  const maxFiles = config.maxFiles ?? DEFAULT_MAX_FILES
  const maxLocBytes = config.maxLocBytes ?? DEFAULT_MAX_LOC_BYTES
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const graceMs = config.graceMs ?? DEFAULT_GRACE_MS

  const run: SurveyCommandRunner = async (command, cwd, options): Promise<SurveyCommandResult> => {
    const stdio = {
      stdin: 'ignore' as const,
      stdout: { maxBytes: options.maxBytes },
      stderr: { maxBytes: STDERR_MAX_BYTES },
    }
    try {
      const handle = command.executable === 'rg'
        ? await spawnRipgrep(ctx.subprocess, {
            argv: command.argv,
            cwd,
            stdio,
            graceMs,
            ...options.signal !== undefined ? { signal: options.signal } : {},
          })
        : await ctx.subprocess.spawn({
            argv: ['git', ...command.argv],
            cwd,
            stdio,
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
      if (options.signal?.aborted === true) throw new SurveyError('repo_survey 已被取消或超时', 'SURVEY_ABORTED')
      return {
        exitCode: null,
        signal: null,
        stdout: '',
        stdoutTruncated: false,
        stderr: error instanceof Error ? error.message : String(error),
        unavailable: true,
      }
    }
  }

  ctx.tools.register(defineTool({
    name: 'repo_survey',
    description: 'Survey a repository or directory in one fast call: file count, bytes, lines of code (LOC), test file count, '
      + 'extension and directory breakdown, package manifests, and recent git commits. Uses `git ls-files` in git repositories '
      + '(tracked plus untracked non-ignored files, so .gitignore/node_modules are excluded) and falls back to a packaged ripgrep '
      + 'file walk elsewhere. Prefer this over recursive shell listings for repo-wide overviews and statistics.',
    parameters: {
      path: { type: 'string', description: 'Directory to survey. Defaults to the session workspace; a relative path resolves against it.' },
      maxDepth: { type: 'number', description: `Maximum directory depth shown in the directory table (0-${MAX_DEPTH_LIMIT}, default ${DEFAULT_MAX_DEPTH}).` },
      history: { type: 'number', description: `Number of recent git commits to include (0-${HISTORY_LIMIT}, default ${DEFAULT_HISTORY}; 0 disables).` },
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
      const input = parseArgs(args)
      const cwd = exec.agent === undefined
        ? process.cwd()
        : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      const rootDir = input.path === undefined ? cwd : resolve(cwd, input.path)
      const rootLabel = input.path === undefined ? '.' : input.path.replaceAll('\\', '/')
      const result = await surveyRepository({
        rootDir,
        rootLabel,
        maxDepth: input.maxDepth,
        history: input.history,
        maxFiles,
        maxLocBytes,
        signal: exec.signal,
        run,
      })
      const message = formatSurveyResult(result)
      return { ok: true, message }
    },
  }))
}
