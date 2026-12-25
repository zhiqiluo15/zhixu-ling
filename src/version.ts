import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Application/code root (repo or install dir): src/, web/, zhixu/ (bundled runtime in release), desktop/. */
export const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 当前程序版本（取程序根 package.json 的 version）。 */
export function resolveAppVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(APP_ROOT, 'package.json'), 'utf8')) as { version?: unknown }
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim()
  } catch {
    // 读取失败时退回占位版本，身份卡仍然可用。
  }
  return '未知版本'
}

