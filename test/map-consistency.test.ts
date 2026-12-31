import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { startGateway } from './helpers.ts'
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

test('MAP §2 matches the source tree and discovered plugins, not a historic file count', () => {
  const files = walk('src', name => name.endsWith('.ts'))
  const top = files.filter(name => /^src\/[^/]+$/.test(name))
  const plugins = files.filter(name => name.startsWith('src/features/'))
  const expected = [top.length, plugins.length, features.length, files.length, walk('test', name => name.endsWith('.test.ts')).length]
  const row = section(2).split(/\r?\n/).find(line => line.startsWith('| 当前清点 |'))
  assert.ok(row, '§2 缺少当前清点行：顶层 TS / 特性 TS / 特性数 / TS 合计 / 测试文件')
  assert.deepEqual(row.split('|').slice(2, -1).map(Number), expected)
})

test('runtime in MAP §12 and public setup instructions matches the vendored artifact', () => {
  const setup = readFileSync(join(ROOT, 'scripts/setup.mjs'), 'utf8')
  const commit = setup.match(/const RUNTIME_COMMIT = '([a-f0-9]+)'/)?.[1]
  assert.ok(commit, '找不到 setup 的运行时版本')
  const tar = 'zhixu-runtime-' + commit + '.tar.gz'
  assert.ok(existsSync(join(ROOT, 'vendor', tar)), tar)
  assert.ok(section(12).includes('当前内置运行时：`' + commit + '`'), '§12 运行时与 setup 不符')
  for (const file of ['README.md', 'NOTICE.md']) {
    const doc = readFileSync(join(ROOT, file), 'utf8')
    const refs = [...doc.matchAll(/vendor\/(zhixu-runtime-[a-f0-9]+\.tar\.gz)/g)]
    assert.deepEqual([...new Set(refs.map(m => m[1]))], [tar], file)
  }
})

test('public version labels must agree with package or release manifest when stated', () => {
  const read = (name: string) => readFileSync(join(ROOT, name), 'utf8')
  const readme = read('README.md')
  for (const [label, file] of [['主干版本', 'package.json'], ['当前版本', 'updates.json']]) {
    const version = JSON.parse(read(file)).version
    const refs = [...readme.matchAll(new RegExp(label + '\\s*`v?([\\d.]+)`', 'g'))]
    for (const ref of refs) assert.equal(ref[1], version, label)
    assert.ok(readme.includes('](' + file + ')'), 'README 应直接链接 ' + file)
  }
})

test('docs that state the latest release agree with updates.json', () => {
  const version = JSON.parse(readFileSync(join(ROOT, 'updates.json'), 'utf8')).version
  for (const file of ['docs/OPERATIONS.md', 'docs/MAP.md', 'README.md', 'NOTICE.md']) {
    const doc = readFileSync(join(ROOT, file), 'utf8')
    for (const ref of doc.matchAll(/最新 Release 为 `v([\d.]+)`/g)) assert.equal(ref[1], version, file)
  }
})

test('MAP knowledge startup contract is observable before the first knowledge request', async () => {
  const env = await startGateway({
    knowledgeAutoDistill: false,
    knowledgeEmbeddings: { enabled: false, baseUrl: 'http://127.0.0.1:11434', model: 'unused' },
  }, { knowledgeEmbeddings: undefined })
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    const opened = existsSync(join(env.dataDir, 'knowledge', 'knowledge.db'))
    const claim = section(2).match(/知识索引初始化：`(启动时|首次请求时)`/)?.[1]
    assert.equal(claim, opened ? '启动时' : '首次请求时', '关掉向量和自动沉淀后，实际索引初始化时机与 §2 不符')
    assert.ok(opened, '如有意改为按需初始化，请同步调整契约和首次请求的验证')
  } finally {
    await env.cleanup()
  }
})

test('rebuild patch covers exactly the registered frozen-base paths', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'zhixu/upstream-patches.json'), 'utf8'))
  const paths = new Set([
    ...Object.keys(manifest.patches),
    ...Object.keys(manifest.supportFiles),
    ...manifest.snapshotExpected.files as string[],
  ])
  const patch = readFileSync(join(ROOT, 'zhixu/upstream-baseline.patch'), 'utf8')
  const targets = [...patch.matchAll(/^diff --git a\/(.+) b\/\1\r?$/gm)].map(m => m[1])
  assert.equal(targets.length, patch.match(/^diff --git /gm)?.length, '存在改名或未识别路径，需复核导出')
  assert.deepEqual(targets.sort(), [...paths].sort(), '补丁文件集合与登记不符；按 OPERATIONS §2.0 重新导出并验证')
})
