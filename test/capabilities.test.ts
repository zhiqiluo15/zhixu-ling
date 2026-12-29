import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  BUILTIN_CAPABILITIES,
  buildCapabilitiesStatus,
  buildCapabilityBrief,
  toMcpCapabilityView,
} from '../src/capabilities.ts'
import { probeMcpServer } from '../src/mcp-probe.ts'
import type { McpServerDeclaration } from '../src/mcp.ts'
import { TestClient, fakeMcpServerDeclaration, startGateway } from './helpers.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('能力目录：7 个内置包与智序能力注册表 id 一一对齐，且文案完整', () => {
  assert.equal(BUILTIN_CAPABILITIES.length, 7)
  const registrySource = readFileSync(resolve(ROOT, 'zhixu/capabilities/src/index.ts'), 'utf8')
  const registryIds = [...registrySource.matchAll(/\bid:\s*'([a-z-]+)'/g)].map(match => match[1])
  assert.deepEqual(
    BUILTIN_CAPABILITIES.map(item => item.id),
    registryIds,
    '能力中心目录 id/顺序必须与 zhixu/capabilities 注册表一致（漂移时同步两侧）',
  )
  const ids = new Set<string>()
  for (const item of BUILTIN_CAPABILITIES) {
    assert.ok(item.name.trim().length > 0, `${item.id} 缺少名称`)
    assert.ok(item.tagline.length >= 8 && item.tagline.length <= 80, `${item.id} 一句话说明长度异常`)
    assert.ok(item.tools.length >= 1, `${item.id} 至少登记一个工具`)
    assert.ok(['low', 'medium', 'high'].includes(item.risk), `${item.id} 风险等级非法`)
    assert.ok(!ids.has(item.id), `能力 id 重复：${item.id}`)
    ids.add(item.id)
  }
})

test('MCP 视图：stdio/http 目标映射正确，且 env/headers 的值不下发', () => {
  const stdio: McpServerDeclaration = {
    name: 'zhijue',
    command: 'T:\\runtime\\node.exe',
    args: ['T:\\vision\\mcp-server.mjs'],
    env: [{ name: 'API_TOKEN', value: 'super-secret-value' }],
  }
  const view = toMcpCapabilityView(stdio, { status: 'unchecked' })
  assert.equal(view.transport, 'stdio')
  assert.match(view.target, /node\.exe.*mcp-server\.mjs/)
  assert.equal(view.displayName, '智觉 · 视频生产')
  assert.equal(view.glyph, '觉')
  assert.deepEqual(view.tools, ['zhijue_guide', 'zhijue_validate', 'zhijue_preview', 'zhijue_render', 'zhijue_job'])
  assert.ok(!JSON.stringify(view).includes('super-secret-value'), 'env 值不得进入前端视图')

  const http: McpServerDeclaration = {
    name: 'remote',
    type: 'http',
    url: 'https://example.test/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer secret' }],
  }
  const httpView = toMcpCapabilityView(http, { status: 'unchecked' })
  assert.equal(httpView.transport, 'http')
  assert.equal(httpView.target, 'https://example.test/mcp')
  assert.equal(httpView.displayName, 'remote')
  assert.ok(!JSON.stringify(httpView).includes('Bearer secret'), 'headers 值不得进入前端视图')

  const status = buildCapabilitiesStatus([stdio, http])
  assert.equal(status.builtin.length, 7)
  assert.equal(status.mcp.length, 2)
})

test('probeMcpServer：假 stdio server 握手成功并枚举工具；坏命令返回 error 而不抛异常', async () => {
  const okDecl = fakeMcpServerDeclaration() as unknown as McpServerDeclaration
  const ok = await probeMcpServer(okDecl)
  assert.equal(ok.status, 'ok')
  if (ok.status === 'ok') {
    assert.equal(ok.toolCount, 2)
    assert.deepEqual(ok.tools.map(tool => tool.name), ['zhijue_validate', 'zhijue_render'])
    assert.ok(ok.durationMs >= 0)
  }

  const bad: McpServerDeclaration = { name: 'bad', command: 'Z:\\no\\such\\node-definitely-missing.exe', args: [], env: [] }
  const failed = await probeMcpServer(bad)
  assert.equal(failed.status, 'error')
  if (failed.status === 'error') assert.ok(failed.error.length > 0)
})

test('WS capabilities.status/probe：返回目录、脱敏 MCP 视图并完成真实探测', async () => {
  const env = await startGateway({
    mcpServers: [fakeMcpServerDeclaration({ env: [{ name: 'X_TOKEN', value: 'super-secret-value' }] })],
  })
  const client = await TestClient.authed(env)
  try {
    const status = await client.request('capabilities.status')
    assert.equal(status.ok, true)
    assert.equal(status.data.builtin.length, 7)
    assert.equal(status.data.mcp.length, 1)
    assert.equal(status.data.mcp[0].name, 'zhijue')
    assert.equal(status.data.mcp[0].probe.status, 'unchecked')
    assert.ok(!JSON.stringify(status.data).includes('super-secret-value'))

    const probe = await client.request('capabilities.probe')
    assert.equal(probe.ok, true)
    const mcp = probe.data.mcp[0]
    assert.equal(mcp.probe.status, 'ok')
    assert.equal(mcp.probe.toolCount, 2)
    assert.deepEqual(mcp.probe.tools.map((tool: { name: string }) => tool.name), ['zhijue_validate', 'zhijue_render'])
    assert.ok(!JSON.stringify(probe.data).includes('super-secret-value'))

    // 重复探测走 inflight/缓存路径，仍返回成功。
    const again = await client.request('capabilities.probe')
    assert.equal(again.data.mcp[0].probe.status, 'ok')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('buildCapabilityBrief：含 7 能力与智觉工具，按已配置 MCP 名过滤', () => {
  const all = buildCapabilityBrief()
  for (const item of BUILTIN_CAPABILITIES) {
    assert.ok(all.includes(`${item.name}（${item.id}）`), `brief 缺少 ${item.id}`)
  }
  assert.ok(all.includes('智觉 · 视频生产'))
  for (const tool of ['zhijue_guide', 'zhijue_validate', 'zhijue_preview', 'zhijue_render', 'zhijue_job']) {
    assert.ok(all.includes(tool), `brief 缺少工具 ${tool}`)
  }
  // 只列已配置的 MCP：未传名单时包含 catalog；传空数组时整段插件省略。
  const onlyBuiltin = buildCapabilityBrief([])
  assert.ok(!onlyBuiltin.includes('MCP 插件'))
  assert.ok(!onlyBuiltin.includes('zhijue_validate'))
  const filtered = buildCapabilityBrief(['other-server'])
  assert.ok(!filtered.includes('智觉 · 视频生产'))
})
