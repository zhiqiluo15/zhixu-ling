#!/usr/bin/env node
/**
 * 上游补丁白名单校验：相对冻结基线 tag（dsh-v0.3.0-rc.3 / 181d6850），所有位于智序自有目录
 * `zhixu/` 之外的改动（含工作区未提交改动、暂存区改动与未跟踪新文件）都必须在
 * `zhixu/upstream-patches.json` 显式登记；清单中不再产生 diff 的过期条目同样报错，防止清单腐化。
 * 上游删除一律视为违规（当前策略不允许删除上游文件）。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MANIFEST_PATH = 'zhixu/upstream-patches.json'
export const OWNED_PREFIX = 'zhixu/'

function normalizePath(p) {
  return p.replace(/\\/g, '/')
}

export function loadManifest(root) {
  return JSON.parse(readFileSync(join(root, MANIFEST_PATH), 'utf8'))
}

export function readBaselineStatus(root, commit) {
  const raw = execFileSync('git', ['diff', '--name-status', '--no-renames', '-z', commit], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  const tokens = raw.split('\0').filter(t => t.length > 0)
  const changedPaths = []
  const deletedPaths = []
  for (let i = 0; i < tokens.length; i += 2) {
    const status = tokens[i]
    const path = normalizePath(tokens[i + 1] ?? '')
    if (!path) continue
    if (status === 'D') deletedPaths.push(path)
    else changedPaths.push(path)
  }
  const untrackedRaw = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  for (const path of untrackedRaw.split('\0')) {
    const normalized = normalizePath(path)
    if (normalized) changedPaths.push(normalized)
  }
  return {
    changedPaths: [...new Set(changedPaths)].sort(),
    deletedPaths: [...new Set(deletedPaths)].sort(),
  }
}

/**
 * 纯函数比对：返回未登记路径、清单过期条目、上游删除与清单自身结构错误。
 */
export function evaluateManifestCoverage({ changedPaths, deletedPaths, manifest }) {
  const owned = p => p.startsWith(OWNED_PREFIX)
  const patchKeys = Object.keys(manifest.patches ?? {})
  const supportKeys = Object.keys(manifest.supportFiles ?? {})
  const snapshotFiles = manifest.snapshotExpected?.files ?? []

  const errors = []
  const snapshotSet = new Set(snapshotFiles)
  if (snapshotSet.size !== snapshotFiles.length) {
    errors.push('snapshotExpected.files 存在重复路径')
  }
  for (const key of [...patchKeys, ...supportKeys]) {
    if (owned(key)) errors.push(`清单不应登记智序自有路径（${OWNED_PREFIX} 内自由开发）：${key}`)
    if (snapshotSet.has(key)) errors.push(`路径同时出现在源码/支撑清单与 snapshot 清单：${key}`)
  }
  const categories = new Set(['A-upstream-fix', 'B-zhixu-semantics'])
  for (const [key, meta] of Object.entries(manifest.patches ?? {})) {
    if (!categories.has(meta?.category)) errors.push(`${key}: category 必须为 A-upstream-fix 或 B-zhixu-semantics`)
    if (typeof meta?.reason !== 'string' || !meta.reason.trim()) errors.push(`${key}: 缺少非空 reason`)
    if (typeof meta?.backport !== 'string' || !meta.backport.trim()) errors.push(`${key}: 缺少非空 backport（回补/退役条件）`)
    const specs = meta?.vitestSpecs ?? []
    const nodeTests = meta?.nodeTests ?? []
    if (specs.length + nodeTests.length === 0) errors.push(`${key}: vitestSpecs 与 nodeTests 至少填一项`)
    for (const spec of specs) {
      if (typeof spec !== 'string' || !spec.startsWith('packages/')) errors.push(`${key}: vitestSpecs 须为 packages/ 下路径，实得 ${String(spec)}`)
    }
    for (const nt of nodeTests) {
      if (typeof nt !== 'string' || !nt.startsWith('zhixu/') || !nt.endsWith('.test.mjs')) {
        errors.push(`${key}: nodeTests 须为 zhixu/**/*.test.mjs 路径，实得 ${String(nt)}`)
      }
    }
  }
  for (const key of supportKeys) {
    if (typeof manifest.supportFiles[key] !== 'string' || !manifest.supportFiles[key].trim()) {
      errors.push(`supportFiles[${key}] 必须是非空原因说明`)
    }
  }

  const expected = new Set([...patchKeys, ...supportKeys, ...snapshotFiles])
  const actualNonOwned = new Set(changedPaths.filter(p => !owned(p)).map(normalizePath))
  const unregistered = [...actualNonOwned].filter(p => !expected.has(p)).sort()
  const stale = [...expected].filter(p => !actualNonOwned.has(p)).sort()
  const deletedNonOwned = deletedPaths.filter(p => !owned(normalizePath(p))).sort()

  return { ok: unregistered.length === 0 && stale.length === 0 && deletedNonOwned.length === 0 && errors.length === 0, unregistered, stale, deletedNonOwned, errors }
}

