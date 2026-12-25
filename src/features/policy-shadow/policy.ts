/**
 * Read-only shadow tool policy.
 *
 * Classifies tool calls with a small deterministic rule set from the model-supplied
 * arguments only, records local aggregate stats + a capped JSONL observation log,
 * and produces an advisory hint for approval cards. It NEVER denies, approves,
 * delays, or otherwise changes what DSH executes or how the gateway answers an
 * approval request. Static text rules cannot evaluate shell expansions, aliases,
 * scripts, or program internals; the hint says so explicitly.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, posix, win32 } from 'node:path'

export type PolicyVerdict = 'allow' | 'prompt' | 'deny'

export type PolicyToolKind = 'command' | 'file-read' | 'file-write' | 'file-patch' | 'web' | 'control' | 'other' | 'unknown'

export type PolicyPathScope = 'workspace' | 'outside' | 'mixed' | 'unknown'

/** 审批卡片上的只读静态评估（特性扩展字段）；不参与审批决策。 */
export interface ApprovalPolicyHint {
  verdict: PolicyVerdict
  ruleIds: string[]
  reasons: string[]
  toolKind: PolicyToolKind
  command?: string
  cwd?: string
  paths?: string[]
  pathScope?: PolicyPathScope
  sandboxRequest?: string
  advisory: string
}

declare module '../../protocol.ts' {
  interface ApprovalRequestEvent {
    /** 只读静态提示（由影子策略特性写入；旧事件可能缺省）。 */
    policyHint?: ApprovalPolicyHint
  }
}

export const POLICY_ADVISORY = '仅基于模型入参的静态规则判断，不做变量/通配符/shell 实际展开，也不改变审批或执行行为；请以原始入参为准。'

export const POLICY_SHADOW_LOG_MAX_BYTES = 1024 * 1024
export const POLICY_SHADOW_LOG_ROTATIONS = 2
const PREVIEW_MAX_CHARS = 240
const MAX_PENDING = 1000
const MAX_OUTSIDE_PATHS = 4

interface RuleMatch {
  level: PolicyVerdict
  id: string
  reason: string
}

