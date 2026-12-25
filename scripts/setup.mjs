#!/usr/bin/env node
/**
 * First-run setup for a fresh clone.
 *
 *   node scripts/setup.mjs            verify + unpack the vendored 智序 runtime, rebuild its pnpm
 *                                     junctions, install root deps and create config.json
 *   node scripts/setup.mjs --check    read-only verification (exits non-zero on missing pieces)
 *   node scripts/setup.mjs --force    re-unpack the runtime even when it already matches
 *
 * 智灵只接智序（2026-12-23 起不再安装或回退 DSH）。clone 路径不要求用户自己准备上游：
 * `vendor/zhixu-runtime-<commit>.tar.gz` 是与仓库内 `zhixu/` 源码对应的预构建 runtime，本脚本校验它的
 * SHA-256、解压到 `.runtime/zhixu/`、跑 `ensure-links.mjs` 重建 pnpm 目录链接，再把 config.json 的
 * `dsh.bin` 指向它（相对路径按程序根解析，见 src/config.ts）。config.json 由 config.example.json 生成
 * （默认 permissionMode: workspace-write），已存在时绝不覆盖。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const checkOnly = args.includes('--check')
const force = args.includes('--force')
const rootIdx = args.indexOf('--root')
const root = rootIdx >= 0 && args[rootIdx + 1] ? resolve(args[rootIdx + 1]) : REPO_ROOT

// Vendored 智序 runtime: prebuilt from the `zhixu/` source in this repo (see docs/已知限制.md #15).
const RUNTIME_COMMIT = '271487bb'
const VENDOR_TAR = join(root, 'vendor', `zhixu-runtime-${RUNTIME_COMMIT}.tar.gz`)
const VENDOR_SHA = join(root, 'vendor', `zhixu-runtime-${RUNTIME_COMMIT}.sha256.txt`)
const RUNTIME_PARENT = join(root, '.runtime')
const RUNTIME_DIR = join(RUNTIME_PARENT, 'zhixu')

// Per-user config/data root: ZHIXU_LING_ROOT overrides; default %LOCALAPPDATA%\zhixu-ling.
const envRoot = process.env.ZHIXU_LING_ROOT?.trim()
const userRoot = envRoot
  ? resolve(envRoot)
  : join(process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local'), 'zhixu-ling')
const TEMPLATE_PATH = join(root, 'config.example.json')
const CONFIG_PATH = join(userRoot, 'config.json')

/** One-time copy of legacy repo-root config/data, matching src/config.ts migrateLegacyUserData. */
function migrateLegacyIfNeeded() {
  if (userRoot === root) return
  if (existsSync(CONFIG_PATH) || existsSync(join(userRoot, 'data'))) return
  const legacyConfig = join(root, 'config.json')
  const legacyData = join(root, 'data')
  if (!existsSync(legacyConfig) && !existsSync(legacyData)) return
  console.log(`[setup] migrating legacy config/data from ${root} to ${userRoot} ...`)
  mkdirSync(userRoot, { recursive: true })
  const created = []
  try {
    if (existsSync(legacyConfig)) {
      cpSync(legacyConfig, CONFIG_PATH)
      created.push(CONFIG_PATH)
    }
    if (existsSync(legacyData)) {
      cpSync(legacyData, join(userRoot, 'data'), { recursive: true })
      created.push(join(userRoot, 'data'))
    }
    writeFileSync(
      join(userRoot, '.legacy-migration.json'),
      JSON.stringify({ migratedAt: new Date().toISOString(), from: root, items: created.length }, null, 2) + '\n',
      'utf8',
    )
  } catch (error) {
    for (const item of created) {
      try {
        rmSync(item, { recursive: true, force: true })
      } catch {
        // best effort rollback
      }
    }
    throw error
  }
}
migrateLegacyIfNeeded()

function fail(message) {
  console.error(`[setup] ${message}`)
  process.exit(1)
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function runNpm(npmArgs, cwd) {
  const env = { ...process.env, npm_config_audit: 'false', npm_config_fund: 'false' }
  // Prefer the npm that ships with the running Node (same engine range, no shell-quoting deprecation);
  // fall back to `npm` on PATH when this Node has no bundled npm-cli.js.
  const bundledCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const result = existsSync(bundledCli)
    ? spawnSync(process.execPath, [bundledCli, ...npmArgs], { cwd, stdio: 'inherit', env })
    : spawnSync('npm', npmArgs, { cwd, stdio: 'inherit', shell: process.platform === 'win32', env })
  if (result.status !== 0) fail(`npm ${npmArgs.join(' ')} failed with exit code ${result.status}`)
}

// 1. Node prerequisite (matches the 智序 engine range: ^24.22.3 || >=26.13.1; 智序 ships .ts entry
//    points and relies on Node's built-in type stripping, so older Node cannot run it at all).
function engineSatisfied(version) {
  const [major, minor, patch] = version.split('.').map(Number)
  if (![major, minor, patch].every(Number.isFinite)) return false
  if (major === 24) return minor > 22 || (minor === 22 && patch >= 3)
  if (major === 26) return minor > 13 || (minor === 13 && patch >= 1)
  return major > 26
}
if (!engineSatisfied(process.versions.node)) {
  fail(`Node.js ^24.22.3 || >=26.13.1 is required, found ${process.versions.node}`)
}
console.log(`[setup] Node ${process.versions.node} OK`)

// 2. Vendored runtime: verify the archive, unpack it when needed, rebuild pnpm junctions.
function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex').toUpperCase()
}

