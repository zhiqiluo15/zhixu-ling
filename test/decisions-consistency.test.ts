import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DECISIONS = readFileSync(join(ROOT, 'docs', 'DECISIONS.md'), 'utf8')
const ARCHIVE = readFileSync(join(ROOT, 'docs', 'DECISIONS-ARCHIVE.md'), 'utf8')

interface DecisionSection {
  num: number
  body: string
}

function sections(text: string): DecisionSection[] {
  const out: DecisionSection[] = []
  let cur: { num: number; lines: string[] } | null = null
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^#{2,3} D(\d+)\b/)
    if (match) {
      if (cur) out.push({ num: cur.num, body: cur.lines.join('\n') })
      cur = { num: Number(match[1]), lines: [line] }
    } else if (cur) {
      cur.lines.push(line)
    }
  }
  if (cur) out.push({ num: cur.num, body: cur.lines.join('\n') })
  return out
}

function statusLine(body: string): string {
  return body.split(/\r?\n/).slice(1).find(line => line.trim() !== '') ?? ''
}

test('DECISIONS keeps status lines, retired stubs and archive links consistent', () => {
  const mainSections = sections(DECISIONS)
  const archiveSections = sections(ARCHIVE)
  assert.ok(mainSections.length >= 25, `expected decision entries, got ${mainSections.length}`)

  const nums = mainSections.map(section => section.num)
  assert.equal(new Set(nums).size, nums.length, 'DECISIONS.md has duplicate decision numbers')

  const retiredNums = new Set<number>()
  for (const section of mainSections) {
    const status = statusLine(section.body)
    assert.match(
      status,
      /^> \*\*状态：(生效|部分修订|已退役)\*\*/,
      `D${section.num} 标题下第一行必须是状态行（生效/部分修订/已退役）`,
    )
    if (!status.includes('已退役')) continue
    retiredNums.add(section.num)
    assert.match(status, /DECISIONS-ARCHIVE\.md/, `D${section.num} 已退役但未链接 DECISIONS-ARCHIVE.md`)
    assert.ok(section.body.length < 600, `D${section.num} 已退役但主文件仍保留完整正文（${section.body.length} 字符）`)
    assert.doesNotMatch(section.body, /\*\*背景\*\*|\*\*决定\*\*/, `D${section.num} 已退役正文应迁入归档`)
    const archived = archiveSections.find(entry => entry.num === section.num)
    assert.ok(archived, `D${section.num} 未出现在 DECISIONS-ARCHIVE.md`)
    assert.match(statusLine(archived.body), /^> \*\*状态：已退役\*\*/, `归档 D${section.num} 缺少状态行`)
    assert.match(archived.body, /\*\*背景\*\*|\*\*决定\*\*/, `归档 D${section.num} 缺少原文内容`)
    assert.ok(ARCHIVE.includes(`<a id="d${section.num}"></a>`), `归档缺少锚点 <a id="d${section.num}"></a>`)
  }

  const archivedNums = archiveSections.map(section => section.num)
  assert.equal(new Set(archivedNums).size, archivedNums.length, 'DECISIONS-ARCHIVE.md has duplicate decision numbers')
  assert.deepEqual(
    [...new Set(archivedNums)].sort((a, b) => a - b),
    [...retiredNums].sort((a, b) => a - b),
    'DECISIONS-ARCHIVE.md 必须只包含主文件标记为已退役的决策（双向集合一致）',
  )
})
