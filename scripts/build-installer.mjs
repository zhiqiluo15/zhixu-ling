#!/usr/bin/env node
/**
 * Build the per-user NSIS setup from an assembled release directory.
 * Usage: node scripts/build-installer.mjs --stage <release-dir> --out <setup.exe> [--makensis <path>]
 */
import { existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
function arg(name, fallback = '') {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const stage = resolve(arg('--stage'))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const out = resolve(arg('--out', join(dirname(stage), `zhixu-ling-setup-${pkg.version}.exe`)))
if (!stage || !existsSync(join(stage, 'zhixu-ling.exe'))) {
  console.error('usage: node scripts/build-installer.mjs --stage <release-dir> --out <setup.exe> [--makensis <path>]')
  process.exit(2)
}
// 发布目录只能含程序文件：本机配置、凭据、会话与安装标记绝不能进入安装器。
for (const forbidden of ['config.json', '.env', 'credentials.env', 'token', 'data', '.zhixu-ling-install.json']) {
  if (existsSync(join(stage, forbidden))) {
    console.error(`[installer] 发布目录包含不应打包的 ${forbidden}；请先清理用户数据/本机状态后重试。`)
    process.exit(2)
  }
}
// 1.2.0 起安装包内置智序运行时（zhixu/），不再携带旧 DSH 载荷（dsh-tools/）。
if (existsSync(join(stage, 'dsh-tools'))) {
  console.error('[installer] 发布目录仍包含旧 DSH 载荷 dsh-tools/；1.2.0 起只打包内置智序运行时 zhixu/。')
  process.exit(2)
}
const runtimeBin = join(stage, 'zhixu', 'node_modules', '@zhixu', 'harness', 'bin', 'zhixu.mjs')
const junctionMap = join(stage, 'zhixu', 'junctions.json')
const flatRuntimeOk = existsSync(join(stage, 'zhixu', 'runtime.json')) && existsSync(junctionMap) && existsSync(join(stage, 'zhixu', 'ensure-links.mjs'))
if (!existsSync(runtimeBin) && !flatRuntimeOk) {
  console.error(`[installer] 发布目录缺少内置智序运行时：未找到 ${runtimeBin}`)
  process.exit(2)
}
if (flatRuntimeOk && existsSync(junctionMap)) {
  const links = JSON.parse(readFileSync(junctionMap, 'utf8'))
  if (!Array.isArray(links) || !links.some(l => l && l.path === 'node_modules/@zhixu/harness')) {
    console.error('[installer] 发布目录的智序运行时 junctions.json 缺少 node_modules/@zhixu/harness 入口链接。')
    process.exit(2)
  }
  if (existsSync(runtimeBin)) {
    console.log('[installer] 提示：stage/zhixu 已包含目录链接；NSIS 会跟随 junction 造成重复/环，请用无链接的扁平 stage 打包。')
    process.exit(2)
  }
}
let runtimeVersion = 'unknown'
try {
  runtimeVersion = JSON.parse(readFileSync(join(stage, 'zhixu', 'runtime.json'), 'utf8')).version ?? 'unknown'
} catch {}
console.log(`[installer] bundled zhixu runtime ${runtimeVersion}`)
const candidates = [
  arg('--makensis'),
  process.env.ZHIXU_LING_MAKENSIS ?? '',
  process.env.MAKENSIS ?? '',
  'makensis.exe',
  'C:\\Program Files (x86)\\NSIS\\makensis.exe',
  'C:\\Program Files\\NSIS\\makensis.exe',
].filter(Boolean)
let makensis = ''
for (const candidate of candidates) {
  const probe = spawnSync(candidate, ['/VERSION'], { encoding: 'utf8', timeout: 10_000 })
  if (probe.status === 0) {
    makensis = candidate
    break
  }
}
// NSIS 官方便携包的根目录 makensis.exe 只是个转发壳：它再拉起 Bin\makensis.exe，
// 打包 4.5 万文件时会慢到 15 分钟以上（实测 2026-12-22：壳 15 min+ 未出包，
// 直连 Bin\makensis.exe 19.8 s 出 754.7 MB）。有同目录的 Bin 版本就优先用它。
if (makensis) {
  const direct = join(dirname(makensis), 'Bin', 'makensis.exe')
  if (existsSync(direct) && resolve(direct) !== resolve(makensis)) {
    const probe = spawnSync(direct, ['/VERSION'], { encoding: 'utf8', timeout: 10_000 })
    if (probe.status === 0) makensis = direct
  }
}
if (!makensis) {
  console.error('未找到 makensis；请安装 NSIS 3.x，或用 --makensis / ZHIXU_LING_MAKENSIS 指定路径。')
  process.exit(2)
}
const nsi = join(root, 'installer', 'zhixu-ling.nsi')
const versionParts = pkg.version.split(/[-+]/)[0].split('.').slice(0, 4).map(part => Number.parseInt(part, 10) || 0)
while (versionParts.length < 4) versionParts.push(0)
const versionNum = versionParts.join('.')
const args = [
  `/DAPP_VERSION=${pkg.version}`,
  `/DAPP_VERSION_NUM=${versionNum}`,
  ...(process.argv.includes('--fast') ? ['/DFAST'] : []),
  `/DSTAGE_DIR=${stage}`,
  `/DOUT_FILE=${out}`,
  `/DSOURCE_ROOT=${root}`,
  nsi,
]
console.log(`[installer] makensis=${makensis}`)
console.log(`[installer] stage=${stage}`)
console.log(`[installer] out=${out}`)
const result = spawnSync(makensis, args, { stdio: 'inherit', cwd: root })
if (result.error) throw result.error
process.exit(result.status ?? 1)