function expectedSha256() {
  if (!existsSync(VENDOR_SHA)) fail(`missing checksum file: ${VENDOR_SHA}`)
  const token = readFileSync(VENDOR_SHA, 'utf8').trim().split(/\s+/)[0] ?? ''
  if (!/^[0-9A-Fa-f]{64}$/.test(token)) fail(`invalid checksum file: ${VENDOR_SHA}`)
  return token.toUpperCase()
}

function runtimeCommit() {
  const metaPath = join(RUNTIME_DIR, 'runtime.json')
  if (!existsSync(metaPath)) return null
  try {
    const meta = readJson(metaPath)
    return typeof meta?.commit === 'string' ? meta.commit : null
  } catch {
    return null
  }
}

/** Read-only junction audit: `existsSync` follows the link, so a dangling junction counts as missing. */
function auditJunctions() {
  const mapPath = join(RUNTIME_DIR, 'junctions.json')
  if (!existsSync(mapPath)) return { total: 0, missing: 0 }
  const links = readJson(mapPath)
  let missing = 0
  for (const entry of links) {
    if (!existsSync(join(RUNTIME_DIR, String(entry.path).split('/').join('\\')))) missing++
  }
  return { total: links.length, missing }
}

if (!existsSync(VENDOR_TAR)) {
  fail(
    `missing vendored runtime: ${VENDOR_TAR}\n` +
      '        仓库应自带 vendor/zhixu-runtime-<commit>.tar.gz；若被清理，请从 GitHub Release 重新下载该资产放回 vendor/。',
  )
}
const actualSha = sha256File(VENDOR_TAR)
const wantSha = expectedSha256()
if (actualSha !== wantSha) {
  fail(`vendor runtime checksum mismatch: expected ${wantSha}, got ${actualSha} (${VENDOR_TAR})`)
}
console.log(`[setup] vendor runtime sha256 OK (${(statSync(VENDOR_TAR).size / 1048576).toFixed(1)} MB)`)

const installedCommit = runtimeCommit()
if (force || installedCommit !== RUNTIME_COMMIT) {
  if (checkOnly) {
    fail(
      `runtime not installed at ${RUNTIME_DIR} (found commit ${installedCommit ?? 'none'}, expected ${RUNTIME_COMMIT}): ` +
        'run node scripts/setup.mjs',
    )
  }
  const probe = spawnSync('tar', ['--version'], { encoding: 'utf8', windowsHide: true })
  if (probe.status !== 0) {
    fail('tar is not available: Windows 10+ ships C:\\Windows\\System32\\tar.exe; install bsdtar/GNU tar and retry')
  }
  console.log(`[setup] unpacking runtime to ${RUNTIME_DIR} ...`)
  rmSync(RUNTIME_DIR, { recursive: true, force: true })
  mkdirSync(RUNTIME_PARENT, { recursive: true })
  const unpack = spawnSync('tar', ['-xzf', VENDOR_TAR, '-C', RUNTIME_PARENT], { stdio: 'inherit', windowsHide: true })
  if (unpack.status !== 0) fail(`tar -xzf failed with exit code ${unpack.status}`)
  if (runtimeCommit() !== RUNTIME_COMMIT) fail(`unpacked runtime does not report commit ${RUNTIME_COMMIT}`)
} else {
  console.log(`[setup] runtime already unpacked (commit ${RUNTIME_COMMIT})`)
}

const junctions = auditJunctions()
if (junctions.missing > 0) {
  if (checkOnly) {
    fail(`${junctions.missing} of ${junctions.total} runtime junctions are missing: run node scripts/setup.mjs`)
  }
  const ensure = spawnSync(process.execPath, [join(RUNTIME_DIR, 'ensure-links.mjs'), RUNTIME_DIR], {
    stdio: 'inherit',
    windowsHide: true,
  })
  if (ensure.status !== 0) fail(`ensure-links.mjs failed with exit code ${ensure.status}`)
} else {
  console.log(`[setup] runtime junctions OK (${junctions.total}/${junctions.total})`)
}

// 3. Template
if (!existsSync(TEMPLATE_PATH)) fail(`missing template: ${TEMPLATE_PATH}`)
const template = readJson(TEMPLATE_PATH)
if (typeof template?.dsh?.bin !== 'string' || !template.dsh.bin.trim()) {
  fail('config.example.json must set dsh.bin (the 智序 entry, e.g. .runtime/zhixu/node_modules/@zhixu/harness/bin/zhixu.mjs)')
}

