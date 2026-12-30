import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import WebSocket from 'ws'
import { beijingDate } from '../src/usage.ts'
import { SpeechService, type OfflineRecognizerLike } from '../src/speech.ts'
import { TtsService } from '../src/tts.ts'
import { startGateway, TestClient, fakeMcpServerDeclaration, ONE_PIXEL_PNG_BASE64, type TestEnv } from './helpers.ts'

function fetchPage(port: number): Promise<string> {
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

// 并发跑全量测试时 jsdom + 真实网关 + 回环 WebSocket 会明显变慢（v1 树多了 zhixu/ 与 .runtime/）。
// 默认给 30s，可用 ZHIXU_TEST_WAIT_MS 覆盖；单跑时用不到这么长。
const DEFAULT_WAIT_MS = Number(process.env.ZHIXU_TEST_WAIT_MS) || 30_000

async function waitFor<T>(
  check: () => T | null | undefined | false,
  label: string,
  timeoutMs = DEFAULT_WAIT_MS,
): Promise<T> {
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

async function openPage(
  env: TestEnv,
  configure?: (window: JSDOM['window']) => void,
): Promise<{ dom: JSDOM; window: JSDOM['window']; close: () => void }> {
  const base = `http://127.0.0.1:${env.gateway.port}`
  const html = await fetchPage(env.gateway.port)
  const dom = new JSDOM(html, {
    url: `${base}/`,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      // 页面在 jsdom 里用真实回环 WebSocket；补上 Origin 供网关校验。
      window.WebSocket = class extends WebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(String(url), protocols as string | string[] | undefined, { origin: base })
          ;(window as unknown as { __lastSocket?: WebSocket }).__lastSocket = this as unknown as WebSocket
        }
      } as unknown as typeof window.WebSocket
      // jsdom 默认没有 fetch；把相对路径补成网关地址。
      window.fetch = ((input: string | URL | Request, init?: RequestInit) => {
        const target = typeof input === 'string' ? new URL(input, base) : input
        return fetch(target, init)
      }) as typeof window.fetch
      configure?.(window)
    },
  })
  return { dom, window: dom.window, close: () => dom.window.close() }
}

function byId<T extends HTMLElement>(window: JSDOM['window'], id: string): T {
  const element = window.document.getElementById(id)
  assert.ok(element, `missing #${id}`)
  return element as T
}

test('pasted images become attachments, reach the upstream, and survive a failed send', async () => {
  const env = await startGateway()
  const page = await openPage(env)
  const { window } = page
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')

    const input = byId<HTMLTextAreaElement>(window, 'prompt-input')
    const pasteImage = (): void => {
      const file = new window.File([png], 'shot.png', { type: 'image/png' })
      const event = new window.Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', {
        value: {
          items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
          getData: () => '',
        },
      })
      input.dispatchEvent(event)
    }

    pasteImage()
    await waitFor(() => !byId(window, 'attachments').hidden, 'attachment preview visible')
    assert.equal(window.document.querySelectorAll('#attachments .attachment').length, 1)

    input.value = 'ECHO with image'
    byId<HTMLButtonElement>(window, 'send-btn').click()
    await waitFor(
      () => byId(window, 'transcript').textContent?.includes('ECHO:ECHO with image'),
      'assistant reply rendered',
    )
    await waitFor(() => byId(window, 'attachments').hidden, 'attachments cleared after a successful send')

    const state = JSON.parse(readFileSync(join(env.dir, 'fake-state.json'), 'utf8')) as {
      sessions: Record<string, { messages: Array<{ images?: Array<{ mimeType: string; dataLength: number }> }> }>
    }
    const upstream = Object.values(state.sessions).at(-1)
    assert.equal(upstream?.messages.at(-1)?.images?.length, 1)
    assert.equal(upstream?.messages.at(-1)?.images?.[0]?.mimeType, 'image/png')

    // 模型拒绝图片时保留文字与附件，方便换模型或移除图片后重试。
    pasteImage()
    await waitFor(() => !byId(window, 'attachments').hidden, 'attachment preview visible again')
    input.value = 'NO_IMAGE_MODEL'
    byId<HTMLButtonElement>(window, 'send-btn').click()
    await waitFor(
      () => byId(window, 'toast').textContent?.includes('不支持图片输入'),
      'localized refusal toast shown',
    )
    assert.equal(input.value, 'NO_IMAGE_MODEL')
    assert.equal(byId(window, 'attachments').hidden, false)
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('web UI smoke: connects to the gateway, creates a session and streams a reply', async () => {
  const env = await startGateway({}, { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }) })
  let page: Awaited<ReturnType<typeof openPage>> | null = null
  try {
    page = await openPage(env)
    const { window } = page
    const doc = window.document
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')

    assert.equal(byId(window, 'session-title').textContent, '未选择会话')
    assert.ok(doc.querySelector('#status-rail #model-select'), 'model selector lives in the right rail')
    assert.ok(doc.querySelector('#status-rail #reasoning-select'), 'reasoning selector lives in the right rail')
    assert.equal(doc.querySelector('#topbar #model-select'), null, 'topbar no longer carries the model selector')
    assert.deepEqual(
      [...doc.querySelectorAll('#status-rail .rail-subtitle')].map(node => node.textContent),
      ['当前会话', '账户与费用'],
      'status rail separates per-session metrics from account/spend metrics',
    )

    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')
    await waitFor(() => doc.querySelectorAll('#sessions .session-row').length, 'session row rendered')

    byId<HTMLTextAreaElement>(window, 'prompt-input').value = 'ECHO web-smoke'
    byId<HTMLButtonElement>(window, 'send-btn').click()
    await waitFor(
      () => byId(window, 'transcript').textContent?.includes('ECHO:ECHO web-smoke'),
      'assistant reply rendered in transcript',
    )

    // 主题切换是纯前端交互，顺带确认事件绑定工作。
    byId<HTMLButtonElement>(window, 'theme-cool').click()
    assert.equal(doc.documentElement.dataset.theme, 'cool')
    assert.equal(window.localStorage.getItem('zhixu-ling.theme'), 'cool')

    // 默认未配置更新源：UI -> update.check -> config 全链路不发外网请求。
    byId<HTMLButtonElement>(window, 'settings-btn').click()
    byId<HTMLButtonElement>(window, 'update-check-btn').click()
    await waitFor(
      () => byId(window, 'update-status').textContent?.includes('尚未配置更新源'),
      'unconfigured update source shown in settings',
    )
  } finally {
    page?.close()
    await env.cleanup()
  }
})

test('web UI provider keys: MiniMax/GLM/Kimi/Tencent rows render and save via settings', async () => {
  const saved = {
    MINIMAX: process.env.MINIMAX_API_KEY,
    GLM: process.env.GLM_API_KEY,
    KIMI: process.env.KIMI_API_KEY,
    TENCENT: process.env.TENCENT_API_KEY,
  }
  delete process.env.MINIMAX_API_KEY
  delete process.env.GLM_API_KEY
  delete process.env.KIMI_API_KEY
  delete process.env.TENCENT_API_KEY
  const env = await startGateway({}, { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }) })
  let page: Awaited<ReturnType<typeof openPage>> | null = null
  try {
    page = await openPage(env)
    const { window } = page
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    byId<HTMLButtonElement>(window, 'settings-btn').click()
    const select = byId<HTMLSelectElement>(window, 'provider-select')
    await waitFor(() => select.options.length === 5, 'provider selector populated')
    assert.deepEqual([...select.options].map(option => option.value), ['deepseek', 'minimax', 'glm', 'kimi', 'tencent'])
    assert.equal(select.value, 'deepseek')
    select.value = 'minimax'
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
    const input = byId<HTMLInputElement>(window, 'provider-key-input')
    input.value = 'mm-ui-1234567890'
    byId<HTMLButtonElement>(window, 'provider-save-btn').click()
    await waitFor(
      () => (window.document.getElementById('provider-selected-status')?.textContent || '').includes('mm-****7890'),
      'MiniMax key saved and masked in selected provider status',
    )
    assert.equal(input.value, '')
    const file = readFileSync(join(env.dataDir, 'credentials.env'), 'utf8')
    assert.ok(file.includes('MINIMAX_API_KEY=mm-ui-1234567890'))
    select.value = 'glm'
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
    await waitFor(
      () => (window.document.getElementById('provider-selected-status')?.textContent || '').includes('GLM：未配置'),
      'switching provider updates status row',
    )
    assert.ok((input.placeholder || '').includes('GLM'))
    select.value = 'tencent'
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
    await waitFor(
      () => (window.document.getElementById('provider-selected-status')?.textContent || '').includes('腾讯：未配置'),
      'switching provider updates status row for Tencent',
    )
    assert.ok((input.placeholder || '').includes('腾讯'))
    input.value = 'tc-ui-1234567890'
    byId<HTMLButtonElement>(window, 'provider-save-btn').click()
    await waitFor(
      () => (window.document.getElementById('provider-selected-status')?.textContent || '').includes('tc-****7890'),
      'Tencent key saved and masked in selected provider status',
    )
    assert.ok(readFileSync(join(env.dataDir, 'credentials.env'), 'utf8').includes('TENCENT_API_KEY=tc-ui-1234567890'))
  } finally {
    page?.close()
    await env.cleanup()
    if (saved.MINIMAX === undefined) delete process.env.MINIMAX_API_KEY
    else process.env.MINIMAX_API_KEY = saved.MINIMAX
    if (saved.GLM === undefined) delete process.env.GLM_API_KEY
    else process.env.GLM_API_KEY = saved.GLM
    if (saved.KIMI === undefined) delete process.env.KIMI_API_KEY
    else process.env.KIMI_API_KEY = saved.KIMI
    if (saved.TENCENT === undefined) delete process.env.TENCENT_API_KEY
    else process.env.TENCENT_API_KEY = saved.TENCENT
  }
})

test('web UI settings: pending provider key saves through 保存更改', async () => {
  const saved = {
    MINIMAX: process.env.MINIMAX_API_KEY,
    GLM: process.env.GLM_API_KEY,
    KIMI: process.env.KIMI_API_KEY,
    TENCENT: process.env.TENCENT_API_KEY,
  }
  delete process.env.MINIMAX_API_KEY
  delete process.env.GLM_API_KEY
  delete process.env.KIMI_API_KEY
  delete process.env.TENCENT_API_KEY
  const env = await startGateway({}, { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }) })
  let page: Awaited<ReturnType<typeof openPage>> | null = null
  try {
    page = await openPage(env)
    const { window } = page
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    byId<HTMLButtonElement>(window, 'settings-btn').click()
    const select = byId<HTMLSelectElement>(window, 'provider-select')
    await waitFor(() => select.options.length === 5, 'provider selector populated')
    assert.equal(select.value, 'deepseek')
    assert.equal([...select.options].some(option => option.textContent?.includes('默认')), false)

    // 选厂商 + 填 Key 后点保存更改：只保存 Key，不再维护固定默认厂商。
    select.value = 'minimax'
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
    const input = byId<HTMLInputElement>(window, 'provider-key-input')
    input.value = 'mm-ui-1234567890'
    byId<HTMLButtonElement>(window, 'settings-save').click()
    await waitFor(() => byId(window, 'settings-layer').hidden === true, 'settings closed after MiniMax key save')
    await waitFor(() => byId(window, 'toast').textContent?.includes('已保存 MiniMax Key'), 'MiniMax key save toast')
    assert.ok(readFileSync(join(env.dataDir, 'credentials.env'), 'utf8').includes('MINIMAX_API_KEY=mm-ui-1234567890'))

    byId<HTMLButtonElement>(window, 'settings-btn').click()
    select.value = 'glm'
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
    input.value = 'glm-ui-1234567890'
    byId<HTMLButtonElement>(window, 'settings-save').click()
    await waitFor(() => byId(window, 'settings-layer').hidden === true, 'settings closed after GLM key save')
    await waitFor(() => byId(window, 'toast').textContent?.includes('已保存 GLM Key'), 'GLM key save toast')
    const creds = readFileSync(join(env.dataDir, 'credentials.env'), 'utf8')
    assert.ok(creds.includes('GLM_API_KEY=glm-ui-1234567890'))
  } finally {
    page?.close()
    await env.cleanup()
    for (const [key, value] of Object.entries(saved)) {
      const envKey = key + '_API_KEY'
      if (value === undefined) delete process.env[envKey]
      else process.env[envKey] = value
    }
  }
})

