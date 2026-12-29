#!/usr/bin/env node
// 智觉 zhijue CLI — 契约化出片工作台
//   validate <project.json>  校验 Project v1 契约（错误/警告）
//   plan <project.json>      不调 TTS 的时长预估 + 工艺 lint
//   html <project.json>      只合成配音/字幕并生成动画 HTML（快速抽帧预览）
//   render <project.json>    端到端出片（默认前台；--bg 后台 job）
//   status <project.json|job.json>  查看作业状态
//   check <video.mp4> [sheet.png]    仅对成片跑 QC 并抽帧
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJson } from '../src/util.mjs'
import { validateProject } from '../src/project.mjs'
import { planProject, formatPlan } from '../src/plan.mjs'
import { runPipeline, prepareHtml } from '../src/pipeline.mjs'
import { runQcCheck } from '../src/render.mjs'
import { JobStore } from '../src/jobs.mjs'
import { startBackgroundJob } from '../src/job-runner.mjs'
import { parseCheckArgs } from '../src/cli-args.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const [command, ...argv] = process.argv.slice(2)
const flags = new Set(argv.filter((a) => a.startsWith('--')))
const positional = argv.filter((a) => !a.startsWith('--'))

const DEFAULT_PROJECT = path.join(ROOT, 'examples', 'zhijue-intro', 'script.json')
const resolveProject = (p) => path.resolve(p ?? DEFAULT_PROJECT)

function usage() {
  console.log(`智觉 zhijue — 智序视觉创作层（Project v1 契约工作台）

用法:
  zhijue validate [project.json]                 校验契约，输出错误与警告
  zhijue plan     [project.json]                 预估各场景时长 + 排版/节奏 lint
  zhijue html     [project.json]                 生成配音/字幕/动画 HTML（配合 snap 抽帧）
  zhijue render   [project.json] [--bg]          端到端出片；--bg 后台运行并用 status 轮询
  zhijue status    <project.json|job.json>       查看最近一次作业状态
  zhijue check     <video.mp4> [sheet.png] [--max-freeze <秒>]  成片 QC + 抽帧（讲解片用 --max-freeze 4）
  zhijue --help

默认项目：examples/zhijue-intro/script.json
产物落在 project.json 同级 out/ 目录（<slug>.mp4/.srt/-sheet.png/.html + job.json）。`)
}

async function cmdValidate(file) {
  const raw = await readJson(file)
  const { ok, errors, warnings, project } = validateProject(raw)
  console.log(`契约：${project?.schema ?? 'zhijue.project/v1'} · ${project?.scenes?.length ?? 0} 个场景 · ${file}`)
  for (const w of warnings) console.warn('  ⚠', w)
  if (!ok) {
    console.error('契约校验失败：')
    for (const e of errors) console.error('  ✖', e)
    process.exit(1)
  }
  console.log(`✔ 校验通过${warnings.length ? `（${warnings.length} 条警告）` : ''}`)
}

async function cmdPlan(file) {
  const raw = await readJson(file)
  const { ok, errors, project } = validateProject(raw)
  if (!ok) {
    for (const e of errors) console.error('✖', e)
    process.exit(1)
  }
  console.log(formatPlan(planProject(project)))
}

async function cmdHtml(file) {
  const r = await prepareHtml(file, { root: ROOT })
  console.log('HTML 预览：', r.htmlPath)
  console.log('字幕    ：', r.srtPath)
}

function cmdRender(file) {
  if (flags.has('--bg')) {
    const { jobId, jobFile } = startBackgroundJob(file)
    console.log(`已提交后台作业 ${jobId}`)
    console.log('状态文件：', jobFile)
    console.log(`轮询：node bin/zhijue.mjs status ${file}`)
    return
  }
  runPipeline(file, { root: ROOT })
    .then((m) => { if (!m.qc.ok) process.exitCode = 2 })
    .catch((err) => { console.error('\n[zhijue] 流水线失败：', err); process.exit(1) })
}

function cmdStatus(target) {
  let jobFile
  if (target.endsWith('job.json')) jobFile = path.resolve(target)
  else jobFile = path.join(path.dirname(path.resolve(target)), 'out', 'job.json')
  const state = JobStore.read(jobFile)
  console.log(`作业 ${state.id} · ${state.slug} · ${state.status} · ${state.phase} ${state.percent ?? 0}%`)
  console.log(`更新于 ${state.updatedAt}`)
  if (state.status === 'done' && state.result) {
    console.log('成片：', state.result.files?.final)
    console.log('QC  ：', state.result.qc?.ok ? 'PASS' : `FAIL（${state.result.qc?.error ?? ''}）`)
  }
  if (state.status === 'error') console.error('错误：\n', state.error)
}

async function cmdCheck({ video, sheet, maxFreeze }) {
  await runQcCheck({
    video: path.resolve(video),
    sheet: sheet ? path.resolve(sheet) : undefined,
    maxFreeze,
  })
}

if (!command || command === '--help' || command === '-h') {
  usage()
} else if (command === 'validate') {
  cmdValidate(resolveProject(positional[0])).catch((e) => { console.error(e); process.exit(1) })
} else if (command === 'plan') {
  cmdPlan(resolveProject(positional[0])).catch((e) => { console.error(e); process.exit(1) })
} else if (command === 'html') {
  cmdHtml(resolveProject(positional[0])).catch((e) => { console.error('\n[zhijue] 生成 HTML 失败：', e); process.exit(1) })
} else if (command === 'render' || command === '_run') {
  const file = resolveProject(positional[0])
  if (command === '_run') {
    runPipeline(file, { root: ROOT })
      .then((m) => { if (!m.qc.ok) process.exitCode = 2 })
      .catch((err) => { console.error('\n[zhijue] 后台流水线失败：', err); process.exit(1) })
  } else {
    cmdRender(file)
  }
} else if (command === 'status') {
  if (!positional[0]) { console.error('缺少 project.json 或 job.json 参数'); process.exit(1) }
  cmdStatus(positional[0])
} else if (command === 'check') {
  let checkArgs
  try {
    checkArgs = parseCheckArgs(argv)
  } catch (e) {
    console.error(e.message)
    process.exit(1)
  }
  cmdCheck(checkArgs).catch((e) => { console.error(e); process.exit(1) })
} else {
  console.error(`未知命令：${command}\n`)
  usage()
  process.exit(1)
}
