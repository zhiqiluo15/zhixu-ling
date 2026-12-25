// 变更审查门禁测试：用临时 git 仓库验证凭据/禁入路径/登记规则。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { reviewDiff } from '../../scripts/diff-review.mjs'

function git(root, args) {
  const r = spawnSync('git', ['-c', 'user.email=gate@example.invalid', '-c', 'user.name=gate', ...args], {
    cwd: root, encoding: 'utf8', windowsHide: true,
  })
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout
}

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'zhixu-diff-review-'))
  git(root, ['init', '-q', '-b', 'main'])
  writeFileSync(join(root, 'README.md'), '# base\n', 'utf8')
  git(root, ['add', '.'])
  git(root, ['commit', '-q', '-m', 'base'])
  return root
}

function write(root, rel, content) {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content, 'utf8')
}

const cleanups = []
test.after(() => {
  for (const root of cleanups.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})
function repo() {
  const root = makeRepo()
  cleanups.push(root)
  return root
}

test('diff-review：干净 diff 通过', () => {
  const root = repo()
  write(root, 'README.md', '# base\n\nmore\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-q', '-m', 'docs'])
  const res = reviewDiff({ root, range: 'HEAD~1..HEAD' })
  assert.equal(res.ok, true, JSON.stringify(res.findings))
  assert.deepEqual(res.files, ['README.md'])
})

test('diff-review：新增行疑似凭据命中且输出脱敏', () => {
  const root = repo()
  const secret = `sk-${'a'.repeat(28)}`
  write(root, 'src/leak.ts', `export const k = "${secret}"\n`)
  write(root, 'src/ok.ts', 'export const env = "DEEPSEEK_API_KEY=mock-key-placeholder-0000"\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-q', '-m', 'leak'])
  const res = reviewDiff({ root, range: 'HEAD~1..HEAD' })
  assert.equal(res.ok, false)
  const secrets = res.findings.filter(f => f.rule.startsWith('secret:'))
  assert.equal(secrets.length, 1, JSON.stringify(res.findings))
  assert.equal(secrets[0].file, 'src/leak.ts')
  assert.equal(secrets[0].rule, 'secret:sk-token')
  assert.ok(!JSON.stringify(res.findings).includes(secret), '门禁输出不应回显完整凭据')
})

test('diff-review：禁入路径 .env 与运行期数据被拦截，模板放行', () => {
  const root = repo()
  write(root, '.env', 'DEEPSEEK_API_KEY=mock-key-placeholder-0000\n')
  write(root, 'data/sessions/s1/events.jsonl', '{"type":"x"}\n')
  write(root, '.env.example', 'DEEPSEEK_API_KEY=\n')
  write(root, 'config.example.json', '{}\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-q', '-m', 'forbidden'])
  const res = reviewDiff({ root, range: 'HEAD~1..HEAD' })
  const rules = res.findings.map(f => `${f.rule}:${f.file}`).sort()
  assert.deepEqual(rules, [
    'forbidden-path:env-file:.env',
    'forbidden-path:runtime-data:data/sessions/s1/events.jsonl',
    'forbidden-path:session-log:data/sessions/s1/events.jsonl',
  ])
})

test('diff-review：zhixu-ling profile 要求行为改动登记 CHANGELOG 与结构增删登记 MAP', () => {
  const root = repo()
  write(root, 'src/feature.ts', 'export const x = 1\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-q', '-m', 'feature without docs'])
  const missing = reviewDiff({ root, range: 'HEAD~1..HEAD', profile: 'zhixu-ling' })
  const ruleNames = missing.findings.map(f => f.rule).sort()
  assert.deepEqual(ruleNames, ['changelog-missing', 'map-missing'])

  write(root, 'CHANGELOG.md', '## [1.0.1]\n')
  write(root, 'docs/MAP.md', 'src/feature.ts\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-q', '-m', 'docs synced'])
  const synced = reviewDiff({ root, range: 'HEAD~2..HEAD', profile: 'zhixu-ling' })
  assert.equal(synced.ok, true, JSON.stringify(synced.findings))
})

test('diff-review：zhixu-harness profile 要求契约改动同步 ZHIXU.md 或 DECISIONS.md', () => {
  const root = repo()
  write(root, 'zhixu/prompt-contract/src/index.ts', 'export {}\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-q', '-m', 'contract change'])
  const missing = reviewDiff({ root, range: 'HEAD~1..HEAD' })
  assert.deepEqual(missing.findings.map(f => f.rule), ['doc-missing'])

  write(root, 'ZHIXU.md', '## change\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-q', '-m', 'doc synced'])
  const synced = reviewDiff({ root, range: 'HEAD~2..HEAD' })
  assert.equal(synced.ok, true, JSON.stringify(synced.findings))
})