/**
 * 纯函数评估带基线豁免的 verify 输出：退出码非 0 时只接受全部 `- <finding>` 行都在 allowLines 精确命中；
 * 出现任何新告警、或非零退出但解析不出条目（如脚本崩溃）都判失败。
 */
export function evaluateVerifyWithBaseline({ exitCode, output, allowLines = [] }) {
  if (exitCode === 0) return { ok: true, reason: 'passed', findings: [] }
  const findings = []
  for (const line of String(output).split(/\r?\n/)) {
    const m = /^\s*-\s+(.+?)\s*$/.exec(line)
    if (m) findings.push(m[1])
  }
  if (findings.length === 0) {
    return { ok: false, reason: 'exit!=0 but no finding lines parsed (possible crash)', findings: [] }
  }
  const allowed = new Set(allowLines)
  const unexpected = findings.filter(f => !allowed.has(f))
  return {
    ok: unexpected.length === 0,
    reason: unexpected.length === 0 ? 'baseline-matched' : 'new-findings',
    findings,
    unexpected,
  }
}

export function checkUpstreamPatches({ root }) {
  const manifest = loadManifest(root)
  const tag = manifest.baseline.tag
  const actualTagCommit = execFileSync('git', ['rev-parse', `refs/tags/${tag}^{commit}`], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  if (actualTagCommit.toLowerCase() !== manifest.baseline.commit.toLowerCase()) {
    return { ok: false, fatal: `基线 tag ${tag} 指向 ${actualTagCommit}，与登记 commit ${manifest.baseline.commit} 不一致（疑似 tag 移动）` }
  }
  const status = readBaselineStatus(root, manifest.baseline.commit)
  const result = evaluateManifestCoverage({ ...status, manifest })
  for (const [key, meta] of Object.entries(manifest.patches ?? {})) {
    for (const rel of [...(meta.vitestSpecs ?? []), ...(meta.nodeTests ?? [])]) {
      if (!existsSync(join(root, rel))) result.errors.push(`${key}: 声明的测试路径不存在：${rel}`)
    }
  }
  result.ok = result.unregistered.length === 0 && result.stale.length === 0
    && result.deletedNonOwned.length === 0 && result.errors.length === 0
  return { ...result, fatal: null, baseline: tag }
}

function main() {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const result = checkUpstreamPatches({ root })
  if (result.fatal) {
    process.stderr.write(`[upstream-patches] FAIL: ${result.fatal}\n`)
    process.exit(1)
  }
  if (!result.ok) {
    const lines = ['[upstream-patches] FAIL: 冻结区改动与上游白名单不一致']
    if (result.unregistered.length) lines.push(`  未登记改动（zhixu/ 之外）：\n${result.unregistered.map(p => `    + ${p}`).join('\n')}`)
    if (result.stale.length) lines.push(`  过期清单条目（相对基线已无 diff）：\n${result.stale.map(p => `    - ${p}`).join('\n')}`)
    if (result.deletedNonOwned.length) lines.push(`  不允许删除的上游文件：\n${result.deletedNonOwned.map(p => `    x ${p}`).join('\n')}`)
    if (result.errors.length) lines.push(`  清单结构错误：\n${result.errors.map(e => `    ! ${e}`).join('\n')}`)
    lines.push(`  处理：若是上游选择性回补或已批准的补丁，在 ${MANIFEST_PATH} 登记原因/测试/回补条件；否则把改动移到 zhixu/ 或还原。`)
    process.stderr.write(lines.join('\n') + '\n')
    process.exit(1)
  }
  process.stdout.write(`[upstream-patches] PASS: 基线 ${result.baseline} 之外无非白名单改动（无上游删除，无过期条目）。\n`)
}

if (import.meta.main || (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])) {
  main()
}
