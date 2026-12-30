import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  BUILTIN_CAPABILITIES,
  buildCapabilitiesStatus,
  buildCapabilityBrief,
  scanSkillCatalog,
  toMcpCapabilityView,
} from '../src/capabilities.ts'
import { probeMcpServer, toProductGuideText } from '../src/mcp-probe.ts'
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
  assert.equal(view.displayName, '智觉')
  assert.equal(view.glyph, '觉')
  assert.deepEqual(view.tools, ['zhijue_guide', 'zhijue_validate', 'zhijue_preview', 'zhijue_render', 'zhijue_job', 'zhijue_image', 'zhijue_music'])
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

test('WS capabilities.status/probe：返回目录、双计数、技能扫描与脱敏 MCP 视图并完成真实探测', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'zhixu-cap-ws-'))
  await mkdir(join(workspace, '.agents', 'skills', 'proj-skill'), { recursive: true })
  await writeFile(
    join(workspace, '.agents', 'skills', 'proj-skill', 'SKILL.md'),
    '---\nname: proj-skill\ndescription: a workspace skill fixture\n---\n# Proj\n',
    'utf8',
  )
  const env = await startGateway({
    mcpServers: [fakeMcpServerDeclaration({ env: [{ name: 'X_TOKEN', value: 'super-secret-value' }] })],
  })
  const client = await TestClient.authed(env)
  try {
    const status = await client.request('capabilities.status', { workspace })
    assert.equal(status.ok, true)
    assert.equal(status.data.builtin.length, 7)
    assert.equal(status.data.builtinToolCount, 19, '1+1+12+1+1+1+2')
    assert.equal(status.data.mcp.length, 1)
    assert.equal(status.data.mcp[0].name, 'zhijue')
    assert.equal(status.data.mcp[0].probe.status, 'unchecked')
    assert.equal(status.data.mcpToolCount, 7, '未探测时回退契约目录的 7 个工具名')
    const projectRoots = status.data.skills.roots.filter((r: { source: string }) => r.source.startsWith('project-'))
    assert.ok(projectRoots.some((r: { count: number }) => r.count >= 1), 'workspace 技能被扫描到')
    assert.ok(status.data.skills.total >= 1)
    assert.ok(!JSON.stringify(status.data).includes('super-secret-value'))

    const probe = await client.request('capabilities.probe', { workspace })
    assert.equal(probe.ok, true)
    const mcp = probe.data.mcp[0]
    assert.equal(mcp.probe.status, 'ok')
    assert.equal(mcp.probe.toolCount, 2)
    assert.equal(probe.data.mcpToolCount, 2, '探测成功后以真实 tools/list 数为准')
    assert.deepEqual(mcp.probe.tools.map((tool: { name: string }) => tool.name), ['zhijue_validate', 'zhijue_render'])
    const validateTool = mcp.probe.tools.find((tool: { name: string }) => tool.name === 'zhijue_validate')
    assert.equal(validateTool.inputSchema.properties.projectPath.type, 'string')
    assert.deepEqual(validateTool.inputSchema.required, ['projectPath'])
    assert.ok(!JSON.stringify(probe.data).includes('super-secret-value'))

    // 重复探测走 inflight/缓存路径，仍返回成功。
    const again = await client.request('capabilities.probe', { workspace })
    assert.equal(again.data.mcp[0].probe.status, 'ok')
  } finally {
    client.close()
    await env.cleanup()
    await rm(workspace, { recursive: true, force: true })
  }
})