interface SummaryDraft {
  toolKind: PolicyToolKind
  command?: string
  cwd?: string
  paths?: string[]
  sandboxRequest?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clip(value: string, max = PREVIEW_MAX_CHARS): string {
  const collapsed = value.replace(/\s+/g, ' ').trim()
  return collapsed.length > max ? collapsed.slice(0, max) + '…' : collapsed
}

function stripQuotes(value: string): string {
  const trimmed = value.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function looksWindows(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.includes('\\')
}

/** Classify one model-supplied path against the session workspace without touching the filesystem. */
export function classifyPathScope(target: string, workspace: string): PolicyPathScope {
  const cleaned = stripQuotes(target)
  if (!cleaned) return 'unknown'
  if (cleaned.startsWith('~')) return 'outside'
  if (!workspace) return 'unknown'
  const api = looksWindows(workspace) || looksWindows(cleaned) ? win32 : posix
  const ws = api.resolve(api.normalize(stripQuotes(workspace)))
  const resolved = api.isAbsolute(cleaned) ? api.normalize(cleaned) : api.resolve(ws, cleaned)
  const caseInsensitive = api === win32
  const pathValue = caseInsensitive ? resolved.toLowerCase() : resolved
  const rootValue = caseInsensitive ? ws.toLowerCase() : ws
  if (pathValue === rootValue) return 'workspace'
  const withSep = rootValue.endsWith(api.sep) ? rootValue : rootValue + api.sep
  const withAltSep = api === win32 ? withSep.replace(/\\/g, '/') : withSep
  return pathValue.startsWith(withSep) || pathValue.startsWith(withAltSep) ? 'workspace' : 'outside'
}

const SENSITIVE_PATH =
  /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|credentials(?:\.[^\\/]*)?|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|\.ssh|\.aws|\.gnupg|login data|cookies)(?:[\\/]|$)/i

const SYSTEM_PATH =
  /^(?:[A-Za-z]:[\\/](?:Windows|Program Files(?: \(x86\))?|ProgramData)(?:[\\/]|$))|^(?:\/(?:etc|usr|bin|sbin|boot|dev|sys|var)(?:\/|$))/i

const SHELL_META = /[;&|<>`]|\$\(|\$\{|\r?\n/
const SHELL_ESCAPE = /\b(?:curl|wget|irm|iwr|invoke-webrequest|invoke-restmethod)\b[^\n]*\|\s*(?:iex|invoke-expression|pwsh|powershell|sh|bash|zsh|node|python|py)\b|\b(?:iex|invoke-expression)\b|\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*\s-(?:e|en|enc|encodedcommand)\b/i
const DESTRUCTIVE_DELETE =
  /\brm\s+(?:-[a-z-]+\s+)*(?:-[a-z-]*[rf]|--recursive|--force)\b|\bremove-item\b[^\n]*(?:-recurse\b|-r\b)|\b(?:rmdir|rd)\b[^\n]*\/s\b|\bdel\b[^\n]*\/[sq]\b|\bfind\b[^\n]*-delete\b/i
const ROOT_OR_SYSTEM_TARGET =
  /(?:^|[\s"'])(?:\/\*?|~(?:\/\*)?|\$home|\$\{home\}|[a-z]:[\\/]?(?=["'\s;&|]|$)|[a-z]:[\\/](?:windows|program files(?: \(x86\))?|programdata|users)(?:[\\/]|["'\s]|$))(?=["'\s;&|]|$)/i
const DESTRUCTIVE_DISK =
  /\bformat(?:\.com)?\s+[a-z]:(?=["'\s;&|]|$)|\b(?:mkfs(?:\.[a-z0-9]+)?|diskpart|clear-disk|initialize-disk|remove-partition)\b|\bdd\b[^\n]*\bof=\/dev\//i
const GIT_DESTRUCTIVE =
  /\bgit\s+(?:reset\s+--hard|clean\s+-[a-z]*f|push\b[^\n]*(?:--force\b|(?:^|\s)-f\b)|branch\s+-[dD]\b|checkout\s+--\s+\.|restore\s+\.)/i
const SYSTEM_MODIFY =
  /\b(?:set-executionpolicy|reg\s+(?:add|delete|import)|sc\s+(?:config|delete|create)|net\s+user|schtasks\s+\/create|takeown\b|icacls\b[^\n]*\/(?:grant|reset)|set-itemproperty\b[^\n]*(?:hklm|hku)|new-itemproperty\b[^\n]*(?:hklm|hku)|bcdedit\b|shutdown\b|restart-computer\b|stop-computer\b)\b/i
const EXTERNAL_SIDE_EFFECT =
  /\b(?:npm\s+publish|yarn\s+publish|pnpm\s+publish|twine\s+upload|docker\s+push|kubectl\s+(?:apply|delete|replace|scale)|terraform\s+(?:apply|destroy)|gh\s+(?:pr|release|issue)\s+(?:create|merge)|git\s+push)\b/i
const DATABASE_DESTRUCTIVE =
  /\b(?:drop\s+(?:table|database)|truncate\s+table)\b|delete\s+from\b(?![^\n]*\bwhere\b)/i
const SENSITIVE_COMMAND_REF =
  /(?:^|[\\/\s"'])(?:\.env(?:\.[a-z0-9_.-]+)?|credentials(?:\.[a-z0-9_.-]+)?|id_rsa|id_ed25519|\.ssh[\\/]|\.aws[\\/]|login data|cookies)(?=[\\/\s"':]|$)/i
const SAFE_INSPECT =
  /^(?:git\s+(?:status|diff|log|show|branch|remote|rev-parse|ls-files|blame)\b|ls\b|dir\b|pwd\b|cat\b|type\s|head\b|tail\b|wc\b|rg\b|grep\b|find\b|get-childitem\b|gci\b|get-content\b|gc\b|get-location\b|gl\b|get-item\b|gi\b|test-path\b|select-string\b|get-filehash\b|get-process\b|get-command\b|where(?:\.exe)?\b|which\b)/i
const SAFE_BUILD_TEST =
  /^(?:npm\s+(?:test|t)\b|npm\s+run\s+(?:test|build|typecheck|lint|check)\b|pnpm\s+(?:test|build)\b|yarn\s+(?:test|build)\b|npx\s+tsc\b|tsc\b|pytest\b|python\s+-m\s+pytest\b|cargo\s+(?:test|build|check|clippy)\b|go\s+(?:test|build|vet)\b|dotnet\s+(?:test|build)\b|mvn\s+(?:test|compile)\b|gradle\s+(?:test|build)\b|make\s+(?:test|build)\b|node\s+--test\b)/i

function addMatch(matches: RuleMatch[], level: PolicyVerdict, id: string, reason: string): void {
  if (matches.some(match => match.id === id)) return
  matches.push({ level, id, reason })
}

function verdictOf(matches: RuleMatch[]): PolicyVerdict | null {
  let verdict: PolicyVerdict | null = null
  for (const match of matches) {
    if (match.level === 'deny') return 'deny'
    if (match.level === 'prompt' || verdict === null) verdict = match.level
  }
  return verdict
}

function combineScopes(scopes: PolicyPathScope[]): PolicyPathScope | undefined {
  if (scopes.length === 0) return undefined
  const outside = scopes.includes('outside')
  const workspace = scopes.includes('workspace')
  const unknown = scopes.includes('unknown')
  if (outside && workspace) return 'mixed'
  if (outside) return 'outside'
  if (workspace && !unknown) return 'workspace'
  return 'unknown'
}

function inputRecord(input: unknown): Record<string, unknown> {
  return isRecord(input) ? input : {}
}

function stringField(record: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return null
}

function extractCommand(toolName: string, input: unknown): string | null {
  if (typeof input === 'string') return input.trim() ? input : null
  const record = inputRecord(input)
  return stringField(record, ['command', 'cmd', 'script', 'code'])
}

function extractPaths(toolName: string, input: unknown): string[] {
  if (toolName === 'apply_patch') {
    const record = inputRecord(input)
    const patch = stringField(record, ['input', 'patch', 'content']) ?? (typeof input === 'string' ? input : null)
    if (!patch) return []
    const paths: string[] = []
    for (const match of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/gm)) {
      const value = stripQuotes(match[1])
      if (value) paths.push(value)
    }
    return [...new Set(paths)]
  }
  if (typeof input === 'string') {
    const value = stripQuotes(input)
    return value ? [value] : []
  }
  const record = inputRecord(input)
  const keys = toolName === 'read' || toolName === 'write' ? ['file_path', 'path', 'target_file'] : ['file_path', 'path', 'directory', 'target_file']
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return [stripQuotes(value)]
  }
  return []
}

function extractWorkdir(input: unknown): string | null {
  const record = inputRecord(input)
  return stringField(record, ['workdir', 'cwd', 'working_directory'])
}

function extractSandboxRequest(input: unknown): string | null {
  const record = inputRecord(input)
  const value = record.sandbox_permissions
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function outsidePathsFromCommand(command: string, workspace: string): string[] {
  if (!workspace) return []
  const found: string[] = []
  for (const match of command.matchAll(/(?:[A-Za-z]:[\\/]|\\\\)[^\s"'`|;<>()]*/g)) {
    const candidate = stripQuotes(match[0].replace(/[.,;]+$/, ''))
    if (!candidate) continue
    if (classifyPathScope(candidate, workspace) === 'outside' && !found.includes(candidate)) {
      found.push(candidate)
      if (found.length >= MAX_OUTSIDE_PATHS) break
    }
  }
  return found
}

