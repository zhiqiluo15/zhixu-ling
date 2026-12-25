// Recreate pnpm directory junctions recorded in junctions.json (Windows, no admin needed).
// Uses one generated cmd batch with `mklink /J` because Node's fs.symlinkSync(..., 'junction')
// can write a `\??\Global\...` substitute name on some Node builds, which Node then fails to
// treat as a link. cmd's mklink always writes a plain `\??\C:\...` reparse target.
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = process.argv[2]
if (!root) {
  console.error('usage: node ensure-links.mjs <runtimeDir>')
  process.exit(2)
}
const mapPath = join(root, 'junctions.json')
if (!existsSync(mapPath)) process.exit(0)
const links = JSON.parse(readFileSync(mapPath, 'utf8'))
const lines = ['@echo off', 'chcp 65001 >nul']
let pending = 0
for (const entry of links) {
  const link = join(root, entry.path.split('/').join('\\'))
  if (existsSync(link)) continue
  const target = join(root, entry.target.split('/').join('\\'))
  const q = p => p.replace(/%/g, '%%')
  lines.push(`mklink /J "${q(link)}" "${q(target)}"`)
  pending++
}
if (pending === 0) {
  console.log(`[ensure-links] junctions ensured: 0 (total ${links.length})`)
  process.exit(0)
}
const batch = join(root, '.ensure-links.cmd')
writeFileSync(batch, lines.join('\r\n') + '\r\n', 'utf8')
const res = spawnSync('cmd.exe', ['/d', '/c', batch], { encoding: 'utf8', windowsHide: true })
try { unlinkSync(batch) } catch {}
if (res.status !== 0) {
  console.error(`[ensure-links] mklink batch failed (exit ${res.status})`)
  if (res.stdout) console.error(res.stdout)
  if (res.stderr) console.error(res.stderr)
  process.exit(res.status || 1)
}
let missing = 0
for (const entry of links) {
  if (!existsSync(join(root, entry.path.split('/').join('\\')))) missing++
}
if (missing > 0) {
  console.error(`[ensure-links] ${missing} junctions still missing`)
  process.exit(1)
}
console.log(`[ensure-links] junctions ensured: ${pending} (total ${links.length})`)