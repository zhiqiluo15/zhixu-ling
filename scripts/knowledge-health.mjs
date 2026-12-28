#!/usr/bin/env node
// 知识体检（运维脚本）：确定性扫描 vault 中可能过时的笔记。
// - `对话沉淀/` 是历史快照：命中过期信号时只插入幂等提示横幅，不改写正文；
// - 其余活卡片（项目/偏好/坑/索引等）：把命中行与当前 docs 事实交给本机 Ollama 模型起草定点 find/replace，
//   默认干跑打印建议，确认后加 `--apply` 写回（写前备份到 vault/.knowledge-health-backups/）。
// 用法：node scripts/knowledge-health.mjs [--user-root <dir>] [--vault <dir>] [--app-root <dir>]
//       [--ollama http://127.0.0.1:11434] [--model qwen3.5:4b] [--date YYYY-MM-DD] [--apply] [--no-model] [--json]

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_APP_ROOT = resolve(SCRIPT_DIR, '..')
const DISTILL_DIR = '对话沉淀'
const ANNOTATION_MARK = '历史快照提示'

/** 已退役/高风险表述的确定性规则（只报候选，不自动断定语义）。 */
const STALE_RULES = [
  {
    id: 'retired-dsh-log',
    reason: '引用 D29（2026-12-23）已退役的 DSH 日志/遥测模块或事件',
    re: /dsh-session-log|dsh-session-permission|\btelemetry\.ts\b|session\.v4\.jsonl\.zstd|\btelemetry_unavailable\b|\bpermission_sync_failed\b/,
  },
  {
    id: 'dsh-upstream-current',
    reason: '把 DSH 描述为当前上游进程/现行实现',
    re: /dsh-tools[\\/]|@deepseek-ai\/dsh@|dsh\s+--profile\s+acp|每会话[^\n]{0,16}DSH|上游\s*DSH\s*子进程/i,
  },
  {
    id: 'upstream-log-current',
    reason: '仍称智灵读取上游日志或用上游日志做 telemetry/权限同步',
    re: /上游日志[^\n]{0,24}(telemetry|权限同步)|智灵只读不写|只读上游会话日志/,
  },
]

const SOURCE_PATH_RE = /`((?:src|scripts|web|desktop|docs)\/[A-Za-z0-9_.\-\/]+\.(?:ts|mjs|js|json|md|ps1|html|nsi))`/g
const FACT_KEYWORDS = /D29|不再读|不读写|不再解析|session_event|permission\.sync|冻结|dropToolGuidance|prompt-contract|只接智序|已退役|智灵不|上游会话日志/

export function parseArgs(argv) {
  const args = {
    userRoot: process.env.ZHIXU_LING_ROOT || defaultUserRoot(),
    vault: '',
    appRoot: process.env.ZHIXU_LING_APP_ROOT || DEFAULT_APP_ROOT,
    ollama: '',
    model: '',
    date: beijingDay(),
    apply: false,
    noModel: false,
    json: false,
  }
  for (let i = 2; i < argv.length; i++) {
    const raw = argv[i]
    const [key, inline] = raw.includes('=') ? raw.split(/=(.*)/s) : [raw, undefined]
    const next = () => (inline !== undefined ? inline : argv[++i] ?? '')
    switch (key) {
      case '--user-root':
        args.userRoot = next()
        break
      case '--vault':
        args.vault = next()
        break
      case '--app-root':
        args.appRoot = next()
        break
      case '--ollama':
        args.ollama = next()
        break
      case '--model':
        args.model = next()
        break
      case '--date':
        args.date = next()
        break
      case '--apply':
        args.apply = true
        break
      case '--no-model':
        args.noModel = true
        break
      case '--json':
        args.json = true
        break
      case '--help':
      case '-h':
        console.log(
          '用法：node scripts/knowledge-health.mjs [--user-root <dir>] [--vault <dir>] [--app-root <dir>] ' +
            '[--ollama <url>] [--model <tag>] [--date YYYY-MM-DD] [--apply] [--no-model] [--json]',
        )
        process.exit(0)
      default:
        throw new Error(`未知参数：${raw}`)
    }
  }
  return args
}

