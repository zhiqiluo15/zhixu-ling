import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadConfig } from '../../src/config.ts'
import { validateExternalUrl } from '../../src/external-open.ts'
import { loadFeatures } from '../../src/features.ts'
import { amapGeocode, amapRegeo, amapSearch, amapStaticMap, AmapError, resolveAmapKey } from '../../src/features/location/amap.ts'
import { loadSavedLocation, saveSavedLocation } from '../../src/features/location/location-store.ts'
import { SystemLocationError } from '../../src/features/location/system-location.ts'
import { ensureHostPrompt, HOST_PROMPT_FILE } from '../../src/host-prompt.ts'
import { startGateway, TestClient } from '../helpers.ts'

function tempEnv(): { dir: string; dotenvPath: string; credentialsPath: string; restore: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-amap-'))
  const dotenvPath = join(dir, '.env')
  const credentialsPath = join(dir, 'credentials.env')
  const previous = process.env.AMAP_WEB_KEY
  return {
    dir,
    dotenvPath,
    credentialsPath,
    restore: () => {
      if (previous === undefined) delete process.env.AMAP_WEB_KEY
      else process.env.AMAP_WEB_KEY = previous
    },
  }
}

test('AMap key resolves credentials.env > process env > .env (same order as DeepSeek key)', () => {
  const env = tempEnv()
  try {
    delete process.env.AMAP_WEB_KEY
    writeFileSync(env.dotenvPath, 'AMAP_WEB_KEY=from-dotenv\n')
    writeFileSync(env.credentialsPath, 'AMAP_WEB_KEY=from-credentials\n')
    assert.equal(resolveAmapKey({ dotenvPath: env.dotenvPath, credentialsPath: env.credentialsPath }), 'from-credentials')
    process.env.AMAP_WEB_KEY = 'from-env'
    assert.equal(resolveAmapKey({ dotenvPath: env.dotenvPath, credentialsPath: env.credentialsPath }), 'from-credentials')
    rmSync(env.credentialsPath)
    assert.equal(resolveAmapKey({ dotenvPath: env.dotenvPath, credentialsPath: env.credentialsPath }), 'from-env')
  } finally {
    env.restore()
    rmSync(env.dir, { recursive: true, force: true })
  }
})

test('AMap geocode/regeo/search parse results with an injectable fetch and hide key in errors', async () => {
  const env = tempEnv()
  try {
    process.env.AMAP_WEB_KEY = 'test-key-secret'
    const config = { dotenvPath: env.dotenvPath, credentialsPath: env.credentialsPath }
    const calls: string[] = []
    const fakeFetch: typeof fetch = async input => {
      const url = String(input)
      calls.push(url)
      if (url.includes('/geocode/geo')) {
        return new Response(JSON.stringify({
          status: '1',
          geocodes: [{ formatted_address: '北京市东城区', location: '116.397428,39.90923', city: '北京市', adcode: '110000' }],
        }))
      }
      if (url.includes('/geocode/regeo')) {
        return new Response(JSON.stringify({
          status: '1',
          regeocode: { formatted_address: '北京市东城区示例道路', addressComponent: { city: '北京市' } },
        }))
      }
      if (url.includes('/place/text')) {
        return new Response(JSON.stringify({
          status: '1',
          pois: [{ name: '北京站', address: '示例道路', location: '116.427281,39.902739', cityname: '北京市' }],
        }))
      }
      return new Response(JSON.stringify({ status: '0', info: 'INVALID_USER_KEY', infocode: '10001' }))
    }
    const fetchDeps = { fetchImpl: fakeFetch }
    const geo = await amapGeocode(config, '北京市', fetchDeps)
    assert.equal(geo.lng, 116.397428)
    assert.equal(geo.city, '北京市')
    const regeo = await amapRegeo(config, 116.397428, 39.90923, fetchDeps)
    assert.equal(regeo.city, '北京市')
    assert.equal(regeo.address, '北京市东城区示例道路')
    const places = await amapSearch(config, '北京站', undefined, fetchDeps)
    assert.equal(places.length, 1)
    assert.equal(places[0].name, '北京站')
    assert.ok(calls.every(url => !url.startsWith('null')), 'requests go to AMap REST endpoint')

    await assert.rejects(
      amapSearch(config, '坏结果', undefined, { fetchImpl: async () => new Response(JSON.stringify({ status: '0', info: 'INVALID_USER_KEY', infocode: '10001' })) }),
      (error: unknown) => error instanceof AmapError && error.code === 'amap_error' && error.message.includes('INVALID_USER_KEY') && !error.message.includes('test-key-secret'),
    )
    delete process.env.AMAP_WEB_KEY
    await assert.rejects(
      amapGeocode(config, '北京', fetchDeps),
      (error: unknown) => error instanceof AmapError && error.code === 'amap_key_missing',
    )
  } finally {
    env.restore()
    rmSync(env.dir, { recursive: true, force: true })
  }
})

