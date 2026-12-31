#!/usr/bin/env node
/**
 * Assemble a release stage directory — the exact input `build-installer.mjs` expects.
 *
 * Usage:
 *   node scripts/assemble-stage.mjs --out <dir> --node <node-dist-dir> [--exe <path>] [--runtime <tar.gz>] [--force]
 *
 * Stage contents (see docs/OPERATIONS.md §6.2 step 5):
 *   zhixu-ling.exe, src/, web/, docs/, scripts/, desktop/src-tauri/icons/, 生产依赖 node_modules（由 prod-deps.mjs 从 lock 计算：ws、sherpa-onnx-node/平台包、msedge-tts 及其传递依赖）,
 *   runtime/node/ (external Node distribution), zhixu/ (unpacked vendor runtime tarball),
 *   package.json, package-lock.json, pricing.json, config.example.json,
 *   README.md, CHANGELOG.md, LICENSE, NOTICE.md, PRIVACY.md
 *
 * NOT staged (NSIS injects them from SOURCE_ROOT): 使用说明.txt, install.ps1, uninstall.ps1,
 * 安装-智序之灵.cmd, 卸载-智序之灵.cmd.
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listProductionNodeModules } from './prod-deps.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function arg(name, fallback = '') {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
function fail(message) {
  console.error(`[stage] ${message}`)
  process.exit(2)
}

const out = resolve(arg('--out'))
const force = process.argv.includes('--force')
const exe = resolve(arg('--exe', join(root, 'desktop', 'src-tauri', 'target', 'release', 'zhixu-ling.exe')))
const vendorDir = join(root, 'vendor')

/**
 * runtime/node/ 不在仓库内。按顺序找 Node 发行包：
 * --node → ZHIXU_LING_NODE_DIST → 已安装实例（ZHIXU_LING_INSTALL_DIR 或注册表
 * HKCU\Software\ZhixuLing 的 InstallDir）→ vendor 下以 node-v 开头的目录。
 */
function discoverNodeDist() {
  const explicit = arg('--node')
  if (explicit) return resolve(explicit)

  const fromEnv = process.env.ZHIXU_LING_NODE_DIST
  if (fromEnv && existsSync(join(fromEnv, 'node.exe'))) return resolve(fromEnv)

  const installDirs = []
  if (process.env.ZHIXU_LING_INSTALL_DIR) installDirs.push(process.env.ZHIXU_LING_INSTALL_DIR)
  if (process.platform === 'win32') {
    const query = spawnSync('reg', ['query', 'HKCU\\Software\\ZhixuLing', '/v', 'InstallDir'], { encoding: 'utf8' })
    const match = query.status === 0 ? query.stdout.match(/InstallDir\s+REG_SZ\s+(.+)/) : null
    if (match) installDirs.push(match[1].trim())
  }
  for (const dir of installDirs) {
    const candidate = join(dir, 'runtime', 'node')
    if (existsSync(join(candidate, 'node.exe'))) return resolve(candidate)
  }

  if (existsSync(vendorDir)) {
    for (const entry of readdirSync(vendorDir)) {
      if (!/^node-v/.test(entry)) continue
      const candidate = join(vendorDir, entry)
      if (existsSync(join(candidate, 'node.exe'))) return resolve(candidate)
    }
  }
  return ''
}

if (!out) {
  fail('usage: node scripts/assemble-stage.mjs --out <dir> [--node <node-dist-dir>] [--exe <path>] [--runtime <tar.gz>] [--force]')
}

const nodeDist = discoverNodeDist()
if (!nodeDist) {
  fail(
    '未找到 Node 发行包：runtime/node/ 不在仓库内。\n' +
      '        已依次尝试 --node、ZHIXU_LING_NODE_DIST、已安装实例（ZHIXU_LING_INSTALL_DIR / 注册表 HKCU\\Software\\ZhixuLing 的 InstallDir 下的 runtime\\node）、vendor/node-v*/。\n' +
      '        请用 --node <目录> 指定 Node v24.22.3 win-x64 发行包（含 node.exe 与 LICENSE）。',
  )
}

