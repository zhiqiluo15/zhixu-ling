// 智序浏览器桥 MV3 background（module service worker）。
// 唯一对外通道是 chrome.runtime.connectNative 长连接；消息协议：
//   宿主 → 扩展 { id: string, cmd: string, args?: object }
//   扩展 → 宿主 { id: string, ok: true, result?: any } | { id: string, ok: false, error: string }
// 不主动发起任何网页请求、不监听用户浏览内容；只响应宿主指令。

import { collectSnapshot, clickRef, typeRef, extractContent, waitReady, uploadFile, armDialog, readDialog } from './injected.js'

const HOST_NAME = 'com.zhixu.browser_bridge'
const VERSION = '0.3.1'
let port = null
let connected = false

function log(...parts) {
  // service worker 控制台仅在扩展调试时可见；不记录页面数据内容。
  console.info('[zhixu-bridge]', ...parts)
}

function connect() {
  if (port !== null) return
  try {
    port = chrome.runtime.connectNative(HOST_NAME)
  } catch (error) {
    log('connectNative failed:', String(error && error.message || error))
    port = null
    scheduleReconnect()
    return
  }
  connected = true
  log('native port connected')

  port.onMessage.addListener((message) => {
    void handleMessage(message).then((reply) => {
      try {
        port && port.postMessage(reply)
      } catch (error) {
        log('postMessage failed:', String(error && error.message || error))
      }
    })
  })
  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError && chrome.runtime.lastError.message
    log('native port disconnected:', err || '(closed)')
    port = null
    connected = false
    scheduleReconnect()
  })
}

let reconnectTimer = null
function scheduleReconnect() {
  if (reconnectTimer !== null) return
  // service worker 内 setTimeout 可能被回收；alarms 是持久兜底。
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connect()
  }, 2000)
}

chrome.runtime.onInstalled.addListener(() => connect())
chrome.runtime.onStartup.addListener(() => connect())
chrome.alarms.create('zhixu-bridge-keepalive', { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'zhixu-bridge-keepalive' && port === null) connect()
})

// SW 启动即连一次（浏览器启动时 onStartup 之外的冷启动路径）。
connect()

async function resolveTab(tabId) {
  if (typeof tabId === 'number') {
    const tab = await chrome.tabs.get(tabId)
    return tab
  }
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (!tabs || tabs.length === 0) throw new Error('当前浏览器窗口没有活动标签')
  return tabs[0]
}

async function inject(tabId, func, args, world) {
  const tab = await resolveTab(tabId)
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: false },
    func,
    args: args || [],
    ...(world ? { world } : {}),
  })
  const result = results && results[0] && results[0].result
  if (result === undefined) throw new Error('页面脚本无返回（可能是 chrome:// 等不可注入页面）')
  return result
}

// 下载并等待完成；返回浏览器下载目录里的绝对路径，宿主可再复制到 RPC 指定位置。
function downloadAndWait(args) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      chrome.downloads.onChanged.removeListener(listener)
      fn(value)
    }
    const timer = setTimeout(() => finish(reject, new Error('download timeout (120s)')), 120000)
    const listener = (delta) => {
      if (delta.id !== downloadId) return
      if (delta.state && delta.state.current === 'complete') {
        chrome.downloads.search({ id: downloadId }, (items) => {
          const item = items && items[0]
          finish(resolve, { downloadId, filename: item && item.filename, bytes: item && item.fileSize })
        })
      } else if (delta.error) {
        finish(reject, new Error(`download failed: ${delta.error.current}`))
      }
    }
    chrome.downloads.onChanged.addListener(listener)
    let downloadId
    chrome.downloads.download({
      url: args.url,
      filename: args.filename || undefined,
      conflictAction: 'uniquify',
      saveAs: false,
    }, (id) => {
      if (chrome.runtime.lastError || id === undefined) {
        finish(reject, new Error(chrome.runtime.lastError ? chrome.runtime.lastError.message : 'download rejected'))
        return
      }
      downloadId = id
    })
  })
}

