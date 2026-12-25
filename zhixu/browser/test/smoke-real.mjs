// 智序浏览器能力真实冒烟：启动本机页问/Chromium（CDP），在 data: 页面跑
// 快照→输入→点击→DOM 验证→链接抽取→截图→关闭全链路。
// 运行：node zhixu/browser/test/smoke-real.mjs
// 可选环境：ZHIXU_BROWSER_BIN、ZHIXU_BROWSER_PROFILE_ROOT（默认系统临时目录/zhixu-browser-smoke）、
//          HEADED=1 显示窗口、SHOT_PATH 截图输出路径。
import { register } from 'tsx/esm/api'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rmSync } from 'node:fs'

register({ tsconfig: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)) })

const { BrowserManager } = await import('../src/manager.ts')

const profileRoot = process.env.ZHIXU_BROWSER_PROFILE_ROOT || join(tmpdir(), 'zhixu-browser-smoke')
const shotPath = process.env.SHOT_PATH || join(profileRoot, 'smoke.png')
const headless = process.env.HEADED !== '1'

const html = [
  '<!doctype html><html><head><meta charset="utf-8"><title>Zhixu Browser Smoke</title></head><body>',
  '<h1>Smoke Page</h1>',
  '<input id="name" placeholder="name">',
  '<button id="go" onclick="document.getElementById(&quot;out&quot;).textContent=&quot;hello &quot;+document.getElementById(&quot;name&quot;).value">Go</button>',
  '<div id="out"></div>',
  '<a href="https://example.com/">Example Link</a>',
  '</body></html>',
].join('')
const url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`

const manager = new BrowserManager({ profileRoot, profileName: 'smoke', headless })
const checks = []
function check(name, condition, detail = '') {
  checks.push({ name, ok: Boolean(condition), detail })
  console.log(`${condition ? 'PASS' : 'FAIL'} - ${name}${detail ? ` :: ${detail}` : ''}`)
}

try {
  const opened = await manager.open(url)
  check('browser opened over CDP', opened.open === true, `${opened.family} ${opened.version ?? ''} headless=${opened.headless}`)

  const { snapshot } = await manager.snapshot()
  const input = snapshot.rows.find((row) => row.kind === 'input' && row.label === 'name')
  const button = snapshot.rows.find((row) => row.kind === 'button' && row.label === 'Go')
  check('snapshot finds input and button refs', Boolean(input && button), `input=${input?.ref} button=${button?.ref} rows=${snapshot.refCount}`)

  if (!input || !button) throw new Error('快照未找到预期元素，终止交互链路')

  const typeResult = await manager.type(input.ref, '智序')
  check('type into ref', typeResult.ok === true, JSON.stringify(typeResult))
  const clickResult = await manager.click(button.ref)
  check('click ref', clickResult.ok === true, JSON.stringify(clickResult))

  await new Promise((resolve) => setTimeout(resolve, 300))
  const output = await manager.evaluate('document.getElementById("out").textContent')
  check('click handler produced expected DOM text', output === 'hello 智序', `out=${JSON.stringify(output)}`)

  const links = await manager.extract('links')
  check('link extraction returns example.com', Array.isArray(links.links) && links.links.some((l) => l.href === 'https://example.com/'), `count=${links.links?.length}`)

  const shot = await manager.screenshot(shotPath)
  check('screenshot saved non-empty PNG', shot.bytes > 5000, `${shot.path} ${shot.bytes}B`)

  await manager.close()
  check('browser closed cleanly', manager.isOpen() === false)

  const failed = checks.filter((c) => !c.ok)
  console.log(`\nSMOKE RESULT: ${checks.length - failed.length}/${checks.length} passed`)
  if (failed.length > 0) process.exitCode = 1
} catch (error) {
  console.error('SMOKE ERROR:', error instanceof Error ? error.stack : String(error))
  await manager.close().catch(() => {})
  process.exitCode = 1
} finally {
  // 清理可重建的临时 profile（截图在 SHOT_PATH 时位于其外，不受影响）。
  if (!process.env.KEEP_PROFILE) {
    try { rmSync(join(profileRoot, 'smoke'), { recursive: true, force: true }) } catch {}
  }
}