function finalizeHint(
  matches: RuleMatch[],
  draft: SummaryDraft,
  workspace: string,
  explicitPaths: string[],
): ApprovalPolicyHint {
  // Escalation requests are always worth surfacing on an approval card.
  const verdict = verdictOf(matches) ?? 'prompt'
  const ruleIds: string[] = []
  const reasons: string[] = []
  for (const match of matches) {
    if (!ruleIds.includes(match.id)) ruleIds.push(match.id)
    if (!reasons.includes(match.reason)) reasons.push(match.reason)
  }
  const scopes = explicitPaths.map(path => classifyPathScope(path, workspace))
  if (draft.cwd) scopes.push(classifyPathScope(draft.cwd, workspace))
  const pathScope = combineScopes(scopes)
  const hint: ApprovalPolicyHint = {
    verdict,
    ruleIds,
    reasons,
    toolKind: draft.toolKind,
    advisory: POLICY_ADVISORY,
  }
  if (draft.command) hint.command = draft.command
  if (draft.cwd) hint.cwd = draft.cwd
  if (explicitPaths.length > 0) hint.paths = explicitPaths.slice(0, 8)
  if (pathScope) hint.pathScope = pathScope
  if (draft.sandboxRequest) hint.sandboxRequest = draft.sandboxRequest
  return hint
}

