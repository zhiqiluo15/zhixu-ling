import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  aggregateTranscript,
  exportFileName,
  exportMarkdown,
  searchSessionsOnDisk,
  searchTranscript,
} from '../src/search.ts'
import type { StoredEvent } from '../src/protocol.ts'

function ev(seq: number, event: StoredEvent['event'], ts = 1_700_000_000_000 + seq * 1000): StoredEvent {
  return { seq, ts, event }
}

const sampleEvents: StoredEvent[] = [
  ev(1, { type: 'user', messageId: 'u1', text: '你好' }),
  ev(2, { type: 'text', messageId: 'a1', delta: true, text: '你好，' }),
  ev(3, { type: 'text', messageId: 'a1', delta: true, text: '我是智灵。' }),
  ev(4, { type: 'user', messageId: 'u2', text: '帮我看看会话搜索怎么做' }),
  ev(5, { type: 'tool_call', toolCallId: 't1', name: 'read', kind: 'read', status: 'in_progress', input: { file_path: 'src/search.ts' } }),
  ev(6, { type: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'export function searchSessionsOnDisk() {}' } }] }),
  ev(7, { type: 'tool_call', toolCallId: 't2', name: 'pwsh', kind: 'execute', status: 'in_progress', input: { command: 'npm test -- search' } }),
  ev(8, { type: 'tool_call_update', toolCallId: 't2', status: 'failed', content: [] }),
  ev(9, { type: 'text', messageId: 'a2', delta: true, text: '结论：用纯函数加磁盘扫描。' }),
]

test('aggregateTranscript joins streaming text deltas by messageId and folds tool status', () => {
  const items = aggregateTranscript(sampleEvents)
  const assistant = items.filter(i => i.kind === 'assistant')
  assert.equal(assistant.length, 2)
  assert.equal(assistant[0].text, '你好，我是智灵。')
  const tools = items.filter(i => i.kind === 'tool')
  assert.equal(tools.length, 2)
  assert.equal(tools[0].name, 'read')
  assert.equal(tools[0].status, 'completed')
  assert.equal(tools[1].status, 'failed')
})

test('searchTranscript matches Chinese user/assistant text across deltas and tool paths/commands', () => {
  const items = aggregateTranscript(sampleEvents)
  const textMatches = searchTranscript({ id: 's1', title: '搜索方案' }, items, '会话搜索')
  assert.ok(textMatches.some(m => m.kind === 'user' && m.snippet.includes('帮我看看会话搜索怎么做')))

  const deltaMatches = searchTranscript({ id: 's1', title: '搜索方案' }, items, '我是智灵')
  assert.ok(deltaMatches.some(m => m.kind === 'assistant' && m.snippet.includes('你好，我是智灵。')))

  const pathMatches = searchTranscript({ id: 's1', title: '搜索方案' }, items, 'search.ts')
  assert.ok(pathMatches.some(m => m.kind === 'tool' && m.snippet.includes('src/search.ts')))

  const cmdMatches = searchTranscript({ id: 's1', title: '搜索方案' }, items, 'npm test')
  assert.ok(cmdMatches.some(m => m.kind === 'tool' && /npm test -- search/.test(m.snippet)))

  assert.deepEqual(searchTranscript({ id: 's1', title: 'x' }, items, '不存在的关键词zzz'), [])
})

test('searchSessionsOnDisk scans meta + jsonl and groups matches by session', () => {
  const root = mkdtempSync(join(tmpdir(), 'zhixu-search-'))
  try {
    const id = '11111111-2222-3333-4444-555555555555'
    const dir = join(root, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ id, title: '磁盘扫描会话', workspace: 'T:/ws', updatedAt: 1700000000000 }))
    writeFileSync(join(dir, 'events.jsonl'), sampleEvents.map(e => JSON.stringify(e)).join('\n'))
    // A second empty session must not appear in results.
    const empty = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    mkdirSync(join(root, empty), { recursive: true })
    writeFileSync(join(root, empty, 'meta.json'), JSON.stringify({ id: empty, title: '空', workspace: 'T:/ws' }))

    const result = searchSessionsOnDisk(root, 'search')
    assert.equal(result.query, 'search')
    assert.equal(result.groups.length, 1)
    assert.equal(result.groups[0].sessionId, id)
    assert.equal(result.groups[0].title, '磁盘扫描会话')
    assert.ok(result.groups[0].matches.length >= 2)
    assert.ok(result.total >= 2)

    const chinese = searchSessionsOnDisk(root, '结论')
    assert.equal(chinese.groups.length, 1)
    assert.ok(chinese.groups[0].matches[0].snippet.includes('纯函数'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('exportMarkdown renders conversation by default and adds tool process only on request', () => {
  const meta = { id: 's1', title: '搜索方案', workspace: 'T:/ws', createdAt: 1, updatedAt: 2 }
  const chat = exportMarkdown(meta, sampleEvents, { includeTools: false })
  assert.ok(chat.includes('# 搜索方案'))
  assert.ok(chat.includes('帮我看看会话搜索怎么做'))
  assert.ok(chat.includes('你好，我是智灵。'))
  assert.ok(!chat.includes('工具过程'))
  assert.ok(!chat.includes('npm test -- search'))

  const full = exportMarkdown(meta, sampleEvents, { includeTools: true })
  assert.ok(full.includes('## 工具过程'))
  assert.ok(full.includes('src/search.ts'))
  assert.ok(full.includes('npm test -- search'))
  assert.ok(full.includes('failed'))
  // Tool output text is embedded in the tool tier.
  assert.ok(full.includes('searchSessionsOnDisk'))
})

test('exportFileName sanitizes illegal characters and falls back to session id', () => {
  const name = exportFileName({ id: 'abcdef12-3456', title: 'a/b:c*?\"<>|搜索' }, new Date('2026-12-24T10:20:30'))
  assert.ok(name.endsWith('.md'))
  assert.ok(!/[\\/:*?"<>|]/.test(name.replace(/\.md$/, '')))
  assert.ok(name.includes('搜索'))
  assert.ok(/20261224-\d{4}/.test(name))

  const fallback = exportFileName({ id: 'abcdef12-3456', title: '   ' }, new Date('2026-12-24T10:20:30'))
  assert.ok(fallback.startsWith('session-abcdef12'))
})
