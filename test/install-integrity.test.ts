import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildInstallManifest,
  checkInstallIntegrity,
  INSTALL_MANIFEST_FILE,
  writeInstallManifest,
} from '../src/install-integrity.ts'

function makeApp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-integrity-'))
  writeFileSync(join(dir, 'package.json'), '{"name":"zhixu-ling","version":"0.9.3"}\n')
  writeFileSync(join(dir, 'zhixu-ling.exe'), 'fake-exe\n')
  writeFileSync(join(dir, 'pricing.json'), '{"note":"official","models":{}}\n')
  mkdirSync(join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, 'web'), { recursive: true })
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  writeFileSync(join(dir, 'src', 'main.ts'), 'console.log(1)\n')
  writeFileSync(join(dir, 'web', 'index.html'), '<html></html>\n')
  writeFileSync(join(dir, 'scripts', 'close-installed.ps1'), '# official close script\n')
  writeFileSync(join(dir, 'install.ps1'), '# official installer wrapper\n')
  mkdirSync(join(dir, 'docs'), { recursive: true })
  writeFileSync(join(dir, 'docs', 'README.md'), 'docs are not runtime files\n')
  return dir
}

test('install manifest covers runtime files and reports ok for an untouched install', () => {
  const dir = makeApp()
  try {
    const manifest = buildInstallManifest(dir)
    assert.equal(manifest.version, '0.9.3')
    assert.deepEqual(Object.keys(manifest.files).sort(), [
      'install.ps1', 'package.json', 'pricing.json', 'scripts/close-installed.ps1',
      'src/main.ts', 'web/index.html', 'zhixu-ling.exe',
    ])
    assert.equal(checkInstallIntegrity(dir).status, 'unverified')

    writeInstallManifest(dir)
    const result = checkInstallIntegrity(dir)
    assert.equal(result.status, 'ok')
    assert.deepEqual(result.modified, [])
    assert.deepEqual(result.missing, [])
    assert.deepEqual(result.extra, [])
    assert.equal(result.manifestVersion, '0.9.3')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('install integrity detects modified, missing, added and corrupt manifests', () => {
  const dir = makeApp()
  try {
    writeInstallManifest(dir)
    assert.equal(checkInstallIntegrity(dir).status, 'ok')

    writeFileSync(join(dir, 'src', 'main.ts'), 'console.log(2)\n')
    const modified = checkInstallIntegrity(dir)
    assert.equal(modified.status, 'modified')
    assert.deepEqual(modified.modified, ['src/main.ts'])

    writeFileSync(join(dir, 'src', 'main.ts'), 'console.log(1)\n')
    writeFileSync(join(dir, 'pricing.json'), '{"note":"user-edited","models":{}}\n')
    const modifiedPricing = checkInstallIntegrity(dir)
    assert.equal(modifiedPricing.status, 'modified')
    assert.deepEqual(modifiedPricing.modified, ['pricing.json'])

    writeFileSync(join(dir, 'pricing.json'), '{"note":"official","models":{}}\n')
    unlinkSync(join(dir, 'web', 'index.html'))
    const missing = checkInstallIntegrity(dir)
    assert.equal(missing.status, 'modified')
    assert.deepEqual(missing.missing, ['web/index.html'])

    writeFileSync(join(dir, 'web', 'index.html'), '<html></html>\n')
    writeFileSync(join(dir, 'src', 'diy.ts'), '// added by user\n')
    const extra = checkInstallIntegrity(dir)
    assert.equal(extra.status, 'modified')
    assert.deepEqual(extra.extra, ['src/diy.ts'])

    unlinkSync(join(dir, 'src', 'diy.ts'))
    unlinkSync(join(dir, 'pricing.json'))
    const missingPricing = checkInstallIntegrity(dir)
    assert.equal(missingPricing.status, 'modified')
    assert.deepEqual(missingPricing.missing, ['pricing.json'])

    writeFileSync(join(dir, INSTALL_MANIFEST_FILE), '{broken')
    assert.equal(checkInstallIntegrity(dir).status, 'invalid')
    writeFileSync(join(dir, INSTALL_MANIFEST_FILE), '{"schemaVersion":99,"files":{}}')
    assert.equal(checkInstallIntegrity(dir).status, 'invalid')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