test('web UI credentials: shows masked local key, env detection hint and clears back to env', async () => {
  const savedEnv = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'sk-env-browser-1234567890'
  const env = await startGateway({}, { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }) })
  const client = await TestClient.authed(env)
  let page: Awaited<ReturnType<typeof openPage>> | null = null
  try {
    const saved = await client.request('credentials.save', { apiKey: 'sk-local-browser-1234567890', baseUrl: '' })
    assert.equal(saved.ok, true)
    page = await openPage(env)
    const { window } = page
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    byId<HTMLButtonElement>(window, 'settings-btn').click()
    const select = byId<HTMLSelectElement>(window, 'provider-select')
    await waitFor(() => select.options.length === 5, 'provider selector populated')
    assert.equal(select.value, 'deepseek')
    const status = byId(window, 'provider-selected-status')
    await waitFor(() => status.textContent?.includes('本机保存'), 'local key status rendered')
    const statusText = status.textContent || ''
    assert.ok(statusText.includes('sk-****'), 'masked key shown')
    assert.ok(!statusText.includes('sk-local-browser-1234567890'), 'plaintext key never rendered')
    assert.equal(byId(window, 'provider-clear-btn').hidden, false, 'clear button visible for app-saved key')

    window.confirm = () => true
    byId<HTMLButtonElement>(window, 'provider-clear-btn').click()
    await waitFor(() => byId(window, 'toast').textContent?.includes('已清除 DeepSeek Key'), 'clear toast')
    await waitFor(() => status.textContent?.includes('系统环境变量'), 'falls back to env key')
    assert.equal(byId(window, 'provider-clear-btn').hidden, true, 'clear button hidden after fallback')
    assert.ok(!status.textContent?.includes('sk-env-browser-1234567890'))
  } finally {
    page?.close()
    client.close()
    await env.cleanup()
    if (savedEnv === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = savedEnv
  }
})

test('web UI onboarding: unconfigured launch shows the dedicated provider/key screen and saves the provider key', async () => {
  const providerEnvKeys = ['DEEPSEEK_API_KEY', 'MINIMAX_API_KEY', 'GLM_API_KEY', 'KIMI_API_KEY', 'TENCENT_API_KEY'] as const
  const savedEnv = Object.fromEntries(providerEnvKeys.map(key => [key, process.env[key]])) as Record<string, string | undefined>
  for (const key of providerEnvKeys) delete process.env[key]
  const env = await startGateway({}, {
    fetchBalances: async () => ({
      balances: [
        {
          name: 'MINIMAX_API_KEY',
          providerName: 'MiniMax',
          provider: 'minimax',
          maskedKey: 'sk-****7890',
          ok: true,
          currency: 'CNY',
          totalBalance: '44.75',
          grantedBalance: '14.75',
          toppedUpBalance: '30.00',
        },
      ],
      fetchedAt: 1,
    }),
  })
  let page: Awaited<ReturnType<typeof openPage>> | null = null
  try {
    page = await openPage(env)
    const { window } = page
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    await waitFor(() => byId(window, 'setup-screen').hidden === false, 'startup key screen shown when key missing')
    assert.equal(byId(window, 'setup-current').hidden, true, 'no current key block while unconfigured')
    assert.equal(byId(window, 'setup-save').textContent, '保存并开始')
    assert.equal(byId(window, 'setup-cancel').textContent, '稍后')
    const select = byId<HTMLSelectElement>(window, 'setup-provider')
    assert.deepEqual(Array.from(select.options).map(option => option.value), ['deepseek', 'minimax', 'glm', 'kimi', 'tencent'])
    assert.equal(select.value, 'deepseek')
    assert.ok(byId(window, 'setup-provider-hint').textContent?.includes('右侧'))

    select.value = 'minimax'
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
    assert.ok(byId(window, 'setup-provider-hint').textContent?.includes('MiniMax'))
    byId<HTMLInputElement>(window, 'setup-api-key').value = 'sk-minimax-onboard-1234567890'
    byId<HTMLButtonElement>(window, 'setup-save').click()
    await waitFor(() => byId(window, 'setup-screen').hidden === true, 'key screen closed after save')
    await waitFor(() => byId(window, 'toast').textContent?.includes('API Key 已更新'), 'saved toast')
    const file = readFileSync(join(env.dataDir, 'credentials.env'), 'utf8')
    assert.ok(file.includes('MINIMAX_API_KEY=sk-minimax-onboard-1234567890'))
    assert.ok(!file.includes('DEEPSEEK_API_KEY='))
    await waitFor(() => byId(window, 'balance-badge').textContent?.includes('44.75'), 'MiniMax balance refreshed after saving key')
    assert.equal(byId(window, 'balance-item').hidden, false, 'balance stays visible when a non-DeepSeek provider key is configured')
  } finally {
    page?.close()
    await env.cleanup()
    for (const key of providerEnvKeys) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  }
})

test('web UI balance badge sums all configured providers', async () => {
  const env = await startGateway({}, {
    fetchBalances: async () => ({
      balances: [
        {
          name: 'DEEPSEEK_API_KEY',
          providerName: 'DeepSeek',
          provider: 'deepseek',
          maskedKey: 'sk-****abcd',
          ok: true,
          currency: 'CNY',
          totalBalance: '12.34',
          grantedBalance: '2.00',
          toppedUpBalance: '10.34',
        },
        {
          name: 'MINIMAX_API_KEY',
          providerName: 'MiniMax',
          provider: 'minimax',
          maskedKey: 'mm-****7890',
          ok: true,
          currency: 'CNY',
          totalBalance: '44.75',
          grantedBalance: '14.75',
          toppedUpBalance: '30.00',
        },
        {
          name: 'GLM_API_KEY',
          providerName: 'GLM',
          provider: 'glm',
          maskedKey: 'gl-****1234',
          ok: true,
          currency: 'CNY',
          totalBalance: '20.00',
          grantedBalance: '0',
          toppedUpBalance: '20.00',
        },
        {
          name: 'KIMI_API_KEY',
          providerName: 'Kimi',
          provider: 'kimi',
          maskedKey: 'sk-****5678',
          ok: true,
          currency: 'CNY',
          totalBalance: '49.31',
          grantedBalance: '0',
          toppedUpBalance: '49.31',
        },
        {
          name: 'TENCENT_API_KEY',
          providerName: '腾讯',
          provider: 'tencent',
          maskedKey: 'sk-****4321',
          ok: false,
          error: '暂不支持通过 API Key 查询余额，请在腾讯云控制台查看',
        },
      ],
      fetchedAt: 1766300000000,
    }),
  })
  const client = await TestClient.authed(env)
  let page: Awaited<ReturnType<typeof openPage>> | null = null
  try {
    for (const [provider, apiKey] of [
      ['deepseek', 'sk-test-deepseek'],
      ['minimax', 'sk-test-minimax'],
      ['glm', 'sk-test-glm'],
      ['kimi', 'sk-test-kimi'],
      ['tencent', 'sk-test-tencent'],
    ] as const) {
      const saved = await client.request('credentials.save', { provider, apiKey })
      assert.equal(saved.ok, true, `credentials.save ${provider} failed: ${JSON.stringify(saved.error)}`)
    }
    page = await openPage(env)
    const { window } = page
    await waitFor(() => byId(window, 'balance-badge').textContent?.includes('¥126.40'), 'multi-provider balance summed')
    assert.ok(byId(window, 'balance-badge').textContent?.includes('(4 家)'))
    const title = byId(window, 'balance-badge').title
    for (const expected of ['DeepSeek', 'MiniMax', 'Kimi', 'GLM', '¥20.00', '腾讯', '暂不支持']) {
      assert.ok(title.includes(expected), `balance tooltip missing ${expected}: ${title}`)
    }
    assert.equal(byId(window, 'balance-item').hidden, false)
    assert.equal(window.document.getElementById('glm-finance-link'), null, 'no separate GLM link button')
    assert.equal(byId(window, 'balance-item').querySelector('.status-hint')?.textContent?.trim(), '', 'no visible refresh hint text')
  } finally {
    page?.close()
    client.close()
    await env.cleanup()
  }
})

test('web UI onboarding: a configured non-DeepSeek provider suppresses the first-run prompt', async () => {
  const providerEnvKeys = ['DEEPSEEK_API_KEY', 'MINIMAX_API_KEY', 'GLM_API_KEY', 'KIMI_API_KEY', 'TENCENT_API_KEY'] as const
  const savedEnv = Object.fromEntries(providerEnvKeys.map(key => [key, process.env[key]])) as Record<string, string | undefined>
  for (const key of providerEnvKeys) delete process.env[key]
  const env = await startGateway({}, { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }) })
  let page: Awaited<ReturnType<typeof openPage>> | null = null
  try {
    writeFileSync(join(env.dataDir, 'credentials.env'), 'MINIMAX_API_KEY=sk-existing-minimax-123456\n')
    page = await openPage(env)
    const { window } = page
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    await waitFor(() => byId<HTMLSelectElement>(window, 'provider-select').options.length === 5, 'credential status loaded')
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.equal(byId(window, 'setup-screen').hidden, true, 'onboarding stays hidden when any provider key exists')
  } finally {
    page?.close()
    await env.cleanup()
    for (const key of providerEnvKeys) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  }
})

test('web UI approval card keeps the raw tool input and the manual reject flow', async () => {
  const env = await startGateway({ approvalTimeoutMs: 5000 }, { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }) })
  let page: Awaited<ReturnType<typeof openPage>> | null = null
  try {
    page = await openPage(env)
    const { window } = page
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')

    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')

    byId<HTMLTextAreaElement>(window, 'prompt-input').value = 'APPROVAL please'
    byId<HTMLButtonElement>(window, 'send-btn').click()
    await waitFor(() => !byId(window, 'approval-layer').hidden, 'approval modal visible')

    const body = byId(window, 'approval-body')
    const bodyText = body.textContent || ''
    assert.ok(bodyText.includes('C:/outside/fake.txt'), 'raw model input must stay visible next to the hint')
    assert.ok(bodyText.includes('完整工具入参'), 'existing raw input section stays')
    assert.equal(byId<HTMLButtonElement>(window, 'approval-reject').disabled, false)

    byId<HTMLButtonElement>(window, 'approval-reject').click()
    await waitFor(() => byId(window, 'approval-layer').hidden, 'approval modal closed after reject')
    await waitFor(() => byId(window, 'transcript').textContent?.includes('rejected'), 'rejected reply rendered')
  } finally {
    page?.close()
    await env.cleanup()
  }
})

