// 路线 B 真机冒烟：连接已安装的智序浏览器桥（扩展 + native host + 命名管道），
// 在页问/Tabbit/Chrome 的真实浏览器里打开本机 HTTP 测试页（扩展不能注入 data:/chrome: 源），
// 跑 快照→中文输入→点击→二次快照验证 DOM→截图落盘→关闭临时标签与本地服务。
// 运行：node zhixu/browser/test/smoke-bridge.mjs
// 可选：ZHIXU_BROWSER_BRIDGE_PIPE、SHOT_PATH、KEEP_TAB=1
import { register } from 'tsx/esm/api'
import { fileURLToPath } from 'node:url'
import http from 'node:http'

register({ tsconfig: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)) })

const { BridgeClient, DEFAULT_BRIDGE_PIPE } = await import('../src/bridge-transport.ts')

const pipePath = process.env.ZHIXU_BROWSER_BRIDGE_PIPE || DEFAULT_BRIDGE_PIPE
const shotPath = process.env.SHOT_PATH || 'T:/zhixu-browser-bridge/smoke.png'
const html = [
  '<!doctype html><html><head><meta charset="utf-8"><title>Zhixu Bridge Smoke</title></head><body>',
  '<h1>Bridge Smoke</h1>',
  '<input id="name" placeholder="name">',
  '<button id="go" onclick="document.getElementById(&quot;out&quot;).textContent=&quot;hello &quot;+document.getElementById(&quot;name&quot;).value">Go</button>',
  '<div id="out"></div>',
  '</body></html>',
].join('')

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(html)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const url = `http://127.0.0.1:${port}/`

const client = new BridgeClient(pipePath)
const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'} - ${name}${detail ? ` :: ${detail}` : ''}`)
}

let tabId = null
try {
  await client.connect(5000)
  const pong = await client.call('ping')
  check('bridge ping (extension↔host↔pipe)', pong.pong === true, `ext=${pong.version ?? '?'}`)

  // 清理上次失败可能残留的同名临时标签。
  const before = await client.call('listTabs')
  for (const tab of before.tabs || []) {
    if (tab.title === 'Zhixu Bridge Smoke') await client.call('removeTab', { tabId: tab.id }).catch(() => {})
  }

  const tab = await client.call('createTab', { url, active: true })
  tabId = tab.id
  check('create temporary tab in real browser', typeof tabId === 'number', `tabId=${tabId} url=${url}`)
  await new Promise((r) => setTimeout(r, 700))

  const snap = await client.call('snapshot', { tabId, maxNodes: 80, textLimit: 12000 })
  const input = snap.rows.find((r) => r.kind === 'input' && r.label === 'name')
  const button = snap.rows.find((r) => r.kind === 'button' && r.label === 'Go')
  check('snapshot finds input/button refs', Boolean(input && button), `input=${input?.ref} button=${button?.ref} rows=${snap.refCount}`)
  if (!input || !button) throw new Error('快照缺少预期元素')

  const typed = await client.call('type', { tabId, ref: input.ref, text: '智序桥', clear: true, submit: false })
  check('type into ref via extension', typed.ok === true, JSON.stringify(typed))
  const clicked = await client.call('click', { tabId, ref: button.ref })
  check('click ref via extension', clicked.ok === true, JSON.stringify(clicked))
  await new Promise((r) => setTimeout(r, 300))

  const snap2 = await client.call('snapshot', { tabId, maxNodes: 80, textLimit: 12000 })
  check('DOM changed to hello 智序', snap2.text.includes('hello 智序'), `textHas=${snap2.text.includes('hello 智序')}`)

  const shot = await client.call('screenshot', { tabId, path: shotPath }, 30000)
  check('screenshot saved by native host', shot.bytes > 5000, `${shot.path} ${shot.bytes}B`)

  if (process.env.KEEP_TAB !== '1') {
    await client.call('removeTab', { tabId })
    check('temporary tab removed', true)
    tabId = null
  } else {
    console.log('KEEP_TAB=1，保留临时标签供肉眼检查')
  }

  const failed = checks.filter((c) => !c.ok)
  console.log(`\nBRIDGE SMOKE RESULT: ${checks.length - failed.length}/${checks.length} passed`)
  process.exitCode = failed.length ? 1 : 0
} catch (error) {
  console.error('BRIDGE SMOKE ERROR:', error instanceof Error ? error.stack : String(error))
  if (tabId !== null && process.env.KEEP_TAB !== '1') {
    await client.call('removeTab', { tabId }).catch(() => {})
  }
  process.exitCode = 1
} finally {
  client.close()
  // 浏览器对本机测试页可能持有 keep-alive 连接；冒烟脚本直接释放并显式退出。
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve)).catch(() => {})
  setTimeout(() => process.exit(process.exitCode ?? 0), 100)
}
