import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { JSDOM } from 'jsdom'
import WebSocket from 'ws'
import type { TestEnv } from '../helpers.ts'

export function fetchPage(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/',
        method: 'GET',
        headers: { host: `127.0.0.1:${port}`, 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'none' },
      },
      res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => {
          body += chunk
        })
        res.on('end', () => {
          if (res.statusCode !== 200) reject(new Error(`GET / returned ${res.statusCode}: ${body}`))
          else resolve(body)
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

export async function waitFor<T>(check: () => T | null | undefined | false, label: string, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const value = check()
      if (value) return value as T
    } catch (error) {
      lastError = error
    }
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  throw new Error(`timeout waiting for ${label}${lastError ? `: ${String(lastError)}` : ''}`)
}

export async function openPage(env: TestEnv): Promise<{ dom: JSDOM; window: JSDOM['window']; html: string; close: () => void }> {
  const base = `http://127.0.0.1:${env.gateway.port}`
  const html = await fetchPage(env.gateway.port)
  const dom = new JSDOM(html, {
    url: `${base}/`,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.WebSocket = class extends WebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(String(url), protocols as string | string[] | undefined, { origin: base })
          ;(window as unknown as { __lastSocket?: WebSocket }).__lastSocket = this as unknown as WebSocket
        }
      } as unknown as typeof window.WebSocket
      window.fetch = ((input: string | URL | Request, init?: RequestInit) => {
        const target = typeof input === 'string' ? new URL(input, base) : input
        return fetch(target, init)
      }) as typeof window.fetch
    },
  })
  return { dom, window: dom.window, html, close: () => dom.window.close() }
}

/** jsdom 不加载外部脚本：按服务端注入的 /assets/features/* 标签逐个取回并在页面上下文执行。 */
export async function loadFeatureAssets(window: JSDOM['window'], port: number, html: string): Promise<void> {
  const scripts = [...html.matchAll(/<script src="(\/assets\/features\/[^"]+)"><\/script>/g)]
  for (const match of scripts) {
    const path = match[1]
    const res = await fetch(`http://127.0.0.1:${port}${path}`)
    assert.equal(res.status, 200, `feature asset ${path} should be served`)
    const code = await res.text()
    window.eval(code)
  }
}

export function byId<T extends HTMLElement>(window: JSDOM['window'], id: string): T {
  const element = window.document.getElementById(id)
  assert.ok(element, `missing #${id}`)
  return element as T
}
