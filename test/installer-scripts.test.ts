import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scripts = join(repo, 'scripts')
const powershell = 'powershell.exe'

function ps(script: string, args: string[], expectSuccess = true): string {
  const result = spawnSync(
    powershell,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(scripts, script), ...args],
    { encoding: 'utf8', timeout: 60_000 },
  )
  if (expectSuccess && result.status !== 0) {
    throw new Error(`${script} failed (${result.status}):\n${result.stdout}\n${result.stderr}`)
  }
  if (!expectSuccess) assert.notEqual(result.status, 0, `${script} should have failed`)
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`
}

function manifest(files: Record<string, { sha256: string; size: number }>) {
  return JSON.stringify({ schemaVersion: 1, version: '0.9.4', files }, null, 2)
}

test('post-install rebuilds the manifest after NSIS injects root installer scripts', () => {
  const postInstall = readFileSync(join(scripts, 'post-install.ps1'), 'utf8')
  assert.match(postInstall, /\$manifestScript\s*=\s*Join-Path[^\n]*install-manifest\.mjs/)
  assert.match(postInstall, /&\s*\$nodeExe\s+\$manifestScript\s+build\s+\$InstallDir/)
})

test(
  'upgrade backup copies modified/extra files, handles a missing manifest entry and collision',
  { skip: process.platform !== 'win32' },
  () => {
    const root = mkdtempSync(join(tmpdir(), 'zhixu-backup-test-'))
    const install = join(root, 'app')
    const user = join(root, 'user')
    try {
      mkdirSync(join(install, 'src'), { recursive: true })
      writeFileSync(join(install, 'src', 'server.ts'), 'official')
      writeFileSync(join(install, 'pricing.json'), 'official-pricing')
      mkdirSync(join(install, 'scripts'), { recursive: true })
      writeFileSync(join(install, 'scripts', 'close-installed.ps1'), 'official-close')
      writeFileSync(join(install, 'install.ps1'), 'official-install')
      writeFileSync(join(install, 'install-manifest.json'), manifest({
        'src/server.ts': { sha256: 'OFFICIAL', size: 8 },
        'pricing.json': { sha256: 'OFFICIAL', size: 16 },
      }))

      // 清单哈希不匹配 + 新增文件：均备份；同 Stamp 连续运行使用 -1，不覆盖旧备份。
      writeFileSync(join(install, 'src', 'server.ts'), 'local-change')
      writeFileSync(join(install, 'src', 'added.ts'), 'user-added')
      const fixed = '20261219120000000'
      ps('backup-local-modifications.ps1', ['-InstallDir', install, '-UserRoot', user, '-Stamp', fixed])
      ps('backup-local-modifications.ps1', ['-InstallDir', install, '-UserRoot', user, '-Stamp', fixed])
      const first = join(user, 'install-backups', fixed, 'files')
      const second = join(user, 'install-backups', `${fixed}-1`, 'files')
      assert.equal(readFileSync(join(first, 'src', 'server.ts'), 'utf8'), 'local-change')
      assert.equal(readFileSync(join(first, 'src', 'added.ts'), 'utf8'), 'user-added')
      assert.equal(readFileSync(join(first, 'scripts', 'close-installed.ps1'), 'utf8'), 'official-close')
      assert.equal(readFileSync(join(first, 'install.ps1'), 'utf8'), 'official-install')
      assert.equal(readFileSync(join(second, 'src', 'server.ts'), 'utf8'), 'local-change')

      // 旧清单没有 pricing.json 条目时，现有 pricing.json 也视为无法确认官方版本并备份。
      writeFileSync(join(install, 'install-manifest.json'), manifest({
        'src/server.ts': { sha256: 'OFFICIAL', size: 8 },
      }))
      writeFileSync(join(install, 'pricing.json'), 'old-manifest-pricing')
      ps('backup-local-modifications.ps1', ['-InstallDir', install, '-UserRoot', user, '-Stamp', '20261219120000001'])
      assert.equal(
        readFileSync(join(user, 'install-backups', '20261219120000001', 'files', 'pricing.json'), 'utf8'),
        'old-manifest-pricing',
      )

      // 与清单一致的文件不进入备份。
      writeFileSync(join(install, 'install-manifest.json'), manifest({
        'src/server.ts': {
          sha256: createHash('sha256').update('official').digest('hex'),
          size: 8,
        },
      }))
      writeFileSync(join(install, 'src', 'server.ts'), 'official')
      rmSync(join(install, 'src', 'added.ts'), { force: true })
      rmSync(join(install, 'pricing.json'), { force: true })
      rmSync(join(install, 'scripts'), { recursive: true, force: true })
      rmSync(join(install, 'install.ps1'), { force: true })
      const output = ps('backup-local-modifications.ps1', [
        '-InstallDir', install, '-UserRoot', user, '-Stamp', '20261219120000002',
      ])
      assert.match(output, /无需备份|no changes/i)
      assert.equal(existsSync(join(user, 'install-backups', '20261219120000002')), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test(
  'post-install migrates legacy/bundled upstream config and purge refuses unsafe or unrelated roots',
  { skip: process.platform !== 'win32' },
  () => {
    const root = mkdtempSync(join(tmpdir(), 'zhixu-post-test-'))
    const install = join(root, 'app')
    const user = join(root, 'user')
    try {
      mkdirSync(install, { recursive: true })
      mkdirSync(user, { recursive: true })
      writeFileSync(join(install, 'zhixu-ling.exe'), 'exe')
      writeFileSync(join(install, 'package.json'), JSON.stringify({ version: '0.9.4' }))
      // 智灵只接智序：安装后不再把 dsh.bin 改指向安装目录自带的 DSH，也不产生配置备份。
      const config = { dsh: { version: '0.1.0-dev.1', bin: 'C:\\zhixu\\cli\\bin\\zhixu.mjs' }, port: 8787 }
      const configPath = join(user, 'config.json')
      writeFileSync(configPath, JSON.stringify(config))

      ps('post-install.ps1', ['-InstallDir', install, '-UserRoot', user])
      assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), config)
      assert.equal(readdirSync(user).some(name => name.startsWith('config.json.bak-')), false)
      const marker = JSON.parse(readFileSync(join(install, '.zhixu-ling-install.json'), 'utf8')) as { version: string }
      assert.equal(marker.version, '0.9.4')

      // 内置智序运行时：旧 DSH 路径会被迁移为包内相对入口并同步版本，其他配置保留。
      const bundledBin = 'zhixu/node_modules/@zhixu/harness/bin/zhixu.mjs'
      mkdirSync(join(install, 'zhixu', 'node_modules', '@zhixu', 'harness', 'bin'), { recursive: true })
      writeFileSync(join(install, 'zhixu', 'node_modules', '@zhixu', 'harness', 'bin', 'zhixu.mjs'), '// entry')
      writeFileSync(join(install, 'zhixu', 'runtime.json'), JSON.stringify({ version: '0.1.0' }))
      const legacyUser = join(root, 'legacy-user')
      mkdirSync(legacyUser, { recursive: true })
      writeFileSync(
        join(legacyUser, 'config.json'),
        JSON.stringify({ host: '127.0.0.1', port: 9999, dsh: { version: '0.3.0-rc.3', bin: 'dsh-tools/dsh-0.3.0-rc.3/node_modules/@deepseek-ai/dsh/bin/dsh.mjs' } }),
      )
      ps('post-install.ps1', ['-InstallDir', install, '-UserRoot', legacyUser])
      const migrated = JSON.parse(readFileSync(join(legacyUser, 'config.json'), 'utf8')) as {
        host: string
        port: number
        dsh: { version: string; bin: string }
      }
      assert.equal(migrated.host, '127.0.0.1')
      assert.equal(migrated.port, 9999)
      assert.equal(migrated.dsh.bin, bundledBin)
      assert.equal(migrated.dsh.version, '0.1.0')

      // 不像智灵数据根的目录拒绝删除；真实数据根才允许 purge。
      const unrelated = join(root, 'unrelated')
      mkdirSync(join(unrelated, 'data'), { recursive: true })
      writeFileSync(join(unrelated, 'data', 'other-app.db'), 'keep')
      ps('remove-user-data.ps1', ['-UserRoot', unrelated, '-InstallDir', install], false)
      assert.equal(readFileSync(join(unrelated, 'data', 'other-app.db'), 'utf8'), 'keep')

      // 即使放了一个空 data/ 目录，也不足以证明是智灵数据根。
      const emptyData = join(root, 'empty-data')
      mkdirSync(join(emptyData, 'data'), { recursive: true })
      ps('remove-user-data.ps1', ['-UserRoot', emptyData, '-InstallDir', install], false)
      assert.equal(existsSync(join(emptyData, 'data')), true)

      // 用户根若是安装目录的父目录，递归删除会连带删掉程序，必须拒绝。
      const parentRoot = root
      writeFileSync(join(parentRoot, 'config.json'), '{}')
      ps('remove-user-data.ps1', ['-UserRoot', parentRoot, '-InstallDir', install], false)
      assert.equal(existsSync(join(install, 'zhixu-ling.exe')), true)
      rmSync(join(parentRoot, 'config.json'), { force: true })

      ps('remove-user-data.ps1', ['-UserRoot', user, '-InstallDir', install])
      assert.equal(existsSync(user), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
