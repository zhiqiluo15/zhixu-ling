// 路线 B 桥接无浏览器单测：NM 帧编解码 + 管道 RPC 全链路（用假扩展回帧）+ 工厂选择。
// 运行：node --test zhixu/browser/test/bridge.test.mjs
import { register } from 'tsx/esm/api'
import { fileURLToPath } from 'node:url'
import { PassThrough } from 'node:stream'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmSync, existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

register({ tsconfig: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)) })

const { encodeFrame, drainFrames, startBridgeHost } = await import('../../browser-bridge/host/bridge-core.mjs')
const { BridgeClient, BridgeBrowser } = await import('../src/bridge-transport.ts')
const { createBrowser } = await import('../src/factory.ts')

describe('native messaging framing', () => {
  it('round-trips one message and decodes a split stream', () => {
    const frame = encodeFrame({ id: 'x', cmd: 'ping' })
    let state = { buffer: Buffer.alloc(0) }
    const first = drainFrames(state, frame.subarray(0, 3))
    assert.equal(first.messages.length, 0)
    state = { buffer: first.buffer }
    const second = drainFrames(state, frame.subarray(3))
    assert.equal(second.messages.length, 1)
    assert.deepEqual(second.messages[0], { id: 'x', cmd: 'ping' })
  })

  it('parses two concatenated frames and ignores a partial tail', () => {
    const a = encodeFrame({ id: 'a' })
    const b = encodeFrame({ id: 'b' })
    const state0 = { buffer: Buffer.alloc(0) }
    const r1 = drainFrames(state0, Buffer.concat([a, b.subarray(0, 5)]))
    assert.equal(r1.messages.length, 1)
    const r2 = drainFrames({ buffer: r1.buffer }, b.subarray(5))
    assert.equal(r2.messages.length, 1)
    assert.equal(r2.messages[0].id, 'b')
  })
})

describe('bridge host over named pipe with a fake extension', () => {
  it('relays ping request to NM output and resolves with the extension reply', async () => {
    const pipePath = process.platform === 'win32'
      ? `\\\\.\\pipe\\zhixu-test-${Math.random().toString(36).slice(2)}`
      : join(tmpdir(), `zhixu-test-${Date.now()}.sock`)
    const input = new PassThrough()
    const sentFrames = []
    const output = {
      write(chunk) {
        let state = { buffer: Buffer.alloc(0) }
        const drained = drainFrames(state, Buffer.from(chunk))
        sentFrames.push(...drained.messages)
        return true
      },
    }
    const host = await startBridgeHost({ input, output, pipePath, log: () => {} })

    const client = new BridgeClient(pipePath)
    await client.connect(3000)
    const pending = client.call('ping', {})
    // 等 host 把请求写成 NM 帧。
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(sentFrames.length, 1)
    assert.equal(sentFrames[0].cmd, 'ping')
    input.write(encodeFrame({ id: sentFrames[0].id, ok: true, result: { pong: true, version: 'test' } }))
    const result = await pending
    assert.equal(result.pong, true)

    client.close()
    await new Promise((resolve) => host.server.close(resolve))
  })

  it('host writes screenshot dataUrl to the requested path and returns metadata only', async () => {
    const pipePath = process.platform === 'win32'
      ? `\\\\.\\pipe\\zhixu-test-${Math.random().toString(36).slice(2)}`
      : join(tmpdir(), `zhixu-test-${Date.now()}.sock`)
    const shotPath = join(tmpdir(), `zhixu-bridge-shot-${Date.now()}.png`)
    const input = new PassThrough()
    let lastFrame = null
    const output = { write(chunk) {
      const drained = drainFrames({ buffer: Buffer.alloc(0) }, Buffer.from(chunk))
      lastFrame = drained.messages[drained.messages.length - 1]
      return true
    } }
    const host = await startBridgeHost({ input, output, pipePath, log: () => {} })
    const client = new BridgeClient(pipePath)
    await client.connect(3000)
    const pending = client.call('screenshot', { path: shotPath })
    await new Promise((r) => setTimeout(r, 30))
    // 1x1 透明 PNG。
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    input.write(encodeFrame({ id: lastFrame.id, ok: true, result: { dataUrl: `data:image/png;base64,${pngB64}` } }))
    const result = await pending
    assert.equal(result.path, shotPath)
    assert.ok(result.bytes > 50)
    assert.ok(existsSync(shotPath))
    rmSync(shotPath, { force: true })
    client.close()
    await new Promise((resolve) => host.server.close(resolve))
  })
})

