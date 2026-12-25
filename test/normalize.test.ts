import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { normalizeUpdate } from '../src/normalize.ts'
import type { NormalizedEvent, StoredEvent } from '../src/protocol.ts'
import { buildColdStartSummary, wrapColdStartPrompt } from '../src/summary.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const RAW_DIR = resolve(HERE, '..', 'fixtures', 'raw')

interface RecordedLine {
  t: number
  dir: string
  msg: {
    method?: string
    params?: { update?: unknown; toolCall?: { toolCallId?: string }; sessionId?: string }
    id?: number | string
  }
}

function readFixture(name: string): RecordedLine[] {
  return readFileSync(join(RAW_DIR, name), 'utf8')
    .split(/\r?\n/)
    .filter(line => line.trim())
    .map(line => JSON.parse(line) as RecordedLine)
}

test('normalize real prompt fixture: text chunk + usage', () => {
  const lines = readFixture('03-prompt-text.jsonl')
  const updates = lines
    .filter(line => line.dir === 's2c' && line.msg.method === 'session/update')
    .map(line => line.msg.params?.update)
  const events = updates.flatMap(update => normalizeUpdate(update))
  assert.deepEqual(events, [
    { type: 'text', messageId: '78435250-d9ca-4a3d-807b-49d1add37005', delta: true, text: 'pong' },
    { type: 'usage', used: 7500, size: 1000000 },
  ])
})

test('normalize real approval fixture: tool_call precedes request_permission on the wire', () => {
  const lines = readFixture('04-tool-approval.jsonl')
  const toolCallIndex = lines.findIndex(
    line => line.msg.method === 'session/update' && (line.msg.params?.update as { sessionUpdate?: string })?.sessionUpdate === 'tool_call',
  )
  const permissionIndex = lines.findIndex(line => line.msg.method === 'session/request_permission')
  assert.ok(toolCallIndex >= 0, 'fixture must contain a tool_call update')
  assert.ok(permissionIndex >= 0, 'fixture must contain a permission request')
  assert.ok(toolCallIndex < permissionIndex, 'tool_call must arrive before request_permission')

  const updates = lines
    .filter(line => line.dir === 's2c' && line.msg.method === 'session/update')
    .map(line => line.msg.params?.update)
  const events = updates.flatMap(update => normalizeUpdate(update))
  const toolCall = events.find(event => event.type === 'tool_call')
  assert.ok(toolCall && toolCall.type === 'tool_call')
  assert.equal(toolCall.name, 'write')
  assert.equal(toolCall.kind, 'other')
  assert.equal(toolCall.status, 'in_progress')
  assert.equal((toolCall.input as { sandbox_permissions?: string }).sandbox_permissions, 'danger-full-access')
  assert.ok((toolCall.input as { justification?: string }).justification?.length)

  const permission = lines[permissionIndex].msg.params as { toolCall?: { toolCallId?: string }; options?: unknown[] }
  assert.equal(permission.toolCall?.toolCallId, toolCall.toolCallId)
  assert.equal(permission.options?.length, 2)
})

test('normalize real reject fixture: failed tool_call_update keeps content', () => {
  const lines = readFixture('05-tool-reject.jsonl')
  const updates = lines
    .filter(line => line.dir === 's2c' && line.msg.method === 'session/update')
    .map(line => line.msg.params?.update)
  const events = updates.flatMap(update => normalizeUpdate(update))
  const update = events.find(event => event.type === 'tool_call_update')
  assert.ok(update && update.type === 'tool_call_update')
  assert.equal(update.status, 'failed')
  assert.equal(update.content.length, 1)
})

test('normalize degrades unknown or malformed updates without throwing', () => {
  const unknown = normalizeUpdate({ sessionUpdate: 'brand_new_update', payload: { a: 1 } })
  assert.deepEqual(unknown, [{
    type: 'unknown_update',
    sessionUpdate: 'brand_new_update',
    update: { sessionUpdate: 'brand_new_update', payload: { a: 1 } },
  }])
  const nullUpdate = normalizeUpdate(null)
  assert.equal(nullUpdate[0].type, 'unknown_update')
  const badChunk = normalizeUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'image', data: 'x' } })
  assert.equal(badChunk[0].type, 'unknown_update')
  const badUsage = normalizeUpdate({ sessionUpdate: 'usage_update', used: 'nope', size: 10 })
  assert.equal(badUsage[0].type, 'unknown_update')
})

