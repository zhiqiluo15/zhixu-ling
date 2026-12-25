import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, mkdirSync, rmSync, utimesSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const script = join(import.meta.dirname, '..', 'scripts', 'backup-user-data.ps1')

function runBackup(args: string[]): string {
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
    { encoding: 'utf8', timeout: 90_000 },
  )
  if (result.status !== 0) {
    throw new Error(`backup-user-data.ps1 failed (${result.status}):\n${result.stdout}\n${result.stderr}`)
  }
  return result.stdout
}

test(
  'user-data backup zips irreplaceable files, excludes caches/logs, writes sha256 and manifest',
  { skip: process.platform !== 'win32' },
  () => {
    const root = mkdtempSync(join(tmpdir(), 'zhixu-backup-user-'))
    const userRoot = join(root, 'user')
    const backupDir = join(root, 'backups')
    const extractDir = join(root, 'extract')
    try {
      // Irreplaceable user data.
      mkdirSync(join(userRoot, 'data', 'sessions', 'uuid-1'), { recursive: true })
      writeFileSync(join(userRoot, 'config.json'), JSON.stringify({ port: 8787, exportDir: 'E:/exports' }))
      writeFileSync(join(userRoot, 'data', 'credentials.env'), 'DEEPSEEK_API_KEY=test')
      writeFileSync(join(userRoot, 'data', 'sessions', 'uuid-1', 'meta.json'), JSON.stringify({ id: 'uuid-1', title: 't' }))
      writeFileSync(join(userRoot, 'data', 'sessions', 'uuid-1', 'events.jsonl'), '{"seq":1}\n')
      writeFileSync(join(userRoot, 'github-recovery-codes.txt'), 'codes')
      // Regenerable caches/logs that must be excluded by default.
      writeFileSync(join(userRoot, 'data', 'desktop-shell.log'), 'huge log')
      mkdirSync(join(userRoot, 'data', 'webview2', 'EBWebView'), { recursive: true })
      writeFileSync(join(userRoot, 'data', 'webview2', 'EBWebView', 'cache.bin'), 'cache')
      mkdirSync(join(userRoot, 'data', 'upstream-tmp', 'profile', 'Cache'), { recursive: true })
      writeFileSync(join(userRoot, 'data', 'upstream-tmp', 'profile', 'Cache', 'd'), 'tmp')

      const stamp = '20261224-030000'
      const out = runBackup(['-UserRoot', userRoot, '-BackupDir', backupDir, '-Stamp', stamp, '-Keep', '0'])
      assert.match(out, /BACKUP_OK /)

      const zipName = `zhixu-ling-user-backup-${stamp}.zip`
      const zipPath = join(backupDir, zipName)
      assert.ok(existsSync(zipPath), 'zip created')

      // SHA256 sidecar matches the actual archive.
      const sidecar = readFileSync(`${zipPath}.sha256.txt`, 'utf8')
      const expectedHash = createHash('sha256').update(readFileSync(zipPath)).digest('hex').toUpperCase()
      assert.ok(sidecar.startsWith(expectedHash), `sidecar hash mismatch: ${sidecar.slice(0, 80)}`)
      assert.match(sidecar, new RegExp(zipName.replace(/\./g, '\\.')))

      // Extract and inspect the archive layout. Use system tar.exe (bsdtar)
      // instead of Expand-Archive: a powershell.exe launched from PowerShell 7
      // inherits the PS7 PSModulePath, making 5.1 load an incompatible Archive
      // module that fails to extract while still exiting 0.
      mkdirSync(extractDir, { recursive: true })
      const unzip = spawnSync('tar.exe', ['-xf', zipPath, '-C', extractDir], { encoding: 'utf8', timeout: 60_000 })
      assert.equal(unzip.status, 0, unzip.stderr || unzip.stdout)
      const base = join(extractDir, 'zhixu-ling-user')
      assert.equal(readFileSync(join(base, 'config.json'), 'utf8').includes('8787'), true)
      assert.equal(readFileSync(join(base, 'data', 'credentials.env'), 'utf8'), 'DEEPSEEK_API_KEY=test')
      assert.equal(readFileSync(join(base, 'data', 'sessions', 'uuid-1', 'events.jsonl'), 'utf8'), '{"seq":1}\n')
      assert.equal(readFileSync(join(base, 'github-recovery-codes.txt'), 'utf8'), 'codes')
      assert.equal(existsSync(join(base, 'data', 'desktop-shell.log')), false, 'logs excluded')
      assert.equal(existsSync(join(base, 'data', 'webview2')), false, 'webview2 cache excluded')
      assert.equal(existsSync(join(base, 'data', 'upstream-tmp')), false, 'upstream-tmp excluded')
      const manifest = JSON.parse(readFileSync(join(base, 'backup-manifest.json'), 'utf8'))
      assert.equal(manifest.kind, 'zhixu-ling-user-backup')
      assert.equal(manifest.entries >= 5, true)
      assert.equal(manifest.cachesIncluded, false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test(
  'backup refuses an output directory nested inside the user root (no recursive archives)',
  { skip: process.platform !== 'win32' },
  () => {
    const root = mkdtempSync(join(tmpdir(), 'zhixu-backup-guard-'))
    const userRoot = join(root, 'user')
    const nestedBackupDir = join(userRoot, 'backups')
    mkdirSync(nestedBackupDir, { recursive: true })
    writeFileSync(join(userRoot, 'marker.txt'), 'x')
    try {
      assert.throws(
        () => runBackup(['-UserRoot', userRoot, '-BackupDir', nestedBackupDir, '-Stamp', 'guard1']),
        /cannot be inside|不能位于/i,
      )
      assert.equal(existsSync(join(nestedBackupDir, 'zhixu-ling-user-backup-guard1.zip')), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test(
  'backup rotation keeps only the newest N archives and removes their sidecars',
  { skip: process.platform !== 'win32' },
  () => {
    const root = mkdtempSync(join(tmpdir(), 'zhixu-backup-rotate-'))
    const userRoot = join(root, 'user')
    const backupDir = join(root, 'backups')
    mkdirSync(userRoot, { recursive: true })
    mkdirSync(backupDir, { recursive: true })
    writeFileSync(join(userRoot, 'marker.txt'), 'x')
    try {
      const oldStamps = ['20200101-000001', '20200102-000002', '20200103-000003']
      oldStamps.forEach((stamp, i) => {
        const name = `zhixu-ling-user-backup-${stamp}.zip`
        const p = join(backupDir, name)
        writeFileSync(p, `old-${i}`)
        writeFileSync(`${p}.sha256.txt`, 'OLD')
        const when = new Date(Date.UTC(2020, 0, 1 + i, 0, 0, 0))
        utimesSync(p, when, when)
        utimesSync(`${p}.sha256.txt`, when, when)
      })

      runBackup(['-UserRoot', userRoot, '-BackupDir', backupDir, '-Stamp', '20261224-030500', '-Keep', '2'])

      const remaining = readdirSync(backupDir).filter(n => n.endsWith('.zip')).sort()
      assert.deepEqual(remaining, [
        'zhixu-ling-user-backup-20200103-000003.zip',
        'zhixu-ling-user-backup-20261224-030500.zip',
      ])
      assert.equal(existsSync(join(backupDir, 'zhixu-ling-user-backup-20200101-000001.zip')), false)
      assert.equal(existsSync(join(backupDir, 'zhixu-ling-user-backup-20200101-000001.zip.sha256.txt')), false)
      assert.equal(existsSync(join(backupDir, 'zhixu-ling-user-backup-20200103-000003.zip.sha256.txt')), true)
      assert.equal(existsSync(join(backupDir, 'zhixu-ling-user-backup-20261224-030500.zip.sha256.txt')), true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
