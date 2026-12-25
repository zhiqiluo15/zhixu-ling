import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { restrictDataDirAcl } from '../src/data-acl.ts'

test(
  'restrictDataDirAcl removes inherited Users access and re-inherits existing children',
  { skip: process.platform !== 'win32' },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'zhixu-acl-'))
    try {
      mkdirSync(join(dir, 'sessions', 'sub'), { recursive: true })
      writeFileSync(join(dir, 'sessions', 'sub', 'events.jsonl'), '{}\n')
      writeFileSync(join(dir, 'token'), 'secret\n')
      assert.equal(restrictDataDirAcl(dir), 'restricted')

      const out = spawnSync('icacls', [dir, '/T'], { encoding: 'utf8', windowsHide: true })
      assert.equal(out.status, 0, out.stderr)
      const text = out.stdout
      assert.ok(!text.includes('BUILTIN\\Users'), `Users must lose access:\n${text}`)
      assert.ok(!text.includes('Authenticated Users'), `Authenticated Users must lose access:\n${text}`)
      assert.ok(text.includes('NT AUTHORITY\\SYSTEM'))
      assert.ok(text.includes('BUILTIN\\Administrators'))

      // Files created after tightening inherit the restricted ACL from their directory.
      writeFileSync(join(dir, 'sessions', 'new.txt'), 'x')
      const newFile = spawnSync('icacls', [join(dir, 'sessions', 'new.txt')], { encoding: 'utf8', windowsHide: true })
      assert.ok(!newFile.stdout.includes('BUILTIN\\Users'), `new files must inherit restricted ACL:\n${newFile.stdout}`)
      assert.ok(newFile.stdout.includes('NT AUTHORITY\\SYSTEM'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