const COMMAND_TOOLS = new Set(['pwsh', 'powershell', 'bash', 'sh', 'shell', 'cmd', 'exec', 'exec_command', 'terminal'])
const READ_TOOLS = new Set(['read', 'view', 'read_file', 'glob', 'grep', 'search_files'])
const WRITE_TOOLS = new Set(['write', 'write_file', 'edit', 'edit_file', 'create_file'])
const CONTROL_TOOLS = new Set(['todo', 'plan', 'ask_user', 'present', 'skill'])

function classifyCommandTool(toolName: string, input: unknown, workspace: string, matches: RuleMatch[]): SummaryDraft {
  const command = extractCommand(toolName, input)
  const workdir = extractWorkdir(input)
  const draft: SummaryDraft = { toolKind: 'command' }
  if (command) draft.command = clip(command)
  if (workdir) {
    const resolved = classifyPathScope(workdir, workspace)
    draft.cwd = workdir
    if (resolved === 'outside') {
      addMatch(matches, 'prompt', 'command.cwd-outside-workspace', `命令工作目录在工作区外：${clip(workdir, 120)}`)
    }
  }
  if (!command) {
    addMatch(matches, 'prompt', 'command.missing-command', '未找到可分析的命令文本（command 字段缺失）')
    return draft
  }
  const text = command.trim()
  if (!text) {
    addMatch(matches, 'prompt', 'command.missing-command', '命令文本为空')
    return draft
  }

  // Hard red lines: catastrophic, unambiguous targets only.
  const isDelete = /\b(?:rm|remove-item|ri|rmdir|rd|del|find)\b/i.test(text)
  if ((isDelete && ROOT_OR_SYSTEM_TARGET.test(text)) || DESTRUCTIVE_DISK.test(text)) {
    addMatch(matches, 'deny', 'command.delete-root-or-system', '疑似递归/强制删除根目录、系统目录或破坏磁盘（极高风险）')
  }

  if (DESTRUCTIVE_DELETE.test(text)) {
    addMatch(matches, 'prompt', 'command.delete-recursive', '递归或强制删除类命令，请核对目标路径与范围')
  }
  if (GIT_DESTRUCTIVE.test(text)) {
    addMatch(matches, 'prompt', 'command.git-destructive', 'Git 破坏性/远程改写操作（reset --hard / clean / 强制推送 / 删分支等）')
  }
  if (SHELL_ESCAPE.test(text)) {
    addMatch(matches, 'prompt', 'command.download-execute', '下载并执行远程内容或使用内联/编码脚本执行')
  }
  if (SYSTEM_MODIFY.test(text)) {
    addMatch(matches, 'prompt', 'command.system-modify', '修改系统策略、注册表、服务、账户或电源/计划任务')
  }
  if (EXTERNAL_SIDE_EFFECT.test(text)) {
    addMatch(matches, 'prompt', 'command.external-side-effect', '发布、推送、部署或修改外部资源（对外部产生副作用）')
  }
  if (DATABASE_DESTRUCTIVE.test(text)) {
    addMatch(matches, 'prompt', 'command.database-destructive', '可能删除/清空数据库表或整库的语句')
  }
  const outside = outsidePathsFromCommand(text, workspace)
  if (outside.length > 0) {
    draft.paths = outside
    addMatch(matches, 'prompt', 'command.references-outside-workspace', `命令中明确出现工作区外路径：${outside.join('、')}`)
  }
  if (SENSITIVE_COMMAND_REF.test(text)) {
    addMatch(matches, 'prompt', 'command.sensitive-path', '命令涉及凭据或敏感文件路径（存在读取/外传风险）')
  }
  if (SHELL_META.test(text)) {
    addMatch(matches, 'prompt', 'command.compound-or-dynamic', '命令包含管道、重定向、子表达式或多语句，静态规则无法确认实际展开结果')
  }

  // Whitelists only apply to a single, syntactically simple command line.
  if (!SHELL_META.test(text)) {
    if (SAFE_INSPECT.test(text)) {
      addMatch(matches, 'allow', 'command.read-only-inspection', '只读查询/检查类命令（白名单）')
    } else if (SAFE_BUILD_TEST.test(text)) {
      addMatch(matches, 'allow', 'command.build-or-test', '常规构建/测试类命令（白名单）')
    }
  }
  if (matches.length === 0) {
    addMatch(matches, 'prompt', 'command.unclassified', '未分类命令；尚未被安全白名单覆盖，需要后续规则沉淀')
  }
  return draft
}