function defaultUserRoot() {
  if (process.env.ZHIXU_LING_ROOT) return process.env.ZHIXU_LING_ROOT
  if (process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, 'zhixu-ling')
  return join(process.env.HOME || process.env.USERPROFILE || '.', '.zhixu-ling')
}

function beijingDay(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(now)
}

function readConfig(userRoot) {
  const path = join(userRoot, 'config.json')
  if (!existsSync(path)) return {}
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function resolveOptions(args) {
  const config = readConfig(args.userRoot)
  const knowledgeVaultDir = typeof config.knowledgeVaultDir === 'string' ? config.knowledgeVaultDir.trim() : ''
  const vaultRoot = resolve(
    args.vault ||
      (knowledgeVaultDir ? (knowledgeVaultDir.match(/^(?:[A-Za-z]:)?[\\/]/) ? knowledgeVaultDir : resolve(args.userRoot, knowledgeVaultDir)) : join(args.userRoot, 'vault')),
  )
  const embeddings = config.knowledgeEmbeddings && typeof config.knowledgeEmbeddings === 'object' ? config.knowledgeEmbeddings : {}
  const baseUrl =
    args.ollama ||
    (typeof embeddings.baseUrl === 'string' && embeddings.baseUrl.trim() ? embeddings.baseUrl.trim() : 'http://127.0.0.1:11434')
  const model =
    args.model ||
    (typeof config.knowledgeLocalModel === 'string' && config.knowledgeLocalModel.trim() ? config.knowledgeLocalModel.trim() : 'qwen3.5:4b')
  return {
    ...args,
    vaultRoot,
    appRoot: resolve(args.appRoot),
    ollamaBaseUrl: baseUrl.replace(/\/+$/, ''),
    model,
  }
}

function walkNotes(root) {
  const out = []
  if (!existsSync(root) || !statSync(root).isDirectory()) return out
  const visit = dirAbs => {
    for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const abs = join(dirAbs, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) visit(abs)
      else if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) out.push(abs)
    }
  }
  visit(root)
  return out.sort()
}

