#!/usr/bin/env node
// 智觉 zhijue MCP Server（stdio，MCP 1.x）
// 给智灵/任意 MCP 客户端的导演工具集：guide / validate / preview / render / job。
// 设计约束：
//  - 本进程 stdout 是 JSON-RPC 通道，禁止 console.log；日志一律 console.error（stderr）。
//  - render 立即返回 detached 后台 job；preview 在进程内跑（TTS 缓存 + 抽帧），返回 image block。
//  - 不内置任何 LLM；创作（写 project.json、看帧自修）由调用方导演模型完成。
import path from 'node:path'
import { readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { readJson } from './util.mjs'
import { validateProject } from './project.mjs'
import { planProject } from './plan.mjs'
import { prepareHtml } from './pipeline.mjs'
import { snapFrames, frameToJpegBase64 } from './render.mjs'
import { JobStore } from './jobs.mjs'
import { startBackgroundJob, jobFileFor } from './job-runner.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const GUIDE_PATH = path.join(ROOT, 'skills', 'zhijue-director', 'SKILL.md')
const SERVER_NAME = 'zhijue'
const SERVER_VERSION = '0.2.0'

const text = (s) => ({ type: 'text', text: typeof s === 'string' ? s : JSON.stringify(s, null, 2) })
const errorResult = (message) => ({ isError: true, content: [text(message)] })

const TOOLS = [
  {
    name: 'zhijue_guide',
    description:
      '获取智觉（zhixu-vision）导演创作契约：project.json 的 zhijue.project/v1 schema、5 类场景容量、' +
      '配音/字幕/抽帧自检闭环、排版工艺红线、产物目录与能力边界。写第一个智觉项目前必须先调用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'zhijue_validate',
    description:
      '校验智觉 project.json（硬错误必须修复；警告不阻断但应处理），并在合法时返回不联网的时长预估与工艺 lint。' +
      '可传 projectPath（项目文件绝对路径，推荐）或内联 project 对象。',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'project.json 绝对路径' },
        project: { type: 'object', description: '内联项目对象（与 projectPath 二选一）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zhijue_preview',
    description:
      '快速生成配音/字幕/动画 HTML 并抽取关键帧（不渲染整片，通常 5–25 秒，TTS 命中缓存更快）。' +
      '返回接触印样帧图片（JPEG image content）+ 时间轴摘要，供导演模型多模态自检；' +
      '看到溢出/孤字/字幕压画面等问题后改 project.json 再 preview，通常不超过 2 轮。',
    inputSchema: {
      type: 'object',
      required: ['projectPath'],
      properties: {
        projectPath: { type: 'string', description: 'project.json 绝对路径' },
        at: {
          type: 'array', items: { type: 'number' },
          description: '可选抽帧时间点（秒）；缺省自动从每个场景稳定段中点抽取，最多 6 帧',
        },
        maxFrames: { type: 'number', description: '自动选点时的最大帧数，默认 6' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zhijue_render',
    description:
      '提交端到端出片后台作业（TTS→时间轴/字幕→HTML→逐帧渲染→响度归一→合成→QC），立即返回 jobId/jobFile，不阻塞。' +
      '随后用 zhijue_job 轮询；完成后产物（mp4/srt/抽帧/HTML）在项目同级 out/ 目录。',
    inputSchema: {
      type: 'object',
      required: ['projectPath'],
      properties: { projectPath: { type: 'string', description: 'project.json 绝对路径' } },
      additionalProperties: false,
    },
  },
  {
    name: 'zhijue_job',
    description: '查询智觉渲染作业状态（status/phase/percent/error；done 时返回成片路径、时长、字幕数与 QC 结果）。',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'project.json 路径（读取其同级 out/job.json）' },
        jobFile: { type: 'string', description: '或直接给 job.json 绝对路径' },
      },
      additionalProperties: false,
    },
  },
]

function defaultPreviewAts(timeline, maxFrames = 6) {
  const m = Math.max(1, Math.min(12, Number(maxFrames) || 6))
  const mids = timeline.scenes.map((s) => Number((s.start + Math.min(s.duration * 0.45, 3.2)).toFixed(2)))
  if (mids.length <= m) return mids
  if (m === 1) return [mids[Math.floor(mids.length / 2)]] // 单点取中间场景，避免除零
  const picked = []
  for (let i = 0; i < m; i += 1) picked.push(mids[Math.round((i * (mids.length - 1)) / (m - 1))])
  return [...new Set(picked)].sort((a, b) => a - b)
}

async function handleValidate(args) {
  let raw
  let source
  if (args?.project && typeof args.project === 'object') {
    raw = args.project
    source = '<inline>'
  } else if (args?.projectPath) {
    const file = path.resolve(args.projectPath)
    if (!existsSync(file)) return errorResult(`projectPath 不存在：${file}`)
    raw = await readJson(file)
    source = file
  } else {
    return errorResult('zhijue_validate 需要 projectPath 或 project 参数')
  }
  const { ok, errors, warnings, project } = validateProject(raw)
  const result = { ok, source, errors, warnings }
  if (ok) result.plan = planProject(project)
  return { content: [text(result)] }
}

async function handlePreview(args) {
  const projectPath = args?.projectPath ? path.resolve(args.projectPath) : null
  if (!projectPath || !existsSync(projectPath)) return errorResult(`projectPath 不存在：${args?.projectPath ?? '(空)'}`)

  const prepared = await prepareHtml(projectPath, { root: ROOT })
  const { work, slug, htmlPath, timeline } = prepared
  const at = Array.isArray(args.at) && args.at.length
    ? args.at.map(Number).filter((n) => Number.isFinite(n) && n >= 0)
    : defaultPreviewAts(timeline, args.maxFrames ?? 6)
  if (!at.length) return errorResult('没有有效的抽帧时间点')

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const framesDir = path.join(work, 'preview', stamp)
  await snapFrames({ html: htmlPath, at, outDir: framesDir })

  const pngs = (await readdir(framesDir)).filter((f) => f.toLowerCase().endsWith('.png')).sort()
  const images = []
  for (const png of pngs) {
    const full = path.join(framesDir, png)
    const data = await frameToJpegBase64(full)
    images.push({ type: 'image', data, mimeType: 'image/jpeg' })
  }

  const summary = {
    ok: true,
    slug,
    duration: timeline.total,
    scenes: timeline.scenes.map((s) => ({ id: s.id, kind: s.kind, start: Number(s.start.toFixed(2)), duration: Number(s.duration.toFixed(2)) })),
    cues: timeline.cues.length,
    frameCount: images.length,
    at,
    htmlPath,
    framesDir,
    note: '请逐张检查：文字溢出/折行孤字、字幕遮挡、对比度、图表与旁白一致性、场景空洞；修改 project.json 后重新 preview。',
  }
  return { content: [text(summary), ...images] }
}

function handleRender(args) {
  const projectPath = args?.projectPath ? path.resolve(args.projectPath) : null
  if (!projectPath || !existsSync(projectPath)) return errorResult(`projectPath 不存在：${args?.projectPath ?? '(空)'}`)
  const job = startBackgroundJob(projectPath)
  return {
    content: [text({
      status: 'submitted',
      jobId: job.jobId,
      pid: job.pid,
      jobFile: job.jobFile,
      poll: '用 zhijue_job { projectPath } 或 { jobFile } 轮询；渲染约为片长 3 倍时间。',
    })],
  }
}

function handleJob(args) {
  let file
  if (args?.jobFile) file = path.resolve(args.jobFile)
  else if (args?.projectPath) file = jobFileFor(path.resolve(args.projectPath))
  else return errorResult('zhijue_job 需要 projectPath 或 jobFile 参数')
  if (!existsSync(file)) return errorResult(`作业状态不存在：${file}（可能尚未提交 render）`)
  const state = JobStore.read(file)
  const out = {
    id: state.id, slug: state.slug, status: state.status, phase: state.phase,
    percent: state.percent, updatedAt: state.updatedAt,
  }
  if (state.status === 'done' && state.result) {
    out.result = {
      duration: state.result.duration,
      scenes: state.result.scenes,
      cues: state.result.cues,
      qc: state.result.qc,
      probe: state.result.probe,
      files: state.result.files,
    }
  }
  if (state.status === 'error') out.error = state.error
  return { content: [text(out)] }
}

const server = new Server(
  { name: SERVER_NAME, version: SERVER_VERSION },
  { capabilities: { tools: {} } },
)

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params
  try {
    if (name === 'zhijue_guide') {
      if (!existsSync(GUIDE_PATH)) return errorResult(`导演契约文件缺失：${GUIDE_PATH}`)
      const md = await readFile(GUIDE_PATH, 'utf8')
      return { content: [text(md)] }
    }
    if (name === 'zhijue_validate') return await handleValidate(args ?? {})
    if (name === 'zhijue_preview') return await handlePreview(args ?? {})
    if (name === 'zhijue_render') return handleRender(args ?? {})
    if (name === 'zhijue_job') return handleJob(args ?? {})
    return errorResult(`未知工具：${name}`)
  } catch (err) {
    console.error(`[zhijue-mcp] tool ${name} failed:`, err)
    return errorResult(`${name} 执行失败：${err?.message ?? err}`)
  }
})

const transport = new StdioServerTransport()
await server.connect(transport)
console.error(`[zhijue-mcp] ${SERVER_NAME}@${SERVER_VERSION} stdio ready; root=${ROOT}`)
