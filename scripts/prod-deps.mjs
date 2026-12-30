/**
 * 计算生产依赖在 node_modules 下的目录清单（不扫 devDependencies）。
 * 供 assemble-stage.mjs 打包与 sync-installed.ps1 镜像应用依赖复用。
 *
 * CLI：node scripts/prod-deps.mjs  → 每行一个相对路径（node_modules\xxx）
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export function listProductionNodeModules(root) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const direct = Object.keys(pkg.dependencies ?? {})
  let packages = null
  try {
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
    if (lock && typeof lock.packages === 'object' && lock.packages) packages = lock.packages
  } catch {
    packages = null
  }
  if (!packages) {
    // 无可用 lock（如测试夹具）：退回直接依赖里本机存在的目录。
    return direct
      .map(name => join('node_modules', name))
      .filter(rel => existsSync(join(root, rel)))
  }
  const found = new Set()
  const visit = (name, prefix) => {
    const nested = `${prefix}node_modules/${name}`
    const key = packages[nested] ? nested : (packages[`node_modules/${name}`] ? `node_modules/${name}` : '')
    if (!key || found.has(key)) return
    found.add(key)
    // 未安装的可选平台包（如非当前平台的 sherpa 二进制）不进清单。
    if (!existsSync(join(root, key))) return
    const meta = packages[key] ?? {}
    for (const child of Object.keys(meta.dependencies ?? {})) visit(child, `${key}/`)
    for (const child of Object.keys(meta.optionalDependencies ?? {})) visit(child, `${key}/`)
  }
  for (const name of direct) visit(name, '')
  return [...found].sort()
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
  for (const rel of listProductionNodeModules(root)) {
    console.log(rel.split('/').join(sep))
  }
}
