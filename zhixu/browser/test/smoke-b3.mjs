// B3 真机冒烟：token 握手 + 文件上传注入 + MAIN world 对话框自动接受 + chrome.downloads 下载落指定路径。
// 前置：install.ps1 已生成 T:\zhixu-browser-bridge\bridge-token；页问已加载 0.3.0 扩展并拉起新 host。
// 运行：node zhixu/browser/test/smoke-b3.mjs
import { register } from 'tsx/esm/api'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import { existsSync, readFileSync, rmSync } from 'node:fs'

register({ tsconfig: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)) })

const { BridgeBrowser } = await import('../src/bridge-transport.ts')

const uploadSource = process.env.UPLOAD_SOURCE || 'T:/zhixu-browser-bridge/smoke.png'
const downloadTarget = process.env.DOWNLOAD_TARGET || 'T:/zhixu-browser-bridge/download-b3.txt'
rmSync(downloadTarget, { force: true })

const html = `<!doctype html><html><head><meta charset="utf-8"><title>Zhixu B3 Smoke</title></head><body>
<h1>B3 Smoke</h1>
<input type="file" id="up" aria-label="upload-file" onchange="document.getElementById('upname').textContent=this.files[0]?this.files[0].name:''">
<div id="upname"></div>
<button id="cf" onclick="document.getElementById('dlg').textContent='DIALOG_RESULT:'+confirm('B3-confirm-ok?')">Confirm</button>
<div id="dlg"></div>
</body></html>`

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/file.txt')) {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('zhixu-b3-download-content')
    return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(html)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'} - ${name}${detail ? ` :: ${detail}` : ''}`)
}

const browser = new BridgeBrowser({})
let smokeTabId = null
try {
  await browser.open(`${base}/`)
  check('bridge connected with token handshake', browser.isOpen())
  await new Promise((r) => setTimeout(r, 700))

  const snap = await browser.snapshot(80, 8000)
  const fileInput = snap.snapshot.rows.find((r) => r.label === 'upload-file')
  const confirmBtn = snap.snapshot.rows.find((r) => r.kind === 'button' && r.label === 'Confirm')
  check('snapshot finds file input and confirm button', Boolean(fileInput && confirmBtn), `file=${fileInput?.ref} btn=${confirmBtn?.ref}`)
  if (!fileInput || !confirmBtn) throw new Error('缺少必要元素')

  check('upload source exists', existsSync(uploadSource), uploadSource)
  const uploaded = await browser.upload({ ref: fileInput.ref, filePath: uploadSource, mimeType: 'image/png' })
  check('upload fills file input', uploaded.ok === true && uploaded.size > 5000, JSON.stringify(uploaded))
  await new Promise((r) => setTimeout(r, 300))
  const snap2 = await browser.snapshot(80, 8000)
  check('page change handler shows selected file name', snap2.text.includes('smoke.png'), `hasName=${snap2.text.includes('smoke.png')}`)

  const armed = await browser.dialog('armAccept')
  check('dialog hook armed in MAIN world', armed?.armed === true && armed?.mode === 'accept', JSON.stringify(armed))
  const clicked = await browser.click(confirmBtn.ref)
  check('click confirm button', clicked.ok === true, JSON.stringify(clicked))
  await new Promise((r) => setTimeout(r, 400))
  const lastDialog = await browser.dialog('last')
  check('captured confirm dialog message', lastDialog && /B3-confirm-ok/.test(lastDialog.message || ''), JSON.stringify(lastDialog))
  const snap3 = await browser.snapshot(80, 8000)
  check('confirm auto-accepted produced true', snap3.text.includes('DIALOG_RESULT:true'), snap3.text.match(/DIALOG_RESULT:\w+/)?.[0] ?? '')

  const downloaded = await browser.download({ url: `${base}/file.txt`, filename: 'zx-b3.txt', path: downloadTarget })
  check('download copied to requested path', downloaded.bytes === Buffer.byteLength('zhixu-b3-download-content') && existsSync(downloadTarget), JSON.stringify(downloaded))
  if (existsSync(downloadTarget)) {
    check('download content exact', readFileSync(downloadTarget, 'utf8') === 'zhixu-b3-download-content')
  }

  const tabs = await browser.listTabs()
  smokeTabId = tabs.find((t) => t.title === 'Zhixu B3 Smoke')?.id
  if (smokeTabId !== undefined) await browser.closeTab(smokeTabId)
  check('smoke tab closed', smokeTabId !== undefined, `tabId=${smokeTabId}`)

  const failed = checks.filter((c) => !c.ok)
  console.log(`\nB3 SMOKE RESULT: ${checks.length - failed.length}/${checks.length} passed`)
  process.exitCode = failed.length ? 1 : 0
} catch (error) {
  console.error('B3 SMOKE ERROR:', error instanceof Error ? error.stack : String(error))
  process.exitCode = 1
} finally {
  await browser.close().catch(() => {})
  await new Promise((resolve) => server.close(resolve))
  setTimeout(() => process.exit(process.exitCode ?? 0), 100)
}
