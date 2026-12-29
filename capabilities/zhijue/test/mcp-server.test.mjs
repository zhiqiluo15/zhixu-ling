import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { JobStore } from '../src/jobs.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SERVER = path.join(ROOT, 'src', 'mcp-server.mjs')
const EXAMPLE = path.join(ROOT, 'examples', 'zhijue-intro', 'script.json')

let client
let transport

test.before(async () => {
  transport = new StdioClientTransport({ command: process.execPath, args: [SERVER] })
  client = new Client({ name: 'zhijue-test', version: '1.0.0' }, { capabilities: {} })
  await client.connect(transport)
})

test.after(async () => {
  await client?.close().catch(() => {})
})

test('MCP tools/list 暴露五个智觉工具', async () => {
  const res = await client.listTools()
  const names = res.tools.map((t) => t.name).sort()
  assert.deepEqual(names, ['zhijue_guide', 'zhijue_job', 'zhijue_preview', 'zhijue_render', 'zhijue_validate'])
  for (const t of res.tools) {
    assert.ok(t.description.length > 20, `${t.name} 应有充分描述`)
    assert.ok(t.inputSchema?.type === 'object', `${t.name} 应有 JSON Schema`)
  }
})

test('zhijue_guide 返回导演契约全文', async () => {
  const res = await client.callTool({ name: 'zhijue_guide', arguments: {} })
  assert.equal(res.isError, undefined)
  assert.equal(res.content[0].type, 'text')
  assert.match(res.content[0].text, /智觉导演契约/)
  assert.match(res.content[0].text, /zhijue\.project\/v1/)
})

test('callTool 的 timeout 走第三参数 options（第二参数是 resultSchema，错位会 TypeError）', async () => {
  const res = await client.callTool(
    { name: 'zhijue_guide', arguments: {} },
    undefined,
    { timeout: 10_000 },
  )
  assert.equal(res.isError, undefined)
  assert.match(res.content[0].text, /智觉导演契约/)
})

test('zhijue_validate 校验自带示例项目并返回 plan', async () => {
  const res = await client.callTool({ name: 'zhijue_validate', arguments: { projectPath: EXAMPLE } })
  const out = JSON.parse(res.content[0].text)
  assert.equal(out.ok, true, JSON.stringify(out.errors))
  assert.ok(out.plan.totalEst > 0)
  assert.ok(Array.isArray(out.plan.scenes) && out.plan.scenes.length >= 4)
})

test('zhijue_validate 内联坏项目返回结构化错误而非协议异常', async () => {
  const res = await client.callTool({
    name: 'zhijue_validate',
    arguments: { project: { title: '坏', scenes: [{ id: 'x', kind: 'nope' }] } },
  })
  const out = JSON.parse(res.content[0].text)
  assert.equal(out.ok, false)
  assert.ok(out.errors.some((e) => e.includes('不受支持') || e.includes('narration')))
})

test('zhijue_validate 缺参数返回 isError', async () => {
  const res = await client.callTool({ name: 'zhijue_validate', arguments: {} })
  assert.equal(res.isError, true)
  assert.match(res.content[0].text, /需要 projectPath/)
})

test('zhijue_job 读取临时 done 作业状态', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'zhijue-mcp-job-'))
  try {
    const job = new JobStore(dir, 'demo')
    job.complete({ duration: 12.3, cues: 4, qc: { ok: true }, files: { final: 'x.mp4' } })
    const res = await client.callTool({ name: 'zhijue_job', arguments: { jobFile: path.join(dir, 'job.json') } })
    const out = JSON.parse(res.content[0].text)
    assert.equal(out.status, 'done')
    assert.equal(out.result.duration, 12.3)
    assert.equal(out.result.qc.ok, true)
    assert.equal(out.result.files.final, 'x.mp4')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('zhijue_job 对不存在文件返回 isError', async () => {
  const res = await client.callTool({ name: 'zhijue_job', arguments: { jobFile: path.join(tmpdir(), 'no-such-zhijue-job.json') } })
  assert.equal(res.isError, true)
  assert.match(res.content[0].text, /作业状态不存在/)
})

test('未知工具名返回 isError 结果', async () => {
  const res = await client.callTool({ name: 'zhijue_nope', arguments: {} })
  assert.equal(res.isError, true)
  assert.match(res.content[0].text, /未知工具/)
})