function classifyReadTool(toolName: string, input: unknown, workspace: string, matches: RuleMatch[]): SummaryDraft {
  const paths = extractPaths(toolName, input)
  const draft: SummaryDraft = { toolKind: 'file-read' }
  if (paths.length > 0) draft.paths = paths
  if (paths.some(path => SENSITIVE_PATH.test(path))) {
    addMatch(matches, 'prompt', 'file.sensitive-path', '读取疑似凭据/敏感文件路径，请确认不会外传')
  }
  if (matches.length === 0) addMatch(matches, 'allow', 'file.read', '只读文件/搜索操作')
  return draft
}

function classifyWriteTool(input: unknown, workspace: string, matches: RuleMatch[]): SummaryDraft {
  const paths = extractPaths('write', input)
  const draft: SummaryDraft = { toolKind: 'file-write' }
  if (paths.length === 0) {
    addMatch(matches, 'prompt', 'file.missing-path', '缺少可识别的 file_path，无法判断写入目标')
    return draft
  }
  draft.paths = paths
  const scopes = paths.map(path => classifyPathScope(path, workspace))
  if (scopes.includes('outside') || scopes.includes('unknown')) {
    addMatch(matches, 'prompt', 'file.write-outside-workspace', `写入目标在工作区外或无法判定：${paths.join('、')}`)
  }
  if (paths.some(path => SENSITIVE_PATH.test(path))) {
    addMatch(matches, 'prompt', 'file.sensitive-path', '写入目标疑似凭据/敏感文件路径')
  }
  if (paths.some(path => SYSTEM_PATH.test(path))) {
    addMatch(matches, 'prompt', 'file.system-path', '写入目标位于系统目录，影响范围较大')
  }
  if (matches.length === 0) addMatch(matches, 'allow', 'file.write-workspace', '工作区内文件写入')
  return draft
}

function classifyPatchTool(input: unknown, workspace: string, matches: RuleMatch[]): SummaryDraft {
  const paths = extractPaths('apply_patch', input)
  const draft: SummaryDraft = { toolKind: 'file-patch' }
  if (paths.length === 0) {
    addMatch(matches, 'prompt', 'patch.unparsed', '无法从补丁文本中解析出受影响文件路径')
    return draft
  }
  draft.paths = paths
  const scopes = paths.map(path => classifyPathScope(path, workspace))
  if (scopes.includes('outside') || scopes.includes('unknown')) {
    addMatch(matches, 'prompt', 'patch.outside-workspace', `补丁包含工作区外或无法判定的路径：${paths.join('、')}`)
  }
  if (paths.some(path => SENSITIVE_PATH.test(path))) {
    addMatch(matches, 'prompt', 'patch.sensitive-path', '补丁涉及疑似凭据/敏感文件路径')
  }
  if (paths.some(path => SYSTEM_PATH.test(path))) {
    addMatch(matches, 'prompt', 'file.system-path', '补丁涉及系统目录文件')
  }
  if (matches.length === 0) addMatch(matches, 'allow', 'patch.workspace', '仅修改工作区内文件的补丁')
  return draft
}

function classifyWebTool(toolName: string, input: unknown, matches: RuleMatch[]): SummaryDraft {
  const draft: SummaryDraft = { toolKind: 'web' }
  if (toolName === 'web_fetch') {
    const url = stringField(inputRecord(input), ['url'])
    if (!url) {
      addMatch(matches, 'prompt', 'web.missing-url', '缺少 URL，无法判断抓取目标')
      return draft
    }
    if (/^file:/i.test(url.trim()) || /\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.)/i.test(url)) {
      addMatch(matches, 'prompt', 'web.local-target', '抓取目标是本机/内网地址，可能访问本机服务或元数据接口')
    }
  }
  if (matches.length === 0) addMatch(matches, 'allow', 'web.read-only', '只读网络检索/抓取')
  return draft
}