test('WS capabilities.toolContract/toolGuide：内置静态契约、MCP schema 与白名单只读 guide 调用', async () => {
  const env = await startGateway({ mcpServers: [fakeMcpServerDeclaration()] })
  const client = await TestClient.authed(env)
  try {
    // 内置工具：返回所属能力包元信息，无 JSON schema（schema 由智序运行时持有）。
    const builtin = await client.request('capabilities.toolContract', { tool: 'web_fetch' })
    assert.equal(builtin.ok, true)
    assert.equal(builtin.data.source, 'builtin')
    assert.equal(builtin.data.packId, 'web')
    assert.equal(builtin.data.packName, '联网查阅')
    assert.equal(builtin.data.inputSchema, null)

    // MCP 工具：探测缓存中取 inputSchema（若缓存未就绪 handler 会自行探测）。
    const mcpContract = await client.request('capabilities.toolContract', { server: 'zhijue', tool: 'zhijue_validate' })
    assert.equal(mcpContract.ok, true)
    assert.equal(mcpContract.data.source, 'mcp')
    assert.equal(mcpContract.data.server, 'zhijue')
    assert.equal(mcpContract.data.inputSchema.properties.projectPath.type, 'string')

    // 未知工具/缺参数返回 ok:false 与 bad_request，而不是抛断连。
    const missing = await client.request('capabilities.toolContract', { tool: 'no_such_tool' })
    assert.equal(missing.ok, false)
    assert.equal(missing.error?.code, 'bad_request')
    const noTool = await client.request('capabilities.toolContract', {})
    assert.equal(noTool.ok, false)

    // guide：智觉说明书使用产品侧精简文案，不把创作侧完整导演契约透传到界面。
    const guide = await client.request('capabilities.toolGuide', { server: 'zhijue' })
    assert.equal(guide.ok, true)
    assert.equal(guide.data.tool, 'zhijue_guide')
    assert.match(guide.data.text, /讲解视频、配音字幕、信息图、AI 图片与音乐/)
    assert.doesNotMatch(guide.data.text, /FAKE_GUIDE_CONTENT|L0–L5|zhijue-director|T:\\mostidea/)

    const badGuideServer = await client.request('capabilities.toolGuide', { server: 'not-configured' })
    assert.equal(badGuideServer.ok, false)
    assert.equal(badGuideServer.error?.code, 'bad_request')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('toProductGuideText 仅做第三方说明书宿主名中性化', () => {
  const out = toProductGuideText('# FAKE\n\n当前导演宿主是 TRAE + 本契约（内部路径）。\nTRAE')
  assert.doesNotMatch(out, /TRAE|Trae/)
  assert.match(out, /当前内容由智灵以只读方式展示/)
})

test('scanSkillCatalog：对齐 skill-filesystem 根与形态，校验 frontmatter、排除禁用并跨根去重', async () => {
  const base = await mkdtemp(join(tmpdir(), 'zhixu-skill-scan-'))
  const home = join(base, 'home')
  const workspace = join(base, 'ws')
  await mkdir(join(home, '.agents', 'skills', 'alpha'), { recursive: true })
  await writeFile(join(home, '.agents', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: bundle skill\n---\n', 'utf8')
  await writeFile(join(home, '.agents', 'skills', 'beta.md'), '---\nname: beta\ndescription: flat skill\n---\n', 'utf8')
  // 缺 description 的目录束不计入。
  await mkdir(join(home, '.agents', 'skills', 'no-desc'), { recursive: true })
  await writeFile(join(home, '.agents', 'skills', 'no-desc', 'SKILL.md'), '---\nname: no-desc\n---\n', 'utf8')
  // 显式禁止模型调用的不计入。
  await mkdir(join(home, '.agents', 'skills', 'hidden'), { recursive: true })
  await writeFile(join(home, '.agents', 'skills', 'hidden', 'SKILL.md'), '---\nname: hidden\ndescription: disabled\ndisable-model-invocation: true\n---\n', 'utf8')
  // user-dsh 根下的 .system 子目录跳过。
  await mkdir(join(home, '.dsh', 'skills', '.system', 'sys'), { recursive: true })
  await writeFile(join(home, '.dsh', 'skills', '.system', 'sys', 'SKILL.md'), '---\nname: sys\ndescription: system\n---\n', 'utf8')
  await mkdir(join(workspace, '.agents', 'skills', 'alpha'), { recursive: true })
  await writeFile(join(workspace, '.agents', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: same name overrides by rank\n---\n', 'utf8')

  const summary = scanSkillCatalog({ workspace, home, dshHome: join(home, '.dsh'), agentsHome: join(home, '.agents') })
  assert.equal(summary.total, 2, 'user alpha 与项目 alpha 同名跨根去重，加 beta 共 2 个唯一技能')
  const bySource = Object.fromEntries(summary.roots.map(root => [root.source, root.count]))
  assert.equal(bySource['user-agents'], 2, 'alpha + beta；no-desc/hidden 排除')
  assert.equal(bySource['project-agents'], 1)
  assert.equal(bySource['user-dsh'], 0, '.system 被跳过')

  // 无 workspace 时只扫用户根，且不存在的根静默为 0。
  const userOnly = scanSkillCatalog({ home: join(base, 'empty-home'), dshHome: join(base, 'empty-home', '.dsh'), agentsHome: join(base, 'empty-home', '.agents') })
  assert.equal(userOnly.total, 0)
  assert.equal(userOnly.roots.length, 2)
  await rm(base, { recursive: true, force: true })
})

test('buildCapabilityBrief：含 7 能力与智觉工具，按已配置 MCP 名过滤', () => {
  const all = buildCapabilityBrief()
  for (const item of BUILTIN_CAPABILITIES) {
    assert.ok(all.includes(`${item.name}（${item.id}）`), `brief 缺少 ${item.id}`)
  }
  assert.ok(all.includes('智觉（mcp:zhijue）'))
  for (const tool of ['zhijue_guide', 'zhijue_validate', 'zhijue_preview', 'zhijue_render', 'zhijue_job', 'zhijue_image', 'zhijue_music']) {
    assert.ok(all.includes(tool), `brief 缺少工具 ${tool}`)
  }
  // 只列已配置的 MCP：未传名单时包含 catalog；传空数组时整段插件省略。
  const onlyBuiltin = buildCapabilityBrief([])
  assert.ok(!onlyBuiltin.includes('MCP 插件'))
  assert.ok(!onlyBuiltin.includes('zhijue_validate'))
  const filtered = buildCapabilityBrief(['other-server'])
  assert.ok(!filtered.includes('智觉（mcp:zhijue）'))
})
