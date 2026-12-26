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

/** Top-level `## N.` section text from docs/MAP.md, so checks assert section ownership rather than any mention anywhere. */
function section(number: number): string {
  const start = MAP.search(new RegExp(`^## ${number}\\.`, 'm'))
  assert.ok(start >= 0, `docs/MAP.md 缺少 §${number}`)
  const rest = MAP.slice(start)
  const next = rest.slice(1).search(/^## \d+\./m)
  return next >= 0 ? rest.slice(0, next + 1) : rest
}

/** Only markdown table rows of a section (used for §4 so a key mentioned only in prose does not count as registered). */
function tableRows(sectionText: string): string {
  return sectionText.split(/\r?\n/).filter(line => line.startsWith('|')).join('\n')
}

function missingFrom(text: string, names: readonly string[]): string[] {
  return [...new Set(names)].filter(name => !text.includes(name)).sort()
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

inventoryTest('MAP §8 documents every source module (core + features) and desktop file', () => {
  const core = readdirSync(join(ROOT, 'src'), { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
    .map(entry => entry.name)
  const featureFiles = basenames(walk('src/features', rel => rel.endsWith('.ts')))
  const desktop = basenames(walk('desktop', rel => /\.(rs|ps1)$/.test(rel)))
  assert.deepEqual(
    missingFrom(section(8), [...core, ...featureFiles, ...desktop]),
    [],
    '以下 src 模块 / 桌面文件未在 docs/MAP.md §8 登记',
  )
})

inventoryTest('MAP §14 tests, §5 scripts, §9 web features and npm scripts are documented in their sections', () => {
  const tests = basenames(walk('test', rel => rel.endsWith('.test.ts')))
  assert.deepEqual(missingFrom(section(14), tests), [], '以下测试文件未在 docs/MAP.md §14 登记')

  const scripts = basenames(walk('scripts', rel => /\.(mjs|ps1)$/.test(rel)))
  assert.deepEqual(missingFrom(section(5), scripts), [], '以下 scripts 未在 docs/MAP.md §5 登记')

  const webFeatures = basenames(walk('web/features', rel => /\.(js|css)$/.test(rel)))
  assert.deepEqual(missingFrom(section(9), webFeatures), [], '以下 web/features 文件未在 docs/MAP.md §9 登记')

  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }
  const npmDocs = section(3) + section(5) + section(14)
  const missingScripts = Object.keys(pkg.scripts ?? {})
    .filter(name => !npmDocs.includes(`npm run ${name}`) && !npmDocs.includes(`npm ${name}`))
    .sort()
  assert.deepEqual(missingScripts, [], '以下 npm scripts 未在 docs/MAP.md §3/§5/§14 登记')
})

inventoryTest('MAP §11 documents every WS/HTTP protocol entry', () => {
  const s11 = section(11)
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
  assert.deepEqual(
    missingFrom(s11, [...coreMethods, ...featureMethods, ...routes]),
    [],
    '以下 WS 方法/HTTP 路由未在 docs/MAP.md §11 登记',
  )
})

inventoryTest('MAP §4 config table documents every config key (core + features)', () => {
  const config = readFileSync(join(ROOT, 'src', 'config.ts'), 'utf8')
  const start = config.indexOf('const CONFIG_KEYS = new Set([')
  const end = config.indexOf('])', start)
  assert.ok(start >= 0 && end > start, 'config.ts 中找不到 CONFIG_KEYS')
  const coreKeys = [...config.slice(start, end).matchAll(/'([A-Za-z0-9_]+)'/g)].map(match => match[1])
  const featureKeys = features.flatMap(feature => [...(feature.config?.keys ?? [])])
  assert.deepEqual(
    missingFrom(tableRows(section(4)), [...coreKeys, ...featureKeys]),
    [],
    '以下配置键未在 docs/MAP.md §4 配置表登记',
  )
})