test('cold start summary is deterministic, bounded, and clearly wrapped', () => {
  const events: StoredEvent[] = [
    { seq: 1, ts: 1, event: { type: 'user', messageId: 'u1', text: 'hello there' } },
    { seq: 2, ts: 2, event: { type: 'thought', messageId: 'm1', delta: true, text: 'hidden' } },
    { seq: 3, ts: 3, event: { type: 'text', messageId: 'm1', delta: true, text: 'pong' } },
    { seq: 4, ts: 4, event: { type: 'tool_call', toolCallId: 'c1', name: 'write', kind: 'other', status: 'in_progress', input: { file_path: 'a.txt' } } },
    { seq: 5, ts: 5, event: { type: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [] } },
    { seq: 6, ts: 6, event: { type: 'turn_end', stopReason: 'end_turn' } },
  ]
  const summary = buildColdStartSummary(events)
  assert.equal(
    summary,
    '用户：hello there\n助手：pong\n工具调用 write {"file_path":"a.txt"} → completed',
  )
  assert.equal(buildColdStartSummary(events), summary)

  const wrapped = wrapColdStartPrompt(summary, 'new question')
  const eventList: NormalizedEvent[] = events.map(entry => entry.event)
  assert.equal(eventList.length, 6)
  assert.ok(wrapped.startsWith('[会话恢复摘要'))
  assert.ok(wrapped.includes('[摘要结束]'))
  assert.ok(wrapped.endsWith('new question'))

  assert.equal(buildColdStartSummary([{ seq: 1, ts: 1, event: { type: 'turn_start', turnId: 't' } }]), '')

  const many: StoredEvent[] = []
  for (let i = 0; i < 50; i++) {
    many.push({ seq: i * 2 + 1, ts: i, event: { type: 'user', messageId: `u${i}`, text: `message-${i}-` + 'x'.repeat(200) } })
  }
  const bounded = buildColdStartSummary(many, 800)
  assert.ok(bounded.length <= 800)
  assert.ok(bounded.includes('【早期历史结构化归档'))
  assert.ok(bounded.includes('【最近对话（逐字摘录）】'))
  assert.ok(bounded.includes('message-49'))
  assert.equal(bounded, buildColdStartSummary(many, 800))
})

test('cold start summary truncates tool inputs shorter and folds tool results into the call line', () => {
  const longInput = 'y'.repeat(2000)
  const events: StoredEvent[] = [
    { seq: 1, ts: 1, event: { type: 'user', messageId: 'u1', text: 'fix the bug' } },
    { seq: 2, ts: 2, event: { type: 'tool_call', toolCallId: 'c1', name: 'pwsh', kind: 'execute', status: 'in_progress', input: { command: longInput } } },
    { seq: 3, ts: 3, event: { type: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [] } },
    { seq: 4, ts: 4, event: { type: 'text', messageId: 'm1', delta: true, text: 'done' } },
  ]
  const summary = buildColdStartSummary(events)
  const toolLine = summary.split('\n').find(line => line.startsWith('工具调用 pwsh'))
  assert.ok(toolLine)
  assert.ok(toolLine.length <= 240 + '工具调用 pwsh '.length + '…'.length + ' → completed'.length)
  assert.ok(toolLine.endsWith('→ completed'))
  assert.ok(summary.includes('用户：fix the bug'))
  assert.ok(summary.endsWith('助手：done'))
  assert.ok(!summary.includes('工具结果'))
})

test('cold start summary leaves short histories in the legacy flat format', () => {
  const events: StoredEvent[] = [
    { seq: 1, ts: 1, event: { type: 'user', messageId: 'u1', text: '短对话' } },
    { seq: 2, ts: 2, event: { type: 'text', messageId: 'm1', delta: true, text: '回复' } },
  ]
  const summary = buildColdStartSummary(events)
  assert.equal(summary, '用户：短对话\n助手：回复')
  assert.ok(!summary.includes('归档'))
  assert.ok(!summary.includes('最近对话'))
})

