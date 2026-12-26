#!/usr/bin/env node
/**
 * Prepare (and optionally publish) a release.
 *
 * Usage:
 *   node scripts/release.mjs --version <x.y.z> [--setup <setup.exe>] [--dry-run] [--no-commit] [--publish]
 *
 * Always (local, reversible):
 *   1. verify version consistency (scripts/set-version.mjs --check) and a clean work tree
 *   2. prepend a CHANGELOG.md section generated from commits since the previous tag
 *   3. update updates.json (version / releasePage / releaseNotes)
 *   4. commit as `chore(release): v<version>` and create an annotated tag `v<version>`
 *
 * Only with --publish (outbound, irreversible — needs an explicit instruction):
 *   5. push main + tag, create the GitHub Release and upload assets via gh
 *
 * --dry-run prints everything and writes nothing.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/
const REPO = 'zhiqiluo15/zhixu-ling'

function arg(name, fallback = '') {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
function fail(message) {
  console.error(`[release] ${message}`)
  process.exit(2)
}
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', ...options })
  return { ok: result.status === 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '', status: result.status }
}
function git(args) {
  return run('git', args)
}

const version = arg('--version')
const dryRun = process.argv.includes('--dry-run')
const noCommit = process.argv.includes('--no-commit')
const publish = process.argv.includes('--publish')
const setup = arg('--setup')

if (!SEMVER.test(version)) {
  fail('usage: node scripts/release.mjs --version <x.y.z> [--setup <setup.exe>] [--dry-run] [--no-commit] [--publish]')
}
if (publish && dryRun) fail('--publish 与 --dry-run 不能同时用。')

// ---- 1. 前置校验 ----
const versionCheck = run(process.execPath, [join(root, 'scripts', 'set-version.mjs'), '--check'])
if (!versionCheck.ok && !dryRun) {
  fail(`版本号不一致，先运行 node scripts/set-version.mjs ${version}\n${versionCheck.stdout}${versionCheck.stderr}`)
}

const pkgVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
if (pkgVersion !== version) {
  if (!dryRun) fail(`package.json 版本是 ${pkgVersion}，与 --version ${version} 不符；先运行 node scripts/set-version.mjs ${version}`)
  console.log(`[release] 提示：package.json 仍是 ${pkgVersion}（dry-run 不阻塞；正式发版前先运行 node scripts/set-version.mjs ${version}）`)
}

const dirty = git(['status', '--porcelain']).stdout.trim()
if (dirty && !dryRun) fail(`工作树不干净，先提交或暂存：\n${dirty}`)

const tagName = `v${version}`
if (git(['rev-parse', '-q', '--verify', `refs/tags/${tagName}`]).ok) fail(`标签 ${tagName} 已存在。`)

// ---- 2. 生成 CHANGELOG 段落 ----
const prevTag = git(['describe', '--tags', '--abbrev=0']).stdout.trim() || ''
const range = prevTag ? `${prevTag}..HEAD` : 'HEAD'
const subjects = git(['log', range, '--pretty=format:%s']).stdout.split('\n').map(s => s.trim()).filter(Boolean)

const GROUPS = [
  ['feat', '新增'],
  ['fix', '修复'],
  ['refactor', '重构'],
  ['perf', '性能'],
  ['docs', '文档'],
  ['test', '测试'],
  ['build', '构建'],
  ['chore', '杂项'],
]
const buckets = new Map(GROUPS.map(([key, label]) => [key, []]))
const other = []
for (const subject of subjects) {
  const match = subject.match(/^([a-z]+)(?:\(([^)]+)\))?:\s*(.+)$/i)
  if (match && buckets.has(match[1].toLowerCase())) {
    const scope = match[2] ? `**${match[2]}**：${match[3]}` : match[3]
    buckets.get(match[1].toLowerCase()).push(scope)
  } else {
    other.push(subject)
  }
}

const today = new Date().toLocaleDateString('sv-SE') // YYYY-MM-DD（本地时区）
const lines = [`## ${tagName}（${today}）`, '']
for (const [key, label] of GROUPS) {
  const items = buckets.get(key)
  if (items.length === 0) continue
  lines.push(`### ${label}`)
  for (const item of items) lines.push(`- ${item}`)
  lines.push('')
}
if (other.length > 0) {
  lines.push('### 其他')
  for (const item of other) lines.push(`- ${item}`)
  lines.push('')
}
if (subjects.length === 0) lines.push('- 无提交', '')
const section = lines.join('\n')
const releaseNotes = lines.slice(2).join('\n').trim().slice(0, 4000)

// ---- 3. updates.json ----
const updatesPath = join(root, 'updates.json')
const updates = JSON.parse(readFileSync(updatesPath, 'utf8'))
updates.version = version
updates.releasePage = `https://github.com/${REPO}/releases/tag/${tagName}`
updates.releaseNotes = releaseNotes
const updatesText = `${JSON.stringify(updates, null, 2)}\n`

// ---- 4. 落盘 / 提交 / 打 tag ----
if (dryRun) {
  console.log(`[release] 上一标签 ${prevTag || '(无)'}，区间 ${range}，${subjects.length} 个提交`)
  console.log('[release] CHANGELOG.md 将插入：\n')
  console.log(section)
  console.log('[release] updates.json 将变为：\n')
  console.log(updatesText)
  console.log(`[release] 提交信息：chore(release): ${tagName}；随后创建附注标签 ${tagName}`)
  if (publish) console.log('[release] --publish：推送 main + 标签并创建 GitHub Release')
  console.log('[release] dry-run：未写入任何文件')
  process.exit(0)
}

const changelogPath = join(root, 'CHANGELOG.md')
const changelog = readFileSync(changelogPath, 'utf8')
const firstSection = changelog.search(/^## /m)
const next = firstSection >= 0 ? `${changelog.slice(0, firstSection)}${section}\n${changelog.slice(firstSection)}` : `${changelog.trimEnd()}\n\n${section}`
writeFileSync(changelogPath, next, 'utf8')
writeFileSync(updatesPath, updatesText, 'utf8')
console.log(`[release] 已更新 CHANGELOG.md 与 updates.json（${subjects.length} 个提交）`)

if (!noCommit) {
  git(['add', '--', 'CHANGELOG.md', 'updates.json'])
  const commit = git(['commit', '-m', `chore(release): ${tagName}`])
  if (!commit.ok) fail(`提交失败：${commit.stderr}`)
  console.log(`[release] 已提交 chore(release): ${tagName}`)
}
const tag = git(['tag', '-a', tagName, '-m', `zhixu-ling ${tagName}`])
if (!tag.ok) fail(`打标签失败：${tag.stderr}`)
console.log(`[release] 已创建本地标签 ${tagName}`)

// ---- 5. 对外发布 ----
if (!publish) {
  console.log('[release] 未加 --publish：未推送、未创建 GitHub Release（对外操作需明确指令）。')
  console.log(`[release] 之后可执行：git push origin main ${tagName} && gh release create ${tagName} --notes-file <notes> <assets>`)
  process.exit(0)
}

const push = git(['push', 'origin', 'main', tagName])
if (!push.ok) fail(`推送失败：${push.stderr}`)
console.log('[release] 已推送 main 与标签')

const notesFile = join(root, '.release-notes.tmp.md')
writeFileSync(notesFile, `${section}\n`, 'utf8')
const assets = [setup].filter(Boolean).map(path => resolve(path))
for (const asset of assets) if (!existsSync(asset)) fail(`资产不存在：${asset}`)
const create = run('gh', ['release', 'create', tagName, '--title', `zhixu-ling ${tagName}`, '--notes-file', notesFile, ...assets])
if (!create.ok) fail(`创建 Release 失败：${create.stderr}`)
console.log(`[release] 已创建 GitHub Release：${create.stdout.trim()}`)
