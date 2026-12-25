import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('../scripts/diff-review.mjs', import.meta.url))

function git(root: string, args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.email=gate@example.invalid', '-c', 'user.name=gate', ...args], {
    cwd: root, encoding: 'utf8', windowsHide: true,
  })
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout
}

function write(root: string, rel: string, content: string): void {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content, 'utf8')
}

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'zhixu-ling-diff-review-'))
  git(root, ['init', '-q', '-b', 'main'])
  write(root, 'README.md', '# base\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-q', '-m', 'base'])
  return root
}

function review(root: string, range: string): { ok: boolean; findings: Array<{ rule: string; file: string; line?: number }> } {
  const r = spawnSync(process.execPath, [SCRIPT, '--root', root, '--range', range, '--json'], { encoding: 'utf8', windowsHide: true })
  assert.ok(r.stdout.trim().length > 0, `diff-review 无输出：${r.stderr}`)
  return JSON.parse(r.stdout) as { ok: boolean; findings: Array<{ rule: string; file: string; line?: number }> }
}

test('diff-review 拦截疑似凭据且输出脱敏', () => {
  const root = makeRepo()
  try {
    const secret = `sk-${'b'.repeat(28)}`
    write(root, 'src/leak.ts', `export const k = "${secret}"\n`)
    git(root, ['add', '.'])
    git(root, ['commit', '-q', '-m', 'leak'])
    const res = review(root, 'HEAD~1..HEAD')
    assert.equal(res.ok, false)
    const secretFindings = res.findings.filter(f => f.rule === 'secret:sk-token')
    assert.equal(secretFindings.length, 1)
    assert.ok(!JSON.stringify(res.findings).includes(secret), '门禁输出不应回显完整凭据')
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('diff-review 拦截禁入路径并放行模板文件', () => {
  const root = makeRepo()
  try {
    write(root, '.env', 'X=1\n')
    write(root, 'data/sessions/s1/events.jsonl', '{}\n')
    write(root, '.env.example', 'X=\n')
    write(root, 'config.example.json', '{}\n')
    git(root, ['add', '.'])
    git(root, ['commit', '-q', '-m', 'forbidden'])
    const res = review(root, 'HEAD~1..HEAD')
    const rules = res.findings.map(f => `${f.rule}:${f.file}`).sort()
    assert.deepEqual(rules, [
      'forbidden-path:env-file:.env',
      'forbidden-path:runtime-data:data/sessions/s1/events.jsonl',
      'forbidden-path:session-log:data/sessions/s1/events.jsonl',
    ])
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('diff-review 要求行为改动登记 CHANGELOG 与结构增删登记 MAP', () => {
  const root = makeRepo()
  try {
    write(root, 'src/feature.ts', 'export const x = 1\n')
    git(root, ['add', '.'])
    git(root, ['commit', '-q', '-m', 'feature'])
    const missing = review(root, 'HEAD~1..HEAD')
    assert.deepEqual(missing.findings.map(f => f.rule).sort(), ['changelog-missing', 'map-missing'])

    write(root, 'CHANGELOG.md', '## [1.0.1]\n')
    write(root, 'docs/MAP.md', 'src/feature.ts\n')
    git(root, ['add', '.'])
    git(root, ['commit', '-q', '-m', 'docs'])
    assert.equal(review(root, 'HEAD~1..HEAD').ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