// ---- 源校验 ----
if (!existsSync(exe)) fail(`未找到桌面壳 ${exe}；先运行 npm.cmd run desktop:build（或用 --exe 指定）。`)
if (!existsSync(join(nodeDist, 'node.exe'))) fail(`Node 发行包目录缺少 node.exe：${nodeDist}`)
console.log(`[stage] node dist: ${nodeDist}`)

const vendorTars = existsSync(vendorDir) ? readdirSync(vendorDir).filter(n => /^zhixu-runtime-.*\.tar\.gz$/.test(n)) : []
const runtimeArg = arg('--runtime')
const runtimeTar = runtimeArg ? resolve(runtimeArg) : vendorTars.length === 1 ? join(vendorDir, vendorTars[0]) : ''
if (!runtimeTar) {
  fail(
    vendorTars.length === 0
      ? 'vendor/ 下没有 zhixu-runtime-*.tar.gz；用 --runtime 指定运行时制品。'
      : `vendor/ 下有多个运行时制品（${vendorTars.join(', ')}）；用 --runtime 指定其中一个。`,
  )
}
if (!existsSync(runtimeTar)) fail(`运行时制品不存在：${runtimeTar}`)

// 可选：制品旁边有 .sha256.txt 就必须对得上
const shaFile = runtimeTar.replace(/\.tar\.gz$/, '.sha256.txt')
if (existsSync(shaFile)) {
  const expected = readFileSync(shaFile, 'utf8').trim().split(/\s+/)[0].toLowerCase()
  const actual = createHash('sha256').update(readFileSync(runtimeTar)).digest('hex')
  if (expected && expected !== actual) fail(`运行时制品 SHA-256 不匹配：期望 ${expected}，实际 ${actual}`)
  console.log(`[stage] runtime sha256 ok (${actual.slice(0, 12)}…)`)
}

const ROOT_FILES = [
  'package.json',
  'package-lock.json',
  'pricing.json',
  'config.example.json',
  'README.md',
  'CHANGELOG.md',
  'LICENSE',
  'NOTICE.md',
  'PRIVACY.md',
]
const DIRS = [
  'src',
  'web',
  'docs',
  'scripts',
  join('desktop', 'src-tauri', 'icons'),
  ...listProductionNodeModules(root).map(rel => rel.split('/').join(sep)),
]

for (const rel of ROOT_FILES) if (!existsSync(join(root, rel))) fail(`仓库缺少 ${rel}`)
for (const rel of DIRS) if (!existsSync(join(root, rel))) fail(`仓库缺少目录 ${rel}`)

// ---- 目标目录 ----
if (existsSync(out)) {
  const entries = readdirSync(out)
  if (entries.length > 0) {
    if (!force) fail(`目标目录非空：${out}（确认要覆盖请加 --force）`)
    console.log(`[stage] 清空 ${out}`)
    for (const entry of entries) rmSync(join(out, entry), { recursive: true, force: true })
  }
} else {
  mkdirSync(out, { recursive: true })
}

// ---- 组装 ----
cpSync(exe, join(out, 'zhixu-ling.exe'))
for (const rel of ROOT_FILES) cpSync(join(root, rel), join(out, rel))
for (const rel of DIRS) cpSync(join(root, rel), join(out, rel), { recursive: true })

mkdirSync(join(out, 'runtime'), { recursive: true })
cpSync(nodeDist, join(out, 'runtime', 'node'), { recursive: true })

console.log(`[stage] 解压 ${runtimeTar} → ${join(out, 'zhixu')}`)
const untar = spawnSync('tar', ['-xzf', runtimeTar, '-C', out], { stdio: 'inherit' })
if (untar.error || untar.status !== 0) {
  fail(`解压失败（tar 退出码 ${untar.status ?? 'null'}）：${untar.error?.message ?? '未知错误'}`)
}

// ---- 门禁：与 build-installer.mjs 同口径 ----
const FORBIDDEN = ['config.json', '.env', 'credentials.env', 'token', 'data', '.zhixu-ling-install.json', 'dsh-tools']
for (const name of FORBIDDEN) {
  if (existsSync(join(out, name))) fail(`发布目录包含不应打包的 ${name}；请清理后重试。`)
}

