import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadFeatures } from '../src/features.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MAP = readFileSync(join(ROOT, 'docs', 'MAP.md'), 'utf8')
const PUBLIC_TREE = !existsSync(join(ROOT, 'src', 'features'))
const STRICT_PUBLIC = process.env.ZHIXU_MAP_STRICT_PUBLIC === '1'
const SKIP_INVENTORY = PUBLIC_TREE && !STRICT_PUBLIC
const features = await loadFeatures()

const SKIP_DIR_NAMES = new Set(['node_modules', 'data', 'release', 'fixtures', 'target', 'gen', 'icons'])

function walk(relDir: string, accept: (rel: string) => boolean): string[] {
  const out: string[] = []
  const visit = (dirAbs: string): void => {
    for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) continue
        visit(join(dirAbs, entry.name))
      } else {
        const rel = relative(ROOT, join(dirAbs, entry.name)).split(sep).join('/')
        if (accept(rel)) out.push(rel)
      }
    }
  }
  const root = join(ROOT, relDir)
  if (existsSync(root)) visit(root)
  return out
}

function basenames(files: readonly string[]): string[] {
  return files.map(file => file.split('/').pop() as string)
}

function missingFromMap(names: readonly string[]): string[] {
  return [...new Set(names)].filter(name => !MAP.includes(name)).sort()
}

function inventoryTest(name: string, body: () => void): void {
  test(name, SKIP_INVENTORY ? { skip: '公开树文档是发版快照；刷新后设 ZHIXU_MAP_STRICT_PUBLIC=1 强制校验' } : {}, body)
}

test('MAP relative links resolve to files in this tree', () => {
  const stripped = MAP.replace(/```[\s\S]*?```/g, '')
  const links = [...stripped.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map(match => match[1])
  const missing: string[] = []
  for (const raw of links) {
    if (/^(https?:|mailto:|#)/.test(raw)) continue
    const target = raw.split('#')[0]
    if (!target) continue
    const decoded = decodeURIComponent(target)
    if (!existsSync(resolve(ROOT, 'docs', decoded))) missing.push(raw)
  }
  assert.deepEqual([...new Set(missing)].sort(), [], 'docs/MAP.md 中以下相对链接目标不存在')
})

inventoryTest('MAP documents every source module (core + features)', () => {
  const core = readdirSync(join(ROOT, 'src'), { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
    .map(entry => entry.name)
  const featureFiles = basenames(walk('src/features', rel => rel.endsWith('.ts')))
  assert.deepEqual(
    missingFromMap([...core, ...featureFiles]),
    [],
    '以下 src 模块未在 docs/MAP.md 登记（核心 §8 模块表 / 特性 §16）',
  )
})

inventoryTest('MAP documents every test, script, web feature and desktop file', () => {
  const names = [
    ...basenames(walk('test', rel => rel.endsWith('.test.ts'))),
    ...basenames(walk('scripts', rel => /\.(mjs|ps1)$/.test(rel))),
    ...basenames(walk('web/features', rel => /\.(js|css)$/.test(rel))),
    ...basenames(walk('desktop', rel => /\.(rs|ps1)$/.test(rel))),
  ]
  assert.deepEqual(
    missingFromMap(names),
    [],
    '以下文件未在 docs/MAP.md 登记（测试 §14 / 脚本 §5 / 前端与桌面 §8/§9）',
  )
})

inventoryTest('MAP documents every WS/HTTP protocol entry', () => {
  const protocol = readFileSync(join(ROOT, 'src', 'protocol.ts'), 'utf8')
  const start = protocol.indexOf('export type ClientMessage')
  const end = protocol.indexOf('export type NormalizedEvent')
  assert.ok(start >= 0 && end > start, 'protocol.ts 中找不到 ClientMessage/NormalizedEvent')
  const coreMethods = [...protocol.slice(start, end).matchAll(/type:\s*'([^']+)'/g)].map(match => match[1])
  const featureMethods = features.flatMap(feature => Object.keys(feature.gateway?.wsHandlers ?? {}))

  const server = readFileSync(join(ROOT, 'src', 'server.ts'), 'utf8')
  const routes = [
    ...[...server.matchAll(/url\.pathname\s*===\s*'([^']+)'/g)].map(match => match[1]),
    ...[...server.matchAll(/url\.pathname\.startsWith\('([^']+)'\)/g)].map(match => match[1]),
    ...features.flatMap(feature => (feature.gateway?.http ?? []).map(route => route.path)),
  ]
  const missing = [...new Set([...coreMethods, ...featureMethods, ...routes])]
    .filter(name => !MAP.includes(name))
    .sort()
  assert.deepEqual(missing, [], '以下 WS 方法/HTTP 路由未在 docs/MAP.md 登记（§6.1/§8，特性见 §16）')
})

inventoryTest('MAP documents every config key (core + features)', () => {
  const config = readFileSync(join(ROOT, 'src', 'config.ts'), 'utf8')
  const start = config.indexOf('const CONFIG_KEYS = new Set([')
  const end = config.indexOf('])', start)
  assert.ok(start >= 0 && end > start, 'config.ts 中找不到 CONFIG_KEYS')
  const coreKeys = [...config.slice(start, end).matchAll(/'([A-Za-z0-9_]+)'/g)].map(match => match[1])
  const featureKeys = features.flatMap(feature => [...(feature.config?.keys ?? [])])
  assert.deepEqual(
    missingFromMap([...coreKeys, ...featureKeys]),
    [],
    '以下配置键未在 docs/MAP.md §4 登记',
  )
})
