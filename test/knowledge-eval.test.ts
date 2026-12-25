import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { KnowledgeIndex, documentSourceId } from '../src/knowledge.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURE = join(ROOT, 'fixtures', 'knowledge-eval')
const CASES = JSON.parse(readFileSync(join(FIXTURE, 'cases.json'), 'utf8')) as {
  cases: Array<{ query: string; expect: string }>
}

function writeSession(sessionsRoot: string, id: string, title: string, user: string, assistant: string): void {
  const dir = join(sessionsRoot, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ id, title, createdAt: Date.now() - 1000, updatedAt: Date.now() }))
  const events = [
    { seq: 1, ts: Date.now() - 1000, event: { type: 'user', messageId: 'u1', text: user } },
    { seq: 2, ts: Date.now(), event: { type: 'text', messageId: 'm1', delta: true, text: assistant } },
  ]
  writeFileSync(join(dir, 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n'))
}

test('knowledge golden eval: real questions hit the expected vault cards or sessions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-kb-eval-'))
  const sessionsRoot = join(dir, 'sessions')
  mkdirSync(sessionsRoot, { recursive: true })
  writeSession(
    sessionsRoot,
    'session-cache',
    '缓存命中讨论',
    '近7天缓存读取占输入多少？',
    '近 7 天缓存读约占输入侧 94%，大幅降低了 Token 费用。',
  )
  writeSession(
    sessionsRoot,
    'session-rehearsal',
    '发布会彩排',
    '发布会彩排几点开始？',
    '发布会彩排安排在周四下午三点，地点在三楼报告厅。',
  )
  const index = new KnowledgeIndex(join(dir, 'knowledge.db'), sessionsRoot, {
    vaultRoot: join(FIXTURE, 'vault'),
  })
  try {
    index.reindexAll({ force: true })
    assert.equal(index.stats().documents, 13, 'fixture vault documents are indexed')
    assert.ok(CASES.cases.length >= 30, 'golden set stays substantial (>=30 cases)')
    let top1 = 0
    let top3 = 0
    const misses: string[] = []
    for (const item of CASES.cases) {
      const hits = index.search(item.query, 5)
      const wantedSession = item.expect.startsWith('session:') ? item.expect.slice('session:'.length) : ''
      const wantedId = wantedSession || documentSourceId(item.expect)
      const rank = hits.findIndex(hit =>
        hit.sessionId === wantedId && (wantedSession ? true : hit.kind === 'document'))
      if (rank === 0) top1++
      if (rank >= 0 && rank < 3) top3++
      else misses.push(`${item.query} -> expected ${item.expect}, got ${hits.map(h => h.sessionId).join(', ')}`)
    }
    const recall1 = top1 / CASES.cases.length
    const recall3 = top3 / CASES.cases.length
    assert.ok(misses.length === 0, `golden misses:\n${misses.join('\n')}`)
    assert.ok(recall1 >= 0.75, `recall@1 = ${(recall1 * 100).toFixed(1)}% (threshold 75%)`)
    assert.equal(recall3, 1, 'every golden case lands within top 3')
  } finally {
    index.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
