import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { runKnowledgeHealth } from '../src/knowledge-health.ts'
import { TestClient, startGateway } from './helpers.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'scripts', 'knowledge-health.mjs')
const execFileAsync = promisify(execFile)

async function runScript(args: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 30000 })
    return { status: 0, stdout, stderr }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string }
    return { status: typeof failure.code === 'number' ? failure.code : 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
  }
}

test('knowledge-health scans stale candidates, annotates distills only, and applies confirmed local-model edits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-khealth-'))
  const vault = join(dir, 'vault')
  const appRoot = join(dir, 'app')
  mkdirSync(join(vault, '项目'), { recursive: true })
  mkdirSync(join(vault, '对话沉淀'), { recursive: true })
  mkdirSync(join(appRoot, 'docs'), { recursive: true })
  mkdirSync(join(appRoot, 'src'), { recursive: true })
  writeFileSync(join(appRoot, 'src', 'knowledge.ts'), '// ok\n')
  writeFileSync(join(appRoot, 'docs', 'DECISIONS.md'), '- D29 起智灵只接智序，不再读取上游会话日志。\n')

  const livingPath = join(vault, '项目', '架构.md')
  const living =
    '---\ntitle: "架构"\n---\n\n# 架构\n\n' +
    '- 智灵用 `src/knowledge.ts` 与 `telemetry.ts` 读 `session.v4.jsonl.zstd`。\n' +
    '- 其余内容保持不变。\n'
  writeFileSync(livingPath, living)
  const historicalPath = join(vault, '对话沉淀', '2026-12-20-old.md')
  const historical =
    '---\ntitle: "旧"\nzhixu-kind: "conversation-distill"\n---\n\n' +
    '旧笔记说 DSH 通过 dsh-session-log.ts 读取日志。\n'
  writeFileSync(historicalPath, historical)
  const cleanPath = join(vault, '项目', '干净.md')
  const cleanContent = '---\nverified: "2026-12-25"\n---\n\n# 干净\n\n没有过期词。\n'
  writeFileSync(cleanPath, cleanContent)

  const models: string[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => (body += chunk))
    req.on('end', () => {
      const parsed = JSON.parse(body) as { model: string }
      models.push(parsed.model)
      const content = JSON.stringify({
        summary: '移除已退役的 DSH 日志读取描述',
        edits: [
          {
            find: '- 智灵用 `src/knowledge.ts` 与 `telemetry.ts` 读 `session.v4.jsonl.zstd`。',
            replace: '- 智灵只基于壳侧 `events.jsonl` 与 vault 检索；用量/压缩事件来自 `_zhixu/session_event`。',
            why: 'D29 已退役 DSH 日志路径',
          },
        ],
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content } }] }))
    })
  })
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  try {
    const baseArgs = [
      '--user-root', dir,
      '--vault', vault,
      '--app-root', appRoot,
      '--ollama', `http://127.0.0.1:${port}`,
      '--model', 'fake-local',
      '--date', '2026-12-25',
    ]
    const dry = await runScript([...baseArgs, '--json'])
    assert.equal(dry.status, 0, dry.stderr)
    const dryReport = JSON.parse(dry.stdout)
    assert.equal(dryReport.mode, 'dry-run')
    assert.equal(dryReport.living.length, 1)
    assert.equal(dryReport.living[0].path, '项目/架构.md')
    assert.equal(dryReport.living[0].action, 'needs-review')
    assert.ok(
      dryReport.living[0].hits.some((hit: { rule: string }) => hit.rule === 'card-verified-missing'),
      'living card without verified date reports the data-layer freshness signal',
    )
    assert.equal(dryReport.living[0].edits.length, 1)
    assert.equal(dryReport.historical.length, 1)
    assert.equal(dryReport.historical[0].path, '对话沉淀/2026-12-20-old.md')
    assert.equal(readFileSync(livingPath, 'utf8'), living)
    assert.equal(readFileSync(historicalPath, 'utf8'), historical)

    const applied = await runScript([...baseArgs, '--apply', '--json'])
    assert.equal(applied.status, 0, applied.stderr)
    const appliedReport = JSON.parse(applied.stdout)
    assert.equal(appliedReport.living[0].action, 'updated')
    assert.equal(appliedReport.historical[0].action, 'annotated')
    const updatedLiving = readFileSync(livingPath, 'utf8')
    assert.match(updatedLiving, /_zhixu\/session_event/)
    assert.doesNotMatch(updatedLiving, /telemetry\.ts/)
    assert.match(updatedLiving, /其余内容保持不变/)
    const annotated = readFileSync(historicalPath, 'utf8')
    assert.match(annotated, /历史快照提示（2026-12-25）/)
    assert.match(annotated, /旧笔记说 DSH 通过 dsh-session-log\.ts 读取日志。/)
    assert.ok(existsSync(join(vault, '.knowledge-health-backups')))

    const again = await runScript([...baseArgs, '--apply', '--json'])
    assert.equal(again.status, 0, again.stderr)
    const againReport = JSON.parse(again.stdout)
    assert.equal(againReport.historical[0].action, 'already-annotated')
    assert.equal((readFileSync(historicalPath, 'utf8').match(/历史快照提示/g) ?? []).length, 1)
    assert.equal(readFileSync(cleanPath, 'utf8'), cleanContent)
    assert.ok(models.length >= 2 && models.every(model => model === 'fake-local'))
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runKnowledgeHealth wrapper returns the CLI report without touching files on dry-run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-khealth-wrap-'))
  try {
    const vault = join(dir, 'vault')
    mkdirSync(join(vault, '对话沉淀'), { recursive: true })
    mkdirSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'docs', 'DECISIONS.md'), '- D29 起智灵只接智序，不再读取上游会话日志。\n')
    const note = join(vault, '对话沉淀', 'old.md')
    const original = '# 旧\n\n旧笔记引用 dsh-session-log.ts。\n'
    writeFileSync(note, original)
    const report = await runKnowledgeHealth({ vaultDir: vault, userRoot: dir, appRoot: dir, apply: false })
    assert.equal(report.mode, 'dry-run')
    assert.equal(report.historical.length, 1)
    assert.equal(report.historical[0].path, '对话沉淀/old.md')
    assert.equal(report.historical[0].action, 'annotate')
    assert.equal(readFileSync(note, 'utf8'), original)
    const applied = await runKnowledgeHealth({ vaultDir: vault, userRoot: dir, appRoot: dir, apply: true })
    assert.equal(applied.mode, 'apply')
    assert.equal(applied.historical[0].action, 'annotated')
    assert.match(readFileSync(note, 'utf8'), /历史快照提示/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('knowledge.health WS validates apply and forwards vault/model options to the runner', async () => {
  const calls: Array<{ vaultDir: string; userRoot?: string; apply?: boolean; model?: string }> = []
  const env = await startGateway({}, {
    knowledgeHealth: async options => {
      calls.push({ vaultDir: options.vaultDir, userRoot: options.userRoot, apply: options.apply, model: options.model })
      return {
        vault: options.vaultDir,
        date: '2026-12-25',
        mode: options.apply ? 'apply' : 'dry-run',
        model: options.model ?? null,
        living: [{
          path: '项目/架构.md',
          hits: [{ rule: 'retired-dsh-log', line: 2, excerpt: '旧 DSH 日志描述' }],
          action: options.apply ? 'updated' : 'needs-review',
          edits: [{ find: '旧', replace: '新', why: '依据' }],
        }],
        historical: [{ path: '对话沉淀/a.md', hits: [], action: options.apply ? 'annotated' : 'annotate' }],
        warnings: [],
        applied: options.apply ? ['项目/架构.md'] : [],
      }
    },
  })
  const client = await TestClient.authed(env)
  try {
    const dry = await client.request('knowledge.health', {})
    assert.equal(dry.ok, true)
    assert.equal(dry.data.mode, 'dry-run')
    assert.equal(calls[0].apply, false)
    assert.equal(calls[0].vaultDir, env.gateway.config.knowledgeVaultDir)
    assert.equal(calls[0].userRoot, env.dir)
    assert.equal(calls[0].model, env.gateway.config.knowledgeLocalModel)

    const applied = await client.request('knowledge.health', { apply: true })
    assert.equal(applied.ok, true)
    assert.equal(applied.data.mode, 'apply')
    assert.equal(calls[1].apply, true)

    const bad = await client.request('knowledge.health', { apply: 'yes' })
    assert.equal(bad.ok, false)
    assert.equal(bad.error?.code, 'bad_config')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('knowledge-health reports evidence TTL, unsupported certainty claims, snapshots and duplicate claims', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-khealth-evidence-'))
  try {
    const vault = join(dir, 'vault')
    const appRoot = join(dir, 'app')
    mkdirSync(join(vault, '项目'), { recursive: true })
    mkdirSync(appRoot, { recursive: true })

    writeFileSync(join(vault, '项目', '审计结论.md'), [
      '---',
      'title: "审计结论"',
      'verified: "2026-12-01"',
      'ttlDays: 7',
      '---',
      '',
      '# 审计结论',
      '',
      '本轮行为层覆盖率约 80%，并已全部实测和逐行读完。',
      '',
    ].join('\n'))

    const repeated = '- 同一个跨卡片重复的确定性结论：maxWsPayloadBytes 在代码兜底、示例配置和 MAP 中口径不同。'
    writeFileSync(join(vault, '项目', '卡片甲.md'), `---\nverified: "2026-12-28"\n---\n\n# 甲\n\n${repeated}\n`)
    writeFileSync(join(vault, '项目', '卡片乙.md'), `---\nverified: "2026-12-28"\n---\n\n# 乙\n\n${repeated}\n`)

    writeFileSync(join(vault, '项目', '审计快照.md'), [
      '---',
      'title: "审计快照"',
      'zhixu-kind: audit-snapshot',
      'verified: "2026-12-28"',
      '---',
      '',
      '# 快照',
      '',
      '旧快照提到 telemetry.ts 与 dsh-session-log。',
      '',
    ].join('\n'))

    const result = await runScript(['--user-root', dir, '--vault', vault, '--app-root', appRoot, '--no-model', '--json', '--date', '2026-12-28'])
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)

    const evidencePaths = new Map(report.evidence.map((item: { path: string; issues: Array<{ rule: string }> }) => [item.path, item.issues.map(issue => issue.rule)]))
    assert.deepEqual(evidencePaths.get('项目/审计结论.md'), ['evidence-ttl-expired', 'claim-evidence-missing'])
    assert.equal(evidencePaths.has('项目/卡片甲.md'), false, '普通事实卡没有强断言时不应被证据契约误报')

    assert.equal(report.crossFile.length, 1)
    assert.equal(report.crossFile[0].rule, 'duplicate-claim')
    assert.deepEqual(
      report.crossFile[0].locations.map((location: { path: string }) => location.path).sort((a: string, b: string) => a.localeCompare(b, 'zh')),
      ['项目/卡片甲.md', '项目/卡片乙.md'],
    )

    const snapshot = report.historical.find((item: { path: string }) => item.path === '项目/审计快照.md')
    assert.ok(snapshot, 'audit-snapshot 应作为历史/快照类候选，不进入活卡片模型改写')
    assert.equal(snapshot.action, 'annotate')
    assert.ok(snapshot.hits.some((hit: { rule: string }) => hit.rule === 'retired-dsh-log'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