test('cold start summary dual-zone keeps recent turns verbatim and preserves failure facts', () => {
  const events: StoredEvent[] = []
  let seq = 1
  const push = (event: NormalizedEvent): void => { events.push({ seq: seq++, ts: seq, event }) }

  // Dense older history: asks, file edit, failed command, approval timeout, upstream error.
  for (let i = 0; i < 10; i++) {
    push({ type: 'user', messageId: `ou${i}`, text: `旧任务需求编号${i}：处理模块${i}的边界情况` })
  }
  push({ type: 'tool_call', toolCallId: 'old-write', name: 'write', kind: 'other', status: 'in_progress', input: { file_path: 'src/auth/session.ts', content: '...' } })
  push({ type: 'tool_call_update', toolCallId: 'old-write', status: 'completed', content: [] })
  push({ type: 'tool_call', toolCallId: 'old-test', name: 'pwsh', kind: 'execute', status: 'in_progress', input: { command: 'npm test -- auth' } })
  push({ type: 'tool_call_update', toolCallId: 'old-test', status: 'failed', content: [] })
  push({ type: 'approval_resolved', requestId: 'a1', decision: 'timeout' })
  push({ type: 'error', code: 'upstream_exit', message: 'upstream exited with code 1 (mock)' })
  push({ type: 'text', messageId: 'old-a', delta: true, text: '旧阶段结论：认证超时与刷新已处理。' })

  // Long recent tail forces the dense prefix into the archive zone.
  for (let i = 0; i < 5; i++) {
    push({ type: 'user', messageId: `big${i}`, text: `近期长消息${i}：` + '内'.repeat(220) })
  }
  push({ type: 'user', messageId: 'ru1', text: '最新需求：给摘要补结构化归档' })
  push({ type: 'tool_call', toolCallId: 'new-read', name: 'read', kind: 'read', status: 'in_progress', input: { file_path: 'src/summary.ts' } })
  push({ type: 'tool_call_update', toolCallId: 'new-read', status: 'completed', content: [] })
  push({ type: 'text', messageId: 'new-a', delta: true, text: '最新结论：双区结构已实现。' })

  const summary = buildColdStartSummary(events, 1500)
  assert.ok(summary.includes('【早期历史结构化归档'), summary)
  assert.ok(summary.includes('【最近对话（逐字摘录）】'), summary)
  // recent zone is verbatim
  assert.ok(summary.includes('用户：最新需求：给摘要补结构化归档'))
  assert.ok(summary.includes('助手：最新结论：双区结构已实现。'))
  assert.ok(summary.includes('工具调用 read {"file_path":"src/summary.ts"} → completed'))
  // high-signal failure facts survive in the archive issues section
  assert.ok(summary.includes('npm test -- auth'))
  assert.ok(summary.includes('failed'))
  assert.ok(summary.includes('timeout'))
  assert.ok(summary.includes('upstream_exit'))
  // hard bound + determinism
  assert.ok(summary.length <= 1500, `len=${summary.length}`)
  assert.equal(summary, buildColdStartSummary(events, 1500))
})

test('cold start summary archives old file edits, reads, commands and user asks', () => {
  const events: StoredEvent[] = []
  let seq = 1
  const push = (event: NormalizedEvent): void => { events.push({ seq: seq++, ts: seq, event }) }

  push({ type: 'user', messageId: 'u0', text: '早期任务：重构认证模块并跑测试' })
  push({ type: 'tool_call', toolCallId: 'w1', name: 'write', kind: 'other', status: 'in_progress', input: { file_path: 'src/auth.ts' } })
  push({ type: 'tool_call_update', toolCallId: 'w1', status: 'completed', content: [] })
  push({ type: 'tool_call', toolCallId: 'r1', name: 'read', kind: 'read', status: 'in_progress', input: { file_path: 'src/config.ts' } })
  push({ type: 'tool_call_update', toolCallId: 'r1', status: 'completed', content: [] })
  push({ type: 'tool_call', toolCallId: 't1', name: 'pwsh', kind: 'execute', status: 'in_progress', input: { command: 'npm test' } })
  push({ type: 'tool_call_update', toolCallId: 't1', status: 'failed', content: [] })
  // Oversized recent tail forces all early activity into the archive.
  for (let i = 0; i < 6; i++) {
    push({ type: 'user', messageId: `big${i}`, text: `近期长消息${i}：` + '内'.repeat(300) })
  }

  const summary = buildColdStartSummary(events, 1200)
  assert.ok(summary.includes('【早期历史结构化归档'))
  assert.ok(summary.includes('早期任务：重构认证模块并跑测试'))
  assert.ok(summary.includes('src/auth.ts'))
  assert.ok(summary.includes('src/config.ts'))
  assert.ok(summary.includes('npm test'))
  assert.ok(summary.includes('failed'))
  assert.ok(summary.includes('【最近对话（逐字摘录）】'))
  assert.ok(summary.includes('近期长消息5'))
  assert.ok(summary.length <= 1200, `len=${summary.length}`)
  assert.equal(summary, buildColdStartSummary(events, 1200))
})
