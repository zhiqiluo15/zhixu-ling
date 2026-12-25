// 智序浏览器能力包无密钥单测：浏览器探测、发行通道辨别、CDP 请求关联/事件/断连、快照格式化。
// 运行：node --test zhixu/browser/test/browser.test.mjs
import { register } from 'tsx/esm/api'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

register({ tsconfig: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)) })

const { detectBrowser, detectTabbitEdition, candidatePaths } = await import('../src/detect.ts')
const { CdpConnection } = await import('../src/cdp.ts')
const { formatSnapshot, pageCollectSnapshot, pageClickRef, pageTypeRef } = await import('../src/page-scripts.ts')

describe('zhixu/browser detection', () => {
  it('ZHIXU_BROWSER_BIN wins over known paths when the file exists', () => {
    const candidate = detectBrowser({
      platform: 'win32',
      env: { ZHIXU_BROWSER_BIN: 'X:\\custom\\browser.exe', LOCALAPPDATA: 'C:\\Users\\t\\AppData\\Local' },
      exists: (p) => p === 'X:\\custom\\browser.exe',
    })
    assert.equal(candidate?.executable, 'X:\\custom\\browser.exe')
    assert.equal(candidate?.source, 'env:ZHIXU_BROWSER_BIN')
    assert.equal(candidate?.family, 'chromium')
  })

  it('falls through to the first existing known browser path', () => {
    const candidate = detectBrowser({
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\t\\AppData\\Local', ProgramFiles: 'C:\\Program Files' },
      exists: (p) => p === 'D:\\Tabbit\\Application\\Tabbit Browser.exe',
    })
    assert.equal(candidate?.family, 'tabbit')
    assert.match(candidate.executable, /Tabbit Browser\.exe$/)
  })

  it('returns null when nothing exists', () => {
    const candidate = detectBrowser({
      platform: 'linux',
      env: {},
      home: '/home/t',
      exists: () => false,
    })
    assert.equal(candidate, null)
  })

  it('candidate list includes Tabbit before Chrome on Windows', () => {
    const paths = candidatePaths({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\la', ProgramFiles: 'C:\\pf' } })
    const firstChrome = paths.findIndex((p) => p.family === 'chrome')
    const firstTabbit = paths.findIndex((p) => p.family === 'tabbit')
    assert.ok(firstTabbit >= 0 && firstChrome > firstTabbit)
  })

  it('detects Tabbit international vs domestic edition from Preferences endpoints', () => {
    const ai = detectTabbitEdition({
      env: { LOCALAPPDATA: 'C:\\la' },
      readFile: (p) => (p.endsWith('Preferences') ? JSON.stringify({ endpoints: ['https://web.tabbit.ai'] }) : ''),
    })
    assert.equal(ai, 'ai')
    const com = detectTabbitEdition({
      env: { LOCALAPPDATA: 'C:\\la' },
      readFile: (p) => (p.endsWith('Preferences') ? '"https://www.tabbit.com"' : ''),
    })
    assert.equal(com, 'com')
    const unknown = detectTabbitEdition({
      env: { LOCALAPPDATA: 'C:\\la' },
      readFile: () => { throw new Error('ENOENT') },
    })
    assert.equal(unknown, null)
  })
})

class FakeCdpTransport {
  constructor() {
    this.listeners = { message: new Set(), close: new Set(), error: new Set() }
    this.sent = []
    this.autoRespond = true
  }

  addEventListener(type, listener) {
    this.listeners[type]?.add(listener)
  }

  send(data) {
    const message = JSON.parse(data)
    this.sent.push(message)
    if (this.autoRespond) {
      queueMicrotask(() => this.emit('message', { data: JSON.stringify({ id: message.id, result: { echoed: message.method } }) }))
    }
  }

  emit(type, event) {
    for (const listener of this.listeners[type] ?? []) listener(event)
  }

  close() {}
}

describe('zhixu/browser CDP connection', () => {
  it('correlates requests with responses by id and passes sessionId through', async () => {
    const transport = new FakeCdpTransport()
    const conn = new CdpConnection(transport)
    const result = await conn.send('Page.enable', { foo: 1 }, 'sess-1')
    assert.deepEqual(result, { echoed: 'Page.enable' })
    assert.equal(transport.sent[0].sessionId, 'sess-1')
    assert.equal(transport.sent[0].params.foo, 1)
  })

  it('rejects on CDP error responses', async () => {
    const transport = new FakeCdpTransport()
    transport.autoRespond = false
    const conn = new CdpConnection(transport)
    const pending = conn.send('Bad.method')
    const id = transport.sent[0].id
    transport.emit('message', { data: JSON.stringify({ id, error: { message: 'boom', code: -32000 } }) })
    await assert.rejects(pending, /Bad\.method: boom/)
  })

  it('delivers server events to method subscribers and supports unsubscribe', () => {
    const transport = new FakeCdpTransport()
    const conn = new CdpConnection(transport)
    const seen = []
    const off = conn.on('Page.loadEventFired', (params, sessionId) => seen.push({ params, sessionId }))
    transport.emit('message', { data: JSON.stringify({ method: 'Page.loadEventFired', params: { x: 1 }, sessionId: 's' }) })
    off()
    transport.emit('message', { data: JSON.stringify({ method: 'Page.loadEventFired', params: { x: 2 } }) })
    assert.equal(seen.length, 1)
    assert.deepEqual(seen[0], { params: { x: 1 }, sessionId: 's' })
  })

  it('rejects pending calls when the transport closes', async () => {
    const transport = new FakeCdpTransport()
    transport.autoRespond = false
    const conn = new CdpConnection(transport)
    const pending = conn.send('Runtime.evaluate')
    transport.emit('close', {})
    await assert.rejects(pending, /connection closed/)
    assert.equal(conn.closed, true)
  })
})

describe('zhixu/browser capability-pack mounting via use_capability', () => {
  it('mounts @zhixu/browser through the real capability loader and exposes its tools', async () => {
    const { apply: applyCapabilities } = await import('../../capabilities/src/index.ts')
    const registered = {}
    const fakeCtx = {
      on: () => () => {},
      effect: (fn) => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
      logger: { warn: () => {} },
      systemPrompt: { section: () => {} },
      tools: {
        register: (tool) => { registered[tool.name] = tool },
        getAll: () => Object.values(registered).map((tool) => ({ name: tool.name })),
      },
    }
    applyCapabilities(fakeCtx, { mode: 'smart' })
    assert.ok(registered.use_capability, 'use_capability dispatcher registered')

    const agent = {
      ctx: {
        plugin: async (pluginModule, config) => {
          const plugin = pluginModule.default ?? pluginModule
          plugin.apply(fakeCtx, config)
          return { dispose: () => {} }
        },
      },
    }
    const loadResult = await registered.use_capability.execute({ name: 'browser' }, { agent })
    assert.equal(loadResult.ok, true, loadResult.message)
    for (const name of ['browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_close']) {
      assert.ok(registered[name], `tool ${name} mounted`)
      assert.ok(loadResult.tools.includes(name), `load result lists ${name}`)
    }
    // 挂载不等于浏览器已启动：未 open 时快照 fail-closed。
    const snapshotResult = await registered.browser_snapshot.execute({})
    assert.equal(snapshotResult.ok, false)
    assert.match(snapshotResult.message, /browser_open/)
  })
})

describe('zhixu/browser cordis plugin', () => {
  it('registers the eight browser_* tools and fails closed before browser_open', async () => {
    const plugin = await import('../src/index.ts')
    const registered = {}
    const effects = []
    const ctx = {
      on: () => {},
      effect: (fn) => { effects.push(fn()); return () => {} },
      tools: { register: (tool) => { registered[tool.name] = tool } },
    }
    plugin.apply(ctx, {})
    assert.equal(effects.length, 1, '应通过 ctx.effect 注册卸载清理（关闭浏览器）')
    await assert.doesNotReject(Promise.resolve(effects[0]()))
    assert.deepEqual(Object.keys(registered).sort(), [
      'browser_click', 'browser_close', 'browser_dialog', 'browser_download', 'browser_extract', 'browser_goto',
      'browser_open', 'browser_screenshot', 'browser_snapshot', 'browser_tabs', 'browser_type', 'browser_upload',
    ])
    const result = await registered.browser_snapshot.execute({})
    assert.equal(result.ok, false)
    assert.match(result.message, /browser_open/)
  })

  it('browser_tabs fails closed before open in forced cdp mode and validates action', async () => {
    const plugin = await import('../src/index.ts')
    const registered = {}
    const ctx = {
      on: () => {},
      effect: (fn) => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
      tools: { register: (tool) => { registered[tool.name] = tool } },
    }
    plugin.apply(ctx, { transport: 'cdp' })
    const list = await registered.browser_tabs.execute({ action: 'list' })
    assert.equal(list.ok, false)
    assert.match(list.message, /browser_open/)
    const bad = await registered.browser_tabs.execute({ action: 'explode' })
    assert.equal(bad.ok, false)
    assert.match(bad.message, /未知 action/)
    const activateMissing = await registered.browser_tabs.execute({ action: 'activate' })
    assert.equal(activateMissing.ok, false)
    assert.match(activateMissing.message, /tabId/)

    const noUrl = await registered.browser_download.execute({})
    assert.equal(noUrl.ok, false)
    assert.match(noUrl.message, /url/)
    const noFile = await registered.browser_upload.execute({ ref: 'e1' })
    assert.equal(noFile.ok, false)
    assert.match(noFile.message, /filePath/)
    const badDialog = await registered.browser_dialog.execute({ action: 'boom' })
    assert.equal(badDialog.ok, false)
    assert.match(badDialog.message, /armAccept/)
  })
})

describe('zhixu/browser snapshot formatting and injected scripts', () => {
  it('formats rows with refs and truncates by maxChars', () => {
    const snapshot = {
      url: 'https://example.com/',
      title: 'Example',
      refCount: 1,
      rows: [{ ref: 'e1', kind: 'button', label: 'Go' }],
      text: 'Hello body',
    }
    const full = formatSnapshot(snapshot, 6000)
    assert.match(full, /# Example/)
    assert.match(full, /URL: https:\/\/example\.com\//)
    assert.match(full, /\[e1\] button "Go"/)
    assert.match(full, /Hello body/)
    const cut = formatSnapshot(snapshot, 120)
    assert.match(cut, /截断/)
    assert.ok(cut.length <= 160)
  })

  it('page-side functions are self-contained serialized sources', () => {
    assert.match(pageCollectSnapshot.toString(), /data-zx-ref/)
    assert.match(pageCollectSnapshot.toString(), /getBoundingClientRect/)
    assert.match(pageClickRef.toString(), /querySelector/)
    assert.match(pageTypeRef.toString(), /requestSubmit/)
  })
})