test('web UI gives local capability tool cards Chinese names and product-safe output', async () => {
  const env = await startGateway({}, { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }) })
  let page: Awaited<ReturnType<typeof openPage>> | null = null
  let client: TestClient | null = null
  try {
    client = await TestClient.authed(env)
    page = await openPage(env)
    const { window } = page
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')

    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')

    const listed = await client.request('session.list')
    const sessionId = listed.data.sessions[0].id as string
    const tools = [
      { toolCallId: 'tc-capability', name: 'use_capability', input: { name: 'local-model' } },
      { toolCallId: 'tc-local-list', name: 'local_model_list', input: {} },
      { toolCallId: 'tc-local-complete', name: 'local_model_complete', input: { model: 'qwen3:4b', prompt: ' summarize ' } },
    ]
    tools.forEach((tool, index) => {
      pushServerMessage(window, {
        type: 'event',
        sessionId,
        seq: 2101 + index,
        ts: Date.now() + index,
        event: { type: 'tool_call', kind: 'execute', status: 'in_progress', ...tool },
      })
    })

    const nameEls = await waitFor(() => {
      const nodes = window.document.querySelectorAll<HTMLElement>('.tool-card .tool-name')
      return nodes.length === 3 ? nodes : null
    }, 'three localized tool cards')
    assert.deepEqual(Array.from(nameEls, node => node.textContent), [
      '加载能力包',
      '本机模型列表',
      '本机模型处理',
    ])
    assert.deepEqual(Array.from(nameEls, node => node.title), [
      'use_capability',
      'local_model_list',
      'local_model_complete',
    ])

    pushServerMessage(window, {
      type: 'event',
      sessionId,
      seq: 2104,
      ts: Date.now() + 4,
      event: {
        type: 'tool_call_update',
        toolCallId: 'tc-local-list',
        status: 'completed',
        content: [{
          type: 'text',
          text: '本机 Ollama 已安装模型（http://127.0.0.1:11434；OLLAMA_BASE_URL）：\n- qwen3:4b',
        }],
      },
    })
    pushServerMessage(window, {
      type: 'event',
      sessionId,
      seq: 2105,
      ts: Date.now() + 5,
      event: {
        type: 'tool_call_update',
        toolCallId: 'tc-local-complete',
        status: 'completed',
        content: [{ type: 'text', text: '—— qwen3:4b · completion 1 tokens · 总耗时 0.1s' }],
      },
    })

    const findOutput = (toolCallId: string) => {
      const card = Array.from(window.document.querySelectorAll<HTMLElement>('.tool-card'))
        .find(node => node.querySelector('.tool-id')?.textContent === toolCallId)
      return card?.querySelector<HTMLElement>('.tool-output') ?? null
    }
    const listOutput = await waitFor(() => {
      const node = findOutput('tc-local-list')
      return node?.textContent?.includes('qwen3:4b') ? node : null
    }, 'local model list output is rendered')
    assert.ok(listOutput.textContent?.includes('本机模型服务 已安装模型（本机模型服务地址；本机模型服务地址设置）'))
    assert.doesNotMatch(listOutput.textContent ?? '', /ollama|11434/i)

    const completeOutput = await waitFor(() => {
      const node = findOutput('tc-local-complete')
      return node?.textContent?.includes('qwen3:4b') ? node : null
    }, 'local model completion output is rendered')
    assert.ok(completeOutput.textContent?.includes('completion 1 tokens'))
    assert.doesNotMatch(byId(window, 'transcript').textContent ?? '', /ollama|11434/i)
  } finally {
    page?.close()
    await env.cleanup()
  }
})

function pushServerMessage(window: JSDOM['window'], msg: unknown): void {
  const socket = (window as unknown as { __lastSocket?: { onmessage?: (ev: { data: string }) => void } }).__lastSocket
  assert.ok(socket && typeof socket.onmessage === 'function', 'page websocket has an onmessage handler')
  socket.onmessage({ data: JSON.stringify(msg) })
}

test('status rail badges follow the current model and skip steps without measurable speed', async () => {
  const env = await startGateway({}, { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }) })
  let page: Awaited<ReturnType<typeof openPage>> | null = null
  let client: TestClient | null = null
  try {
    client = await TestClient.authed(env)
    page = await openPage(env)
    const { window } = page
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')

    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')
    const listed = await client.request('session.list')
    const sessionId = listed.data.sessions[0].id as string

    await waitFor(() => (byId(window, 'cost-badge').textContent || '').includes('今日耗费 ¥0.00'), 'initial today cost badge')

    pushServerMessage(window, { type: 'event', sessionId, seq: 101, ts: Date.now(), event: { type: 'usage', used: 42, size: 1000 } })
    await waitFor(() => (byId(window, 'usage-badge').textContent || '').includes('上下文 42 / 1.0k (4.2%)'), 'context badge updated')

    pushServerMessage(window, {
      type: 'event', sessionId, seq: 102, ts: Date.now(), event: {
        type: 'telemetry', turn: 1, step: 1, model: 'fake-model',
        inputTokens: 60, outputTokens: 20, cacheReadTokens: 940, cacheWriteTokens: 0,
        contextInputTokens: 1000, cacheHitRate: 0.94, stepDurationMs: 1200, tokensPerSecond: 50,
      },
    })
    pushServerMessage(window, {
      type: 'event', sessionId, seq: 103, ts: Date.now(), event: {
        type: 'telemetry', turn: 1, step: 2, model: 'fake-model',
        inputTokens: 40, outputTokens: 2, cacheReadTokens: 960, cacheWriteTokens: 0,
        contextInputTokens: 1000, cacheHitRate: 0.96, stepDurationMs: 500, tokensPerSecond: null,
      },
    })
    await waitFor(() => (byId(window, 'cache-badge').textContent || '').includes('缓存命中 96.0%'), 'cache badge shows latest step')
    const cacheTitle = byId(window, 'cache-badge').title
    assert.ok(cacheTitle.includes('会话累计（全部模型）'), `cache title missing session total: ${cacheTitle}`)
    assert.ok(cacheTitle.includes('2 次模型调用'), `cache title missing call count: ${cacheTitle}`)
    // 徽标在最近一步之外同时给出本模型会话加权累计（两步 940/1000 + 960/1000 = 95.0%），
    // 防止大批量新工具结果造成的单步瞬时走低被误读为缓存退化。
    const cacheText = byId(window, 'cache-badge').textContent || ''
    assert.ok(cacheText.includes('累计 95.0%（2 次）'), `cache badge missing model-scoped cumulative: ${cacheText}`)
    assert.ok(cacheTitle.includes('本模型会话累计：95.0%（2 次调用'), `cache title missing model cumulative: ${cacheTitle}`)

    // 最新一步没有可计算速度（输出过短），徽标回退到最近一条可计算速度的步，标题措辞与实际取值一致。
    await waitFor(() => (byId(window, 'speed-badge').textContent || '').includes('速度 50.0 tok/s'), 'speed badge falls back to measured step')
    const speedTitle = byId(window, 'speed-badge').title
    assert.ok(speedTitle.includes('当前模型最近一条可计算速度的步'), `speed title must match fallback semantics: ${speedTitle}`)
    assert.ok(!speedTitle.includes('最近一步生成速度'), 'speed title must not claim the latest step')

    // 其他模型的 telemetry 不影响当前模型的缓存/速度徽标。
    pushServerMessage(window, {
      type: 'event', sessionId, seq: 104, ts: Date.now(), event: {
        type: 'telemetry', turn: 1, step: 1, model: 'glm-5.3',
        inputTokens: 100, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0,
        contextInputTokens: 100, cacheHitRate: 0, stepDurationMs: 800, tokensPerSecond: 12,
      },
    })
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
    assert.ok((byId(window, 'cache-badge').textContent || '').includes('缓存命中 96.0%'), 'other model telemetry must not change cache badge')
    assert.ok((byId(window, 'speed-badge').textContent || '').includes('速度 50.0 tok/s'), 'other model telemetry must not change speed badge')
  } finally {
    client?.close()
    page?.close()
    await env.cleanup()
  }
})

test('long transcripts can load older events and show a jump-to-latest button when scrolled up', async () => {
  const env = await startGateway({ maxEventsInMemory: 3 })
  const client = await TestClient.authed(env)
  let page: Awaited<ReturnType<typeof openPage>> | null = null
  try {
    const created = await client.request('session.create', { workspace: env.workspace })
    assert.equal(created.ok, true, `session.create failed: ${JSON.stringify(created.error)}`)
    const sessionId = created.data.session.id
    const prompted = await client.request('session.prompt', { sessionId, text: 'ECHO history-check' })
    assert.equal(prompted.ok, true, `session.prompt failed: ${JSON.stringify(prompted.error)}`)

    page = await openPage(env)
    const { window } = page
    const doc = window.document
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    await waitFor(() => doc.querySelectorAll('#sessions .session-row').length, 'session row rendered')
    doc.querySelector<HTMLButtonElement>('#sessions .session-item')?.click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'session opened')
    await waitFor(() => doc.querySelector('#transcript .load-earlier'), 'load-earlier button shown for trimmed transcript')
    assert.equal(doc.querySelectorAll('#transcript .msg.user').length, 0, 'trimmed window hides the original user message')

    doc.querySelector<HTMLButtonElement>('#transcript .load-earlier')?.click()
    await waitFor(() => doc.querySelectorAll('#transcript .msg.user').length > 0, 'older user message restored from disk')
    assert.ok(doc.querySelector('#transcript .msg.user')?.textContent?.includes('ECHO history-check'))
    await waitFor(() => !doc.querySelector('#transcript .load-earlier'), 'load-earlier button gone after full history loaded')

    // 模拟滚动几何：离开底部时出现「最新回复」悬浮按钮，点它回到底部后隐藏。
    const transcript = byId(window, 'transcript')
    Object.defineProperty(transcript, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(transcript, 'clientHeight', { configurable: true, value: 400 })
    transcript.scrollTop = 0
    transcript.dispatchEvent(new window.Event('scroll'))
    const jump = byId(window, 'to-latest')
    assert.equal(jump.hidden, false, 'jump-to-latest visible when scrolled away from bottom')
    ;(transcript as unknown as { scrollTo?: unknown }).scrollTo = undefined
    jump.click()
    assert.equal(transcript.scrollTop, 1000, 'jump-to-latest scrolls to the newest reply')
    transcript.dispatchEvent(new window.Event('scroll'))
    assert.equal(jump.hidden, true, 'jump-to-latest hidden when near the bottom')
  } finally {
    page?.close()
    client.close()
    await env.cleanup()
  }
})