test('saved location persists, validates coordinates and is injected through the host-prompt slot as runtime context', async () => {
  const env = tempEnv()
  try {
    assert.equal(loadSavedLocation(env.dir), null)
    const saved = saveSavedLocation(env.dir, { name: '北京站', address: '北京市东城区', lng: 116.427, lat: 39.903 })
    assert.equal(saved.name, '北京站')
    assert.deepEqual(loadSavedLocation(env.dir), saved)
    assert.throws(() => saveSavedLocation(env.dir, { name: 'bad', lng: 200, lat: 30 }), /invalid coordinates/)

    const features = await loadFeatures()
    const load = (locationContext: boolean) =>
      loadConfig({ dataDir: env.dir, locationContext }, join(env.dir, 'config.json'), features)
    const patchPath = (): string => ensureHostPrompt(load(true), features, '1.1.0')

    // 位置块经宿主槽位合同 data/host-prompt.json 交给智序（易变位置走尾部，不进身份卡）。
    assert.equal(patchPath(), join(env.dir, HOST_PROMPT_FILE))
    const content = readFileSync(patchPath(), 'utf8')
    assert.ok(content.includes('[位置上下文]'))
    assert.ok(!content.includes('[位置与地图]'))
    assert.ok(!content.includes('[用户位置上下文]'))
    assert.ok(content.includes('北京站'))
    assert.ok(content.includes('116.42700'))
    assert.ok(content.includes('39.90300'))
    assert.ok(content.includes('来源：用户手动设置'))
    assert.ok(content.includes('界面显示名') && content.includes('配置 id'))
    assert.ok(content.includes('非实时追踪'))
    assert.ok(content.includes('系统定位自动获取'))
    assert.ok(content.includes('config 控制'))

    // 系统定位来源会带上精度标注。
    saveSavedLocation(env.dir, {
      name: '当前位置',
      address: '北京市东城区示例道路',
      lng: 116.397428,
      lat: 39.90923,
      source: 'system',
      accuracy: 118.4,
    })
    const system = readFileSync(ensureHostPrompt(load(true), features, '1.1.0'), 'utf8')
    assert.ok(system.includes('来源：Windows 系统定位，精度约 ±118 m'))
    assert.ok(system.includes('116.39743'))
    assert.ok(system.includes('39.90923'))

    // 位置上下文提示词开关关闭时，不注入位置段（即使磁盘上已有 location.json）。
    const disabled = readFileSync(ensureHostPrompt(load(false), features, '1.1.0'), 'utf8')
    assert.ok(!disabled.includes('[位置上下文]'))
    assert.ok(!disabled.includes('北京站'))
    assert.ok(!disabled.includes('用户默认位置'))
  } finally {
    env.restore()
    rmSync(env.dir, { recursive: true, force: true })
  }
})

