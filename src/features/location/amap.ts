import { loadCredentialLayers, type GatewayConfig } from '../../config.ts'
import { isValidCoordinate } from './location-store.ts'

const AMAP_BASE = 'https://restapi.amap.com/v3'
const AMAP_TIMEOUT_MS = 8000
export const AMAP_KEY_ENV = 'AMAP_WEB_KEY'

export class AmapError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'AmapError'
    this.code = code
  }
}

export interface AmapDeps {
  fetchImpl?: typeof fetch
}

export interface AmapPoint {
  lng: number
  lat: number
}

export interface GeocodeResult extends AmapPoint {
  address: string
  city?: string
  adcode?: string
}

export interface RegeoResult {
  address: string
  city?: string
}

export interface PlaceResult extends AmapPoint {
  name: string
  address: string
  city?: string
}

/** 与 DeepSeek Key 同一顺序：data/credentials.env > 进程 env > .env（按 config.dotenvPath，开发版即仓库上级 .env）。 */
export function resolveAmapKey(config: Pick<GatewayConfig, 'dotenvPath' | 'credentialsPath'>): string | null {
  const { legacy, credentials } = loadCredentialLayers(config)
  const key =
    credentials[AMAP_KEY_ENV]?.trim() ||
    process.env[AMAP_KEY_ENV]?.trim() ||
    legacy[AMAP_KEY_ENV]?.trim()
  return key || null
}

function parsePoint(value: unknown): AmapPoint {
  if (typeof value !== 'string') throw new AmapError('amap_bad_response', '高德返回的坐标格式异常')
  const [lngText, latText] = value.split(',')
  const lng = Number(lngText)
  const lat = Number(latText)
  if (!isValidCoordinate(lng, lat)) throw new AmapError('amap_bad_response', '高德返回的坐标无效')
  return { lng, lat }
}

function textOrEmpty(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) return value.filter(item => typeof item === 'string').join(' / ').trim()
  return ''
}

async function getJson(
  path: string,
  params: Record<string, string | undefined>,
  config: Pick<GatewayConfig, 'dotenvPath' | 'credentialsPath'>,
  deps: AmapDeps,
): Promise<Record<string, unknown>> {
  const key = resolveAmapKey(config)
  if (!key) {
    throw new AmapError('amap_key_missing', '未配置高德 Web服务 Key：请在 .env 或 data/credentials.env 设置 AMAP_WEB_KEY')
  }
  const url = new URL(`${AMAP_BASE}/${path}`)
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') url.searchParams.set(name, value)
  }
  url.searchParams.set('key', key)
  const fetchImpl = deps.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), AMAP_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetchImpl(url, { signal: controller.signal })
  } catch (error) {
    const message = error instanceof Error && error.name === 'AbortError' ? '请求超时' : '网络错误'
    throw new AmapError('amap_unreachable', `无法连接高德地图服务（${message}）`)
  } finally {
    clearTimeout(timer)
  }
  if (!response.ok) throw new AmapError('amap_http_error', `高德接口返回 HTTP ${response.status}`)
  let data: unknown
  try {
    data = await response.json()
  } catch {
    throw new AmapError('amap_bad_response', '高德接口返回非 JSON 数据')
  }
  if (typeof data !== 'object' || data === null) throw new AmapError('amap_bad_response', '高德接口返回格式异常')
  const record = data as Record<string, unknown>
  if (record.status !== '1') {
    const info = typeof record.info === 'string' ? record.info : '未知错误'
    const infocode = typeof record.infocode === 'string' ? ` (${record.infocode})` : ''
    throw new AmapError('amap_error', `高德接口错误：${info}${infocode}`)
  }
  return record
}

export async function amapGeocode(
  config: Pick<GatewayConfig, 'dotenvPath' | 'credentialsPath'>,
  address: string,
  deps: AmapDeps = {},
): Promise<GeocodeResult> {
  const query = address.trim()
  if (!query) throw new AmapError('bad_request', '请提供地址')
  const data = await getJson('geocode/geo', { address: query }, config, deps)
  const geocodes = Array.isArray(data.geocodes) ? data.geocodes : []
  const first = geocodes[0] as Record<string, unknown> | undefined
  if (!first) throw new AmapError('amap_not_found', '未找到匹配地点')
  const point = parsePoint(first.location)
  return {
    ...point,
    address: textOrEmpty(first.formatted_address) || query,
    city: textOrEmpty(first.city) || undefined,
    adcode: textOrEmpty(first.adcode) || undefined,
  }
}

