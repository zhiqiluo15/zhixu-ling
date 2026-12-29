// 智觉 MCP 真机冒烟：用官方 SDK Client spawn 本仓 MCP server，
// 验证 listTools → guide/validate → preview(图片回传落盘) → render(后台) → job 轮询到 done。
// 用法：node scripts/smoke-mcp.mjs
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SERVER = path.join(ROOT, 'src', 'mcp-server.mjs')
const OUT = 'T:\\zhijue-studio\\mcp-smoke'
const PREVIEW_PROJECT = 'T:\\zhijue-studio\\projects\\mcp-explainer\\project.json'
const SMOKE_PROJECT = 'T:\\zhijue-studio\\projects\\mcp-smoke\\project.json'
mkdirSync(OUT, { recursive: true })

const smokeProject = {
  schema: 'zhijue.project/v1',
  slug: 'mcp-smoke',
  title: 'MCP 冒烟',
  format: { width: 1920, height: 1080, fps: 30 },
  voice: { provider: 'edge', voice: 'zh-CN-YunxiNeural', rate: '+8%' },
  scenes: [
    { id: 's1', kind: 'title', kicker: 'MCP SMOKE TEST', title: 'MCP 冒烟', subtitle: '由 MCP 工具触发', narration: '这是智觉 MCP 服务的冒烟测试。' },
    { id: 's2', kind: 'outro', title: '链路通了', subtitle: '工具调用 · 后台渲染 · 状态轮询', narration: '工具调用、后台渲染和状态轮询，全部正常。' },
  ],
}
mkdirSync(path.dirname(SMOKE_PROJECT), { recursive: true })
writeFileSync(SMOKE_PROJECT, `${JSON.stringify(smokeProject, null, 2)}\n`, 'utf8')

const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER] })
const client = new Client({ name: 'zhijue-smoke', version: '1.0.0' }, { capabilities: {} })

function textOf(res) {
  return res.content?.find((c) => c.type === 'text')?.text ?? ''
}

try {
  await client.connect(transport)
  console.log('[1/5] connected; tools =', (await client.listTools()).tools.map((t) => t.name).join(', '))

  const guide = await client.callTool({ name: 'zhijue_guide', arguments: {} })
  console.log('[2/5] guide chars =', textOf(guide).length)

  const validation = await client.callTool({ name: 'zhijue_validate', arguments: { projectPath: SMOKE_PROJECT } })
  const v = JSON.parse(textOf(validation))
  console.log('[3/5] validate smoke project ok =', v.ok, '; est =', v.plan?.totalEst, 's')

  const preview = await client.callTool(
    { name: 'zhijue_preview', arguments: { projectPath: PREVIEW_PROJECT, maxFrames: 4 } },
    undefined,
    { timeout: 180_000 },
  )
  let imgN = 0
  for (const c of preview.content ?? []) {
    if (c.type === 'image') {
      imgN += 1
      const file = path.join(OUT, `preview-${imgN}.jpg`)
      writeFileSync(file, Buffer.from(c.data, 'base64'))
      console.log('       image block ->', file, `(${Math.round(c.data.length * 0.75 / 1024)} KB b64-decoded)`)
    }
  }
  const ps = JSON.parse(textOf(preview))
  console.log('[4/5] preview frames =', imgN, '; timeline =', ps.duration, 's /', ps.cues, 'cues; framesDir =', ps.framesDir)

  const render = await client.callTool({ name: 'zhijue_render', arguments: { projectPath: SMOKE_PROJECT } })
  const r = JSON.parse(textOf(render))
  console.log('[5/5] render submitted =', r.jobId, 'pid =', r.pid)

  const deadline = Date.now() + 300_000
  let finalState = null
  while (Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, 3000))
    const jobRes = await client.callTool({ name: 'zhijue_job', arguments: { projectPath: SMOKE_PROJECT } })
    const job = JSON.parse(textOf(jobRes))
    process.stdout.write(`\r       job ${job.status} ${job.phase} ${job.percent ?? 0}%   `)
    if (job.status === 'done') { finalState = job; break }
    if (job.status === 'error') throw new Error(job.error || 'job failed')
  }
  process.stdout.write('\n')
  if (!finalState) throw new Error('job polling timeout')
  console.log('SMOKE PASS ✅  final =', finalState.result.files.final)
  console.log('       duration =', finalState.result.duration, 's; cues =', finalState.result.cues, '; QC =', JSON.stringify(finalState.result.qc))
} catch (err) {
  console.error('\nSMOKE FAIL ❌', err)
  process.exitCode = 1
} finally {
  await client.close().catch(() => {})
}
