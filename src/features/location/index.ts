import type { GatewayConfig } from '../../config.ts'
import { ShellError } from '../../errors.ts'
import type { FeatureHttpContext, FeatureGatewayWsContext, LingFeature } from '../../features.ts'
import { amapGeocode, amapRegeo, amapSearch, amapStaticMap, AmapError, resolveAmapKey } from './amap.ts'
import { isValidCoordinate, loadSavedLocation, saveSavedLocation, type SavedLocation } from './location-store.ts'
import { detectSystemLocation, SystemLocationError, type SystemLocation } from './system-location.ts'

function locationEnabled(config: GatewayConfig): boolean {
  return config.featureValues.location === true
}

function assertLocationEnabled(config: GatewayConfig): void {
  if (!locationEnabled(config)) {
    throw new ShellError('location_disabled', '位置与地图功能未开启（在 config.json 设置 "location": true 后重启）')
  }
}

function fetchAmapFrom(ctx: FeatureGatewayWsContext | FeatureHttpContext): typeof fetch | undefined {
  return ctx.deps.fetchAmap as typeof fetch | undefined
}

/** 位置上下文块（独立可插拔，featureValues.locationContext 默认关闭，与 location 界面功能解耦）。 */
function locationContextLines(location: SavedLocation | null): string[] {
  if (!location) return ['[位置上下文]', '- 尚未获取到用户位置；用户询问本地信息时先询问，不要猜测。']
  let sourceLabel = ''
  if (location.source === 'system') {
    sourceLabel =
      'Windows 系统定位' +
      (typeof location.accuracy === 'number' && Number.isFinite(location.accuracy)
        ? `，精度约 ±${Math.round(location.accuracy)} m`
        : '')
  } else if (location.source === 'manual') {
    sourceLabel = '用户手动设置'
  }
  const address = location.address && location.address !== location.name ? `（${location.address}）` : ''
  return [
    '[位置上下文]',
    `- 默认位置：${location.name}${address}（${location.lng.toFixed(5)}, ${location.lat.toFixed(5)}${sourceLabel ? `；来源：${sourceLabel}` : ''}）；非实时追踪，未另说地点时参考本地。`,
    '- 位置默认由系统定位自动获取；用户可在 config 控制；你不能直接改。',
  ]
}

