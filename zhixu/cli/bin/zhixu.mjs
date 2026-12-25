#!/usr/bin/env node
// 智序 CLI 启动器：通过 tsx 从 TypeScript 源码直接运行（M1 开发通道），无需预构建 lib。
import { register } from 'tsx/esm/api'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// 开发通道：monorepo 根的 tsconfig.json（带 paths，tsx 从各包 src 运行）；
// 分发包：随 @zhixu/harness 包内携带的 tsconfig.json（无 paths，包由 lib 运行）。
const candidates = [
  process.env.ZHIXU_TSCONFIG,
  fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)),
  fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
].filter(Boolean)
const tsconfig = candidates.find(path => existsSync(path))
if (!tsconfig) {
  process.stderr.write(`zhixu: cannot find tsconfig (tried ${candidates.join(', ')}); set ZHIXU_TSCONFIG\n`)
  process.exit(1)
}
register({ tsconfig })
const { runCli } = await import('../src/main.ts')
await runCli()
