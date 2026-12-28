import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const script = join(repo, 'scripts', 'sync-installed.ps1')

function runSync(installDir: string, extraEnv: Record<string, string> = {}): string {
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-InstallDir', installDir, '-NoBuild'],
    { cwd: repo, encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...extraEnv } },
  )
}

function backupsIn(dir: string): string[] {
  return readdirSync(dir).filter(name => name.startsWith('pricing.json.bak-')).sort()
}

test(
  'sync-installed.ps1 -WebOnly mirrors only web/, rebuilds manifest and skips reload when requested',
  { skip: process.platform !== 'win32' },
  () => {
    const installDir = mkdtempSync(join(tmpdir(), 'zhixu-sync-webonly-'))
    const userRoot = mkdtempSync(join(tmpdir(), 'zhixu-sync-webonly-user-'))
    try {
      writeFileSync(join(installDir, 'zhixu-ling.exe'), 'placeholder\n')
      const output = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          script,
          '-InstallDir',
          installDir,
          '-WebOnly',
          '-NoReload',
          '-UserRoot',
          userRoot,
        ],
        { cwd: repo, encoding: 'utf8', timeout: 120_000, env: { ...process.env } },
      )
      assert.match(output, /\[web-only\]/)
      assert.equal(readFileSync(join(installDir, 'web', 'index.html'), 'utf8'), readFileSync(join(repo, 'web', 'index.html'), 'utf8'))
      assert.equal(existsSync(join(installDir, 'src', 'main.ts')), false, 'WebOnly must not mirror src/')
      assert.equal(existsSync(join(installDir, 'scripts', 'reload-ui.mjs')), false, 'WebOnly must not mirror scripts/')
      const manifest = JSON.parse(readFileSync(join(installDir, 'install-manifest.json'), 'utf8')) as {
        files: Record<string, unknown>
      }
      assert.ok(manifest.files['zhixu-ling.exe'])
      assert.ok(manifest.files['web/index.html'])
      assert.equal(manifest.files['src/main.ts'], undefined)
    } finally {
      rmSync(installDir, { recursive: true, force: true })
      rmSync(userRoot, { recursive: true, force: true })
    }
  },
)