/** Classify one live tool call from model-supplied arguments only. Pure, deterministic, never throws. */
export function classifyToolCall(toolName: string, input: unknown, workspace: string): ApprovalPolicyHint {
  const name = toolName.trim().toLowerCase()
  const matches: RuleMatch[] = []
  let draft: SummaryDraft
  let explicitPaths: string[] = []

  if (COMMAND_TOOLS.has(name)) {
    draft = classifyCommandTool(name, input, workspace, matches)
    explicitPaths = draft.paths ?? []
  } else if (READ_TOOLS.has(name)) {
    draft = classifyReadTool(name, input, workspace, matches)
    explicitPaths = draft.paths ?? []
  } else if (WRITE_TOOLS.has(name) || name === 'apply_patch') {
    draft = name === 'apply_patch' ? classifyPatchTool(input, workspace, matches) : classifyWriteTool(input, workspace, matches)
    explicitPaths = draft.paths ?? []
  } else if (name === 'web_fetch' || name === 'web_search') {
    draft = classifyWebTool(name, input, matches)
  } else if (CONTROL_TOOLS.has(name)) {
    draft = { toolKind: 'control' }
    addMatch(matches, 'allow', 'control.read-only', '纯界面/规划类辅助工具')
  } else {
    draft = { toolKind: 'unknown' }
    addMatch(matches, 'prompt', 'tool.unknown', `未识别的工具「${name || '(空)'}」；静态规则尚无分类`)
  }

  const sandboxRequest = extractSandboxRequest(input)
  if (sandboxRequest) {
    draft.sandboxRequest = sandboxRequest
    addMatch(matches, 'prompt', 'sandbox.escalation', `模型请求提权到 ${sandboxRequest}`)
  }
  return finalizeHint(matches, draft, workspace, explicitPaths)
}

/** Build the advisory hint for an approval request; missing metadata is surfaced, not guessed. */
export function buildApprovalPolicyHint(toolName: string | null, input: unknown, workspace: string): ApprovalPolicyHint {
  if ((toolName === null || toolName === '') && (input === null || input === undefined)) {
    return {
      verdict: 'prompt',
      ruleIds: ['metadata.unavailable'],
      reasons: ['未能关联前序 tool_call，无法静态分析入参（按既有流程应拒绝或要求重试）'],
      toolKind: 'unknown',
      advisory: POLICY_ADVISORY,
    }
  }
  return classifyToolCall(toolName ?? '', input, workspace)
}

export interface PolicyShadowStats {
  version: 1
  since: string
  updatedAt: string
  totals: { calls: number; allow: number; prompt: number; deny: number }
  byTool: Record<string, { allow: number; prompt: number; deny: number }>
  byRule: Record<string, number>
  outcomes: {
    allow: { completed: number; failed: number }
    prompt: { completed: number; failed: number }
    deny: { completed: number; failed: number }
  }
}

function emptyStats(now: number): PolicyShadowStats {
  const iso = new Date(now).toISOString()
  return {
    version: 1,
    since: iso,
    updatedAt: iso,
    totals: { calls: 0, allow: 0, prompt: 0, deny: 0 },
    byTool: {},
    byRule: {},
    outcomes: {
      allow: { completed: 0, failed: 0 },
      prompt: { completed: 0, failed: 0 },
      deny: { completed: 0, failed: 0 },
    },
  }
}

function loadStats(path: string, now: number): PolicyShadowStats {
  if (!existsSync(path)) return emptyStats(now)
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<PolicyShadowStats>
    if (
      parsed.version === 1 &&
      typeof parsed.since === 'string' &&
      parsed.totals &&
      parsed.byTool &&
      parsed.byRule &&
      parsed.outcomes
    ) {
      return parsed as PolicyShadowStats
    }
  } catch {
    // Corrupt stats are reset; observations must never break live events.
  }
  return emptyStats(now)
}

export interface ToolPolicyShadowOptions {
  now?: () => number
  maxBytes?: number
  rotations?: number
}

/**
 * Append-only observer for the shadow policy. Writes only under `<dataDir>`:
 * `policy-shadow.json` (aggregate counters) and `policy-shadow.jsonl` (per-call
 * classification with clipped argument summaries, rotated at a fixed cap).
 * I/O failures are swallowed so gateway event handling is never disrupted.
 */
export class ToolPolicyShadow {
  readonly statsPath: string
  readonly logPath: string
  private readonly now: () => number
  private readonly maxBytes: number
  private readonly rotations: number
  private readonly stats: PolicyShadowStats
  private readonly pending = new Map<string, PolicyVerdict>()

