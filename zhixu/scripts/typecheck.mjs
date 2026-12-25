#!/usr/bin/env node
/**
 * 智序自有 `zhixu/*\/src` 严格 TypeScript 检查。
 * 根 `pnpm run typecheck` 的 host/client 聚合只 include `packages/` 等目录，不覆盖 `zhixu/`。
 * 本脚本复用 `tsconfig.base.json` 的严格编译选项（含 paths）和 `tsconfig.host.json` 的
 * `projectReferences`，使引用到的上游/vendor 包重定向到各自已构建的 `.d.ts`，而智序源码本身
 * 以完整 strict 选项（含 exactOptionalPropertyTypes）检查，不做 emit。需先跑过一次根 typecheck
 * 确保被引用项目的声明产物存在（check-zhixu 会把根 typecheck 排在前面）。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

function collectTsFiles(dir) {
  const out = []
  for (const name of readdirSync(dir).sort()) {
    if (name === 'node_modules' || name === 'lib') continue
    const full = join(dir, name)
    const stat = statSync(full)
    if (stat.isDirectory()) out.push(...collectTsFiles(full))
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

export function checkZhixuTypes() {
  const zhixuDir = join(ROOT, 'zhixu')
  const rootNames = []
  for (const entry of readdirSync(zhixuDir).sort()) {
    const srcDir = join(zhixuDir, entry, 'src')
    if (statSync(join(zhixuDir, entry)).isDirectory()) {
      try {
        if (statSync(srcDir).isDirectory()) rootNames.push(...collectTsFiles(srcDir))
      } catch { /* 包无 src 目录时跳过 */ }
    }
  }

  const basePath = join(ROOT, 'tsconfig.base.json')
  const baseRead = ts.readConfigFile(basePath, ts.sys.readFile)
  if (baseRead.error) throw new Error(ts.formatDiagnosticsWithColorAndContext([baseRead.error], formatHost()))
  const parsedBase = ts.parseJsonConfigFileContent(
    baseRead.config,
    ts.sys,
    ROOT,
    {
      noEmit: true,
      composite: false,
      incremental: false,
      declaration: false,
      declarationMap: false,
      sourceMap: false,
      rewriteRelativeImportExtensions: false,
    },
    basePath,
  )

  const hostPath = join(ROOT, 'tsconfig.host.json')
  const hostRead = ts.readConfigFile(hostPath, ts.sys.readFile)
  const parsedHost = ts.parseJsonConfigFileContent(hostRead.config, ts.sys, ROOT, {}, hostPath)

  const program = ts.createProgram({
    rootNames,
    options: parsedBase.options,
    projectReferences: parsedHost.projectReferences,
  })
  const diagnostics = ts.getPreEmitDiagnostics(program)
  return { fileCount: rootNames.length, diagnostics }
}

function formatHost() {
  return {
    getCanonicalFileName: f => f,
    getCurrentDirectory: () => ROOT,
    getNewLine: () => '\n',
  }
}

if (import.meta.main || process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // 先确保依赖声明存在：调用方（check:zhixu）已先执行根 typecheck；直接运行本脚本时也可独立执行（声明已构建时）。
  readFileSync(join(ROOT, 'tsconfig.base.json'), 'utf8')
  const { fileCount, diagnostics } = checkZhixuTypes()
  if (diagnostics.length > 0) {
    process.stderr.write(ts.formatDiagnosticsWithColorAndContext(diagnostics, formatHost()))
    process.stderr.write(`\ntypecheck:zhixu: ${diagnostics.length} error(s) in ${fileCount} source file(s)\n`)
    process.exit(1)
  }
  process.stdout.write(`typecheck:zhixu: ${fileCount} source file(s) passed with strict compiler options.\n`)
}
