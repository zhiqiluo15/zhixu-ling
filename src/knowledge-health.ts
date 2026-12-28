import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { ROOT } from './config.ts'

/** Options forwarded to `scripts/knowledge-health.mjs` (single source of scan/edit logic). */
export interface KnowledgeHealthOptions {
  vaultDir: string
  userRoot?: string
  appRoot?: string
  ollamaBaseUrl?: string
  model?: string
  apply?: boolean
  noModel?: boolean
}

export interface KnowledgeHealthHit {
  rule: string
  line?: number
  excerpt: string
}

export interface KnowledgeHealthEdit {
  find: string
  replace: string
  why?: string
}

export interface KnowledgeHealthItem {
  path: string
  hits: KnowledgeHealthHit[]
  action: string
  annotated?: boolean
  summary?: string
  edits?: KnowledgeHealthEdit[]
}

export interface KnowledgeHealthEvidenceIssue {
  rule: string
  line?: number
  excerpt: string
}

export interface KnowledgeHealthEvidenceItem {
  path: string
  issues: KnowledgeHealthEvidenceIssue[]
}

export interface KnowledgeHealthCrossFileIssue {
  rule: string
  reason: string
  excerpt: string
  locations: Array<{ path: string; line: number; excerpt: string }>
}

export interface KnowledgeHealthReport {
  vault: string
  date: string
  mode: 'dry-run' | 'apply'
  model: string | null
  living: KnowledgeHealthItem[]
  historical: KnowledgeHealthItem[]
  evidence?: KnowledgeHealthEvidenceItem[]
  crossFile?: KnowledgeHealthCrossFileIssue[]
  warnings: string[]
  applied: string[]
}

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024
const RUN_TIMEOUT_MS = 10 * 60_000

/**
 * Run the knowledge-health scan/apply as an isolated child process so the gateway
 * shares the exact same rules and backup behavior as the maintenance CLI.
 */
export function runKnowledgeHealth(options: KnowledgeHealthOptions): Promise<KnowledgeHealthReport> {
  const appRoot = options.appRoot ?? ROOT
  const script = join(ROOT, 'scripts', 'knowledge-health.mjs')
  const args = [script, '--vault', options.vaultDir, '--app-root', appRoot, '--json']
  if (options.userRoot) args.push('--user-root', options.userRoot)
  if (options.ollamaBaseUrl) args.push('--ollama', options.ollamaBaseUrl)
  if (options.model) args.push('--model', options.model)
  if (options.noModel) args.push('--no-model')
  if (options.apply) args.push('--apply')
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: appRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ZHIXU_LING_APP_ROOT: appRoot },
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(() => reject(new Error(`知识体检超时（超过 ${Math.round(RUN_TIMEOUT_MS / 60000)} 分钟）`)))
    }, RUN_TIMEOUT_MS)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      if (stdout.length > MAX_OUTPUT_BYTES) {
        child.kill()
        finish(() => reject(new Error('知识体检报告过大')))
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', error => finish(() => reject(error)))
    child.on('close', code => {
      if (code !== 0) {
        finish(() => reject(new Error(stderr.trim() || `知识体检进程退出码 ${code}`)))
        return
      }
      try {
        const parsed = JSON.parse(stdout) as KnowledgeHealthReport
        finish(() => resolvePromise(parsed))
      } catch (error) {
        finish(() => reject(new Error(`知识体检报告解析失败：${error instanceof Error ? error.message : String(error)}`)))
      }
    })
  })
}