export async function amapRegeo(
  config: Pick<GatewayConfig, 'dotenvPath' | 'credentialsPath'>,
  lng: number,
  lat: number,
  deps: AmapDeps = {},
): Promise<RegeoResult> {
  if (!isValidCoordinate(lng, lat)) throw new AmapError('bad_request', '坐标超出范围')
  const data = await getJson('geocode/regeo', { location: `${lng.toFixed(6)},${lat.toFixed(6)}` }, config, deps)
  const regeocode = (data.regeocode ?? {}) as Record<string, unknown>
  const component = (regeocode.addressComponent ?? {}) as Record<string, unknown>
  return {
    address: textOrEmpty(regeocode.formatted_address),
    city: textOrEmpty(component.city) || textOrEmpty(component.province) || undefined,
  }
}

export async function amapSearch(
  config: Pick<GatewayConfig, 'dotenvPath' | 'credentialsPath'>,
  keywords: string,
  city: string | undefined,
  deps: AmapDeps = {},
): Promise<PlaceResult[]> {
  const query = keywords.trim()
  if (!query) throw new AmapError('bad_request', '请提供搜索关键词')
  const data = await getJson('place/text', { keywords: query, city }, config, deps)
  const pois = Array.isArray(data.pois) ? data.pois.slice(0, 10) : []
  const results: PlaceResult[] = []
  for (const raw of pois) {
    if (typeof raw !== 'object' || raw === null) continue
    const item = raw as Record<string, unknown>
    const name = textOrEmpty(item.name)
    if (!name) continue
    try {
      const point = parsePoint(item.location)
      results.push({
        ...point,
        name,
        address: textOrEmpty(item.address) || textOrEmpty(item.pname) + (textOrEmpty(item.cityname) ? ' ' + textOrEmpty(item.cityname) : ''),
        city: textOrEmpty(item.cityname) || undefined,
      })
    } catch {
      // Skip entries with malformed coordinates.
    }
  }
  return results
}

export async function amapStaticMap(
  config: Pick<GatewayConfig, 'dotenvPath' | 'credentialsPath'>,
  lng: number,
  lat: number,
  zoom: number,
  size: string,
  deps: AmapDeps = {},
): Promise<{ contentType: string; data: Buffer }> {
  if (!isValidCoordinate(lng, lat)) throw new AmapError('bad_request', '坐标超出范围')
  const key = resolveAmapKey(config)
  if (!key) throw new AmapError('amap_key_missing', '未配置高德 Web服务 Key：请在 .env 或 data/credentials.env 设置 AMAP_WEB_KEY')
  const url = new URL(`${AMAP_BASE}/staticmap`)
  url.searchParams.set('location', `${lng.toFixed(6)},${lat.toFixed(6)}`)
  url.searchParams.set('zoom', String(Math.trunc(zoom)))
  url.searchParams.set('size', size)
  url.searchParams.set('markers', `mid,0xb4531a,0:${lng.toFixed(6)},${lat.toFixed(6)}`)
  url.searchParams.set('key', key)
  const fetchImpl = deps.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), AMAP_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetchImpl(url, { signal: controller.signal })
  } catch (error) {
    const message = error instanceof Error && error.name === 'AbortError' ? '请求超时' : '网络错误'
    throw new AmapError('amap_unreachable', `无法连接高德地图服务（${message}）`)
  } finally {
    clearTimeout(timer)
  }
  const contentType = response.headers.get('content-type') || ''
  if (!response.ok) throw new AmapError('amap_http_error', `高德静态地图返回 HTTP ${response.status}`)
  if (contentType.startsWith('image/')) {
    return { contentType, data: Buffer.from(await response.arrayBuffer()) }
  }
  // AMap returns JSON errors for invalid key/quota; surface info without ever exposing the key.
  let info = '未知错误'
  try {
    const body = (await response.json()) as Record<string, unknown>
    if (typeof body.info === 'string') info = body.info
  } catch {
    // keep generic message
  }
  throw new AmapError('amap_error', `高德静态地图错误：${info}`)
}