function isHistoricalNote(relPath, content) {
  if (relPath === DISTILL_DIR || relPath.startsWith(`${DISTILL_DIR}/`)) return true
  return /^---\r?\n[\s\S]*?zhixu-kind:\s*["']?conversation-distill/m.test(content)
}

/** 日期型审计/快照卡只代表某次核查，不按“当前活事实”交给模型改写。 */
function isSnapshotNote(content) {
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? ''
  return /^(?:zhixu-kind|card-kind|type):\s*["']?(?:audit-snapshot|snapshot|audit-report)["']?\s*$/m.test(frontmatter)
}

function parseEvidenceContract(content) {
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? ''
  const verified = frontmatter.match(/^verified:\s*["']?(\d{4}-\d{2}-\d{2})/m)?.[1]
  const ttlRaw = frontmatter.match(/^ttl(?:[-_]?days)?\s*:\s*["']?(\d+)["']?\s*$/im)?.[1]
  const ttlDays = ttlRaw === undefined ? null : Number(ttlRaw)
  const hasEvidenceField = /(?:^|\n)evidence:\s*(?:\S|\n\s+-\s+\S)/.test(frontmatter)
  const evidenceEmpty = /(?:^|\n)evidence:\s*(?:\r?\n|$)/.test(frontmatter)
  return { verified, ttlDays: Number.isFinite(ttlDays) ? ttlDays : null, hasEvidenceField, evidenceEmpty }
}

const STRONG_CLAIM_RE = /(?:覆盖率|覆盖度)[^\n]{0,16}\d{1,3}\s*%|\d{1,3}\s*%\s*(?:的)?(?:覆盖率|一手|通读|实测)|逐行(?:读完|通读)|全部(?:实测|通读|读完|核验)|所有表述[^\n]{0,12}查证过/i

function stripFrontmatter(content) {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '')
}

export function scanNoteContent(content, { relPath, appRoot, pathExists = existsSync, today = beijingDay() }) {
  const hits = []
  const evidenceIssues = []
  const snapshot = isSnapshotNote(content)
  const historical = snapshot || isHistoricalNote(relPath, content)
  const lines = content.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    for (const rule of STALE_RULES) {
      if (rule.re.test(line)) {
        hits.push({ rule: rule.id, reason: rule.reason, line: i + 1, excerpt: clip(line.trim(), 180) })
      }
    }
    SOURCE_PATH_RE.lastIndex = 0
    for (const match of line.matchAll(SOURCE_PATH_RE)) {
      const rel = match[1]
      if (!pathExists(resolve(appRoot, rel))) {
        hits.push({ rule: 'missing-path', reason: `引用当前安装树不存在的路径 ${rel}`, line: i + 1, excerpt: clip(line.trim(), 180) })
      }
    }
  }
  if (!historical) {
    const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? ''
    const verified = frontmatter.match(/^verified:\s*["']?(\d{4}-\d{2}-\d{2})/m)?.[1]
    if (!verified) {
      hits.push({
        rule: 'card-verified-missing',
        reason: '卡片 frontmatter 缺少 verified 核对日期（数据层可信信号）',
        line: 1,
        excerpt: clip(relPath, 180),
      })
    } else {
      const ageDays = Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${verified}T00:00:00Z`)) / 86_400_000)
      if (Number.isFinite(ageDays) && ageDays > 180) {
        hits.push({
          rule: 'card-verified-stale',
          reason: `卡片 verified=${verified} 已超过 180 天，请复核后更新`,
          line: 1,
          excerpt: clip(relPath, 180),
        })
      }
    }
  }

  const evidenceContract = parseEvidenceContract(content)
  if (evidenceContract.ttlDays !== null) {
    if (!evidenceContract.verified) {
      evidenceIssues.push({
        rule: 'evidence-verified-missing',
        reason: `卡片声明 ttlDays=${evidenceContract.ttlDays}，但缺少 verified 日期，无法判断证据是否过期`,
        line: 1,
        excerpt: clip(relPath, 180),
      })
    } else {
      const ageDays = Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${evidenceContract.verified}T00:00:00Z`)) / 86_400_000)
      if (Number.isFinite(ageDays) && ageDays > evidenceContract.ttlDays) {
        evidenceIssues.push({
          rule: 'evidence-ttl-expired',
          reason: `证据核对日期 ${evidenceContract.verified} 已超过 ttlDays=${evidenceContract.ttlDays}（当前 ${ageDays} 天）`,
          line: 1,
          excerpt: clip(relPath, 180),
        })
      }
    }
  }
  if (evidenceContract.evidenceEmpty) {
    evidenceIssues.push({
      rule: 'evidence-empty',
      reason: 'frontmatter 的 evidence 字段为空；应写命令、文件#行、事件 seq 或哈希等可复核证据',
      line: 1,
      excerpt: clip(relPath, 180),
    })
  }

  const body = stripFrontmatter(content)
  if (!evidenceContract.hasEvidenceField) {
    for (let i = 0; i < lines.length; i++) {
      if (STRONG_CLAIM_RE.test(lines[i])) {
        evidenceIssues.push({
          rule: 'claim-evidence-missing',
          reason: '强结论/覆盖率/通读类表述缺少 frontmatter evidence 证据三元组；应降级为自述或补命令、文件行号、事件 seq/哈希',
          line: i + 1,
          excerpt: clip(lines[i].trim(), 180),
        })
        break
      }
    }
  }

  return {
    relPath,
    historical,
    snapshot,
    annotated: body.includes(ANNOTATION_MARK),
    hits: hits.filter(hit => !hit.excerpt.includes(ANNOTATION_MARK)),
    evidenceIssues: evidenceIssues.filter(issue => !issue.excerpt.includes(ANNOTATION_MARK)),
  }
}

/** 找跨卡片逐字重复的长主张，防止同一份审计结论在多卡复制后各自过期。 */
export function findDuplicateClaims(entries, { minLength = 28, maxIssues = 30 } = {}) {
  const occurrences = new Map()
  for (const entry of entries) {
    if (entry.historical || entry.snapshot || entry.scan?.historical || entry.scan?.snapshot) continue
    const body = stripFrontmatter(entry.content ?? '')
    const lines = body.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i].trim()
      if (!raw || raw.startsWith('#') || raw.startsWith('|') || /^[-*_]{3,}$/.test(raw)) continue
      const key = raw
        .normalize('NFKC')
        .toLowerCase()
        .replace(/^[\s>*+\-]+/, '')
        .replace(/[`*_~[\]()（）「」“”"'，。；：、,.!?！？]/g, '')
        .replace(/\s+/g, '')
      if (key.length < minLength) continue
      if (!occurrences.has(key)) occurrences.set(key, [])
      occurrences.get(key).push({ path: entry.relPath, line: i + 1, excerpt: clip(raw, 180) })
    }
  }
  const issues = []
  for (const locations of occurrences.values()) {
    const paths = [...new Set(locations.map(item => item.path))]
    if (paths.length < 2) continue
    issues.push({
      rule: 'duplicate-claim',
      reason: `同一长主张在 ${paths.length} 张活卡片重复；应指定单一事实卡，其余卡片只保留链接`,
      excerpt: locations[0].excerpt,
      locations: locations.slice(0, 8),
    })
    if (issues.length >= maxIssues) break
  }
  return issues
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

export function collectFacts(appRoot) {
  const sources = ['docs/DECISIONS.md', 'docs/已知限制.md', 'docs/MAP.md']
  const picked = []
  const seen = new Set()
  for (const rel of sources) {
    const abs = join(appRoot, rel)
    if (!existsSync(abs)) continue
    const lines = readFileSync(abs, 'utf8').split(/\r?\n/)
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#') || trimmed.length < 12) continue
      if (!FACT_KEYWORDS.test(trimmed)) continue
      if (seen.has(trimmed)) continue
      seen.add(trimmed)
      picked.push(`[${rel}] ${trimmed}`)
      if (picked.join('\n').length > 4200) return picked.join('\n').slice(0, 4200)
    }
  }
  return picked.join('\n').slice(0, 4200)
}

function parseModelJson(text) {
  if (typeof text !== 'string' || !text.trim()) return null
  const unfenced = text.replace(/```(?:json)?/gi, '')
  const start = unfenced.indexOf('{')
  const end = unfenced.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(unfenced.slice(start, end + 1))
  } catch {
    return null
  }
}

export async function draftEdits({ ollamaBaseUrl, model, noteRel, content, hits, facts, fetchImpl = fetch }) {
  const url = `${ollamaBaseUrl.replace(/\/v1$/i, '')}/v1/chat/completions`
  const system =
    '你是知识库体检助手。只根据给出的【当前文档事实】修订笔记中已过时的表述，保持其余原文逐字不变。' +
    '只输出 JSON：{"summary":"一句话","edits":[{"find":"原文中逐字存在的旧片段","replace":"替换后的文本","why":"依据"}]}。' +
    '找不到确切依据就返回空 edits；不要编造、不要整篇重写、不要改动历史快照类笔记。'
  const user = [
    `【笔记路径】${noteRel}`,
    '【过期命中】',
    ...hits.map(hit => `- 第${hit.line}行 [${hit.rule}] ${hit.reason}：${hit.excerpt}`),
    '【当前文档事实】',
    facts || '（无额外事实，仅做保守改写或返回空）',
    '【笔记原文】',
    content.slice(0, 12000),
  ].join('\n')
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ollama-local' },
    body: JSON.stringify({
      model,
      temperature: 0,
      think: false,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
    signal: AbortSignal.timeout(180000),
  })
  if (!response.ok) throw new Error(`本机模型返回 HTTP ${response.status}`)
  const json = await response.json()
  const parsed = parseModelJson(json?.choices?.[0]?.message?.content ?? '')
  if (!parsed || !Array.isArray(parsed.edits)) return { summary: '', edits: [], rawInvalid: true }
  const edits = []
  for (const edit of parsed.edits.slice(0, 8)) {
    if (typeof edit?.find !== 'string' || edit.find.length === 0 || typeof edit?.replace !== 'string') continue
    if (!content.includes(edit.find)) continue
    edits.push({ find: edit.find, replace: edit.replace, why: typeof edit.why === 'string' ? edit.why : '' })
  }
  return { summary: typeof parsed.summary === 'string' ? parsed.summary : '', edits }
}

export function annotateContent(content, date) {
  const banner = `> **${ANNOTATION_MARK}（${date}）**：本笔记为当时会话的快照，其中涉及的实现、日志格式或版本描述可能已过时；当前事实以应用 docs 与源码为准。`
  const fm = content.match(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/)
  if (fm) {
    const head = fm[0].endsWith('\n') ? fm[0] : `${fm[0]}\n`
    return `${head}\n${banner}\n${content.slice(fm[0].length)}`
  }
  return `${banner}\n\n${content}`
}

function backupFile(vaultRoot, relPath, absPath, stamp) {
  const dest = join(vaultRoot, '.knowledge-health-backups', stamp, relPath.split('/').join(sep))
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(absPath, dest)
}

function applyEdits(content, edits) {
  let updated = content
  const applied = []
  for (const edit of edits) {
    if (!updated.includes(edit.find)) continue
    updated = updated.replace(edit.find, edit.replace)
    applied.push(edit)
  }
  return { updated, applied }
}

async function main() {
  const rawArgs = parseArgs(process.argv)
  const options = resolveOptions(rawArgs)
  if (!existsSync(options.vaultRoot) || !statSync(options.vaultRoot).isDirectory()) {
    throw new Error(`vault 不存在或不是目录：${options.vaultRoot}`)
  }
  const notes = walkNotes(options.vaultRoot)
  const historical = []
  const living = []
  const allEntries = []
  for (const abs of notes) {
    const relPath = relative(options.vaultRoot, abs).split(sep).join('/')
    const content = readFileSync(abs, 'utf8')
    const scan = scanNoteContent(content, { relPath, appRoot: options.appRoot, today: options.date })
    const entry = { abs, relPath, content, ...scan }
    allEntries.push(entry)
    if (scan.hits.length === 0) continue
    if (scan.historical) historical.push(entry)
    else living.push(entry)
  }
  const evidence = allEntries
    .filter(entry => entry.evidenceIssues.length > 0)
    .map(entry => ({
      path: entry.relPath,
      issues: entry.evidenceIssues.map(issue => ({ rule: issue.rule, line: issue.line, excerpt: issue.excerpt })),
    }))
  const crossFile = findDuplicateClaims(allEntries)
  const facts = living.length > 0 && !options.noModel ? collectFacts(options.appRoot) : ''
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const report = {
    vault: options.vaultRoot,
    date: options.date,
    mode: options.apply ? 'apply' : 'dry-run',
    model: options.noModel ? null : options.model,
    living: [],
    historical: [],
    evidence: [],
    crossFile: [],
    warnings: [],
    applied: [],
  }

  for (const entry of historical) {
    const item = {
      path: entry.relPath,
      hits: entry.hits.map(hit => ({ rule: hit.rule, line: hit.line, excerpt: hit.excerpt })),
      annotated: entry.annotated,
      action: entry.annotated ? 'already-annotated' : 'annotate',
    }
    if (options.apply && !entry.annotated) {
      backupFile(options.vaultRoot, entry.relPath, entry.abs, stamp)
      writeFileSync(entry.abs, annotateContent(entry.content, options.date), 'utf8')
      item.action = 'annotated'
      report.applied.push(entry.relPath)
    }
    report.historical.push(item)
  }

  for (const entry of living) {
    const item = {
      path: entry.relPath,
      hits: entry.hits.map(hit => ({ rule: hit.rule, line: hit.line, excerpt: hit.excerpt })),
      summary: '',
      edits: [],
      action: 'needs-review',
    }
    if (options.noModel) {
      item.action = 'model-skipped'
      report.living.push(item)
      continue
    }
    try {
      const draft = await draftEdits({
        ollamaBaseUrl: options.ollamaBaseUrl,
        model: options.model,
        noteRel: entry.relPath,
        content: entry.content,
        hits: entry.hits,
        facts,
      })
      item.summary = draft.summary
      item.edits = draft.edits
      if (draft.edits.length === 0) {
        item.action = 'no-confident-edit'
      } else if (options.apply) {
        const { updated, applied } = applyEdits(entry.content, draft.edits)
        if (updated !== entry.content) {
          backupFile(options.vaultRoot, entry.relPath, entry.abs, stamp)
          writeFileSync(entry.abs, updated, 'utf8')
          item.action = 'updated'
          item.edits = applied
          report.applied.push(entry.relPath)
        } else {
          item.action = 'no-confident-edit'
        }
      }
    } catch (error) {
      item.action = 'model-unavailable'
      report.warnings.push(`${entry.relPath}: ${error instanceof Error ? error.message : String(error)}`)
    }
    report.living.push(item)
  }

  report.evidence = evidence
  report.crossFile = crossFile

  if (options.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }
  console.log(`[知识体检] vault=${report.vault} 模式=${report.mode} 模型=${report.model ?? '未启用'}`)
  if (report.historical.length === 0 && report.living.length === 0) {
    console.log('未发现过期候选。')
  }
  if (report.historical.length > 0) {
    console.log(`历史快照候选（只标注，不改写正文）：${report.historical.length}`)
    for (const item of report.historical) {
      console.log(`  - ${item.path} [${item.action}] ${item.hits.map(hit => hit.rule).join(',')}`)
    }
  }
  if (report.living.length > 0) {
    console.log(`活卡片候选（本机模型起草）：${report.living.length}`)
    for (const item of report.living) {
      console.log(`  - ${item.path} [${item.action}] ${item.hits.map(hit => hit.rule).join(',')}`)
      if (item.summary) console.log(`    摘要：${item.summary}`)
      for (const edit of item.edits) {
        console.log(`    · 原文：${clip(edit.find.replace(/\s+/g, ' '), 120)}`)
        console.log(`      改为：${clip(edit.replace.replace(/\s+/g, ' '), 120)}${edit.why ? `（${edit.why}）` : ''}`)
      }
    }
  }
  if (report.evidence.length > 0) {
    console.log(`证据契约候选（不自动改写）：${report.evidence.length} 张卡`)
    for (const item of report.evidence) {
      console.log(`  - ${item.path} ${item.issues.map(issue => issue.rule).join(',')}`)
    }
  }
  if (report.crossFile.length > 0) {
    console.log(`跨卡重复主张（应合并/单源链接）：${report.crossFile.length} 组`)
    for (const item of report.crossFile) {
      console.log(`  - ${item.rule}: ${item.locations.map(location => location.path).join(' ↔ ')}`)
    }
  }
  for (const warning of report.warnings) console.warn(`[warn] ${warning}`)
  if (!options.apply && report.applied.length === 0 && (report.historical.length > 0 || report.living.length > 0)) {
    console.log('干跑结束，未写入任何文件；确认候选后加 --apply 写回（会先备份到 vault/.knowledge-health-backups/）。')
  } else if (options.apply) {
    console.log(`已写回 ${report.applied.length} 个文件（备份在 vault/.knowledge-health-backups/）。`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`[知识体检] 失败：${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
