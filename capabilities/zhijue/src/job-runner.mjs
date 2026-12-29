// 智觉后台作业启动器 —— CLI --bg 与 MCP zhijue_render 共用。
// detached 子进程跑 `zhijue _run <project.json>`，父进程立即返回；
// 作业状态由子进程写入 <projectDir>/out/job.json（JobStore）。
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const BIN_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'zhijue.mjs')

export function jobFileFor(projectPath) {
  return path.join(path.dirname(path.resolve(projectPath)), 'out', 'job.json')
}

export function startBackgroundJob(projectPath, { jobId } = {}) {
  const id = jobId ?? `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const child = spawn(process.execPath, [BIN_PATH, '_run', path.resolve(projectPath)], {
    detached: true,
    stdio: 'ignore', // 关键：不得继承调用方（尤其 MCP stdio server）的 stdout 污染 JSON-RPC
    env: { ...process.env, ZHIJUE_JOB_ID: id },
  })
  child.unref()
  return { jobId: id, jobFile: jobFileFor(projectPath), pid: child.pid ?? null }
}
