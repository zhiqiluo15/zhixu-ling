import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const web = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8')

test('frontend consumes backend-owned model alias/provider contracts instead of copying them', () => {
  assert.doesNotMatch(web, /MODEL_ID_ALIASES\s*[:=]\s*\{/, '前端不得再复制一份 MODEL_ID_ALIASES 映射')
  assert.doesNotMatch(web, /deepseek-v4-flash/, '旧模型别名应由 hello.modelAliases 下发并在后端归一化')
  for (const routeId of [
    'deepseek-official',
    'minimax-cn',
    'zai-coding-cn',
    'moonshotai-cn',
    'tencent-tokenhub',
  ]) {
    assert.equal(web.includes(routeId), false, `前端不应硬编码上游 provider 路由 ${routeId}`)
  }
  assert.match(web, /modelAliases:\s*\{\}/)
  assert.match(web, /msg\.modelAliases/)
  assert.match(web, /state\.modelAliases\[model\]/)
})

test('dead risk field, HTML injection and obsolete DSH product copy do not return', () => {
  assert.doesNotMatch(web, /\breq\.risk\b/, 'req.risk 已删除，不应残留死代码')
  assert.doesNotMatch(web, /\.innerHTML\s*=/, '前端渲染继续使用 DOM API/textContent，避免 XSS 面')

  const dshLines = web
    .split(/\r?\n/)
    .map((text, index) => ({ text, line: index + 1 }))
    .filter(({ text }) => /dsh/i.test(text))
  assert.equal(dshLines.length > 0, true, '应保留旧版本地存储键迁移；若彻底放弃迁移请同步更新本测试')
  assert.ok(
    dshLines.every(({ text }) => /dsh-shell\.(current|workspace)/.test(text)),
    'web/index.html 中仅允许旧 localStorage 迁移键包含 DSH 兼容字面量',
  )
  assert.equal((web.match(/dsh-shell\.(current|workspace)/g) ?? []).length, 2)
})

test('static element id references are not dead leftovers', () => {
  const staticIds = new Set([...web.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]))
  const referencedIds = [...web.matchAll(/\$\('([A-Za-z0-9_-]+)'\)/g)].map(match => match[1])
  // These nodes are intentionally created by render functions rather than present in static HTML.
  const dynamicIds = new Set(['pending-indicator', 'pending-elapsed', 'approval-countdown'])
  const missing = [...new Set(referencedIds)].filter(id => !staticIds.has(id) && !dynamicIds.has(id))
  assert.deepEqual(missing, [], `以下 \$('id') 在静态 HTML 与已知动态节点中都不存在：${missing.join(', ')}`)
  assert.doesNotMatch(web, /\$\('credential-status'\)/, '单 DeepSeek 时代的 credential-status 死分支不应回来')
  assert.doesNotMatch(web, /title="配置 DeepSeek API Key"/, '设置按钮文案应覆盖五家厂商，不再只写 DeepSeek')
  assert.match(web, /id="continue-btn"/, '中断后的一键继续入口应保留')
})

test('web displays runtime version from gateway data and release version files stay consistent', () => {
  assert.doesNotMatch(web, /当前\s*v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/, '前端不得硬编码当前版本展示')
  assert.match(web, /data\.currentVersion/)

  const versionCheck = spawnSync(process.execPath, [join(ROOT, 'scripts', 'set-version.mjs'), '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.equal(versionCheck.status, 0, `${versionCheck.stdout}\n${versionCheck.stderr}`)

  const server = readFileSync(join(ROOT, 'src', 'server.ts'), 'utf8')
  const acpClient = readFileSync(join(ROOT, 'src', 'acp-client.ts'), 'utf8')
  assert.match(server, /export const GATEWAY_VERSION = resolveAppVersion\(\)/)
  assert.match(acpClient, /version: resolveAppVersion\(\)/)
})