test('AMap static map forwards size/zoom and surfaces JSON errors without leaking the key', async () => {
  const env = tempEnv()
  try {
    process.env.AMAP_WEB_KEY = 'static-key-secret'
    const config = { dotenvPath: env.dotenvPath, credentialsPath: env.credentialsPath }
    let seen = ''
    const image = await amapStaticMap(config, 116.397, 39.909, 16, '1280*720', {
      fetchImpl: async (input: string | URL | Request) => {
        seen = String(input)
        return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } })
      },
    })
    assert.equal(image.contentType, 'image/png')
    assert.equal(image.data.length, 4)
    assert.ok(seen.includes('size=1280*720'))
    assert.ok(seen.includes('zoom=16'))
    await assert.rejects(
      amapStaticMap(config, 116.397, 39.909, 16, '640*360', {
        fetchImpl: async () => new Response(JSON.stringify({ status: '0', info: 'DAILY_QUERY_OVER_LIMIT' }), { headers: { 'content-type': 'application/json' } }),
      }),
      (error: unknown) =>
        error instanceof AmapError && error.code === 'amap_error' && error.message.includes('DAILY_QUERY_OVER_LIMIT') && !error.message.includes('static-key-secret'),
    )
  } finally {
    env.restore()
    rmSync(env.dir, { recursive: true, force: true })
  }
})

test('external URL allowlist accepts AMap https links (feature host) and rejects other hosts or schemes', async () => {
  const features = await loadFeatures()
  assert.equal(
    validateExternalUrl('https://uri.amap.com/marker?position=114.94,30.15&name=x', [], features),
    'https://uri.amap.com/marker?position=114.94,30.15&name=x',
  )
  assert.ok(validateExternalUrl('https://ditu.amap.com/place/B000A7', [], features).startsWith('https://ditu.amap.com/'))
  assert.ok(validateExternalUrl('https://github.com/example/releases', [], features).startsWith('https://github.com/'))
  assert.throws(() => validateExternalUrl('https://example.github.io/releases', [], features), /不允许/)
  assert.equal(
    validateExternalUrl('https://releases.example.com/v1', ['https://releases.example.com/v1'], features),
    'https://releases.example.com/v1',
  )
  assert.throws(
    () => validateExternalUrl('https://releases.example.com/other', ['https://releases.example.com/v1'], features),
    /不允许/,
  )
  assert.throws(() => validateExternalUrl('http://uri.amap.com/marker', [], features), /https/)
  assert.throws(() => validateExternalUrl('https://evil.example/', [], features), /不允许打开该站点/)
  assert.throws(() => validateExternalUrl('not a url', [], features), /无效链接/)
  assert.throws(() => validateExternalUrl('', [], features), /无效链接/)
  // 无 location 特性时高德域名不在白名单内。
  assert.throws(() => validateExternalUrl('https://uri.amap.com/marker?position=1,2', [], []), /不允许打开该站点/)
})