const commands = {
  async ping() {
    return { pong: true, version: VERSION, connected }
  },

  async listTabs() {
    const windows = await chrome.windows.getAll({ populate: true })
    const tabs = []
    for (const win of windows) {
      for (const tab of win.tabs || []) {
        tabs.push({
          id: tab.id,
          windowId: tab.windowId,
          active: tab.active,
          title: tab.title || '',
          url: tab.url || '',
        })
      }
    }
    return { tabs }
  },

  async createTab(args) {
    const tab = await chrome.tabs.create({ url: args.url || 'about:blank', active: args.active !== false })
    return { id: tab.id, windowId: tab.windowId, url: tab.url || '', title: tab.title || '' }
  },

  async updateTab(args) {
    const tab = await chrome.tabs.update(args.tabId, { url: args.url, active: args.active !== false })
    return { id: tab.id, windowId: tab.windowId, url: tab.url || '', title: tab.title || '' }
  },

  async activateTab(args) {
    const tab = await chrome.tabs.update(args.tabId, { active: true })
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {})
    return { id: tab.id, windowId: tab.windowId }
  },

  async removeTab(args) {
    await chrome.tabs.remove(args.tabId)
    return { removed: args.tabId }
  },

  async waitReady(args) {
    return inject(args.tabId, waitReady, [Math.max(1000, Math.min(30000, Math.floor(args.timeoutMs || 20000)))])
  },

  async snapshot(args) {
    const maxNodes = Math.max(1, Math.min(200, Math.floor(args.maxNodes || 80)))
    const textLimit = Math.max(500, Math.min(20000, Math.floor(args.textLimit || 12000)))
    return inject(args.tabId, collectSnapshot, [maxNodes, textLimit])
  },

  async click(args) {
    return inject(args.tabId, clickRef, [String(args.ref)])
  },

  async type(args) {
    return inject(args.tabId, typeRef, [
      String(args.ref),
      String(args.text ?? ''),
      args.clear !== false,
      args.submit === true,
    ])
  },

  async extract(args) {
    const mode = args.mode === 'links' ? 'links' : 'text'
    const maxChars = Math.max(200, Math.min(30000, Math.floor(args.maxChars || 8000)))
    return inject(args.tabId, extractContent, [mode, String(args.selector || ''), maxChars])
  },

  async screenshot(args) {
    const tab = await resolveTab(args.tabId)
    await chrome.tabs.update(tab.id, { active: true }).catch(() => {})
    // 等标签激活与合成一帧，否则 captureVisibleTab 可能抓到旧标签。
    await new Promise((resolve) => setTimeout(resolve, 250))
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' })
    return { dataUrl }
  },

  async download(args) {
    if (!args || typeof args.url !== 'string' || args.url === '') throw new Error('download 需要 url')
    return downloadAndWait(args)
  },

  // 确定性下载：扩展上下文 fetch（host_permissions 可带目标域 Cookie）→ base64 回传 host 落盘，
  // 绕开浏览器“下载前询问保存位置”的原生另存对话框。≤100MB。
  async downloadFetch(args) {
    if (!args || typeof args.url !== 'string' || args.url === '') throw new Error('downloadFetch 需要 url')
    const response = await fetch(args.url, { credentials: 'include', redirect: 'follow' })
    if (!response.ok) throw new Error(`downloadFetch HTTP ${response.status}`)
    const buffer = new Uint8Array(await response.arrayBuffer())
    if (buffer.length > 100 * 1024 * 1024) throw new Error('downloadFetch 超过 100MB 上限')
    let binary = ''
    const CHUNK = 0x8000
    for (let i = 0; i < buffer.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, buffer.subarray(i, i + CHUNK))
    }
    return { base64: btoa(binary), bytes: buffer.length, contentType: response.headers.get('content-type') || '' }
  },

  async upload(args) {
    if (!args || typeof args.base64 !== 'string' || typeof args.fileName !== 'string') {
      throw new Error('upload 需要 ref/fileName/base64')
    }
    return inject(args.tabId, uploadFile, [String(args.ref), args.fileName, args.base64, args.mimeType || ''])
  },

  // 对话框钩子必须注入 MAIN world 才能覆盖页面自身的 window.alert/confirm/prompt。
  async dialogArm(args) {
    return inject(args.tabId, armDialog, [String(args.mode || 'accept'), String(args.text || '')], 'MAIN')
  },

  async dialogLast(args) {
    return inject(args.tabId, readDialog, [], 'MAIN')
  },
}

async function handleMessage(message) {
  const id = message && message.id
  try {
    if (!message || typeof message.cmd !== 'string') throw new Error('invalid bridge message')
    const handler = commands[message.cmd]
    if (!handler) throw new Error(`unknown bridge cmd: ${message.cmd}`)
    const result = await handler(message.args || {})
    return { id, ok: true, result }
  } catch (error) {
    return { id, ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