async function handleStaticMap(ctx: FeatureHttpContext): Promise<void> {
  const { res, url, config, deps } = ctx
  if (!locationEnabled(config)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('location feature disabled')
    return
  }
  const fail = (status: number, message: string): void => {
    if (res.headersSent) return
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(message)
  }
  const lng = Number(url.searchParams.get('lng'))
  const lat = Number(url.searchParams.get('lat'))
  const rawZoom = Number(url.searchParams.get('zoom') ?? '14')
  const zoom = Number.isFinite(rawZoom) ? Math.min(18, Math.max(3, Math.trunc(rawZoom))) : 14
  const allowedSizes = new Set(['640*360', '1024*512', '1024*640', '1280*720'])
  const rawSize = url.searchParams.get('size') || '1024*640'
  const size = allowedSizes.has(rawSize) ? rawSize : '1024*640'
  if (!isValidCoordinate(lng, lat)) {
    fail(400, 'invalid coordinates')
    return
  }
  try {
    const image = await amapStaticMap(config, lng, lat, zoom, size, { fetchImpl: deps.fetchAmap as typeof fetch | undefined })
    res.writeHead(200, {
      'content-type': image.contentType,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    res.end(image.data)
  } catch (error) {
    fail(502, error instanceof AmapError ? error.message : 'map unavailable')
  }
}

const locationFeature: LingFeature = {
  id: 'location',
  config: {
    keys: ['location', 'locationContext'],
    validate(file) {
      for (const key of ['location', 'locationContext'] as const) {
        const value = file[key]
        if (value !== undefined && typeof value !== 'boolean') {
          throw new Error(`invalid ${key}: ${String(value)} (expected true | false)`)
        }
      }
    },
    resolve({ file, overrides }) {
      const resolveBool = (key: 'location' | 'locationContext'): boolean => {
        const value = overrides[key] ?? file[key] ?? false
        if (typeof value !== 'boolean') {
          throw new Error(`invalid ${key}: ${String(value)} (expected true | false)`)
        }
        return value
      }
      return { location: resolveBool('location'), locationContext: resolveBool('locationContext') }
    },
  },
  promptBlocks({ config }) {
    if (config.featureValues.locationContext !== true) return []
    return [{
      key: 'host.context.location',
      trust: 'application-state',
      cacheClass: 'volatile',
      provenance: 'zhixu-ling/location',
      order: 10,
      value: locationContextLines(loadSavedLocation(config.dataDir)).join('\n'),
    }]
  },
  gateway: {
    wsHandlers: {
      'location.detect': async (_msg, ctx) => {
        assertLocationEnabled(ctx.config)
        const detect =
          (ctx.deps.detectLocation as (() => Promise<SystemLocation>) | undefined) ?? detectSystemLocation
        try {
          const detected = await detect()
          let address = ''
          let city = ''
          let regeoError: string | null = null
          try {
            const regeo = await amapRegeo(ctx.config, detected.lng, detected.lat, { fetchImpl: fetchAmapFrom(ctx) })
            address = regeo.address
            city = regeo.city || ''
          } catch (error) {
            regeoError = error instanceof Error ? error.message : String(error)
          }
          const saved = saveSavedLocation(ctx.config.dataDir, {
            name: city || address || '当前位置',
            address,
            lng: detected.lng,
            lat: detected.lat,
            source: 'system',
            accuracy: detected.accuracy,
          })
          return { location: saved, accuracy: detected.accuracy, regeoError }
        } catch (error) {
          if (error instanceof SystemLocationError) throw new ShellError(error.code, error.message)
          throw new ShellError('location_detect_failed', error instanceof Error ? error.message : String(error))
        }
      },
      'location.get': (_msg, ctx) => {
        assertLocationEnabled(ctx.config)
        return {
          location: loadSavedLocation(ctx.config.dataDir),
          amapConfigured: Boolean(resolveAmapKey(ctx.config)),
        }
      },
      'location.set': async (msg, ctx) => {
        assertLocationEnabled(ctx.config)
        try {
          let lng = typeof msg.lng === 'number' ? msg.lng : NaN
          let lat = typeof msg.lat === 'number' ? msg.lat : NaN
          let name = typeof msg.name === 'string' ? msg.name : ''
          let address = typeof msg.address === 'string' ? msg.address : ''
          if (!isValidCoordinate(lng, lat)) {
            if (!address.trim()) throw new ShellError('bad_request', '需要提供有效坐标或地址')
            const geo = await amapGeocode(ctx.config, address, { fetchImpl: fetchAmapFrom(ctx) })
            lng = geo.lng
            lat = geo.lat
            address = geo.address
            if (!name.trim()) name = geo.city ? `${geo.city}` : geo.address
          }
          const saved = saveSavedLocation(ctx.config.dataDir, { name, address, lng, lat, source: 'manual' })
          return { location: saved }
        } catch (error) {
          if (error instanceof AmapError) throw new ShellError(error.code, error.message)
          if (error instanceof ShellError) throw error
          throw new ShellError('location_save_failed', error instanceof Error ? error.message : String(error))
        }
      },
      'map.geocode': async (msg, ctx) => {
        assertLocationEnabled(ctx.config)
        try {
          return {
            result: await amapGeocode(
              ctx.config,
              typeof msg.address === 'string' ? msg.address : '',
              { fetchImpl: fetchAmapFrom(ctx) },
            ),
          }
        } catch (error) {
          if (error instanceof AmapError) throw new ShellError(error.code, error.message)
          throw new ShellError('map_failed', error instanceof Error ? error.message : String(error))
        }
      },
      'map.regeo': async (msg, ctx) => {
        assertLocationEnabled(ctx.config)
        try {
          const lng = typeof msg.lng === 'number' ? msg.lng : NaN
          const lat = typeof msg.lat === 'number' ? msg.lat : NaN
          if (!isValidCoordinate(lng, lat)) throw new ShellError('bad_request', '坐标超出范围')
          return await amapRegeo(ctx.config, lng, lat, { fetchImpl: fetchAmapFrom(ctx) })
        } catch (error) {
          if (error instanceof AmapError) throw new ShellError(error.code, error.message)
          if (error instanceof ShellError) throw error
          throw new ShellError('map_failed', error instanceof Error ? error.message : String(error))
        }
      },
      'map.search': async (msg, ctx) => {
        assertLocationEnabled(ctx.config)
        try {
          const results = await amapSearch(
            ctx.config,
            typeof msg.keywords === 'string' ? msg.keywords : '',
            typeof msg.city === 'string' ? msg.city : undefined,
            { fetchImpl: fetchAmapFrom(ctx) },
          )
          return { results }
        } catch (error) {
          if (error instanceof AmapError) throw new ShellError(error.code, error.message)
          throw new ShellError('map_failed', error instanceof Error ? error.message : String(error))
        }
      },
    },
    http: [{ path: '/map/static', handle: handleStaticMap }],
    hello(config) {
      return { locationEnabled: locationEnabled(config) }
    },
    webAssets: ['location.js'],
  },
  externalHosts: ['amap.com'],
}

export default locationFeature