describe('bridge tab management', () => {
  it('lists/activates/creates/closes tabs with numeric extension ids', async () => {
    const pipePath = process.platform === 'win32'
      ? `\\\\.\\pipe\\zhixu-test-${Math.random().toString(36).slice(2)}`
      : join(tmpdir(), `zhixu-test-${Date.now()}.sock`)
    const input = new PassThrough()
    const requests = []
    const output = {
      write(chunk) {
        const drained = drainFrames({ buffer: Buffer.alloc(0) }, Buffer.from(chunk))
        for (const msg of drained.messages) {
          requests.push(msg)
          queueMicrotask(() => {
            let reply
            if (msg.cmd === 'ping') reply = { ok: true, result: { pong: true } }
            else if (msg.cmd === 'listTabs') reply = { ok: true, result: { tabs: [
              { id: 101, active: true, title: 'A', url: 'https://a.example/' },
              { id: 202, active: false, title: 'B', url: 'https://b.example/' },
            ] } }
            else if (msg.cmd === 'createTab') reply = { ok: true, result: { id: 303, url: msg.args.url } }
            else reply = { ok: true, result: {} }
            input.write(encodeFrame({ id: msg.id, ...reply }))
          })
        }
        return true
      },
    }
    const host = await startBridgeHost({ input, output, pipePath, log: () => {} })
    const browser = new BridgeBrowser({ pipePath, screenshotDir: join(tmpdir(), `zhixu-tabs-${Date.now()}`) })

    await browser.open()
    const tabs = await browser.listTabs()
    assert.equal(tabs.length, 2)
    assert.equal(tabs[1].id, 202)
    assert.equal(tabs[0].active, true)

    await browser.activateTab('202')
    assert.deepEqual(requests.find((r) => r.cmd === 'activateTab').args, { tabId: 202 })

    const created = await browser.newTab('https://c.example/')
    assert.equal(created.id, 303)
    assert.equal(requests.find((r) => r.cmd === 'createTab').args.url, 'https://c.example/')

    await browser.closeTab('303')
    assert.deepEqual(requests.find((r) => r.cmd === 'removeTab').args, { tabId: 303 })

    await assert.rejects(browser.activateTab('not-a-number'), /数字/)
    await browser.close()
    await new Promise((resolve) => host.server.close(resolve))
  })
})

describe('bridge token handshake', () => {
  it('rejects bad token and accepts good token through a raw socket', async () => {
    const pipePath = process.platform === 'win32'
      ? `\\\\.\\pipe\\zhixu-test-${Math.random().toString(36).slice(2)}`
      : join(tmpdir(), `zhixu-test-${Date.now()}.sock`)
    const input = new PassThrough()
    const output = { write: () => true }
    const host = await startBridgeHost({ input, output, pipePath, authToken: 'secret-token', log: () => {} })

    await new Promise((resolve) => {
      const bad = net.connect(pipePath)
      let buf = ''
      bad.setEncoding('utf8')
      bad.on('data', (chunk) => {
        buf += chunk
        if (buf.includes('hello-error')) {
          assert.match(buf, /unauthorized/)
          bad.end()
          resolve()
        }
      })
      bad.on('connect', () => bad.write(JSON.stringify({ type: 'hello', token: 'wrong' }) + '\n'))
    })

    const goodResult = await new Promise((resolve, reject) => {
      const good = net.connect(pipePath)
      let buf = ''
      good.setEncoding('utf8')
      const timer = setTimeout(() => reject(new Error('good handshake timeout')), 3000)
      good.on('data', (chunk) => {
        buf += chunk
        if (buf.includes('hello-ok')) {
          clearTimeout(timer)
          // 握手后发 RPC；host 会把请求编码成 NM 帧写入 output（这里 output 不回帧，只验证不被握手拦截）。
          good.write(JSON.stringify({ id: 'auth-1', cmd: 'ping' }) + '\n')
          setTimeout(() => { good.end(); resolve(buf) }, 50)
        }
      })
      good.on('connect', () => good.write(JSON.stringify({ type: 'hello', token: 'secret-token' }) + '\n'))
    })
    assert.match(goodResult, /hello-ok/)
    await new Promise((resolve) => host.server.close(resolve))
  })
})