test('location config defaults off and rejects non-boolean values', async () => {
  const features = await loadFeatures()
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-config-location-'))
  try {
    const defaultPath = join(dir, 'default.json')
    writeFileSync(defaultPath, JSON.stringify({ rawLog: 'off', permissionMode: 'read-only' }))
    assert.equal(loadConfig({}, defaultPath, features).featureValues.location, false)
    const onPath = join(dir, 'on.json')
    writeFileSync(onPath, JSON.stringify({ location: true, rawLog: 'off', permissionMode: 'read-only' }))
    assert.equal(loadConfig({}, onPath, features).featureValues.location, true)
    const badPath = join(dir, 'bad.json')
    writeFileSync(badPath, JSON.stringify({ location: 'yes' }))
    assert.throws(() => loadConfig({}, badPath, features), /invalid location/)

    const ctxPath = join(dir, 'ctx.json')
    writeFileSync(ctxPath, JSON.stringify({ location: true, rawLog: 'off', permissionMode: 'read-only' }))
    const loaded = loadConfig({}, ctxPath, features)
    assert.equal(loaded.featureValues.location, true)
    assert.equal(loaded.featureValues.locationContext, false, 'location UI does not enable the prompt block')
    const ctxOnPath = join(dir, 'ctx-on.json')
    writeFileSync(ctxOnPath, JSON.stringify({ locationContext: true, rawLog: 'off', permissionMode: 'read-only' }))
    assert.equal(loadConfig({}, ctxOnPath, features).featureValues.locationContext, true)
    const ctxBadPath = join(dir, 'ctx-bad.json')
    writeFileSync(ctxBadPath, JSON.stringify({ locationContext: 'yes' }))
    assert.throws(() => loadConfig({}, ctxBadPath, features), /invalid locationContext/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('location.get/set persists coordinates and map.search uses the injected AMap fetch', async () => {
  const previous = process.env.AMAP_WEB_KEY
  process.env.AMAP_WEB_KEY = 'test-key'
  const opened: string[] = []
  const env = await startGateway({
    location: true,
    updates: { enabled: true, url: '', releasePage: 'https://releases.example.com/zhixu-ling/v1' },
  }, {
    fetchAmap: async () =>
      new Response(JSON.stringify({
        status: '1',
        pois: [{ name: '北京站', address: '示例道路', location: '116.427281,39.902739', cityname: '北京市' }],
      })),
    openExternal: async (url: string) => {
      opened.push(url)
    },
  })
  const client = await TestClient.authed(env)
  try {
    const initial = await client.request('location.get')
    assert.equal(initial.ok, true)
    assert.equal(initial.data.location, null)
    assert.equal(initial.data.amapConfigured, true)
    const set = await client.request('location.set', { name: '北京站', address: '北京市', lng: 116.427, lat: 39.903 })
    assert.equal(set.ok, true)
    assert.equal(set.data.location.name, '北京站')
    assert.equal(set.data.location.source, 'manual')
    assert.equal(set.data.location.accuracy, null)
    const after = await client.request('location.get')
    assert.equal(after.data.location.lng, 116.427)
    const search = await client.request('map.search', { keywords: '北京站' })
    assert.equal(search.ok, true)
    assert.equal(search.data.results[0].name, '北京站')
    const bad = await client.request('location.set', { name: 'x' })
    assert.equal(bad.ok, false)
    assert.equal(bad.error?.code, 'bad_request')
    const openedRes = await client.request('ui.openExternal', {
      url: 'https://uri.amap.com/marker?position=116.427,39.903&name=x',
    })
    assert.equal(openedRes.ok, true)
    assert.equal(opened.length, 1)
    const releaseOpen = await client.request('ui.openExternal', {
      url: 'https://releases.example.com/zhixu-ling/v1',
    })
    assert.equal(releaseOpen.ok, true, 'the locally configured release page is an exact exception')
    assert.equal(opened.length, 2)
    const otherPath = await client.request('ui.openExternal', {
      url: 'https://releases.example.com/other',
    })
    assert.equal(otherPath.ok, false, 'the exception must match the full URL, not just the host')
    const badOpen = await client.request('ui.openExternal', { url: 'https://evil.example/' })
    assert.equal(badOpen.ok, false)
    assert.equal(badOpen.error?.code, 'open_external_failed')
  } finally {
    client.close()
    await env.cleanup()
    if (previous === undefined) delete process.env.AMAP_WEB_KEY
    else process.env.AMAP_WEB_KEY = previous
  }
})

test('location.detect saves the system position with source/accuracy and falls back when regeo fails', async () => {
  const previous = process.env.AMAP_WEB_KEY
  process.env.AMAP_WEB_KEY = 'test-key'
  let regeoFails = false
  const env = await startGateway({ location: true }, {
    detectLocation: async () => ({ lat: 39.90923, lng: 116.397428, accuracy: 65 }),
    fetchAmap: async () => {
      if (regeoFails) {
        return new Response(JSON.stringify({ status: '0', info: 'DAILY_QUERY_OVER_LIMIT' }))
      }
      return new Response(JSON.stringify({
        status: '1',
        regeocode: {
          formatted_address: '北京市东城区天安门广场东侧路',
          addressComponent: { city: '北京市' },
        },
      }))
    },
  })
  const client = await TestClient.authed(env)
  try {
    const detected = await client.request('location.detect')
    assert.equal(detected.ok, true)
    assert.equal(detected.data.location.source, 'system')
    assert.equal(detected.data.location.accuracy, 65)
    assert.equal(detected.data.accuracy, 65)
    assert.equal(detected.data.location.name, '北京市')
    assert.equal(detected.data.location.address, '北京市东城区天安门广场东侧路')
    assert.equal(detected.data.location.lng, 116.397428)
    assert.equal(detected.data.location.lat, 39.90923)
    assert.equal(detected.data.regeoError, null)
    const saved = await client.request('location.get')
    assert.equal(saved.data.location.source, 'system')
    assert.equal(saved.data.location.lat, 39.90923)

    regeoFails = true
    const fallback = await client.request('location.detect')
    assert.equal(fallback.ok, true)
    assert.equal(fallback.data.location.name, '当前位置')
    assert.equal(fallback.data.location.source, 'system')
    assert.ok(String(fallback.data.regeoError).includes('DAILY_QUERY_OVER_LIMIT'))
  } finally {
    client.close()
    await env.cleanup()
    if (previous === undefined) delete process.env.AMAP_WEB_KEY
    else process.env.AMAP_WEB_KEY = previous
  }
})

test('location.detect surfaces system location failures with their error code', async () => {
  const env = await startGateway({ location: true }, {
    detectLocation: async () => {
      throw new SystemLocationError('location_unavailable', '系统定位不可用：location access not allowed')
    },
  })
  const client = await TestClient.authed(env)
  try {
    const bad = await client.request('location.detect')
    assert.equal(bad.ok, false)
    assert.equal(bad.error?.code, 'location_unavailable')
    assert.ok(bad.error?.message.includes('location access not allowed'))
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('location feature is off by default and rejects location/map requests', async () => {
  let detected = false
  const env = await startGateway({}, {
    detectLocation: async () => {
      detected = true
      return { lat: 30, lng: 115, accuracy: 100 }
    },
    fetchAmap: async () => new Response('{}'),
  })
  const client = await TestClient.authed(env)
  try {
    const hello = client.messages.find(msg => msg.type === 'hello')
    assert.equal(hello?.type, 'hello')
    assert.equal(hello?.locationEnabled, false)
    for (const [type, payload] of [
      ['location.get', {}],
      ['location.set', { name: 'x', lng: 115, lat: 30 }],
      ['location.detect', {}],
      ['map.search', { keywords: '北京站' }],
      ['map.geocode', { address: '北京' }],
      ['map.regeo', { lng: 115, lat: 30 }],
    ] as const) {
      const res = await client.request(type, payload)
      assert.equal(res.ok, false, `${type} must be rejected when location is off`)
      assert.equal(res.error?.code, 'location_disabled')
    }
    assert.equal(detected, false, 'system location must not be invoked when the feature is off')

    const staticRes = await new Promise<{ status: number; body: string }>((resolvePromise, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port: env.gateway.port, path: '/map/static?lng=115&lat=30', method: 'GET' },
        res => {
          let body = ''
          res.setEncoding('utf8')
          res.on('data', chunk => {
            body += chunk
          })
          res.on('end', () => resolvePromise({ status: res.statusCode ?? 0, body }))
        },
      )
      req.on('error', reject)
      req.end()
    })
    assert.equal(staticRes.status, 404)
    assert.ok(staticRes.body.includes('disabled'))
  } finally {
    client.close()
    await env.cleanup()
  }

  const enabledEnv = await startGateway({ location: true })
  const enabledClient = await TestClient.authed(enabledEnv)
  try {
    const hello = enabledClient.messages.find(msg => msg.type === 'hello')
    assert.equal(hello?.type, 'hello')
    assert.equal(hello?.locationEnabled, true)
    const got = await enabledClient.request('location.get')
    assert.equal(got.ok, true)
  } finally {
    enabledClient.close()
    await enabledEnv.cleanup()
  }
})
