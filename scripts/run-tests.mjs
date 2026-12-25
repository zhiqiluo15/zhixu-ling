import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 发现并运行 test/ 下全部 *.test.ts（含 test/features/）。
 * 发行集裁剪只删文件、不改测试清单：没有 test/features 时自然只跑共享测试。
 */
const root = fileURLToPath(new URL('..', import.meta.url))

function collect(dir) {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...collect(full))
    else if (entry.isFile() && entry.name.endsWith('.test.ts')) files.push(relative(root, full))
  }
  return files
}

const files = collect(join(root, 'test'))
if (files.length === 0) {
  console.error('no test files found under test/')
  process.exit(1)
}
const result = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' })
process.exit(result.status ?? 1)
