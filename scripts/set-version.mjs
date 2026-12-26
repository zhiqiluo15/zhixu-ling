#!/usr/bin/env node
/**
 * Sync the app version across every place that hard-codes it.
 *
 * Usage:
 *   node scripts/set-version.mjs <version>   # write
 *   node scripts/set-version.mjs --check     # verify only (exit 1 when out of sync)
 *
 * Touched files:
 *   package.json, package-lock.json (root + packages[""]),
 *   desktop/src-tauri/Cargo.toml, desktop/src-tauri/Cargo.lock,
 *   desktop/src-tauri/tauri.conf.json
 *
 * Not touched on purpose:
 *   - src/server.ts / src/acp-client.ts read the version via resolveAppVersion() from package.json
 *   - installer/zhixu-ling.nsi keeps a default that build-installer.mjs overrides with /DAPP_VERSION
 *   - updates.json carries releaseNotes/releasePage, so it is edited at release time
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

const args = process.argv.slice(2)
const checkOnly = args.includes('--check')
const target = args.find(a => !a.startsWith('--')) ?? ''
if (!checkOnly && !SEMVER.test(target)) {
  console.error('usage: node scripts/set-version.mjs <x.y.z[-prerelease]> | --check')
  process.exit(2)
}

function read(rel) {
  return readFileSync(join(root, rel), 'utf8')
}
function write(rel, content) {
  writeFileSync(join(root, rel), content, 'utf8')
}

/** Replace exactly `expected` occurrences of a version-shaped token, or fail loudly. */
function replaceOnce(rel, content, pattern, label) {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  const matches = [...content.matchAll(new RegExp(pattern.source, flags))]
  if (matches.length !== 1) {
    console.error(`[version] ${rel}: 期望恰好 1 处 ${label}，实际 ${matches.length} 处；请人工检查。`)
    process.exit(2)
  }
  return content.replace(pattern, match => match.replace(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/, target))
}

function current(rel) {
  const content = read(rel)
  if (rel === 'package.json') return JSON.parse(content).version
  if (rel === 'package-lock.json') {
    const lock = JSON.parse(content)
    return { root: lock.version, pkg: lock.packages?.['']?.version }
  }
  if (rel === 'desktop/src-tauri/tauri.conf.json') return JSON.parse(content).version
  if (rel === 'desktop/src-tauri/Cargo.toml') {
    return content.match(/^\[package\][\s\S]*?^version = "([^"]+)"/m)?.[1]
  }
  if (rel === 'desktop/src-tauri/Cargo.lock') {
    return content.match(/name = "zhixu-ling"\r?\nversion = "([^"]+)"/)?.[1]
  }
  return undefined
}

const FILES = [
  'package.json',
  'package-lock.json',
  'desktop/src-tauri/Cargo.toml',
  'desktop/src-tauri/Cargo.lock',
  'desktop/src-tauri/tauri.conf.json',
]

if (checkOnly) {
  const versions = FILES.map(rel => ({ rel, value: current(rel) }))
  const flat = versions.flatMap(({ rel, value }) =>
    typeof value === 'object' && value !== null
      ? [`${rel}#root=${value.root}`, `${rel}#packages[""]=${value.pkg}`]
      : [`${rel}=${value}`],
  )
  const distinct = [...new Set(flat.map(entry => entry.split('=')[1]))]
  console.log(`[version] ${flat.join('  ')}`)
  if (distinct.length !== 1 || distinct[0] === undefined) {
    console.error('[version] 版本号不一致：' + distinct.join(' / '))
    process.exit(1)
  }
  console.log(`[version] ok: ${distinct[0]}`)
  process.exit(0)
}

// ---- 写入 ----
let pkg = read('package.json')
pkg = replaceOnce('package.json', pkg, /"version": "\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?"/, 'version')
write('package.json', pkg)

let lock = read('package-lock.json')
lock = replaceOnce('package-lock.json', lock, /^  "version": "\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?",$/m, 'root version')
lock = replaceOnce(
  'package-lock.json',
  lock,
  /("packages": \{\r?\n    "": \{\r?\n[^}]*?"version": ")\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(")/,
  'packages[""].version',
)
write('package-lock.json', lock)

let cargoToml = read('desktop/src-tauri/Cargo.toml')
cargoToml = replaceOnce(
  'desktop/src-tauri/Cargo.toml',
  cargoToml,
  /^(\[package\][\s\S]*?^version = ")\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(")/m,
  '[package] version',
)
write('desktop/src-tauri/Cargo.toml', cargoToml)

let cargoLock = read('desktop/src-tauri/Cargo.lock')
cargoLock = replaceOnce(
  'desktop/src-tauri/Cargo.lock',
  cargoLock,
  /(name = "zhixu-ling"\r?\nversion = ")\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(")/,
  'zhixu-ling version',
)
write('desktop/src-tauri/Cargo.lock', cargoLock)

let tauri = read('desktop/src-tauri/tauri.conf.json')
tauri = replaceOnce('desktop/src-tauri/tauri.conf.json', tauri, /"version": "\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?"/, 'version')
write('desktop/src-tauri/tauri.conf.json', tauri)

// ---- 回读校验 ----
const after = FILES.map(rel => ({ rel, value: current(rel) }))
for (const { rel, value } of after) {
  const values = typeof value === 'object' && value !== null ? [value.root, value.pkg] : [value]
  for (const v of values) {
    if (v !== target) {
      console.error(`[version] 回读失败：${rel} 仍是 ${v}（期望 ${target}）`)
      process.exit(1)
    }
  }
}
console.log(`[version] ok: ${FILES.length} 个文件已同步到 ${target}`)
console.log('[version] 提醒：updates.json 与 CHANGELOG.md 的新版本段落由 node scripts/release.mjs --version <版本> 生成。')