describe('bridge download post-processing', () => {
  it('copies the browser-downloaded file to the requested path', async () => {
    const pipePath = process.platform === 'win32'
      ? `\\\\.\\pipe\\zhixu-test-${Math.random().toString(36).slice(2)}`
      : join(tmpdir(), `zhixu-test-${Date.now()}.sock`)
    const dir = join(tmpdir(), `zhixu-dl-${Date.now()}`)
    const source = join(dir, 'browser-download.bin')
    const target = join(dir, 'nested', 'wanted.bin')
    mkdirSync(dir, { recursive: true })
    writeFileSync(source, Buffer.from('download-bytes'))

    const input = new PassThrough()
    let lastFrame = null
    const output = { write(chunk) {
      const drained = drainFrames({ buffer: Buffer.alloc(0) }, Buffer.from(chunk))
      lastFrame = drained.messages[drained.messages.length - 1]
      if (lastFrame?.cmd === 'download') {
        queueMicrotask(() => input.write(encodeFrame({
          id: lastFrame.id,
          ok: true,
          result: { filename: source, bytes: 14 },
        })))
      }
      return true
    } }
    const host = await startBridgeHost({ input, output, pipePath, log: () => {} })
    const client = new BridgeClient(pipePath)
    await client.connect(3000)
    const result = await client.call('download', { url: 'https://example.test/f', path: target })
    assert.equal(result.path, target)
    assert.equal(result.bytes, 14)
    assert.equal(readFileSync(target, 'utf8'), 'download-bytes')
    client.close()
    rmSync(dir, { recursive: true, force: true })
    await new Promise((resolve) => host.server.close(resolve))
  })
})

describe('bridge downloadFetch post-processing', () => {
  it('writes base64 payload directly to the requested path', async () => {
    const pipePath = process.platform === 'win32'
      ? `\\\\.\\pipe\\zhixu-test-${Math.random().toString(36).slice(2)}`
      : join(tmpdir(), `zhixu-test-${Date.now()}.sock`)
    const dir = join(tmpdir(), `zhixu-dlf-${Date.now()}`)
    const target = join(dir, 'fetched.bin')
    const input = new PassThrough()
    const output = { write(chunk) {
      const drained = drainFrames({ buffer: Buffer.alloc(0) }, Buffer.from(chunk))
      const frame = drained.messages[drained.messages.length - 1]
      if (frame?.cmd === 'downloadFetch') {
        queueMicrotask(() => input.write(encodeFrame({
          id: frame.id,
          ok: true,
          result: { base64: Buffer.from('fetch-bytes').toString('base64'), bytes: 11 },
        })))
      }
      return true
    } }
    const host = await startBridgeHost({ input, output, pipePath, log: () => {} })
    const client = new BridgeClient(pipePath)
    await client.connect(3000)
    const result = await client.call('downloadFetch', { url: 'https://example.test/f', path: target })
    assert.equal(result.path, target)
    assert.equal(result.bytes, 11)
    assert.equal(readFileSync(target, 'utf8'), 'fetch-bytes')
    client.close()
    rmSync(dir, { recursive: true, force: true })
    await new Promise((resolve) => host.server.close(resolve))
  })
})

describe('browser factory selection', () => {
  it('transport=bridge returns BridgeBrowser without connecting', async () => {
    const browser = await createBrowser({ transport: 'bridge', pipePath: '\\\\.\\pipe\\definitely-not-here' })
    assert.equal(browser.mode, 'bridge')
    assert.equal(browser.isOpen(), false)
  })

  it('auto falls back to cdp when no bridge pipe answers', async () => {
    const browser = await createBrowser({
      transport: 'auto',
      pipePath: process.platform === 'win32' ? '\\\\.\\pipe\\zhixu-missing-pipe-xyz' : join(tmpdir(), 'missing.sock'),
    })
    assert.equal(browser.mode, 'cdp')
  })
})