test(
  'sync-installed.ps1 backs up a locally modified pricing.json before overwriting it',
  { skip: process.platform !== 'win32' },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'zhixu-sync-test-'))
    try {
      writeFileSync(join(dir, 'zhixu-ling.exe'), 'placeholder\n')

      // 首次同步：生成清单（覆盖 pricing.json）且不产生备份。
      runSync(dir)
      const manifestPath = join(dir, 'install-manifest.json')
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        files: Record<string, { sha256: string; size: number }>
      }
      assert.ok(manifest.files['pricing.json'], 'install manifest should include pricing.json')
      assert.equal(backupsIn(dir).length, 0)

      // 未改动的再次同步：不应产生备份。
      runSync(dir)
      assert.equal(backupsIn(dir).length, 0)

      // 用户手工改 pricing.json 后同步：先备份用户版本，再覆盖回官方版本。
      const userContent = '{"note":"user custom pricing","models":{}}\n'
      writeFileSync(join(dir, 'pricing.json'), userContent)
      const output = runSync(dir)
      assert.ok(output.includes('pricing.json.bak-'), `expected backup notice, got: ${output}`)
      const backups = backupsIn(dir)
      assert.equal(backups.length, 1)
      assert.match(backups[0], /^pricing\.json\.bak-\d{17}(-\d+)?$/)
      assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), userContent)

      const official = readFileSync(join(repo, 'pricing.json'), 'utf8')
      assert.equal(readFileSync(join(dir, 'pricing.json'), 'utf8'), official)
      const rebuilt = JSON.parse(readFileSync(manifestPath, 'utf8')) as typeof manifest
      assert.equal(rebuilt.files['pricing.json'].sha256, manifest.files['pricing.json'].sha256)

      // 旧清单没有 pricing.json 条目（无法证明是官方版本）：本地已有 pricing.json 时仍先备份再覆盖。
      const oldManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as typeof manifest
      delete oldManifest.files['pricing.json']
      writeFileSync(manifestPath, JSON.stringify(oldManifest, null, 2) + '\n')
      const oldManifestUserContent = '{"note":"user pricing under old manifest","models":{}}\n'
      writeFileSync(join(dir, 'pricing.json'), oldManifestUserContent)
      const beforeOldManifest = backupsIn(dir).length
      runSync(dir)
      const afterOldManifest = backupsIn(dir)
      assert.equal(afterOldManifest.length, beforeOldManifest + 1, 'old manifest without pricing.json should still back up')
      assert.equal(readFileSync(join(dir, afterOldManifest.at(-1)!), 'utf8'), oldManifestUserContent)
      assert.equal(readFileSync(join(dir, 'pricing.json'), 'utf8'), official)

      // 同一毫秒备份名已存在时走 -1 计数器分支（用环境变量固定 17 位时间戳复现）。
      const fixedStamp = '20261231235959999'
      const firstPath = `pricing.json.bak-${fixedStamp}`
      writeFileSync(join(dir, firstPath), 'pre-existing backup\n')
      const collisionUserContent = '{"note":"user pricing for collision","models":{}}\n'
      writeFileSync(join(dir, 'pricing.json'), collisionUserContent)
      runSync(dir, { ZHIXU_LING_SYNC_BACKUP_STAMP: fixedStamp })
      const secondPath = `pricing.json.bak-${fixedStamp}-1`
      assert.equal(readFileSync(join(dir, secondPath), 'utf8'), collisionUserContent)
      assert.equal(readFileSync(join(dir, firstPath), 'utf8'), 'pre-existing backup\n')
      assert.equal(readFileSync(join(dir, 'pricing.json'), 'utf8'), official)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test(
  'sync-installed.ps1 validates -WaitForIdle combinations before touching processes',
  { skip: process.platform !== 'win32' },
  () => {
    const installDir = mkdtempSync(join(tmpdir(), 'zhixu-sync-preflight-'))
    try {
      writeFileSync(join(installDir, 'zhixu-ling.exe'), 'placeholder\n')
      const runExpectError = (extraArgs: string[]): { stderr?: string; message: string } => {
        try {
          execFileSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-File',
              script,
              '-InstallDir',
              installDir,
              '-NoBuild',
              ...extraArgs,
            ],
            { cwd: repo, encoding: 'utf8', timeout: 30_000 },
          )
          throw new Error('expected sync-installed.ps1 to fail')
        } catch (error) {
          return error as { stderr?: string; message: string }
        }
      }

      const requiresRestart = runExpectError(['-WaitForIdle'])
      assert.match(
        `${requiresRestart.message}\n${requiresRestart.stderr ?? ''}`,
        /-WaitForIdle[\s\S]*(-Restart|-GatewayOnly)/,
      )

      const webOnlyConflict = runExpectError(['-WebOnly', '-WaitForIdle', '-NoReload'])
      assert.match(
        `${webOnlyConflict.message}\n${webOnlyConflict.stderr ?? ''}`,
        /-WebOnly[\s\S]*-WaitForIdle|-WaitForIdle[\s\S]*-WebOnly/,
      )
    } finally {
      rmSync(installDir, { recursive: true, force: true })
    }
  },
)

test(
  'sync-installed.ps1 -GatewayOnly -NoReload mirrors gateway runtime files without restarting the shell',
  { skip: process.platform !== 'win32' },
  () => {
    const installDir = mkdtempSync(join(tmpdir(), 'zhixu-sync-gateway-only-'))
    const userRoot = mkdtempSync(join(tmpdir(), 'zhixu-sync-gateway-user-'))
    try {
      writeFileSync(join(installDir, 'zhixu-ling.exe'), 'placeholder\n')
      const output = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          script,
          '-InstallDir',
          installDir,
          '-GatewayOnly',
          '-NoReload',
          '-UserRoot',
          userRoot,
        ],
        { cwd: repo, encoding: 'utf8', timeout: 120_000, env: { ...process.env } },
      )
      assert.match(output, /\[gateway-only\]/)
      assert.equal(existsSync(join(installDir, 'src', 'server.ts')), true)
      assert.equal(existsSync(join(installDir, 'scripts', 'restart-gateway.mjs')), true)
      assert.equal(existsSync(join(installDir, 'web', 'index.html')), true)
      assert.equal(existsSync(join(installDir, 'docs', 'MAP.md')), true)
      const manifest = JSON.parse(readFileSync(join(installDir, 'install-manifest.json'), 'utf8')) as {
        files: Record<string, unknown>
      }
      assert.ok(manifest.files['src/server.ts'])
      assert.ok(manifest.files['scripts/restart-gateway.mjs'])
      assert.ok(manifest.files['web/index.html'])
    } finally {
      rmSync(installDir, { recursive: true, force: true })
      rmSync(userRoot, { recursive: true, force: true })
    }
  },
)
