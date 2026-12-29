// 智觉作业状态 —— 长渲染任务的可轮询状态文件（CLI status 与未来 MCP zhijue_job 共用）。
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

export class JobStore {
  constructor(workDir, slug) {
    mkdirSync(workDir, { recursive: true })
    this.path = join(workDir, 'job.json')
    this.state = {
      id: process.env.ZHIJUE_JOB_ID ?? `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      slug,
      status: 'running',
      phase: 'queued',
      percent: 0,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      artifacts: {},
    }
    this.flush()
  }

  update(patch) {
    Object.assign(this.state, patch, { updatedAt: new Date().toISOString() })
    this.flush()
  }

  complete(result) {
    this.update({ status: 'done', phase: 'done', percent: 100, finishedAt: new Date().toISOString(), result: result ?? null })
  }

  fail(error) {
    this.update({
      status: 'error',
      phase: 'error',
      finishedAt: new Date().toISOString(),
      error: error instanceof Error ? `${error.message}\n${error.stack ?? ''}`.slice(0, 2000) : String(error),
    })
  }

  flush() {
    writeFileSync(this.path, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8')
  }

  static read(file) {
    if (!existsSync(file)) throw new Error(`找不到作业状态文件：${file}`)
    return JSON.parse(readFileSync(file, 'utf8'))
  }
}
