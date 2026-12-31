#!/usr/bin/env node
/**
 * 智序统一本地质量门禁（对应 `pnpm run check:zhixu`）。
 * 覆盖：上游白名单 diff 校验 → zhixu 无密钥测试（含 mock LLM 真 ACP 装配）→ 补丁涉及上游包的 Vitest
 * → verify 增量门禁（带精确基线条目豁免）→ 根 typecheck → zhixu/*\/src 严格 typecheck。
 * 不使用 GitHub Actions（本仓无对应 CI 远端），全程默认无 API Key、零真实模型费用。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkUpstreamPatches, evaluateVerifyWithBaseline } from './check-upstream-patches.mjs'
import { reviewDiff } from './diff-review.mjs'
import { prependDirToEnvPath } from './env-path.mjs'

export const ROOT = fileURLToPath(new URL('../..', import.meta.url))

export function collectVitestSpecs(manifest) {
  const specs = new Set()
  for (const meta of Object.values(manifest.patches ?? {})) {
    for (const spec of meta.vitestSpecs ?? []) specs.add(spec)
  }
  return [...specs].sort()
}

const FULL_VERIFY_GATES = [
  'verify-export-jsdoc',
  'verify-no-unknown-casts',
  'verify-package-dependencies',
  'verify-translation-pairing',
]

const BASELINE_VERIFY_GATES = ['verify-cordis-config']

/** 匹配 package.json engines: `^24.22.3 || >=26.13.1`（不依赖外部 semver 包）。 */
export function satisfiesNodeEngine(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(version).trim())
  if (!m) return false
  const [major, minor, patch] = m.slice(1).map(Number)
  if (major === 24) return minor > 22 || (minor === 22 && patch >= 3)
  if (major < 26) return false
  if (major === 26) return minor > 13 || (minor === 13 && patch >= 1)
  return true
}

function resolvePortableNode() {
  const candidates = [
    process.env.ZHIXU_NODE_BIN,
    process.platform === 'win32' ? 'T:\\tools\\node-v24.22.3-win-x64\\node.exe' : undefined,
    process.platform === 'win32' ? 'T:\\zhixu-ling\\app\\runtime\\node\\node.exe' : undefined,
  ].filter(p => typeof p === 'string' && p.length > 0 && existsSync(p))
  return candidates[0]
}

function ensureSupportedNode() {
  if (satisfiesNodeEngine(process.versions.node)) return
  const candidate = resolvePortableNode()
  if (candidate && process.env.ZHIXU_GATE_REEXEC !== '1') {
    const script = fileURLToPath(import.meta.url)
    const env = prependDirToEnvPath({ ...process.env }, dirname(candidate), delimiter)
    env.ZHIXU_GATE_REEXEC = '1'
    process.stdout.write(`[check:zhixu] 当前 Node ${process.version} 不满足 engines，切换到 ${candidate}\n`)
    const r = spawnSync(candidate, [script, ...process.argv.slice(2)], { cwd: ROOT, env, stdio: 'inherit', windowsHide: true })
    process.exit(r.status ?? 1)
  }
  process.stderr.write(
    `[check:zhixu] 需要 Node ^24.22.3 || >=26.13.1，当前为 ${process.version}。\n` +
    `请用 ${candidate ?? 'T:\\tools\\node-v24.22.3-win-x64\\node.exe'} 运行，或设置 ZHIXU_NODE_BIN 指向满足版本的 node.exe。\n`,
  )
  process.exit(2)
}

function makeEnv() {
  const env = prependDirToEnvPath({ ...process.env }, dirname(process.execPath), delimiter)
  // 门禁必须无密钥运行：显式剔除可能从 shell 继承的真实厂商 Key，防止意外打到真实端点。
  for (const key of ['DEEPSEEK_API_KEY', 'MINIMAX_API_KEY', 'GLM_API_KEY', 'KIMI_API_KEY', 'MOONSHOT_API_KEY', 'ZAI_API_KEY']) {
    delete env[key]
  }
  return env
}

function runNodeStep({ label, args, cwd = ROOT, capture = false, timeoutMs = 300000 }) {
  const r = spawnSync(process.execPath, args, {
    cwd,
    env: makeEnv(),
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  })
  const output = `${r.stdout ?? ''}\n${r.stderr ?? ''}`
  return { ok: r.error === undefined && r.status === 0, status: r.status, output, error: r.error, label }
}

function resolveVitestMjs() {
  const require = createRequire(import.meta.url)
  return join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs')
}

function runVerifyStage(manifest) {
  const summary = []
  for (const gate of FULL_VERIFY_GATES) {
    const res = runNodeStep({ label: gate, args: ['--max-old-space-size=8192', '--import', 'tsx', `scripts/${gate}.ts`], capture: true })
    if (!res.ok) {
      process.stdout.write(res.output)
      return { ok: false, detail: `${gate} 失败` }
    }
    const lastLine = res.output.split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith(`${gate}:`)).pop()
    summary.push(lastLine ?? `${gate} PASS`)
  }
  for (const gate of BASELINE_VERIFY_GATES) {
    const rule = manifest.verifyBaselineExemptions?.[gate] ?? { allowLines: [] }
    const res = runNodeStep({ label: gate, args: ['--import', 'tsx', `scripts/${gate}.ts`], capture: true })
    const verdict = res.status === 0 && res.error === undefined
      ? { ok: true, findings: [] }
      : evaluateVerifyWithBaseline({ exitCode: res.status ?? 1, output: res.output, allowLines: rule.allowLines ?? [] })
    if (!verdict.ok) {
      process.stdout.write(`${res.output}\n`)
      return { ok: false, detail: `${gate} 出现基线外新告警：${(verdict.unexpected ?? [res.error?.message ?? 'unknown']).join(' | ')}` }
    }
    summary.push(`${gate} ${res.status === 0 ? 'PASS' : `基线豁免 ${verdict.findings.length} 条（无新增）`}`)
  }
  for (const line of summary) process.stdout.write(`  ✓ ${line}\n`)
  return { ok: true, detail: summary.length + ' 项通过' }
}