  constructor(dataDir: string, options: ToolPolicyShadowOptions = {}) {
    this.statsPath = join(dataDir, 'policy-shadow.json')
    this.logPath = join(dataDir, 'policy-shadow.jsonl')
    this.now = options.now ?? (() => Date.now())
    this.maxBytes = options.maxBytes ?? POLICY_SHADOW_LOG_MAX_BYTES
    this.rotations = options.rotations ?? POLICY_SHADOW_LOG_ROTATIONS
    try {
      mkdirSync(dataDir, { recursive: true })
    } catch {
      // Best effort: later writes simply fail and are swallowed.
    }
    this.stats = loadStats(this.statsPath, this.now())
  }

  private writeStats(): void {
    try {
      this.stats.updatedAt = new Date(this.now()).toISOString()
      writeFileSync(this.statsPath, JSON.stringify(this.stats, null, 2) + '\n')
    } catch {
      // Observation must not break event handling.
    }
  }

  private appendLine(line: string): void {
    try {
      const payload = line + '\n'
      const size = existsSync(this.logPath) ? statSync(this.logPath).size : 0
      if (size > 0 && size + Buffer.byteLength(payload) > this.maxBytes) this.rotateLog()
      appendFileSync(this.logPath, payload)
    } catch {
      // Observation must not break event handling.
    }
  }

  private rotateLog(): void {
    for (let index = this.rotations - 1; index >= 1; index--) {
      const from = `${this.logPath}.${index}`
      if (!existsSync(from)) continue
      const to = `${this.logPath}.${index + 1}`
      rmSync(to, { force: true })
      renameSync(from, to)
    }
    rmSync(`${this.logPath}.1`, { force: true })
    renameSync(this.logPath, `${this.logPath}.1`)
  }

  private rememberPending(key: string, verdict: PolicyVerdict): void {
    if (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value
      if (oldest !== undefined) this.pending.delete(oldest)
    }
    this.pending.set(key, verdict)
  }

  /** Record one newly observed tool call (shadow only; returns the classification for reuse). */
  observeToolCall(
    sessionId: string,
    workspace: string,
    toolCallId: string,
    toolName: string,
    input: unknown,
  ): ApprovalPolicyHint {
    const hint = classifyToolCall(toolName, input, workspace)
    const now = this.now()
    this.stats.totals.calls++
    this.stats.totals[hint.verdict]++
    const toolKey = toolName || '(unknown)'
    const perTool = this.stats.byTool[toolKey] ?? { allow: 0, prompt: 0, deny: 0 }
    perTool[hint.verdict]++
    this.stats.byTool[toolKey] = perTool
    for (const ruleId of hint.ruleIds) {
      this.stats.byRule[ruleId] = (this.stats.byRule[ruleId] ?? 0) + 1
    }
    if (toolCallId) this.rememberPending(`${sessionId}:${toolCallId}`, hint.verdict)
    this.appendLine(
      JSON.stringify({
        kind: 'decision',
        ts: now,
        sessionId,
        workspace,
        toolCallId,
        toolName: toolName || null,
        verdict: hint.verdict,
        ruleIds: hint.ruleIds,
        reasons: hint.reasons,
        toolKind: hint.toolKind,
        ...(hint.command ? { command: hint.command } : {}),
        ...(hint.cwd ? { cwd: hint.cwd } : {}),
        ...(hint.paths ? { paths: hint.paths } : {}),
        ...(hint.pathScope ? { pathScope: hint.pathScope } : {}),
        ...(hint.sandboxRequest ? { sandboxRequest: hint.sandboxRequest } : {}),
      }),
    )
    this.writeStats()
    return hint
  }

  /** Fold a terminal tool_call_update into outcome counters (completed vs failed). */
  observeToolStatus(sessionId: string, toolCallId: string, status: string): void {
    if (status !== 'completed' && status !== 'failed') return
    const key = `${sessionId}:${toolCallId}`
    const verdict = this.pending.get(key)
    if (!verdict) return
    this.pending.delete(key)
    this.stats.outcomes[verdict][status === 'completed' ? 'completed' : 'failed']++
    this.appendLine(JSON.stringify({ kind: 'outcome', ts: this.now(), sessionId, toolCallId, verdict, status }))
    this.writeStats()
  }

  /** Snapshot of aggregate counters (for tests/diagnostics). */
  snapshot(): PolicyShadowStats {
    return JSON.parse(JSON.stringify(this.stats)) as PolicyShadowStats
  }
}
