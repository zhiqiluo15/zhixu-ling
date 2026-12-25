import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

/** Written to the app root by release packaging / sync-installed; used to detect local DIY modifications. */
export const INSTALL_MANIFEST_FILE = 'install-manifest.json'
export const INSTALL_MANIFEST_SCHEMA = 1
const FIXED_FILES = [
  'zhixu-ling.exe',
  'package.json',
  'package-lock.json',
  'pricing.json',
  'config.example.json',
  'install.ps1',
  'uninstall.ps1',
  '安装-智序之灵.cmd',
  '卸载-智序之灵.cmd',
] as const
const RUNTIME_DIRS = ['src', 'web', 'scripts'] as const

export interface ManifestFileEntry {
  sha256: string
  size: number
}

export interface InstallManifest {
  schemaVersion: typeof INSTALL_MANIFEST_SCHEMA
  version: string
  generatedAt: string
  algorithm: 'sha256'
  files: Record<string, ManifestFileEntry>
}

export interface InstallIntegrityResult {
  status: 'ok' | 'modified' | 'unverified' | 'invalid'
  modified: string[]
  missing: string[]
  extra: string[]
  manifestVersion?: string
  detail?: string
}

function sha256File(path: string): { sha256: string; size: number } {
  const data = readFileSync(path)
  return { sha256: createHash('sha256').update(data).digest('hex'), size: data.length }
}

function walkFiles(dir: string, root: string, out: string[]): void {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(abs, root, out)
    else if (entry.isFile()) out.push(relative(root, abs).split(sep).join('/'))
  }
}

/** Core program files an official update replaces. Keep in sync with backup-local-modifications.ps1. */
export function listRuntimeFiles(root: string): string[] {
  const files: string[] = []
  for (const name of FIXED_FILES) {
    if (existsSync(join(root, name))) files.push(name)
  }
  for (const dir of RUNTIME_DIRS) {
    walkFiles(join(root, dir), root, files)
  }
  return [...new Set(files)].sort()
}

function readVersion(root: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown }
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim()
  } catch {
    // version is informational for the manifest
  }
  return 'unknown'
}

export function buildInstallManifest(root: string): InstallManifest {
  const files: Record<string, ManifestFileEntry> = {}
  for (const rel of listRuntimeFiles(root)) {
    try {
      if (statSync(join(root, rel)).isFile()) files[rel] = sha256File(join(root, rel))
    } catch {
      // A file disappearing mid-scan is skipped; a later check will report it missing.
    }
  }
  return {
    schemaVersion: INSTALL_MANIFEST_SCHEMA,
    version: readVersion(root),
    generatedAt: new Date().toISOString(),
    algorithm: 'sha256',
    files,
  }
}

export function writeInstallManifest(root: string): InstallManifest {
  const manifest = buildInstallManifest(root)
  writeFileSync(join(root, INSTALL_MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return manifest
}

/**
 * Compare the current program files against install-manifest.json.
 * `unverified` = no manifest (dev checkout / older install); `invalid` = unreadable/corrupt manifest.
 */
export function checkInstallIntegrity(root: string): InstallIntegrityResult {
  const empty = { modified: [], missing: [], extra: [] }
  const manifestPath = join(root, INSTALL_MANIFEST_FILE)
  if (!existsSync(manifestPath)) {
    return { status: 'unverified', ...empty, detail: `${INSTALL_MANIFEST_FILE} not found` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return { status: 'invalid', ...empty, detail: `manifest unreadable: ${String(error)}` }
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    (parsed as { schemaVersion?: unknown }).schemaVersion !== INSTALL_MANIFEST_SCHEMA ||
    typeof (parsed as { files?: unknown }).files !== 'object' ||
    (parsed as { files?: unknown }).files === null
  ) {
    return { status: 'invalid', ...empty, detail: 'manifest schema mismatch' }
  }
  const manifest = parsed as InstallManifest
  const current = new Set(listRuntimeFiles(root))
  const modified: string[] = []
  const missing: string[] = []
  const extra: string[] = []
  for (const [rel, expected] of Object.entries(manifest.files)) {
    if (!current.has(rel)) {
      missing.push(rel)
      continue
    }
    try {
      const actual = sha256File(join(root, rel))
      if (actual.sha256 !== expected.sha256 || actual.size !== expected.size) modified.push(rel)
    } catch {
      missing.push(rel)
    }
    current.delete(rel)
  }
  for (const rel of current) extra.push(rel)
  modified.sort()
  missing.sort()
  extra.sort()
  const status = modified.length || missing.length || extra.length ? 'modified' : 'ok'
  return { status, modified, missing, extra, manifestVersion: manifest.version }
}