// 4. Existing config.json
let existingConfig = null
let configIsValid = false
if (existsSync(CONFIG_PATH)) {
  try {
    existingConfig = readJson(CONFIG_PATH)
    configIsValid = true
    console.log(`[setup] config.json exists (kept untouched; permissionMode=${existingConfig.permissionMode ?? '(default)'})`)
  } catch (error) {
    console.warn(`[setup] WARN existing config.json is not valid JSON: ${String(error)}`)
  }
} else {
  console.log('[setup] config.json not found (will be generated from config.example.json)')
}

// 5. Upstream: 智灵只接智序（不再安装/回退 DSH）。只校验配置指向的是一个 @zhixu/* 包。
const relativeBin = existingConfig?.dsh?.bin ?? template.dsh.bin
const rawConfigured = process.env.DSH_BIN?.trim() || (typeof relativeBin === 'string' ? relativeBin.trim() : '')
if (!rawConfigured) fail('no upstream configured: set config.json dsh.bin to the 智序 entry')
const configuredBin = resolve(root, rawConfigured)
const pinnedVersion = process.env.DSH_VERSION?.trim() || existingConfig?.dsh?.version || template.dsh?.version || null
let upstream = null
if (existsSync(configuredBin)) {
  const pkgDir = resolve(dirname(configuredBin), '..')
  const pkg = existsSync(join(pkgDir, 'package.json')) ? readJson(join(pkgDir, 'package.json')) : null
  const name = typeof pkg?.name === 'string' ? pkg.name : ''
  if (!name.startsWith('@zhixu/')) {
    fail(
      `configured dsh.bin is ${name || 'not an npm package'} (${configuredBin}): 智灵只接智序，不再回退 DSH。` +
        '请把 dsh.bin 指向智序入口（zhixu.mjs）',
    )
  }
  const found = typeof pkg?.version === 'string' ? pkg.version : null
  if (pinnedVersion && found !== pinnedVersion) {
    if (checkOnly) fail(`智序 version mismatch: pinned ${pinnedVersion}, found ${found ?? 'unknown'} @ ${configuredBin}`)
    console.warn(`[setup] WARN 智序 version ${found ?? 'unknown'} != pinned ${pinnedVersion} (gateway will refuse to launch)`)
  }
  upstream = { bin: configuredBin, version: found ?? pinnedVersion }
  console.log(`[setup] 智序 ${found ?? '(unversioned)'} OK @ ${configuredBin}`)
} else {
  fail(
    `智序 entry not found: ${configuredBin}. ` +
      (configuredBin.startsWith(RUNTIME_DIR)
        ? '请重新运行 node scripts/setup.mjs 解压 vendor runtime。'
        : '智灵只接智序：请把 config.json 的 dsh.bin 指向智序入口（zhixu.mjs），或删除 config.json 后重跑 setup。'),
  )
}

// 6. Root Node dependencies (runtime `ws` + dev TypeScript)
const wsInstalled = existsSync(join(root, 'node_modules', 'ws'))
if (wsInstalled) {
  console.log('[setup] root node_modules OK')
} else if (checkOnly) {
  fail('root node_modules missing: run npm install')
} else {
  console.log('[setup] installing root dependencies (npm install) ...')
  runNpm(['install'], root)
}

// 7. Generate config.json if missing
if (configIsValid) {
  // Existing self-use configuration is authoritative; never rewrite it.
} else if (checkOnly) {
  fail('config.json is missing or invalid: run node scripts/setup.mjs')
} else {
  const generated = {
    ...template,
    dsh: {
      ...template.dsh,
      ...(pinnedVersion ? { version: pinnedVersion } : {}),
      // 相对路径按程序根解析（src/config.ts），仓库移动后无需改配置；DSH_BIN 显式指定时按原样写入。
      bin: process.env.DSH_BIN?.trim() || relativeBin,
    },
  }
  mkdirSync(userRoot, { recursive: true })
  writeFileSync(CONFIG_PATH, JSON.stringify(generated, null, 2) + '\n', 'utf8')
  console.log(`[setup] wrote ${CONFIG_PATH} (permissionMode=${generated.permissionMode}, rawLog=${generated.rawLog})`)
}

if (checkOnly) {
  console.log('[setup] all prerequisites OK')
  process.exit(0)
}

console.log(`
[setup] done. Next steps:
  1. Provide a DeepSeek API key: start the app and use Settings, or create data/credentials.env with
       DEEPSEEK_API_KEY=sk-...
  2. Gateway only:        npm start            (then open http://127.0.0.1:8787/ in a browser)
  3. Desktop shell build: npm run desktop:build (needs Rust toolchain + PATH node; Windows only)
  4. Start desktop:       powershell -NoProfile -ExecutionPolicy Bypass -File desktop/start-zhixu-ling.ps1
  5. Before changing anything real, read docs/已知限制.md (default permissionMode is workspace-write).
`)
