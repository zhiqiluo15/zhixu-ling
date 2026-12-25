import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluateManifestCoverage, evaluateVerifyWithBaseline } from '../check-upstream-patches.mjs'

function baseManifest() {
  return {
    baseline: { tag: 'dsh-v0.3.0-rc.3', commit: '181d6850adc0aee018af2e4d66def7f42f23e3be' },
    patches: {
      'packages/a/a/src/index.ts': {
        category: 'B-zhixu-semantics',
        reason: 'test',
        backport: 'test',
        vitestSpecs: ['packages/a/a/tests/a.spec.ts'],
        nodeTests: [],
      },
    },
    supportFiles: { 'package.json': 'test script' },
    snapshotExpected: { files: ['snapshots/session/x/tool-schemas.expected.json'] },
  }
}

test('上游白名单覆盖：zhixu/ 内自由改动无需登记，已登记非 zhixu 改动通过', () => {
  const r = evaluateManifestCoverage({
    changedPaths: ['zhixu/brand-new/src/new.ts', 'packages/a/a/src/index.ts', 'package.json', 'snapshots/session/x/tool-schemas.expected.json'],
    deletedPaths: [],
    manifest: baseManifest(),
  })
  assert.equal(r.ok, true, JSON.stringify(r))
})

test('上游白名单覆盖：未登记上游改动、过期条目、上游删除均拒绝', () => {
  const r = evaluateManifestCoverage({
    changedPaths: ['packages/a/a/src/index.ts', 'packages/new-patched/src/x.ts'],
    deletedPaths: ['apps/cli/src/bin.ts', 'zhixu/deleted-in-owned.ts'],
    manifest: baseManifest(),
  })
  assert.equal(r.ok, false)
  assert.deepEqual(r.unregistered, ['packages/new-patched/src/x.ts'])
  assert.deepEqual(r.stale, ['package.json', 'snapshots/session/x/tool-schemas.expected.json'])
  assert.deepEqual(r.deletedNonOwned, ['apps/cli/src/bin.ts'])
})

test('上游白名单覆盖：重复快照条目与登记 zhixu 路径判为结构错误', () => {
  const manifest = baseManifest()
  manifest.snapshotExpected.files.push('snapshots/session/x/tool-schemas.expected.json')
  manifest.supportFiles['zhixu/foo.ts'] = 'bad'
  const r = evaluateManifestCoverage({
    changedPaths: ['packages/a/a/src/index.ts', 'package.json', 'snapshots/session/x/tool-schemas.expected.json', 'zhixu/foo.ts'],
    deletedPaths: [],
    manifest,
  })
  assert.equal(r.ok, false)
  assert.ok(r.errors.length >= 2)
})

test('verify 基线豁免：仅精确豁免行通过；任何新告警或无条目崩溃都失败', () => {
  const allowLines = ['apps\\cli\\tests\\profiles\\acp\\cordis.yml: root must be a Loader entry array']
  const out = `verify-cordis-config: invalid:\n- apps\\cli\\tests\\profiles\\acp\\cordis.yml: root must be a Loader entry array\n`
  assert.equal(evaluateVerifyWithBaseline({ exitCode: 1, output: out, allowLines }).ok, true)
  assert.equal(evaluateVerifyWithBaseline({ exitCode: 0, output: 'clean' }).ok, true)

  const withNew = out + '- packages/core/agent-loop/src/agent.ts: new violation\n'
  const r2 = evaluateVerifyWithBaseline({ exitCode: 1, output: withNew, allowLines })
  assert.equal(r2.ok, false)
  assert.deepEqual(r2.unexpected, ['packages/core/agent-loop/src/agent.ts: new violation'])

  assert.equal(evaluateVerifyWithBaseline({ exitCode: 1, output: 'TypeError: boom\n    at ...', allowLines }).ok, false)
})