const REQUIRED = [
  'zhixu-ling.exe',
  join('runtime', 'node', 'node.exe'),
  join('zhixu', 'runtime.json'),
  join('zhixu', 'junctions.json'),
  join('zhixu', 'ensure-links.mjs'),
]
for (const rel of REQUIRED) if (!existsSync(join(out, rel))) fail(`发布目录缺少 ${rel}`)

// 扁平 runtime：node_modules/@zhixu/ 是空目录，链接由安装后的 ensure-links.mjs 依 junctions.json 重建。
// NSIS 的 File /r 会跟随目录 junction 造成重复/环，所以 stage 里不能已经铺好实体链接。
let junctions = []
try {
  junctions = JSON.parse(readFileSync(join(out, 'zhixu', 'junctions.json'), 'utf8'))
} catch (error) {
  fail(`zhixu/junctions.json 解析失败：${error.message}`)
}
if (!Array.isArray(junctions) || !junctions.some(entry => entry && entry.path === 'node_modules/@zhixu/harness')) {
  fail('zhixu/junctions.json 缺少 node_modules/@zhixu/harness 入口链接。')
}
const runtimeBin = join(out, 'zhixu', 'node_modules', '@zhixu', 'harness', 'bin', 'zhixu.mjs')
if (existsSync(runtimeBin)) {
  fail(`${runtimeBin} 已存在：stage 必须是扁平无链接目录，否则 NSIS 会跟随 junction 造成重复/环。`)
}

// ---- 门禁：内置 runtime 必须与制品文件名、仓库源码基线一致（防发版内嵌过期 runtime）----
let runtimeMeta = null
try {
  runtimeMeta = JSON.parse(readFileSync(join(out, 'zhixu', 'runtime.json'), 'utf8'))
} catch {}
if (!runtimeMeta || !runtimeMeta.commit) {
  fail('zhixu/runtime.json 缺少 commit：无法确认内置智序运行时来源；请用 zhixu-harness 当前 HEAD 重建 vendor 制品。')
}
const tarCommit = (runtimeTar.match(/zhixu-runtime-([0-9a-f]{7,40})\.tar\.gz$/) ?? [])[1] ?? ''
if (!tarCommit) fail(`运行时制品文件名必须为 zhixu-runtime-<智序提交>.tar.gz：${runtimeTar}`)
if (runtimeMeta.commit !== tarCommit) {
  fail(`内置智序运行时提交 ${runtimeMeta.commit} 与制品文件名 ${tarCommit} 不一致。`)
}
const setupCommit = (readFileSync(join(root, 'scripts', 'setup.mjs'), 'utf8').match(/const RUNTIME_COMMIT = '([0-9a-f]+)'/) ?? [])[1] ?? ''
if (!setupCommit) fail('scripts/setup.mjs 缺少 RUNTIME_COMMIT 常量。')
if (setupCommit !== runtimeMeta.commit) {
  fail(`scripts/setup.mjs 的 RUNTIME_COMMIT=${setupCommit} 与内置运行时 ${runtimeMeta.commit} 不一致（clone 安装会失败）。`)
}

const runtimeVersion = runtimeMeta.version ?? 'unknown'

// ---- 生成 install-manifest.json ----
const manifest = spawnSync(process.execPath, [join(root, 'scripts', 'install-manifest.mjs'), 'build', out], {
  stdio: 'inherit',
  cwd: root,
})
if (manifest.error || manifest.status !== 0) fail(`install-manifest 生成失败（退出码 ${manifest.status ?? 'null'}）`)

const size = (() => {
  let total = 0
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) total += statSync(full).size
    }
  }
  walk(out)
  return total
})()

console.log(`[stage] bundled zhixu runtime ${runtimeVersion} @ ${runtimeMeta.commit}`)
console.log(`[stage] ok: ${out}（${(size / 1024 / 1024 / 1024).toFixed(2)} GB）`)
console.log('[stage] 下一步：node scripts/build-installer.mjs --stage "<该目录>" --out "<setup.exe>"')
