import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { startGateway } from '../helpers.ts'
import { byId, loadFeatureAssets, openPage, waitFor } from './web-helpers.ts'

test('web UI location: auto system detection runs silently without a dedicated sidebar tab', async () => {
  const previousKey = process.env.AMAP_WEB_KEY
  process.env.AMAP_WEB_KEY = 'test-key'
  let detections = 0
  const env = await startGateway(
    { location: true },
    {
      fetchBalances: async () => ({ balances: [], fetchedAt: 1 }),
      detectLocation: async () => {
        detections++
        return { lat: 39.90923, lng: 116.397428, accuracy: 65 }
      },
      fetchAmap: async () =>
        new Response(
          JSON.stringify({
            status: '1',
            regeocode: { formatted_address: '北京市东城区天安门广场东侧路', addressComponent: { city: '北京市' } },
          }),
        ),
    },
  )
  let page: Awaited<ReturnType<typeof openPage>> | null = null
  try {
    page = await openPage(env)
    const { window, html } = page
    assert.equal(html.includes('location.css'), false, 'location stylesheet is no longer injected')
    assert.ok(html.includes('src="/assets/features/location.js"'), 'location script is injected')
    await loadFeatureAssets(window, env.gateway.port, html)
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    await waitFor(() => detections === 1, 'hello triggers one automatic system location request')
    await waitFor(() => existsSync(join(env.dataDir, 'location.json')), 'system location persisted without user action', 5000)
    assert.equal(window.document.getElementById('tab-location'), null, 'no dedicated location tab')
    assert.equal(window.document.getElementById('pane-location'), null, 'no dedicated location pane')
    assert.equal(detections, 1, 'silent auto detection runs once')
  } finally {
    page?.close()
    await env.cleanup()
    if (previousKey === undefined) delete process.env.AMAP_WEB_KEY
    else process.env.AMAP_WEB_KEY = previousKey
  }
})

test('web UI self-judge is config-only: no settings switch or feature asset is injected', async () => {
  const env = await startGateway({}, { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }) })
  let page: Awaited<ReturnType<typeof openPage>> | null = null
  try {
    page = await openPage(env)
    const { window, html } = page
    assert.equal(html.includes('self-judge.js'), false, 'self-judge asset is no longer injected')
    await loadFeatureAssets(window, env.gateway.port, html)
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    byId<HTMLButtonElement>(window, 'settings-btn').click()
    await waitFor(() => !byId(window, 'settings-layer').hidden, 'settings modal visible')
    assert.equal(window.document.getElementById('self-judge-toggle'), null, 'experimental switch stays out of settings UI')
  } finally {
    page?.close()
    await env.cleanup()
  }
})

test('web UI approval card renders the advisory static hint and keeps manual reject flow', async () => {
  const env = await startGateway({ approvalTimeoutMs: 5000 }, { fetchBalances: async () => ({ balances: [], fetchedAt: 1 }) })
  let page: Awaited<ReturnType<typeof openPage>> | null = null
  try {
    page = await openPage(env)
    const { window, html } = page
    assert.ok(html.includes('href="/assets/features/policy-shadow.css"'), 'policy-shadow stylesheet is injected')
    await loadFeatureAssets(window, env.gateway.port, html)
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')

    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace
    byId<HTMLButtonElement>(window, 'create-btn').click()
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected')

    byId<HTMLTextAreaElement>(window, 'prompt-input').value = 'APPROVAL please'
    byId<HTMLButtonElement>(window, 'send-btn').click()
    await waitFor(() => !byId(window, 'approval-layer').hidden, 'approval modal visible')

    const body = byId(window, 'approval-body')
    const bodyText = body.textContent || ''
    assert.ok(bodyText.includes('静态风险提示（仅供参考，不改变本次审批）'), `missing hint title: ${bodyText}`)
    assert.ok(bodyText.includes('规则判定：prompt（需留意）'), `missing verdict: ${bodyText}`)
    assert.ok(bodyText.includes('模型请求提权到 danger-full-access'), `missing escalation reason: ${bodyText}`)
    assert.ok(bodyText.includes('sandbox.escalation'), `missing rule id: ${bodyText}`)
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

/** 也验证无特性资源时页面的基础行为不被特性脚本影响。 */
test('feature asset route rejects unknown files', async () => {
  const env = await startGateway({})
  try {
    const res = await fetch(`http://127.0.0.1:${env.gateway.port}/assets/features/..%2Findex.html`)
    assert.equal(res.status, 404)
  } finally {
    await env.cleanup()
  }
})
