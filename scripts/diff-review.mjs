#!/usr/bin/env node
/**
 * 变更审查门禁（机械兜底，不替代测试与人）：扫描待推送/指定范围的 Git diff，拦截四类高风险——
 * 疑似真实凭据、禁入的运行期数据/凭据路径、行为改动未同步 CHANGELOG、结构增删未同步 MAP。
 * 用法：node scripts/diff-review.mjs [--range <rev..rev>] [--worktree] [--json] [--root <repo>] [--profile zhixu-ling|zhixu-harness]
 * 默认范围：`@{upstream}..HEAD`（无 upstream 时回退 `HEAD~1..HEAD`）；`--worktree` 追加未提交改动与未跟踪文件。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 禁入路径：运行期数据、凭据、真实配置、会话日志、私钥。模板/示例文件除外。 */
export const FORBIDDEN_PATH_RULES = [
  { rule: 'env-file', test: p => /(^|\/)\.env($|\.)/.test(p) && !/\.env\.(example|sample|template)$/.test(p) },
  { rule: 'credentials', test: p => /(^|\/)credentials(\.env)?$/.test(p) && !/\.example$/.test(p) },
  { rule: 'real-config', test: p => /(^|\/)config\.json$/.test(p) && !/example/.test(p) },
  { rule: 'runtime-data', test: p => /(^|\/)(data|user-data|dsh-home)\//.test(p) },
  { rule: 'session-log', test: p => /(^|\/)(sessions|audit)\//.test(p) },
  { rule: 'token-file', test: p => /(^|\/)token$/.test(p) },
  { rule: 'private-key', test: p => /\.(pem|key|p12|pfx)$/.test(p) },
]

/** 疑似真实凭据的新增行规则。误报可用行内 allowlist 词（mock/fake/example 等）或调整测试夹具。 */
export const SECRET_RULES = [
  { rule: 'private-key-block', test: line => /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(line) },
  { rule: 'sk-token', test: line => /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/.test(line) },
  { rule: 'github-token', test: line => /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/.test(line) },
  { rule: 'aws-access-key', test: line => /\bAKIA[0-9A-Z]{16}\b/.test(line) },
  { rule: 'vendor-key-assignment', test: line => /\b(?:DEEPSEEK|MINIMAX|GLM|ZAI|KIMI|MOONSHOT)[A-Z0-9_]*KEY\s*[=:]\s*["']?[A-Za-z0-9._-]{16,}/.test(line) },
  { rule: 'bearer-token', test: line => /\bBearer\s+[A-Za-z0-9._~+/=-]{30,}/.test(line) },
]

const SECRET_ALLOWLIST = /mock|fake|dummy|example|placeholder|redact|your[_-]|xxxx|keyless|test[-_]?key|fake[-_]?key/i

function git(root, args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
  return { ok: r.status === 0 && r.error === undefined, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

function defaultRange(root) {
  const upstream = git(root, ['rev-parse', '--verify', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
  if (upstream.ok && upstream.stdout.trim().length > 0) return `${upstream.stdout.trim()}..HEAD`
  const parent = git(root, ['rev-parse', '--verify', 'HEAD~1'])
  if (parent.ok) return 'HEAD~1..HEAD'
  return ''
}

function parseNameStatus(text) {
  const changed = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    const status = parts[0].trim()
    const file = (parts[parts.length - 1] ?? '').trim()
    if (!file) continue
    changed.push({ status: status[0], file: file.split('\\').join('/') })
  }
  return changed
}

/** 从 unified diff 收集每个文件的新增行（行号 + 文本）。 */
function collectAddedLines(diffText) {
  const added = []
  let current = null
  let lineNo = 0
  for (const raw of diffText.split(/\r?\n/)) {
    if (raw.startsWith('+++ ')) {
      const target = raw.slice(4).trim()
      current = target === '/dev/null' ? null : target.replace(/^b\//, '').split('\\').join('/')
      continue
    }
    if (raw.startsWith('--- ') || raw.startsWith('diff --git') || raw.startsWith('@@')) {
      if (raw.startsWith('@@')) {
        const m = /\+(\d+)/.exec(raw)
        lineNo = m ? Number(m[1]) - 1 : 0
      }
      continue
    }
    if (current === null || raw.startsWith('\\')) continue
    if (raw.startsWith('+')) {
      lineNo += 1
      added.push({ file: current, line: lineNo, text: raw.slice(1) })
    } else if (raw.startsWith(' ')) {
      lineNo += 1
    }
  }
  return added
}

function addedLinesForRange(root, range) {
  if (!range) return []
  const r = git(root, ['-c', 'core.quotepath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', range])
  return r.ok ? collectAddedLines(r.stdout) : []
}

function addedLinesForWorktree(root) {
  const lines = []
  for (const args of [['diff', '-U0', '--no-color', '--no-ext-diff', '--cached'], ['diff', '-U0', '--no-color', '--no-ext-diff', 'HEAD']]) {
    const r = git(root, ['-c', 'core.quotepath=false', ...args])
    if (r.ok) lines.push(...collectAddedLines(r.stdout))
  }
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard'])
  for (const file of untracked.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
    const full = join(root, file)
    if (!existsSync(full)) continue
    let text = ''
    try { text = readFileSync(full, 'utf8') } catch { continue }
    text.split(/\r?\n/).forEach((t, i) => lines.push({ file: file.split('\\').join('/'), line: i + 1, text: t }))
  }
  return lines
}

/** 凭据脱敏：只保留前 4 字符，避免门禁输出本身泄漏。 */
function redact(text) {
  const trimmed = text.trim()
  return trimmed.length <= 4 ? '****' : `${trimmed.slice(0, 4)}…（已脱敏）`
}

/**
 * 审查一份变更集。
 * @param {object} options - `root` 仓库根；`range` 可选 Git 范围；`worktree` 是否并入未提交与未跟踪；
 *   `profile` 决定登记规则（`zhixu-ling` 校验 CHANGELOG/MAP，`zhixu-harness` 校验 ZHIXU/DECISIONS）。
 * @returns {{ok: boolean, range: string, files: string[], findings: Array<{rule: string, file: string, line?: number, detail: string}>}}
 */
export function reviewDiff({ root, range, worktree = false, profile = 'zhixu-ling' }) {
  const effectiveRange = range ?? defaultRange(root)
  const findings = []
  const changed = []
  if (effectiveRange) {
    const r = git(root, ['-c', 'core.quotepath=false', 'diff', '--name-status', '--no-ext-diff', effectiveRange])
    if (r.ok) changed.push(...parseNameStatus(r.stdout))
  }
  if (worktree) {
    for (const args of [['diff', '--name-status', '--cached'], ['diff', '--name-status', 'HEAD']]) {
      const r = git(root, ['-c', 'core.quotepath=false', ...args])
      if (r.ok) changed.push(...parseNameStatus(r.stdout))
    }
    const untracked = git(root, ['ls-files', '--others', '--exclude-standard'])
    for (const file of untracked.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
      changed.push({ status: 'A', file: file.split('\\').join('/') })
    }
  }
  const unique = new Map()
  for (const entry of changed) unique.set(entry.file, entry)
  const all = [...unique.values()]

  for (const entry of all) {
    if (entry.status === 'D') continue
    for (const rule of FORBIDDEN_PATH_RULES) {
      if (rule.test(entry.file)) {
        findings.push({ rule: `forbidden-path:${rule.rule}`, file: entry.file, detail: '禁入路径（运行期数据/凭据/真实配置/日志/私钥）' })
      }
    }
  }

  const added = worktree
    ? [...addedLinesForRange(root, effectiveRange), ...addedLinesForWorktree(root)]
    : addedLinesForRange(root, effectiveRange)
  const seen = new Set()
  for (const item of added) {
    if (SECRET_ALLOWLIST.test(item.text)) continue
    for (const rule of SECRET_RULES) {
      if (!rule.test(item.text)) continue
      const key = `${item.file}:${item.line}:${rule.rule}`
      if (seen.has(key)) continue
      seen.add(key)
      findings.push({ rule: `secret:${rule.rule}`, file: item.file, line: item.line, detail: `疑似真实凭据（${redact(item.text)}）` })
    }
  }

  const changedPaths = new Set(all.map(entry => entry.file))
  const touches = re => [...changedPaths].some(file => re.test(file))
  if (profile === 'zhixu-ling') {
    const behavior = /^(src|web|desktop|scripts)\//
    if (touches(behavior) && !changedPaths.has('CHANGELOG.md')) {
      findings.push({ rule: 'changelog-missing', file: 'CHANGELOG.md', detail: '改动行为/脚本面但 CHANGELOG.md 未同步登记' })
    }
    const structural = all.some(entry => (entry.status === 'A' || entry.status === 'D' || entry.status === 'R' || entry.status === 'C')
      && /^(src|test|web|desktop|scripts)\//.test(entry.file))
    if (structural && !changedPaths.has('docs/MAP.md')) {
      findings.push({ rule: 'map-missing', file: 'docs/MAP.md', detail: '增删/重命名结构模块但 docs/MAP.md 未同步' })
    }
  } else if (profile === 'zhixu-harness') {
    const contract = /^zhixu\/(prompt-contract|capabilities|guard|harness-acp)\//
    if (touches(contract) && !touches(/^(ZHIXU\.md|zhixu\/DECISIONS\.md)$/)) {
      findings.push({ rule: 'doc-missing', file: 'ZHIXU.md', detail: '改动提示词/能力/护栏契约但 ZHIXU.md 或 zhixu/DECISIONS.md 未同步' })
    }
  }

  return { ok: findings.length === 0, range: effectiveRange, files: all.map(entry => entry.file), findings }
}

function main() {
  const argv = process.argv.slice(2)
  const get = flag => {
    const i = argv.indexOf(flag)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const root = get('--root') ?? fileURLToPath(new URL('..', import.meta.url))
  const result = reviewDiff({
    root,
    range: get('--range'),
    worktree: argv.includes('--worktree'),
    profile: get('--profile') ?? 'zhixu-ling',
  })
  if (argv.includes('--json')) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  } else if (result.ok) {
    process.stdout.write(`[diff-review] PASS：${result.files.length} 个文件（范围 ${result.range || '无'}）\n`)
  } else {
    process.stdout.write(`[diff-review] FAIL：${result.findings.length} 条发现（范围 ${result.range || '无'}）\n`)
    for (const f of result.findings) process.stdout.write(`  - ${f.rule}  ${f.file}${f.line ? `:${f.line}` : ''}  ${f.detail}\n`)
  }
  process.exit(result.ok ? 0 : 1)
}

if (import.meta.main || (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])) {
  main()
}
