import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { normalizeMcpServers, type McpServerDeclaration } from '../src/mcp.ts'
import { AcpProcess } from '../src/acp-client.ts'

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'zhixu-mcp-'))
}

test('normalizeMcpServers: 缺省/空值归一为 []', () => {
  assert.deepEqual(normalizeMcpServers(undefined, tmpdir()), [])
  assert.deepEqual(normalizeMcpServers([], tmpdir()), [])
})

test('normalizeMcpServers: 非数组与非对象项在加载时直接报错', () => {
  assert.throws(() => normalizeMcpServers({}, tmpdir()), /必须是数组/)
  assert.throws(() => normalizeMcpServers('x', tmpdir()), /必须是数组/)
  assert.throws(() => normalizeMcpServers([null], tmpdir()), /必须是对象/)
  assert.throws(() => normalizeMcpServers(['x'], tmpdir()), /必须是对象/)
})

test('normalizeMcpServers: stdio 最小声明补全 ACP SDK 必填的空 args/env 数组，command 解析为绝对路径并剥掉 type（D50）', () => {
  const dir = tmpDir()
  try {
    const out = normalizeMcpServers([{ name: 'zhijue', command: 'node' }], dir)
    assert.equal(out.length, 1)
    const server = out[0]
    assert.equal(server.name, 'zhijue')
    assert.equal('type' in server, false)
    assert.deepEqual(server, {
      name: 'zhijue',
      command: resolve(dir, 'node'),
      args: [],
      env: [],
    })
    assert.equal(server.command, join(dir, 'node'))
    // ACP SDK 1.4.0 的 zMcpServerStdio 要求 args/env 都是数组；省略会在入站 schema
    // 解析时被静默丢弃（真机表现为 session/new 成功但 mcpServers 变空数组、server 不启动）。
    assert.ok(Array.isArray(server.args) && Array.isArray(server.env))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('normalizeMcpServers: 绝对 command 原样保留，args 必须是字符串数组', () => {
  const exe = join(tmpdir(), 'demo-mcp.cmd')
  const out = normalizeMcpServers(
    [{ name: 'demo', command: exe, args: ['--port', '8790'] }],
    tmpdir(),
  )
  const server = out[0]
  if (!('command' in server)) throw new Error('应为 stdio 声明')
  assert.equal(server.command, exe)
  assert.deepEqual(server.args, ['--port', '8790'])
  assert.throws(
    () => normalizeMcpServers([{ name: 'demo', command: exe, args: [1] }], tmpdir()),
    /args 必须是字符串数组/,
  )
})

test('normalizeMcpServers: env 对象形式转为 ACP {name,value} 数组，数组形式保留', () => {
  const dir = tmpDir()
  try {
    const out = normalizeMcpServers([
      {
        name: 'a',
        command: join(dir, 'a.cmd'),
        env: { FOO: 'bar', TOKEN: 'secret' },
      },
      {
        name: 'b',
        command: join(dir, 'b.cmd'),
        env: [{ name: 'K', value: 'V' }],
      },
    ], dir)
    assert.deepEqual((out[0] as { env: unknown }).env, [
      { name: 'FOO', value: 'bar' },
      { name: 'TOKEN', value: 'secret' },
    ])
    assert.deepEqual((out[1] as { env: unknown }).env, [{ name: 'K', value: 'V' }])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('normalizeMcpServers: env/headers 非法值与重复键拒绝', () => {
  const base = { name: 'a', command: join(tmpdir(), 'a.cmd') }
  assert.throws(
    () => normalizeMcpServers([{ ...base, env: { K: 1 } }], tmpdir()),
    /仅支持字符串值/,
  )
  assert.throws(
    () => normalizeMcpServers([{ ...base, env: [{ name: '', value: 'v' }] }], tmpdir()),
    /env\[0\]\.name/,
  )
  assert.throws(
    () => normalizeMcpServers([{ ...base, env: [{ name: 'K', value: 1 }] }], tmpdir()),
    /env\[0\]\.value 必须是字符串/,
  )
  assert.throws(
    () => normalizeMcpServers([{ ...base, env: [{ name: 'K', value: 'a' }, { name: 'K', value: 'b' }] }], tmpdir()),
    /重复键: K/,
  )
  assert.throws(
    () => normalizeMcpServers([{ ...base, env: 'bad' }], tmpdir()),
    /env 必须是对象或/,
  )
})

test('normalizeMcpServers: http 声明校验 URL 与 headers，仅允许 http/https', () => {
  const out = normalizeMcpServers([
    { name: 'remote', type: 'http', url: 'https://127.0.0.1:9000/mcp', headers: { X_T: 't' } },
  ], tmpdir())
  assert.deepEqual(out[0], {
    name: 'remote',
    type: 'http',
    url: 'https://127.0.0.1:9000/mcp',
    headers: [{ name: 'X_T', value: 't' }],
  })
  // 无 headers 时也必须输出空数组（与 stdio 的 args/env 同理，D50）。
  assert.deepEqual(
    normalizeMcpServers([{ name: 'r2', type: 'http', url: 'http://127.0.0.1:9/mcp' }], tmpdir())[0],
    { name: 'r2', type: 'http', url: 'http://127.0.0.1:9/mcp', headers: [] },
  )
  assert.throws(
    () => normalizeMcpServers([{ name: 'r', type: 'http', url: 'ftp://x' }], tmpdir()),
    /仅允许 http\/https/,
  )
  assert.throws(
    () => normalizeMcpServers([{ name: 'r', type: 'http', url: 'not-a-url' }], tmpdir()),
    /合法的绝对 URL/,
  )
  assert.throws(
    () => normalizeMcpServers([{ name: 'r', type: 'http' }], tmpdir()),
    /必须有非空 url/,
  )
})

test('normalizeMcpServers: 名称缺失/重复与不支持的 transport 拒绝', () => {
  assert.throws(() => normalizeMcpServers([{ command: 'x' }], tmpdir()), /name 必须是非空字符串/)
  assert.throws(
    () => normalizeMcpServers([{ name: 'a', command: 'x' }, { name: 'a', command: 'y' }], tmpdir()),
    /名称重复: a/,
  )
  assert.throws(
    () => normalizeMcpServers([{ name: 'a', type: 'sse', url: 'http://x' }], tmpdir()),
    /不支持的 type: "sse"/,
  )
  assert.throws(
    () => normalizeMcpServers([{ name: 'a', type: 'stdio' }], tmpdir()),
    /必须有非空 command/,
  )
})

/** 捕获 JSON-RPC request 载荷的 AcpProcess：不 spawn 子进程。 */
class CapturingAcp extends AcpProcess {
  readonly calls: Array<{ method: string; params: unknown }> = []
  override request<T = unknown>(method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params })
    return Promise.resolve({} as T)
  }
}

function capturingProcess(): CapturingAcp {
  return new CapturingAcp({
    bin: process.execPath,
    cwd: tmpdir(),
    env: {},
    requestTimeoutMs: 1000,
    onNotification: () => {},
    onRequest: async () => ({}),
  })
}

test('AcpProcess.newSession 透传 mcpServers，缺省为 []', async () => {
  const p = capturingProcess()
  const servers: McpServerDeclaration[] = [
    { name: 'zhijue', command: join(tmpdir(), 'zhijue-mcp.cmd'), args: ['--stdio'], env: [] },
  ]
  await p.newSession('T:\\workspace', servers)
  assert.equal(p.calls[0].method, 'session/new')
  assert.deepEqual(p.calls[0].params, { cwd: 'T:\\workspace', mcpServers: servers })

  await p.newSession('T:\\workspace')
  assert.deepEqual(p.calls[1].params, { cwd: 'T:\\workspace', mcpServers: [] })
})

test('AcpProcess.resumeSession 透传 mcpServers，缺省为 []', async () => {
  const p = capturingProcess()
  const servers: McpServerDeclaration[] = [
    { name: 'remote', type: 'http', url: 'http://127.0.0.1:9/mcp', headers: [] },
  ]
  await p.resumeSession('sess-1', 'T:\\workspace', servers)
  assert.equal(p.calls[0].method, 'session/resume')
  assert.deepEqual(p.calls[0].params, {
    sessionId: 'sess-1',
    cwd: 'T:\\workspace',
    mcpServers: servers,
  })

  await p.resumeSession('sess-1', 'T:\\workspace')
  const params = p.calls[1].params as { mcpServers: unknown }
  assert.deepEqual(params.mcpServers, [])
})
