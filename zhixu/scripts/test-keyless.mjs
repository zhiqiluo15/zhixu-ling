#!/usr/bin/env node
/**
 * 智序无密钥单测统一入口（对应 package.json 的 `test:zhixu`）：
 * 自动发现 `zhixu/**\/*.test.mjs`（排除 node_modules、lib、tmp），交给同一个 Node 运行时执行。
 * 含 mock LLM 的真实 ACP 装配测试也在此列，全程不读取 .env、不消耗真实 API。
 */
import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prependDirToEnvPath } from './env-path.mjs'

export function findZhixuTestFiles(zhixuDir) {
  const found = []
  function walk(dir) {
    for (const name of readdirSync(dir).sort()) {
      if (name === 'node_modules' || name === 'lib' || name === 'tmp') continue
      const full = join(dir, name)
      const st = statSync(full)
      if (st.isDirectory()) walk(full)
      else if (name.endsWith('.test.mjs')) found.push(full)
    }
  }
  walk(zhixuDir)
  return found.sort()
}

export function runKeylessTests({ root, extraArgs = [] }) {
  const files = findZhixuTestFiles(join(root, 'zhixu'))
  if (files.length === 0) throw new Error('未找到任何 zhixu/**/*.test.mjs 测试文件')
  const env = prependDirToEnvPath({ ...process.env }, dirname(process.execPath), delimiter)
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...extraArgs, ...files], {
    cwd: root,
    env,
    stdio: 'inherit',
    windowsHide: true,
  })
  return result.status ?? 1
}

if (import.meta.main || (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])) {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  process.exitCode = runKeylessTests({ root, extraArgs: process.argv.slice(2) })
}