test('sidebar inline rename commits through session.rename and keeps the active empty row', async () => {
  const env = await startGateway()
  const page = await openPage(env)
  const { window } = page
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')

    // An active session that has never been prompted (empty title) must still show its row.
    const renameBtn = await waitFor(
      () => window.document.querySelector<HTMLButtonElement>('.session-row.active .session-rename-btn'),
      'rename button on active row',
    )
    renameBtn.click()

    const input = await waitFor(
      () => window.document.querySelector<HTMLInputElement>('.session-rename-input'),
      'inline rename input',
    )
    assert.ok(input.value === '', 'fresh session starts with an empty title editor')
    input.value = '侧栏重命名冒烟'
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))

    await waitFor(() => {
      const span = window.document.querySelector('.session-row.active .session-title')
      return span?.textContent === '侧栏重命名冒烟'
    }, 'renamed title rendered in sidebar')

    // Re-open the editor and cancel with Escape: title must stay unchanged.
    window.document.querySelector<HTMLButtonElement>('.session-row.active .session-rename-btn')?.click()
    const input2 = await waitFor(
      () => window.document.querySelector<HTMLInputElement>('.session-rename-input'),
      'second rename input',
    )
    input2.value = '不该生效的名字'
    input2.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await waitFor(() => {
      const span = window.document.querySelector('.session-row.active .session-title')
      return span?.textContent === '侧栏重命名冒烟'
    }, 'escape cancels rename')
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('settings modal exposes the export folder chooser populated from the gateway', async () => {
  const env = await startGateway()
  const page = await openPage(env)
  const { window } = page
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    byId<HTMLButtonElement>(window, 'settings-btn').click()
    const input = await waitFor(
      () => byId<HTMLInputElement>(window, 'export-dir-input'),
      'export dir input rendered',
    )
    await waitFor(() => /exports/.test(input.value), 'export dir populated with default exports path')
    assert.ok(window.document.querySelector('#export-dir-pick'), 'pick button present')
    assert.ok(window.document.querySelector('#export-dir-open'), 'open button present')
    const reset = byId<HTMLButtonElement>(window, 'export-dir-reset')
    assert.equal(reset.hidden, true, 'reset hidden while on the default folder')
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('knowledge tab shows index status, local empty search hint and grounded-empty answer', async () => {
  const env = await startGateway({}, { listLocalModels: async () => ['qwen3.5:4b', 'qwen2.5:7b'] })
  const page = await openPage(env)
  const { window } = page
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')

    const tab = byId<HTMLButtonElement>(window, 'tab-knowledge')
    assert.equal(tab.textContent?.includes('知识库'), true)
    tab.click()
    assert.equal(byId(window, 'pane-knowledge').hidden, false, 'knowledge pane shown')

    const input = await waitFor(() => byId<HTMLTextAreaElement>(window, 'kb-input'), 'knowledge input rendered')
    assert.ok(window.document.querySelector('#kb-ask-btn'), 'ask button present')
    assert.ok(window.document.querySelector('#kb-reindex-btn'), 'reindex button present')

    // Empty temp data dir: first show auto-runs a (zero-session) reindex and fills status.
    await waitFor(
      () => /已索引 0 会话/.test(byId(window, 'kb-status').textContent || ''),
      'zero-session index status',
      15000,
    )
    await waitFor(
      () => window.document.querySelectorAll('#kb-local-model-list option').length === 2,
      'local model datalist populated from knowledge.status',
      8000,
    )

    // Debounced local search against an empty index renders the empty hint.
    input.value = '备份'
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
    const empty = await waitFor(
      () => {
        const node = byId(window, 'kb-empty')
        return !node.hidden && /没有匹配/.test(node.textContent || '') ? node : null
      },
      'empty search hint',
      15000,
    )
    assert.ok(empty)

    // Ask on a zero-hit query returns the grounded:false guidance without needing a cloud key.
    byId<HTMLButtonElement>(window, 'kb-ask-btn').click()
    const answer = await waitFor(
      () => {
        const node = byId(window, 'kb-answer')
        return !node.hidden && /没有检索到相关片段/.test(node.textContent || '') ? node : null
      },
      'no-ground guidance answer',
      15000,
    )
    assert.ok(answer)
    assert.equal(window.document.querySelectorAll('.kb-hit').length, 0, 'no source cards for empty grounding')
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('knowledge document hits render note label/path and clicking opens via the gateway', async () => {
  const opened: Array<{ abs: string; rel: string }> = []
  const env = await startGateway({}, {
    openDocument: async (abs: string, rel: string) => {
      opened.push({ abs, rel })
    },
  })
  const marker = `紫袋鼠UI笔记${Date.now().toString(36)}`
  const vaultDir = join(env.dir, 'vault')
  mkdirSync(join(vaultDir, '对话沉淀'), { recursive: true })
  writeFileSync(
    join(vaultDir, '对话沉淀', 'ui-note.md'),
    `# UI 笔记标题\n\n${marker}：每周备份安排的界面验证内容。\n`,
  )
  const page = await openPage(env)
  const { window } = page
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    byId<HTMLButtonElement>(window, 'tab-knowledge').click()
    assert.equal(byId(window, 'pane-knowledge').hidden, false, 'knowledge pane shown')

    // 空库首次打开会自动 force reindex，把预置的只读 vault 笔记纳入状态行。
    await waitFor(
      () => /1 笔记/.test(byId(window, 'kb-status').textContent || ''),
      'vault note reflected in status',
      15000,
    )

    const input = byId<HTMLTextAreaElement>(window, 'kb-input')
    input.value = marker
    input.dispatchEvent(new window.Event('input', { bubbles: true }))

    const card = await waitFor(
      () =>
        [...window.document.querySelectorAll<HTMLButtonElement>('#kb-results .kb-hit')].find(
          node =>
            node.textContent?.includes(marker) === true &&
            node.querySelector('.kb-hit-meta')?.textContent?.startsWith('笔记') === true,
        ) || null,
      'document hit card with note label',
      15000,
    )
    assert.ok(card.querySelector('.kb-hit-title')?.textContent?.includes('UI 笔记标题'), 'note title rendered')
    assert.equal(
      card.querySelector('.kb-hit-path')?.textContent,
      '对话沉淀/ui-note.md',
      'vault-relative path rendered with forward slashes',
    )

    card.click()
    await waitFor(() => opened[0]?.rel === '对话沉淀/ui-note.md', 'card click calls knowledge.openDocument', 10000)
    assert.ok(opened[0]?.abs.endsWith(join('对话沉淀', 'ui-note.md')), 'opener receives the resolved absolute path')
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('sidebar search finds the live session and row export saves Markdown via the gateway', async () => {
  const env = await startGateway()
  const page = await openPage(env)
  const { window } = page
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')

    const marker = `蓝莓UI搜索${Date.now().toString(36)}`
    const prompt = byId<HTMLTextAreaElement>(window, 'prompt-input')
    prompt.value = marker
    byId<HTMLButtonElement>(window, 'send-btn').click()
    await waitFor(
      () => byId(window, 'transcript').textContent?.includes(marker),
      'prompt rendered into transcript',
    )

    // Type into the sidebar search box and wait for a grouped match.
    const search = byId<HTMLInputElement>(window, 'session-search-input')
    search.value = marker
    search.dispatchEvent(new window.Event('input', { bubbles: true }))
    const match = await waitFor(
      () => [...window.document.querySelectorAll<HTMLButtonElement>('.search-match')]
        .find(node => node.querySelector('.sm-meta')?.textContent?.startsWith('我') && node.textContent?.includes(marker)),
      'user-message search result for marker',
      10000,
    )
    assert.ok(match.querySelector('.sm-meta')?.textContent?.includes('我'))
    match.click()

    await waitFor(
      () => window.document.querySelectorAll('#sessions .session-row').length > 0 && search.value === '',
      'click result clears search and returns to session list',
    )

    // The topbar dropdown was removed (it covered the transcript); export is now a
    // hover icon on the active session row that asks the gateway to write the .md
    // to disk and reveal it (WebView2 drops both blob: and attachment downloads).
    assert.equal(window.document.querySelector('#export-menu'), null, 'topbar export dropdown removed')
    process.env.ZHIXU_LING_NO_SHELL = '1'
    const rowExport = await waitFor(
      () => window.document.querySelector<HTMLButtonElement>('.session-row.active .session-export-btn'),
      'row export button visible',
    )
    rowExport.click()
    await waitFor(
      () => /已(导出|保存)/.test(byId(window, 'toast').textContent ?? ''),
      'disk-export success toast',
      8000,
    )
    assert.ok(byId(window, 'toast').textContent?.includes('.md'))
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('row distill button writes a vault note and knowledge tab exposes batch/toggle/local-generator controls', async () => {
  const distillCalls: Array<{ kind: string }> = []
  const env = await startGateway({}, {
    knowledgeFetch: (async (_url: string, init: { body?: string }) => {
      const body = JSON.parse(init.body || '{}')
      const kind = String(body.messages?.[0]?.content || '').includes('对话沉淀助手') ? 'distill' : 'ask'
      distillCalls.push({ kind })
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'deepseek-flash',
          choices: [{ message: { content: '# UI 沉淀笔记\n\n## 关键结论与决定\n- 前端按钮链路验证通过。\n' } }],
        }),
      }
    }) as unknown as typeof fetch,
  })
  writeFileSync(join(env.dataDir, 'credentials.env'), 'DEEPSEEK_API_KEY=test-ui-distill-key\n')
  const page = await openPage(env)
  const { window } = page
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')

    // A substantive prompt (>30 user chars) makes the session distillable even before the reply lands.
    const prompt = byId<HTMLTextAreaElement>(window, 'prompt-input')
    prompt.value = '请把这次关于知识库沉淀按钮的界面验证过程记录下来，包含点击位置与预期 toast 文案。'
    byId<HTMLButtonElement>(window, 'send-btn').click()
    await waitFor(
      () => byId(window, 'transcript').textContent?.includes('知识库沉淀按钮'),
      'prompt rendered into transcript',
    )

    const distillBtn = await waitFor(
      () => window.document.querySelector<HTMLButtonElement>('.session-row.active .session-distill-btn'),
      'row distill button rendered',
      10000,
    )
    distillBtn.click()
    await waitFor(
      () => /已沉淀为笔记/.test(byId(window, 'toast').textContent ?? ''),
      'distill success toast',
      15000,
    )
    await waitFor(
      () => distillCalls.some(c => c.kind === 'distill'),
      'distill cloud call made through the injected fetch',
    )
    const vaultDistillDir = join(env.dir, 'vault', '对话沉淀')
    const note = await waitFor(
      () => {
        try {
          const files = readdirSync(vaultDistillDir).filter(n => n.endsWith('.md'))
          return files.length === 1 ? files[0] : null
        } catch {
          return null
        }
      },
      'one distilled markdown note on disk',
      5000,
    )
    assert.ok(note.includes('.md'))

    // Knowledge tab exposes the batch button and the two persisted toggles.
    byId<HTMLButtonElement>(window, 'tab-knowledge').click()
    const allBtn = await waitFor(
      () => byId(window, 'kb-distill-all-btn'),
      'distill-all button present',
    )
    assert.ok(allBtn)
    const autoBox = byId<HTMLInputElement>(window, 'kb-auto-distill')
    assert.equal(autoBox.checked, false, 'auto-distill defaults off')
    assert.equal(window.document.getElementById('kb-trust'), null, 'trust is fixed policy, not a UI switch')
    assert.equal(window.document.getElementById('kb-ask-distilled'), null, 'distilled echo is config-only')

    autoBox.click()
    await waitFor(
      () => {
        try {
          const cfg = JSON.parse(readFileSync(join(env.dir, 'absent-config.json'), 'utf8'))
          return cfg.knowledgeAutoDistill === true
        } catch {
          return false
        }
      },
      'auto-distill toggle persisted to config.json',
      8000,
    )
    await waitFor(() => autoBox.checked === true, 'checkbox reflects server state')

    // Local-generator controls: off by default, model tag locked until enabled.
    const localBox = byId<HTMLInputElement>(window, 'kb-local-gen')
    const modelInput = byId<HTMLInputElement>(window, 'kb-local-model')
    const askBtn = byId<HTMLButtonElement>(window, 'kb-ask-btn')
    assert.equal(localBox.checked, false, 'local generation defaults off')
    assert.equal(modelInput.value, 'qwen3.5:4b')
    // disabled 由首次 knowledge.status 往返后的 kbSyncToggles 同步；CI 高并发下不能假设已完成，显式等待。
    await waitFor(() => modelInput.disabled === true, 'model tag locked while local mode off', 8000)
    assert.ok(askBtn.textContent?.includes('云 Flash'), 'ask button shows cloud label by default')

    localBox.click()
    await waitFor(
      () => {
        try {
          const cfg = JSON.parse(readFileSync(join(env.dir, 'absent-config.json'), 'utf8'))
          return cfg.knowledgeLocalGeneration === true
        } catch {
          return false
        }
      },
      'local-generator toggle persisted to config.json',
      8000,
    )
    await waitFor(
      () => localBox.checked === true && modelInput.disabled === false,
      'local controls reflect enabled state',
    )
    await waitFor(
      () => askBtn.textContent?.includes('qwen3.5:4b') === true,
      'ask button switches to the local model label',
    )

    // Editing the tag persists after the change event.
    modelInput.value = 'qwen2.5:7b'
    modelInput.dispatchEvent(new window.Event('change', { bubbles: true }))
    await waitFor(
      () => {
        try {
          const cfg = JSON.parse(readFileSync(join(env.dir, 'absent-config.json'), 'utf8'))
          return cfg.knowledgeLocalModel === 'qwen2.5:7b'
        } catch {
          return false
        }
      },
      'edited local model tag persisted',
      8000,
    )
    await waitFor(
      () => askBtn.textContent?.includes('qwen2.5:7b') === true,
      'ask button follows the edited tag',
    )
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('sidebar per-model token panel renders ledger rows and range switching works', async () => {
  const env = await startGateway()
  const page = await openPage(env)
  const { window } = page
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway connected')

    // Seed today's ledger with a legacy alias + a second vendor + eight extra models
    // (10 rows total, past the old 8-row truncation) before switching range.
    const usageDir = join(env.dataDir, 'usage')
    mkdirSync(usageDir, { recursive: true })
    writeFileSync(join(usageDir, `${beijingDate(Date.now())}.jsonl`), [
      JSON.stringify({ key: 'ui-1:seq1', ts: Date.now(), model: 'deepseek-v4-flash', inputTokens: 1200, outputTokens: 300, cacheReadTokens: 40_000, cacheWriteTokens: 0 }),
      JSON.stringify({ key: 'ui-2:seq1', ts: Date.now(), model: 'glm-5.4', inputTokens: 200, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      JSON.stringify({ key: 'ui-3:seq1', ts: Date.now(), model: 'kimi-k3.2-flash', inputTokens: 300, outputTokens: 100, cacheReadTokens: 20_000, cacheWriteTokens: 1500, cacheWrite5mTokens: 1000, cacheWrite1hTokens: 500 }),
      ...Array.from({ length: 7 }, (_, i) => JSON.stringify({
        key: `ui-extra-${i + 1}:seq1`,
        ts: Date.now(),
        model: `zz-scroll-test-${String.fromCharCode(97 + i)}`,
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      })),
    ].join('\n'))

    // "全部" is active at load and its initial request hit the empty dir; switch to 今日 to refetch.
    const todayBtn = window.document.querySelector<HTMLButtonElement>('.mu-seg-btn[data-days="1"]')
    assert.ok(todayBtn, 'range switch rendered')
    todayBtn.click()

    const firstName = await waitFor(
      () => window.document.querySelector<HTMLElement>('#model-usage-list .mu-name')?.textContent?.includes('deepseek-flash')
        ? window.document.querySelector<HTMLElement>('#model-usage-list .mu-name')
        : null,
      'canonical deepseek row rendered',
      10_000,
    )
    assert.ok(firstName)
    const listEl = window.document.getElementById('model-usage-list')
    assert.ok(listEl, 'model usage list rendered')
    const rows = window.document.querySelectorAll('#model-usage-list .mu-row')
    assert.equal(rows.length, 10, 'every model row renders into the list (no 8-row truncation footnote)')
    const cacheLine = window.document.querySelector<HTMLElement>('#model-usage-cache')
    assert.ok(cacheLine && cacheLine.textContent?.includes('缓存命中'), 'cache health summary line rendered')
    assert.ok(cacheLine?.textContent?.includes('净省 ¥'), 'cache savings shown in the summary line')
    assert.ok(cacheLine?.title.includes('读写比'), 'read/write ratio moved into the hover title')
    assert.ok(cacheLine?.title.includes('TTL 分布：5m 67% · 1h 33%'), 'TTL write distribution shown when writes exist')
    assert.ok(cacheLine?.title.includes('预估节省'), 'estimated savings explanation in hover title')
    assert.equal(window.document.body.textContent?.includes('未展开'), false, 'old overflow footnote is gone')
    assert.ok(window.document.getElementById('model-usage-wrap')?.contains(listEl), 'list wrapped for edge-fade affordance')
    assert.ok(window.document.querySelector('.status-group-cost #model-usage'), 'cost group joins the rail flex-shrink chain so only the list scrolls')
    // 常驻脚注已移除，完整口径收进标题悬停提示，界面不铺解释性文字。
    assert.equal(window.document.querySelector('.mu-foot'), null, 'visible footnote removed')
    assert.ok(
      window.document.querySelector<HTMLElement>('.mu-title')?.title.includes('缓存读'),
      'footnote explanation preserved as the title tooltip',
    )
    // jsdom 无真实布局：offsetHeight=0 时 JS 不写内联高度，由 CSS 兜底为恰好 4 张 42px 卡 + 3 个 5px 间距。
    const listStyle = window.getComputedStyle(listEl)
    assert.equal(listStyle.overflowY, 'auto', 'excess rows scroll inside the list instead of stretching the rail')
    assert.equal(listStyle.maxHeight, '183px', 'list viewport capped at four rows')
    assert.equal(listStyle.minHeight, '60px', 'list keeps a floor while shrinking inside a short rail')
    assert.equal(listStyle.scrollbarWidth, 'auto', 'standard scrollbar-width stays unset so the Chromium webkit bar (6px, no arrow buttons) is not bypassed')
    assert.ok(window.document.querySelector<HTMLElement>('#model-usage-list .mu-total')?.textContent?.includes('万'), 'compact token total shown')
    assert.equal(todayBtn.classList.contains('active'), true, 'today segment active')
    const allBtn = window.document.querySelector<HTMLButtonElement>('.mu-seg-btn[data-days="0"]')
    assert.equal(allBtn?.classList.contains('active'), false)
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('file tree creates, edits, renames and deletes workspace entries', async () => {
  const env = await startGateway()
  writeFileSync(join(env.workspace, 'edit.txt'), 'old text\n')
  writeFileSync(join(env.workspace, 'shot.png'), Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64'))
  writeFileSync(join(env.workspace, 'tone.mp3'), Buffer.concat([Buffer.from('ID3\u0004\u0000\u0000\u0000\u0000', 'binary'), Buffer.alloc(512, 7)]))
  writeFileSync(join(env.workspace, 'clip.mp4'), Buffer.concat([Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]), Buffer.alloc(512, 8)]))
  process.env.ZHIXU_LING_NO_SHELL = '1'
  const page = await openPage(env)
  const { window } = page
  window.confirm = () => true
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway connected')
    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'session selected')

    byId<HTMLButtonElement>(window, 'tab-files').click()
    await waitFor(
      () => window.document.querySelector('.file-node[data-path="edit.txt"]'),
      'seeded file rendered',
    )

    byId<HTMLButtonElement>(window, 'file-new-dir-btn').click()
    const rootForm = await waitFor(
      () => window.document.querySelector<HTMLFormElement>('#file-tree > .file-inline-form'),
      'root new-folder form rendered',
    )
    const rootName = rootForm.querySelector<HTMLInputElement>('input')
    assert.ok(rootName)
    rootName.value = 'docs'
    rootForm.querySelector<HTMLButtonElement>('button[type="submit"]')?.click()
    const docsNode = await waitFor(
      () => window.document.querySelector<HTMLElement>('.file-node[data-path="docs"]'),
      'new folder rendered',
    )
    await waitFor(
      () => docsNode.querySelector('.file-row.dir.open'),
      'new folder expanded',
    )
    assert.equal(existsSync(join(env.workspace, 'docs')), true)

    const newFileInDir = docsNode.querySelector<HTMLButtonElement>('.file-action[title="在此文件夹新建文件"]')
    assert.ok(newFileInDir)
    newFileInDir.click()
    const childForm = await waitFor(
      () => window.document.querySelector<HTMLFormElement>('.file-node[data-path="docs"] > .file-children > .file-inline-form'),
      'child new-file form rendered',
    )
    const childName = childForm.querySelector<HTMLInputElement>('input')
    assert.ok(childName)
    childName.value = 'note.txt'
    childForm.querySelector<HTMLButtonElement>('button[type="submit"]')?.click()
    await waitFor(
      () => window.document.querySelector('.file-node[data-path="docs/note.txt"]'),
      'nested new file rendered',
    )
    assert.equal(existsSync(join(env.workspace, 'docs', 'note.txt')), true)

    const editNode = window.document.querySelector<HTMLElement>('.file-node[data-path="edit.txt"]')
    assert.ok(editNode)
    editNode.querySelector<HTMLButtonElement>('.file-row')?.click()
    await waitFor(() => !byId(window, 'preview-layer').hidden, 'preview opened')
    const editBtn = await waitFor(
      () => {
        const button = byId<HTMLButtonElement>(window, 'preview-edit-btn')
        return button.hidden ? null : button
      },
      'preview edit button visible',
    )
    editBtn.click()
    const editor = await waitFor(
      () => window.document.querySelector<HTMLTextAreaElement>('.preview-editor'),
      'file editor rendered',
    )
    editor.value = 'changed from ui\n'
    editor.dispatchEvent(new window.Event('input', { bubbles: true }))
    const saveBtn = byId<HTMLButtonElement>(window, 'preview-save-btn')
    await waitFor(() => !saveBtn.disabled, 'save becomes enabled after edit')
    saveBtn.click()
    await waitFor(
      () => {
        try {
          return readFileSync(join(env.workspace, 'edit.txt'), 'utf8') === 'changed from ui\n'
        } catch {
          return false
        }
      },
      'edited file saved to disk',
    )
    await waitFor(
      () => !window.document.querySelector('.preview-editor'),
      'editor exits after save',
    )

    byId<HTMLButtonElement>(window, 'preview-close').click()
    await waitFor(() => byId(window, 'preview-layer').hidden, 'preview closed')

    const renameBtn = await waitFor(
      () => window.document.querySelector<HTMLButtonElement>('.file-node[data-path="edit.txt"] .file-action[title="重命名文件"]'),
      'rename action rendered',
    )
    renameBtn.click()
    const renameForm = await waitFor(
      () => window.document.querySelector<HTMLFormElement>('.file-node[data-path="edit.txt"] .file-inline-form'),
      'rename form rendered',
    )
    const renameInput = renameForm.querySelector<HTMLInputElement>('input')
    assert.ok(renameInput)
    renameInput.value = 'renamed.txt'
    renameForm.querySelector<HTMLButtonElement>('button[type="submit"]')?.click()
    await waitFor(
      () => window.document.querySelector('.file-node[data-path="renamed.txt"]'),
      'renamed file rendered',
    )
    assert.equal(existsSync(join(env.workspace, 'edit.txt')), false)
    assert.equal(existsSync(join(env.workspace, 'renamed.txt')), true)

    const deleteBtn = await waitFor(
      () => window.document.querySelector<HTMLButtonElement>('.file-node[data-path="renamed.txt"] .file-action.danger'),
      'delete action rendered',
    )
    deleteBtn.click()
    await waitFor(
      () => !window.document.querySelector('.file-node[data-path="renamed.txt"]'),
      'deleted file disappears from tree',
    )
    assert.equal(existsSync(join(env.workspace, 'renamed.txt')), false)

    // D56：图片文件可在预览弹窗直接查看；文件行与预览弹窗都有资源管理器定位入口。
    const shotNode = await waitFor(
      () => window.document.querySelector<HTMLElement>('.file-node[data-path="shot.png"]'),
      'seeded image file rendered',
    )
    const revealInTree = shotNode.querySelector<HTMLButtonElement>('.file-action[title="在资源管理器中显示"]')
    assert.ok(revealInTree, 'file row reveal action rendered')
    revealInTree.click()
    await waitFor(
      () => (byId(window, 'toast').textContent || '').includes('资源管理器'),
      'row reveal WS completes with toast',
    )

    shotNode.querySelector<HTMLButtonElement>('button.file-row')?.click()
    const previewImg = await waitFor(
      () => window.document.querySelector<HTMLImageElement>('#preview-body img.preview-image'),
      'image preview renders inline',
    )
    assert.match(previewImg.src, /^data:image\/png;base64,/)
    const previewReveal = byId<HTMLButtonElement>(window, 'preview-reveal-btn')
    assert.equal(previewReveal.hidden, false, 'preview reveal action visible for image')
    previewReveal.click()
    await waitFor(
      () => (byId(window, 'toast').textContent || '').includes('资源管理器'),
      'preview reveal WS completes with toast',
    )
    byId<HTMLButtonElement>(window, 'preview-close').click()
    await waitFor(() => byId(window, 'preview-layer').hidden, 'preview closed')

    // 工具图片提取兼容 ACP 嵌套/扁平 MCP 形态，并拒绝 SVG 进入 <img>。
    const extract = (window as unknown as {
      ZhixuLingUI: { extractToolImages(content: unknown[]): Array<{ src: string }> }
    }).ZhixuLingUI.extractToolImages
    const images = extract([
      { type: 'content', content: { type: 'image', mimeType: 'image/png', data: ONE_PIXEL_PNG_BASE64 } },
      { type: 'text', text: 'caption' },
    ])
    assert.equal(images.length, 1)
    assert.match(images[0].src, /^data:image\/png;base64,/)
    assert.equal(extract([{ type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz48L3N2Zz4=' }]).length, 0)

    // D58：助手 Markdown 里的 workspace 图片路径（inline code）渲染成芯片，点击直接开图片预览。
    const mdHost = window.document.createElement('div')
    window.document.body.append(mdHost)
    mdHost.append(window.ZhixuLingUI.markdownToFragment('成片路径：`' + join(env.workspace, 'shot.png') + '`'))
    const pathChip = mdHost.querySelector<HTMLButtonElement>('button.md-img-path')
    assert.ok(pathChip, 'local image inline-code rendered as a chip')
    assert.match(pathChip.textContent || '', /shot\.png/)
    pathChip.click()
    await waitFor(
      () => window.document.querySelector('#preview-body img.preview-image'),
      'path chip opens the inline image preview',
    )
    byId<HTMLButtonElement>(window, 'preview-close').click()
    await waitFor(() => byId(window, 'preview-layer').hidden, 'preview closed after chip check')
    const plainHost = window.document.createElement('div')
    window.document.body.append(plainHost)
    plainHost.append(window.ZhixuLingUI.markdownToFragment('配置文件 `project.json` 与脚本 `gen.mjs` 不应芯片化'))
    assert.equal(plainHost.querySelectorAll('button.md-img-path').length, 0)
    assert.ok(plainHost.querySelector('code'))
    mdHost.remove()
    plainHost.remove()

    // D60：工具 audio/video block 提取（MCP 扁平与 ACP 嵌套两种形态，错误 mime 拒绝）。
    const audioExtractor = window.ZhixuLingUI.extractToolAudios
    const videoExtractor = window.ZhixuLingUI.extractToolVideos
    const audios = audioExtractor([
      { type: 'content', content: { type: 'audio', mimeType: 'audio/mpeg', data: Buffer.alloc(128, 3).toString('base64') } },
      { type: 'audio', mimeType: 'audio/wav', data: Buffer.alloc(128, 4).toString('base64') },
      { type: 'audio', mimeType: 'image/png', data: 'x' },
    ])
    assert.equal(audios.length, 2)
    assert.match(audios[0].src, /^data:audio\/mpeg;base64,/)
    const videos = videoExtractor([
      { type: 'video', mimeType: 'video/mp4', data: Buffer.alloc(128, 5).toString('base64') },
    ])
    assert.equal(videos.length, 1)
    assert.match(videos[0].src, /^data:video\/mp4;base64,/)

    // D60：Markdown 音频路径芯片 → media.sign → <audio> 播放器（src 为签名 loopback URL）。
    const audioHost = window.document.createElement('div')
    window.document.body.append(audioHost)
    audioHost.append(window.ZhixuLingUI.markdownToFragment('配乐：`' + join(env.workspace, 'tone.mp3') + '`'))
    const audioChip = audioHost.querySelector<HTMLButtonElement>('button.md-media-path[data-kind="audio"]')
    assert.ok(audioChip, 'audio inline-code rendered as media chip')
    audioChip.click()
    const audioPlayer = await waitFor(
      () => window.document.querySelector<HTMLAudioElement>('#preview-body audio.preview-media-audio[src*="/local-media?mtoken="]'),
      'audio chip opens signed audio player',
    )
    assert.match(audioPlayer.src, /^http:\/\/127\.0\.0\.1:\d+\/local-media\?mtoken=/)
    byId<HTMLButtonElement>(window, 'preview-close').click()
    await waitFor(() => byId(window, 'preview-layer').hidden, 'preview closed after audio chip')

    // D60：视频芯片 → <video> 播放器。
    const videoHost = window.document.createElement('div')
    window.document.body.append(videoHost)
    videoHost.append(window.ZhixuLingUI.markdownToFragment('片段：`' + join(env.workspace, 'clip.mp4') + '`'))
    const videoChip = videoHost.querySelector<HTMLButtonElement>('button.md-media-path[data-kind="video"]')
    assert.ok(videoChip, 'video inline-code rendered as media chip')
    videoChip.click()
    await waitFor(
      () => window.document.querySelector<HTMLVideoElement>('#preview-body video.preview-media-video[src*="/local-media?mtoken="]'),
      'video chip opens signed video player',
    )
    byId<HTMLButtonElement>(window, 'preview-close').click()
    await waitFor(() => byId(window, 'preview-layer').hidden, 'preview closed after video chip')

    // D60：文件树点击音视频走 workspace.read 的 media 提示分支并挂载同一播放器。
    const treeAudioNode = await waitFor(
      () => window.document.querySelector<HTMLElement>('.file-node[data-path="tone.mp3"]'),
      'tone.mp3 rendered in file tree',
    )
    treeAudioNode.querySelector<HTMLButtonElement>('button.file-row')?.click()
    await waitFor(
      () => window.document.querySelector('#preview-body audio.preview-media-audio'),
      'file-tree audio opens player via media hint',
    )
    byId<HTMLButtonElement>(window, 'preview-close').click()
    audioHost.remove()
    videoHost.remove()
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('knowledge tab health check renders a report and applies after confirmation', async () => {
  const calls: Array<{ apply?: boolean }> = []
  const env = await startGateway({}, {
    knowledgeHealth: async options => {
      calls.push({ apply: options.apply })
      return {
        vault: options.vaultDir,
        date: '2026-12-25',
        mode: options.apply ? 'apply' : 'dry-run',
        model: options.model ?? null,
        living: [{
          path: '项目/架构.md',
          hits: [{ rule: 'retired-dsh-log', line: 2, excerpt: '旧 DSH 描述' }],
          action: options.apply ? 'updated' : 'needs-review',
          summary: '更新描述',
          edits: [{ find: '旧的 DSH 描述', replace: '新的描述', why: '已退役' }],
        }],
        historical: [{ path: '对话沉淀/旧.md', hits: [{ rule: 'retired-dsh-log', line: 1, excerpt: '旧快照' }], action: options.apply ? 'annotated' : 'annotate' }],
        evidence: [{
          path: '项目/审计结论.md',
          issues: [{ rule: 'claim-evidence-missing', line: 9, excerpt: '覆盖率约 80%，并已全部实测' }],
        }],
        crossFile: [{
          rule: 'duplicate-claim',
          reason: '同一长主张在 2 张活卡片重复；应指定单一事实卡',
          excerpt: '同一个跨卡片重复的确定性结论',
          locations: [
            { path: '项目/卡片甲.md', line: 12, excerpt: '同一个跨卡片重复的确定性结论' },
            { path: '项目/卡片乙.md', line: 10, excerpt: '同一个跨卡片重复的确定性结论' },
          ],
        }],
        warnings: [],
        applied: options.apply ? ['项目/架构.md', '对话沉淀/旧.md'] : [],
      }
    },
  })
  const page = await openPage(env)
  const { window } = page
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    window.confirm = () => true
    byId<HTMLButtonElement>(window, 'tab-knowledge').click()
    const healthBtn = await waitFor(() => byId<HTMLButtonElement>(window, 'kb-health-btn'), 'health button present')
    healthBtn.click()
    const panel = await waitFor(
      () => {
        const node = byId(window, 'kb-health-panel')
        return !node.hidden && /历史快照 1 篇/.test(node.textContent || '') ? node : null
      },
      'health report rendered',
      10000,
    )
    assert.ok(panel.textContent?.includes('项目/架构.md'))
    assert.ok(panel.textContent?.includes('原：旧的 DSH 描述'))
    assert.ok(panel.textContent?.includes('证据候选 1 张'))
    assert.ok(panel.textContent?.includes('项目/审计结论.md'))
    assert.ok(panel.textContent?.includes('claim-evidence-missing@L9'))
    assert.ok(panel.textContent?.includes('跨卡重复主张 1 组'))
    assert.ok(panel.textContent?.includes('项目/卡片甲.md#L12'))
    assert.ok(panel.textContent?.includes('项目/卡片乙.md#L10'))
    const applyBtn = await waitFor(
      () => window.document.querySelector<HTMLButtonElement>('#kb-health-apply'),
      'apply button visible',
    )
    applyBtn.click()
    await waitFor(
      () => /已写回 2 个文件/.test(byId(window, 'kb-health-panel').textContent || ''),
      'applied report rendered',
      10000,
    )
    assert.deepEqual(calls, [{ apply: false }, { apply: true }])
    assert.match(byId(window, 'toast').textContent || '', /知识体检已写回 2 个文件/)
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('assistant replies have a copy button and streaming re-renders keep earlier reply nodes in place', async () => {
  const env = await startGateway()
  const page = await openPage(env)
  const { window } = page
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    let copied = ''
    Object.defineProperty(window.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { copied = text } },
    })
    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')

    const input = byId<HTMLTextAreaElement>(window, 'prompt-input')
    input.value = 'ECHO first reply'
    byId<HTMLButtonElement>(window, 'send-btn').click()
    const firstNode = await waitFor(
      () => [...window.document.querySelectorAll<HTMLElement>('#transcript .msg.assistant')]
        .find(node => (node.textContent || '').includes('ECHO:ECHO first reply')) || null,
      'first assistant reply rendered',
    )

    // 回复可一键复制原文（不依赖右键菜单/手选）。
    const copyBtn = firstNode.querySelector<HTMLButtonElement>('.msg-copy')
    assert.ok(copyBtn, 'assistant reply has a copy button')
    assert.equal(copyBtn.textContent, '复制')
    copyBtn.click()
    await waitFor(() => copied === 'ECHO:ECHO first reply', 'copy button writes raw reply text to clipboard')
    await waitFor(() => (byId(window, 'toast').textContent || '').includes('已复制回复'), 'copy toast shown')

    // 后续事件/流式重渲染不得移除或搬动已渲染的旧回复节点（否则会清掉用户正在拖选的文本）。
    const removed: Node[] = []
    const observer = new window.MutationObserver(records => {
      for (const record of records) for (const node of record.removedNodes) removed.push(node)
    })
    observer.observe(byId(window, 'transcript'), { childList: true })
    // 第二轮用默认分支（不同 messageId）：第一条回复块内容不变，流式追加新块时旧节点必须原位保留。
    input.value = 'second regular prompt'
    byId<HTMLButtonElement>(window, 'send-btn').click()
    await waitFor(() => (byId(window, 'transcript').textContent || '').includes('reply:second regular prompt'), 'second reply rendered')
    observer.disconnect()
    assert.equal(removed.includes(firstNode), false, 'earlier assistant node is never removed/re-moved during later streaming')
    assert.equal(firstNode.isConnected, true)
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('streaming text deltas are coalesced instead of re-rendering the transcript per chunk', async () => {
  const env = await startGateway()
  const page = await openPage(env)
  const { window } = page
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')

    const transcript = byId(window, 'transcript')
    let assistantInserts = 0
    const observer = new window.MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof window.HTMLElement && node.matches('.msg.assistant')) assistantInserts += 1
        }
      }
    })
    observer.observe(transcript, { childList: true })
    byId<HTMLTextAreaElement>(window, 'prompt-input').value = 'STREAM:80'
    byId<HTMLButtonElement>(window, 'send-btn').click()
    await waitFor(() => (transcript.textContent || '').includes('基线流式段 79：'), 'streamed chunks rendered', 15_000)
    await new Promise(resolve => setTimeout(resolve, 120))
    observer.disconnect()
    assert.ok(assistantInserts >= 1, 'assistant reply is rendered')
    assert.ok(assistantInserts <= 20, `streaming deltas should be coalesced (got ${assistantInserts} assistant inserts for 80 chunks)`)
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('long cadenced streaming replies reuse the assistant node and finish with markdown', async () => {
  const env = await startGateway()
  const page = await openPage(env)
  const { window } = page
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')

    const doc = window.document
    const transcript = byId(window, 'transcript')
    const assistantWith = (marker: string): HTMLElement | null =>
      [...doc.querySelectorAll<HTMLElement>('#transcript .msg.assistant')]
        .find(node => (node.textContent || '').includes(marker)) || null
    const removedAssistants: HTMLElement[] = []
    const observer = new window.MutationObserver(records => {
      for (const record of records) {
        for (const node of record.removedNodes) {
          if (node instanceof window.HTMLElement && node.matches('.msg.assistant')) removedAssistants.push(node)
        }
      }
    })
    observer.observe(transcript, { childList: true })

    byId<HTMLTextAreaElement>(window, 'prompt-input').value = 'STREAM:180:8'
    byId<HTMLButtonElement>(window, 'send-btn').click()

    const middleNode = await waitFor(() => assistantWith('基线流式段 90：'), 'middle stream chunk rendered', 20_000)
    const laterNode = await waitFor(() => {
      const node = assistantWith('基线流式段 170：')
      return node && node === middleNode ? node : null
    }, 'later stream chunks update the same assistant node', 20_000)
    await waitFor(() => assistantWith('基线流式段 179：'), 'final stream chunk rendered', 20_000)
    await waitFor(() => removedAssistants.length === 0 && assistantWith('基线流式段 179：') === laterNode,
      'turn-end markdown finalization reuses the assistant node', 20_000)
    await new Promise(resolve => setTimeout(resolve, 80))
    observer.disconnect()

    const finalNode = assistantWith('基线流式段 179：')
    assert.ok(finalNode, 'complete long reply remains in transcript')
    assert.equal(finalNode, middleNode, 'assistant wrapper is not replaced during streaming or finalization')
    assert.equal(removedAssistants.length, 0, 'streaming/final markdown updates never remove the assistant wrapper')
    assert.ok((finalNode.textContent || '').includes('基线流式段 0：'), 'stream prefix preserved')
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('markdown syntax split across delayed stream chunks is parsed on final render', async () => {
  const env = await startGateway()
  const page = await openPage(env)
  const { window } = page
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')

    const doc = window.document
    byId<HTMLTextAreaElement>(window, 'prompt-input').value = 'STREAM_MD:12'
    byId<HTMLButtonElement>(window, 'send-btn').click()

    const table = await waitFor(
      () => doc.querySelector<HTMLTableElement>('#transcript .msg.assistant .md-table'),
      'split markdown table finalized',
    )
    const reply = table.closest<HTMLElement>('.msg.assistant')
    assert.ok(reply, 'markdown table belongs to assistant reply')
    assert.ok(reply?.querySelector('.md-h'), 'split heading finalized')
    assert.ok(reply?.querySelector('strong'), 'split bold inline syntax finalized')
    assert.ok(reply?.querySelector('.md-pre code'), 'split fenced code block finalized')
    assert.match(reply?.querySelector('.md-pre code')?.textContent || '', /const answer = 42/)
    assert.match(table.textContent || '', /名称[\s\S]*值[\s\S]*答案[\s\S]*42/)
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('a cancelled turn exposes a continue button that resumes with a continuation prompt', async () => {
  const env = await startGateway()
  const page = await openPage(env)
  const { window } = page
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')

    const continueBtn = byId<HTMLButtonElement>(window, 'continue-btn')
    assert.equal(continueBtn.hidden, true, 'no continue action before an interrupted turn')

    byId<HTMLTextAreaElement>(window, 'prompt-input').value = 'CANCELLED_REPLY'
    byId<HTMLButtonElement>(window, 'send-btn').click()

    await waitFor(() => !continueBtn.hidden, 'continue button appears after cancelled stopReason')
    assert.ok(byId(window, 'transcript').textContent?.includes('这是被取消的半段回复。'), 'cancelled partial reply remains visible')

    continueBtn.click()
    await waitFor(
      () => byId(window, 'transcript').textContent?.includes('继续刚才被打断的任务'),
      'continue action sends a visible continuation user message',
    )
    await waitFor(
      () => byId(window, 'transcript').textContent?.includes('reply:继续刚才被打断的任务'),
      'continuation reaches the upstream and receives a normal completed reply',
    )
    await waitFor(() => continueBtn.hidden, 'continue button hides after the follow-up turn completes normally')
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('ui.reload hot-refresh event preserves the composer draft and reloads the page', async () => {
  const env = await startGateway()
  const page = await openPage(env)
  const { window } = page
  let client: TestClient | undefined
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    client = await TestClient.authed(env)
    byId<HTMLTextAreaElement>(window, 'prompt-input').value = '未发送的热更新草稿'

    let reloadScheduled = false
    const originalSetTimeout = window.setTimeout.bind(window)
    window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout === 260) {
        reloadScheduled = true
        return 0 as unknown as ReturnType<typeof window.setTimeout>
      }
      return originalSetTimeout(handler, timeout, ...args)
    }) as typeof window.setTimeout
    client.send({ type: 'ui.reload', reqId: 'web-ui-reload' })

    await waitFor(() => reloadScheduled, 'frontend schedules a hot reload after ui.reload')
    assert.equal(window.sessionStorage.getItem('zhixu-ling.reload-draft'), '未发送的热更新草稿')
  } finally {
    client?.close()
    page.close()
    await env.cleanup()
  }
})

test('turn dots jump between Q&A turns and follow the scrolled-to turn', async () => {
  const env = await startGateway()
  const page = await openPage(env)
  const { window } = page
  const doc = window.document
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')

    const rail = byId(window, 'turn-dots')
    const dots = () => [...doc.querySelectorAll<HTMLButtonElement>('#turn-dots .turn-dot')]
    assert.equal(rail.hidden, true, 'no turn dots before any message')

    const input = byId<HTMLTextAreaElement>(window, 'prompt-input')
    for (const text of ['第一问', '第二问', '第三问']) {
      input.value = text
      byId<HTMLButtonElement>(window, 'send-btn').click()
      await waitFor(() => (byId(window, 'transcript').textContent || '').includes('reply:' + text), `reply for ${text}`)
    }
    await waitFor(() => dots().length === 3, 'one dot per Q&A turn')
    assert.equal(rail.hidden, false)
    assert.equal(dots()[1].dataset.preview, '第二问')
    assert.ok((dots()[1].getAttribute('aria-label') || '').includes('第二问'))

    // 悬停显示提问预览气泡（挂在 transcript-wrap 上，不被轨道裁剪），移开隐藏。
    dots()[1].dispatchEvent(new window.MouseEvent('mouseenter'))
    assert.equal(byId(window, 'turn-preview').hidden, false, 'hover shows preview bubble')
    assert.equal(byId(window, 'turn-preview').textContent, '第二问')
    dots()[1].dispatchEvent(new window.MouseEvent('mouseleave'))
    assert.equal(byId(window, 'turn-preview').hidden, true, 'leaving hides preview bubble')

    // 模拟滚动几何并点击第二颗点：滚到该轮用户消息（offsetTop - 12）并高亮该点与目标轮次。
    const transcript = byId(window, 'transcript')
    const userNodes = [...doc.querySelectorAll<HTMLElement>('#transcript .msg.user')]
    assert.equal(userNodes.length, 3)
    Object.defineProperty(userNodes[1], 'offsetTop', { configurable: true, value: 320 })
    ;(transcript as unknown as { scrollTo?: unknown }).scrollTo = undefined
    dots()[1].click()
    assert.equal(transcript.scrollTop, 308, 'clicking a dot scrolls to that turn')
    assert.equal(dots()[1].classList.contains('active'), true, 'clicked dot becomes active')
    assert.equal(dots()[0].classList.contains('active'), false)
    assert.equal(userNodes[1].classList.contains('turn-flash'), true, 'target turn flashes')

    // 滚动同步：滚到第三轮附近时第三颗点高亮。
    Object.defineProperty(transcript, 'scrollHeight', { configurable: true, value: 1400 })
    Object.defineProperty(transcript, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(userNodes[2], 'offsetTop', { configurable: true, value: 700 })
    transcript.scrollTop = 620
    transcript.dispatchEvent(new window.Event('scroll'))
    assert.equal(dots()[2].classList.contains('active'), true, 'scrollspy highlights the turn in view')
    assert.equal(dots()[1].classList.contains('active'), false)
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('能力中心标签：渲染 7 个内置包与 MCP 状态；D53 起为无场景示例的元层注册表', async () => {
  const env = await startGateway({
    mcpServers: [fakeMcpServerDeclaration({ env: [{ name: 'X_TOKEN', value: 'zz-cap-secret' }] })],
  })
  const page = await openPage(env)
  const { window } = page
  try {
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')

    const tab = byId<HTMLButtonElement>(window, 'tab-capabilities')
    assert.equal(tab.textContent?.includes('能力'), true)
    tab.click()
    assert.equal(byId(window, 'pane-capabilities').hidden, false, 'capability pane shown')

    await waitFor(
      () => window.document.querySelectorAll('#cap-list .cap-card').length >= 8,
      '7 builtin cards + 1 mcp card rendered',
    )
    const groups = window.document.querySelectorAll('#cap-list .cap-group')
    assert.equal(groups.length, 2, 'builtin and mcp groups')
    assert.equal(groups[0].querySelectorAll('.cap-card').length, 7, 'seven builtin capabilities')
    assert.match(groups[0].querySelector('.cap-group-count')?.textContent || '', /^7 包 · 19 工具$/, 'builtin dual-unit badge')
    assert.match(groups[0].textContent || '', /联网查阅/)
    assert.match(groups[0].textContent || '', /本机小模型/)

    // 技能库是集合型包：卡片上有后端扫描的 SKILL.md 手册计数脚注。
    const skillCard = [...groups[0].querySelectorAll<HTMLElement>('.cap-card')]
      .find(card => /技能库/.test(card.textContent || ''))
    assert.ok(skillCard, 'skills card present')
    await waitFor(
      () => /技能手册 \d+ 份（用户根 \d+ · 当前项目根 \d+/.test(skillCard.querySelector('.cap-skill-note')?.textContent || ''),
      'skill catalog footnote with dual scope counts',
    )

    // D53：场景示例 chips 已移除，能力页只保留元信息与中性动作。
    assert.equal(window.document.querySelectorAll('#cap-list .cap-example').length, 0, 'no preset scenario chips')
    assert.equal(window.document.querySelector('.cap-toolbar-hint'), null, 'no redundant capability slogan')
    assert.match(byId(window, 'pane-capabilities').textContent || '', /检测插件/)

    // MCP 卡片自动探测假 server，展示真实工具数（探测返回后列表会重渲染，始终重新查询节点）。
    await waitFor(() => {
      const card = [...window.document.querySelectorAll<HTMLElement>('#cap-list .cap-card')]
        .find(item => /智觉/.test(item.textContent || ''))
      return card ?? null
    }, 'zhijue mcp card')
    const okStatus = await waitFor(() => {
      const card = [...window.document.querySelectorAll<HTMLElement>('#cap-list .cap-card')]
        .find(item => /智觉/.test(item.textContent || ''))
      const node = card?.querySelector<HTMLElement>('.cap-status.ok')
      return node && /连接正常 · 2 个工具/.test(node.textContent || '') ? node : null
    }, 'mcp probe ok status', 20000)
    assert.ok(okStatus)
    const mcpCard = okStatus.closest<HTMLElement>('.cap-card')
    assert.ok(mcpCard)
    await waitFor(() => {
      const badge = window.document.querySelectorAll('#cap-list .cap-group')[1]?.querySelector('.cap-group-count')
      return badge && /^1 个 · 2 工具$/.test(badge.textContent || '') ? badge : null
    }, 'mcp group dual-unit badge uses probed tool count')
    assert.ok(!(byId(window, 'pane-capabilities').textContent || '').includes('zz-cap-secret'), 'env 值不渲染到界面')

    // 展开卡片显示探测到的工具名。
    mcpCard.querySelector<HTMLButtonElement>('.cap-card-main')?.click()
    await waitFor(() => mcpCard.querySelectorAll('.cap-tool').length === 2, 'two tool chips after expand')
    const toolNames = [...mcpCard.querySelectorAll('.cap-tool')].map(node => node.textContent)
    assert.deepEqual(toolNames, ['zhijue_validate', 'zhijue_render'])

    // D55：点 MCP 工具 chip → 契约弹窗显示 inputSchema。
    mcpCard.querySelector<HTMLButtonElement>('.cap-tool-btn')?.click()
    const schemaPre = await waitFor(() => {
      const pre = window.document.querySelector<HTMLElement>('#cap-contract-overlay .cap-schema')
      return pre && /projectPath/.test(pre.textContent || '') ? pre : null
    }, 'contract modal shows mcp inputSchema')
    assert.ok(schemaPre)
    assert.match(byId(window, 'cap-contract-overlay').querySelector('.cap-modal-title')?.textContent || '', /zhijue_validate/)
    byId(window, 'cap-contract-overlay').querySelector<HTMLButtonElement>('.cap-modal-close')?.click()
    await waitFor(() => !window.document.querySelector('#cap-contract-overlay'), 'contract modal closed')

    const richMarkdown = (window as unknown as {
      ZhixuLingUI: { markdownToFragment(markdown: string): DocumentFragment }
    }).ZhixuLingUI.markdownToFragment('见 [`docs/VISION.md`](../../docs/VISION.md)。')
    const richHost = window.document.createElement('div')
    richHost.append(richMarkdown)
    assert.equal(richHost.querySelector('code')?.textContent, 'docs/VISION.md')
    assert.equal(richHost.querySelector('a'), null, 'relative repository links stay non-navigable')
    assert.doesNotMatch(richHost.textContent || '', /\]\(|\[`/, 'relative code-link markdown is not shown raw')

    // 说明书按钮 → 精简产品说明（不再暴露内部 guide 工具名或导演契约全文）。
    const guideBtn = mcpCard.querySelector<HTMLButtonElement>('.cap-guide-btn')
    assert.equal(guideBtn?.textContent || '', '说明书')
    guideBtn?.click()
    await waitFor(
      () => {
        const md = window.document.querySelector<HTMLElement>('#cap-contract-overlay .cap-modal-md')
        return md && /讲解视频、配音字幕、信息图、AI 图片与音乐/.test(md.textContent || '') ? md : null
      },
      'guide modal renders concise product copy',
      20000,
    )
    const guideModalText = window.document.querySelector<HTMLElement>('#cap-contract-overlay .cap-modal-body')?.textContent || ''
    assert.doesNotMatch(guideModalText, /zhijue_guide|FAKE_GUIDE_CONTENT|实时返回|完整导演/)
    byId(window, 'cap-contract-overlay').querySelector<HTMLButtonElement>('.cap-modal-close')?.click()
    await waitFor(() => !window.document.querySelector('#cap-contract-overlay'), 'guide modal closed')

    // 刷新按钮在探测结束后恢复可点。
    await waitFor(
      () => !byId<HTMLButtonElement>(window, 'cap-refresh-btn').disabled,
      'refresh button re-enabled after probe',
    )

    // D52/D53：每张卡都有「在智者中讨论」；未加载 sage.js 时降级为把元上下文草稿填入 composer。
    const sageActions = window.document.querySelectorAll<HTMLButtonElement>('#cap-list .cap-sage-btn')
    assert.equal(sageActions.length, 8, 'one handoff action per builtin + mcp card')
    const uiBridge = (window as unknown as { ZhixuLingUI?: { handoffToSage?: unknown } }).ZhixuLingUI
    assert.equal(typeof uiBridge?.handoffToSage, 'function')
    sageActions[0].click()
    await waitFor(
      () => /【能力上下文】联网查阅（web）[\s\S]*可用工具：web_fetch/.test(byId<HTMLTextAreaElement>(window, 'prompt-input').value),
      'fallback metadata draft fills composer without scenario script',
    )
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('语音输入：麦克风录制 16k WAV 经 speech.transcribe 写入草稿，不自动发送并释放麦克风', async () => {
  const modelDir = mkdtempSync(join(tmpdir(), 'zhixu-ling-web-speech-'))
  writeFileSync(join(modelDir, 'model.int8.onnx'), 'dummy')
  writeFileSync(join(modelDir, 'tokens.txt'), 'dummy')
  let loads = 0
  const speech = new SpeechService({
    modelDir,
    maxAudioSeconds: 10,
    loadRecognizer: async (): Promise<OfflineRecognizerLike> => {
      loads++
      return {
        createStream: () => ({ acceptWaveform() {} }),
        decodeAsync: async () => ({ text: '语音输入测试。' }),
      }
    },
  })
  const env = await startGateway({ maxWsPayloadBytes: 512 * 1024 }, { speech })
  const page = await openPage(env, window => {
    const tracks = { stopped: 0 }
    ;(window as unknown as { __fakeTracks: typeof tracks }).__fakeTracks = tracks
    Object.defineProperty(window.navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => ({ getTracks: () => [{ stop: () => { tracks.stopped++ } }] }),
      },
    })
    class FakeAudioContext {
      sampleRate: number
      state = 'running'
      destination = {}
      constructor(options?: { sampleRate?: number }) {
        this.sampleRate = options?.sampleRate ?? 16000
      }
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} }
      }
      createScriptProcessor() {
        const processor = {
          onaudioprocess: null as ((ev: { inputBuffer: { getChannelData: (i: number) => Float32Array } }) => void) | null,
          connect() {},
          disconnect() {},
        }
        ;(window as unknown as { __fakeProcessor?: typeof processor }).__fakeProcessor = processor
        return processor
      }
      createGain() {
        return { gain: { value: 1 }, connect() {}, disconnect() {} }
      }
      async resume() {}
      async close() {}
    }
    ;(window as unknown as { AudioContext: typeof FakeAudioContext }).AudioContext = FakeAudioContext
  })
  try {
    const window = page.window
    await waitFor(() => window.document.getElementById('mic-btn'), 'mic button rendered')
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway connected')
    byId<HTMLTextAreaElement>(window, 'prompt-input').value = '已有草稿'
    byId<HTMLButtonElement>(window, 'mic-btn').click()
    await waitFor(() => byId(window, 'mic-btn').classList.contains('recording'), 'mic enters recording state')
    const fakeProcessor = (window as unknown as {
      __fakeProcessor?: { onaudioprocess: ((ev: { inputBuffer: { getChannelData: (i: number) => Float32Array } }) => void) | null }
    }).__fakeProcessor
    assert.ok(fakeProcessor?.onaudioprocess, 'audio processor captures samples')
    fakeProcessor.onaudioprocess({
      inputBuffer: { getChannelData: () => new Float32Array(4096).fill(0.1) },
    })
    assert.equal(byId<HTMLElement>(window, 'mic-timer').hidden, false, 'recording timer is visible')
    byId<HTMLButtonElement>(window, 'mic-btn').click()
    await waitFor(
      () => byId<HTMLTextAreaElement>(window, 'prompt-input').value === '已有草稿语音输入测试。',
      'transcript appended to composer draft',
    )
    assert.equal(loads, 1, 'recognizer loaded once')
    assert.equal(
      (window as unknown as { __fakeTracks: { stopped: number } }).__fakeTracks.stopped,
      1,
      'microphone track released after stop',
    )
    assert.equal(byId(window, 'mic-btn').classList.contains('recording'), false)
    assert.equal(byId<HTMLElement>(window, 'mic-timer').hidden, true)
  } finally {
    page.close()
    await env.cleanup()
    rmSync(modelDir, { recursive: true, force: true })
  }
})

test('语音输入：本地模型缺失时点击麦克风提示原因且不进入录制', async () => {
  const env = await startGateway(
    { maxWsPayloadBytes: 512 * 1024 },
    { speech: new SpeechService({ modelDir: join(tmpdir(), 'zhixu-ling-web-speech-absent'), maxAudioSeconds: 10 }) },
  )
  const page = await openPage(env)
  try {
    const window = page.window
    await waitFor(() => window.document.getElementById('mic-btn'), 'mic button rendered')
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway connected')
    byId<HTMLButtonElement>(window, 'mic-btn').click()
    await waitFor(() => /语音模型/.test(byId(window, 'toast').textContent || ''), 'toast explains missing model')
    assert.equal(byId(window, 'mic-btn').classList.contains('recording'), false)
  } finally {
    page.close()
    await env.cleanup()
  }
})

function fakeMp3Base64(seed = 1): string {
  const buf = Buffer.alloc(320, seed)
  buf[0] = 0xff
  buf[1] = 0xfb
  buf[2] = 0x90
  buf[3] = 0x64
  return buf.toString('base64')
}

function installFakeAudio(window: JSDOM['window']): { audios: Array<{ src: string; paused: boolean; onended: (() => void) | null }> } {
  const state = { counter: 0, seq: 0 }
  const audios: Array<{ src: string; paused: boolean; onended: (() => void) | null }> = []
  class FakeAudio {
    src: string
    paused = true
    onended: (() => void) | null = null
    onerror: (() => void) | null = null
    constructor(src: string) {
      this.src = src
      audios.push(this)
    }
    play(): Promise<void> {
      this.paused = false
      return Promise.resolve()
    }
    pause(): void {
      this.paused = true
    }
    finish(): void {
      if (typeof this.onended === 'function') this.onended()
    }
  }
  ;(window as unknown as { Audio: typeof FakeAudio }).Audio = FakeAudio
  window.URL.createObjectURL = () => `blob:fake-${++state.counter}`
  window.URL.revokeObjectURL = () => {}
  ;(window as unknown as { __fakeAudios: typeof audios }).__fakeAudios = audios
  void state.seq
  return { audios }
}

async function createSessionViaUi(window: JSDOM['window'], workspace: string): Promise<void> {
  byId<HTMLInputElement>(window, 'workspace-input').value = workspace
  byId<HTMLButtonElement>(window, 'create-btn').click()
  await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')
}

test('对话朗读：回复气泡朗读按钮播放/停止，设置保存音色与自动朗读并自动朗读下一轮回复', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'zhixu-ling-web-tts-'))
  const synthCalls: Array<{ text: string; voice: string }> = []
  const tts = new TtsService({
    cacheDir,
    synthesize: async (text, voice) => {
      synthCalls.push({ text, voice })
      return Buffer.from(fakeMp3Base64(synthCalls.length), 'base64')
    },
  })
  const env = await startGateway({}, { tts, fetchBalances: async () => ({ balances: [], fetchedAt: 1 }) })
  const page = await openPage(env, window => {
    installFakeAudio(window)
  })
  try {
    const window = page.window
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway connected')
    await createSessionViaUi(window, env.workspace)
    byId<HTMLTextAreaElement>(window, 'prompt-input').value = 'ECHO 朗读测试'
    byId<HTMLButtonElement>(window, 'send-btn').click()
    await waitFor(
      () => window.document.querySelector('#transcript .msg.assistant .msg-read'),
      'assistant reply has read button',
    )
    const audios = (window as unknown as {
      __fakeAudios: Array<{ src: string; paused: boolean; finish: () => void }>
    }).__fakeAudios

    // 点击朗读 → 请求 speech.synthesize → 播放中按钮显示「停止」→ 音频结束后复位
    const readBtn = window.document.querySelector<HTMLButtonElement>('#transcript .msg.assistant .msg-read')
    assert.ok(readBtn)
    assert.equal(readBtn.textContent, '朗读')
    readBtn.click()
    await waitFor(() => synthCalls.length === 1, 'speech.synthesize requested')
    assert.match(synthCalls[0].text, /朗读测试/)
    assert.equal(synthCalls[0].voice, 'zh-CN-YunjianNeural')
    await waitFor(() => audios.length === 1, 'audio element constructed')
    await waitFor(() => readBtn.textContent === '停止', 'read button switches to stop while playing')
    audios[0].finish()
    await waitFor(() => readBtn.textContent === '朗读', 'read button resets after playback ends')

    // 再次播放并在中途点「停止」立即中断
    readBtn.click()
    await waitFor(() => audios.length === 2, 'second playback started')
    await waitFor(() => readBtn.textContent === '停止', 'second playback shows stop')
    readBtn.click()
    await waitFor(() => readBtn.textContent === '朗读', 'stop button cancels playback')
    assert.equal(audios[1].paused, true, 'audio paused on stop')

    // 设置：默认自动朗读关；改音色并勾选自动朗读 → tts.configure 落盘
    byId<HTMLButtonElement>(window, 'settings-btn').click()
    await waitFor(
      () => byId<HTMLSelectElement>(window, 'tts-voice-select').options.length === 2,
      'tts voice options populated',
    )
    assert.equal(byId<HTMLInputElement>(window, 'tts-auto-read').checked, false)
    byId<HTMLSelectElement>(window, 'tts-voice-select').value = 'zh-CN-YunxiNeural'
    byId<HTMLInputElement>(window, 'tts-auto-read').checked = true
    byId<HTMLButtonElement>(window, 'settings-save').click()
    await waitFor(
      () => existsSync(join(env.dir, 'absent-config.json'))
        && JSON.parse(readFileSync(join(env.dir, 'absent-config.json'), 'utf8')).ttsAutoRead === true,
      'tts settings persisted',
    )
    const saved = JSON.parse(readFileSync(join(env.dir, 'absent-config.json'), 'utf8')) as Record<string, unknown>
    assert.equal(saved.ttsVoice, 'zh-CN-YunxiNeural')
    await waitFor(() => byId(window, 'settings-layer').hidden, 'settings modal closed')

    // 下一轮回复自动朗读（无需点击），并使用新音色
    byId<HTMLTextAreaElement>(window, 'prompt-input').value = 'ECHO 自动朗读一句'
    byId<HTMLButtonElement>(window, 'send-btn').click()
    await waitFor(
      () => synthCalls.length === 2,
      'auto read synthesizes next reply without clicking',
    )
    assert.equal(synthCalls[1].voice, 'zh-CN-YunxiNeural')
    assert.match(synthCalls[1].text, /自动朗读一句/)
    await waitFor(() => audios.length === 3, 'auto read plays audio')
  } finally {
    page.close()
    await env.cleanup()
    rmSync(cacheDir, { recursive: true, force: true })
  }
})