function runGate(options) {
  const manifest = JSON.parse(readFileSync(manifestFile(), 'utf8'))
  const vitestMjs = resolveVitestMjs()
  const vitestSpecs = collectVitestSpecs(manifest)
  const steps = [
    {
      name: '变更审查（凭据/禁入路径/契约文档）',
      run: () => {
        const r = reviewDiff({ root: ROOT, profile: 'zhixu-harness' })
        if (!r.ok) {
          process.stdout.write(`[diff-review] 范围 ${r.range || '无'}\n`)
          for (const f of r.findings) process.stdout.write(`  - ${f.rule}  ${f.file}${f.line ? `:${f.line}` : ''}  ${f.detail}\n`)
          return { ok: false, detail: `${r.findings.length} 条发现（详情见上）` }
        }
        return { ok: true, detail: `${r.files.length} 个文件通过（范围 ${r.range || '无'}）` }
      },
    },
    {
      name: '上游补丁白名单',
      run: () => {
        const r = checkUpstreamPatches({ root: ROOT })
        if (!r.ok) {
          process.stdout.write(JSON.stringify({ unregistered: r.unregistered, stale: r.stale, deleted: r.deletedNonOwned, errors: r.errors }, null, 2) + '\n')
          return { ok: false, detail: '存在未登记或过期改动，请先运行 node zhixu/scripts/check-upstream-patches.mjs 看明细' }
        }
        return { ok: true, detail: r.fatal ?? 'diff 与清单精确一致' }
      },
    },
    {
      name: 'zhixu 无密钥单测 + 真 ACP 装配',
      run: () => {
        const r = runNodeStep({ label: 'test:zhixu', args: [join(ROOT, 'zhixu/scripts/test-keyless.mjs')] })
        return { ok: r.ok, detail: r.ok ? '全部 node:test 用例通过' : `exit=${r.status}` }
      },
    },
    {
      name: '上游补丁相关 Vitest',
      run: () => {
        const r = runNodeStep({ label: 'vitest', args: [vitestMjs, 'run', '--config', 'vitest.config.ts', ...vitestSpecs] })
        return { ok: r.ok, detail: r.ok ? `${vitestSpecs.length} 组上游测试目标通过（来自补丁清单）` : `exit=${r.status}` }
      },
    },
    {
      name: 'verify 门禁（增量 + 基线精确豁免）',
      run: () => runVerifyStage(manifest),
    },
  ]
  if (!options.skipTypecheck) {
    steps.push({
      name: '根 pnpm typecheck（上游/脚本聚合）',
      run: () => {
        const r = runNodeStep({ label: 'typecheck', args: ['--import', 'tsx', 'scripts/build.ts', '--scope', 'typecheck'] })
        return { ok: r.ok, detail: r.ok ? '根 5 组 typecheck 通过' : `exit=${r.status}` }
      },
    })
    steps.push({
      name: 'zhixu/*\/src 严格 typecheck',
      run: () => {
        const r = runNodeStep({ label: 'typecheck:zhixu', args: [join(ROOT, 'zhixu/scripts/typecheck.mjs')], capture: true })
        process.stdout.write(r.output.trim() + '\n')
        return { ok: r.ok, detail: r.ok ? '智序自有源码全严格类型检查通过' : '见上方 TS 报错' }
      },
    })
  }

  const results = []
  const totalStart = Date.now()
  for (const step of steps) {
    const start = Date.now()
    process.stdout.write(`\n=== [check:zhixu] ${step.name} ===\n`)
    const outcome = step.run()
    const seconds = ((Date.now() - start) / 1000).toFixed(1)
    results.push({ name: step.name, ok: outcome.ok, seconds, detail: outcome.detail })
    process.stdout.write(`--- ${step.name}: ${outcome.ok ? 'PASS' : 'FAIL'} (${seconds}s) — ${outcome.detail}\n`)
    if (!outcome.ok && !options.runAll) break
  }

  const failed = results.filter(r => !r.ok)
  const skipped = steps.length - results.length
  process.stdout.write('\n=== [check:zhixu] 汇总 ===\n')
  for (const r of results) {
    process.stdout.write(`${r.ok ? 'PASS' : 'FAIL'}  ${r.seconds.padStart(6)}s  ${r.name}\n`)
  }
  if (skipped > 0) process.stdout.write(`SKIP        ${skipped} 个后续阶段（默认 fail-fast，--all 可全跑）\n`)
  const totalSeconds = ((Date.now() - totalStart) / 1000).toFixed(1)
  process.stdout.write(`总计 ${totalSeconds}s：${results.length - failed.length} passed, ${failed.length} failed, ${skipped} skipped\n`)
  return failed.length === 0 ? 0 : 1
}

function manifestFile() {
  return fileURLToPath(new URL('../upstream-patches.json', import.meta.url))
}

if (import.meta.main || (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]))) {
  ensureSupportedNode()
  const options = {
    skipTypecheck: process.argv.includes('--skip-typecheck'),
    runAll: process.argv.includes('--all'),
  }
  process.exitCode = runGate(options)
}
